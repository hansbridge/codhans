// 코단스 — 미리보기 서버: 폴더마다 127.0.0.1 주소를 열어 HTML을 실제 사이트처럼 보여 준다 (2026-12-04)
// 저장하지 않은 편집 내용(덧씌움)이 있으면 디스크 파일 대신 그 내용을 내보낸다.
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::thread;
use tauri::State;
use tiny_http::{Header, Request, Response, Server};

const ANCESTOR_FALLBACK: usize = 6;

// 미리보기 페이지에 넣는 도우미: 다시 읽어도 스크롤 유지, 앱의 새로고침 신호 받기,
// 목차에서 고른 제목으로 옮기기(preview.js findHeading과 같은 찾기), 오류를 앱에 알리기
const HELPER_SCRIPT: &str = r#"<script data-hanseditor>
(() => {
  const key = "hb-scroll:" + location.pathname;
  const saved = sessionStorage.getItem(key);
  if (saved) {
    addEventListener("DOMContentLoaded", () => scrollTo(0, +saved));
    addEventListener("load", () => scrollTo(0, +saved));
  }
  addEventListener("beforeunload", () => sessionStorage.setItem(key, scrollY));
  const findHeading = ({ title, nth, index }) => {
    const decoder = document.createElement("textarea");
    decoder.innerHTML = title;
    const wanted = decoder.value.replace(/\s+/g, " ").trim();
    const all = [...document.querySelectorAll("h1, h2, h3, h4, h5, h6")];
    const same = all.filter((node) => node.textContent.replace(/\s+/g, " ").trim() === wanted);
    return same[nth] || same[0] || all[index];
  };
  const showHeading = (heading) => {
    if (!heading) return;
    heading.scrollIntoView({ block: "start" });
    for (let node = document.elementFromPoint(innerWidth / 2, 1); node && node !== document.body; ) {
      if (/fixed|sticky/.test(getComputedStyle(node).position)) {
        const overlap = node.getBoundingClientRect().bottom - heading.getBoundingClientRect().top;
        if (overlap > 0) scrollBy(0, -(overlap + 12));
        return;
      }
      node = node.parentElement;
    }
  };
  addEventListener("message", (event) => {
    if (event.source !== parent) return;
    if (event.data === "hb-reload") location.reload();
    if (event.data?.hb === "heading") showHeading(findHeading(event.data));
  });
  const report = (message) => parent.postMessage({ hb: "error", message: String(message) }, "*");
  addEventListener("error", (event) => report(event.message || "리소스를 불러오지 못했어요"));
  addEventListener("unhandledrejection", (event) => report(event.reason));
  const originalError = console.error;
  console.error = (...args) => {
    report(args.join(" "));
    originalError(...args);
  };
})();
</script>"#;

#[derive(Default)]
struct Inner {
  servers: HashMap<PathBuf, u16>,
  overlays: HashMap<String, String>,
}

#[derive(Default)]
pub struct PreviewState {
  inner: Arc<Mutex<Inner>>,
}

fn overlay_key(path: &Path) -> String {
  path.to_string_lossy().replace('/', "\\").to_lowercase()
}

fn percent_decode(text: &str) -> String {
  let bytes = text.as_bytes();
  let mut out = Vec::with_capacity(bytes.len());
  let mut index = 0;

  while index < bytes.len() {
    let hex = bytes
      .get(index + 1..index + 3)
      .and_then(|pair| std::str::from_utf8(pair).ok());
    match (
      bytes[index],
      hex.and_then(|pair| u8::from_str_radix(pair, 16).ok()),
    ) {
      (b'%', Some(value)) => {
        out.push(value);
        index += 3;
      }
      (byte, _) => {
        out.push(byte);
        index += 1;
      }
    }
  }
  String::from_utf8_lossy(&out).into_owned()
}

fn percent_encode(text: &str) -> String {
  text
    .bytes()
    .map(|byte| match byte {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (byte as char).to_string(),
      _ => format!("%{byte:02X}"),
    })
    .collect()
}

fn content_type(path: &Path) -> &'static str {
  let ext = path
    .extension()
    .and_then(|ext| ext.to_str())
    .unwrap_or("")
    .to_lowercase();
  match ext.as_str() {
    "html" | "htm" => "text/html; charset=utf-8",
    "css" => "text/css; charset=utf-8",
    "js" | "mjs" => "text/javascript; charset=utf-8",
    "json" | "webmanifest" => "application/json; charset=utf-8",
    "svg" => "image/svg+xml",
    "png" => "image/png",
    "jpg" | "jpeg" => "image/jpeg",
    "gif" => "image/gif",
    "webp" => "image/webp",
    "avif" => "image/avif",
    "ico" => "image/x-icon",
    "woff" => "font/woff",
    "woff2" => "font/woff2",
    "ttf" => "font/ttf",
    "otf" => "font/otf",
    "mp4" => "video/mp4",
    "webm" => "video/webm",
    "mp3" => "audio/mpeg",
    "wav" => "audio/wav",
    "pdf" => "application/pdf",
    "wasm" => "application/wasm",
    "xml" => "application/xml; charset=utf-8",
    "txt" | "md" | "csv" | "log" => "text/plain; charset=utf-8",
    _ => "application/octet-stream",
  }
}

