// 코단스 — 조용히 띄운 창이 쓰던 사람의 맨 앞 창을 가져가면 되돌려 준다 (2026-12-08)
//
// 화면 엔진(WebView2)은 준비를 마칠 때 자기 창을 맨 앞으로 올리기도 한다. 에이전트가 작업실을
// 열거나 탭을 만들 때 그러면 쓰던 사람의 키 입력이 작업실로 들어간다. 지켜보는 동안 사람이
// 누르지 않았는데 맨 앞이 이 창으로 바뀌면 그 전 창으로 돌려준다.

use std::sync::Mutex;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{HWND, POINT, RECT};
use windows::Win32::System::SystemInformation::GetTickCount;
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, GetLastInputInfo, LASTINPUTINFO, VK_LWIN, VK_MENU, VK_RWIN};
use windows::Win32::UI::WindowsAndMessaging::{
  GetAncestor, GetClassNameW, GetCursorPos, GetForegroundWindow, GetWindowRect, IsWindow,
  SetForegroundWindow, WindowFromPoint, GA_ROOT,
};

const POLL: Duration = Duration::from_millis(40);
/// 이 시간 안의 입력이 창을 가리키고 있으면 사람이 고른 것으로 본다
const HUMAN_MS: u32 = 700;

struct Guard {
  window: isize,
  previous: isize,
  until: Instant,
}

static GUARD: Mutex<Option<Guard>> = Mutex::new(None);

/// 창(window)이 지금 맨 앞이 아니면, 정한 시간 동안 맨 앞을 가져가지 못하게 지켜본다
pub fn watch(window: isize, length: Duration) {
  let foreground = unsafe { GetForegroundWindow() }.0 as isize;
  if foreground == 0 || foreground == window {
    return;
  }
  let until = Instant::now() + length;
  let mut guard = GUARD.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
  let running = guard.is_some();
  match guard.as_mut() {
    // 이미 지켜보는 중이면 시간만 늘린다 — 돌려줄 창은 처음 것 그대로
    Some(current) if current.window == window => current.until = current.until.max(until),
    _ => *guard = Some(Guard { window, previous: foreground, until }),
  }
  if !running {
    std::thread::spawn(run);
  }
}

/// 사람이 직접 연 때 — 지켜보기를 멈춘다
pub fn stop() {
  *GUARD.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
}

fn run() {
  loop {
    std::thread::sleep(POLL);
    let (window, previous) = {
      let mut guard = GUARD.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
      match guard.as_ref() {
        Some(current) if Instant::now() < current.until => (current.window, current.previous),
        _ => {
          *guard = None;
          return;
        }
      }
    };
    if unsafe { GetForegroundWindow() }.0 as isize != window {
      continue;
    }
    if chosen_by_person(window) {
      stop();
      return;
    }
    unsafe {
      if IsWindow(Some(HWND(previous as _))).as_bool() {
        let _ = SetForegroundWindow(HWND(previous as _));
      }
    }
  }
}

/// 방금 입력이 있었고, 그 입력이 이 창을 누른 것(커서가 창 위·작업 표시줄 위)이거나 Alt·Win 키인가
fn chosen_by_person(window: isize) -> bool {
  unsafe {
    let mut input = LASTINPUTINFO {
      cbSize: size_of::<LASTINPUTINFO>() as u32,
      dwTime: 0,
    };
    if !GetLastInputInfo(&mut input).as_bool() || GetTickCount().wrapping_sub(input.dwTime) > HUMAN_MS {
      return false;
    }
    let held = |key: u16| GetAsyncKeyState(key as i32) as u16 & 0x8000 != 0;
    if held(VK_MENU.0) || held(VK_LWIN.0) || held(VK_RWIN.0) {
      return true;
    }
    let mut cursor = POINT::default();
    if GetCursorPos(&mut cursor).is_err() {
      return false;
    }
    let mut rect = RECT::default();
    let over_window = GetWindowRect(HWND(window as _), &mut rect).is_ok()
      && cursor.x >= rect.left
      && cursor.x < rect.right
      && cursor.y >= rect.top
      && cursor.y < rect.bottom;
    over_window || over_taskbar(cursor)
  }
}

fn over_taskbar(cursor: POINT) -> bool {
  unsafe {
    let root = GetAncestor(WindowFromPoint(cursor), GA_ROOT);
    let mut name = [0u16; 64];
    let length = GetClassNameW(root, &mut name) as usize;
    let class = String::from_utf16_lossy(&name[..length]);
    class == "Shell_TrayWnd" || class == "Shell_SecondaryTrayWnd"
  }
}
