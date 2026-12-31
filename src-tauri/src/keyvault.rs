// 코단스 — 보관함: 에이전트가 이름으로만 쓰는 키·토큰·로그인. 값은 윈도우 보호(DPAPI)로 잠가 앱 자료 폴더에 두고,
// 편집기 창(main)에만 보인다. 에이전트의 키 요청(입력 창)·명령 허락·토큰 갱신 실패는 작업실 「내 차례」에 올린다 (2026-12-07)
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Sender};
use std::sync::{LazyLock, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager, Url, Webview};

use crate::{keyrefresh, live, vault, workroom};

/// 사용자가 입력 창·명령 허락에 답하기를 기다리는 시간
const OWNER_WAIT: Duration = Duration::from_secs(15 * 60);
/// 끝나는 날이 이만큼 남으면 주황·편집기 알림
const SOON_DAYS: i64 = 7;
const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

static APP: OnceLock<AppHandle> = OnceLock::new();

/* ── 자리: 시험용 실행은 작업실 자료 폴더 옆 .vault ── */

pub fn dir() -> PathBuf {
  if let Some(dir) = std::env::var_os("HANSEDITOR_VAULT_DIR") {
    return dir.into();
  }
  let room = workroom::data_dir();
  if workroom::isolated() {
    room.with_extension("vault")
  } else {
    room.with_file_name("vault")
  }
}

fn store_path() -> PathBuf {
  dir().join("vault.json")
}

pub fn now_ms() -> u64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|time| time.as_millis() as u64)
    .unwrap_or(0)
}

/* ── 날짜: 끝나는 날은 이 PC 날짜(YYYY-MM-DD)로 ── */

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
  let year = if month <= 2 { year - 1 } else { year };
  let era = year.div_euclid(400);
  let yoe = year - era * 400;
  let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
  let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  era * 146_097 + doe - 719_468
}

fn civil_from_days(days: i64) -> String {
  let days = days + 719_468;
  let era = days.div_euclid(146_097);
  let doe = days - era * 146_097;
  let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
  let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  let mp = (5 * doy + 2) / 153;
  let day = doy - (153 * mp + 2) / 5 + 1;
  let month = if mp < 10 { mp + 3 } else { mp - 9 };
  let year = yoe + era * 400 + i64::from(month <= 2);
  format!("{year:04}-{month:02}-{day:02}")
}

fn day_number(date: &str) -> Option<i64> {
  let mut parts = date.trim().splitn(3, '-').map(|part| part.parse::<i64>().ok());
  let (year, month, day) = (parts.next()??, parts.next()??, parts.next()??);
  ((1..=12).contains(&month) && (1..=31).contains(&day)).then(|| days_from_civil(year, month, day))
}

fn today() -> String {
  workroom::local_now().0
}

/// 오늘부터 그 날까지 남은 날(지났으면 음수)
pub fn days_left(date: &str) -> Option<i64> {
  Some(day_number(date)? - day_number(&today())?)
}

/// 오늘에서 초만큼 지난 날짜
pub fn date_after(seconds: u64) -> String {
  civil_from_days(day_number(&today()).unwrap_or(0) + (seconds / 86_400) as i64)
}

fn valid_date(date: &str) -> bool {
  date.is_empty() || (date.len() == 10 && day_number(date).is_some())
}

/* ── 항목 ── */

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Field {
  pub id: String,
  pub label: String,
  /// "secret"(가림) · "text" · "date"(입력 창에서 끝나는 날로)
  pub kind: String,
  pub hint: String,
  pub env: String,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Refresh {
  /// "" 아직 안 받음 · "ok" · "failed"
  pub state: String,
  pub at: u64,
  pub message: String,
  /// 지금 액세스 토큰이 끝나는 때(ms)
  pub until: u64,
}

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Item {
  pub id: String,
  pub name: String,
  pub title: String,
  /// "key"(키·토큰) · "google"(구글 연결) · "meta"(메타 연결) · "login"(로그인)
  pub kind: String,
  pub memo: String,
  /// 비면 모든 레포, 아니면 그 레포 폴더에서만
  pub repo: String,
  /// 로그인 항목의 사이트 주소
  pub site: String,
  pub expires: String,
  pub fields: Vec<Field>,
  secret: String,
  pub refresh: Refresh,
  /// 구글: 허용을 받은 계정 이메일과 받은 범위
  pub account: String,
  pub scopes: Vec<String>,
  pub created: u64,
  pub updated: u64,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Secret {
  pub values: HashMap<String, String>,
  /// 구글: 받아 둔 액세스 토큰
  pub access: String,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
struct Store {
  items: Vec<Item>,
  /// 끝나는 날 알림을 마지막으로 띄운 날
  notified: String,
}

static STORE: LazyLock<Mutex<Store>> = LazyLock::new(|| {
  let text = fs::read_to_string(store_path()).unwrap_or_default();
  Mutex::new(serde_json::from_str(&text).unwrap_or_default())
});

fn store() -> MutexGuard<'static, Store> {
  STORE.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn save(store: &Store) -> Result<(), String> {
  let path = store_path();
  fs::create_dir_all(dir()).map_err(|err| err.to_string())?;
  let temp = path.with_extension("tmp");
  let text = serde_json::to_string_pretty(store).map_err(|err| err.to_string())?;
  fs::write(&temp, text).map_err(|err| err.to_string())?;
  fs::rename(&temp, &path).map_err(|err| err.to_string())
}

fn seal(secret: &Secret) -> Result<String, String> {
  let bytes = serde_json::to_vec(secret).map_err(|err| err.to_string())?;
  Ok(B64.encode(vault::dpapi(&bytes, true)?))
}

pub fn unseal(item: &Item) -> Result<Secret, String> {
  if item.secret.is_empty() {
    return Ok(Secret::default());
  }
  let locked = B64.decode(&item.secret).map_err(|err| err.to_string())?;
  let bytes = vault::dpapi(&locked, false)?;
  serde_json::from_slice(&bytes).map_err(|err| err.to_string())
}

fn field(id: &str, label: &str, kind: &str) -> Field {
  Field {
    id: id.into(),
    label: label.into(),
    kind: kind.into(),
    ..Field::default()
  }
}

/// 종류마다 정해진 칸. 키·토큰은 에이전트가 보낸 칸이 없을 때 값 하나
fn preset(kind: &str) -> Vec<Field> {
  match kind {
    "google" => vec![
      field("client_id", "클라이언트 ID", "text"),
      field("client_secret", "클라이언트 보안 비밀", "secret"),
      field("refresh_token", "리프레시 토큰", "secret"),
    ],
    "meta" => vec![
      field("app_id", "앱 ID", "text"),
      field("app_secret", "앱 시크릿", "secret"),
      field("token", "장기 액세스 토큰", "secret"),
    ],
    "login" => vec![
      field("username", "아이디", "text"),
      field("password", "비밀번호", "secret"),
    ],
    _ => vec![field("value", "값", "secret")],
  }
}

pub fn valid_name(name: &str) -> bool {
  (1..=64).contains(&name.len())
    && name
      .chars()
      .all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c))
}

/// 환경 변수 이름: 영문 대문자·숫자·밑줄
fn env_name(text: &str) -> String {
  let name: String = text
    .chars()
    .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_uppercase() } else { '_' })
    .collect();
  if name.starts_with(|c: char| c.is_ascii_digit()) {
    format!("_{name}")
  } else {
    name
  }
}

