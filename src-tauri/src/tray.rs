// 코단스 — 알림 영역 아이콘과 윈도우 시작 시 켜기: 원격 제어가 켜져 있으면 창을 닫아도 앱이 남아 휴대폰과 이어진다 (2026-12-09)
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, WebviewWindow};
use windows::core::{w, PCWSTR};
use windows::Win32::System::Registry::{
  RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ,
};

const RUN_KEY: PCWSTR = w!("Software\\Microsoft\\Windows\\CurrentVersion\\Run");
const RUN_NAME: PCWSTR = w!("HanseditorC");

/// --tray로 떠서(윈도우 시작 시) 아직 창을 보이지 않은 상태
static HIDDEN_START: AtomicBool = AtomicBool::new(false);
/// 시험 창은 이 PC의 시작 프로그램을 바꾸지 않고 여기에만 기억한다
static TEST_AUTOSTART: AtomicBool = AtomicBool::new(false);

pub fn set_hidden_start(hidden: bool) {
  HIDDEN_START.store(hidden, Ordering::Relaxed);
}

pub fn hidden_start() -> bool {
  HIDDEN_START.load(Ordering::Relaxed)
}

/// 아이콘은 만들어 두되 원격 제어가 켜질 때까지 보이지 않는다
pub fn create(app: &AppHandle) -> tauri::Result<()> {
  let open = MenuItem::with_id(app, "open", "코단스 열기", true, None::<&str>)?;
  let quit = MenuItem::with_id(app, "quit", "완전히 종료", true, None::<&str>)?;
  let menu = Menu::with_items(app, &[&open, &quit])?;
  let tooltip = if crate::workroom::isolated() { "코단스 (시험)" } else { "코단스" };

  let mut builder = TrayIconBuilder::with_id("main")
    .tooltip(tooltip)
    .menu(&menu)
    .show_menu_on_left_click(false)
    .on_menu_event(|app, event| match event.id.as_ref() {
      "open" => crate::workroom::reveal_main(app),
      // 휴대폰에서 시킨 일이 진행 중인지는 화면 쪽이 알아서 묻고 끝낸다
      "quit" => {
        let _ = app.emit_to("main", "quit-request", ());
      }
      _ => {}
    })
    .on_tray_icon_event(|tray, event| {
      if let TrayIconEvent::Click {
        button: MouseButton::Left,
        button_state: MouseButtonState::Up,
        ..
      } = event
      {
        crate::workroom::reveal_main(tray.app_handle());
      }
    });
  if let Some(icon) = app.default_window_icon() {
    builder = builder.icon(icon.clone());
  }
  let tray = builder.build(app)?;
  tray.set_visible(false)?;
  Ok(())
}

#[tauri::command]
pub fn tray_visible(app: AppHandle, visible: bool) {
  if let Some(tray) = app.tray_by_id("main") {
    let _ = tray.set_visible(visible);
  }
}

/// 창 닫기를 눌렀을 때: 창만 숨기고 화면 엔진 메모리를 줄인다
#[tauri::command]
pub fn window_to_tray(window: WebviewWindow) {
  let _ = window.hide();
  // 조용히 띄운 창(ShowWindow로 직접 보인 창)은 창 관리자가 보이는 줄 몰라 hide()를 건너뛴다
  if let Ok(handle) = window.hwnd() {
    use windows::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE};
    unsafe {
      let _ = ShowWindow(handle, SW_HIDE);
    }
  }
  crate::memory::apply(&window, true);
}

#[tauri::command]
pub fn app_quit(app: AppHandle) {
  app.exit(0);
}

#[tauri::command]
pub fn autostart_get() -> bool {
  if crate::workroom::isolated() {
    return TEST_AUTOSTART.load(Ordering::Relaxed);
  }
  unsafe { RegGetValueW(HKEY_CURRENT_USER, RUN_KEY, RUN_NAME, RRF_RT_REG_SZ, None, None, None).is_ok() }
}

#[tauri::command]
pub fn autostart_set(on: bool) -> Result<bool, String> {
  if crate::workroom::isolated() {
    TEST_AUTOSTART.store(on, Ordering::Relaxed);
    return Ok(on);
  }
  let result = unsafe {
    if on {
      let exe = std::env::current_exe().map_err(|err| err.to_string())?;
      let command = format!("\"{}\" --tray", exe.to_string_lossy());
      let wide: Vec<u16> = command.encode_utf16().chain(std::iter::once(0)).collect();
      RegSetKeyValueW(
        HKEY_CURRENT_USER,
        RUN_KEY,
        RUN_NAME,
        REG_SZ.0,
        Some(wide.as_ptr().cast()),
        (wide.len() * 2) as u32,
      )
    } else {
      let error = RegDeleteKeyValueW(HKEY_CURRENT_USER, RUN_KEY, RUN_NAME);
      // 이미 없으면 끈 것과 같다
      if error.0 == 2 {
        return Ok(false);
      }
      error
    }
  };
  result.ok().map_err(|err| err.to_string())?;
  Ok(on)
}
