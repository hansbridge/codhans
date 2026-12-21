// 코단스 안드로이드판 — 「폴더 열기」로 고른 폴더(content://)의 미리보기: 문서에 딸린 이미지·CSS·스크립트를 안드로이드 쪽(EdPlugin.readNear)에서 읽어
// 미리보기 주소로 내보낸다. 구글 드라이브·원드라이브 폴더도 같은 길로 (2026-12-14)
use crate::preview::{Overlays, PreviewState, Source};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use tauri::plugin::PluginHandle;
use tauri::{Runtime, State, Wry};

/// 안드로이드 기능 창구(ed)를 부르는 손잡이
pub struct Ed<R: Runtime>(pub PluginHandle<R>);

#[derive(Serialize)]
struct Near<'a> {
  folders: &'a [String],
  path: &'a str,
}

#[derive(Deserialize)]
struct Found {
  data: Option<String>,
}

/// 문서가 든 폴더부터 고른 폴더의 맨 위까지. 앞에서부터 차례로 찾는다
struct DocFolders<R: Runtime> {
  ed: PluginHandle<R>,
  folders: Vec<String>,
}

impl<R: Runtime> Source for DocFolders<R> {
  fn read(&self, relative: &Path, overlays: &Overlays) -> Option<(PathBuf, Vec<u8>)> {
    let path = relative.to_string_lossy();
    let edited = self.folders.iter().find_map(|folder| overlays.get(&format!("{folder}/{path}")));
    if let Some(text) = edited {
      return Some((relative.to_path_buf(), text));
    }
    let near = Near { folders: &self.folders, path: &path };
    let found: Found = self.ed.run_mobile_plugin("readNear", near).ok()?;
    let bytes = STANDARD.decode(found.data?).ok()?;
    Some((relative.to_path_buf(), bytes))
  }
}

/// 고른 폴더 안 문서의 미리보기 주소. folders는 문서가 든 폴더부터 위로
#[tauri::command]
pub fn preview_doc_url(
  state: State<PreviewState>,
  ed: State<Ed<Wry>>,
  folders: Vec<String>,
  name: String,
) -> Result<String, String> {
  let folder = folders.first().cloned().ok_or("폴더를 찾을 수 없어요")?;
  let source = DocFolders { ed: ed.0.clone(), folders };
  state.url(&folder, source, &name)
}