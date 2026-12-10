// 코단스 — 처음 켤 때 앞 판(C는 B, 없으면 1.x)의 설정을 읽어 이어받는다 (2026-12-05, C 2026-12-07)
use std::fs;
use tauri::{AppHandle, Manager};

const KEY: &[u8] = b"hanseditor:settings";

/// 웹뷰 저장소 기록(leveldb .log)에서 설정 값의 마지막 모습을 찾는다. 못 찾으면 None.
fn last_value(bytes: &[u8]) -> Option<String> {
  let mut found = None;
  let mut from = 0;
  while let Some(at) = memchr::memmem::find(&bytes[from..], KEY) {
    let mut pos = from + at + KEY.len();
    from = pos;

    // 값 길이(varint) 다음 첫 바이트가 글자 방식: 1 = 1바이트 글자, 0 = UTF-16
    let mut length = 0usize;
    let mut shift = 0;
    while let Some(&byte) = bytes.get(pos) {
      length |= ((byte & 0x7f) as usize) << shift;
      pos += 1;
      shift += 7;
      if byte & 0x80 == 0 || shift > 28 {
        break;
      }
    }
    let Some(value) = bytes.get(pos..pos + length) else {
      continue;
    };
    let text = match value.split_first() {
      Some((1, rest)) => rest.iter().map(|&byte| byte as char).collect::<String>(),
      Some((0, rest)) => String::from_utf16_lossy(
        &rest
          .chunks_exact(2)
          .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
          .collect::<Vec<_>>(),
      ),
      _ => continue,
    };
    if serde_json::from_str::<serde_json::Value>(&text).is_ok() {
      found = Some(text);
    }
  }
  found
}

/// C는 B 설정을 먼저, 없으면 1.x 설정을 이어받는다(B 자료 복사가 실패했을 때의 대비).
/// 시험용 실행은 쓰고 있는 코단스의 설정(열린 파일 목록 등)을 읽지 않는다.
#[tauri::command]
pub fn legacy_settings(app: AppHandle) -> Option<String> {
  if crate::workroom::isolated() {
    return None;
  }
  let local = app.path().local_data_dir().ok()?;
  ["kr.hansbridge.editor.b", "kr.hansbridge.editor"]
    .iter()
    .find_map(|id| settings_in(&local.join(id)))
}

fn settings_in(app_dir: &std::path::Path) -> Option<String> {
  let dir = app_dir.join("EBWebView\\Default\\Local Storage\\leveldb");
  let mut logs: Vec<_> = fs::read_dir(dir)
    .ok()?
    .flatten()
    .map(|item| item.path())
    .filter(|path| path.extension().is_some_and(|ext| ext == "log"))
    .collect();
  logs.sort();
  logs
    .iter()
    .rev()
    .find_map(|path| fs::read(path).ok().and_then(|bytes| last_value(&bytes)))
}
