// 코단스 — 프린터와 직접 주고받는 규격(IPP): 요청 만들기, 응답 읽기, HTTP로 보내기, 전송과 인쇄 진행 추적.
// 표준 라이브러리만 쓴다. PC와 휴대폰이 함께 쓰고, `rustc --test`로 이 파일만 시험할 수 있다 (2026-12-24)
use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Shutdown, TcpStream, ToSocketAddrs};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

const PRINT_JOB: u16 = 0x0002;
const VALIDATE_JOB: u16 = 0x0004;
const CREATE_JOB: u16 = 0x0005;
const SEND_DOCUMENT: u16 = 0x0006;
const CANCEL_JOB: u16 = 0x0008;
const GET_JOB: u16 = 0x0009;
const GET_JOBS: u16 = 0x000a;
const GET_PRINTER: u16 = 0x000b;

const GROUP_OPERATION: u8 = 0x01;
const GROUP_JOB: u8 = 0x02;
const GROUP_END: u8 = 0x03;

const TAG_INTEGER: u8 = 0x21;
const TAG_BOOLEAN: u8 = 0x22;
const TAG_ENUM: u8 = 0x23;
const TAG_RANGE: u8 = 0x33;
const TAG_COLLECTION: u8 = 0x34;
const TAG_COLLECTION_END: u8 = 0x37;
const TAG_NAME: u8 = 0x42;
const TAG_KEYWORD: u8 = 0x44;
const TAG_URI: u8 = 0x45;
const TAG_CHARSET: u8 = 0x47;
const TAG_LANGUAGE: u8 = 0x48;
const TAG_MIME: u8 = 0x49;

const NOT_FOUND: u16 = 0x0406;
const FIRST_ERROR: u16 = 0x0400;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const REPLY_TIMEOUT: Duration = Duration::from_secs(15);
const POLL: Duration = Duration::from_millis(1500);
/// 한 바이트도 나가지 않고 프린터도 답하지 않는 시간이 이만큼 이어지면 끊긴 것으로 본다.
/// 용지가 떨어진 프린터는 받기를 멈추지만 상태 질문에는 답하므로 여기에 걸리지 않는다
const STALLED: Duration = Duration::from_secs(90);

/* ── 요청 만들기 ── */

struct Message(Vec<u8>);

impl Message {
  fn new(operation: u16, printer: &Address) -> Self {
    let mut bytes = vec![1, 1];
    bytes.extend(operation.to_be_bytes());
    bytes.extend(1i32.to_be_bytes());
    let mut message = Self(bytes);
    message.0.push(GROUP_OPERATION);
    message.text(TAG_CHARSET, "attributes-charset", "utf-8");
    message.text(TAG_LANGUAGE, "attributes-natural-language", "ko");
    message.text(TAG_URI, "printer-uri", &printer.ipp());
    message
  }

  fn put(&mut self, tag: u8, name: &str, value: &[u8]) {
    self.0.push(tag);
    for part in [name.as_bytes(), value] {
      self.0.extend((part.len() as u16).to_be_bytes());
      self.0.extend(part);
    }
  }

  fn text(&mut self, tag: u8, name: &str, value: &str) {
    self.put(tag, name, value.as_bytes());
  }

  fn integer(&mut self, tag: u8, name: &str, value: i32) {
    self.put(tag, name, &value.to_be_bytes());
  }

  /// 값이 여럿이면 둘째부터는 이름을 비운다
  fn keywords(&mut self, name: &str, values: &[&str]) {
    for (index, value) in values.iter().enumerate() {
      self.text(TAG_KEYWORD, if index == 0 { name } else { "" }, value);
    }
  }

  fn user(&mut self) {
    self.text(TAG_NAME, "requesting-user-name", "CodHans");
  }

  fn finish(mut self) -> Vec<u8> {
    self.0.push(GROUP_END);
    self.0
  }
}

/// 인쇄 설정. 프린터가 모르는 항목은 보낼 때 뺀다
#[derive(Clone, Default)]
pub struct Ticket {
  /// 프린터 화면과 작업 목록에 남는 이름. 실제 파일 이름을 넣지 않는다
  pub name: String,
  pub format: String,
  pub copies: i32,
  pub sides: String,
  pub color: String,
  pub media: String,
  pub ranges: Vec<(i32, i32)>,
}

