// 코단스 — 앱 시작과 명령 등록 (2026-12-04)
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agentchat;
mod agentdocs;
mod agentguide;
mod agentlive;
mod agentlink;
mod chatfiles;
mod chathistory;
mod control;
mod editorwins;
mod filebytes;
mod files;
mod focusguard;
mod fontlist;
mod framekeys;
mod github;
mod googleauth;
mod inherit;
mod ipp;
mod keyrefresh;
mod keyrun;
mod keyvault;
mod legacy;
mod live;
mod localhttp;
mod mcp;
mod memory;
mod ocr;
mod office;
mod preview;
mod printers;
mod printjob;
mod pty;
mod relay;
mod shell;
mod topdf;
mod tray;
mod vault;
mod windowdrag;
mod winprefs;
mod winprint;
mod workroom;

use std::path::{Path, PathBuf};
use tauri::{Emitter, Manager};

/// 실행 인자 중 파일·폴더 경로만 골라 절대 경로로 바꾼다.
fn paths_from_args(args: impl IntoIterator<Item = String>, cwd: &Path) -> Vec<String> {
  args
    .into_iter()
    .skip(1)
    .filter(|arg| !arg.starts_with('-'))
    .map(|arg| {
      let path = PathBuf::from(&arg);
      let full = if path.is_absolute() { path } else { cwd.join(path) };
      full.to_string_lossy().into_owned()
    })
    .collect()
}

#[tauri::command]
fn startup_paths() -> Vec<String> {
  let cwd = std::env::current_dir().unwrap_or_default();
  paths_from_args(std::env::args(), &cwd)
}

