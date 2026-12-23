// 코단스 — 에이전트 작업실 창: 편집기와 따로 뜨는 먹색 창. 에이전트가 조종하는 브라우저 탭(따로 된 화면 엔진), 사장님 차례·손 모드, 여닫기 규칙 (2026-12-07)
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{LazyLock, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::image::Image;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder};
use tauri::window::WindowBuilder;
use tauri::{
  AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize, Manager, Theme, Url, WebviewUrl,
  WindowEvent, Wry,
};
use tokio::sync::watch;

use crate::{keyvault, live, localhttp};

const WINDOW: &str = "workroom";
const UI: &str = "workroom-ui";
const TAB: &str = "workroom-tab-";
const AUMID: &str = "kr.hansbridge.editor.c.workroom";
const BASE_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
const ICON: &[u8] = include_bytes!("../icons/workroom.png");
const SESSION_TIMEOUT: Duration = Duration::from_secs(70);
/// 끊긴 에이전트를 「지금 일하는 에이전트」에 회색으로 남겨 두는 시간
const FORGET_AFTER: Duration = Duration::from_secs(300);
const VK_F8: u32 = 0x77;

/* ── 설정: 통로 번호·자료 폴더 (시험용 실행은 환경 변수로 바꾼다) ── */

/// 시험용 실행에서 편집기 화면 엔진이 쓰는 자료 폴더·인자(환경 변수로 받은 것)
static ISOLATED: OnceLock<Option<(PathBuf, String)>> = OnceLock::new();
/// --background로 떠서 편집기 창을 아직 보이지 않은 상태
static BACKGROUND: AtomicBool = AtomicBool::new(false);
static APP: OnceLock<AppHandle> = OnceLock::new();

/// 앱 시작 때 부른다. 시험용 실행이면 편집기 화면 엔진 설정을 기억해 둔다.
pub fn remember_isolated(isolated: bool) {
  let value = isolated.then(|| {
    let dir = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").map(PathBuf::from)?;
    let args = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS").unwrap_or_default();
    Some((dir, args))
  });
  let _ = ISOLATED.set(value.flatten());
}

pub fn isolated() -> bool {
  std::env::var_os("HANSEDITOR_ISOLATED").is_some()
}

/// 시험용 실행은 따로 정하지 않아도 진짜 번호와 겹치지 않는 번호를 쓴다
fn env_port(name: &str, real: u16, test: u16) -> u16 {
  std::env::var(name)
    .ok()
    .and_then(|value| value.parse().ok())
    .unwrap_or(if isolated() { test } else { real })
}

pub fn browser_port() -> u16 {
  env_port("HANSEDITOR_WORKROOM_PORT", 39222, 39333)
}

pub fn relay_port() -> u16 {
  env_port("HANSEDITOR_RELAY_PORT", 39200, 39300)
}

pub fn control_port() -> u16 {
  env_port("HANSEDITOR_CONTROL_PORT", 39201, 39301)
}

fn idle_limit() -> Duration {
  let seconds = std::env::var("HANSEDITOR_WORKROOM_IDLE")
    .ok()
    .and_then(|value| value.parse().ok())
    .unwrap_or(600);
  Duration::from_secs(seconds)
}

/// 작업실 자료 폴더 — 브라우저 저장소(로그인 상태), 기록, 열쇠, 설정 백업이 여기 모인다
pub fn data_dir() -> PathBuf {
  if let Some(dir) = std::env::var_os("HANSEDITOR_WORKROOM_DIR") {
    return dir.into();
  }
  if let Some(Some((dir, _))) = ISOLATED.get() {
    return dir.with_extension("workroom");
  }
  if isolated() {
    if let Some(dir) = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER") {
      return PathBuf::from(dir).with_extension("workroom");
    }
  }
  let local = std::env::var_os("LOCALAPPDATA").unwrap_or_default();
  PathBuf::from(local)
    .join("kr.hansbridge.editor.c")
    .join("workroom")
}

pub fn set_background(background: bool) {
  BACKGROUND.store(background, Ordering::Relaxed);
}

pub fn in_background() -> bool {
  BACKGROUND.load(Ordering::Relaxed)
}

/// 사장님이 C를 켰을 때: 숨겨 둔 편집기 창을 보이거나, 닫혀 있으면 새로 만든다
pub fn reveal_main(app: &AppHandle) {
  set_background(false);
  crate::tray::set_hidden_start(false);
  crate::editorwins::reveal_extras(app);
  if let Some(window) = app.get_webview_window("main") {
    let _ = window.unminimize();
    crate::memory::apply(&window, false);
    // 시험용 창은 쓰고 있는 사람의 키 입력을 가져가지 않는다
    if isolated() {
      if let Ok(handle) = window.hwnd() {
        show_quietly(handle.0 as isize);
      }
      return;
    }
    let _ = window.show();
    let _ = window.set_focus();
    return;
  }
  let app = app.clone();
  std::thread::spawn(move || {
    if let Some(config) = app.config().app.windows.first().cloned() {
      if let Ok(builder) = tauri::WebviewWindowBuilder::from_config(&app, &config) {
        let _ = builder.build();
      }
    }
  });
}

/* ── 작업실 상태 ── */

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Tab {
  id: u32,
  /// "browser"(에이전트 브라우저) · "live"(실시간 보기)
  kind: &'static str,
  title: String,
  address: String,
  owner: Option<String>,
  pinned: bool,
  #[serde(skip)]
  target: Option<String>,
  /// 이 탭을 만든 중계 연결(에이전트 브라우저 도구 하나) — 그 연결에만 보이고 그 연결이 끊기면 닫힌다
  #[serde(skip)]
  link: Option<u64>,
  live: Option<LiveInfo>,
}

