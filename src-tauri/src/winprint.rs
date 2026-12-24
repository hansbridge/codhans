// 코단스 — 윈도우에 등록된 프린터: 목록과 네트워크 주소 찾기, 직접 전송이 안 되는 기종을 윈도우 대기열로 인쇄하기,
// 기존 윈도우 인쇄 창 열기. 화면이 만든 쪽 이미지(URF)를 그대로 그린다 (2026-12-24)
use std::ffi::c_void;
use std::fs::File;
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::mem::size_of;
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::thread::sleep;
use std::time::Duration;

use crate::ipp::{phase, Status};

/* ── 윈도우 함수 ── */

type Handle = *mut c_void;
type Text = *const u16;

#[repr(C)]
struct PrinterInfo2 {
  server: Text,
  name: Text,
  share: Text,
  port: Text,
  driver: Text,
  comment: Text,
  location: Text,
  devmode: *const u8,
  separator: Text,
  processor: Text,
  datatype: Text,
  parameters: Text,
  security: *const c_void,
  attributes: u32,
  priority: u32,
  default_priority: u32,
  start_time: u32,
  until_time: u32,
  status: u32,
  jobs: u32,
  pages_per_minute: u32,
}

#[repr(C)]
struct JobInfo1 {
  id: u32,
  printer: Text,
  machine: Text,
  user: Text,
  document: Text,
  datatype: Text,
  status_text: Text,
  status: u32,
  priority: u32,
  position: u32,
  total_pages: u32,
  pages_printed: u32,
  submitted: [u16; 8],
}

#[repr(C)]
struct DocInfo {
  size: i32,
  name: Text,
  output: Text,
  datatype: Text,
  kind: u32,
}

#[repr(C)]
struct BitmapInfo {
  size: u32,
  width: i32,
  height: i32,
  planes: u16,
  bits: u16,
  compression: u32,
  image_size: u32,
  x_per_meter: i32,
  y_per_meter: i32,
  colors_used: u32,
  colors_important: u32,
  palette: [u32; 256],
}

#[repr(C)]
struct PrintDialog {
  size: u32,
  owner: Handle,
  devmode: Handle,
  devnames: Handle,
  dc: Handle,
  flags: u32,
  from_page: u16,
  to_page: u16,
  min_page: u16,
  max_page: u16,
  copies: u16,
  instance: Handle,
  custom: isize,
  print_hook: *const c_void,
  setup_hook: *const c_void,
  print_template_name: Text,
  setup_template_name: Text,
  print_template: Handle,
  setup_template: Handle,
}

#[repr(C)]
struct Group(u32, u16, u16, [u8; 8]);

#[repr(C)]
struct PropertyKey {
  group: Group,
  id: u32,
}

#[link(name = "winspool")]
extern "system" {
  fn EnumPrintersW(
    flags: u32,
    name: Text,
    level: u32,
    buffer: *mut u8,
    size: u32,
    needed: *mut u32,
    count: *mut u32,
  ) -> i32;
  fn GetDefaultPrinterW(buffer: *mut u16, size: *mut u32) -> i32;
  fn OpenPrinterW(name: Text, printer: *mut Handle, defaults: *const c_void) -> i32;
  fn ClosePrinter(printer: Handle) -> i32;
  fn GetJobW(printer: Handle, id: u32, level: u32, buffer: *mut u8, size: u32, needed: *mut u32) -> i32;
  fn SetJobW(printer: Handle, id: u32, level: u32, info: *const u8, command: u32) -> i32;
  fn DocumentPropertiesW(
    window: Handle,
    printer: Handle,
    name: Text,
    output: *mut u64,
    input: *const u64,
    mode: u32,
  ) -> i32;
  fn DeviceCapabilitiesW(
    name: Text,
    port: Text,
    capability: u16,
    output: *mut u16,
    devmode: *const u64,
  ) -> i32;
}

#[link(name = "gdi32")]
extern "system" {
  fn CreateDCW(driver: Text, device: Text, port: Text, devmode: *const u64) -> Handle;
  fn CreateICW(driver: Text, device: Text, port: Text, devmode: *const u64) -> Handle;
  fn DeleteDC(dc: Handle) -> i32;
  fn GetDeviceCaps(dc: Handle, index: i32) -> i32;
  fn StartDocW(dc: Handle, info: *const DocInfo) -> i32;
  fn StartPage(dc: Handle) -> i32;
  fn EndPage(dc: Handle) -> i32;
  fn EndDoc(dc: Handle) -> i32;
  fn AbortDoc(dc: Handle) -> i32;
  fn SetStretchBltMode(dc: Handle, mode: i32) -> i32;
  fn StretchDIBits(
    dc: Handle,
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    source_x: i32,
    source_y: i32,
    source_width: i32,
    source_height: i32,
    pixels: *const u8,
    info: *const BitmapInfo,
    usage: u32,
    operation: u32,
  ) -> i32;
}