impl Ticket {
  fn write(&self, message: &mut Message, printer: &Reply) {
    let knows = |name: &str| printer.first(name).is_some();
    let offers = |name: &str, value: &str| printer.texts(name).iter().any(|item| item == value);
    message.0.push(GROUP_JOB);
    message.integer(TAG_INTEGER, "copies", self.copies.max(1));
    if self.copies > 1 && offers("multiple-document-handling-supported", COLLATED) {
      message.keywords("multiple-document-handling", &[COLLATED]);
    }
    for (name, value) in
      [("sides", &self.sides), ("print-color-mode", &self.color), ("media", &self.media)]
    {
      if offers(&format!("{name}-supported"), value) {
        message.keywords(name, &[value]);
      }
    }
    if offers("print-scaling-supported", "fit") {
      message.keywords("print-scaling", &["fit"]);
    }
    if !self.ranges.is_empty() && knows("page-ranges-supported") {
      for (index, (from, to)) in self.ranges.iter().enumerate() {
        let mut value = from.to_be_bytes().to_vec();
        value.extend(to.to_be_bytes());
        message.put(TAG_RANGE, if index == 0 { "page-ranges" } else { "" }, &value);
      }
    }
  }
}

const COLLATED: &str = "separate-documents-collated-copies";

fn printer_request(printer: &Address) -> Vec<u8> {
  let mut message = Message::new(GET_PRINTER, printer);
  message.user();
  message.keywords("requested-attributes", &["all"]);
  message.finish()
}

/// 작업을 새로 여는 요청(검사·작업 만들기·한 번에 보내기)
fn open_request(operation: u16, printer: &Address, about: &Reply, ticket: &Ticket) -> Vec<u8> {
  let mut message = Message::new(operation, printer);
  message.user();
  message.text(TAG_NAME, "job-name", &ticket.name);
  if operation != CREATE_JOB {
    message.text(TAG_MIME, "document-format", &ticket.format);
  }
  ticket.write(&mut message, about);
  message.finish()
}

fn document_request(printer: &Address, job: i32, ticket: &Ticket) -> Vec<u8> {
  let mut message = Message::new(SEND_DOCUMENT, printer);
  message.integer(TAG_INTEGER, "job-id", job);
  message.user();
  message.text(TAG_NAME, "document-name", &ticket.name);
  message.text(TAG_MIME, "document-format", &ticket.format);
  message.put(TAG_BOOLEAN, "last-document", &[1]);
  message.finish()
}

fn job_request(operation: u16, printer: &Address, job: i32) -> Vec<u8> {
  let mut message = Message::new(operation, printer);
  message.integer(TAG_INTEGER, "job-id", job);
  message.user();
  if operation == GET_JOB {
    let wanted = ["job-state", "job-state-reasons", "job-impressions-completed"];
    message.keywords("requested-attributes", &wanted);
  }
  message.finish()
}

fn jobs_request(printer: &Address, which: &str) -> Vec<u8> {
  let mut message = Message::new(GET_JOBS, printer);
  message.user();
  message.keywords("which-jobs", &[which]);
  message.keywords("requested-attributes", &["job-id", "job-name"]);
  message.finish()
}

fn reasons_request(printer: &Address) -> Vec<u8> {
  let mut message = Message::new(GET_PRINTER, printer);
  message.user();
  message.keywords("requested-attributes", &["printer-state", "printer-state-reasons"]);
  message.finish()
}

/* ── 응답 읽기 ── */

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
  Integer(i32),
  Boolean(bool),
  Range(i32, i32),
  Text(String),
}

#[derive(Clone, Debug)]
pub struct Attribute {
  group: u8,
  /// 같은 종류의 묶음이 여럿일 때(작업 목록) 몇 번째 묶음인지
  part: usize,
  pub name: String,
  pub values: Vec<Value>,
}

#[derive(Clone, Debug, Default)]
pub struct Reply {
  pub status: u16,
  pub attributes: Vec<Attribute>,
}

