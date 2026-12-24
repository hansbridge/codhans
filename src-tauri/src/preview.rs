// 코단스 — 미리보기 서버: 폴더마다 127.0.0.1 주소를 열어 HTML을 실제 사이트처럼 보여 준다 (2026-12-04)
// 저장하지 않은 편집 내용(덧씌움)이 있으면 디스크 파일 대신 그 내용을 내보낸다. 파일을 찾는 곳은 Source로 갈아 끼운다(휴대폰에서 고른 폴더는 docpreview.rs, 2026-12-14)
use std::collections::HashMap;
use std::fs;
use std::hash::{BuildHasher, Hasher, RandomState};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use tauri::State;
use tiny_http::{Header, Request, Response, Server};

const ANCESTOR_FALLBACK: usize = 6;

// 미리보기 페이지에 넣는 도우미: 다시 읽어도 스크롤 유지, 앱의 새로고침 신호 받기,
// 목차에서 고른 제목으로 옮기기(preview.js findHeading과 같은 찾기), 문서·코드 파일 링크는 편집기에서 열기, 오류를 앱에 알리기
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
  // 페이지 안을 누른 뒤에도 전체보기(F11·Esc)·통합검색·인쇄 키가 앱에 닿게 넘긴다. 페이지가 직접 쓰는 키는 넘기지 않는다
  addEventListener("keydown", (event) => {
    if (event.defaultPrevented) return;
    const letter = event.ctrlKey && !event.altKey && event.code;
    let key = event.key;
    if (letter === "KeyF" && event.shiftKey) key = "Ctrl+Shift+F";
    // 그냥 두면 이 페이지가 아니라 앱 화면 전체가 인쇄된다
    if (letter === "KeyP" && !event.shiftKey) key = "Ctrl+P";
    if (!["F11", "Escape", "Ctrl+Shift+F", "Ctrl+P"].includes(key)) return;
    if (key !== "Escape") event.preventDefault();
    parent.postMessage({ hb: "key", key }, "*");
  });
  // 마크다운·코드 링크는 페이지로 넘어가면 꾸밈없는 글자나 빈 화면이 된다. 페이지(html)끼리의 이동은 그대로 둔다
  addEventListener("click", (event) => {
    const link = event.target.closest?.("a[href]");
    if (!link || event.defaultPrevented || link.origin !== location.origin) return;
    if (!/\.(md|markdown|txt|csv|log|json|ya?ml|toml|xml|css|m?[jt]s|[jt]sx|py|sql|sh|ps1)$/i.test(link.pathname)) return;
    event.preventDefault();
    const href = link.getAttribute("href").split(/[?#]/)[0];
    const inFolder = location.pathname.lastIndexOf("/") > 0;
    const plain = !inFolder && !/^(\/|[a-z]+:)/i.test(href);
    parent.postMessage({ hb: "open", link: plain ? href : link.pathname.slice(1) }, "*");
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

/// 원문 커서 위치를 페이지에 표시하는 스크립트. 저장 전 문서를 그리는 preview.js도 같은 파일을 쓴다
const CURSOR_SCRIPT: &str = include_str!("../../src/framemark.js");

#[derive(Default)]
struct Inner {
  servers: HashMap<String, u16>,
  overlays: Overlays,
}

/// 저장하지 않은 편집 내용. 파일 자리(경로·문서 주소)로 찾는다
#[derive(Default, Clone)]
pub struct Overlays(Arc<Mutex<HashMap<String, String>>>);

impl Overlays {
  fn key(place: &str) -> String {
    place.replace('/', "\\").to_lowercase()
  }

  pub fn get(&self, place: &str) -> Option<Vec<u8>> {
    let texts = self.0.lock().unwrap();
    texts.get(&Self::key(place)).map(|text| text.clone().into_bytes())
  }

  fn set(&self, place: &str, text: String) {
    self.0.lock().unwrap().insert(Self::key(place), text);
  }

  fn clear(&self, place: &str) {
    self.0.lock().unwrap().remove(&Self::key(place));
  }
}

/// 미리보기 주소가 파일을 찾는 곳. 찾은 파일의 이름(종류 판정용)과 내용을 준다
pub trait Source: Send + Sync {
  fn read(&self, relative: &Path, overlays: &Overlays) -> Option<(PathBuf, Vec<u8>)>;
}

/// PC·휴대폰 안 경로로 읽는 폴더
struct Folder(PathBuf);

#[derive(Default)]
pub struct PreviewState {
  inner: Mutex<Inner>,
}

pub(crate) fn percent_decode(text: &str) -> String {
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

impl Source for Folder {
  /// 「/css/a.css」처럼 사이트 최상위 기준 경로도 맞추려고 상위 폴더까지 차례로 본다.
  fn read(&self, relative: &Path, overlays: &Overlays) -> Option<(PathBuf, Vec<u8>)> {
    for dir in self.0.ancestors().take(ANCESTOR_FALLBACK + 1) {
      let mut candidate = dir.join(relative);
      if candidate.is_dir() {
        candidate.push("index.html");
      }
      if let Some(text) = overlays.get(&candidate.to_string_lossy()) {
        return Some((candidate, text));
      }
      if candidate.is_file() {
        let bytes = fs::read(&candidate).ok()?;
        return Some((candidate, bytes));
      }
    }
    None
  }
}

/// 페이지 스크립트보다 먼저 돌아야 첫 오류까지 잡으므로 <head> 바로 뒤(없으면 맨 앞)에 넣는다.
fn inject_helper(html: &str) -> String {
  let lower = html.to_ascii_lowercase();
  let after_tag = |tag: &str| {
    let start = lower.find(tag)?;
    lower[start..].find('>').map(|end| start + end + 1)
  };
  let position = after_tag("<head").or_else(|| after_tag("<html")).unwrap_or(0);
  let (before, after) = html.split_at(position);
  format!("{before}{HELPER_SCRIPT}<script data-hanseditor>{CURSOR_SCRIPT}</script>{after}")
}

/// 미리보기 주소의 호스트. 휴대폰은 다른 앱도 이 기기의 127.0.0.1에 붙을 수 있어, 켤 때마다 새로 정하는
/// 열쇠를 이름에 넣고 그 이름으로 온 요청만 받는다(*.localhost는 브라우저가 이 기기로 잇는다)
fn host() -> &'static str {
  static HOST: OnceLock<String> = OnceLock::new();
  HOST.get_or_init(|| {
    if cfg!(target_os = "android") {
      let key = RandomState::new().build_hasher().finish();
      format!("p{key:016x}.localhost")
    } else {
      "127.0.0.1".into()
    }
  })
}

fn handle(request: Request, source: &dyn Source, port: u16, overlays: &Overlays) {
  // 다른 사이트가 이 주소를 빌려 파일을 읽는 공격(DNS 리바인딩)을 막는다
  let mut allowed = vec![format!("{}:{port}", host())];
  if !cfg!(target_os = "android") {
    allowed.push(format!("localhost:{port}"));
  }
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

  let Some((file, body)) = source.read(&relative, overlays) else {
    let _ = request.respond(not_found());
    return;
  };

  let mime = content_type(&file);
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
  // 휴대폰의 PDF 열람(pdfview.js)은 앱 화면이 직접 내용을 받아 그린다. 앱 화면 주소에만 읽기를 허락한다
  if cfg!(target_os = "android") && mime == "application/pdf" {
    let app = Header::from_bytes("Access-Control-Allow-Origin", "http://tauri.localhost").unwrap();
    response.add_header(app);
  }
  let _ = request.respond(response);
}

impl PreviewState {
  /// 폴더 하나에 주소 하나. 문서 이름까지 붙은 미리보기 주소를 준다
  pub fn url(&self, folder: &str, source: impl Source + 'static, name: &str) -> Result<String, String> {
    let port = ensure_server(&mut self.inner.lock().unwrap(), folder, source)?;
    Ok(format!("http://{}:{port}/{}", host(), percent_encode(name)))
  }

  fn overlays(&self) -> Overlays {
    self.inner.lock().unwrap().overlays.clone()
  }
}

fn ensure_server(inner: &mut Inner, folder: &str, source: impl Source + 'static) -> Result<u16, String> {
  if let Some(port) = inner.servers.get(folder) {
    return Ok(*port);
  }

  let server = Server::http("127.0.0.1:0").map_err(|error| error.to_string())?;
  let port = server
    .server_addr()
    .to_ip()
    .map(|address| address.port())
    .ok_or("주소를 열지 못했어요")?;
  inner.servers.insert(folder.to_string(), port);

  let overlays = inner.overlays.clone();
  let source = Arc::new(source);
  // 요청마다 따로 돌린다: 구글 드라이브처럼 느린 폴더에서 이미지 하나가 나머지를 막지 않게
  thread::spawn(move || {
    for request in server.incoming_requests() {
      let (source, overlays) = (source.clone(), overlays.clone());
      thread::spawn(move || handle(request, &*source, port, &overlays));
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
  state.url(&root.to_string_lossy(), Folder(root.to_path_buf()), &name)
}

#[tauri::command]
pub fn preview_set_overlay(state: State<PreviewState>, path: String, text: String) {
  state.overlays().set(&path, text);
}

#[tauri::command]
pub fn preview_clear_overlay(state: State<PreviewState>, path: String) {
  state.overlays().clear(&path);
}
