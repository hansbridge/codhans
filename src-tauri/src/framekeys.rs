// 코단스 — PDF 보기 칸 안에서 누른 F11·Esc를 화면에 알리기: PDF 보기는 페이지에 키를 넘기지 않아 화면 엔진에서 받는다 (2026-12-23)
use tauri::{Emitter, WebviewWindow};
use webview2_com::AcceleratorKeyPressedEventHandler;
use webview2_com::Microsoft::Web::WebView2::Win32::{
  COREWEBVIEW2_KEY_EVENT_KIND, COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN,
};

const VK_ESCAPE: u32 = 0x1B;
const VK_F11: u32 = 0x7A;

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
  });
}
