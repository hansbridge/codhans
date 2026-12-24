// 코단스 — 글자가 아닌 파일(PDF)을 통째로 저장하고, 덮어쓰기 전의 원본을 앱 안에 보관한다. PC와 휴대폰이 함께 쓴다 (2026-12-24)
use serde::Serialize;
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{ipc, AppHandle, Manager};

use crate::files::{mtime_of, to_err};
use crate::printjob::drop_old;
#[cfg(mobile)]
use crate::printjob::spool_path;

/// 처음 원본 하나에 더해, 가장 최근 것을 이만큼 남긴다
const RECENT: usize = 5;

/// 같은 파일에 이어 쓴다. 새로 만들어 바꿔치기하면 구글 드라이브가 다른 파일로 여겨 공유가 끊긴다.
/// 쓰다가 실패하거나 쓴 내용이 다르면 이전 내용으로 되돌린다
fn overwrite(path: &Path, bytes: &[u8]) -> Result<f64, String> {
  let before = match fs::read(path) {
    Ok(before) => Some(before),
    Err(error) if error.kind() == ErrorKind::NotFound => None,
    Err(error) => return Err(to_err(error)),
  };
  if let Err(error) = pour(path, bytes).and_then(|()| check(path, bytes)) {
    let _ = match &before {
      Some(before) => pour(path, before),
      None => fs::remove_file(path),
    };
    return Err(to_err(error));
  }
  Ok(mtime_of(&fs::metadata(path).map_err(to_err)?))
}

/// 늘어날 자리를 먼저 잡아, 디스크가 모자라면 내용을 건드리기 전에 멈춘다
fn pour(path: &Path, bytes: &[u8]) -> io::Result<()> {
  let mut file = OpenOptions::new().write(true).create(true).truncate(false).open(path)?;
  let (before, after) = (file.metadata()?.len(), bytes.len() as u64);
  if after > before {
    if let Err(error) = file.set_len(after) {
      let _ = file.set_len(before);
      return Err(error);
    }
  }
  file.seek(SeekFrom::Start(0))?;
  file.write_all(bytes)?;
  file.set_len(after)?;
  file.sync_all()
}

fn check(path: &Path, bytes: &[u8]) -> io::Result<()> {
  let same = fs::read(path)? == bytes;
  same.then_some(()).ok_or_else(|| io::Error::other("저장한 내용이 원래 내용과 달라요"))
}

/// 화면이 바이트를 그대로 보낸다. 경로는 머리글 x-path에 퍼센트 인코딩으로 온다
#[cfg(desktop)]
#[tauri::command(async)]
pub fn write_file_bytes(request: ipc::Request<'_>) -> Result<f64, String> {
  let path = request.headers().get("x-path").and_then(|value| value.to_str().ok());
  let path = crate::preview::percent_decode(path.ok_or("저장할 자리가 없어요")?);
  let ipc::InvokeBody::Raw(bytes) = request.body() else {
    return Err("저장할 내용을 받지 못했어요".into());
  };
  overwrite(Path::new(&path), bytes)
}

/// 휴대폰은 나눠 담아 둔 임시 파일(printjob.rs)의 내용으로 저장한다
#[cfg(mobile)]
#[tauri::command(async)]
pub fn write_file_spool(app: AppHandle, id: String, path: PathBuf) -> Result<f64, String> {
  overwrite(&path, &fs::read(spool_path(&app, &id)?).map_err(to_err)?)
}

/* ── 원본 보관 ── */

#[derive(Serialize)]
pub struct Kept {
  id: String,
  at: u64,
  size: u64,
}

/// 파일마다의 보관 폴더. 이름은 경로를 줄인 값(FNV-1a)이라 앱을 새로 깔아도 같다
fn kept_dir(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
  let key = if cfg!(windows) { path.replace('/', "\\").to_lowercase() } else { path.to_string() };
  let hash = key.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
    (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
  });
  let data = app.path().app_local_data_dir().map_err(to_err)?;
  Ok(data.join("originals").join(format!("{hash:016x}")))
}

/// 새것부터
fn listing(folder: &Path) -> Vec<Kept> {
  let mut list: Vec<Kept> = fs::read_dir(folder)
    .into_iter()
    .flatten()
    .flatten()
    .filter_map(|entry| {
      let id = entry.file_name().into_string().ok()?;
      Some(Kept { at: id.parse().ok()?, size: entry.metadata().ok()?.len(), id })
    })
    .collect();
  list.sort_by(|a, b| b.at.cmp(&a.at));
  list
}