impl Reply {
  pub fn parse(bytes: &[u8]) -> Option<Self> {
    let mut at = 8;
    let mut reply = Self {
      status: u16::from_be_bytes(bytes.get(2..4)?.try_into().ok()?),
      attributes: Vec::new(),
    };
    let (mut group, mut part, mut depth) = (0, 0, 0);
    loop {
      let tag = *bytes.get(at)?;
      at += 1;
      if tag == GROUP_END {
        return Some(reply);
      }
      if tag < 0x10 {
        group = tag;
        part += 1;
        continue;
      }
      let name = String::from_utf8_lossy(take(bytes, &mut at)?).into_owned();
      let value = take(bytes, &mut at)?;
      // 묶음 값(용지별 여백 등)은 쓰지 않으므로 건너뛴다
      match tag {
        TAG_COLLECTION => depth += 1,
        TAG_COLLECTION_END => depth -= 1,
        _ if depth > 0 => {}
        _ => {
          if !name.is_empty() {
            reply.attributes.push(Attribute { group, part, name, values: Vec::new() });
          }
          if let (Some(attribute), Some(value)) = (reply.attributes.last_mut(), decode(tag, value)) {
            attribute.values.push(value);
          }
        }
      }
    }
  }

  pub fn values(&self, name: &str) -> &[Value] {
    let found = self.attributes.iter().find(|item| item.name == name);
    found.map(|item| item.values.as_slice()).unwrap_or(&[])
  }

  pub fn first(&self, name: &str) -> Option<&Value> {
    self.values(name).first()
  }

  pub fn texts(&self, name: &str) -> Vec<String> {
    let text = |value: &Value| match value {
      Value::Text(text) => Some(text.clone()),
      _ => None,
    };
    self.values(name).iter().filter_map(text).collect()
  }

  pub fn text(&self, name: &str) -> String {
    self.texts(name).into_iter().next().unwrap_or_default()
  }

  pub fn integers(&self, name: &str) -> Vec<i32> {
    let number = |value: &Value| match value {
      Value::Integer(number) | Value::Range(_, number) => Some(*number),
      _ => None,
    };
    self.values(name).iter().filter_map(number).collect()
  }

  pub fn integer(&self, name: &str) -> Option<i32> {
    self.integers(name).into_iter().next()
  }

  fn failed(&self) -> bool {
    self.status >= FIRST_ERROR
  }

  /// 작업 목록이 온전한가. 거부했거나 이름 없는 작업이 섞여 있으면 「없다」고 판단할 수 없다
  fn lists_jobs(&self) -> bool {
    let named = |part| self.attributes.iter().any(|item| item.part == part && item.name == "job-name");
    !self.failed() && self.attributes.iter().filter(|item| item.group == GROUP_JOB).all(|item| named(item.part))
  }

  /// 작업 목록에서 이 이름의 작업 번호
  fn job_named(&self, name: &str) -> Option<i32> {
    let wanted = Value::Text(name.to_string());
    let part = self
      .attributes
      .iter()
      .find(|item| item.group == GROUP_JOB && item.name == "job-name" && item.values.contains(&wanted))?
      .part;
    let id = self.attributes.iter().find(|item| item.part == part && item.name == "job-id")?;
    match id.values.first() {
      Some(Value::Integer(number)) => Some(*number),
      _ => None,
    }
  }
}

/// 길이(2바이트)와 그만큼의 내용
fn take<'a>(bytes: &'a [u8], at: &mut usize) -> Option<&'a [u8]> {
  let length = u16::from_be_bytes(bytes.get(*at..*at + 2)?.try_into().ok()?) as usize;
  let value = bytes.get(*at + 2..*at + 2 + length)?;
  *at += 2 + length;
  Some(value)
}

fn decode(tag: u8, bytes: &[u8]) -> Option<Value> {
  let number = |at: usize| Some(i32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?));
  match tag {
    TAG_INTEGER | TAG_ENUM => number(0).map(Value::Integer),
    TAG_BOOLEAN => bytes.first().map(|byte| Value::Boolean(*byte != 0)),
    TAG_RANGE => Some(Value::Range(number(0)?, number(4)?)),
    // 언어가 붙은 글자: 언어 길이·언어·글자 길이·글자
    0x35 | 0x36 => {
      let language = u16::from_be_bytes(bytes.get(0..2)?.try_into().ok()?) as usize;
      let text = bytes.get(4 + language..)?;
      Some(Value::Text(String::from_utf8_lossy(text).into_owned()))
    }
    0x40..=0x5f => Some(Value::Text(String::from_utf8_lossy(bytes).into_owned())),
    _ => None,
  }
}

