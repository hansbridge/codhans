// 코단스 — PDF 보기 칸 안에서 누른 F11·Esc·Ctrl+Shift+F·Ctrl+P를 화면에 알리기: PDF 보기는 페이지에 키를 넘기지 않아 화면 엔진에서 받는다 (2026-12-23)
use tauri::{Emitter, WebviewWindow};
use windows::Win32::UI::Input::KeyboardAndMouse::{
  GetKeyState, VIRTUAL_KEY, VK_CONTROL, VK_MENU, VK_SHIFT,
};
use webview2_com::AcceleratorKeyPressedEventHandler;
use webview2_com::Microsoft::Web::WebView2::Win32::{
  ICoreWebView2AcceleratorKeyPressedEventArgs2, ICoreWebView2Settings7, COREWEBVIEW2_KEY_EVENT_KIND,
  COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, COREWEBVIEW2_PDF_TOOLBAR_ITEMS_PRINT,
};
use windows_core::Interface;

const VK_F: u32 = 0x46;
const VK_P: u32 = 0x50;
const VK_ESCAPE: u32 = 0x1B;
const VK_F11: u32 = 0x7A;

fn held(key: VIRTUAL_KEY) -> bool {
  unsafe { GetKeyState(i32::from(key.0)) < 0 }
}

/// 키는 그대로 흘려보내고 알리기만 한다. 초점이 보기 칸에 있을 때 쓸지는 화면(fullscreen.js)이 정한다
pub fn watch(window: &WebviewWindow) {
  let target = window.clone();
  let _ = window.with_webview(move |platform| unsafe {
    let handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
      let Some(args) = args else {
        return Ok(());
      };
      let mut kind = COREWEBVIEW2_KEY_EVENT_KIND::default();
      let mut key = 0u32;
      args.KeyEventKind(&mut kind)?;
      args.VirtualKey(&mut key)?;
      let name = match key {
        VK_F11 => "F11",
        VK_ESCAPE => "Escape",
        VK_F if held(VK_CONTROL) && held(VK_SHIFT) && !held(VK_MENU) => "Ctrl+Shift+F",
        VK_P if held(VK_CONTROL) && !held(VK_SHIFT) && !held(VK_MENU) => {
          // 화면 엔진의 기본 인쇄만 막는다. 키는 페이지에도 그대로 닿는다
          if let Ok(args) = args.cast::<ICoreWebView2AcceleratorKeyPressedEventArgs2>() {
            args.SetIsBrowserAcceleratorKeyEnabled(false)?;
          }
          "Ctrl+P"
        }
        _ => return Ok(()),
      };
      if kind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN {
        let _ = target.emit_to(target.label(), "frame-key", name);
      }
      Ok(())
    }));
    let mut token = 0i64;
    let _ = platform
      .controller()
      .add_AcceleratorKeyPressed(&handler, &mut token);
    // PDF 보기의 인쇄 버튼은 화면 엔진의 인쇄 창으로 이어진다. 인쇄는 앱의 인쇄 창 하나로 모은다
    let settings = platform.controller().CoreWebView2().and_then(|core| core.Settings());
    if let Ok(settings) = settings.and_then(|settings| settings.cast::<ICoreWebView2Settings7>()) {
      let _ = settings.SetHiddenPdfToolbarItems(COREWEBVIEW2_PDF_TOOLBAR_ITEMS_PRINT);
    }
  });
}
