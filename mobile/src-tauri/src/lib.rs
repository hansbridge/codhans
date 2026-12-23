// 코단스 안드로이드판 — 시작점: PC판 파일·미리보기 명령과 안드로이드 기능 창구(ed) 연결 (2026-12-06)
#[path = "../../../src-tauri/src/files.rs"]
mod files;
#[path = "../../../src-tauri/src/preview.rs"]
mod preview;
#[cfg(target_os = "android")]
mod docpreview;

use tauri::plugin::{Builder as PluginBuilder, TauriPlugin};
use tauri::Runtime;

/// 다른 앱의 파일 열기·저장, 모든 파일 접근 권한처럼 안드로이드에서만 하는 일은 Kotlin의 EdPlugin이 맡는다
fn ed<R: Runtime>() -> TauriPlugin<R> {
  PluginBuilder::new("ed")
    .setup(|_app, _api| {
      #[cfg(target_os = "android")]
      {
        use tauri::Manager;
        let handle = _api.register_android_plugin("kr.hansbridge.codhans", "EdPlugin")?;
        _app.manage(docpreview::Ed(handle));
      }
      Ok(())
    })
    .build()
}

/// PC판은 실행 인자로 받은 파일을 연다. 휴대폰은 다른 앱에서 연 파일을 EdPlugin이 넘겨준다
#[tauri::command]
fn startup_paths() -> Vec<String> {
  Vec::new()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
  tauri::Builder::default()
    .plugin(ed())
    .manage(preview::PreviewState::default())
    .invoke_handler(tauri::generate_handler![
      startup_paths,
      files::read_text,
      files::write_text,
      files::list_dir,
      files::search_files,
      files::search_place,
      files::file_mtimes,
      files::path_kind,
      files::create_file,
      files::create_dir,
      files::rename_path,
      preview::preview_url,
      #[cfg(target_os = "android")]
      docpreview::preview_doc_url,
      preview::preview_set_overlay,
      preview::preview_clear_overlay,
    ])
    .run(tauri::generate_context!())
    .expect("코단스를 시작하지 못했습니다");
}