/// 실시간 보기 탭이 보는 레포와 원본·미리보기·개발 서버, 방금 바뀐 파일
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LiveInfo {
  root: String,
  file: Option<String>,
  page: Option<String>,
  #[serde(skip)]
  server_key: Option<String>,
  server: Option<live::ServerView>,
  recent: Vec<Recent>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Recent {
  path: String,
  rel: String,
  at: u64,
  count: u32,
}

const RECENT_KEEP: usize = 8;

struct Session {
  id: String,
  agent: String,
  repo: String,
  doing: String,
  alive: bool,
  seen: Instant,
  seen_at: u64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LoginRequest {
  id: u32,
  agent: String,
  site: String,
  url: String,
  reason: String,
  at: u64,
  started: bool,
  #[serde(skip)]
  tab: Option<u32>,
}

struct Room {
  open: bool,
  tabs: Vec<Tab>,
  active: Option<u32>,
  next_id: u32,
  layout: (f64, f64, f64, f64),
  sessions: Vec<Session>,
  /// 에이전트 이름 → 지금 붙어 있는 중계 연결 수
  links: HashMap<String, usize>,
  last_action: Option<(String, u64)>,
  requests: Vec<LoginRequest>,
  hand: bool,
  /// 연결이 모두 끊긴 때나 사장님이 마지막으로 만진 때 — 닫기 시계가 여기서 잰다
  quiet_since: Instant,
  sites_day: String,
  sites: HashSet<String>,
  touched: Instant,
}

static ROOM: LazyLock<Mutex<Room>> = LazyLock::new(|| {
  Mutex::new(Room {
    open: false,
    tabs: Vec::new(),
    active: None,
    next_id: 0,
    layout: (260.0, 80.0, 880.0, 792.0),
    sessions: Vec::new(),
    links: HashMap::new(),
    last_action: None,
    requests: Vec::new(),
    hand: false,
    quiet_since: Instant::now(),
    sites_day: String::new(),
    sites: HashSet::new(),
    touched: Instant::now(),
  })
});

/// 사장님 손 모드 — 중계가 지켜보다 켜지면 에이전트 명령을 쌓아 둔다
pub static HAND: LazyLock<watch::Sender<bool>> = LazyLock::new(|| watch::channel(false).0);
/// 손 모드 동안 쌓인 에이전트 명령 수
pub static QUEUED: AtomicUsize = AtomicUsize::new(0);
/// 탭은 하나씩 만든다 — 원격 조종 통로 목록에 새로 나타난 탭이 방금 만든 탭이다
static CREATING: Mutex<()> = Mutex::new(());
static OPENING: Mutex<()> = Mutex::new(());

fn room() -> MutexGuard<'static, Room> {
  ROOM.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn now_ms() -> u64 {
  SystemTime::now()
    .duration_since(UNIX_EPOCH)
    .map(|time| time.as_millis() as u64)
    .unwrap_or(0)
}

/// 이 PC 시각으로 (날짜, 시:분:초)
pub fn local_now() -> (String, String) {
  let time = unsafe { windows::Win32::System::SystemInformation::GetLocalTime() };
  (
    format!("{:04}-{:02}-{:02}", time.wYear, time.wMonth, time.wDay),
    format!("{:02}:{:02}:{:02}", time.wHour, time.wMinute, time.wSecond),
  )
}

impl Room {
  fn agents(&self) -> Vec<Value> {
    let mut shown = HashSet::new();
    // 끊긴 세션은 같은 에이전트·레포의 더 새 세션이 있으면 숨긴다 — 끝난 세션 줄이 쌓이지 않게
    let superseded = |session: &Session| {
      !session.alive
        && self.sessions.iter().any(|other| {
          other.id != session.id
            && other.agent == session.agent
            && other.repo == session.repo
            && (other.alive || other.seen_at > session.seen_at)
        })
    };
    let mut list: Vec<Value> = self
      .sessions
      .iter()
      .filter(|session| !superseded(session))
      .map(|session| {
        shown.insert(session.agent.clone());
        let linked = self.links.contains_key(&session.agent);
        let doing = match (session.alive, linked) {
          (false, _) => "연결 끊김".to_string(),
          (true, true) => "브라우저 제어 중".to_string(),
          (true, false) => session.doing.clone(),
        };
        json!({
          "agent": session.agent,
          "repo": session.repo,
          "doing": doing,
          "alive": session.alive,
          "files": self.recent_files(&session.agent),
        })
      })
      .collect();
    // 작업실 도구 없이 브라우저 도구만 붙인 에이전트도 보인다
    for agent in self.links.keys().filter(|agent| !shown.contains(*agent)) {
      list.push(json!({ "agent": agent, "repo": "", "doing": "브라우저 제어 중", "alive": true }));
    }
    list.sort_by_key(|item| !item["alive"].as_bool().unwrap_or(false));
    list
  }

  /// 그 에이전트의 실시간 보기 탭들에서 방금 바뀐 파일 세 개
  fn recent_files(&self, agent: &str) -> Vec<Value> {
    let mut files: Vec<(u32, &Recent)> = self
      .tabs
      .iter()
      .filter(|tab| tab.owner.as_deref() == Some(agent))
      .filter_map(|tab| tab.live.as_ref().map(|live| (tab.id, live)))
      .flat_map(|(id, live)| live.recent.iter().map(move |recent| (id, recent)))
      .collect();
    files.sort_by_key(|(_, recent)| std::cmp::Reverse(recent.at));
    files
      .into_iter()
      .take(3)
      .map(|(tab, recent)| json!({ "tab": tab, "path": recent.path, "rel": recent.rel, "at": recent.at }))
      .collect()
  }

  /// 화면에 보낼 탭 — 실시간 보기 탭에는 개발 서버의 지금 상태를 채운다
  fn tabs_view(&self) -> Vec<Tab> {
    self
      .tabs
      .iter()
      .cloned()
      .map(|mut tab| {
        if let Some(live) = tab.live.as_mut() {
          live.server = live.server_key.as_deref().and_then(live::server_view);
        }
        tab
      })
      .collect()
  }

  /// 사장님 차례: 로그인 요청(같은 사이트의 보관함 로그인으로 채우기 후보 포함)과 보관함 쪽 일(키 요청·명령 허락·토큰 실패)
  fn turns(&self) -> Vec<Value> {
    let logins = self.requests.iter().map(|item| {
      let mut card = json!(item);
      card["kind"] = json!("login");
      card["fills"] = json!(keyvault::logins_for(&item.url));
      card
    });
    logins.chain(keyvault::cards()).collect()
  }

  fn view(&self) -> Value {
    json!({
      "open": self.open,
      "tabs": self.tabs_view(),
      "active": self.active,
      "agents": self.agents(),
      "requests": self.turns(),
      "hand": self.hand,
      "queued": QUEUED.load(Ordering::Relaxed),
      "sitesToday": self.sites.len(),
      "lastAction": self.last_action.as_ref().map(|(agent, at)| json!({ "agent": agent, "at": at })),
      "relay": format!("http://127.0.0.1:{}", relay_port()),
    })
  }

  fn tab_mut(&mut self, id: u32) -> Option<&mut Tab> {
    self.tabs.iter_mut().find(|tab| tab.id == id)
  }
}

/// 작업실 화면에 지금 상태를 보낸다
pub fn publish() {
  let view = room().view();
  emit_ui("workroom-state", view);
}

pub fn emit_ui(event: &str, payload: Value) {
  if let Some(app) = APP.get() {
    let _ = app.emit_to(EventTarget::webview(UI), event, payload);
  }
}

/* ── 창 열고 닫기 ── */

pub fn start(app: &AppHandle) {
  let _ = APP.set(app.clone());
  keyvault::start(app);
  load_sites();
  tauri::async_runtime::spawn(crate::relay::serve(app.clone()));
  crate::control::start(app.clone());
  let app = app.clone();
  std::thread::spawn(move || loop {
    std::thread::sleep(Duration::from_secs(1));
    tick(&app);
  });
}

/// 1초마다: 소식 끊긴 에이전트를 회색으로, 아무도 안 붙은 채 오래 지나면 창을 닫는다
fn tick(app: &AppHandle) {
  let mut gone = Vec::new();
  let close = {
    let mut room = room();
    for session in room.sessions.iter_mut() {
      // Codex처럼 끝낼 때 작업실 도구를 그냥 꺼 버리면 「끊어요」 인사가 오지 않는다 — 프로세스가 사라졌는지로 바로 안다
      if session.alive && (session.seen.elapsed() > SESSION_TIMEOUT || process_gone(&session.id)) {
        session.alive = false;
        gone.push((session.id.clone(), session.agent.clone()));
      }
    }
    room
      .sessions
      .retain(|session| session.alive || session.seen.elapsed() < FORGET_AFTER);
    // 중계 연결이나 살아 있는 작업실 도구가 하나라도 있으면 붙어 있는 것 — 다 떨어진 때부터 잰다
    if !room.links.is_empty() || room.hand || room.sessions.iter().any(|item| item.alive) {
      room.quiet_since = Instant::now();
    }
    room.open && room.quiet_since.elapsed() >= idle_limit()
  };
  for (session, agent) in gone {
    keyvault::session_gone(&session);
    session_ended(app, &agent);
  }
  sweep(app);
  if close {
    if let Some(window) = app.get_window(WINDOW) {
      let _ = window.destroy();
    }
  }
}

/// 작업실이 모르는 브라우저 화면(만드는 도중 닫힌 탭)이 남아 있으면 닫는다
fn sweep(app: &AppHandle) {
  let known: HashSet<String> = room().tabs.iter().map(|tab| tab_label(tab.id)).collect();
  for (label, webview) in app.webviews() {
    if label.starts_with(TAB) && !known.contains(&label) {
      let _ = webview.close();
    }
  }
}

/// 작업실을 연다. quiet면 키 입력을 가져가지 않고(에이전트가 열 때), 아니면 앞으로 가져온다(사장님이 열 때).
pub fn open(app: &AppHandle, quiet: bool) -> Result<(), String> {
  let _opening = OPENING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
  if let Some(window) = app.get_window(WINDOW) {
    if !quiet {
      crate::focusguard::stop();
      let _ = window.unminimize();
      let _ = window.show();
      let _ = window.set_focus();
    }
    return Ok(());
  }

  // 시험용 실행의 환경 변수는 모든 화면 엔진 설정을 덮으므로, 작업실을 만들기 전에 거둔다
  let isolated = ISOLATED.get().cloned().flatten();
  if isolated.is_some() {
    std::env::remove_var("WEBVIEW2_USER_DATA_FOLDER");
    std::env::remove_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS");
  }

  let icon = Image::from_bytes(ICON).map_err(|err| err.to_string())?;
  let window = WindowBuilder::new(app, WINDOW)
    .title("코단스 작업실")
    .inner_size(1440.0, 900.0)
    .min_inner_size(960.0, 560.0)
    .decorations(false)
    .shadow(true)
    .icon(icon)
    .map_err(|err| err.to_string())?
    .theme(Some(Theme::Dark))
    .background_color(tauri::window::Color(23, 24, 27, 255))
    .focused(false)
    .visible(false)
    .build()
    .map_err(|err| err.to_string())?;
  let handle = app.clone();
  window.on_window_event(move |event| {
    if matches!(event, WindowEvent::Destroyed) {
      closed(&handle);
    }
  });

  // 작업실 화면(목록·탭·사장님 차례)은 편집기와 같은 화면 엔진 — 원격 조종 통로가 없다
  let mut ui = WebviewBuilder::new(UI, WebviewUrl::App("workroom.html".into()))
    .focused(false)
    .auto_resize();
  if let Some((dir, args)) = &isolated {
    ui = ui.data_directory(dir.clone()).additional_browser_args(args);
  } else {
    ui = ui.additional_browser_args(BASE_ARGS);
  }
  window
    .add_child(
      ui,
      LogicalPosition::new(0.0, 0.0),
      LogicalSize::new(1440.0, 900.0),
    )
    .map_err(|err| err.to_string())?;
  {
    let mut room = room();
    room.open = true;
    room.quiet_since = Instant::now();
  }

  // 브라우저 탭이 하나는 있어야 원격 조종 통로가 열린다 — 고정해 둔 탭을 다시 열고, 없으면 빈 탭
  let pinned = load_pinned();
  if pinned.is_empty() {
    create_tab(app, None, None, "about:blank", false, true)?;
  }
  for (index, address) in pinned.iter().enumerate() {
    create_tab(app, None, None, address, true, index == 0)?;
  }

  // 작업 표시줄 이름표는 창이 보이기 전에 붙인다(COM을 따로 여는 스레드에서)
  let handle = window.hwnd().map_err(|err| err.to_string())?.0 as isize;
  let _ = std::thread::spawn(move || taskbar::separate(handle)).join();
  if quiet {
    // 화면 엔진이 준비를 마치며 창을 맨 앞으로 올리는 일이 몇 초 뒤에 생긴다
    crate::focusguard::watch(handle, Duration::from_secs(20));
    show_quietly(handle);
  } else {
    crate::focusguard::stop();
    let _ = window.show();
    let _ = window.set_focus();
  }
  publish();
  Ok(())
}

fn closed(app: &AppHandle) {
  live::release_all();
  {
    let mut room = room();
    room.open = false;
    room.tabs.clear();
    room.active = None;
    room.requests.clear();
    room.hand = false;
  }
  HAND.send_replace(false);
  publish();
  // 에이전트가 깨워 띄운 앱이면 작업실이 닫힐 때 같이 끝나 메모리를 돌려준다
  if in_background() {
    app.exit(0);
  }
}

/// 창을 키 입력을 가져가지 않고 띄운다(작업실, 시험용 편집기 창)
pub fn show_quietly(handle: isize) {
  use windows::Win32::Foundation::HWND;
  use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWNOACTIVATE};
  unsafe {
    let _ = ShowWindow(HWND(handle as _), SW_SHOWNOACTIVATE);
  }
}

/* ── 탭 ── */

fn tab_label(id: u32) -> String {
  format!("{TAB}{id}")
}

/// 에이전트·사장님이 여는 주소는 웹 주소와 빈 탭만 받는다
fn web_url(address: &str) -> Result<Url, String> {
  let address = address.trim();
  let full = if address.contains("://") || address.starts_with("about:") {
    address.to_string()
  } else {
    format!("https://{address}")
  };
  let url: Url = full
    .parse()
    .map_err(|_| format!("주소를 알아볼 수 없어요: {address}"))?;
  match url.scheme() {
    "http" | "https" => Ok(url),
    "about" if url.as_str() == "about:blank" => Ok(url),
    _ => Err(format!("작업실 브라우저는 웹 주소만 열어요: {address}")),
  }
}

/// 원격 조종 통로 목록의 탭(page) 번호들
fn page_ids() -> HashSet<String> {
  let Ok(body) = localhttp::get(browser_port(), "/json/list") else {
    return HashSet::new();
  };
  let list: Vec<Value> = serde_json::from_str(&body).unwrap_or_default();
  list
    .iter()
    .filter(|target| target["type"] == "page")
    .filter_map(|target| target["id"].as_str().map(String::from))
    .collect()
}

fn browser_builder(app: &AppHandle, id: u32, url: Url) -> WebviewBuilder<Wry> {
  let args = format!("{BASE_ARGS} --remote-debugging-port={}", browser_port());
  let opener = app.clone();
  WebviewBuilder::new(tab_label(id), WebviewUrl::External(url))
    .data_directory(data_dir())
    .additional_browser_args(&args)
    .focused(false)
    // 새 창(팝업)은 작업실 탭으로 연다 — 따로 뜬 창이 맨 앞을 가져가지 않게
    .on_new_window(move |url, _features| {
      let app = opener.clone();
      let (owner, link) = room()
        .tabs
        .iter()
        .find(|tab| tab.id == id)
        .map(|tab| (tab.owner.clone(), tab.link))
        .unwrap_or_default();
      std::thread::spawn(move || {
        let _ = create_tab(&app, owner, link, url.as_str(), false, true);
      });
      NewWindowResponse::Deny
    })
    .on_document_title_changed(move |_, title| {
      if let Some(tab) = room().tab_mut(id) {
        tab.title = title;
      }
      publish();
    })
    .on_page_load(move |_, payload| {
      if payload.event() == PageLoadEvent::Started {
        if let Some(tab) = room().tab_mut(id) {
          tab.address = payload.url().to_string();
        }
        publish();
      }
    })
}

/// 브라우저 탭을 만든다. 원격 조종 통로에 나타날 때까지 기다려 그 번호(targetId)를 기억한다.
pub fn create_tab(
  app: &AppHandle,
  owner: Option<String>,
  link: Option<u64>,
  address: &str,
  pinned: bool,
  activate: bool,
) -> Result<u32, String> {
  let _creating = CREATING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
  let window = app.get_window(WINDOW).ok_or("작업실이 닫혀 있어요")?;
  let url = web_url(address)?;
  let before = page_ids();

  let (id, rect, shown) = {
    let mut room = room();
    room.next_id += 1;
    let id = room.next_id;
    room.tabs.push(Tab {
      id,
      kind: "browser",
      title: "새 탭".into(),
      address: url.to_string(),
      owner,
      pinned,
      target: None,
      link,
      live: None,
    });
    let shown = activate || room.active.is_none();
    if shown {
      room.active = Some(id);
    }
    (id, room.layout, shown)
  };

  if let Ok(handle) = window.hwnd() {
    crate::focusguard::watch(handle.0 as isize, Duration::from_secs(10));
  }
  let added = window.add_child(
    browser_builder(app, id, url),
    LogicalPosition::new(if shown { rect.0 } else { -rect.2 - 100.0 }, rect.1),
    LogicalSize::new(rect.2, rect.3),
  );
  let webview = match added {
    Ok(webview) => webview,
    Err(err) => {
      room().tabs.retain(|tab| tab.id != id);
      return Err(err.to_string());
    }
  };
  watch_f8(&webview);

  let deadline = Instant::now() + Duration::from_secs(10);
  let target = loop {
    let known: HashSet<String> = room().tabs.iter().filter_map(|tab| tab.target.clone()).collect();
    let fresh = page_ids()
      .into_iter()
      .find(|target| !before.contains(target) && !known.contains(target));
    if fresh.is_some() || Instant::now() > deadline {
      break fresh;
    }
    std::thread::sleep(Duration::from_millis(100));
  };
  // 만드는 사이에 닫혔으면(에이전트 연결이 끊겨 그 몫의 탭을 거둔 때) 방금 만든 화면도 닫는다 —
  // 그대로 두면 작업실이 모르는 빈 탭이 통로에 남는다
  let alive = match room().tab_mut(id) {
    Some(tab) => {
      tab.target = target;
      true
    }
    None => false,
  };
  if !alive {
    let _ = webview.close();
    publish();
    return Err("탭을 만드는 사이에 닫혔어요".into());
  }
  show_active(app);
  if pinned {
    save_pinned();
  }
  publish();
  Ok(id)
}

/// 고른 탭만 탭 자리에 보이고 나머지 브라우저 탭은 숨긴다
fn show_active(app: &AppHandle) {
  let (active, rect, ids) = {
    let room = room();
    let ids: Vec<u32> = room
      .tabs
      .iter()
      .filter(|tab| tab.kind == "browser")
      .map(|tab| tab.id)
      .collect();
    (room.active, room.layout, ids)
  };
  for id in ids {
    let Some(webview) = app.get_webview(&tab_label(id)) else {
      continue;
    };
    // 안 보이는 탭은 감추지 않고 탭 자리 왼쪽 바깥으로 비켜 둔다 — 감춘 탭은 화면을 그리지 않아 에이전트가 찍지 못한다
    let x = if Some(id) == active {
      rect.0
    } else {
      -rect.2 - 100.0
    };
    let _ = webview.set_position(LogicalPosition::new(x, rect.1));
    let _ = webview.set_size(LogicalSize::new(rect.2, rect.3));
  }
}

pub fn select(app: &AppHandle, id: u32) {
  {
    let mut room = room();
    if room.tabs.iter().any(|tab| tab.id == id) {
      room.active = Some(id);
    }
  }
  show_active(app);
  publish();
}

pub fn close_tab(app: &AppHandle, id: u32) -> Result<(), String> {
  let (kind, last_browser, was_active, pinned) = {
    let room = room();
    let tab = room.tabs.iter().find(|tab| tab.id == id).ok_or("없는 탭이에요")?;
    let browsers = room.tabs.iter().filter(|tab| tab.kind == "browser").count();
    (
      tab.kind,
      tab.kind == "browser" && browsers == 1,
      room.active == Some(id),
      tab.pinned,
    )
  };
  // 마지막 브라우저 탭을 닫으면 원격 조종 통로가 닫히므로 빈 탭을 먼저 만든다
  if last_browser && room().open {
    create_tab(app, None, None, "about:blank", false, was_active)?;
  }
  {
    let mut room = room();
    let index = room.tabs.iter().position(|tab| tab.id == id).unwrap_or(0);
    room.tabs.retain(|tab| tab.id != id);
    if room.active == Some(id) {
      room.active = room
        .tabs
        .get(index.min(room.tabs.len().saturating_sub(1)))
        .map(|tab| tab.id);
    }
  }
  if kind == "browser" {
    if let Some(webview) = app.get_webview(&tab_label(id)) {
      let _ = webview.close();
    }
  } else {
    live::release(id);
  }
  if pinned {
    save_pinned();
  }
  show_active(app);
  publish();
  Ok(())
}

pub fn tab_of_target(target: &str) -> Option<u32> {
  room()
    .tabs
    .iter()
    .find(|tab| tab.target.as_deref() == Some(target))
    .map(|tab| tab.id)
}

pub fn target_of(id: u32) -> Option<String> {
  room().tabs.iter().find(|tab| tab.id == id)?.target.clone()
}

pub fn owner_of_target(target: &str) -> Option<String> {
  room()
    .tabs
    .iter()
    .find(|tab| tab.target.as_deref() == Some(target))
    .and_then(|tab| tab.owner.clone())
}

/// 주인 없는 탭(처음 빈 탭 등)을 에이전트가 쓰기 시작하면 그 에이전트 몫으로 — 끊길 때 함께 닫힌다
pub fn claim(target: &str, agent: &str) {
  let mut room = room();
  if let Some(tab) = room
    .tabs
    .iter_mut()
    .find(|tab| tab.target.as_deref() == Some(target))
  {
    if tab.owner.is_none() && !tab.pinned {
      tab.owner = Some(agent.to_string());
    }
  }
}

/// 중계 연결 하나에 보일 탭인가 — 그 연결이 만든 탭과, 연결 없이 그 에이전트 몫으로 연 탭(작업실 도구·로그인)만.
/// 다른 연결의 탭이 보이면 플레이라이트가 그 탭을 제 것으로 알고 조종해, 두 에이전트가 한 탭을 빼앗는다.
pub fn visible_to(target: &str, agent: &str, link: u64) -> bool {
  let room = room();
  // 아직 번호를 모르는 탭은 지금 만드는 중인 탭이다(만들기는 한 번에 하나)
  let tab = room
    .tabs
    .iter()
    .find(|tab| tab.target.as_deref() == Some(target))
    .or_else(|| room.tabs.iter().find(|tab| tab.kind == "browser" && tab.target.is_none()));
  tab.is_some_and(|tab| match tab.link {
    Some(owner) => owner == link,
    None => tab.owner.as_deref() == Some(agent),
  })
}

pub fn pinned_target(target: &str) -> bool {
  room()
    .tabs
    .iter()
    .any(|tab| tab.target.as_deref() == Some(target) && tab.pinned)
}

/* ── 고정 탭 — 창을 다시 열 때 되살린다 ── */

#[derive(Serialize, Deserialize)]
struct Pinned {
  address: String,
}

fn load_pinned() -> Vec<String> {
  let text = fs::read_to_string(data_dir().join("pinned.json")).unwrap_or_default();
  let list: Vec<Pinned> = serde_json::from_str(&text).unwrap_or_default();
  list.into_iter().map(|item| item.address).collect()
}

fn save_pinned() {
  let list: Vec<Pinned> = room()
    .tabs
    .iter()
    .filter(|tab| tab.pinned && tab.kind == "browser")
    .map(|tab| Pinned {
      address: tab.address.clone(),
    })
    .collect();
  let dir = data_dir();
  let _ = fs::create_dir_all(&dir);
  let _ = fs::write(
    dir.join("pinned.json"),
    serde_json::to_string_pretty(&list).unwrap_or_default(),
  );
}

/* ── 에이전트 연결 ── */

/// 중계 웹소켓이 하나 붙었다
pub fn link(agent: &str) {
  *room().links.entry(agent.to_string()).or_default() += 1;
  publish();
}

/// 중계 웹소켓이 하나 끊겼다. 그 연결이 만든 브라우저 탭을 닫고, 그 에이전트 연결이 모두 끊기면
/// 연결 없이 그 에이전트 몫으로 연 탭도 닫는다.
pub fn unlink(app: &AppHandle, agent: &str, link: u64) {
  let orphans: Vec<u32> = {
    let mut room = room();
    let left = room.links.get(agent).copied().unwrap_or(1).saturating_sub(1);
    if left > 0 {
      room.links.insert(agent.to_string(), left);
    } else {
      room.links.remove(agent);
      if room.links.is_empty() {
        room.quiet_since = Instant::now();
      }
    }
    room
      .tabs
      .iter()
      .filter(|tab| tab.kind == "browser" && !tab.pinned)
      .filter(|tab| match tab.link {
        Some(owner) => owner == link,
        None => left == 0 && tab.owner.as_deref() == Some(agent),
      })
      .map(|tab| tab.id)
      .collect()
  };
  for id in orphans {
    let _ = close_tab(app, id);
  }
  publish();
}

/// 에이전트가 브라우저에 명령을 보냈다(아래 줄 「마지막 동작」)
pub fn touch(agent: &str) {
  let due = {
    let mut room = room();
    room.last_action = Some((agent.to_string(), now_ms()));
    let due = room.touched.elapsed() > Duration::from_secs(1);
    if due {
      room.touched = Instant::now();
    }
    due
  };
  if due {
    publish();
  }
}

/// 작업실 도구(--mcp)가 살아 있다고 알린다
pub fn hello(session: &str, agent: &str, cwd: &str) {
  let mut room = room();
  match room.sessions.iter_mut().find(|item| item.id == session) {
    Some(item) => {
      item.alive = true;
      item.seen = Instant::now();
      item.seen_at = now_ms();
    }
    None => room.sessions.push(Session {
      id: session.to_string(),
      agent: agent.to_string(),
      repo: cwd.to_string(),
      doing: "대기 중".into(),
      alive: true,
      seen: Instant::now(),
      seen_at: now_ms(),
    }),
  }
  drop(room);
  publish();
}

pub fn bye(app: &AppHandle, session: &str) {
  keyvault::session_gone(session);
  let agent = {
    let mut room = room();
    let Some(item) = room.sessions.iter_mut().find(|item| item.id == session) else {
      return;
    };
    item.alive = false;
    item.agent.clone()
  };
  session_ended(app, &agent);
}

/// 그 에이전트의 작업실 도구가 모두 끝나면 그 에이전트가 만든 실시간 보기 탭을 닫는다
fn session_ended(app: &AppHandle, agent: &str) {
  let orphans: Vec<u32> = {
    let room = room();
    if room.sessions.iter().any(|item| item.agent == agent && item.alive) {
      Vec::new()
    } else {
      room
        .tabs
        .iter()
        .filter(|tab| tab.kind == "live" && !tab.pinned && tab.owner.as_deref() == Some(agent))
        .map(|tab| tab.id)
        .collect()
    }
  };
  for id in orphans {
    let _ = close_tab(app, id);
  }
  publish();
}

pub fn set_doing(session: &str, doing: &str) {
  if let Some(item) = room().sessions.iter_mut().find(|item| item.id == session) {
    item.doing = doing.to_string();
  }
  publish();
}

/// 그 세션이 지금 하는 일(입력 창 머리에 보인다)
pub fn doing_of(session: &str) -> String {
  room()
    .sessions
    .iter()
    .find(|item| item.id == session)
    .map(|item| item.doing.clone())
    .unwrap_or_default()
}

/// 사장님 차례에 새 일이 올라왔다 — 키 입력은 가져가지 않고 작업 표시줄에서만 깜빡인다
pub fn alert(app: &AppHandle) {
  if let Some(window) = app.get_window(WINDOW) {
    let _ = window.request_user_attention(Some(tauri::UserAttentionType::Informational));
  }
}

/// 로그인 채우기 대상 — 손 모드(사장님이 로그인하는 중)일 때 보고 있는 브라우저 탭
pub fn fill_target() -> Option<String> {
  let room = room();
  let active = room.active?;
  let browser = room.tabs.iter().any(|tab| tab.id == active && tab.kind == "browser");
  (room.hand && browser).then(|| tab_label(active))
}

/// 그 에이전트가 마지막으로 작업실을 쓴 때(ms) — 「에이전트 연결」 화면에 쓴다
pub fn last_used(agent: &str) -> Option<u64> {
  let room = room();
  let seen = room
    .sessions
    .iter()
    .filter(|item| item.agent == agent)
    .map(|item| item.seen_at)
    .max();
  let action = room
    .last_action
    .as_ref()
    .filter(|(name, _)| name == agent)
    .map(|(_, at)| *at);
  seen.max(action)
}

/// 작업실 도구 답에 쓰는 탭 목록
pub fn describe_tabs() -> String {
  let room = room();
  room
    .tabs
    .iter()
    .map(|tab| {
      let kind = match tab.live.as_ref().and_then(|live| live.server_key.as_deref()) {
        Some(key) => live::server_view(key)
          .map(|server| format!("실시간 보기 · 개발 서버 {} {}", server.url, server.state))
          .unwrap_or_else(|| "실시간 보기".into()),
        None if tab.kind == "live" => "실시간 보기".into(),
        None => "브라우저".into(),
      };
      let owner = tab.owner.as_deref().unwrap_or("사용자");
      let pin = if tab.pinned { " · 고정" } else { "" };
      format!("- [{kind}] {} — {} ({owner}{pin})", tab.title, tab.address)
    })
    .collect::<Vec<_>>()
    .join("\n")
}

/* ── 사장님 차례·손 모드 ── */

pub fn request_login(app: &AppHandle, agent: &str, site: &str, url: &str, reason: &str) -> u32 {
  let id = {
    let mut room = room();
    let existing = room
      .requests
      .iter()
      .find(|item| item.agent == agent && item.url == url)
      .map(|item| item.id);
    match existing {
      Some(id) => id,
      None => {
        room.next_id += 1;
        let id = room.next_id;
        room.requests.push(LoginRequest {
          id,
          agent: agent.to_string(),
          site: site.to_string(),
          url: url.to_string(),
          reason: reason.to_string(),
          at: now_ms(),
          started: false,
          tab: None,
        });
        id
      }
    }
  };
  alert(app);
  publish();
  id
}

/// 「이 창에서 로그인」 — 그 사이트 탭을 앞으로, 사장님 손 모드를 켠다
pub fn start_login(app: &AppHandle, id: u32) -> Result<(), String> {
  let (agent, url, tab) = {
    let room = room();
    let item = room
      .requests
      .iter()
      .find(|item| item.id == id)
      .ok_or("없는 요청이에요")?;
    let tab = item
      .tab
      .filter(|tab| room.tabs.iter().any(|open| open.id == *tab));
    (item.agent.clone(), item.url.clone(), tab)
  };
  set_hand(true);
  let tab = match tab {
    Some(tab) => tab,
    None => create_tab(app, Some(agent), None, &url, false, true)?,
  };
  {
    let mut room = room();
    if let Some(item) = room.requests.iter_mut().find(|item| item.id == id) {
      item.started = true;
      item.tab = Some(tab);
    }
  }
  select(app, tab);
  crate::focusguard::stop();
  if let Some(webview) = app.get_webview(&tab_label(tab)) {
    let _ = webview.set_focus();
  }
  Ok(())
}

pub fn dismiss(id: u32) {
  room().requests.retain(|item| item.id != id);
  publish();
}

/// 손 모드를 끄면 시작한 로그인 요청은 끝난 것으로 본다
pub fn set_hand(on: bool) {
  {
    let mut room = room();
    room.hand = on;
    room.quiet_since = Instant::now();
    if !on {
      room.requests.retain(|item| !item.started);
    }
  }
  HAND.send_replace(on);
  publish();
}

fn toggle_hand() {
  let on = room().hand;
  set_hand(!on);
}

/// 브라우저 탭 안에서 F8을 눌러도 손 모드가 바뀌게 — 페이지에는 키가 넘어가지 않는다
fn watch_f8(webview: &tauri::Webview) {
  use webview2_com::AcceleratorKeyPressedEventHandler;
  use webview2_com::Microsoft::Web::WebView2::Win32::{
    COREWEBVIEW2_KEY_EVENT_KIND, COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, COREWEBVIEW2_PHYSICAL_KEY_STATUS,
  };
  let _ = webview.with_webview(|platform| unsafe {
    let handler = AcceleratorKeyPressedEventHandler::create(Box::new(|_, args| {
      let Some(args) = args else {
        return Ok(());
      };
      let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
      let mut key = 0u32;
      let mut status = COREWEBVIEW2_PHYSICAL_KEY_STATUS::default();
      args.KeyEventKind(&mut kind)?;
      args.VirtualKey(&mut key)?;
      args.PhysicalKeyStatus(&mut status)?;
      if kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && key == VK_F8 {
        args.SetHandled(true)?;
        if !status.WasKeyDown.as_bool() {
          toggle_hand();
        }
      }
      Ok(())
    }));
    let mut token = 0i64;
    let _ = platform
      .controller()
      .add_AcceleratorKeyPressed(&handler, &mut token);
  });
}

/* ── 실시간 보기 ── */

fn path_text(path: &Path) -> String {
  path.to_string_lossy().into_owned()
}

/// 서버 없이 띄우는 HTML은 그 페이지 제목을 탭 이름으로
fn live_title(path: &Path, plan: &live::Plan) -> String {
  let title = plan.page.as_deref().and_then(|page| {
    let text = fs::read_to_string(page).ok()?;
    let lower = text.to_lowercase();
    let start = lower.find("<title")?;
    let open = start + lower[start..].find('>')? + 1;
    let close = open + lower[open..].find("</title>")?;
    let title = text[open..close].trim();
    (!title.is_empty()).then(|| title.to_string())
  });
  title.unwrap_or_else(|| file_name(path))
}

/// 에이전트가 알려 온 파일·레포의 실시간 보기 탭을 만들거나(같은 경로면 그 탭을) 고친다
pub fn add_live(app: &AppHandle, agent: &str, session: &str, path: &Path, plan: &live::Plan) -> u32 {
  let address = path_text(path);
  let title = live_title(path, plan);
  let id = {
    let mut room = room();
    if let Some(item) = room.sessions.iter_mut().find(|item| item.id == session) {
      item.repo = path_text(&plan.root);
      item.doing = format!("실시간 보기 · {}", file_name(path));
    }
    let existing = room
      .tabs
      .iter()
      .position(|tab| tab.kind == "live" && tab.address.eq_ignore_ascii_case(&address));
    let id = match existing {
      Some(index) => room.tabs[index].id,
      None => {
        room.next_id += 1;
        let id = room.next_id;
        room.tabs.push(Tab {
          id,
          kind: "live",
          title: String::new(),
          address,
          owner: Some(agent.to_string()),
          pinned: false,
          target: None,
          link: None,
          live: None,
        });
        id
      }
    };
    let tab = room.tab_mut(id).expect("방금 찾거나 만든 탭");
    tab.title = title;
    let recent = tab.live.take().map(|live| live.recent).unwrap_or_default();
    tab.live = Some(LiveInfo {
      root: path_text(&plan.root),
      file: plan.file.as_deref().map(path_text),
      page: plan.page.as_deref().map(path_text),
      server_key: None,
      server: None,
      recent,
    });
    id
  };
  if !room().hand {
    select(app, id);
  }
  publish();
  id
}

/// 처음 훑기에서 찾은 가장 최근 파일 — 원본으로 보여 줄 파일이 아직 없을 때만
pub fn live_default_file(tab: u32, path: &Path) {
  if let Some(live) = room().tab_mut(tab).and_then(|tab| tab.live.as_mut()) {
    if live.file.is_none() {
      live.file = Some(path_text(path));
    }
  }
  publish();
}

pub fn set_live_server(tab: u32, key: Option<&str>) {
  if let Some(live) = room().tab_mut(tab).and_then(|tab| tab.live.as_mut()) {
    live.server_key = key.map(String::from);
  }
  publish();
}

/// 레포에서 파일이 바뀌었다 — 그 탭의 「방금 바꾼 파일」 맨 앞에
pub fn note_change(tab: u32, path: &Path, rel: &str, count: u32) {
  if let Some(live) = room().tab_mut(tab).and_then(|tab| tab.live.as_mut()) {
    let path = path_text(path);
    live.recent.retain(|item| !item.path.eq_ignore_ascii_case(&path));
    live.recent.insert(
      0,
      Recent {
        path,
        rel: rel.to_string(),
        at: now_ms(),
        count,
      },
    );
    live.recent.truncate(RECENT_KEEP);
  }
  publish();
}

fn file_name(path: &Path) -> String {
  path
    .file_name()
    .map(|name| name.to_string_lossy().into_owned())
    .unwrap_or_else(|| path.to_string_lossy().into_owned())
}

/* ── 기록: 에이전트가 연 주소를 날짜별 파일에 ── */

pub fn record(agent: &str, kind: &str, address: &str) {
  let Ok(url) = Url::parse(address) else {
    return;
  };
  if !matches!(url.scheme(), "http" | "https") {
    return;
  }
  let (date, time) = local_now();
  let dir = data_dir().join("log");
  let line = json!({ "time": format!("{date}T{time}"), "agent": agent, "kind": kind, "url": address });
  if fs::create_dir_all(&dir).is_ok() {
    if let Ok(mut file) = fs::OpenOptions::new()
      .create(true)
      .append(true)
      .open(dir.join(format!("{date}.jsonl")))
    {
      let _ = writeln!(file, "{line}");
    }
  }

  let fresh = {
    let mut room = room();
    if room.sites_day != date {
      room.sites_day = date;
      room.sites.clear();
    }
    url
      .host_str()
      .is_some_and(|host| room.sites.insert(host.to_string()))
  };
  if fresh {
    publish();
  }
}

fn load_sites() {
  let (date, _) = local_now();
  let text = fs::read_to_string(data_dir().join("log").join(format!("{date}.jsonl")));
  let hosts = text
    .unwrap_or_default()
    .lines()
    .filter_map(|line| serde_json::from_str::<Value>(line).ok())
    .filter_map(|line| {
      Url::parse(line["url"].as_str()?)
        .ok()?
        .host_str()
        .map(String::from)
    })
    .collect();
  let mut room = room();
  room.sites_day = date;
  room.sites = hosts;
}

/* ── 메모리: 작업실 브라우저 화면 엔진 프로세스의 개인 메모리 합계 ── */

fn browser_processes(platform: &tauri::webview::PlatformWebview) -> Vec<u32> {
  use webview2_com::Microsoft::Web::WebView2::Win32::{ICoreWebView2Environment8, ICoreWebView2_2};
  use windows_core::Interface;
  let list = unsafe {
    platform
      .controller()
      .CoreWebView2()
      .and_then(|core| core.cast::<ICoreWebView2_2>())
      .and_then(|core| core.Environment())
      .and_then(|environment| environment.cast::<ICoreWebView2Environment8>())
      .and_then(|environment| environment.GetProcessInfos())
  };
  let Ok(list) = list else {
    return Vec::new();
  };
  let mut count = 0u32;
  let _ = unsafe { list.Count(&mut count) };
  (0..count)
    .filter_map(|index| {
      let info = unsafe { list.GetValueAtIndex(index) }.ok()?;
      let mut pid = 0i32;
      unsafe { info.ProcessId(&mut pid) }.ok()?;
      Some(pid as u32)
    })
    .collect()
}

/// 작업실 도구 세션("이름-프로세스번호")의 프로세스가 끝났는가. 열어 볼 권한이 없을 때는 끝났다고 보지 않는다.
fn process_gone(session: &str) -> bool {
  use windows::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, STILL_ACTIVE};
  use windows::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
  };
  let Some(pid) = session.rsplit('-').next().and_then(|pid| pid.parse::<u32>().ok()) else {
    return false;
  };
  unsafe {
    match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
      Ok(process) => {
        let mut code = 0u32;
        let read = GetExitCodeProcess(process, &mut code).is_ok();
        let _ = CloseHandle(process);
        read && code != STILL_ACTIVE.0 as u32
      }
      Err(err) => err.code() == ERROR_INVALID_PARAMETER.to_hresult(),
    }
  }
}

