// 코단스 — 직접 전송 인쇄 창구: 화면이 만든 인쇄 자료를 파일로 받아 두고, 프린터로 보내는 일을 화면과 따로 돌린다.
// 화면이 꺼지거나 다시 그려져도 전송은 이어진다. PC와 휴대폰이 함께 쓴다 (2026-12-24)
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Map, Value as Json};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};

use crate::ipp::{self, phase, Address, Job, Status, Ticket, Value};

/// 보내는 중인 일. 직접 전송(ipp.rs)과 PC의 윈도우 대기열(winprint.rs)을 화면이 똑같이 다루게 한다
pub trait Work: Send + Sync {
  fn status(&self) -> Status;
  fn cancel(&self);
  /// 결과를 더 묻지 않는다. 보내던 것은 끝까지 보낸다
  fn leave(&self);
}

impl Work for Job {
  fn status(&self) -> Status {
    Job::status(self)
  }

  fn cancel(&self) {
    Job::cancel(self);
  }

  fn leave(&self) {
    Job::leave(self);
  }
}

#[derive(Default)]
pub struct PrintState {
  jobs: Mutex<HashMap<String, Arc<dyn Work>>>,
  count: AtomicU32,
}

impl PrintState {
  fn job(&self, id: &str) -> Option<Arc<dyn Work>> {
    self.jobs.lock().ok()?.get(id).cloned()
  }
}

/// 진행이 바뀔 때마다 부른다. 휴대폰은 화면이 꺼져 있어도 알림으로 보여 준다
pub struct Watcher(pub Box<dyn Fn(&Status) + Send + Sync>);

/// 인쇄 자료를 두는 자리. 앱이 꺼지며 남은 것은 다음에 인쇄할 때 지운다
fn spool_dir(app: &AppHandle) -> Result<PathBuf, String> {
  let cache = app.path().app_cache_dir().map_err(|error| error.to_string())?;
  Ok(cache.join("print"))
}

/// 화면이 준 번호가 파일 이름으로 쓰이므로 이 앱이 만든 모양만 받는다
pub(crate) fn spool_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
  let ours = !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-');
  if !ours {
    return Err("인쇄 자료를 찾을 수 없어요".into());
  }
  Ok(spool_dir(app)?.join(id))
}

/// 함께 떠 있는 다른 코단스가 보내는 중일 수 있어 하루 지난 것만 지운다
pub(crate) fn drop_old(folder: &Path) {
  for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
    let age = entry.metadata().and_then(|about| about.modified()).map(|time| time.elapsed());
    if matches!(age, Ok(Ok(age)) if age > Duration::from_secs(24 * 60 * 60)) {
      let _ = fs::remove_file(entry.path());
    }
  }
}

/// 빈 인쇄 자료 하나를 만들고 번호를 준다
#[tauri::command]
pub fn print_spool_new(app: AppHandle, state: State<PrintState>) -> Result<String, String> {
  let count = state.count.fetch_add(1, Ordering::Relaxed);
  let folder = spool_dir(&app)?;
  if count == 0 {
    drop_old(&folder);
  }
  fs::create_dir_all(&folder).map_err(|error| error.to_string())?;
  let id = format!("{}-{count}", std::process::id());
  fs::write(folder.join(&id), []).map_err(|error| error.to_string())?;
  Ok(id)
}

/// 인쇄 자료 끝에 이어 붙인다(base64). 큰 문서는 나눠서 여러 번 부른다
#[tauri::command(async)]
pub fn print_spool_add(app: AppHandle, id: String, data: String) -> Result<(), String> {
  let bytes = STANDARD.decode(data).map_err(|error| error.to_string())?;
  OpenOptions::new()
    .append(true)
    .open(spool_path(&app, &id)?)
    .and_then(|mut file| file.write_all(&bytes))
    .map_err(|error| format!("인쇄 자료를 저장하지 못했어요 — {error}"))
}

/// 휴대폰의 화면 밖 웹뷰가 이 자리에 적은 PDF를 화면에 준다
#[cfg(mobile)]
#[tauri::command(async)]
pub fn print_spool_read(app: AppHandle, id: String) -> Result<tauri::ipc::Response, String> {
  fs::read(spool_path(&app, &id)?).map(tauri::ipc::Response::new).map_err(|error| error.to_string())
}