#[link(name = "comdlg32")]
extern "system" {
  fn PrintDlgW(dialog: *mut PrintDialog) -> i32;
  fn CommDlgExtendedError() -> u32;
}

#[link(name = "advapi32")]
extern "system" {
  fn RegGetValueW(
    root: Handle,
    key: Text,
    value: Text,
    kinds: u32,
    kind: *mut u32,
    data: *mut u8,
    size: *mut u32,
  ) -> i32;
}

#[link(name = "cfgmgr32")]
extern "system" {
  fn CM_Locate_DevNodeW(node: *mut u32, id: Text, flags: u32) -> u32;
  fn CM_Get_DevNode_PropertyW(
    node: u32,
    key: *const PropertyKey,
    kind: *mut u32,
    data: *mut u8,
    size: *mut u32,
    flags: u32,
  ) -> u32;
}

#[link(name = "kernel32")]
extern "system" {
  fn GlobalLock(memory: Handle) -> *mut c_void;
  fn GlobalUnlock(memory: Handle) -> i32;
  fn GlobalFree(memory: Handle) -> Handle;
  fn GlobalSize(memory: Handle) -> usize;
  fn GetLastError() -> u32;
}

fn wide(text: &str) -> Vec<u16> {
  text.encode_utf16().chain([0]).collect()
}

unsafe fn text_at(pointer: Text) -> String {
  if pointer.is_null() {
    return String::new();
  }
  let length = (0..).take_while(|&index| *pointer.add(index) != 0).count();
  String::from_utf16_lossy(std::slice::from_raw_parts(pointer, length))
}

/// 8바이트 줄맞춤이 필요한 구조체를 받는 상자
fn aligned(bytes: u32) -> Vec<u64> {
  vec![0; (bytes as usize).div_ceil(8)]
}

/* ── 프린터 목록과 주소 ── */

#[derive(Debug, Default, Clone)]
pub struct Printer {
  pub name: String,
  pub is_default: bool,
  /// 직접 전송을 시도할 주소. 네트워크 프린터가 아니면 비어 있다
  pub addresses: Vec<String>,
  /// 윈도우가 아는 상태. ipp의 상태 이유와 같은 이름
  pub reasons: Vec<String>,
  pub jobs: u32,
}

/// 종이로 나오지 않는 프린터(PDF 저장, 팩스, 메모)는 목록에 넣지 않는다. 필요하면 윈도우 인쇄 창에서 고른다
fn makes_paper(name: &str, port: &str, driver: &str) -> bool {
  let port = port.to_ascii_uppercase();
  if ["NUL:", "FILE:", "PORTPROMPT:"].contains(&port.as_str()) || port.contains("FAX") {
    return false;
  }
  ![name, driver].iter().any(|text| {
    let text = text.to_ascii_uppercase();
    ["PDF", "XPS", "ONENOTE", "FAX"].iter().any(|word| text.contains(word))
  })
}

fn registry_text(key: &str, value: &str) -> Option<String> {
  const LOCAL_MACHINE: Handle = 0xFFFF_FFFF_8000_0002_u64 as usize as Handle;
  const TEXT_ONLY: u32 = 2;
  let mut data = [0u16; 512];
  let mut size = size_of::<[u16; 512]>() as u32;
  let result = unsafe {
    RegGetValueW(
      LOCAL_MACHINE,
      wide(key).as_ptr(),
      wide(value).as_ptr(),
      TEXT_ONLY,
      null_mut(),
      data.as_mut_ptr().cast(),
      &mut size,
    )
  };
  let text = unsafe { text_at(data.as_ptr()) };
  (result == 0 && !text.is_empty()).then_some(text)
}

/// 윈도우가 네트워크 프린터의 주소를 적어 두는 장치 속성 둘. 앞쪽은 IPP 주소, 뒤쪽은 프린터 설정 페이지 주소
const DEVICE_ADDRESSES: [PropertyKey; 2] = [
  PropertyKey {
    group: Group(0x656A_3BB3, 0xECC0, 0x43FD, [0x84, 0x77, 0x4A, 0xE0, 0x40, 0x4A, 0x96, 0xCD]),
    id: 4102,
  },
  PropertyKey {
    group: Group(0xA359_96AB, 0x11CF, 0x4935, [0x8B, 0x61, 0xA6, 0x76, 0x10, 0x81, 0xEC, 0xDF]),
    id: 12,
  },
];