fn keep(folder: &Path, from: &Path, now: u64) -> Result<(), String> {
  fs::create_dir_all(folder).map_err(to_err)?;
  let list = listing(folder);
  // 같은 순간에 두 번 보관해도 앞의 것을 덮지 않는다
  let at = list.first().map_or(now, |last| now.max(last.at + 1));
  fs::copy(from, folder.join(at.to_string())).map_err(to_err)?;

  let oldest = list.len();
  for (index, item) in list.iter().enumerate() {
    if index + 1 >= RECENT && index + 1 < oldest {
      let _ = fs::remove_file(folder.join(&item.id));
    }
  }
  Ok(())
}

fn now() -> u64 {
  SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_millis() as u64)
}

/// 새 파일로 저장할 때는 고치기 전 파일(from)을 새 파일의 원본으로 보관한다
#[tauri::command(async)]
pub fn keep_original(app: AppHandle, path: String, from: Option<String>) -> Result<(), String> {
  keep(&kept_dir(&app, &path)?, Path::new(from.as_ref().unwrap_or(&path)), now())
}

/// 드라이브·다른 앱의 파일은 경로로 읽을 수 없어, 화면이 읽어 임시 파일에 담아 준다
#[cfg(mobile)]
#[tauri::command(async)]
pub fn keep_original_spool(app: AppHandle, id: String, path: String) -> Result<(), String> {
  keep(&kept_dir(&app, &path)?, &spool_path(&app, &id)?, now())
}

#[tauri::command(async)]
pub fn kept_originals(app: AppHandle, path: String) -> Result<Vec<Kept>, String> {
  Ok(listing(&kept_dir(&app, &path)?))
}

/// 이름은 늘 숫자다. 다른 자리를 가리키는 이름은 받지 않는다
fn kept_file(app: &AppHandle, path: &str, id: &str) -> Result<PathBuf, String> {
  let id: u64 = id.parse().map_err(|_| "보관한 원본을 찾을 수 없어요")?;
  Ok(kept_dir(app, path)?.join(id.to_string()))
}

#[tauri::command(async)]
pub fn read_kept(app: AppHandle, path: String, id: String) -> Result<ipc::Response, String> {
  fs::read(kept_file(&app, &path, &id)?).map(ipc::Response::new).map_err(to_err)
}

/// 보관한 원본을 열어 볼 사본. 보관본 자체를 열면 고쳐질 수 있어 임시 폴더에 따로 만든다
#[tauri::command(async)]
pub fn open_kept(
  app: AppHandle,
  path: String,
  id: String,
  name: String,
) -> Result<PathBuf, String> {
  let folder = app.path().app_cache_dir().map_err(to_err)?.join("kept-copies");
  drop_old(&folder);
  fs::create_dir_all(&folder).map_err(to_err)?;
  let name = name.replace(['/', '\\', ':', '*', '?', '"', '<', '>', '|'], "_");
  let copy = folder.join(name);
  fs::copy(kept_file(&app, &path, &id)?, &copy).map_err(to_err)?;
  Ok(copy)
}

#[cfg(test)]
mod tests {
  use super::*;

  fn folder(name: &str) -> PathBuf {
    let folder = std::env::temp_dir().join(format!("codhans-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&folder);
    fs::create_dir_all(&folder).unwrap();
    folder
  }

  #[test]
  fn 길거나_짧은_내용으로_덮어쓴다() {
    let file = folder("overwrite").join("a.pdf");
    for text in ["처음 내용", "더 길게 바뀐 내용입니다", "짧게"] {
      assert!(overwrite(&file, text.as_bytes()).unwrap() > 0.0);
      assert_eq!(fs::read_to_string(&file).unwrap(), text);
    }
  }

  #[test]
  fn 쓸_수_없으면_이전_내용을_남긴다() {
    let file = folder("readonly").join("a.pdf");
    fs::write(&file, "이전").unwrap();
    let mut rights = fs::metadata(&file).unwrap().permissions();
    rights.set_readonly(true);
    fs::set_permissions(&file, rights).unwrap();
    assert!(overwrite(&file, "새 내용".as_bytes()).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "이전");
  }

  #[test]
  fn 처음_원본과_최근_것만_남긴다() {
    let folder = folder("keep");
    let file = folder.join("a.pdf");
    let kept = folder.join("kept");
    for turn in 1..=9 {
      fs::write(&file, format!("{turn}")).unwrap();
      keep(&kept, &file, turn).unwrap();
    }
    let ids: Vec<u64> = listing(&kept).iter().map(|item| item.at).collect();
    assert_eq!(ids, [9, 8, 7, 6, 5, 1]);
    assert_eq!(fs::read_to_string(kept.join("1")).unwrap(), "1");
  }

  #[test]
  fn 같은_순간에_보관해도_덮지_않는다() {
    let folder = folder("same");
    let file = folder.join("a.pdf");
    fs::write(&file, "x").unwrap();
    keep(&folder.join("kept"), &file, 5).unwrap();
    keep(&folder.join("kept"), &file, 5).unwrap();
    assert_eq!(listing(&folder.join("kept")).len(), 2);
  }
}
