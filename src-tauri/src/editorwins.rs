// 코단스 — 편집기 창 여러 개: 탭을 떼어 낸 새 창 만들기, 끌고 있는 커서 밑의 창 찾기, 창마다 열린 파일 기억 (2026-12-23)
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use tauri::utils::config::WindowConfig;
use tauri::{
  AppHandle, Emitter, Manager, PhysicalPosition, WebviewUrl, WebviewWindow, Window, WindowEvent,
};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};
use windows::Win32::Foundation::{HWND, POINT};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::UI::WindowsAndMessaging::{GetAncestor, GetCursorPos, WindowFromPoint, GA_ROOT};

const FIRST: &str = "main";
const PREFIX: &str = "win-";
/// 대화를 떼어 낸 창
const CHAT: &str = "chat-";
/// 대화 속 시각 자료를 따로 연 창
const ART: &str = "art-";
const CHAT_SIZE: (f64, f64) = (900.0, 860.0);
const CHAT_MIN: (f64, f64) = (420.0, 360.0);
/// 떼어 낸 창은 커서가 첫 탭 위에 오도록 놓는다(화면 배율 1 기준)
const GRAB: (f64, f64) = (150.0, 100.0);

static OPEN_DOCS: Mutex<Option<HashMap<String, Vec<PathBuf>>>> = Mutex::new(None);

/// 전체보기로 끝내도 다음에는 일반 화면으로 연다
pub fn state_flags() -> StateFlags {
  StateFlags::all() & !StateFlags::VISIBLE & !StateFlags::FULLSCREEN
}

pub fn is_extra(label: &str) -> bool {
  label.starts_with(PREFIX) || label.starts_with(CHAT)
}

fn editors(app: &AppHandle) -> impl Iterator<Item = (String, WebviewWindow)> {
  app
    .webview_windows()
    .into_iter()
    .filter(|(label, _)| label == FIRST || is_extra(label))
}

fn with_docs<T>(work: impl FnOnce(&mut HashMap<String, Vec<PathBuf>>) -> T) -> T {
  let mut docs = OPEN_DOCS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
  work(docs.get_or_insert_with(HashMap::new))
}

fn cursor() -> POINT {
  let mut point = POINT::default();
  unsafe {
    let _ = GetCursorPos(&mut point);
  }
  point
}

/// 창 만들기는 화면 엔진 준비를 기다리므로 async로 둔다(그냥 두면 앱 전체가 멈춘다).
/// at_cursor: 끌어서 떼어 낸 창이면 커서 자리에 놓는다. 아니면 지난번 자리
#[tauri::command]
pub async fn editor_window_open(
  app: AppHandle,
  label: String,
  at_cursor: bool,
) -> Result<(), String> {
  open_window(&app, label, at_cursor, |_| {})
}

/// 대화를 떼어 낸 창과 시각 자료 창. 에이전트와의 연결은 첫 창에 그대로 있고 이 창들은 보이기만 한다
#[tauri::command]
pub async fn chat_window_open(
  app: AppHandle,
  label: String,
  at_cursor: bool,
) -> Result<(), String> {
  let page = if label.starts_with(ART) { "art.html" } else { "chat.html" };
  open_window(&app, label, at_cursor, |config| {
    config.url = WebviewUrl::App(page.into());
    (config.width, config.height) = CHAT_SIZE;
    (config.min_width, config.min_height) = (Some(CHAT_MIN.0), Some(CHAT_MIN.1));
  })
}

fn open_window(
  app: &AppHandle,
  label: String,
  at_cursor: bool,
  adjust: impl FnOnce(&mut WindowConfig),
) -> Result<(), String> {
  if !(is_extra(&label) || label.starts_with(ART)) || app.get_webview_window(&label).is_some() {
    return Err("이미 열린 창이에요".into());
  }
  let mut config = app.config().app.windows.first().cloned().ok_or("창 설정이 없어요")?;
  config.label = label;
  adjust(&mut config);
  let window = tauri::WebviewWindowBuilder::from_config(app, &config)
    .and_then(|builder| builder.build())
    .map_err(|err| err.to_string())?;

  if crate::workroom::isolated() {
    let _ = window.set_focusable(false);
    let _ = window.set_skip_taskbar(true);
  }
  crate::framekeys::watch(&window);
  if at_cursor {
    place_at_cursor(app, &window);
  }
  Ok(())
}