fn device_text(id: &str, key: &PropertyKey) -> Option<String> {
  let mut node = 0;
  let mut kind = 0;
  let mut data = [0u16; 1024];
  let mut size = size_of::<[u16; 1024]>() as u32;
  let found = unsafe {
    CM_Locate_DevNodeW(&mut node, wide(id).as_ptr(), 1) == 0
      && CM_Get_DevNode_PropertyW(node, key, &mut kind, data.as_mut_ptr().cast(), &mut size, 0) == 0
  };
  let text = unsafe { text_at(data.as_ptr()) };
  (found && !text.is_empty()).then_some(text)
}

/// 주소에서 기기 부분만. 「http://192.168.0.7:80/설정」 → 「192.168.0.7」
fn host_of(address: &str) -> &str {
  let rest = address.split_once("://").map_or(address, |(_, rest)| rest);
  let place = rest.split(['/', '?']).next().unwrap_or("");
  match place.split_once(']') {
    Some((inside, _)) => inside.trim_start_matches('['),
    None => place.split(':').next().unwrap_or(""),
  }
}

/// 포트 이름으로 프린터의 네트워크 주소를 찾는다. 프린터 주소가 바뀌면 윈도우가 이 값도 고친다
fn addresses(port: &str) -> Vec<String> {
  const MONITORS: &str = r"SYSTEM\CurrentControlSet\Control\Print\Monitors";
  let mut found = Vec::new();
  if port.contains("://") {
    found.push(port.to_string());
  }

  let tcp = format!(r"{MONITORS}\Standard TCP/IP Port\Ports\{port}");
  for value in ["HostName", "IPAddress"] {
    if let Some(host) = registry_text(&tcp, value).filter(|host| host != "0.0.0.0") {
      found.push(format!("http://{host}:631/ipp/print"));
    }
  }

  let wsd = format!(r"{MONITORS}\WSD Port\Ports\{port}");
  if let Some(uuid) = registry_text(&wsd, "Printer UUID") {
    let id = uuid.trim_start_matches("urn:uuid:").to_ascii_uppercase();
    for key in &DEVICE_ADDRESSES {
      if let Some(address) = device_text(&format!(r"SWD\IPP\{id}"), key) {
        let direct = address.contains("/ipp");
        found.push(if direct {
          address
        } else {
          format!("http://{}:631/ipp/print", host_of(&address))
        });
      }
    }
  }

  let mut seen = Vec::new();
  found.retain(|address| {
    let new = !address.contains("//:") && !seen.contains(address);
    seen.push(address.clone());
    new
  });
  found
}

/// 윈도우의 프린터 상태 비트 → ipp의 상태 이유
fn printer_reasons(status: u32, attributes: u32) -> Vec<String> {
  const WORK_OFFLINE: u32 = 0x400;
  let mut reasons: Vec<&str> = [
    (0x1, "paused"),
    (0x2, "other-error"),
    (0x8, "media-jam-error"),
    (0x10, "media-empty-error"),
    (0x80, "offline"),
    (0x20000, "toner-low-warning"),
    (0x40000, "toner-empty-error"),
    (0x40_0000, "cover-open-error"),
  ]
  .into_iter()
  .filter(|(bit, _)| status & bit != 0)
  .map(|(_, reason)| reason)
  .collect();
  if attributes & WORK_OFFLINE != 0 && !reasons.contains(&"offline") {
    reasons.push("offline");
  }
  reasons.into_iter().map(String::from).collect()
}

fn default_name() -> String {
  let mut name = [0u16; 512];
  let mut size = name.len() as u32;
  unsafe {
    GetDefaultPrinterW(name.as_mut_ptr(), &mut size);
    text_at(name.as_ptr())
  }
}