/// 이 항목을 명령에 넣을 때의 (환경 변수, 칸 id). 구글·메타는 액세스 토큰 하나("@access")
pub fn env_of(item: &Item) -> Vec<(String, String)> {
  let base = env_name(&item.name);
  match item.kind.as_str() {
    "google" | "meta" => vec![(base, "@access".into())],
    "login" => Vec::new(),
    _ if item.fields.len() == 1 => {
      let only = &item.fields[0];
      let env = if only.env.is_empty() { base } else { env_name(&only.env) };
      vec![(env, only.id.clone())]
    }
    _ => item
      .fields
      .iter()
      .map(|field| {
        let env = if field.env.is_empty() {
          format!("{base}_{}", env_name(&field.id))
        } else {
          env_name(&field.env)
        };
        (env, field.id.clone())
      })
      .collect(),
  }
}

fn kind_label(kind: &str) -> &'static str {
  match kind {
    "google" => "구글 계정 연동(자동 갱신)",
    "meta" => "메타 계정 연동(자동 갱신)",
    "login" => "로그인",
    _ => "키·토큰",
  }
}

fn same_path(path: &str) -> String {
  path.replace('/', "\\").trim_end_matches('\\').to_lowercase()
}

/// 그 폴더(에이전트 작업 폴더)에서 쓸 수 있는 항목인가
pub fn usable(item: &Item, cwd: &Path) -> bool {
  if item.repo.is_empty() {
    return true;
  }
  let (repo, here) = (same_path(&item.repo), same_path(&cwd.to_string_lossy()));
  here == repo || here.starts_with(&format!("{repo}\\"))
}

/// 작업 폴더가 든 레포의 맨 위 폴더
pub fn repo_of(cwd: &str) -> String {
  if cwd.is_empty() {
    return String::new();
  }
  live::repo_root(&Path::new(cwd).join("_"))
    .to_string_lossy()
    .into_owned()
}

pub fn items() -> Vec<Item> {
  store().items.clone()
}

pub fn find(name: &str) -> Option<Item> {
  store()
    .items
    .iter()
    .find(|item| item.name.eq_ignore_ascii_case(name))
    .cloned()
}

pub fn get(id: &str) -> Option<Item> {
  store().items.iter().find(|item| item.id == id).cloned()
}

/// 항목 하나를 값과 함께 고친다(토큰 갱신 등)
pub fn modify(id: &str, change: impl FnOnce(&mut Item, &mut Secret)) -> Result<(), String> {
  let mut store = store();
  let item = store
    .items
    .iter_mut()
    .find(|item| item.id == id)
    .ok_or("보관함에 없는 항목")?;
  let mut secret = unseal(item)?;
  change(item, &mut secret);
  item.secret = seal(&secret)?;
  item.updated = now_ms();
  save(&store)
}