/// 주소의 경로를 폴더 기준 상대 경로로 바꾼다. 「..」으로 폴더 밖을 넘보는 요청은 거절한다.
fn relative_path(url: &str) -> Option<PathBuf> {
  let raw = url.split(['?', '#']).next().unwrap_or("");
  let mut relative = PathBuf::new();

  for segment in percent_decode(raw).split('/') {
    match segment {
      "" | "." => {}
      ".." => return None,
      part => relative.push(part),
    }
  }
  Some(relative)
}

/// 요청 파일을 찾는다. 「/css/a.css」처럼 사이트 최상위 기준 경로도 맞추려고 상위 폴더까지 차례로 본다.
fn resolve(root: &Path, relative: &Path, inner: &Inner) -> Option<PathBuf> {
  let mut base = Some(root);

  for _ in 0..=ANCESTOR_FALLBACK {
    let dir = base?;
    let mut candidate = dir.join(relative);
    if candidate.is_dir() {
      candidate.push("index.html");
    }
    if inner.overlays.contains_key(&overlay_key(&candidate)) || candidate.is_file() {
      return Some(candidate);
    }
    base = dir.parent();
  }
  None
}

/// 페이지 스크립트보다 먼저 돌아야 첫 오류까지 잡으므로 <head> 바로 뒤(없으면 맨 앞)에 넣는다.
fn inject_helper(html: &str) -> String {
  let lower = html.to_ascii_lowercase();
  let after_tag = |tag: &str| {
    let start = lower.find(tag)?;
    lower[start..].find('>').map(|end| start + end + 1)
  };
  let position = after_tag("<head").or_else(|| after_tag("<html")).unwrap_or(0);
  format!("{}{}{}", &html[..position], HELPER_SCRIPT, &html[position..])
}

fn handle(request: Request, root: &Path, port: u16, inner: &Arc<Mutex<Inner>>) {
  // 다른 사이트가 이 주소를 빌려 파일을 읽는 공격(DNS 리바인딩)을 막는다
  let allowed = [format!("127.0.0.1:{port}"), format!("localhost:{port}")];
  let host_ok = request
    .headers()
    .iter()
    .any(|header| header.field.equiv("Host") && allowed.contains(&header.value.to_string()));

  let not_found = || Response::from_string("찾을 수 없어요").with_status_code(404);
  if !host_ok {
    let _ = request.respond(Response::from_string("forbidden").with_status_code(403));
    return;
  }

  let Some(relative) = relative_path(request.url()) else {
    let _ = request.respond(not_found());
    return;
  };
  let relative = if relative.as_os_str().is_empty() {
    PathBuf::from("index.html")
  } else {
    relative
  };

  let (file, overlay) = {
    let guard = inner.lock().unwrap();
    match resolve(root, &relative, &guard) {
      Some(file) => {
        let overlay = guard.overlays.get(&overlay_key(&file)).cloned();
        (file, overlay)
      }
      None => {
        drop(guard);
        let _ = request.respond(not_found());
        return;
      }
    }
  };

  let mime = content_type(&file);
  let body = match overlay {
    Some(text) => text.into_bytes(),
    None => match fs::read(&file) {
      Ok(bytes) => bytes,
      Err(_) => {
        let _ = request.respond(not_found());
        return;
      }
    },
  };
  let body = if mime.starts_with("text/html") {
    inject_helper(&String::from_utf8_lossy(&body)).into_bytes()
  } else {
    body
  };

  let headers = [
    Header::from_bytes("Content-Type", mime).unwrap(),
    Header::from_bytes("Cache-Control", "no-store").unwrap(),
  ];
  let mut response = Response::from_data(body);
  for header in headers {
    response.add_header(header);
  }
  let _ = request.respond(response);
}

fn ensure_server(inner: &Arc<Mutex<Inner>>, root: &Path) -> Result<u16, String> {
  let mut guard = inner.lock().unwrap();
  if let Some(port) = guard.servers.get(root) {
    return Ok(*port);
  }

  let server = Server::http("127.0.0.1:0").map_err(|error| error.to_string())?;
  let port = server
    .server_addr()
    .to_ip()
    .map(|address| address.port())
    .ok_or("주소를 열지 못했어요")?;
  guard.servers.insert(root.to_path_buf(), port);

  let root = root.to_path_buf();
  let shared = inner.clone();
  thread::spawn(move || {
    for request in server.incoming_requests() {
      handle(request, &root, port, &shared);
    }
  });
  Ok(port)
}

/// 파일을 미리보기 서버 주소로 바꾼다. 파일이 있는 폴더가 그 주소의 최상위가 된다.
#[tauri::command]
pub fn preview_url(state: State<PreviewState>, path: String) -> Result<String, String> {
  let file = PathBuf::from(&path);
  let root = file.parent().ok_or("폴더를 찾을 수 없어요")?;
  let name = file
    .file_name()
    .map(|name| name.to_string_lossy().into_owned())
    .unwrap_or_default();
  let port = ensure_server(&state.inner, root)?;
  Ok(format!("http://127.0.0.1:{port}/{}", percent_encode(&name)))
}

#[tauri::command]
pub fn preview_set_overlay(state: State<PreviewState>, path: String, text: String) {
  state
    .inner
    .lock()
    .unwrap()
    .overlays
    .insert(overlay_key(Path::new(&path)), text);
}

#[tauri::command]
pub fn preview_clear_overlay(state: State<PreviewState>, path: String) {
  state
    .inner
    .lock()
    .unwrap()
    .overlays
    .remove(&overlay_key(Path::new(&path)));
}