pub fn printers() -> Vec<Printer> {
  const LOCAL_AND_SHARED: u32 = 2 | 4;
  let (mut needed, mut count) = (0, 0);
  unsafe {
    EnumPrintersW(LOCAL_AND_SHARED, null(), 2, null_mut(), 0, &mut needed, &mut count);
  }
  let mut buffer = aligned(needed);
  let listed = unsafe {
    EnumPrintersW(
      LOCAL_AND_SHARED,
      null(),
      2,
      buffer.as_mut_ptr().cast(),
      needed,
      &mut needed,
      &mut count,
    )
  };
  if listed == 0 || count == 0 {
    return Vec::new();
  }

  let default = default_name();
  let list: &[PrinterInfo2] =
    unsafe { std::slice::from_raw_parts(buffer.as_ptr().cast(), count as usize) };
  list
    .iter()
    .filter_map(|item| unsafe {
      let (name, port) = (text_at(item.name), text_at(item.port));
      makes_paper(&name, &port, &text_at(item.driver)).then(|| Printer {
        is_default: name == default,
        addresses: addresses(&port),
        reasons: printer_reasons(item.status, item.attributes),
        jobs: item.jobs,
        name,
      })
    })
    .collect()
}

/* ── 인쇄 설정(DEVMODE) ── */

/// 드라이버마다 뒤에 자기 자료를 붙이는 구조체라 칸의 자리로만 다룬다
#[derive(Clone)]
pub struct Setup(Vec<u64>);

mod at {
  pub const FIELDS: usize = 72;
  pub const ORIENTATION: usize = 76;
  pub const PAPER: usize = 78;
  pub const COPIES: usize = 86;
  pub const COLOR: usize = 92;
  pub const DUPLEX: usize = 94;
  pub const COLLATE: usize = 100;
}

impl Setup {
  fn read(&self, at: usize) -> i16 {
    unsafe { self.0.as_ptr().cast::<u8>().add(at).cast::<i16>().read_unaligned() }
  }

  fn has(&self, field: u32) -> bool {
    let fields = unsafe { self.0.as_ptr().cast::<u8>().add(at::FIELDS).cast::<u32>().read() };
    fields & field != 0
  }

  fn write(&mut self, at: usize, field: u32, value: i16) {
    let start = self.0.as_mut_ptr().cast::<u8>();
    unsafe {
      start.add(at).cast::<i16>().write_unaligned(value);
      *start.add(at::FIELDS).cast::<u32>() |= field;
    }
  }
}

struct Open(Handle);

impl Open {
  fn new(name: &str) -> Option<Self> {
    let mut printer = null_mut();
    let opened = unsafe { OpenPrinterW(wide(name).as_ptr(), &mut printer, null()) };
    (opened != 0).then_some(Self(printer))
  }
}

impl Drop for Open {
  fn drop(&mut self) {
    unsafe {
      ClosePrinter(self.0);
    }
  }
}

/// A4, 색상, 양면을 넣은 설정. sides는 ipp와 같은 이름을 쓴다
pub fn setup(name: &str, sides: &str, color: bool) -> Option<Setup> {
  const OUT: u32 = 2;
  const IN: u32 = 8;
  let printer = Open::new(name)?;
  let name = wide(name);
  let ask = |output: *mut u64, input: *const u64, mode: u32| unsafe {
    DocumentPropertiesW(null_mut(), printer.0, name.as_ptr(), output, input, mode)
  };
  let size = ask(null_mut(), null(), 0);
  if size <= 0 {
    return None;
  }
  let mut setup = Setup(aligned(size as u32));
  if ask(setup.0.as_mut_ptr(), null(), OUT) < 0 {
    return None;
  }
  let duplex = match sides {
    "two-sided-long-edge" => 2,
    "two-sided-short-edge" => 3,
    _ => 1,
  };
  setup.write(at::ORIENTATION, 0x1, 1);
  setup.write(at::PAPER, 0x2, 9);
  setup.write(at::COPIES, 0x100, 1);
  setup.write(at::COLOR, 0x800, if color { 2 } else { 1 });
  setup.write(at::DUPLEX, 0x1000, duplex);
  // 드라이버가 받아들인 값으로 정리받는다
  let wanted = setup.clone();
  let accepted = ask(setup.0.as_mut_ptr(), wanted.0.as_ptr(), OUT | IN);
  Some(if accepted < 0 { wanted } else { setup })
}

/* ── 용지 ── */

/// 용지 크기와 인쇄되지 않는 가장자리(1/100mm)
#[derive(Debug, Default, Clone, PartialEq)]
pub struct Sheet {
  pub width: i32,
  pub height: i32,
  pub left: i32,
  pub top: i32,
  pub right: i32,
  pub bottom: i32,
}

struct Paper(Handle);

impl Drop for Paper {
  fn drop(&mut self) {
    unsafe {
      DeleteDC(self.0);
    }
  }
}