fn new_id() -> String {
  let mut bytes = [0u8; 8];
  let _ = getrandom::fill(&mut bytes);
  bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 구글에서 허용을 받아 온 결과 — 넣을 때 갱신 상태를 정상으로 둔다
pub struct Connected {
  pub access: String,
  pub until: u64,
  pub account: String,
  pub scopes: Vec<String>,
}

pub struct Draft {
  pub id: Option<String>,
  pub name: String,
  pub title: String,
  pub kind: String,
  pub memo: String,
  pub repo: String,
  pub site: String,
  pub expires: String,
  pub fields: Option<Vec<Field>>,
  pub values: HashMap<String, String>,
  pub connected: Option<Connected>,
}

/// 새로 넣거나 고친다. 고칠 때 빈 값은 원래 값을 그대로 둔다. 같은 이름이 있으면 그 항목을 바꾼다.
pub fn put(draft: Draft) -> Result<Item, String> {
  let name = draft.name.trim().to_string();
  if !valid_name(&name) {
    return Err("이름은 영문·숫자·_ . - 조합으로 64자까지 입력 가능".into());
  }
  if !valid_date(&draft.expires) {
    return Err("만료일 형식 오류 · 예: 2027-06-30".into());
  }
  if !matches!(draft.kind.as_str(), "key" | "google" | "meta" | "login") {
    return Err("지원하지 않는 종류".into());
  }
  let mut store = store();
  let index = match &draft.id {
    Some(id) => Some(
      store
        .items
        .iter()
        .position(|item| &item.id == id)
        .ok_or("보관함에 없는 항목")?,
    ),
    None => store
      .items
      .iter()
      .position(|item| item.name.eq_ignore_ascii_case(&name)),
  };
  let clash = store.items.iter().enumerate().any(|(at, item)| {
    item.name.eq_ignore_ascii_case(&name) && Some(at) != index
  });
  if clash {
    return Err(format!("이미 사용 중인 이름: 「{name}」"));
  }

  let mut item = index
    .map(|at| store.items[at].clone())
    .unwrap_or_else(|| Item {
      id: new_id(),
      created: now_ms(),
      ..Item::default()
    });
  let kind_changed = item.kind != draft.kind;
  let mut secret = if kind_changed { Secret::default() } else { unseal(&item)? };
  let fields = draft
    .fields
    .filter(|fields| !fields.is_empty())
    .unwrap_or_else(|| {
      if kind_changed || item.fields.is_empty() {
        preset(&draft.kind)
      } else {
        item.fields.clone()
      }
    });

  let mut changed = false;
  for field in &fields {
    let given = draft.values.get(&field.id).map(|value| value.trim()).unwrap_or("");
    if !given.is_empty() {
      changed |= secret.values.get(&field.id).map(String::as_str) != Some(given);
      secret.values.insert(field.id.clone(), given.to_string());
    } else if !secret.values.contains_key(&field.id) {
      return Err(format!("「{}」 입력 필요", field.label));
    }
  }
  secret.values.retain(|id, _| fields.iter().any(|field| &field.id == id));
  if changed || kind_changed {
    secret.access.clear();
    item.refresh = Refresh::default();
    item.account.clear();
    item.scopes.clear();
  }
  if let Some(connected) = draft.connected {
    secret.access = connected.access;
    item.refresh = Refresh {
      state: "ok".into(),
      at: now_ms(),
      message: String::new(),
      until: connected.until,
    };
    item.account = connected.account;
    item.scopes = connected.scopes;
  }

  item.name = name;
  item.title = if draft.title.trim().is_empty() {
    item.name.clone()
  } else {
    draft.title.trim().to_string()
  };
  item.kind = draft.kind;
  item.memo = draft.memo.trim().to_string();
  item.repo = draft.repo.trim().to_string();
  item.site = draft.site.trim().to_string();
  item.expires = draft.expires;
  item.fields = fields;
  item.secret = seal(&secret)?;
  item.updated = now_ms();
  match index {
    Some(at) => store.items[at] = item.clone(),
    None => store.items.push(item.clone()),
  }
  save(&store)?;
  drop(store);
  if matches!(item.kind.as_str(), "google" | "meta") && item.refresh.state.is_empty() {
    keyrefresh::kick(item.id.clone());
  }
  Ok(item)
}

/// 명령에 넣을 (환경 변수, 값). 구글은 액세스 토큰이 곧 끝나면 먼저 새로 받는다.
pub fn env_values(item: &Item, rename: Option<&str>) -> Result<Vec<(String, String)>, String> {
  if item.kind == "google" {
    keyrefresh::ensure(&item.id)?;
  }
  let item = get(&item.id).ok_or("보관함에 없는 항목")?;
  let secret = unseal(&item)?;
  let pairs: Vec<(String, String)> = env_of(&item)
    .into_iter()
    .map(|(env, id)| {
      let value = match (item.kind.as_str(), id.as_str()) {
        ("google", _) => secret.access.clone(),
        ("meta", _) => secret.values.get("token").cloned().unwrap_or_default(),
        _ => secret.values.get(&id).cloned().unwrap_or_default(),
      };
      (env, value)
    })
    .collect();
  if pairs.iter().any(|(_, value)| value.is_empty()) {
    return Err(format!("「{}」 값 없음 — 사용자에게 보관함 입력을 요청해야 함", item.name));
  }
  match (rename, pairs.as_slice()) {
    (Some(env), [(_, value)]) => Ok(vec![(env_name(env), value.clone())]),
    (Some(_), _) => Err(format!("「{}」 항목은 입력란이 여러 개라 환경 변수 이름을 바꿀 수 없음", item.name)),
    (None, _) => Ok(pairs),
  }
}

/* ── 사용 기록: 명령 실행·채우기는 보관함 기록, 로그인 사이트 방문은 작업실 중계 기록 ── */

pub fn log_event(mut entry: Value) {
  let (date, time) = workroom::local_now();
  entry["time"] = json!(format!("{date}T{time}"));
  let folder = dir().join("log");
  if fs::create_dir_all(&folder).is_err() {
    return;
  }
  let file = fs::OpenOptions::new()
    .create(true)
    .append(true)
    .open(folder.join(format!("runs-{date}.jsonl")));
  if let Ok(mut file) = file {
    let _ = writeln!(file, "{entry}");
  }
}

/// 최근 기록 파일들(새 것부터) — 60일치까지
fn recent_lines(folder: &Path, prefix: &str) -> Vec<Value> {
  let mut names: Vec<PathBuf> = fs::read_dir(folder)
    .map(|list| {
      list
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
          let name = path.file_name().map(|name| name.to_string_lossy().into_owned());
          name.is_some_and(|name| name.starts_with(prefix) && name.ends_with(".jsonl"))
        })
        .collect()
    })
    .unwrap_or_default();
  names.sort();
  names
    .iter()
    .rev()
    .take(60)
    .flat_map(|path| {
      let text = fs::read_to_string(path).unwrap_or_default();
      let mut lines: Vec<Value> = text
        .lines()
        .filter_map(|line| serde_json::from_str(line).ok())
        .collect();
      lines.reverse();
      lines
    })
    .collect()
}