/* ── 주소와 HTTP ── */

#[derive(Clone, Debug, PartialEq)]
pub struct Address {
  pub host: String,
  pub port: u16,
  pub path: String,
}

impl Address {
  /// `http://…`·`ipp://…` 주소와, 사람이 적은 「192.168.0.7」 같은 짧은 주소를 모두 받는다
  pub fn parse(text: &str) -> Option<Self> {
    let text = text.trim();
    let (scheme, rest) = text.split_once("://").unwrap_or(("ipp", text));
    if !matches!(scheme, "ipp" | "http") {
      return None;
    }
    let (place, path) = rest.split_once('/').unwrap_or((rest, ""));
    let (host, port) = match place.rsplit_once(':') {
      Some((host, port)) if !host.ends_with(':') => (host, port.parse().ok()?),
      _ => (place, 631),
    };
    let fits = |part: char| part.is_alphanumeric() || matches!(part, '.' | '-' | '_' | '[' | ']' | ':');
    if host.is_empty() || !host.chars().all(fits) {
      return None;
    }
    let path = if path.is_empty() { "ipp/print" } else { path };
    Some(Self { host: host.into(), port, path: format!("/{path}") })
  }

  pub fn http(&self) -> String {
    format!("http://{}:{}{}", self.host, self.port, self.path)
  }

  fn ipp(&self) -> String {
    format!("ipp://{}:{}{}", self.host, self.port, self.path)
  }

  fn connect(&self) -> io::Result<TcpStream> {
    let host = self.host.trim_matches(['[', ']']);
    let mut last = io::Error::new(io::ErrorKind::NotFound, "주소를 찾지 못함");
    for address in (host, self.port).to_socket_addrs()? {
      match TcpStream::connect_timeout(&address, CONNECT_TIMEOUT) {
        Ok(stream) => {
          stream.set_nodelay(true)?;
          return Ok(stream);
        }
        Err(error) => last = error,
      }
    }
    Err(last)
  }

  /// 문서가 없는 짧은 요청 하나. 답이 없거나 IPP 응답이 아니면 Err
  fn ask(&self, request: &[u8]) -> io::Result<Reply> {
    let stream = self.connect()?;
    stream.set_read_timeout(Some(REPLY_TIMEOUT))?;
    stream.set_write_timeout(Some(REPLY_TIMEOUT))?;
    self.post(&stream, request, None, &AtomicU64::new(0))
  }

  /// 요청 뒤에 문서를 이어 보내고 답을 읽는다. sent에는 보낸 문서 바이트 수를 적는다
  fn post(
    &self,
    mut stream: &TcpStream,
    request: &[u8],
    document: Option<(&mut File, u64)>,
    sent: &AtomicU64,
  ) -> io::Result<Reply> {
    let length = request.len() as u64 + document.as_ref().map_or(0, |(_, size)| *size);
    let head = format!(
      "POST {} HTTP/1.1\r\nHost: {}:{}\r\nContent-Type: application/ipp\r\nContent-Length: {length}\r\n\
       User-Agent: CodHans\r\nConnection: close\r\n\r\n",
      self.path, self.host, self.port
    );
    let written = (|| {
      stream.write_all(&[head.as_bytes(), request].concat())?;
      let Some((file, _)) = document else { return Ok(()) };
      let mut buffer = vec![0; 32 * 1024];
      loop {
        let count = file.read(&mut buffer)?;
        if count == 0 {
          return Ok(());
        }
        stream.write_all(&buffer[..count])?;
        sent.fetch_add(count as u64, Ordering::Relaxed);
      }
    })();
    // 받기를 거절한 프린터는 다 받기 전에 답부터 보내고 끊는다. 그 답이 있으면 그것이 결과다
    match (read_reply(stream), written) {
      (Ok(reply), _) => Ok(reply),
      (Err(_), Err(error)) | (Err(error), Ok(())) => Err(error),
    }
  }
}

fn bad(message: &str) -> io::Error {
  io::Error::new(io::ErrorKind::InvalidData, message)
}

