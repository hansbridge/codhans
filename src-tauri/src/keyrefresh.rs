// 코단스 — 보관함 토큰 자동 갱신(앱이 떠 있는 동안): 구글은 새로 받는 열쇠(refresh token)로 액세스 토큰을 끝나기 전에
// 받아 두고, 메타는 장기 토큰을 끝나기 전에 새 장기 토큰으로 바꿔 둔다. 실패하면 사장님 차례·보관함 색으로 알린다.
// 토큰 주소는 시험용으로 환경 변수(HANSEDITOR_GOOGLE_TOKEN_URL·HANSEDITOR_META_TOKEN_URL)로 바꾼다 (2026-12-07)
use serde_json::Value;
use std::sync::Mutex;
use std::time::Duration;

use crate::keyvault::{self, Secret};

const GOOGLE_URL: &str = "https://oauth2.googleapis.com/token";
const META_URL: &str = "https://graph.facebook.com/oauth/access_token";
const MINUTE: u64 = 60 * 1000;
const DAY: u64 = 24 * 60 * MINUTE;
/// 구글 액세스 토큰은 끝나기 10분 전에 새로 받는다
const GOOGLE_EARLY: u64 = 10 * MINUTE;
/// 메타 장기 토큰은 끝나기 14일 전부터 하루 한 번 바꿔 본다
const META_EARLY: u64 = 14 * DAY;
/// 실패한 항목은 한 시간마다 다시 해 본다(그사이 사장님이 값을 고치면 바로)
const RETRY_FAILED: u64 = 60 * MINUTE;

/// 같은 열쇠로 두 번 겹쳐 받지 않게 하나씩
static BUSY: Mutex<()> = Mutex::new(());

pub fn start() {
  std::thread::spawn(|| loop {
    let now = keyvault::now_ms();
    for item in keyvault::items() {
      if due(&item, now) {
        let _ = refresh(&item.id);
      }
    }
    std::thread::sleep(Duration::from_secs(30));
  });
}

fn due(item: &keyvault::Item, now: u64) -> bool {
  let refresh = &item.refresh;
  if refresh.state == "failed" {
    return matches!(item.kind.as_str(), "google" | "meta") && now.saturating_sub(refresh.at) > RETRY_FAILED;
  }
  match item.kind.as_str() {
    "google" => refresh.until <= now + GOOGLE_EARLY,
    "meta" if refresh.state.is_empty() => true,
    "meta" => refresh.until > 0 && refresh.until <= now + META_EARLY && now.saturating_sub(refresh.at) > DAY - 60 * MINUTE,
    _ => false,
  }
}

/// 값을 새로 넣었을 때 바로 한 번
pub fn kick(id: String) {
  std::thread::spawn(move || {
    let _ = refresh(&id);
  });
}

/// 명령에 넣기 전: 구글 액세스 토큰이 없거나 2분 안에 끝나면 지금 받는다
pub fn ensure(id: &str) -> Result<(), String> {
  let item = keyvault::get(id).ok_or("보관함에 없는 항목이에요")?;
  if item.kind == "google" && item.refresh.until <= keyvault::now_ms() + 2 * MINUTE {
    refresh(id)?;
  }
  Ok(())
}

struct Token {
  access: String,
  seconds: Option<u64>,
  refresh: Option<String>,
}

pub fn refresh(id: &str) -> Result<(), String> {
  let _busy = BUSY.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
  let item = keyvault::get(id).ok_or("보관함에 없는 항목이에요")?;
  let secret = keyvault::unseal(&item)?;
  let result = match item.kind.as_str() {
    "google" => google(&secret),
    "meta" => meta(&secret),
    _ => return Ok(()),
  };
  let now = keyvault::now_ms();
  match result {
    Ok(token) => {
      keyvault::modify(id, |item, secret| {
        let until = token.seconds.map(|seconds| now + seconds * 1000);
        if item.kind == "google" {
          secret.access = token.access.clone();
          if let Some(fresh) = token.refresh.clone() {
            secret.values.insert("refresh_token".into(), fresh);
          }
        } else {
          secret.values.insert("token".into(), token.access.clone());
          if let Some(seconds) = token.seconds {
            item.expires = keyvault::date_after(seconds);
          }
        }
        item.refresh.state = "ok".into();
        item.refresh.at = now;
        item.refresh.message.clear();
        item.refresh.until = until.unwrap_or(0);
      })?;
      keyvault::clear_failure(id);
      Ok(())
    }
    Err(message) => {
      keyvault::modify(id, |item, _| {
        item.refresh.state = "failed".into();
        item.refresh.at = now;
        item.refresh.message = message.clone();
      })?;
      keyvault::fail(&item, &message);
      Err(message)
    }
  }
}