impl Paper {
  fn cap(&self, index: i32) -> i32 {
    unsafe { GetDeviceCaps(self.0, index) }
  }

  /// 용지 전체를 덮는 자리: 그리기의 원점은 인쇄되는 영역의 왼쪽 위다
  fn full(&self) -> (i32, i32, i32, i32) {
    (-self.cap(112), -self.cap(113), self.cap(110), self.cap(111))
  }

  fn sheet(&self) -> Sheet {
    let (across, down) = (self.cap(88).max(1), self.cap(90).max(1));
    let (x, y, width, height) = self.full();
    let wide = |dots: i32| (dots as i64 * 2540 / across as i64) as i32;
    let tall = |dots: i32| (dots as i64 * 2540 / down as i64) as i32;
    Sheet {
      width: wide(width),
      height: tall(height),
      left: wide(-x),
      top: tall(-y),
      right: wide(width + x - self.cap(8)),
      bottom: tall(height + y - self.cap(10)),
    }
  }
}

fn sheet_of(name: &str, setup: &Setup) -> Option<Sheet> {
  let dc = unsafe { CreateICW(null(), wide(name).as_ptr(), null(), setup.0.as_ptr()) };
  (!dc.is_null()).then(|| Paper(dc).sheet())
}

/// 고른 프린터가 할 수 있는 것
#[derive(Debug, Default)]
pub struct Abilities {
  pub color: bool,
  pub duplex: bool,
  pub sheet: Sheet,
}

pub fn abilities(name: &str) -> Option<Abilities> {
  let setup = setup(name, "one-sided", true)?;
  let can = |capability: u16| unsafe {
    DeviceCapabilitiesW(wide(name).as_ptr(), null(), capability, null_mut(), null()) == 1
  };
  Some(Abilities { color: can(32), duplex: can(7), sheet: sheet_of(name, &setup)? })
}

/* ── 기존 윈도우 인쇄 창 ── */

/// 윈도우 인쇄 창에서 고른 것. 드라이버 전용 설정(제본, 봉투, 용지함)은 setup에 담겨 있다
pub struct Choice {
  pub printer: String,
  pub setup: Setup,
  pub sheet: Sheet,
  pub color: bool,
  pub duplex: bool,
  pub copies: i32,
  /// 직접 고른 쪽 범위. 전체면 None
  pub range: Option<(i32, i32)>,
}

/// 윈도우 인쇄 창을 연다. 취소하면 Ok(None)
pub fn dialog(owner: isize, name: &str, pages: u16) -> Result<Option<Choice>, String> {
  const NO_SELECTION: u32 = 0x4;
  const PAGE_NUMBERS: u32 = 0x2;
  const DEVMODE_COPIES: u32 = 0x4_0000;
  const HIDE_PRINT_TO_FILE: u32 = 0x10_0000;
  const NO_CURRENT_PAGE: u32 = 0x80_0000;

  let mut request: PrintDialog = unsafe { std::mem::zeroed() };
  request.size = size_of::<PrintDialog>() as u32;
  request.owner = owner as Handle;
  request.flags = NO_SELECTION | DEVMODE_COPIES | HIDE_PRINT_TO_FILE | NO_CURRENT_PAGE;
  request.from_page = 1;
  request.to_page = pages;
  request.min_page = 1;
  request.max_page = pages;
  request.copies = 1;
  // 인쇄 창에서 고르던 프린터가 처음부터 선택되어 있게 한다
  if let Some(names) = device_names(name) {
    request.devnames = names;
  }

  let chosen = unsafe { PrintDlgW(&mut request) } != 0;
  let choice = unsafe { chosen.then(|| read_choice(&request, PAGE_NUMBERS)).flatten() };
  let error = unsafe { CommDlgExtendedError() };
  unsafe {
    GlobalFree(request.devmode);
    GlobalFree(request.devnames);
  }
  match (choice, chosen, error) {
    (Some(choice), ..) => Ok(Some(choice)),
    (None, false, 0) => Ok(None),
    _ => Err(format!("{error:#x}")),
  }
}

