// 코단스 — 윈도우 설정 알아보기(읽기만): 이 파일 형식의 기본 앱, 알림이 꺼져 있는지.
// 기능을 쓰는 자리에서 안 되는 이유와 고치는 길을 바로 보이려고 쓴다 (2026-12-09)
use serde::Serialize;
use std::path::Path;
use windows::core::HSTRING;
use windows::Win32::System::Registry::{
  RegGetValueW, HKEY, HKEY_CLASSES_ROOT, HKEY_CURRENT_USER, RRF_RT_REG_DWORD, RRF_RT_REG_SZ,
};
use windows::Win32::UI::Shell::{AssocQueryStringW, ASSOCF_NONE, ASSOCSTR_FRIENDLYAPPNAME};

const PUSH_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\PushNotifications";
const NOTIFY_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Notifications\Settings";

fn read_number(key: &str, value: &str) -> Option<u32> {
  let mut number = 0u32;
  let mut size = 4u32;
  unsafe {
    RegGetValueW(
      HKEY_CURRENT_USER,
      &HSTRING::from(key),
      &HSTRING::from(value),
      RRF_RT_REG_DWORD,
      None,
      Some((&mut number as *mut u32).cast()),
      Some(&mut size),
    )
    .ok()
    .ok()?;
  }
  Some(number)
}

/// 윈도우 알림이 꺼져 있으면 어디서 꺼졌는지("all" 전체 · "app" 이 앱만), 켜져 있으면 null
#[tauri::command]
pub fn notifications_blocked(app: tauri::AppHandle) -> Option<&'static str> {
  if read_number(PUSH_KEY, "ToastEnabled") == Some(0) {
    return Some("all");
  }
  let key = format!(r"{NOTIFY_KEY}\{}", app.config().identifier);
  (read_number(&key, "Enabled") == Some(0)).then_some("app")
}

fn read_text(root: HKEY, key: &str, value: Option<&str>) -> Option<String> {
  let key = HSTRING::from(key);
  let value = value.map(HSTRING::from).unwrap_or_default();
  let mut size = 0u32;
  unsafe {
    RegGetValueW(root, &key, &value, RRF_RT_REG_SZ, None, None, Some(&mut size)).ok().ok()?;
    let mut buffer = vec![0u16; size as usize / 2 + 1];
    RegGetValueW(
      root,
      &key,
      &value,
      RRF_RT_REG_SZ,
      None,
      Some(buffer.as_mut_ptr().cast()),
      Some(&mut size),
    )
    .ok()
    .ok()?;
    let text = String::from_utf16_lossy(&buffer);
    Some(text.trim_end_matches('\0').to_string())
  }
}

/// 사용자가 고른 앱(윈도우 11 새 자리 먼저), 없으면 형식에 등록된 기본값
fn prog_id(ext: &str) -> Option<String> {
  let base = format!(r"Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\{ext}");
  read_text(HKEY_CURRENT_USER, &format!(r"{base}\UserChoiceLatest\ProgId"), Some("ProgId"))
    .or_else(|| read_text(HKEY_CURRENT_USER, &format!(r"{base}\UserChoice"), Some("ProgId")))
    .or_else(|| read_text(HKEY_CLASSES_ROOT, ext, None))
}

/// 여는 명령 줄의 첫 실행 파일 경로
fn exe_of(command: &str) -> String {
  let command = command.trim();
  match command.strip_prefix('"') {
    Some(rest) => rest.split('"').next().unwrap_or_default().to_string(),
    None => command.split(' ').next().unwrap_or_default().to_string(),
  }
}

/// 두 번 클릭하면 앱에서 열리지 않고 실행되거나(.bat·.cmd) 레지스트리에 병합되는(.reg) 형식인가
fn runs_itself(exe: &str) -> bool {
  exe.starts_with('%') || file_stem(exe).eq_ignore_ascii_case("regedit")
}

fn file_stem(exe: &str) -> String {
  Path::new(exe)
    .file_stem()
    .map(|stem| stem.to_string_lossy().into_owned())
    .unwrap_or_default()
}

/// 윈도우가 그 형식의 기본 앱으로 표시하는 이름(메모장, 사진 …)
fn friendly_name(ext: &str) -> Option<String> {
  let ext = HSTRING::from(ext);
  let mut buffer = [0u16; 260];
  let mut size = buffer.len() as u32;
  unsafe {
    AssocQueryStringW(
      ASSOCF_NONE,
      ASSOCSTR_FRIENDLYAPPNAME,
      &ext,
      None,
      Some(windows::core::PWSTR(buffer.as_mut_ptr())),
      &mut size,
    )
    .ok()
    .ok()?;
  }
  let name = String::from_utf16_lossy(&buffer[..size.saturating_sub(1) as usize]);
  (!name.trim().is_empty()).then_some(name)
}

fn shown_name(exe: &str, ext: &str) -> String {
  match file_stem(exe).to_lowercase().as_str() {
    "notepad" => "메모장".into(),
    "code" => "VS Code".into(),
    "winword" => "Word".into(),
    "msedge" => "Edge".into(),
    "chrome" => "Chrome".into(),
    "py" | "pyw" | "python" | "pythonw" => "Python".into(),
    "wscript" | "cscript" => "Windows Script Host".into(),
    _ => friendly_name(ext).unwrap_or_else(|| file_stem(exe)),
  }
}

#[derive(Serialize)]
pub struct DefaultApp {
  /// 두 번 누르면 이 앱(지금 실행 중인 코단스)이 열리는가
  mine: bool,
  /// 대신 열리는 앱 이름. 정해진 앱이 없으면 빈 문자열(윈도우가 고르라고 묻는다)
  app: String,
}

#[tauri::command]
pub fn default_app_for(ext: String) -> Option<DefaultApp> {
  let ext = format!(".{}", ext.trim_start_matches('.').to_lowercase());
  let me = std::env::current_exe().ok()?;
  let Some(id) = prog_id(&ext) else {
    return Some(DefaultApp { mine: false, app: String::new() });
  };
  if id.starts_with("HansEditorC") {
    return Some(DefaultApp { mine: true, app: String::new() });
  }
  let command = read_text(HKEY_CLASSES_ROOT, &format!(r"{id}\shell\open\command"), None)?;
  let exe = exe_of(&command);
  if runs_itself(&exe) {
    return None;
  }
  let mine = Path::new(&exe)
    .canonicalize()
    .ok()
    .zip(me.canonicalize().ok())
    .is_some_and(|(theirs, ours)| theirs == ours);
  Some(DefaultApp { mine, app: shown_name(&exe, &ext) })
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn running_formats_are_left_alone() {
    assert!(runs_itself(&exe_of(r#""%1" %*"#)));
    assert!(runs_itself(&exe_of(r#"regedit.exe "%1""#)));
    assert!(!runs_itself(&exe_of(r#""C:\Program Files\Notepad++\notepad++.exe" "%1""#)));
    assert!(default_app_for("bat".into()).is_none());
    assert!(default_app_for("cmd".into()).is_none());
  }

  #[test]
  fn shown_app_is_never_a_placeholder() {
    for ext in ["md", "txt", "html", "js", "py", "json", "css", "csv", "pdf", "png", "ps1", "svg"] {
      if let Some(found) = default_app_for(ext.into()) {
        println!(".{ext} → 내 앱 {} · {:?}", found.mine, found.app);
        assert!(!found.app.contains('%'));
      }
    }
  }
}