fn host_of(address: &str) -> Option<String> {
  Url::parse(address).ok()?.host_str().map(|host| host.trim_start_matches("www.").to_string())
}

/// 항목 이름 → (누가, 언제). 로그인은 사용자 채우기와 에이전트가 그 사이트를 연 기록 중 나중 것
fn last_uses(items: &[Item]) -> HashMap<String, (String, String)> {
  let mut found: HashMap<String, (String, String)> = HashMap::new();
  for line in recent_lines(&dir().join("log"), "runs-") {
    let who = line["agent"].as_str().unwrap_or("").to_string();
    let time = line["time"].as_str().unwrap_or("").to_string();
    let names: Vec<String> = match line["kind"].as_str() {
      Some("fill") => vec![line["name"].as_str().unwrap_or("").to_lowercase()],
      _ if line["decision"] == "denied" || line["decision"] == "timeout" => Vec::new(),
      _ => line["keys"]
        .as_array()
        .map(|keys| keys.iter().filter_map(|key| key.as_str()).map(str::to_lowercase).collect())
        .unwrap_or_default(),
    };
    for name in names {
      found.entry(name).or_insert((who.clone(), time.clone()));
    }
  }
  let sites: Vec<(String, String)> = items
    .iter()
    .filter(|item| item.kind == "login")
    .filter_map(|item| Some((item.name.to_lowercase(), host_of(&item.site)?)))
    .collect();
  if !sites.is_empty() {
    for line in recent_lines(&workroom::data_dir().join("log"), "") {
      let Some(host) = line["url"].as_str().and_then(host_of) else {
        continue;
      };
      let time = line["time"].as_str().unwrap_or("").to_string();
      for (name, site) in &sites {
        if *site != host {
          continue;
        }
        let newer = found.get(name).is_none_or(|(_, seen)| *seen < time);
        if newer {
          let who = line["agent"].as_str().unwrap_or("").to_string();
          found.insert(name.clone(), (who, time.clone()));
        }
      }
    }
  }
  found
}

