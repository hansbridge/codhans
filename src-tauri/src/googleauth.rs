// 코단스 — 구글에서 허용 받기: 설치형 앱 OAuth(127.0.0.1 빈 포트로 돌려받기 + PKCE S256 + state)로 사장님 기본 브라우저에서
// 허용을 받아, 새로 받는 열쇠(refresh token)·액세스 토큰·계정 이메일을 보관함 구글 연결에 넣는다. 이후 갱신은 keyrefresh가 맡는다.
// 시험용 실행은 브라우저를 열지 않고 허용 화면 주소를 시험 자료 폴더에 쓴다. 주소는 HANSEDITOR_GOOGLE_AUTH_URL로 바꾼다 (2026-12-07)
use base64::Engine;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{Url, Webview};
use tiny_http::{Header, Request, Response, Server};

use crate::{keyrefresh, keyvault, workroom};

const AUTH_URL: &str = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
const WAIT: Duration = Duration::from_secs(5 * 60);
const B64URL: base64::engine::GeneralPurpose = base64::engine::general_purpose::URL_SAFE_NO_PAD;
pub const CANCELLED: &str = "구글 허용을 취소했어요";

/// 쓸 곳 — 에이전트는 짧은 이름으로, 화면은 주소로 고른다
const SCOPES: [(&str, &str); 3] = [
  (
    "search_console",
    "https://www.googleapis.com/auth/webmasters.readonly",
  ),
  ("analytics", "https://www.googleapis.com/auth/analytics.readonly"),
  ("drive", "https://www.googleapis.com/auth/drive"),
];
/// 계정 이메일을 읽으려고 늘 함께 받는 범위 — 받은 범위 목록에는 넣지 않는다
const IDENTITY: [&str; 3] = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/userinfo.email",
];

/// 1024 이상 중 브라우저가 열지 않는 포트(https://fetch.spec.whatwg.org/#bad-port)
const BROWSER_BLOCKED: [u16; 19] = [
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697,
  10080,
];

/// 지금 기다리는 허용의 취소 깃발 — 한 번에 하나만 기다린다
static WAITING: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

