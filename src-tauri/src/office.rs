// 코단스 — 워드·엑셀·파워포인트·한글 문서를 PDF로. 인쇄와 문서 보기가 함께 쓴다.
// 실제 변환은 office.ps1이 PC에 설치된 프로그램으로 하고, 여기서는 그 도우미를 띄워 두고 한 건씩 맡긴다 (2026-12-24)
// 화면에서: invoke("office_pdf", { path }) → PDF 내용(ArrayBuffer). 실패는 글자로 온다: "missing"(프로그램 없음), "password"(암호 문서), "timeout"(응답 없음), 그 밖(프로그램이 알린 말)
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use windows::core::BOOL;
use windows::Win32::Foundation::{CloseHandle, COLORREF, HWND, LPARAM};
use windows::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
use windows::Win32::UI::WindowsAndMessaging::{
  EnumWindows, GetClassNameW, GetWindowLongPtrW, GetWindowThreadProcessId, IsWindowVisible,
  SetLayeredWindowAttributes, SetWindowLongPtrW, GWL_EXSTYLE, LWA_ALPHA, WS_EX_LAYERED,
};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const SCRIPT: &str = include_str!("office.ps1");
/// 큰 문서도 이 안에 끝난다. 넘으면 보이지 않는 창에서 멈춘 것으로 본다
const TIMEOUT: Duration = Duration::from_secs(180);
/// 답을 기다리는 동안 진행 창이 생겼는지 살피는 간격
const TICK: Duration = Duration::from_millis(10);
const PROGRESS_WINDOW: &str = "CMsoProgressBarWindow";

/// 첫 줄로 office.ps1을 받아 돌리고, 나머지 줄은 그 스크립트가 일로 읽는다. 파일로 풀지 않아 실행 정책에 걸리지 않는다
const BOOT: &str = "$in = New-Object IO.StreamReader ([Console]::OpenStandardInput()), ([Text.Encoding]::UTF8); \
  [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; \
  $code = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($in.ReadLine())); \
  & ([scriptblock]::Create($code)) $in";

struct Helper {
  process: Child,
  requests: ChildStdin,
  answers: Receiver<Value>,
}

static HELPER: Mutex<Option<Helper>> = Mutex::new(None);

impl Helper {
  fn start() -> std::io::Result<Self> {
    let mut process = Command::new("powershell.exe")
      .args(["-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", BOOT])
      .creation_flags(CREATE_NO_WINDOW)
      .stdin(Stdio::piped())
      .stdout(Stdio::piped())
      .stderr(Stdio::null())
      .spawn()?;
    let mut requests = process.stdin.take().ok_or(std::io::ErrorKind::BrokenPipe)?;
    let output = process.stdout.take().ok_or(std::io::ErrorKind::BrokenPipe)?;
    writeln!(requests, "{}", STANDARD.encode(SCRIPT))?;
    let (sender, answers) = mpsc::channel();
    std::thread::spawn(move || {
      for line in BufReader::new(output).lines().map_while(Result::ok) {
        let Ok(value) = serde_json::from_str(&line) else { continue };
        if sender.send(value).is_err() {
          return;
        }
      }
    });
    Ok(Self { process, requests, answers })
  }

  fn convert(&mut self, request: &Value) -> Result<(), String> {
    writeln!(self.requests, "{request}").map_err(|error| error.to_string())?;
    let mut started = Vec::new();
    let mut heard = Instant::now();
    loop {
      match self.answers.recv_timeout(TICK) {
        Ok(answer) if answer["done"] == true => return Ok(()),
        Ok(answer) if answer["done"] == false => {
          return Err(answer["error"].as_str().unwrap_or("refused").to_string());
        }
        Ok(answer) => {
          let ids = answer["started"].as_array().into_iter().flatten();
          started.extend(ids.filter_map(Value::as_u64).map(|id| id as u32));
          heard = Instant::now();
        }
        Err(RecvTimeoutError::Timeout) if heard.elapsed() < TIMEOUT => veil_progress(&started),
        Err(RecvTimeoutError::Timeout) => {
          let _ = self.process.kill();
          started.into_iter().for_each(stop);
          return Err("timeout".into());
        }
        Err(RecvTimeoutError::Disconnected) => return Err("refused".into()),
      }
    }
  }
}

/// 창 없이 바꿔도 엑셀·파워포인트는 「게시 중」 진행 창을 띄우고, 이것을 끄는 설정이 없다.
/// 우리가 띄운 프로그램의 진행 창만 보이기 전에 투명하게 한다
fn veil_progress(started: &[u32]) {
  if started.is_empty() {
    return;
  }
  unsafe {
    let _ = EnumWindows(Some(veil), LPARAM(&raw const started as isize));
  }
}

