// 코단스 — 파일 읽기·쓰기(인코딩 판별), 폴더 목록, 이름 검색(폴더 하나·통합검색), 파일 조작 (2026-12-04)
use encoding_rs::{EUC_KR, UTF_16BE, UTF_16LE};
use serde::Serialize;
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, UNIX_EPOCH};
use tauri::ipc::Channel;

const SKIP_DIRS: &[&str] = &[
  "node_modules",
  ".git",
  "target",
  ".next",
  "__pycache__",
  ".venv",
  "$RECYCLE.BIN",
  "System Volume Information",
];

#[derive(Serialize)]
pub struct TextFile {
  text: String,
  encoding: String,
  mtime: f64,
  size: u64,
}

#[derive(Serialize)]
pub struct Entry {
  name: String,
  path: String,
  dir: bool,
  size: u64,
  mtime: f64,
  hidden: bool,
}

pub(crate) fn to_err(error: impl std::fmt::Display) -> String {
  error.to_string()
}

pub(crate) fn mtime_of(meta: &fs::Metadata) -> f64 {
  meta
    .modified()
    .ok()
    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
    .map(|duration| duration.as_millis() as f64)
    .unwrap_or(0.0)
}

#[cfg(windows)]
fn attributes(meta: &fs::Metadata) -> u32 {
  use std::os::windows::fs::MetadataExt;
  meta.file_attributes()
}

/// 안드로이드에는 숨김·시스템 속성이 없다. 점으로 시작하는 이름만 숨김으로 본다
#[cfg(not(windows))]
fn attributes(_meta: &fs::Metadata) -> u32 {
  0
}

/* ── 인코딩 ── */

pub(crate) fn decode(bytes: &[u8], forced: Option<&str>) -> Result<(String, &'static str), String> {
  let utf8 = |data: &[u8]| String::from_utf8_lossy(data).into_owned();

  match forced {
    Some("UTF-8") => return Ok((utf8(bytes), "UTF-8")),
    Some("EUC-KR") => return Ok((EUC_KR.decode_without_bom_handling(bytes).0.into_owned(), "EUC-KR")),
    _ => {}
  }

  if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
    return Ok((utf8(&bytes[3..]), "UTF-8 BOM"));
  }
  if bytes.starts_with(&[0xFF, 0xFE]) {
    return Ok((
      UTF_16LE.decode_without_bom_handling(&bytes[2..]).0.into_owned(),
      "UTF-16LE",
    ));
  }
  if bytes.starts_with(&[0xFE, 0xFF]) {
    return Ok((
      UTF_16BE.decode_without_bom_handling(&bytes[2..]).0.into_owned(),
      "UTF-16BE",
    ));
  }

  let head = &bytes[..bytes.len().min(8000)];
  if head.contains(&0) {
    return Err("텍스트 파일이 아니어서 열 수 없음".into());
  }

  match std::str::from_utf8(bytes) {
    Ok(text) => Ok((text.to_owned(), "UTF-8")),
    Err(_) => Ok((EUC_KR.decode_without_bom_handling(bytes).0.into_owned(), "EUC-KR")),
  }
}

fn encode(text: &str, encoding: &str) -> Result<Vec<u8>, String> {
  let utf16 = |little: bool| -> Vec<u8> {
    let mut out = if little {
      vec![0xFF, 0xFE]
    } else {
      vec![0xFE, 0xFF]
    };
    for unit in text.encode_utf16() {
      let pair = if little {
        unit.to_le_bytes()
      } else {
        unit.to_be_bytes()
      };
      out.extend_from_slice(&pair);
    }
    out
  };

  Ok(match encoding {
    "UTF-8 BOM" => [&[0xEF, 0xBB, 0xBF][..], text.as_bytes()].concat(),
    "UTF-16LE" => utf16(true),
    "UTF-16BE" => utf16(false),
    "EUC-KR" => {
      let (bytes, _, unmappable) = EUC_KR.encode(text);
      if unmappable {
        return Err("EUC-KR로 저장할 수 없는 글자 포함 · 인코딩을 UTF-8로 변경 후 저장 필요".into());
      }
      bytes.into_owned()
    }
    _ => text.as_bytes().to_vec(),
  })
}

/// 글자가 아닌 파일의 내용을 통째로 준다(PDF 인쇄)
#[tauri::command(async)]
pub fn read_file_bytes(path: PathBuf) -> Result<tauri::ipc::Response, String> {
  fs::read(path).map(tauri::ipc::Response::new).map_err(to_err)
}

#[tauri::command]
pub fn read_text(path: String, encoding: Option<String>) -> Result<TextFile, String> {
  let meta = fs::metadata(&path).map_err(to_err)?;
  if meta.len() > 50 * 1024 * 1024 {
    return Err("50MB를 초과하는 파일은 열 수 없음".into());
  }

  let bytes = fs::read(&path).map_err(to_err)?;
  let (text, detected) = decode(&bytes, encoding.as_deref())?;

  Ok(TextFile {
    text,
    encoding: detected.into(),
    mtime: mtime_of(&meta),
    size: meta.len(),
  })
}