/* ── 기다리는 일: 키 요청(입력 창)·명령 허락·토큰 갱신 실패 ── */

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ask {
  id: u32,
  agent: String,
  #[serde(skip)]
  session: String,
  repo: String,
  doing: String,
  name: String,
  title: String,
  why: String,
  url: String,
  kind: String,
  fields: Vec<Field>,
  /// 구글: 에이전트가 미리 고른 쓸 곳(범위 주소)
  scopes: Vec<String>,
  at: u64,
  shown: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct RunAsk {
  id: u32,
  agent: String,
  #[serde(skip)]
  session: String,
  command: String,
  keys: Vec<String>,
  cwd: String,
  reason: String,
  at: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Failure {
  id: u32,
  item: String,
  title: String,
  message: String,
  at: u64,
}

enum Outcome {
  Saved(String),
  Refused,
  Allowed,
  Gone,
}

#[derive(Default)]
struct Pending {
  next: u32,
  asks: Vec<Ask>,
  runs: Vec<RunAsk>,
  failures: Vec<Failure>,
  waiters: HashMap<u32, Sender<Outcome>>,
}

impl Pending {
  /// 작업실 탭·로그인 요청 번호와 겹치지 않게 큰 수부터
  fn next_id(&mut self) -> u32 {
    self.next += 1;
    1_000_000 + self.next
  }

  fn finish(&mut self, id: u32, outcome: Outcome) {
    if let Some(waiter) = self.waiters.remove(&id) {
      let _ = waiter.send(outcome);
    }
  }
}

static PENDING: LazyLock<Mutex<Pending>> = LazyLock::new(Mutex::default);

fn pending() -> MutexGuard<'static, Pending> {
  PENDING.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 작업실 「내 차례」에 붙일 보관함 쪽 일
pub fn cards() -> Vec<Value> {
  let pending = pending();
  let asks = pending.asks.iter().map(|ask| {
    json!({ "kind": "key", "id": ask.id, "agent": ask.agent, "title": ask.title, "why": ask.why, "at": ask.at })
  });
  let runs = pending.runs.iter().map(|run| {
    json!({
      "kind": "run", "id": run.id, "agent": run.agent, "command": run.command,
      "keys": run.keys, "reason": run.reason, "at": run.at
    })
  });
  let failures = pending.failures.iter().map(|failure| {
    json!({
      "kind": "token", "id": failure.id, "title": failure.title,
      "message": failure.message, "at": failure.at
    })
  });
  asks.chain(runs).chain(failures).collect()
}

/// 작업실 로그인 요청 카드의 「보관함에서 채우기」 후보 — 같은 사이트의 로그인 항목
pub fn logins_for(address: &str) -> Vec<Value> {
  let Some(host) = host_of(address) else {
    return Vec::new();
  };
  store()
    .items
    .iter()
    .filter(|item| item.kind == "login" && host_of(&item.site).as_deref() == Some(host.as_str()))
    .map(|item| json!({ "id": item.id, "title": item.title }))
    .collect()
}

pub fn changed() {
  workroom::publish();
  if let Some(app) = APP.get() {
    let _ = app.emit_to("main", "vault-changed", ());
  }
}

/// 사용자에게 알린다 — 키 입력은 가져가지 않는다(작업실은 조용히 열고, 편집기에는 알림만)
fn announce(app: &AppHandle, event: &str, payload: Value) {
  let _ = workroom::open(app, true);
  workroom::alert(app);
  let _ = app.emit_to("main", event, payload);
  changed();
}

fn wait(id: u32, waiter: std::sync::mpsc::Receiver<Outcome>) -> Option<Outcome> {
  // 답이 오면 finish가 이미 거뒀다. 시간이 다 된 때만 내 자리를 치운다
  let outcome = waiter.recv_timeout(OWNER_WAIT).ok();
  if outcome.is_none() {
    pending().waiters.remove(&id);
  }
  outcome
}

pub fn start(app: &AppHandle) {
  let _ = APP.set(app.clone());
  keyrefresh::start();
}

/// 에이전트 세션이 끝나면 그 세션이 기다리던 요청을 거둔다
pub fn session_gone(session: &str) {
  let mut pending = pending();
  let gone: Vec<u32> = pending
    .asks
    .iter()
    .filter(|ask| ask.session == session)
    .map(|ask| ask.id)
    .chain(pending.runs.iter().filter(|run| run.session == session).map(|run| run.id))
    .collect();
  if gone.is_empty() {
    return;
  }
  pending.asks.retain(|ask| ask.session != session);
  pending.runs.retain(|run| run.session != session);
  for id in gone {
    pending.finish(id, Outcome::Gone);
  }
  drop(pending);
  changed();
}

/// 토큰 갱신 실패를 「내 차례」에 — 같은 항목의 카드가 이미 있으면 글만 고치고 다시 깜빡이지 않는다
pub fn fail(item: &Item, message: &str) {
  let fresh = {
    let mut pending = pending();
    match pending.failures.iter_mut().find(|failure| failure.item == item.id) {
      Some(failure) => {
        failure.message = message.to_string();
        false
      }
      None => {
        let id = pending.next_id();
        pending.failures.push(Failure {
          id,
          item: item.id.clone(),
          title: item.title.clone(),
          message: message.to_string(),
          at: now_ms(),
        });
        true
      }
    }
  };
  if let (true, Some(app)) = (fresh, APP.get()) {
    workroom::alert(app);
  }
  changed();
}

pub fn clear_failure(item_id: &str) {
  let removed = {
    let mut pending = pending();
    let before = pending.failures.len();
    pending.failures.retain(|failure| failure.item != item_id);
    before != pending.failures.len()
  };
  if removed {
    changed();
  } else if let Some(app) = APP.get() {
    let _ = app.emit_to("main", "vault-changed", ());
  }
}

/* ── 작업실 도구가 부르는 일 ── */

fn text_arg<'a>(args: &'a Value, name: &str) -> &'a str {
  args[name].as_str().map(str::trim).unwrap_or("")
}

/// key_request: 입력 창에 칸을 그려 사용자에게 받는다. 값은 에이전트에게 돌려주지 않는다.
pub fn request(app: &AppHandle, agent: &str, session: &str, cwd: &str, args: &Value) -> Result<String, String> {
  let name = text_arg(args, "name");
  if !valid_name(name) {
    return Err("name(에이전트가 참조할 이름)은 영문·숫자·_ . - 조합만 가능(예: cloudflare_pages_token)".into());
  }
  let kind = match text_arg(args, "kind") {
    "" => "key",
    kind @ ("key" | "google" | "meta") => kind,
    _ => return Err("kind는 key·google·meta 중 하나여야 함".into()),
  };
  let url = text_arg(args, "url");
  if !url.is_empty() && !url.starts_with("https://") && !url.starts_with("http://") {
    return Err("url은 http:// 또는 https://로 시작해야 함".into());
  }
  if !args["replace"].as_bool().unwrap_or(false) {
    if let Some(item) = find(name).filter(|item| usable(item, Path::new(cwd))) {
      return Ok(format!(
        "「{}」 항목은 이미 보관함에 있습니다. key_run의 keys에 \"{}\"를 지정해 사용합니다. 값이 틀렸거나 만료된 경우 replace: true로 다시 요청합니다.",
        item.name, item.name
      ));
    }
  }
  let fields = if kind == "key" { request_fields(&args["fields"])? } else { preset(kind) };
  let title = match text_arg(args, "title") {
    "" => name.to_string(),
    title => title.to_string(),
  };

  // 작업실 상태는 보관함 잠금 밖에서 읽는다(작업실 화면이 그리는 중에 보관함 쪽 일을 읽으므로 순서를 지킨다)
  let doing = workroom::doing_of(session);
  let (receiver, id) = {
    let mut pending = pending();
    let reuse = pending
      .asks
      .iter()
      .position(|ask| ask.agent == agent && ask.name.eq_ignore_ascii_case(name));
    let id = match reuse {
      Some(index) => pending.asks[index].id,
      None => pending.next_id(),
    };
    let ask = Ask {
      id,
      agent: agent.to_string(),
      session: session.to_string(),
      repo: repo_of(cwd),
      doing,
      name: name.to_string(),
      title: title.clone(),
      why: text_arg(args, "why").to_string(),
      url: url.to_string(),
      kind: kind.to_string(),
      fields,
      scopes: crate::googleauth::scopes_from(&args["scopes"]),
      at: now_ms(),
      shown: reuse.is_some_and(|index| pending.asks[index].shown),
    };
    match reuse {
      Some(index) => pending.asks[index] = ask,
      None => pending.asks.push(ask),
    }
    let (sender, receiver) = channel();
    pending.finish(id, Outcome::Gone);
    pending.waiters.insert(id, sender);
    (receiver, id)
  };
  workroom::set_doing(session, &format!("키 입력 대기 중 · {name}"));
  announce(app, "vault-ask-new", json!({ "id": id, "agent": agent, "title": title }));

  let answer = match wait(id, receiver) {
    Some(Outcome::Saved(saved)) => {
      let envs = find(&saved)
        .map(|item| env_of(&item).into_iter().map(|(env, _)| env).collect::<Vec<_>>().join(", "))
        .unwrap_or_default();
      Ok(format!(
        "입력 완료. 보관함 이름 「{saved}」 · 명령에 사용할 환경 변수 {envs}\nkey_run의 keys에 \"{saved}\"를 지정해 사용합니다. 값은 에이전트에게 전달되지 않습니다."
      ))
    }
    Some(Outcome::Refused) => Ok(format!(
      "사용자가 거부함 — 「{name}」 저장 안 됨. 값을 채팅으로 묻지 말고, 필요하면 사용자에게 이유를 설명해야 합니다."
    )),
    Some(Outcome::Allowed) | Some(Outcome::Gone) => Err("종료된 요청".into()),
    None => Ok(format!(
      "사용자가 15분 안에 입력하지 않았습니다. 요청은 「응답 대기」에 남아 있습니다. 나중에 key_list로 「{name}」 입력 여부를 확인하거나 key_request를 다시 호출하면 이어서 기다립니다."
    )),
  };
  workroom::set_doing(session, "대기 중");
  answer
}