unsafe extern "system" fn veil(window: HWND, started: LPARAM) -> BOOL {
  let started = &*(started.0 as *const &[u32]);
  let mut owner = 0;
  GetWindowThreadProcessId(window, Some(&mut owner));
  if !started.contains(&owner) {
    return true.into();
  }
  let mut class = [0u16; 32];
  let length = GetClassNameW(window, &mut class) as usize;
  let style = GetWindowLongPtrW(window, GWL_EXSTYLE);
  let layered = WS_EX_LAYERED.0 as isize;
  if String::from_utf16_lossy(&class[..length]) == PROGRESS_WINDOW && style & layered == 0 {
    SetWindowLongPtrW(window, GWL_EXSTYLE, style | layered);
    let _ = SetLayeredWindowAttributes(window, COLORREF(0), 0, LWA_ALPHA);
  }
  true.into()
}

/// 이 프로그램이 보이는 문서 창을 띄우고 있는가. 숨은 프로그램에 사용자가 문서를 열었다는 뜻이다
fn has_window(id: u32) -> bool {
  let mut look = (id, false);
  unsafe {
    let _ = EnumWindows(Some(seek), LPARAM(&raw mut look as isize));
  }
  look.1
}

unsafe extern "system" fn seek(window: HWND, look: LPARAM) -> BOOL {
  let look = &mut *(look.0 as *mut (u32, bool));
  let mut owner = 0;
  GetWindowThreadProcessId(window, Some(&mut owner));
  if owner != look.0 || !IsWindowVisible(window).as_bool() {
    return true.into();
  }
  let mut class = [0u16; 32];
  let length = GetClassNameW(window, &mut class) as usize;
  // 진행 창과 묻는 창(#32770)은 멈춘 변환이 띄운 것이다
  look.1 = !["#32770", PROGRESS_WINDOW].contains(&String::from_utf16_lossy(&class[..length]).as_str());
  (!look.1).into()
}

fn stop(id: u32) {
  if has_window(id) {
    return;
  }
  unsafe {
    if let Ok(handle) = OpenProcess(PROCESS_TERMINATE, false, id) {
      let _ = TerminateProcess(handle, 1);
      let _ = CloseHandle(handle);
    }
  }
}

/// 이 문서를 여는 프로그램. 오피스 문서가 아니면 None
fn app_for(path: &Path) -> Option<&'static str> {
  let extension = path.extension()?.to_str()?.to_ascii_lowercase();
  match extension.as_str() {
    "doc" | "docx" | "docm" | "dot" | "dotx" | "rtf" => Some("word"),
    "xls" | "xlsx" | "xlsm" | "xlsb" => Some("excel"),
    "ppt" | "pptx" | "pptm" | "pps" | "ppsx" => Some("powerpoint"),
    "hwp" | "hwpx" => Some("hangul"),
    _ => None,
  }
}

/// 문서를 PDF로 바꿔 target에 둔다. 실패 이유는 글자로:
/// missing 프로그램 없음, password 암호 문서, timeout 응답 없음, 그 밖에는 프로그램이 알린 말
pub fn convert(source: &Path, target: &Path) -> Result<(), String> {
  let app = app_for(source).ok_or("refused")?;
  let request = json!({ "app": app, "source": source, "target": target });
  let mut helper = HELPER.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
  // 5분 동안 일이 없으면 도우미는 워드를 닫고 스스로 끝난다
  let running = helper.as_mut().is_some_and(|item| matches!(item.process.try_wait(), Ok(None)));
  if !running {
    *helper = Some(Helper::start().map_err(|error| error.to_string())?);
  }
  helper.as_mut().ok_or("refused")?.convert(&request)
}

/// 문서를 PDF로 바꿔 내용을 돌려준다. 중간 파일은 남기지 않는다
#[tauri::command(async)]
pub fn office_pdf(path: PathBuf) -> Result<tauri::ipc::Response, String> {
  static COUNT: AtomicU32 = AtomicU32::new(0);
  let count = COUNT.fetch_add(1, Ordering::Relaxed);
  let target = std::env::temp_dir().join(format!("codhans-{}-{count}.pdf", std::process::id()));
  let result = convert(&path, &target).and_then(|()| std::fs::read(&target).map_err(|error| error.to_string()));
  let _ = std::fs::remove_file(&target);
  result.map(tauri::ipc::Response::new)
}