#[tauri::command]
pub fn write_text(path: String, text: String, encoding: String) -> Result<f64, String> {
  let bytes = encode(&text, &encoding)?;
  fs::write(&path, bytes).map_err(to_err)?;
  let meta = fs::metadata(&path).map_err(to_err)?;
  Ok(mtime_of(&meta))
}

/* ── 폴더 목록·검색 ── */

#[tauri::command]
pub fn list_dir(path: String) -> Result<Vec<Entry>, String> {
  let mut entries: Vec<Entry> = fs::read_dir(&path)
    .map_err(to_err)?
    .filter_map(|item| item.ok())
    .filter_map(|item| {
      let meta = item.metadata().ok()?;
      let attrs = attributes(&meta);
      // 숨김+시스템 항목(휴지통, 시스템 폴더)은 보여 주지 않는다
      if attrs & 0x2 != 0 && attrs & 0x4 != 0 {
        return None;
      }
      let name = item.file_name().to_string_lossy().into_owned();

      Some(Entry {
        hidden: attrs & 0x2 != 0 || name.starts_with('.'),
        path: item.path().to_string_lossy().into_owned(),
        dir: meta.is_dir(),
        size: meta.len(),
        mtime: mtime_of(&meta),
        name,
      })
    })
    .collect();

  entries.sort_by(|a, b| {
    b.dir
      .cmp(&a.dir)
      .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
  });
  Ok(entries)
}

#[cfg(windows)]
#[derive(Serialize)]
pub struct Drive {
  root: String,
  label: String,
}

#[cfg(windows)]
#[link(name = "kernel32")]
extern "system" {
  fn GetVolumeInformationW(
    root: *const u16,
    name: *mut u16,
    name_len: u32,
    serial: *mut u32,
    max_component: *mut u32,
    flags: *mut u32,
    fs_name: *mut u16,
    fs_name_len: u32,
  ) -> i32;
  fn GetDriveTypeW(root: *const u16) -> u32;
}

#[cfg(windows)]
/// 윈도우 탐색기처럼 「Google Drive (G:)」 꼴로 보여 줄 이름. 이름이 없으면 드라이브 종류로 부른다.
fn drive_label(root: &str) -> String {
  let wide: Vec<u16> = root.encode_utf16().chain(Some(0)).collect();
  let mut name = [0u16; 261];
  let ok = unsafe {
    GetVolumeInformationW(
      wide.as_ptr(),
      name.as_mut_ptr(),
      name.len() as u32,
      std::ptr::null_mut(),
      std::ptr::null_mut(),
      std::ptr::null_mut(),
      std::ptr::null_mut(),
      0,
    )
  };
  let end = name.iter().position(|&c| c == 0).unwrap_or(0);
  let label = if ok != 0 { String::from_utf16_lossy(&name[..end]) } else { String::new() };
  if !label.trim().is_empty() {
    return label;
  }
  match unsafe { GetDriveTypeW(wide.as_ptr()) } {
    2 => "이동식 디스크",
    4 => "네트워크 드라이브",
    5 => "CD 드라이브",
    _ => "로컬 디스크",
  }
  .to_string()
}

#[cfg(windows)]
#[tauri::command]
pub async fn list_drives() -> Vec<Drive> {
  tauri::async_runtime::spawn_blocking(|| {
    (b'A'..=b'Z')
      .map(|letter| format!("{}:\\", letter as char))
      .filter(|root| Path::new(root).exists())
      .map(|root| Drive { label: drive_label(&root), root })
      .collect()
  })
  .await
  .unwrap_or_default()
}

#[tauri::command]
pub async fn search_files(root: String, query: String, limit: usize) -> Result<Vec<Entry>, String> {
  tauri::async_runtime::spawn_blocking(move || search_blocking(&root, &query, limit))
    .await
    .map_err(to_err)
}

/// 가까운 폴더부터 넓게 훑어 이름에 검색어가 모두 들어간 항목을 찾는다.
fn search_blocking(root: &str, query: &str, limit: usize) -> Vec<Entry> {
  let terms: Vec<String> = query
    .to_lowercase()
    .split_whitespace()
    .map(String::from)
    .collect();
  let started = Instant::now();
  let mut queue = VecDeque::from([PathBuf::from(root)]);
  let mut found = Vec::new();
  let mut visited = 0usize;

  while let Some(dir) = queue.pop_front() {
    let Ok(items) = fs::read_dir(&dir) else { continue };

    for item in items.flatten() {
      visited += 1;
      let name = item.file_name().to_string_lossy().into_owned();
      let Ok(meta) = item.metadata() else { continue };

      if meta.is_dir() && !SKIP_DIRS.contains(&name.as_str()) {
        queue.push_back(item.path());
      }

      let lower = name.to_lowercase();
      if terms.iter().all(|term| lower.contains(term.as_str())) {
        found.push(entry_of(&item.path(), name, &meta));
      }

      let exhausted = visited > 300_000 || started.elapsed() > Duration::from_secs(5);
      if found.len() >= limit || exhausted {
        return found;
      }
    }
  }
  found
}

/* ── 통합검색: 드라이브 하나를 통째로 훑으며 찾는 대로 화면에 보낸다 ── */