/// 에이전트가 보낸 칸 설명 [{label, kind, hint, env}] — 없으면 값 하나
fn request_fields(given: &Value) -> Result<Vec<Field>, String> {
  let Some(list) = given.as_array().filter(|list| !list.is_empty()) else {
    return Ok(preset("key"));
  };
  if list.len() > 8 {
    return Err("입력란은 최대 8개".into());
  }
  let single = list.iter().filter(|item| item["kind"] != "date").count() == 1;
  list
    .iter()
    .enumerate()
    .map(|(index, item)| {
      let label = text_arg(item, "label");
      if label.is_empty() {
        return Err("fields의 label(입력란 이름) 입력 필요".to_string());
      }
      let kind = match text_arg(item, "kind") {
        "text" => "text",
        "date" => "date",
        _ => "secret",
      };
      let env = text_arg(item, "env").to_string();
      let id = match (kind, single, env.is_empty()) {
        ("date", ..) => format!("date{}", index + 1),
        (_, true, _) => "value".to_string(),
        (_, false, false) => env.to_lowercase(),
        _ => format!("f{}", index + 1),
      };
      Ok(Field {
        id,
        label: label.to_string(),
        kind: kind.to_string(),
        hint: text_arg(item, "hint").to_string(),
        env,
      })
    })
    .collect()
}

/// key_list: 이 폴더에서 쓸 수 있는 항목의 이름·종류·끝나는 날·환경 변수(값은 없음)
pub fn list_for(cwd: &str) -> String {
  let here = Path::new(cwd);
  let lines: Vec<String> = items()
    .iter()
    .filter(|item| item.kind != "login" && usable(item, here))
    .map(|item| {
      let envs: Vec<String> = env_of(item).into_iter().map(|(env, _)| env).collect();
      let ends = if item.expires.is_empty() { "정하지 않음".to_string() } else { item.expires.clone() };
      let state = match item.refresh.state.as_str() {
        "failed" => " · 토큰 갱신 실패(사용자에게 알림)",
        _ => "",
      };
      let account = if item.account.is_empty() { String::new() } else { format!(" · 계정 {}", item.account) };
      format!(
        "- {} — {} · {} · 만료일 {ends} · 환경 변수 {}{account}{state}",
        item.name,
        item.title,
        kind_label(&item.kind),
        envs.join(", ")
      )
    })
    .collect();
  if lines.is_empty() {
    return "이 레포에서 사용할 수 있는 키가 없습니다. 필요하면 key_request로 사용자에게 요청합니다.".into();
  }
  format!(
    "보관함 키 {}개(값은 제공하지 않음 — key_run의 keys에 이름을 지정해 사용)\n{}",
    lines.len(),
    lines.join("\n")
  )
}

/// 값을 찍으려는 명령: 「내 차례」에 올리고 허락을 기다린다
pub fn ask_run(app: &AppHandle, agent: &str, session: &str, command: &str, keys: &[String], cwd: &str, reason: &str) -> Option<bool> {
  let (receiver, id) = {
    let mut pending = pending();
    let id = pending.next_id();
    pending.runs.push(RunAsk {
      id,
      agent: agent.to_string(),
      session: session.to_string(),
      command: command.to_string(),
      keys: keys.to_vec(),
      cwd: cwd.to_string(),
      reason: reason.to_string(),
      at: now_ms(),
    });
    let (sender, receiver) = channel();
    pending.waiters.insert(id, sender);
    (receiver, id)
  };
  workroom::set_doing(session, "명령 허용 대기 중");
  announce(app, "vault-run-ask", json!({ "id": id, "agent": agent }));
  let outcome = wait(id, receiver);
  pending().runs.retain(|run| run.id != id);
  changed();
  match outcome {
    Some(Outcome::Allowed) => Some(true),
    Some(_) => Some(false),
    None => None,
  }
}