/// DEVNAMES: 앞의 네 칸이 드라이버·프린터·포트 이름의 자리를 가리킨다
fn device_names(name: &str) -> Option<Handle> {
  #[link(name = "kernel32")]
  extern "system" {
    fn GlobalAlloc(flags: u32, bytes: usize) -> Handle;
  }
  const MOVEABLE_ZEROED: u32 = 0x42;
  if name.is_empty() {
    return None;
  }
  let empty = 4u16;
  let device = wide(name);
  let block: Vec<u16> = [empty, empty + 1, empty, 0, 0].into_iter().chain(device).collect();
  unsafe {
    let memory = GlobalAlloc(MOVEABLE_ZEROED, block.len() * 2);
    let target = GlobalLock(memory).cast::<u16>();
    if target.is_null() {
      return None;
    }
    std::ptr::copy_nonoverlapping(block.as_ptr(), target, block.len());
    GlobalUnlock(memory);
    Some(memory)
  }
}

unsafe fn read_choice(request: &PrintDialog, page_numbers: u32) -> Option<Choice> {
  let names = GlobalLock(request.devnames).cast::<u16>();
  let devmode = GlobalLock(request.devmode).cast::<u8>();
  if names.is_null() || devmode.is_null() {
    return None;
  }
  let printer = text_at(names.add(*names.add(1) as usize));
  let size = GlobalSize(request.devmode);
  let mut setup = Setup(aligned(size as u32));
  std::ptr::copy_nonoverlapping(devmode, setup.0.as_mut_ptr().cast(), size);
  GlobalUnlock(request.devnames);
  GlobalUnlock(request.devmode);

  let copies = if setup.has(0x100) { setup.read(at::COPIES) } else { request.copies as i16 };
  setup.write(at::COPIES, 0x100, 1);
  setup.write(at::COLLATE, 0x8000, 1);
  let range = (request.flags & page_numbers != 0)
    .then(|| (request.from_page.min(request.to_page), request.from_page.max(request.to_page)))
    .map(|(from, to)| (from as i32, to as i32));
  Some(Choice {
    sheet: sheet_of(&printer, &setup)?,
    color: !setup.has(0x800) || setup.read(at::COLOR) == 2,
    duplex: setup.has(0x1000) && setup.read(at::DUPLEX) > 1,
    copies: copies.max(1) as i32,
    printer,
    setup,
    range,
  })
}

/* ── 쪽 이미지 읽기 ── */

/// 화면이 만든 URF(urf.js)를 한 쪽씩 푼다
struct Pages {
  file: BufReader<File>,
  count: u32,
}

/// 줄 끝을 4바이트에 맞춘 비트맵. 컬러는 BGR, 흑백은 밝기
struct Image {
  width: i32,
  height: i32,
  bits: u16,
  pixels: Vec<u8>,
}

impl Pages {
  const START: u64 = 12;

  fn open(path: &Path) -> io::Result<Self> {
    let mut file = BufReader::with_capacity(1 << 18, File::open(path)?);
    let mut head = [0u8; 12];
    file.read_exact(&mut head)?;
    if &head[..8] != b"UNIRAST\0" {
      return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(Self { file, count: number(&head[8..]) })
  }

  fn rewind(&mut self) -> io::Result<()> {
    self.file.seek(SeekFrom::Start(Self::START)).map(|_| ())
  }

  fn byte(&mut self) -> io::Result<u8> {
    let mut one = [0u8];
    self.file.read_exact(&mut one)?;
    Ok(one[0])
  }

  fn next(&mut self) -> io::Result<Image> {
    let mut head = [0u8; 32];
    self.file.read_exact(&mut head)?;
    let depth = head[0] as usize / 8;
    let (width, height) = (number(&head[12..]) as usize, number(&head[16..]) as usize);
    let sane = matches!(depth, 1 | 3) && (1..=20_000).contains(&width) && (1..=30_000).contains(&height);
    if !sane {
      return Err(io::ErrorKind::InvalidData.into());
    }

    let stride = (width * depth).div_ceil(4) * 4;
    let mut pixels = vec![255u8; stride * height];
    let mut y = 0;
    while y < height {
      let repeat = self.byte()? as usize + 1;
      let start = y * stride;
      self.row(&mut pixels[start..start + width * depth], depth)?;
      for copy in 1..repeat.min(height - y) {
        pixels.copy_within(start..start + stride, start + copy * stride);
      }
      y += repeat;
    }
    if depth == 3 {
      for row in pixels.chunks_exact_mut(stride) {
        row[..width * 3].chunks_exact_mut(3).for_each(|pixel| pixel.swap(0, 2));
      }
    }
    Ok(Image { width: width as i32, height: height as i32, bits: depth as u16 * 8, pixels })
  }

  fn row(&mut self, row: &mut [u8], depth: usize) -> io::Result<()> {
    let mut at = 0;
    while at < row.len() {
      let code = self.byte()? as usize;
      let count = match code {
        128 => return Ok(()),
        0..=127 => code + 1,
        _ => 257 - code,
      } * depth;
      let part = row.get_mut(at..at + count).ok_or(io::ErrorKind::InvalidData)?;
      if code < 128 {
        self.file.read_exact(&mut part[..depth])?;
        for index in depth..count {
          part[index] = part[index - depth];
        }
      } else {
        self.file.read_exact(part)?;
      }
      at += count;
    }
    Ok(())
  }
}

fn number(bytes: &[u8]) -> u32 {
  u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]])
}