fn value<'a>(secret: &'a Secret, id: &str) -> &'a str {
  secret.values.get(id).map(String::as_str).unwrap_or("")
}

fn google(secret: &Secret) -> Result<Token, String> {
  let url = std::env::var("HANSEDITOR_GOOGLE_TOKEN_URL").unwrap_or_else(|_| GOOGLE_URL.into());
  let body = form(&[
    ("client_id", value(secret, "client_id")),
    ("client_secret", value(secret, "client_secret")),
    ("refresh_token", value(secret, "refresh_token")),
    ("grant_type", "refresh_token"),
  ]);
  let (status, answer) = call(&url, Some(body))?;
  token(status, &answer).map_err(|reason| format!("구글이 새 토큰을 발급하지 않았어요 — {reason}"))
}

fn meta(secret: &Secret) -> Result<Token, String> {
  let base = std::env::var("HANSEDITOR_META_TOKEN_URL").unwrap_or_else(|_| META_URL.into());
  let query = form(&[
    ("grant_type", "fb_exchange_token"),
    ("client_id", value(secret, "app_id")),
    ("client_secret", value(secret, "app_secret")),
    ("fb_exchange_token", value(secret, "token")),
  ]);
  let (status, answer) = call(&format!("{base}?{query}"), None)?;
  token(status, &answer).map_err(|reason| format!("메타가 새 장기 토큰을 발급하지 않았어요 — {reason}"))
}

fn token(status: u16, answer: &Value) -> Result<Token, String> {
  match answer["access_token"].as_str().filter(|access| status == 200 && !access.is_empty()) {
    Some(access) => Ok(Token {
      access: access.to_string(),
      seconds: answer["expires_in"]
        .as_u64()
        .or_else(|| answer["expires_in"].as_str().and_then(|text| text.parse().ok())),
      refresh: answer["refresh_token"].as_str().map(String::from),
    }),
    None => Err(reason(status, answer)),
  }
}

/// 상대가 보낸 거절 이유(구글 error_description, 메타 error.message)
pub(crate) fn reason(status: u16, answer: &Value) -> String {
  answer["error_description"]
    .as_str()
    .or_else(|| answer["error"]["message"].as_str())
    .or_else(|| answer["error"].as_str())
    .map(String::from)
    .unwrap_or_else(|| format!("응답 {status}"))
}

pub(crate) fn form(pairs: &[(&str, &str)]) -> String {
  pairs
    .iter()
    .map(|(name, value)| format!("{}={}", encode(name), encode(value)))
    .collect::<Vec<_>>()
    .join("&")
}

fn encode(text: &str) -> String {
  text
    .bytes()
    .map(|byte| match byte {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (byte as char).to_string(),
      _ => format!("%{byte:02X}"),
    })
    .collect()
}

/// body가 있으면 폼으로 보내고(POST), 없으면 GET. 답은 JSON으로 읽는다
pub(crate) fn call(url: &str, body: Option<String>) -> Result<(u16, Value), String> {
  if rustls::crypto::CryptoProvider::get_default().is_none() {
    let _ = rustls::crypto::ring::default_provider().install_default();
  }
  tauri::async_runtime::block_on(async move {
    let client = reqwest::Client::builder()
      .user_agent("HansEditor")
      .timeout(Duration::from_secs(30))
      .build()
      .map_err(|err| err.without_url().to_string())?;
    let request = match body {
      Some(body) => client
        .post(url)
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body),
      None => client.get(url),
    };
    let response = request
      .send()
      .await
      // 오류 글에 주소(메타는 주소에 비밀이 든다)를 싣지 않는다
      .map_err(|err| format!("인터넷에 연결되지 않았어요 — {}", err.without_url()))?;
    let status = response.status().as_u16();
    let text = response
      .text()
      .await
      .map_err(|err| err.without_url().to_string())?;
    Ok((status, serde_json::from_str(&text).unwrap_or(Value::Null)))
  })
}
