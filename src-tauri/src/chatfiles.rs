// 코단스 — 대화 첨부: 붙여넣은 이미지를 앱 자료 폴더에 두고 때가 되면 지우며, 탐색기에서 복사한 파일의 경로를 읽는다 (2026-12-30)
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tauri::{ipc, AppHandle, Manager};

use crate::files::to_err;

const DAY: Duration = Duration::from_secs(24 * 60 * 60);
/// 붙여 놓고 보내지 않은 것과 보낸 것을 두는 폴더, 남겨 두는 기간
const DRAFT: (&str, Duration) = ("draft", DAY);
const SENT: (&str, Duration) = ("sent", Duration::from_secs(30 * 24 * 60 * 60));

fn folder(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
  let dir = app.path().app_local_data_dir().map_err(to_err)?.join("chat-files").join(name);
  fs::create_dir_all(&dir).map_err(to_err)?;
  Ok(dir)
}

fn drop_old(dir: &Path, keep: Duration) {
  for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
    let age = entry.metadata().and_then(|meta| meta.modified()).map(|time| time.elapsed());
    if matches!(age, Ok(Ok(age)) if age > keep) {
      let _ = fs::remove_file(entry.path());
    }
  }
}

/// 이름이 겹치지 않는 자리
fn free_path(dir: &Path, name: &str) -> PathBuf {
  let name: String =
    name.chars().map(|letter| if r#"\/:*?"<>|"#.contains(letter) { '_' } else { letter }).collect();
  let (stem, extension) = name.rsplit_once('.').unwrap_or((&name, "png"));
  let now = now_ms();
  (0..)
    .map(|count| match count {
      0 => dir.join(format!("{now} {stem}.{extension}")),
      _ => dir.join(format!("{now} {stem} ({count}).{extension}")),
    })
    .find(|path| !path.exists())
    .unwrap_or_else(|| dir.join(name.clone()))
}

/// 파일 이름 앞에 붙일 지금 시각(밀리초)
fn now_ms() -> u128 {
  std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map_or(0, |time| time.as_millis())
}

/// 앱을 켤 때 한 번: 기간이 지난 첨부를 지운다
#[tauri::command(async)]
pub fn chat_attach_sweep(app: AppHandle) -> Result<(), String> {
  for (name, keep) in [DRAFT, SENT] {
    drop_old(&folder(&app, name)?, keep);
  }
  Ok(())
}

/// 붙여넣은 이미지를 넣고 경로를 준다. 이름은 머리글 x-name에 퍼센트 인코딩으로 온다
#[tauri::command(async)]
pub fn chat_attach_save(app: AppHandle, request: ipc::Request<'_>) -> Result<String, String> {
  let name = request.headers().get("x-name").and_then(|value| value.to_str().ok());
  let name = crate::preview::percent_decode(name.unwrap_or("이미지.png"));
  let ipc::InvokeBody::Raw(bytes) = request.body() else {
    return Err("이미지를 받지 못했어요".into());
  };
  let path = free_path(&folder(&app, DRAFT.0)?, &name);
  fs::write(&path, bytes).map_err(to_err)?;
  Ok(path.to_string_lossy().into_owned())
}

/// 이 앱이 넣어 둔 보내기 전 첨부인가. 사용자의 다른 파일은 옮기거나 지우지 않는다
fn is_draft(app: &AppHandle, path: &Path) -> bool {
  folder(app, DRAFT.0).is_ok_and(|dir| path.parent() == Some(dir.as_path()))
}

/// 보내지 않고 뺀 첨부를 지운다
#[tauri::command(async)]
pub fn chat_attach_drop(app: AppHandle, path: PathBuf) -> Result<(), String> {
  if !is_draft(&app, &path) {
    return Ok(());
  }
  fs::remove_file(path).map_err(to_err)
}

/// 보낸 첨부는 30일 두는 폴더로 옮긴다. 옮긴 경로를 순서대로 준다
#[tauri::command(async)]
pub fn chat_attach_sent(app: AppHandle, paths: Vec<PathBuf>) -> Result<Vec<PathBuf>, String> {
  let dir = folder(&app, SENT.0)?;
  let moved = paths.into_iter().map(|path| {
    let target = path.file_name().map(|name| dir.join(name)).filter(|_| is_draft(&app, &path));
    match target {
      Some(target) if fs::rename(&path, &target).is_ok() => target,
      _ => path,
    }
  });
  Ok(moved.collect())
}

/// 탐색기에서 복사한 파일들의 경로. 파일이 아닌 것을 복사했으면 빈 목록
#[tauri::command(async)]
pub fn clipboard_files() -> Vec<String> {
  use windows::Win32::System::DataExchange::{CloseClipboard, GetClipboardData, OpenClipboard};
  use windows::Win32::System::Ole::CF_HDROP;
  use windows::Win32::UI::Shell::{DragQueryFileW, HDROP};

  let mut paths = Vec::new();
  // SAFETY: 클립보드를 연 동안에만 그 자료를 읽고, 읽은 뒤 닫는다
  unsafe {
    if OpenClipboard(None).is_err() {
      return paths;
    }
    if let Ok(data) = GetClipboardData(u32::from(CF_HDROP.0)) {
      let drop = HDROP(data.0);
      for index in 0..DragQueryFileW(drop, u32::MAX, None) {
        let mut name = vec![0u16; DragQueryFileW(drop, index, None) as usize + 1];
        let length = DragQueryFileW(drop, index, Some(&mut name)) as usize;
        paths.push(String::from_utf16_lossy(&name[..length]));
      }
    }
    let _ = CloseClipboard();
  }
  paths
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn names_do_not_escape_the_folder() {
    let path = free_path(Path::new("C:\\x"), "..\\..\\a:b.png");
    assert_eq!(path.parent(), Some(Path::new("C:\\x")));
    assert!(path.to_string_lossy().ends_with(".._.._a_b.png"));
  }
}