/* ── 대기열로 인쇄 ── */

#[derive(Default)]
pub struct Job {
  status: Mutex<Status>,
  cancel: AtomicBool,
  left: AtomicBool,
}

pub struct Order {
  pub printer: String,
  pub name: String,
  pub copies: i32,
  /// 파일로 저장하는 프린터에서만 쓴다. 비우면 프린터가 정한다
  pub output: Option<String>,
}

impl Job {
  pub fn status(&self) -> Status {
    self.lock().clone()
  }

  pub fn cancel(&self) {
    self.cancel.store(true, Ordering::Relaxed);
  }

  pub fn leave(&self) {
    self.left.store(true, Ordering::Relaxed);
  }

  fn lock(&self) -> std::sync::MutexGuard<'_, Status> {
    self.status.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
  }

  fn set(&self, phase: &'static str, detail: String) {
    let mut status = self.lock();
    status.phase = phase;
    status.detail = detail;
  }

  fn canceling(&self) -> bool {
    self.cancel.load(Ordering::Relaxed)
  }

  /// 쪽 이미지를 대기열에 넣고, 대기열에서 빠져나갈 때까지 따라간다
  pub fn run(&self, order: &Order, setup: &Setup, path: &Path) {
    self.set(phase::CONNECT, String::new());
    match self.draw(order, setup, path) {
      Ok(Some(number)) => self.track(&order.printer, number),
      Ok(None) => self.set(phase::CANCELED, String::new()),
      // 대기열이 받기 시작한 뒤의 실패는 일부가 인쇄되었을 수 있다
      Err(detail) => {
        let begun = self.lock().job.is_some();
        self.set(if begun { phase::ABORTED } else { phase::REJECTED }, detail);
      }
    }
  }

  fn draw(&self, order: &Order, setup: &Setup, path: &Path) -> Result<Option<u32>, String> {
    let mut pages = Pages::open(path).map_err(|error| error.to_string())?;
    let device = wide(&order.printer);
    let dc = unsafe { CreateDCW(null(), device.as_ptr(), null(), setup.0.as_ptr()) };
    if dc.is_null() {
      return Err(last_error("CreateDC"));
    }
    let paper = Paper(dc);

    let name = wide(&order.name);
    let output = order.output.as_deref().map(wide);
    let info = DocInfo {
      size: size_of::<DocInfo>() as i32,
      name: name.as_ptr(),
      output: output.as_ref().map_or(null(), |path| path.as_ptr()),
      datatype: null(),
      kind: 0,
    };
    let number = unsafe { StartDocW(dc, &info) };
    if number <= 0 {
      return Err(last_error("StartDoc"));
    }
    self.lock().job = Some(number);
    self.lock().total = pages.count as u64 * order.copies as u64;
    self.set(phase::SEND, String::new());

    // 부마다 새 종이에서 시작하게, 양면에서 쪽 수가 홀수면 뒷면을 비워 둔다
    let duplex = setup.has(0x1000) && setup.read(at::DUPLEX) > 1;
    let blank_back = duplex && pages.count % 2 == 1;
    let result = (0..order.copies).try_for_each(|copy| {
      pages.rewind().map_err(|error| error.to_string())?;
      for _ in 0..pages.count {
        if self.canceling() {
          return Err(String::new());
        }
        let image = pages.next().map_err(|error| error.to_string())?;
        draw_page(&paper, Some(&image))?;
        self.lock().sent += 1;
      }
      if blank_back && copy + 1 < order.copies {
        draw_page(&paper, None)?;
      }
      Ok(())
    });

    match result {
      Ok(()) if unsafe { EndDoc(dc) } > 0 => Ok(Some(number as u32)),
      Ok(()) => Err(last_error("EndDoc")),
      Err(detail) => {
        unsafe { AbortDoc(dc) };
        if self.canceling() { Ok(None) } else { Err(detail) }
      }
    }
  }

  /// 대기열에서 사라지면 프린터로 넘어간 것이다. 종이가 다 나왔는지는 윈도우가 알려 주지 않으므로 SENT로 끝낸다
  fn track(&self, name: &str, number: u32) {
    const DELETE: u32 = 5;
    const DELETING: u32 = 0x4 | 0x100;
    const MISSES: u32 = 20;
    let Some(printer) = Open::new(name) else {
      return self.set(phase::SENT, String::new());
    };
    self.set(phase::PRINT, String::new());
    let mut canceled = false;
    let mut missed = 0;
    while !self.left.load(Ordering::Relaxed) {
      if self.canceling() && !canceled {
        canceled = unsafe { SetJobW(printer.0, number, 0, null(), DELETE) } != 0;
      }
      match queued(&printer, number) {
        // 잠깐 답하지 않는 것은 사라진 것이 아니다. 계속 답이 없으면 더 묻지 않는다
        Err(_) if missed < MISSES => missed += 1,
        Ok(None) | Err(_) => {
          let phase = if canceled { phase::CANCELED } else { phase::SENT };
          return self.set(phase, String::new());
        }
        Ok(Some((status, pages))) => {
          missed = 0;
          canceled |= status & DELETING != 0;
          let mut now = self.lock();
          now.pages = pages as i32;
          now.reasons = job_reasons(status);
        }
      }
      sleep(Duration::from_millis(700));
    }
  }
}

