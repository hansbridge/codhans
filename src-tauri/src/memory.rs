// 코단스 — 창을 내리거나 알림 영역으로 숨기면 화면 엔진(WebView2)에 메모리를 덜 쓰라고 알리고, 다시 올리면 되돌린다 (2026-12-07, 알림 영역 12-09)
use std::collections::HashSet;
use std::sync::Mutex;
use tauri::{Manager, WebviewWindow, Window, WindowEvent};
use webview2_com::Microsoft::Web::WebView2::Win32::{
  ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
  COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
};
use windows_core::Interface;

/// 메모리를 덜 쓰라고 해 둔 창들
static LOW: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// 이 창의 상태를 적어 두고, 바뀌었으면 true
fn remember(label: &str, low: bool) -> bool {
  let mut windows = LOW.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
  let windows = windows.get_or_insert_with(HashSet::new);
  if low {
    windows.insert(label.to_string())
  } else {
    windows.remove(label)
  }
}

/// 닫힌 창
pub fn forget(label: &str) {
  remember(label, false);
}

/// 창 크기가 바뀔 때마다 불린다
pub fn on_window_event(window: &Window, event: &WindowEvent) {
  if !matches!(event, WindowEvent::Resized(_)) {
    return;
  }
  let Some(webview) = window.app_handle().get_webview_window(window.label()) else {
    return;
  };
  let low = webview.is_minimized().unwrap_or(false) || !webview.is_visible().unwrap_or(true);
  apply(&webview, low);
}

/// 줄이기·되돌리기가 바뀐 순간에만 화면 엔진에 알린다
pub fn apply(webview: &WebviewWindow, low: bool) {
  if !remember(webview.label(), low) {
    return;
  }

  let _ = webview.with_webview(move |platform| unsafe {
    let Ok(core) = platform.controller().CoreWebView2() else {
      return;
    };
    let Ok(core) = core.cast::<ICoreWebView2_19>() else {
      return;
    };
    let level = if low {
      COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW
    } else {
      COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL
    };
    let _ = core.SetMemoryUsageTargetLevel(level);
  });
}