/// key_request의 scopes(짧은 이름 또는 범위 주소) → 범위 주소
pub fn scopes_from(given: &Value) -> Vec<String> {
  given
    .as_array()
    .map(|list| {
      list
        .iter()
        .filter_map(Value::as_str)
        .filter_map(|scope| {
          let known = SCOPES
            .iter()
            .find(|(short, _)| *short == scope)
            .map(|(_, url)| url.to_string());
          known.or_else(|| scope.starts_with("https://").then(|| scope.to_string()))
        })
        .collect()
    })
    .unwrap_or_default()
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct ConnectInput {
  /// 다시 연결·고치기: 보관함 항목
  id: Option<String>,
  /// 에이전트 키 요청에 답할 때 그 요청 번호
  ask: Option<u32>,
  name: String,
  title: String,
  memo: String,
  repo: String,
  expires: String,
  values: HashMap<String, String>,
  scopes: Vec<String>,
}

#[tauri::command]
pub async fn vault_google_connect(webview: Webview, input: ConnectInput) -> Result<Value, String> {
  keyvault::owner_only(&webview)?;
  tauri::async_runtime::spawn_blocking(move || connect(input))
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn vault_google_cancel() {
  if let Some(flag) = WAITING
    .lock()
    .unwrap_or_else(|poisoned| poisoned.into_inner())
    .as_ref()
  {
    flag.store(true, Ordering::SeqCst);
  }
}

/// 기다림이 끝나면(성공·실패·취소) 깃발을 거둔다
struct Waiting;

impl Drop for Waiting {
  fn drop(&mut self) {
    *WAITING.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
  }
}

fn begin() -> Result<(Waiting, Arc<AtomicBool>), String> {
  let mut slot = WAITING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
  if slot.is_some() {
    return Err("이미 구글 연동을 기다리는 중이에요 — 브라우저에서 허용하거나 취소해 주세요".into());
  }
  let flag = Arc::new(AtomicBool::new(false));
  *slot = Some(flag.clone());
  Ok((Waiting, flag))
}

/* ── 한 번의 연결: 준비 → 허용 화면 → 돌아온 code → 토큰 → 보관함 ── */

struct Plan {
  item_id: Option<String>,
  name: String,
  title: String,
  memo: String,
  repo: String,
  expires: String,
  client_id: String,
  client_secret: String,
  scopes: Vec<String>,
}

fn connect(input: ConnectInput) -> Result<Value, String> {
  let plan = plan(&input)?;
  let (_waiting, cancelled) = begin()?;

  let (server, port) = listen()?;
  let redirect = format!("http://127.0.0.1:{port}");
  let verifier = B64URL.encode(random::<32>());
  let challenge = B64URL.encode(Sha256::digest(verifier.as_bytes()));
  let state = B64URL.encode(random::<16>());
  let scope = IDENTITY[..2]
    .iter()
    .map(|scope| scope.to_string())
    .chain(plan.scopes.iter().cloned())
    .collect::<Vec<_>>()
    .join(" ");
  let base = std::env::var("HANSEDITOR_GOOGLE_AUTH_URL").unwrap_or_else(|_| AUTH_URL.into());
  let query = keyrefresh::form(&[
    ("client_id", &plan.client_id),
    ("redirect_uri", &redirect),
    ("response_type", "code"),
    ("scope", &scope),
    ("code_challenge", &challenge),
    ("code_challenge_method", "S256"),
    ("state", &state),
    ("access_type", "offline"),
    ("prompt", "consent"),
    ("include_granted_scopes", "true"),
  ]);
  open(&format!("{base}?{query}"))?;

  let (request, code) = wait(&server, &state, &cancelled)?;
  let result = exchange(&plan, &code, &redirect, &verifier).and_then(|token| save(&plan, input.ask, token));
  answer_browser(request, result.is_ok());
  result
}

/// 다시 연결은 저장된 항목에서, 새 연결은 양식에서 이름·클라이언트 정보·쓸 곳을 모은다
fn plan(input: &ConnectInput) -> Result<Plan, String> {
  let stored = match &input.id {
    Some(id) => Some(keyvault::get(id).ok_or("보관함에 없는 항목이에요")?),
    None => keyvault::find(input.name.trim()),
  }
  .filter(|item| item.kind == "google");
  let secret = stored
    .as_ref()
    .map(keyvault::unseal)
    .transpose()?
    .unwrap_or_default();
  let pick = |id: &str| {
    let given = input.values.get(id).map(|value| value.trim()).unwrap_or("");
    if given.is_empty() {
      secret.values.get(id).cloned().unwrap_or_default()
    } else {
      given.to_string()
    }
  };
  let reconnect = input.name.trim().is_empty();
  let from_item = |own: &str, stored_value: fn(&keyvault::Item) -> String| match (&stored, reconnect) {
    (Some(item), true) => stored_value(item),
    _ => own.trim().to_string(),
  };
  let mut scopes: Vec<String> = Vec::new();
  let wanted = if input.scopes.is_empty() {
    stored
      .as_ref()
      .map(|item| item.scopes.clone())
      .unwrap_or_default()
  } else {
    input.scopes.clone()
  };
  for scope in wanted.iter().map(|scope| scope.trim()) {
    if !scope.is_empty() && !IDENTITY.contains(&scope) && !scopes.iter().any(|seen| seen == scope) {
      scopes.push(scope.to_string());
    }
  }

  let plan = Plan {
    item_id: stored.as_ref().map(|item| item.id.clone()),
    name: from_item(&input.name, |item| item.name.clone()),
    title: from_item(&input.title, |item| item.title.clone()),
    memo: from_item(&input.memo, |item| item.memo.clone()),
    repo: from_item(&input.repo, |item| item.repo.clone()),
    expires: from_item(&input.expires, |item| item.expires.clone()),
    client_id: pick("client_id"),
    client_secret: pick("client_secret"),
    scopes,
  };
  if !keyvault::valid_name(&plan.name) {
    return Err("이름은 영문·숫자·_ . - 로 64자까지 적어 주세요".into());
  }
  if plan.client_id.is_empty() || plan.client_secret.is_empty() {
    return Err("클라이언트 ID와 보안 비밀을 넣어 주세요".into());
  }
  if plan.scopes.is_empty() {
    return Err("사용할 서비스를 하나 이상 선택해 주세요".into());
  }
  if input.ask.is_some_and(|id| keyvault::ask_of(id).is_none()) {
    return Err("이미 완료된 요청이에요".into());
  }
  let clash =
    keyvault::find(&plan.name).is_some_and(|other| input.id.as_ref().is_some_and(|id| *id != other.id));
  if clash {
    return Err(format!("「{}」 이름이 이미 있어요", plan.name));
  }
  Ok(plan)
}

/// 브라우저가 막는 포트(Fetch 표준의 bad port — 크롬·엣지는 ERR_UNSAFE_PORT)는 피해서 빈 포트를 잡는다
fn listen() -> Result<(Server, u16), String> {
  for _ in 0..20 {
    let server =
      Server::http("127.0.0.1:0").map_err(|err| format!("인증 응답을 받을 로컬 포트를 열지 못했어요 — {err}"))?;
    let port = server
      .server_addr()
      .to_ip()
      .map(|address| address.port())
      .unwrap_or(0);
    if port >= 1024 && !BROWSER_BLOCKED.contains(&port) {
      return Ok((server, port));
    }
  }
  Err("인증 응답을 받을 로컬 포트를 열지 못했어요".into())
}

fn random<const N: usize>() -> [u8; N] {
  let mut bytes = [0u8; N];
  let _ = getrandom::fill(&mut bytes);
  bytes
}

/// 사장님 기본 브라우저로 — 시험용 실행은 진짜 브라우저를 열지 않고 주소를 시험 자료 폴더에 쓴다
fn open(url: &str) -> Result<(), String> {
  if workroom::isolated() {
    let dir = workroom::data_dir();
    fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    return fs::write(dir.join("google_auth_url.txt"), url).map_err(|err| err.to_string());
  }
  tauri_plugin_opener::open_url(url, None::<&str>).map_err(|err| format!("브라우저를 열지 못했어요 — {err}"))
}

/// code나 error가 든 요청 하나만 받는다(파비콘 같은 다른 요청은 흘려보낸다). 브라우저 답은 토큰을 받은 뒤에 한다
fn wait(server: &Server, state: &str, cancelled: &AtomicBool) -> Result<(Request, String), String> {
  let deadline = Instant::now() + WAIT;
  loop {
    if cancelled.load(Ordering::SeqCst) {
      return Err(CANCELLED.into());
    }
    if Instant::now() >= deadline {
      return Err("5분 안에 허용하지 않아 중단했어요 — 다시 눌러 주세요".into());
    }
    let request = match server.recv_timeout(Duration::from_millis(300)) {
      Ok(Some(request)) => request,
      Ok(None) => continue,
      Err(err) => return Err(format!("인증 응답을 받지 못했어요 — {err}")),
    };
    let query: HashMap<String, String> = Url::parse(&format!("http://127.0.0.1{}", request.url()))
      .map(|url| url.query_pairs().into_owned().collect())
      .unwrap_or_default();
    if !query.contains_key("code") && !query.contains_key("error") {
      let _ = request.respond(Response::empty(404));
      continue;
    }
    let judged = match (query.get("state"), query.get("error"), query.get("code")) {
      (given, ..) if given.map(String::as_str) != Some(state) => Err(
        "구글 인증 응답의 state 값이 맞지 않아 연결하지 않았어요 — 다시 눌러 주세요".to_string(),
      ),
      (_, Some(error), _) if error == "access_denied" => {
        Err("구글 동의 화면에서 거부했어요 — 연결하지 않았어요".to_string())
      }
      (_, Some(error), _) => Err(format!("구글 동의 화면에서 오류가 났어요 — {error}")),
      (_, None, Some(code)) => Ok(code.clone()),
      _ => Err("구글이 인증 코드를 보내지 않았어요".to_string()),
    };
    return match judged {
      Ok(code) => Ok((request, code)),
      Err(message) => {
        answer_browser(request, false);
        Err(message)
      }
    };
  }
}

fn answer_browser(request: Request, connected: bool) {
  let (title, line) = if connected {
    ("연결됐어요", "코단스로 돌아가세요. 이 탭은 닫아도 돼요.")
  } else {
    ("연결하지 못했어요", "코단스로 돌아가 안내를 확인해 주세요.")
  };
  let page = format!(
    "<!doctype html><meta charset=\"utf-8\"><title>코단스 — {title}</title>\
     <body style=\"font:16px/1.6 system-ui,sans-serif;margin:18vh auto;max-width:28em;padding:0 20px;color:#1f2329\">\
     <h1 style=\"font-size:22px;margin:0 0 6px\">{title}</h1><p style=\"margin:0;color:#5b6270\">{line}</p></body>"
  );
  let html = Header::from_bytes("Content-Type", "text/html; charset=utf-8").unwrap();
  let _ = request.respond(Response::from_string(page).with_header(html));
}

struct Token {
  access: String,
  refresh: String,
  seconds: u64,
  account: String,
  scopes: Vec<String>,
}

fn exchange(plan: &Plan, code: &str, redirect: &str, verifier: &str) -> Result<Token, String> {
  let url = std::env::var("HANSEDITOR_GOOGLE_TOKEN_URL").unwrap_or_else(|_| TOKEN_URL.into());
  let body = keyrefresh::form(&[
    ("code", code),
    ("client_id", &plan.client_id),
    ("client_secret", &plan.client_secret),
    ("redirect_uri", redirect),
    ("grant_type", "authorization_code"),
    ("code_verifier", verifier),
  ]);
  let (status, answer) = keyrefresh::call(&url, Some(body))?;
  let access = answer["access_token"]
    .as_str()
    .filter(|access| status == 200 && !access.is_empty())
    .ok_or_else(|| {
      format!(
        "구글이 토큰을 발급하지 않았어요 — {}",
        keyrefresh::reason(status, &answer)
      )
    })?;
  let refresh = answer["refresh_token"]
    .as_str()
    .filter(|refresh| !refresh.is_empty())
    .ok_or("구글이 리프레시 토큰을 발급하지 않았어요 — 다시 연동해 주세요")?;
  let granted: Vec<String> = answer["scope"]
    .as_str()
    .unwrap_or("")
    .split_whitespace()
    .filter(|scope| !IDENTITY.contains(scope))
    .map(String::from)
    .collect();
  Ok(Token {
    access: access.to_string(),
    refresh: refresh.to_string(),
    seconds: answer["expires_in"].as_u64().unwrap_or(3600),
    account: email_of(answer["id_token"].as_str().unwrap_or("")),
    scopes: if granted.is_empty() {
      plan.scopes.clone()
    } else {
      granted
    },
  })
}

/// id_token 가운데 조각에서 이메일만 읽는다 — 보여 주기용이라 서명은 따지지 않는다
fn email_of(id_token: &str) -> String {
  id_token
    .split('.')
    .nth(1)
    .and_then(|payload| B64URL.decode(payload.trim_end_matches('=')).ok())
    .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    .and_then(|claims| claims["email"].as_str().map(String::from))
    .unwrap_or_default()
}

fn save(plan: &Plan, ask: Option<u32>, token: Token) -> Result<Value, String> {
  let memo = match (ask.and_then(keyvault::ask_of), plan.memo.is_empty()) {
    (Some((_, why)), true) => why,
    _ => plan.memo.clone(),
  };
  let values = HashMap::from([
    ("client_id".to_string(), plan.client_id.clone()),
    ("client_secret".to_string(), plan.client_secret.clone()),
    ("refresh_token".to_string(), token.refresh),
  ]);
  let item = keyvault::put(keyvault::Draft {
    id: plan.item_id.clone(),
    name: plan.name.clone(),
    title: plan.title.clone(),
    kind: "google".into(),
    memo,
    repo: plan.repo.clone(),
    site: String::new(),
    expires: plan.expires.clone(),
    fields: None,
    values,
    connected: Some(keyvault::Connected {
      access: token.access,
      until: keyvault::now_ms() + token.seconds * 1000,
      account: token.account,
      scopes: token.scopes,
    }),
  })?;
  keyvault::clear_failure(&item.id);
  match ask {
    Some(ask) => keyvault::settle(ask, &item),
    None => keyvault::changed(),
  }
  Ok(json!({ "id": item.id, "name": item.name, "account": item.account }))
}
