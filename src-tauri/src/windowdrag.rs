//! 제목 표시줄을 잡아 창 옮기기 (2026-12-30)
//!
//! 화면 엔진(tao 0.38)의 창 옮기기는 짧게 눌렀다 떼면 「끄는 중」 표시가 켜진 채 남아, 그 뒤로 창이 움직이지 않는다
//! (tauri-apps/tao#1470). 표시를 두지 않고, 버튼을 누르고 있을 때만 윈도우에 제목 표시줄을 잡았다고 알린다.
use windows::Win32::Foundation::{LPARAM, POINT, WPARAM};
use windows::Win32::UI::Input::KeyboardAndMouse::{
  GetAsyncKeyState, ReleaseCapture, VK_LBUTTON, VK_RBUTTON,
};
use windows::Win32::UI::WindowsAndMessaging::{
  GetCursorPos, GetSystemMetrics, PostMessageW, HTCAPTION, SM_SWAPBUTTON, WM_NCLBUTTONDOWN,
};

/// 왼손잡이 설정으로 좌우 버튼을 바꾸면 주 버튼은 오른쪽 버튼으로 들어온다
fn main_button_down() -> bool {
  unsafe {
    let button = if GetSystemMetrics(SM_SWAPBUTTON) != 0 { VK_RBUTTON } else { VK_LBUTTON };
    GetAsyncKeyState(button.0 as i32) < 0
  }
}

/// 화면 좌표를 창 신호에 싣는 모양(아래 16비트 x, 위 16비트 y)으로 묶는다
fn packed(point: POINT) -> isize {
  ((point.y as u16 as u32) << 16 | point.x as u16 as u32) as i32 as isize
}

#[tauri::command]
pub fn window_drag(window: tauri::Window) -> Result<(), String> {
  if !main_button_down() {
    return Ok(());
  }
  let handle = window.hwnd().map_err(|error| error.to_string())?;
  unsafe {
    let mut point = POINT::default();
    GetCursorPos(&mut point).map_err(|error| error.to_string())?;
    let _ = ReleaseCapture();
    PostMessageW(
      Some(handle),
      WM_NCLBUTTONDOWN,
      WPARAM(HTCAPTION as usize),
      LPARAM(packed(point)),
    )
    .map_err(|error| error.to_string())
  }
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn packs_points_left_of_the_main_screen() {
    let value = packed(POINT { x: -1200, y: 340 });
    assert_eq!(value as i32 as u32 as u16 as i16, -1200);
    assert_eq!(((value as i32 as u32) >> 16) as u16 as i16, 340);
  }
}
