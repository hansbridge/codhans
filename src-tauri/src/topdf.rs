// 코단스 — 웹페이지를 PDF로: 보이지 않는 창에 페이지를 열고 화면 엔진의 인쇄 기능으로 바꾼다.
// 문서에 지정된 인쇄용 스타일과 쪽 나눔을 그대로 따른다 (2026-12-24)
// 화면에서: invoke("page_pdf", { url, look: { background, scale, margin } }) → PDF 내용(ArrayBuffer). margin은 mm 숫자나 null
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Mutex as Slot;
use std::time::Duration;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tokio::sync::{oneshot, Mutex};
use tokio::time::timeout;
use webview2_com::CallDevToolsProtocolMethodCompletedHandler;
use windows_core::HSTRING;

pub const LABEL: &str = "print-paper";
/// 바깥 자료가 이 안에 다 오지 않으면 온 데까지로 만든다
const LOADING: Duration = Duration::from_secs(20);
const WORKING: Duration = Duration::from_secs(120);
const A4_INCHES: (f64, f64) = (8.2677, 11.6929);

/// 글꼴과 이미지가 다 올 때까지 기다린다. 화면에 들어와야 읽는 이미지도 미리 읽힌다
const SETTLE: &str = "(async () => {
  for (const image of document.images) image.loading = 'eager';
  const images = [...document.images].map((image) => image.decode().catch(() => {}));
  const ready = Promise.all([document.fonts.ready, ...images]);
  await Promise.race([ready, new Promise((done) => setTimeout(done, 10000))]);
})()";

#[derive(Deserialize)]
pub struct Look {
  background: bool,
  scale: f64,
  /// 여백(mm). 비우면 문서가 정한 대로, 정하지 않은 문서는 10mm
  margin: Option<f64>,
}

type Answer = Result<Value, String>;

/// 화면 엔진의 개발자 도구 명령 하나를 부르고 답을 기다린다
async fn ask(window: &WebviewWindow, method: &'static str, options: Value) -> Answer {
  let (sender, receiver) = oneshot::channel::<Answer>();
  window
    .with_webview(move |platform| unsafe {
      let handler = CallDevToolsProtocolMethodCompletedHandler::create(Box::new(move |result, text| {
        let answer = result
          .map_err(|error| error.to_string())
          .and_then(|()| serde_json::from_str(&text).map_err(|error| error.to_string()));
        let _ = sender.send(answer);
        Ok(())
      }));
      if let Ok(core) = platform.controller().CoreWebView2() {
        let options = HSTRING::from(options.to_string());
        let _ = core.CallDevToolsProtocolMethod(&HSTRING::from(method), &options, &handler);
      }
    })
    .map_err(|error| error.to_string())?;
  match timeout(WORKING, receiver).await {
    Ok(Ok(answer)) => answer,
    _ => Err(format!("{method} 응답 없음")),
  }
}

/// 페이지가 알림 창·새 창·내려받기를 띄우지 못하게 한 보이지 않는 창
fn hidden_window(app: &AppHandle, loaded: oneshot::Sender<()>) -> Result<WebviewWindow, String> {
  // 화면 엔진 실행 인자가 다르면 같은 프로필로 창을 더 열 수 없어 첫 창의 설정을 물려받는다
  let mut config = app.config().app.windows.first().cloned().ok_or("창 설정이 없어요")?;
  config.label = LABEL.into();
  config.url = WebviewUrl::External("about:blank".parse().map_err(|_| "주소 오류")?);
  config.visible = false;
  config.focus = false;
  config.focusable = false;
  config.skip_taskbar = true;
  config.drag_drop_enabled = false;
  let loaded = Slot::new(Some(loaded));
  let window = WebviewWindowBuilder::from_config(app, &config)
    .map_err(|error| error.to_string())?
    .on_new_window(|_, _| NewWindowResponse::Deny)
    .on_download(|_, _| false)
    .on_page_load(move |_, payload| {
      if payload.event() != PageLoadEvent::Finished || payload.url().scheme() == "about" {
        return;
      }
      let sender = loaded.lock().ok().and_then(|mut slot| slot.take());
      if let Some(sender) = sender {
        let _ = sender.send(());
      }
    })
    .build()
    .map_err(|error| error.to_string())?;
  window
    .with_webview(|platform| unsafe {
      let settings = platform.controller().CoreWebView2().and_then(|core| core.Settings());
      if let Ok(settings) = settings {
        let _ = settings.SetAreDefaultScriptDialogsEnabled(false);
      }
    })
    .map_err(|error| error.to_string())?;
  Ok(window)
}

async fn make(
  window: &WebviewWindow,
  loaded: oneshot::Receiver<()>,
  url: Url,
  look: &Look,
) -> Result<Vec<u8>, String> {
  window.navigate(url).map_err(|error| error.to_string())?;
  let _ = timeout(LOADING, loaded).await;

  let forced = look.margin.map_or(String::new(), |margin| {
    format!(
      "document.head.insertAdjacentHTML('beforeend', '<style>@page {{ margin: {margin}mm !important }}</style>');"
    )
  });
  let settle = json!({ "expression": format!("{forced}{SETTLE}"), "awaitPromise": true });
  ask(window, "Runtime.evaluate", settle).await?;

  let margin = look.margin.unwrap_or(10.0) / 25.4;
  let answer = ask(
    window,
    "Page.printToPDF",
    json!({
      "printBackground": look.background,
      "preferCSSPageSize": true,
      "scale": look.scale.clamp(0.1, 2.0),
      "paperWidth": A4_INCHES.0,
      "paperHeight": A4_INCHES.1,
      "marginTop": margin,
      "marginBottom": margin,
      "marginLeft": margin,
      "marginRight": margin,
    }),
  )
  .await?;
  let data = answer["data"].as_str().ok_or("PDF 내용이 비어 있어요")?;
  STANDARD.decode(data).map_err(|error| error.to_string())
}

/// 주소의 페이지를 PDF로 바꿔 내용을 돌려준다. 한 번에 하나씩 한다
#[tauri::command]
pub async fn page_pdf(app: AppHandle, url: Url, look: Look) -> Result<tauri::ipc::Response, String> {
  static TURN: Mutex<()> = Mutex::const_new(());
  let _turn = TURN.lock().await;
  if let Some(old) = app.get_webview_window(LABEL) {
    let _ = old.destroy();
  }
  let (sender, loaded) = oneshot::channel();
  let window = hidden_window(&app, sender)?;
  let result = make(&window, loaded, url, &look).await;
  let _ = window.destroy();
  result.map(tauri::ipc::Response::new)
}