fn read_reply(stream: &TcpStream) -> io::Result<Reply> {
  let mut reader = BufReader::new(stream);
  let line = |reader: &mut BufReader<_>| -> io::Result<String> {
    let mut text = String::new();
    match reader.read_line(&mut text)? {
      0 => Err(io::ErrorKind::UnexpectedEof.into()),
      _ => Ok(text.trim_end().to_string()),
    }
  };
  let (code, length, chunked) = loop {
    let status = line(&mut reader)?;
    let code = status.split(' ').nth(1).and_then(|code| code.parse::<u16>().ok());
    let code = code.ok_or_else(|| bad("HTTP 응답이 아님"))?;
    let (mut length, mut chunked) = (None, false);
    loop {
      let header = line(&mut reader)?.to_ascii_lowercase();
      if header.is_empty() {
        break;
      }
      if let Some(value) = header.strip_prefix("content-length:") {
        length = value.trim().parse::<u64>().ok();
      }
      chunked |= header.starts_with("transfer-encoding:") && header.contains("chunked");
    }
    if code >= 200 {
      break (code, length, chunked);
    }
  };
  if code != 200 {
    return Err(bad(&format!("HTTP {code}")));
  }
  let mut body = Vec::new();
  if chunked {
    loop {
      let size = line(&mut reader)?;
      let size = u64::from_str_radix(size.split(';').next().unwrap_or("").trim(), 16);
      let size = size.map_err(|_| bad("응답 조각 크기를 읽지 못함"))?;
      if size == 0 {
        break;
      }
      reader.by_ref().take(size).read_to_end(&mut body)?;
      line(&mut reader)?;
    }
  } else {
    reader.take(length.unwrap_or(u64::MAX)).read_to_end(&mut body)?;
  }
  Reply::parse(&body).ok_or_else(|| bad("IPP 응답이 아님"))
}

/// 프린터에 등록 정보를 묻는다. 종이는 나오지 않는다
pub fn printer_info(address: &Address) -> io::Result<Reply> {
  address.ask(&printer_request(address))
}

/// 이 설정으로 인쇄할 수 있는지 프린터에 묻는다. 종이는 나오지 않는다
pub fn validate(address: &Address, about: &Reply, ticket: &Ticket) -> io::Result<Reply> {
  address.ask(&open_request(VALIDATE_JOB, address, about, ticket))
}

/* ── 전송과 진행 추적 ── */

/// 진행 단계. 글자 그대로 화면(printcard.js)에 간다
pub mod phase {
  pub const CONNECT: &str = "connect";
  pub const SEND: &str = "send";
  pub const PRINT: &str = "print";
  /// 프린터가 완료로 답함
  pub const DONE: &str = "done";
  pub const CANCELED: &str = "canceled";
  /// 프린터가 작업을 중단함
  pub const ABORTED: &str = "aborted";
  /// 아무것도 보내지 못함
  pub const OFFLINE: &str = "offline";
  /// 그 주소에 다른 프린터가 있음
  pub const OTHER: &str = "other";
  /// 프린터가 받지 않음
  pub const REJECTED: &str = "rejected";
  /// 보내는 중에 끊겨 프린터가 받았는지 모름. detail은 프린터에 남은 작업(left_over)
  pub const UNCLEAR: &str = "unclear";
  /// 다 보냈지만 프린터의 작업 목록에서 사라져 완료를 확인하지 못함
  pub const SENT: &str = "sent";
}

#[derive(Clone, Debug, Default)]
pub struct Status {
  pub phase: &'static str,
  pub sent: u64,
  pub total: u64,
  pub job: Option<i32>,
  /// 프린터가 답한 인쇄된 쪽 수. 알려 주지 않는 프린터는 0
  pub pages: i32,
  pub reasons: Vec<String>,
  pub detail: String,
}

#[derive(Default)]
pub struct Job {
  status: Mutex<Status>,
  sent: AtomicU64,
  cancel: AtomicBool,
  /// 화면에서 진행 카드를 닫았다. 결과를 더 묻지 않는다
  left: AtomicBool,
}