/* ── 편집기·작업실 화면이 부르는 명령 ── */

/// 값을 다루는 명령은 편집기 창에서만 받는다(작업실 화면·브라우저 탭은 거절)
pub fn owner_only(webview: &Webview) -> Result<(), String> {
  if webview.label() == "main" {
    Ok(())
  } else {
    Err("보관함은 편집기 창에서만 열 수 있음".into())
  }
}

fn tail_of(item: &Item) -> String {
  if item.kind != "key" {
    return String::new();
  }
  let secret = unseal(item).unwrap_or_default();
  let value = item
    .fields
    .iter()
    .find(|field| field.kind == "secret")
    .and_then(|field| secret.values.get(&field.id))
    .cloned()
    .unwrap_or_default();
  let chars: Vec<char> = value.chars().collect();
  if chars.len() < 12 {
    return String::new();
  }
  chars[chars.len() - 4..].iter().collect()
}

#[tauri::command]
pub fn vault_list(webview: Webview) -> Result<Value, String> {
  owner_only(&webview)?;
  let items = items();
  let uses = last_uses(&items);
  let list: Vec<Value> = items
    .iter()
    .map(|item| {
      let used = uses.get(&item.name.to_lowercase());
      json!({
        "id": item.id, "name": item.name, "title": item.title, "kind": item.kind,
        "memo": item.memo, "repo": item.repo, "site": item.site, "expires": item.expires,
        "daysLeft": days_left(&item.expires), "fields": item.fields, "refresh": item.refresh,
        "account": item.account, "scopes": item.scopes,
        "tail": tail_of(item),
        "envs": env_of(item).into_iter().map(|(env, _)| env).collect::<Vec<_>>(),
        "lastUse": used.map(|(who, time)| json!({ "who": who, "time": time })),
      })
    })
    .collect();
  Ok(json!({ "items": list, "today": today(), "dir": dir() }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveInput {
  id: Option<String>,
  name: String,
  title: String,
  kind: String,
  #[serde(default)]
  memo: String,
  #[serde(default)]
  repo: String,
  #[serde(default)]
  site: String,
  #[serde(default)]
  expires: String,
  #[serde(default)]
  values: HashMap<String, String>,
}

#[tauri::command]
pub fn vault_save(webview: Webview, input: SaveInput) -> Result<String, String> {
  owner_only(&webview)?;
  let item = put(Draft {
    id: input.id,
    name: input.name,
    title: input.title,
    kind: input.kind,
    memo: input.memo,
    repo: input.repo,
    site: input.site,
    expires: input.expires,
    fields: None,
    values: input.values,
    connected: None,
  })?;
  clear_failure(&item.id);
  changed();
  Ok(item.id)
}

#[tauri::command]
pub fn vault_delete(webview: Webview, id: String) -> Result<(), String> {
  owner_only(&webview)?;
  {
    let mut store = store();
    store.items.retain(|item| item.id != id);
    save(&store)?;
  }
  clear_failure(&id);
  changed();
  Ok(())
}

/// 사용자가 누를 때만 잠깐 보기
#[tauri::command]
pub fn vault_reveal(webview: Webview, id: String) -> Result<Vec<Value>, String> {
  owner_only(&webview)?;
  let item = get(&id).ok_or("보관함에 없는 항목")?;
  let secret = unseal(&item)?;
  let mut shown: Vec<Value> = item
    .fields
    .iter()
    .map(|field| json!({ "label": field.label, "value": secret.values.get(&field.id).cloned().unwrap_or_default() }))
    .collect();
  if !secret.access.is_empty() {
    shown.push(json!({ "label": "지금 액세스 토큰", "value": secret.access }));
  }
  Ok(shown)
}

#[tauri::command]
pub async fn vault_refresh_now(webview: Webview, id: String) -> Result<(), String> {
  owner_only(&webview)?;
  tauri::async_runtime::spawn_blocking(move || keyrefresh::refresh(&id))
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn vault_asks(webview: Webview) -> Result<Vec<Ask>, String> {
  owner_only(&webview)?;
  Ok(pending().asks.clone())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskAnswer {
  id: u32,
  name: String,
  title: String,
  #[serde(default)]
  expires: String,
  #[serde(default)]
  repo: String,
  values: HashMap<String, String>,
}

#[tauri::command]
pub fn vault_ask_answer(webview: Webview, answer: AskAnswer) -> Result<(), String> {
  owner_only(&webview)?;
  let ask = pending()
    .asks
    .iter()
    .find(|ask| ask.id == answer.id)
    .cloned()
    .ok_or("이미 종료된 요청")?;
  let date = ask
    .fields
    .iter()
    .filter(|field| field.kind == "date")
    .filter_map(|field| answer.values.get(&field.id))
    .map(|value| value.trim().to_string())
    .find(|value| !value.is_empty());
  let expires = if answer.expires.trim().is_empty() {
    date.unwrap_or_default()
  } else {
    answer.expires.trim().to_string()
  };
  let fields: Vec<Field> = ask.fields.iter().filter(|field| field.kind != "date").cloned().collect();
  let existing = find(&answer.name).map(|item| item.id);
  let item = put(Draft {
    id: existing,
    name: answer.name,
    title: answer.title,
    kind: ask.kind.clone(),
    memo: ask.why.clone(),
    repo: answer.repo,
    site: String::new(),
    expires,
    fields: Some(fields),
    values: answer.values,
    connected: None,
  })?;
  settle(ask.id, &item);
  Ok(())
}

/// 키 요청 하나를 「넣었어요」로 끝낸다
pub fn settle(ask_id: u32, item: &Item) {
  let agent = {
    let mut pending = pending();
    let agent = pending.asks.iter().find(|ask| ask.id == ask_id).map(|ask| ask.agent.clone());
    pending.asks.retain(|ask| ask.id != ask_id);
    pending.finish(ask_id, Outcome::Saved(item.name.clone()));
    agent
  };
  log_event(json!({ "kind": "put", "agent": "owner", "name": item.name, "for": agent.unwrap_or_default() }));
  changed();
}

/// 구글 허용 받기가 키 요청에 답할 때 쓸 요청 정보(에이전트·이유·종류)
pub fn ask_of(ask_id: u32) -> Option<(String, String)> {
  pending()
    .asks
    .iter()
    .find(|ask| ask.id == ask_id && ask.kind == "google")
    .map(|ask| (ask.agent.clone(), ask.why.clone()))
}

#[tauri::command]
pub fn vault_ask_cancel(id: u32) {
  {
    let mut pending = pending();
    pending.asks.retain(|ask| ask.id != id);
    pending.finish(id, Outcome::Refused);
  }
  changed();
}

/// 「입력 창 열기」 — 사용자가 누른 때라 편집기 창을 앞으로 가져와 입력 창을 띄운다
#[tauri::command]
pub fn vault_ask_show(app: AppHandle, id: u32) -> Result<(), String> {
  {
    let mut pending = pending();
    let ask = pending
      .asks
      .iter_mut()
      .find(|ask| ask.id == id)
      .ok_or("이미 종료된 요청")?;
    ask.shown = true;
  }
  workroom::reveal_main(&app);
  let _ = app.emit_to("main", "vault-ask-show", id);
  Ok(())
}

#[tauri::command]
pub fn vault_run_decide(id: u32, allow: bool) {
  {
    let mut pending = pending();
    pending.runs.retain(|run| run.id != id);
    pending.finish(id, if allow { Outcome::Allowed } else { Outcome::Refused });
  }
  changed();
}

#[tauri::command]
pub fn vault_dismiss(id: u32) {
  pending().failures.retain(|failure| failure.id != id);
  changed();
}

/// 보관함 화면 열기(작업실의 토큰 실패 카드에서) — 편집기 창을 앞으로
#[tauri::command]
pub fn vault_open(app: AppHandle) {
  workroom::reveal_main(&app);
  let _ = app.emit_to("main", "vault-open", ());
}

/// 끝나는 날이 가깝거나 갱신에 실패한 항목 — 편집기 창이 보일 때 하루 한 번만 돌려준다
#[tauri::command]
pub fn vault_notice(webview: Webview) -> Result<Vec<Value>, String> {
  owner_only(&webview)?;
  let visible = webview.app_handle().get_webview_window("main").is_some_and(|window| {
    window.is_visible().unwrap_or(false)
  });
  if !visible || workroom::in_background() {
    return Ok(Vec::new());
  }
  let mut store = store();
  let today = today();
  if store.notified == today {
    return Ok(Vec::new());
  }
  let due: Vec<Value> = store
    .items
    .iter()
    .filter_map(|item| {
      let days = days_left(&item.expires);
      let soon = days.is_some_and(|days| days <= SOON_DAYS);
      let failed = item.refresh.state == "failed";
      (soon || failed).then(|| json!({ "title": item.title, "days": days, "failed": failed }))
    })
    .collect();
  if !due.is_empty() {
    store.notified = today;
    save(&store)?;
  }
  Ok(due)
}

/// 로그인 채우기 — 사용자가 작업실에서 로그인하는 중(손 모드)일 때만, 보고 있는 탭의 로그인 칸에
#[tauri::command]
pub fn vault_fill(app: AppHandle, id: String) -> Result<(), String> {
  let item = get(&id).filter(|item| item.kind == "login").ok_or("로그인 항목이 아님")?;
  let label = workroom::fill_target()
    .ok_or("작업실에서 「이 창에서 로그인」(직접 제어 모드) 선택 후 입력 가능")?;
  let webview = app.get_webview(&label).ok_or("작업실 탭을 찾을 수 없음")?;
  let secret = unseal(&item)?;
  let value = |id: &str| serde_json::to_string(secret.values.get(id).map(String::as_str).unwrap_or("")).unwrap_or_default();
  let script = FILL_SCRIPT
    .replace("__USER__", &value("username"))
    .replace("__PASS__", &value("password"));
  webview.eval(&script).map_err(|err| err.to_string())?;
  log_event(json!({ "kind": "fill", "agent": "owner", "name": item.name }));
  let _ = app.emit_to("main", "vault-changed", ());
  Ok(())
}

/// 보이는 비밀번호 칸과 그 앞 아이디 칸에 넣고, 페이지가 알아채게 입력 사건을 보낸다
const FILL_SCRIPT: &str = r#"(() => {
  const user = __USER__;
  const pass = __PASS__;
  const visible = (input) => input.offsetParent !== null && !input.disabled && !input.readOnly;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
  const put = (input, value) => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const inputs = [...document.querySelectorAll("input")].filter(visible);
  const password = inputs.find((input) => input.type === "password");
  const named = inputs.filter((input) => ["text", "email", "tel", ""].includes(input.type));
  const before = password
    ? named.filter((input) => input.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING)
    : named;
  const account = before.at(-1) || (password ? null : named[0]);
  if (account && user) put(account, user);
  if (password && pass) put(password, pass);
})();"#;