/// 앱과 함께 설치된 사용 매뉴얼(HTML판)의 위치
#[tauri::command]
fn manual_path(app: tauri::AppHandle) -> Result<String, String> {
  use tauri::Manager;
  let path = app
    .path()
    .resolve("manual/사용매뉴얼.html", tauri::path::BaseDirectory::Resource)
    .map_err(|err| err.to_string())?;
  Ok(path.to_string_lossy().trim_start_matches(r"\?\").to_string())
}

/// 편집기 창을 띄운다. 시험용 실행이면 쓰고 있는 사람의 키 입력을 가져가지 않게 조용히 띄운다.
/// 에이전트가 깨워 띄운 앱(--background)이면 사장님이 C를 켤 때까지 보이지 않는다.
/// 사람이 볼 수 있게 띄웠으면 true(처음 켤 때 매뉴얼을 열지 정하는 데 쓴다).
#[tauri::command]
fn show_main(window: tauri::Window) -> bool {
  if workroom::in_background() || tray::hidden_start() {
    return false;
  }
  if std::env::var_os("HANSEDITOR_ISOLATED").is_some() {
    if let Ok(handle) = window.hwnd() {
      workroom::show_quietly(handle.0 as isize);
    }
    return true;
  }
  let _ = window.show();
  let _ = window.set_focus();
  true
}

fn main() {
  // 작업실 도구(MCP 서버)로 불리면 창을 만들지 않고 표준 입출력으로만 일한다
  let args: Vec<String> = std::env::args().collect();
  if let Some(index) = args.iter().position(|arg| arg == "--mcp") {
    mcp::run(args.get(index + 1).map(String::as_str).unwrap_or("agent"));
    return;
  }
  workroom::set_background(args.iter().any(|arg| arg == "--background"));
  // 윈도우 시작 시 켜기는 --tray로 떠서 창 없이 알림 영역에만 있는다
  tray::set_hidden_start(args.iter().any(|arg| arg == "--tray"));

  // 시험용 실행: 쓰고 있는 코단스와 섞이지 않고, 키 입력을 빼앗지 않는 창으로 뜬다.
  let isolated = std::env::var_os("HANSEDITOR_ISOLATED").is_some();
  if !isolated {
    inherit::from_b();
  }
  workroom::remember_isolated(isolated);
  let mut builder = tauri::Builder::default();

  if !isolated {
    builder = builder
      .plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
        // 작업실 도구가 앱을 깨우려 한 것이면 이미 떠 있으니 아무것도 하지 않는다
        if args.iter().any(|arg| arg == "--background") {
          return;
        }
        let paths = paths_from_args(args, Path::new(&cwd));
        let _ = app.emit_to("main", "open-paths", paths);
        workroom::reveal_main(app);
      }))
      .plugin(
        tauri_plugin_window_state::Builder::new()
          .with_state_flags(editorwins::state_flags())
          .with_denylist(&[topdf::LABEL])
          .build(),
      )
      // 시험 창은 설치된 앱을 바꾸면 안 되므로 업데이트를 붙이지 않는다
      .plugin(tauri_plugin_updater::Builder::new().build())
      .plugin(tauri_plugin_notification::init());
  }

  builder
    .setup(move |app| {
      if isolated {
        if let Some(window) = app.get_webview_window("main") {
          let _ = window.set_focusable(false);
          let _ = window.set_skip_taskbar(true);
        }
      }
      if let Some(window) = app.get_webview_window("main") {
        framekeys::watch(&window);
      }
      workroom::start(app.handle());
      tray::create(app.handle())?;
      Ok(())
    })
    .on_window_event(|window, event| {
      memory::on_window_event(window, event);
      editorwins::on_window_event(window, event);
    })
    .plugin(tauri_plugin_dialog::init())
    .plugin(tauri_plugin_opener::init())
    .manage(pty::PtyState::default())
    .manage(preview::PreviewState::default())
    .manage(printjob::PrintState::default())
    .manage(printers::Chosen::default())
    .invoke_handler(tauri::generate_handler![
      startup_paths,
      manual_path,
      show_main,
      windowdrag::window_drag,
      editorwins::editor_window_open,
      editorwins::chat_window_open,
      editorwins::editor_window_show,
      editorwins::editor_window_at,
      editorwins::editor_docs_set,
      editorwins::editor_docs_show,
      editorwins::editor_windows_remember,
      legacy::legacy_settings,
      vault::protect_secret,
      vault::unprotect_secret,
      vault::computer_name,
      vault::read_bytes,
      vault::save_temp,
      agentdocs::agent_docs,
      agentdocs::agent_session_unlink,
      agentdocs::agent_image,
      agentlive::agent_sessions_live,
      agentchat::agentchat_tools,
      agentchat::agentchat_start,
      agentchat::agentchat_write,
      agentchat::agentchat_stop,
      agentchat::agentchat_open,
      agentchat::agentchat_badge,
      chathistory::agentchat_history,
      chathistory::agentchat_touched,
      chatfiles::chat_attach_sweep,
      chatfiles::chat_attach_save,
      chatfiles::chat_attach_drop,
      chatfiles::chat_attach_sent,
      chatfiles::clipboard_files,
      agentchat::agentchat_inbox_reply,
      agentchat::agentchat_summary,
      agentchat::agentchat_guide_draft,
      files::read_text,
      files::read_file_bytes,
      files::write_text,
      filebytes::write_file_bytes,
      filebytes::keep_original,
      filebytes::kept_originals,
      filebytes::read_kept,
      filebytes::open_kept,
      fontlist::installed_fonts,
      files::list_dir,
      files::list_drives,
      files::search_files,
      files::search_place,
      files::file_mtimes,
      files::path_kind,
      files::create_file,
      files::create_dir,
      files::rename_path,
      files::trash_path,
      files::reveal_path,
      files::open_default,
      shell::list_shells,
      shell::open_admin_shell,
      pty::pty_spawn,
      pty::pty_write,
      pty::pty_resize,
      pty::pty_kill,
      preview::preview_url,
      preview::preview_set_overlay,
      preview::preview_clear_overlay,
      office::office_pdf,
      ocr::ocr_page,
      topdf::page_pdf,
      printjob::print_spool_new,
      printjob::print_spool_add,
      printjob::print_spool_drop,
      printjob::printer_ask,
      printjob::print_send,
      printjob::print_status,
      printjob::print_cancel,
      printjob::print_leave,
      printers::printers_list,
      printers::printer_abilities,
      printers::printers_dialog,
      printers::printers_send,
      github::github_request,
      workroom::open_workroom,
      workroom::workroom_state,
      workroom::workroom_layout,
      workroom::workroom_select,
      workroom::workroom_close,
      workroom::workroom_pin,
      workroom::workroom_new_tab,
      workroom::workroom_navigate,
      workroom::workroom_hand,
      workroom::workroom_login_start,
      workroom::workroom_dismiss,
      workroom::workroom_memory,
      workroom::workroom_open_in_editor,
      workroom::workroom_show_links,
      agentlink::agent_links,
      agentlink::agent_link,
      agentlink::agent_link_refresh,
      agentlink::agent_unlink,
      agentlink::agent_link_snippet,
      keyvault::vault_list,
      keyvault::vault_save,
      keyvault::vault_delete,
      keyvault::vault_reveal,
      keyvault::vault_refresh_now,
      keyvault::vault_asks,
      keyvault::vault_ask_answer,
      keyvault::vault_ask_cancel,
      keyvault::vault_ask_show,
      keyvault::vault_run_decide,
      keyvault::vault_dismiss,
      keyvault::vault_open,
      keyvault::vault_notice,
      keyvault::vault_fill,
      googleauth::vault_google_connect,
      googleauth::vault_google_cancel,
      agentguide::agent_session_extras,
      agentguide::agent_guide_read,
      agentguide::agent_guide_save,
      winprefs::default_app_for,
      winprefs::notifications_blocked,
      tray::tray_visible,
      tray::window_to_tray,
      tray::app_quit,
      tray::autostart_get,
      tray::autostart_set,
    ])
    .run(tauri::generate_context!())
    .expect("코단스를 시작하지 못했습니다");
}