fn private_bytes(pid: u32) -> u64 {
  use windows::Win32::Foundation::CloseHandle;
  use windows::Win32::System::ProcessStatus::{
    K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX,
  };
  use windows::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
  unsafe {
    let Ok(process) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
      return 0;
    };
    let mut counters = PROCESS_MEMORY_COUNTERS_EX::default();
    let size = std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
    let ok = K32GetProcessMemoryInfo(
      process,
      &mut counters as *mut PROCESS_MEMORY_COUNTERS_EX as *mut PROCESS_MEMORY_COUNTERS,
      size,
    );
    let _ = CloseHandle(process);
    if ok.as_bool() {
      counters.PrivateUsage as u64
    } else {
      0
    }
  }
}

/* ── 작업실 화면이 부르는 명령 ── */

#[tauri::command]
pub async fn open_workroom(app: AppHandle) -> Result<(), String> {
  tauri::async_runtime::spawn_blocking(move || open(&app, false))
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn workroom_state() -> Value {
  room().view()
}

/// 작업실 화면이 탭 자리 크기를 알려 주면 브라우저를 그 자리에 맞춘다
#[tauri::command]
pub fn workroom_layout(app: AppHandle, x: f64, y: f64, width: f64, height: f64) {
  room().layout = (x, y, width, height);
  show_active(&app);
}

#[tauri::command]
pub fn workroom_select(app: AppHandle, id: u32) {
  room().quiet_since = Instant::now();
  select(&app, id);
}

#[tauri::command]
pub async fn workroom_close(app: AppHandle, id: u32) -> Result<(), String> {
  tauri::async_runtime::spawn_blocking(move || close_tab(&app, id))
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn workroom_pin(id: u32, pinned: bool) {
  if let Some(tab) = room().tab_mut(id) {
    tab.pinned = pinned;
  }
  save_pinned();
  publish();
}

#[tauri::command]
pub async fn workroom_new_tab(app: AppHandle) -> Result<u32, String> {
  room().quiet_since = Instant::now();
  tauri::async_runtime::spawn_blocking(move || create_tab(&app, None, None, "about:blank", false, true))
    .await
    .map_err(|err| err.to_string())?
}

/// 주소 칸에서 Enter — 보고 있는 브라우저 탭을 그 주소로
#[tauri::command]
pub fn workroom_navigate(app: AppHandle, address: String) -> Result<(), String> {
  let url = web_url(&address)?;
  let active = {
    let mut room = room();
    room.quiet_since = Instant::now();
    room.active
  };
  let webview = active
    .and_then(|id| app.get_webview(&tab_label(id)))
    .ok_or("브라우저 탭을 먼저 골라 주세요")?;
  webview.navigate(url).map_err(|err| err.to_string())
}

#[tauri::command]
pub fn workroom_hand(on: bool) {
  set_hand(on);
}

#[tauri::command]
pub async fn workroom_login_start(app: AppHandle, id: u32) -> Result<(), String> {
  tauri::async_runtime::spawn_blocking(move || start_login(&app, id))
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
pub fn workroom_dismiss(id: u32) {
  dismiss(id);
}

#[tauri::command]
pub async fn workroom_memory(app: AppHandle) -> Option<u64> {
  let webview = app
    .webviews()
    .into_iter()
    .find(|(label, _)| label.starts_with(TAB))?
    .1;
  let (sender, receiver) = std::sync::mpsc::channel();
  webview
    .with_webview(move |platform| {
      let _ = sender.send(browser_processes(&platform));
    })
    .ok()?;
  let pids = tauri::async_runtime::spawn_blocking(move || receiver.recv_timeout(Duration::from_secs(3)))
    .await
    .ok()?
    .ok()?;
  Some(pids.into_iter().map(private_bytes).sum::<u64>() / 1_048_576)
}

/// 실시간 보기 탭의 「편집기에서 열기」
#[tauri::command]
pub fn workroom_open_in_editor(app: AppHandle, path: String) {
  reveal_main(&app);
  let _ = app.emit_to("main", "open-paths", vec![path]);
}

/// 작업실 빈 칸의 「MCP 연결」 — 연결 창은 편집기 창에서 연다(작업실이 편집기 코드 묶음을 싣지 않게)
#[tauri::command]
pub fn workroom_show_links(app: AppHandle) {
  reveal_main(&app);
  let _ = app.emit_to("main", "show-agent-links", ());
}

/// 작업실 창이 작업 표시줄에서 편집기와 묶이지 않고 따로 보이게 한다
mod taskbar {
  use super::AUMID;
  use windows::core::PWSTR;
  use windows::Win32::Foundation::HWND;
  use windows::Win32::Storage::EnhancedStorage::PKEY_AppUserModel_ID;
  use windows::Win32::System::Com::StructuredStorage::{
    PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0,
  };
  use windows::Win32::System::Com::{
    CoInitializeEx, CoTaskMemAlloc, CoUninitialize, COINIT_APARTMENTTHREADED,
  };
  use windows::Win32::System::Variant::VT_LPWSTR;
  use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};

  pub fn separate(handle: isize) {
    // 이름표 글자는 윈도우 메모리(CoTaskMem)에 둔다 — 셸이 나중에 그 방식으로 풀기 때문에,
    // 앱 메모리에 두면 앱이 꺼진다
    let name: Vec<u16> = AUMID.encode_utf16().chain([0]).collect();
    let text = unsafe { CoTaskMemAlloc(name.len() * 2) } as *mut u16;
    if text.is_null() {
      return;
    }
    unsafe { std::ptr::copy_nonoverlapping(name.as_ptr(), text, name.len()) };
    let value = PROPVARIANT {
      Anonymous: PROPVARIANT_0 {
        Anonymous: std::mem::ManuallyDrop::new(PROPVARIANT_0_0 {
          vt: VT_LPWSTR,
          wReserved1: 0,
          wReserved2: 0,
          wReserved3: 0,
          Anonymous: PROPVARIANT_0_0_0 { pwszVal: PWSTR(text) },
        }),
      },
    };
    unsafe {
      let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
      if let Ok(store) = SHGetPropertyStoreForWindow::<IPropertyStore>(HWND(handle as _)) {
        let _ = store.SetValue(&PKEY_AppUserModel_ID, &value);
      }
      CoUninitialize();
    }
  }
}
