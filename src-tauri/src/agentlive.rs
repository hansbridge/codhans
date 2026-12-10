// 코단스 — 지금 돌고 있는 에이전트 세션: Claude는 실행 표시 파일과 살아 있는 프로세스,
// Codex는 방금 쓰인 기록 파일로 찾는다. 사용자 폴더는 읽기만 한다 (2026-12-08)
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

/// 이 시간 안에 기록이 늘어난 Codex 세션을 일하는 중으로 본다
const CODEX_BUSY: Duration = Duration::from_secs(60);

/// 기록 읽기(agent_docs)가 마지막으로 본 Codex 기록 파일. 며칠 전에 시작해 오늘 이어 쓴 스레드도 놓치지 않으려고 둔다.
static CODEX_FILES: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

pub fn remember_codex_files(files: Vec<PathBuf>) {
  if let Ok(mut known) = CODEX_FILES.lock() {
    *known = files;
  }
}

#[derive(Serialize)]
pub struct LiveSession {
  session: String,
  agent: &'static str,
  /// 세션을 쥐고 있는 프로그램(Claude entrypoint: claude-desktop·cli·sdk-cli 등, Codex는 codex)
  holder: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  pid: Option<u32>,
  status: String,
  #[serde(skip_serializing_if = "Option::is_none")]
  updated: Option<String>,
  /// 색인에 아직 없는 새 세션도 이름·폴더를 보일 수 있게
  #[serde(skip_serializing_if = "Option::is_none")]
  name: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  cwd: Option<String>,
}

/// 1970-01-01부터 센 밀리초를 기록과 같은 모양(2026-12-08T07:52:38.618Z)으로
pub fn iso_from_millis(millis: i64) -> String {
  let secs = millis.div_euclid(1000);
  let (year, month, day) = civil_from_days(secs.div_euclid(86_400));
  let rest = secs.rem_euclid(86_400);
  format!(
    "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
    rest / 3600,
    rest % 3600 / 60,
    rest % 60,
    millis.rem_euclid(1000)
  )
}

/// 하워드 히넌트의 날짜 계산(1970-01-01부터 센 날 수 → 연·월·일)
pub fn civil_from_days(days: i64) -> (i64, i64, i64) {
  let z = days + 719_468;
  let era = z.div_euclid(146_097);
  let doe = z - era * 146_097;
  let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
  let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
  let mp = (5 * doy + 2) / 153;
  let day = doy - (153 * mp + 2) / 5 + 1;
  let month = if mp < 10 { mp + 3 } else { mp - 9 };
  let year = yoe + era * 400 + i64::from(month <= 2);
  (year, month, day)
}

fn millis_of(time: SystemTime) -> i64 {
  time
    .duration_since(UNIX_EPOCH)
    .map(|duration| duration.as_millis() as i64)
    .unwrap_or(0)
}

/// pid가 아직 살아 있고, 표시 파일을 쓴 바로 그 프로세스인가(같은 번호를 다른 프로그램이 다시 받았으면 아님).
/// 열어 볼 권한이 없으면 프로세스 목록에 그 번호가 있는지로 본다 — 끝난 프로세스를 다른 프로그램이 붙잡고 있으면
/// 목록에는 없는데 열기는 「권한 없음」으로 막혀, 강제로 끈 세션이 계속 「여는 중」으로 남았다(12-08).
fn alive(pid: u32, started: Option<u64>) -> bool {
  use windows::Win32::Foundation::{CloseHandle, ERROR_INVALID_PARAMETER, FILETIME, STILL_ACTIVE};
  use windows::Win32::System::Threading::{
    GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
  };
  unsafe {
    let process = match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
      Ok(process) => process,
      Err(err) => return err.code() != ERROR_INVALID_PARAMETER.to_hresult() && listed(pid),
    };
    let mut code = 0u32;
    let running = GetExitCodeProcess(process, &mut code).is_ok() && code == STILL_ACTIVE.0 as u32;
    let mut created = FILETIME::default();
    let mut ignored = [FILETIME::default(), FILETIME::default(), FILETIME::default()];
    let [exited, kernel, user] = &mut ignored;
    let same = match started {
      Some(expected) if GetProcessTimes(process, &mut created, exited, kernel, user).is_ok() => {
        (u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime)) == expected
      }
      _ => true,
    };
    let _ = CloseHandle(process);
    running && same
  }
}