#[tauri::command]
pub fn print_spool_drop(app: AppHandle, id: String) -> Result<(), String> {
  let _ = fs::remove_file(spool_path(&app, &id)?);
  Ok(())
}

/// 프린터의 등록 정보를 이름별 값 목록으로. 주소가 틀렸거나 응답이 없으면 오류
#[tauri::command(async)]
pub fn printer_ask(address: String) -> Result<Json, String> {
  let address = Address::parse(&address).ok_or("프린터 주소가 아니에요")?;
  let reply = ipp::printer_info(&address).map_err(|error| error.to_string())?;
  let plain = |value: &Value| match value {
    Value::Integer(number) => json!(number),
    Value::Boolean(flag) => json!(flag),
    Value::Range(from, to) => json!([from, to]),
    Value::Text(text) => json!(text),
  };
  let mut found = Map::new();
  for item in &reply.attributes {
    found.insert(item.name.clone(), item.values.iter().map(plain).collect());
  }
  found.insert("address".into(), json!(address.http()));
  Ok(Json::Object(found))
}

#[derive(Deserialize)]
pub struct Order {
  address: String,
  uuid: String,
  name: String,
  format: String,
  copies: i32,
  sides: String,
  color: String,
  media: String,
  ranges: Vec<(i32, i32)>,
}

/// 인쇄 자료를 보내는 일을 따로 돌리고 바로 돌아온다. 끝나면 자료를 지운다
pub fn start(
  app: &AppHandle,
  state: &PrintState,
  id: String,
  job: Arc<dyn Work>,
  run: impl FnOnce(&Path) + Send + 'static,
) -> Result<(), String> {
  let path = spool_path(app, &id)?;
  state.jobs.lock().map_err(|error| error.to_string())?.insert(id, job.clone());
  watch(app, job);
  std::thread::spawn(move || {
    run(&path);
    let _ = fs::remove_file(path);
  });
  Ok(())
}

/// 네트워크 프린터로 직접 보낸다. 진행은 print_status로 본다
#[tauri::command]
pub fn print_send(
  app: AppHandle,
  state: State<PrintState>,
  id: String,
  order: Order,
) -> Result<(), String> {
  let address = Address::parse(&order.address).ok_or("프린터 주소가 아니에요")?;
  let uuid = order.uuid;
  let ticket = Ticket {
    name: order.name,
    format: order.format,
    copies: order.copies,
    sides: order.sides,
    color: order.color,
    media: order.media,
    ranges: order.ranges,
  };
  let job = Arc::new(Job::default());
  start(&app, &state, id, job.clone(), move |path| job.run(&address, &uuid, &ticket, path))
}

fn finished(status: &Status) -> bool {
  !matches!(status.phase, "" | phase::CONNECT | phase::SEND | phase::PRINT)
}

fn watch(app: &AppHandle, job: Arc<dyn Work>) {
  let app = app.clone();
  if app.try_state::<Watcher>().is_none() {
    return;
  }
  std::thread::spawn(move || loop {
    let status = job.status();
    (app.state::<Watcher>().0)(&status);
    if finished(&status) {
      return;
    }
    std::thread::sleep(Duration::from_secs(1));
  });
}

#[tauri::command]
pub fn print_status(state: State<PrintState>, id: String) -> Option<Json> {
  let status = state.job(&id)?.status();
  Some(json!({
    "phase": status.phase,
    "sent": status.sent,
    "total": status.total,
    "pages": status.pages,
    "reasons": status.reasons,
    "detail": status.detail,
  }))
}

/// 이 문서의 작업만 취소한다
#[tauri::command]
pub fn print_cancel(state: State<PrintState>, id: String) {
  if let Some(job) = state.job(&id) {
    job.cancel();
  }
}

/// 진행 카드를 닫았다. 보내던 것은 끝까지 보내고 결과만 더 묻지 않는다
#[tauri::command]
pub fn print_leave(state: State<PrintState>, id: String) {
  let job = state.jobs.lock().ok().and_then(|mut jobs| jobs.remove(&id));
  if let Some(job) = job {
    job.leave();
  }
}