/// 대기열에 있는 작업의 상태와 인쇄된 쪽 수. 없으면 None, 물을 수 없으면 오류
fn queued(printer: &Open, number: u32) -> io::Result<Option<(u32, u32)>> {
  const NO_SUCH_JOB: i32 = 87;
  let mut needed = 0;
  unsafe {
    GetJobW(printer.0, number, 1, null_mut(), 0, &mut needed);
    let mut buffer = aligned(needed.max(size_of::<JobInfo1>() as u32));
    let size = (buffer.len() * 8) as u32;
    if GetJobW(printer.0, number, 1, buffer.as_mut_ptr().cast(), size, &mut needed) == 0 {
      let error = io::Error::last_os_error();
      return if error.raw_os_error() == Some(NO_SUCH_JOB) { Ok(None) } else { Err(error) };
    }
    let info = &*buffer.as_ptr().cast::<JobInfo1>();
    Ok(Some((info.status, info.pages_printed)))
  }
}

fn job_reasons(status: u32) -> Vec<String> {
  [
    (0x1, "paused"),
    (0x2, "other-error"),
    (0x20, "offline"),
    (0x40, "media-empty-error"),
    (0x400, "other-error"),
  ]
  .into_iter()
  .filter(|(bit, _)| status & bit != 0)
  .map(|(_, reason)| reason.to_string())
  .collect()
}

fn draw_page(paper: &Paper, image: Option<&Image>) -> Result<(), String> {
  const HALFTONE: i32 = 4;
  const SOURCE_COPY: u32 = 0x00CC_0020;
  if unsafe { StartPage(paper.0) } <= 0 {
    return Err(last_error("StartPage"));
  }
  if let Some(image) = image {
    let mut info = BitmapInfo {
      size: 40,
      width: image.width,
      // 음수면 윗줄부터 담긴 이미지
      height: -image.height,
      planes: 1,
      bits: image.bits,
      compression: 0,
      image_size: 0,
      x_per_meter: 0,
      y_per_meter: 0,
      colors_used: 0,
      colors_important: 0,
      palette: [0; 256],
    };
    for (gray, color) in info.palette.iter_mut().enumerate() {
      *color = gray as u32 * 0x01_0101;
    }
    let (x, y, width, height) = paper.full();
    let drawn = unsafe {
      SetStretchBltMode(paper.0, HALFTONE);
      StretchDIBits(
        paper.0,
        x,
        y,
        width,
        height,
        0,
        0,
        image.width,
        image.height,
        image.pixels.as_ptr(),
        &info,
        0,
        SOURCE_COPY,
      )
    };
    if drawn <= 0 {
      return Err(last_error("StretchDIBits"));
    }
  }
  if unsafe { EndPage(paper.0) } <= 0 {
    return Err(last_error("EndPage"));
  }
  Ok(())
}

fn last_error(place: &str) -> String {
  format!("{place} {}", unsafe { GetLastError() })
}

#[cfg(test)]
#[path = "winprint_tests.rs"]
mod tests;