/// 지금 돌고 있는 프로세스 번호 목록에 pid가 있는가
fn listed(pid: u32) -> bool {
  use windows::Win32::System::ProcessStatus::EnumProcesses;
  let mut ids = vec![0u32; 4096];
  loop {
    let mut used = 0u32;
    let bytes = (ids.len() * 4) as u32;
    if unsafe { EnumProcesses(ids.as_mut_ptr(), bytes, &mut used) }.is_err() {
      return true;
    }
    if used < bytes {
      return ids[..used as usize / 4].contains(&pid);
    }
    ids.resize(ids.len() * 2, 0);
  }
}

fn claude_live(home: &Path) -> Vec<LiveSession> {
  let dir = home.join(".claude").join("sessions");
  let mut out = Vec::new();
  for item in fs::read_dir(&dir).into_iter().flatten().flatten() {
    let path = item.path();
    if path.extension().is_none_or(|ext| ext != "json") {
      continue;
    }
    let Some(value) = fs::read(&path)
      .ok()
      .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    else {
      continue;
    };
    let text = |key: &str| value.get(key).and_then(Value::as_str).map(String::from);
    let (Some(pid), Some(session)) = (value.get("pid").and_then(Value::as_u64), text("sessionId")) else {
      continue;
    };
    let started = text("procStart").and_then(|start| start.parse::<u64>().ok());
    if !alive(pid as u32, started) {
      continue;
    }
    out.push(LiveSession {
      session,
      agent: "claude",
      holder: text("entrypoint").unwrap_or_else(|| "claude".into()),
      pid: Some(pid as u32),
      status: text("status").unwrap_or_default(),
      updated: value.get("updatedAt").and_then(Value::as_i64).map(iso_from_millis),
      name: text("name"),
      cwd: text("cwd"),
    });
  }
  out
}

/// Codex 날짜 폴더(sessions/연/월/일) 중 가장 최근 것 몇 개
fn recent_codex_days(home: &Path, count: usize) -> Vec<PathBuf> {
  let sorted = |dir: &Path| {
    let mut list: Vec<PathBuf> = fs::read_dir(dir)
      .into_iter()
      .flatten()
      .flatten()
      .map(|item| item.path())
      .filter(|path| path.is_dir())
      .collect();
    list.sort();
    list
  };
  let mut days = Vec::new();
  for year in sorted(&home.join(".codex").join("sessions")).into_iter().rev() {
    for month in sorted(&year).into_iter().rev() {
      for day in sorted(&month).into_iter().rev() {
        days.push(day);
        if days.len() == count {
          return days;
        }
      }
    }
  }
  days
}

fn codex_live(home: &Path) -> Vec<LiveSession> {
  let mut files: Vec<PathBuf> = CODEX_FILES.lock().map(|known| known.clone()).unwrap_or_default();
  for day in recent_codex_days(home, 2) {
    files.extend(
      fs::read_dir(day)
        .into_iter()
        .flatten()
        .flatten()
        .map(|item| item.path()),
    );
  }
  files.sort();
  files.dedup();

  let now = SystemTime::now();
  files
    .into_iter()
    .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
    .filter_map(|path| {
      let modified = fs::metadata(&path).and_then(|meta| meta.modified()).ok()?;
      if now.duration_since(modified).unwrap_or_default() > CODEX_BUSY {
        return None;
      }
      // rollout-2026-12-08T16-52-19-<스레드 번호 36자>.jsonl
      let stem = path.file_stem()?.to_string_lossy().into_owned();
      let id = stem.get(stem.len().checked_sub(36)?..)?.to_string();
      Some(LiveSession {
        session: format!("codex:{id}"),
        agent: "codex",
        holder: "codex".into(),
        pid: None,
        status: "busy".into(),
        updated: Some(iso_from_millis(millis_of(modified))),
        name: None,
        cwd: None,
      })
    })
    .collect()
}

pub fn live_sessions(home: &Path) -> Vec<LiveSession> {
  let mut list = claude_live(home);
  list.extend(codex_live(home));
  list
}

/// 지금 돌고 있는 세션. 기록 색인을 열지 않아 빠르다.
#[tauri::command]
pub async fn agent_sessions_live(app: AppHandle) -> Result<Vec<LiveSession>, String> {
  let home = app.path().home_dir().map_err(|error| error.to_string())?;
  tauri::async_runtime::spawn_blocking(move || live_sessions(&home))
    .await
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn iso_shape() {
    assert_eq!(iso_from_millis(1_796_649_795_792), "2026-12-07T13:23:15.792Z");
    assert_eq!(iso_from_millis(0), "1970-01-01T00:00:00.000Z");
  }
}