/// 드라이브 맨 위에서만 건너뛰는 윈도우 폴더. 수십만 개라 다른 결과가 늦어진다
const SYSTEM_DIRS: &[&str] = &["Windows", "$WinREAgent", "$SysReset", "Recovery"];
const SEARCH_BATCH: Duration = Duration::from_millis(150);
const SEARCH_TIME: Duration = Duration::from_secs(40);

/// 마지막으로 시작한 검색의 번호. 글자를 더 치면 앞서 돌던 검색은 멈춘다
static SEARCH_TURN: AtomicU64 = AtomicU64::new(0);

/// 다 훑었으면 true. 개수·시간 한도에 걸렸거나 새 검색이 시작돼 멈췄으면 false
#[tauri::command]
pub async fn search_place(
  root: String,
  query: String,
  limit: usize,
  turn: u64,
  found: Channel<Vec<Entry>>,
) -> Result<bool, String> {
  SEARCH_TURN.fetch_max(turn, Ordering::Relaxed);
  tauri::async_runtime::spawn_blocking(move || search_streaming(&root, &query, limit, turn, &found))
    .await
    .map_err(to_err)
}

fn search_streaming(
  root: &str,
  query: &str,
  limit: usize,
  turn: u64,
  found: &Channel<Vec<Entry>>,
) -> bool {
  let query = query.to_lowercase();
  let terms: Vec<&str> = query.split_whitespace().collect();
  let started = Instant::now();
  let mut queue = VecDeque::from([PathBuf::from(root)]);
  let mut batch = Vec::new();
  let mut sent_at = started;
  let mut count = 0usize;

  let done = loop {
    let Some(dir) = queue.pop_front() else { break true };
    if SEARCH_TURN.load(Ordering::Relaxed) != turn || started.elapsed() > SEARCH_TIME {
      break false;
    }
    let at_drive_root = dir.parent().is_none();
    let Ok(items) = fs::read_dir(&dir) else { continue };

    for item in items.flatten() {
      let name = item.file_name().to_string_lossy().into_owned();
      let is_dir = item.file_type().is_ok_and(|kind| kind.is_dir());
      let skipped = SKIP_DIRS.contains(&name.as_str())
        || (at_drive_root && SYSTEM_DIRS.contains(&name.as_str()));
      if is_dir && !skipped {
        queue.push_back(item.path());
      }

      let lower = name.to_lowercase();
      if terms.iter().all(|term| lower.contains(term)) {
        let Ok(meta) = item.metadata() else { continue };
        batch.push(entry_of(&item.path(), name, &meta));
        count += 1;
      }
    }
    if count >= limit {
      break false;
    }
    if !batch.is_empty() && sent_at.elapsed() > SEARCH_BATCH {
      let _ = found.send(std::mem::take(&mut batch));
      sent_at = Instant::now();
    }
  };
  if !batch.is_empty() {
    let _ = found.send(batch);
  }
  done
}

fn entry_of(path: &Path, name: String, meta: &fs::Metadata) -> Entry {
  Entry {
    hidden: name.starts_with('.'),
    path: path.to_string_lossy().into_owned(),
    dir: meta.is_dir(),
    size: meta.len(),
    mtime: mtime_of(meta),
    name,
  }
}

/// 열린 파일들의 마지막 수정 시각. 없는 파일은 0.
#[tauri::command]
pub fn file_mtimes(paths: Vec<String>) -> Vec<f64> {
  paths
    .iter()
    .map(|path| fs::metadata(path).map(|meta| mtime_of(&meta)).unwrap_or(0.0))
    .collect()
}

#[tauri::command]
pub fn path_kind(path: String) -> &'static str {
  match fs::metadata(&path) {
    Ok(meta) if meta.is_dir() => "dir",
    Ok(_) => "file",
    Err(_) => "none",
  }
}

/* ── 파일 조작 ── */

#[tauri::command]
pub fn create_file(path: String) -> Result<(), String> {
  fs::OpenOptions::new()
    .write(true)
    .create_new(true)
    .open(&path)
    .map_err(to_err)?;
  Ok(())
}

#[tauri::command]
pub fn create_dir(path: String) -> Result<(), String> {
  fs::create_dir(&path).map_err(to_err)
}

#[tauri::command]
pub fn rename_path(from: String, to: String) -> Result<(), String> {
  if Path::new(&to).exists() {
    return Err("같은 이름이 이미 있음".into());
  }
  fs::rename(&from, &to).map_err(to_err)
}

#[cfg(windows)]
#[tauri::command]
pub fn trash_path(path: String) -> Result<(), String> {
  trash::delete(&path).map_err(to_err)
}

#[cfg(windows)]
#[tauri::command]
pub fn reveal_path(path: String) -> Result<(), String> {
  std::process::Command::new("explorer.exe")
    .arg(format!("/select,{path}"))
    .spawn()
    .map_err(to_err)?;
  Ok(())
}

#[cfg(windows)]
#[tauri::command]
pub fn open_default(path: String) -> Result<(), String> {
  tauri_plugin_opener::open_path(path, None::<&str>).map_err(to_err)
}
