// 코단스 — 잠가 올리기를 돕는 PC 쪽 일: 열쇠를 윈도우 계정으로 잠가 보관, 문서 바이트 읽기, 내려받은 사본 임시 저장 (2026-12-05)
use std::ffi::c_void;
use std::fs;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager};

#[repr(C)]
struct Blob {
  len: u32,
  data: *mut u8,
}

#[link(name = "crypt32")]
extern "system" {
  fn CryptProtectData(
    input: *const Blob,
    description: *const u16,
    entropy: *const Blob,
    reserved: *mut c_void,
    prompt: *const c_void,
    flags: u32,
    output: *mut Blob,
  ) -> i32;
  fn CryptUnprotectData(
    input: *const Blob,
    description: *mut *mut u16,
    entropy: *const Blob,
    reserved: *mut c_void,
    prompt: *const c_void,
    flags: u32,
    output: *mut Blob,
  ) -> i32;
}

#[link(name = "kernel32")]
extern "system" {
  fn LocalFree(memory: *mut c_void) -> *mut c_void;
}

const UI_FORBIDDEN: u32 = 0x1;

/// 윈도우 DPAPI: 이 PC의 이 윈도우 계정만 풀 수 있게 잠근다(protect=false면 푼다).
pub(crate) fn dpapi(bytes: &[u8], protect: bool) -> Result<Vec<u8>, String> {
  let mut data = bytes.to_vec();
  let input = Blob {
    len: data.len() as u32,
    data: data.as_mut_ptr(),
  };
  let mut output = Blob {
    len: 0,
    data: std::ptr::null_mut(),
  };
  let done = unsafe {
    if protect {
      CryptProtectData(
        &input,
        std::ptr::null(),
        std::ptr::null(),
        std::ptr::null_mut(),
        std::ptr::null(),
        UI_FORBIDDEN,
        &mut output,
      )
    } else {
      CryptUnprotectData(
        &input,
        std::ptr::null_mut(),
        std::ptr::null(),
        std::ptr::null_mut(),
        std::ptr::null(),
        UI_FORBIDDEN,
        &mut output,
      )
    }
  };
  if done == 0 {
    return Err("이 PC의 키 보관함을 쓰지 못했어요".into());
  }
  let result = unsafe { std::slice::from_raw_parts(output.data, output.len as usize).to_vec() };
  unsafe { LocalFree(output.data.cast()) };
  Ok(result)
}

#[tauri::command]
pub fn protect_secret(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
  dpapi(&bytes, true)
}

#[tauri::command]
pub fn unprotect_secret(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
  dpapi(&bytes, false)
}

#[tauri::command]
pub fn computer_name() -> String {
  std::env::var("COMPUTERNAME").unwrap_or_default()
}

/// 문서 사본을 올리려고 원본 바이트를 그대로 읽는다(5MB 넘으면 올리지 않음).
#[tauri::command]
pub fn read_bytes(path: String) -> Result<Response, String> {
  let meta = fs::metadata(&path).map_err(|error| error.to_string())?;
  if meta.len() > 5 * 1024 * 1024 {
    return Err("5MB가 넘는 문서는 업로드하지 않아요".into());
  }
  fs::read(&path)
    .map(Response::new)
    .map_err(|error| error.to_string())
}

/// 화면에서 encodeURIComponent로 보낸 이름을 되돌린다.
fn percent_decode(text: &str) -> String {
  let bytes = text.as_bytes();
  let mut out = Vec::new();
  let mut index = 0;
  while index < bytes.len() {
    let code = text
      .get(index + 1..index + 3)
      .filter(|_| bytes[index] == b'%')
      .and_then(|hex| u8::from_str_radix(hex, 16).ok());
    match code {
      Some(code) => {
        out.push(code);
        index += 3;
      }
      None => {
        out.push(bytes[index]);
        index += 1;
      }
    }
  }
  String::from_utf8_lossy(&out).into_owned()
}

/// 다른 기기에서 내려받은 문서 사본을 임시 폴더에 두고 경로를 돌려준다. 이름은 x-name 머리에 담아 보낸다.
#[tauri::command]
pub fn save_temp(app: AppHandle, request: Request<'_>) -> Result<String, String> {
  let InvokeBody::Raw(bytes) = request.body() else {
    return Err("사본 내용이 비었어요".into());
  };
  let name = request
    .headers()
    .get("x-name")
    .and_then(|value| value.to_str().ok())
    .map(percent_decode)
    .unwrap_or_default();
  let safe: String = name
    .chars()
    .map(|ch| if "\\/:*?\"<>|".contains(ch) { '_' } else { ch })
    .collect();
  let dir = app
    .path()
    .temp_dir()
    .map_err(|error| error.to_string())?
    .join("코단스-받은문서");
  fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
  let path = dir.join(if safe.is_empty() { "문서".into() } else { safe });
  fs::write(&path, bytes).map_err(|error| error.to_string())?;
  Ok(path.to_string_lossy().into_owned())
}
