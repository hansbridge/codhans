// 코단스 — 앱 안 터미널: 윈도우 가상 콘솔(ConPTY)로 셸을 띄우고 입출력을 화면과 잇는다 (2026-12-04)
use portable_pty::{native_pty_system, ChildKiller, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;
use std::thread;
use tauri::{AppHandle, Emitter, State};

struct Session {
  master: Box<dyn MasterPty + Send>,
  writer: Box<dyn Write + Send>,
  killer: Box<dyn ChildKiller + Send + Sync>,
}

#[derive(Default)]
pub struct PtyState {
  sessions: Mutex<HashMap<u32, Session>>,
  next_id: AtomicU32,
}

#[derive(Clone, Serialize)]
struct PtyData {
  id: u32,
  data: String,
}

fn to_err(error: impl std::fmt::Display) -> String {
  error.to_string()
}

/// 읽은 바이트 중 온전한 UTF-8 글자까지만 잘라 보낸다. 한글 한 글자가 둘로 쪼개져 깨지지 않게 한다.
fn take_complete_utf8(pending: &mut Vec<u8>) -> String {
  let cut = match std::str::from_utf8(pending) {
    Ok(_) => pending.len(),
    Err(error) if error.error_len().is_none() => error.valid_up_to(),
    Err(_) => pending.len(),
  };
  let chunk: Vec<u8> = pending.drain(..cut).collect();
  String::from_utf8_lossy(&chunk).into_owned()
}

#[tauri::command]
pub fn pty_spawn(
  app: AppHandle,
  state: State<PtyState>,
  shell: String,
  cwd: String,
  cols: u16,
  rows: u16,
) -> Result<u32, String> {
  let size = PtySize {
    rows,
    cols,
    pixel_width: 0,
    pixel_height: 0,
  };
  let pair = native_pty_system().openpty(size).map_err(to_err)?;

  let mut command = crate::shell::command_for(&shell);
  if Path::new(&cwd).is_dir() {
    command.cwd(&cwd);
  }

  let mut child = pair.slave.spawn_command(command).map_err(to_err)?;
  drop(pair.slave);

  let mut reader = pair.master.try_clone_reader().map_err(to_err)?;
  let writer = pair.master.take_writer().map_err(to_err)?;
  let killer = child.clone_killer();
  let id = state.next_id.fetch_add(1, Ordering::Relaxed) + 1;

  let output_app = app.clone();
  thread::spawn(move || {
    let mut buffer = [0u8; 16 * 1024];
    let mut pending = Vec::new();

    while let Ok(count) = reader.read(&mut buffer) {
      if count == 0 {
        break;
      }
      pending.extend_from_slice(&buffer[..count]);
      let data = take_complete_utf8(&mut pending);
      if !data.is_empty() {
        let _ = output_app.emit("pty-data", PtyData { id, data });
      }
    }
  });

  thread::spawn(move || {
    let _ = child.wait();
    let _ = app.emit("pty-exit", id);
  });

  state.sessions.lock().unwrap().insert(
    id,
    Session {
      master: pair.master,
      writer,
      killer,
    },
  );
  Ok(id)
}

#[tauri::command]
pub fn pty_write(state: State<PtyState>, id: u32, data: String) -> Result<(), String> {
  let mut sessions = state.sessions.lock().unwrap();
  let session = sessions.get_mut(&id).ok_or("터미널이 이미 닫혔어요")?;
  session.writer.write_all(data.as_bytes()).map_err(to_err)?;
  session.writer.flush().map_err(to_err)
}

#[tauri::command]
pub fn pty_resize(state: State<PtyState>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
  let sessions = state.sessions.lock().unwrap();
  let session = sessions.get(&id).ok_or("터미널이 이미 닫혔어요")?;
  let size = PtySize {
    rows,
    cols,
    pixel_width: 0,
    pixel_height: 0,
  };
  session.master.resize(size).map_err(to_err)
}

#[tauri::command]
pub fn pty_kill(state: State<PtyState>, id: u32) {
  if let Some(mut session) = state.sessions.lock().unwrap().remove(&id) {
    let _ = session.killer.kill();
  }
}