impl Job {
  pub fn status(&self) -> Status {
    let mut status = self.lock().clone();
    status.sent = self.sent.load(Ordering::Relaxed);
    status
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

  fn set(&self, phase: &'static str, detail: impl Into<String>) {
    let mut status = self.lock();
    status.phase = phase;
    status.detail = detail.into();
  }

  fn canceling(&self) -> bool {
    self.cancel.load(Ordering::Relaxed)
  }

  /// 문서를 보내고 프린터가 끝났다고 답할 때까지 따라간다. 어떤 경우에도 두 번 보내지 않는다.
  /// uuid: 이 주소에 있어야 할 프린터의 고유번호. 비우면 확인하지 않는다
  pub fn run(&self, address: &Address, uuid: &str, ticket: &Ticket, path: &Path) {
    let Err((phase, detail)) = self.start(address, uuid, ticket, path) else { return };
    self.set(phase, detail);
  }

  fn start(
    &self,
    address: &Address,
    uuid: &str,
    ticket: &Ticket,
    path: &Path,
  ) -> Result<(), (&'static str, String)> {
    let offline = |error: io::Error| (phase::OFFLINE, error.to_string());
    let refused = |reply: &Reply| (phase::REJECTED, format!("{:#06x}", reply.status));

    self.set(phase::CONNECT, "");
    let mut file = File::open(path).map_err(|error| (phase::REJECTED, error.to_string()))?;
    let total = file.metadata().map_or(0, |about| about.len());
    self.lock().total = total;

    let about = printer_info(address).map_err(offline)?;
    let found = about.text("printer-uuid");
    if !uuid.is_empty() && !found.eq_ignore_ascii_case(uuid) {
      return Err((phase::OTHER, about.text("printer-make-and-model")));
    }
    let operations = about.integers("operations-supported");
    let can = |operation: u16| operations.contains(&(operation as i32));

    if can(VALIDATE_JOB) {
      let reply = validate(address, &about, ticket).map_err(offline)?;
      if reply.failed() {
        return Err(refused(&reply));
      }
    }
    if self.canceling() {
      return Err((phase::CANCELED, String::new()));
    }

    // 작업 번호를 먼저 받아 두면 전송이 끊겨도 프린터에 그 작업이 있는지 물을 수 있다
    let two_steps = can(CREATE_JOB) && can(SEND_DOCUMENT);
    let request = if two_steps {
      let reply = address
        .ask(&open_request(CREATE_JOB, address, &about, ticket))
        .map_err(offline)?;
      let number = reply.integer("job-id").filter(|_| !reply.failed());
      let number = number.ok_or_else(|| refused(&reply))?;
      self.lock().job = Some(number);
      document_request(address, number, ticket)
    } else {
      open_request(PRINT_JOB, address, &about, ticket)
    };

    let stream = address.connect().map_err(|error| {
      self.ask_cancel(address);
      offline(error)
    })?;
    self.set(phase::SEND, "");
    let result = self.send(address, &stream, &request, (&mut file, total));

    match result {
      Ok(reply) if reply.failed() && !self.canceling() => return Err(refused(&reply)),
      Ok(reply) => {
        if let Some(number) = reply.integer("job-id") {
          self.lock().job = Some(number);
        }
        self.set(phase::PRINT, "");
      }
      Err(error) if !self.canceling() => self.set(phase::UNCLEAR, error.to_string()),
      Err(_) => self.set(phase::PRINT, ""),
    }
    self.track(address, &ticket.name);
    Ok(())
  }

  /// 보내는 일은 따로 돌리고, 그사이 프린터 상태(인쇄한 쪽, 용지 없음)와 취소를 챙긴다
  fn send(
    &self,
    address: &Address,
    stream: &TcpStream,
    request: &[u8],
    (file, size): (&mut File, u64),
  ) -> io::Result<Reply> {
    std::thread::scope(|scope| {
      let (report, finished) = mpsc::channel();
      scope.spawn(move || {
        let _ = report.send(address.post(stream, request, Some((file, size)), &self.sent));
      });
      let mut moved = (0, Instant::now());
      let mut asked = false;
      loop {
        match finished.recv_timeout(POLL) {
          Ok(result) => return result,
          Err(mpsc::RecvTimeoutError::Disconnected) => return Err(io::ErrorKind::BrokenPipe.into()),
          Err(mpsc::RecvTimeoutError::Timeout) => {}
        }
        if self.canceling() && !asked {
          asked = true;
          self.ask_cancel(address);
          let _ = stream.shutdown(Shutdown::Both);
          continue;
        }
        let sent = self.sent.load(Ordering::Relaxed);
        if self.look(address).is_some() || sent != moved.0 {
          moved = (sent, Instant::now());
        } else if moved.1.elapsed() > STALLED {
          let _ = stream.shutdown(Shutdown::Both);
        }
      }
    })
  }

  /// 취소를 프린터에 알린다. 작업 번호를 모르거나 답이 없으면 None, 거절하면 false
  fn ask_cancel(&self, address: &Address) -> Option<bool> {
    let number = self.lock().job?;
    let reply = address.ask(&job_request(CANCEL_JOB, address, number)).ok()?;
    Some(!reply.failed())
  }

  /// 이름으로 작업 번호를 찾는다. 두 목록을 다 받아 그 안에 없을 때만 참(없음이 확실함)
  fn missing(&self, address: &Address, name: &str) -> bool {
    let mut complete = true;
    for which in ["not-completed", "completed"] {
      let reply = address.ask(&jobs_request(address, which)).ok();
      if let Some(number) = reply.as_ref().and_then(|reply| reply.job_named(name)) {
        self.lock().job = Some(number);
        return false;
      }
      complete &= reply.is_some_and(|reply| reply.lists_jobs());
    }
    complete
  }

  /// 작업과 프린터의 지금 상태를 물어 적는다. 돌려주는 것은 작업 상태 번호(3 대기 … 9 완료),
  /// 프린터의 작업 목록에 없으면 0, 답이 없거나 모자라면 None
  fn look(&self, address: &Address) -> Option<i32> {
    let number = self.lock().job;
    let printer = address.ask(&reasons_request(address)).ok()?;
    let mut reasons = printer.texts("printer-state-reasons");
    let mut state = 0;
    let mut pages = 0;
    if let Some(number) = number {
      let reply = address.ask(&job_request(GET_JOB, address, number)).ok()?;
      if reply.failed() && reply.status != NOT_FOUND {
        return None;
      }
      if !reply.failed() {
        state = reply.integer("job-state")?;
      }
      pages = reply.integer("job-impressions-completed").unwrap_or(0);
      reasons.extend(reply.texts("job-state-reasons"));
    }
    reasons.retain(|reason| reason != "none");
    let mut status = self.lock();
    status.reasons = reasons;
    status.pages = status.pages.max(pages);
    Some(state)
  }

  fn track(&self, address: &Address, name: &str) {
    let mut canceled = None;
    let mut missed: Option<Instant> = None;
    while !self.left.load(Ordering::Relaxed) {
      let numbered = self.lock().job.is_some();
      let missing = !numbered && self.missing(address, name);
      if self.canceling() && canceled.is_none() {
        canceled = self.ask_cancel(address);
      }
      let known = self.lock().job.is_some();
      let unclear = self.lock().phase == phase::UNCLEAR;
      let answer = self.look(address);
      let state = answer.filter(|_| known || missing);
      match state {
        Some(9) => return self.set(phase::DONE, ""),
        Some(7) => return self.set(phase::CANCELED, ""),
        Some(8) => return self.set(phase::ABORTED, ""),
        Some(5 | 6) if unclear => self.set(phase::PRINT, ""),
        // 다 받은 뒤 목록에서 지우는 프린터. 완료라고 답한 것은 아니다
        Some(0) if known && !unclear => return self.set(phase::SENT, ""),
        // 작업 번호를 받기 전에 끊고 취소했다. 프린터에 남은 것이 있는지 알 수 없다
        Some(0) if !known && self.canceling() => self.set(phase::UNCLEAR, ""),
        Some(_) => missed = None,
        None => {
          let since = *missed.get_or_insert_with(Instant::now);
          if !unclear && since.elapsed() > 4 * POLL {
            self.set(phase::UNCLEAR, "");
          }
        }
      }
      if self.lock().phase == phase::UNCLEAR {
        self.lock().detail = left_over(state, answer.is_some()).into();
      } else if canceled == Some(false) {
        self.lock().detail = "uncanceled".into();
      }
      std::thread::sleep(if unclear { 2 * POLL } else { POLL });
    }
  }
}

/// 전송 결과가 불분명할 때 화면의 「작업 확인」이 쓰는 답
fn left_over(state: Option<i32>, answered: bool) -> &'static str {
  match state {
    None if answered => "unlisted",
    None => "silent",
    Some(0) => "none",
    Some(_) => "waiting",
  }
}

#[cfg(test)]
#[path = "ipp_tests.rs"]
mod tests;