fn place_at_cursor(app: &AppHandle, window: &WebviewWindow) {
  let point = cursor();
  let _ = window.unmaximize();
  let Ok(Some(monitor)) = app.monitor_from_point(point.x as f64, point.y as f64) else {
    return;
  };
  let scale = monitor.scale_factor();
  let area = monitor.work_area();
  let (left, top) = (area.position.x, area.position.y);
  let x = (point.x - (GRAB.0 * scale) as i32).max(left);
  let y = point.y - (GRAB.1 * scale) as i32;
  // 제목 줄이 작업 표시줄 밑으로 내려가면 창을 다시 잡을 수 없다
  let lowest = top + area.size.height as i32 - (GRAB.1 * scale) as i32;
  let _ = window.set_position(PhysicalPosition::new(x, y.clamp(top, lowest.max(top))));
}

#[derive(Serialize)]
pub struct Under {
  label: String,
  x: i32,
  y: i32,
}

/// 커서 바로 밑에 보이는 창이 다른 편집기 창이면 그 이름과 창 안 자리(화면 픽셀)
#[tauri::command]
pub fn editor_window_at(app: AppHandle, window: Window) -> Option<Under> {
  let mut point = cursor();
  let root = unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) };
  let (label, _) = editors(&app).find(|(label, item)| {
    label != window.label() && item.hwnd().is_ok_and(|handle| handle.0 == root.0)
  })?;
  unsafe {
    let _ = ScreenToClient(HWND(root.0), &mut point);
  }
  Some(Under { label, x: point.x, y: point.y })
}

/* ── 창마다 열린 파일 ── */

fn same_file(left: &Path, right: &Path) -> bool {
  let plain = |path: &Path| path.to_string_lossy().replace('/', "\\").to_lowercase();
  plain(left) == plain(right)
}

#[tauri::command]
pub fn editor_docs_set(window: Window, paths: Vec<PathBuf>) {
  with_docs(|docs| docs.insert(window.label().to_string(), paths));
}

/// 다른 창에 이 파일이 열려 있으면 그 창을 앞으로 가져오고 그 탭을 보이게 한다
#[tauri::command]
pub fn editor_docs_show(app: AppHandle, window: Window, path: PathBuf) -> bool {
  let owner = with_docs(|docs| {
    docs
      .iter()
      .find(|(label, paths)| {
        label.as_str() != window.label() && paths.iter().any(|item| same_file(item, &path))
      })
      .map(|(label, _)| label.clone())
  });
  let Some(target) = owner.and_then(|label| app.get_webview_window(&label)) else {
    return false;
  };
  let _ = target.emit_to(target.label(), "show-doc", path.to_string_lossy());
  bring_forward(&target);
  true
}

/// 창을 앞으로 가져온다
#[tauri::command]
pub fn editor_window_show(app: AppHandle, label: String) {
  if let Some(window) = app.get_webview_window(&label) {
    bring_forward(&window);
  }
}

fn bring_forward(window: &WebviewWindow) {
  let _ = window.unminimize();
  crate::memory::apply(window, false);
  if crate::workroom::isolated() {
    if let Ok(handle) = window.hwnd() {
      crate::workroom::show_quietly(handle.0 as isize);
    }
    return;
  }
  let _ = window.show();
  let _ = window.set_focus();
}

/// 윈도우 시작 때 숨어서 뜬 창들을 사람이 앱을 켤 때 함께 보인다
pub fn reveal_extras(app: &AppHandle) {
  for (label, window) in editors(app) {
    if is_extra(&label) && !window.is_visible().unwrap_or(true) {
      bring_forward(&window);
    }
  }
}

pub fn on_window_event(window: &Window, event: &WindowEvent) {
  if matches!(event, WindowEvent::Destroyed) {
    with_docs(|docs| docs.remove(window.label()));
    crate::memory::forget(window.label());
  }
}

/// 업데이트는 앱을 바로 끝내므로 창 자리를 미리 적어 둔다
#[tauri::command]
pub fn editor_windows_remember(app: AppHandle) {
  if !crate::workroom::isolated() {
    let _ = app.save_window_state(state_flags());
  }
}
