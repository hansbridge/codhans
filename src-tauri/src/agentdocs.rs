// 코단스 — 에이전트 기록 읽기: Claude·Codex 작업 기록에서 문서를 만든·고친·보낸 순간과 그 이유,
// 사장님께 물은 질문과 답, 사장님이 직접 하신 말을 모은다 (2026-12-04, B 2026-12-05)
use memchr::memmem;
use ruzstd::decoding::StreamingDecoder;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager};

const INDEX_VERSION: u32 = 11;
/// 「새로 생긴 것」에 쓰려고 문서가 없는 턴도 이 기간만큼 화면에 보낸다
const RECENT_DAYS: i64 = 14;
/// Codex 자동 승인 검토 세션의 첫 말. 사장님 말이 아니다.
const REVIEWER_MARK: &str = "The following is the Codex agent history";
const ALWAYS_DOC: &[&str] = &["md", "markdown", "pdf", "docx", "xlsx", "pptx", "hwp", "hwpx"];
const SOMETIMES_DOC: &[&str] = &["html", "htm", "txt", "csv"];
/// 에이전트가 만들거나 열어 본 그림. 확인용 촬영본은 임시 폴더에 많아서 그 폴더도 받는다
const IMAGE_EXT: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "bmp", "svg"];
/// 기록 줄 안에 든 촬영본(파일 없음)의 주소 머리: shot:<기록 파일>|<줄 위치>|<몇째 그림>|<이름>
pub(crate) const SHOT: &str = "shot:";
const SKIP_PARTS: &[&str] = &[
  "\\node_modules\\",
  "\\.git\\",
  "\\dist\\",
  "\\target\\",
  "\\.claude\\projects\\",
  "\\.codex\\",
  "\\.playwright-mcp\\",
  "\\.tmp\\",
];

const SUBAGENT_FALLBACK: &str = "하위 작업";

static SCANNING: AtomicBool = AtomicBool::new(false);

/* ── 저장 모양 ── */

#[derive(Serialize, Deserialize, Default)]
struct Index {
  version: u32,
  sources: HashMap<String, Source>,
  sessions: HashMap<String, Session>,
  turns: HashMap<String, Turn>,
  events: Vec<Event>,
  questions: Vec<Question>,
  said: Vec<Said>,
  /// 기록 속에서 찾은 부모 연결(codex exec·codex 플러그인 외주, 맞춰 찾은 Codex→Claude).
  /// 기록은 늘어난 부분만 읽어 지난 부분을 다시 보지 않으므로 남겨 둔다.
  #[serde(default)]
  links: HashMap<String, Link>,
  /// 이번 읽기에서 찾은 Codex의 claude -p 실행. 읽기를 마치면 짝을 맞추고 버린다.
  #[serde(skip)]
  calls: Vec<Call>,
}

#[derive(Serialize, Deserialize, Clone)]
struct Link {
  parent: String,
  link: String,
}

struct Call {
  session: String,
  /// 명령을 시작한 때(1970년부터 센 초)
  start: i64,
  cwd: String,
  command: String,
}

/// 기록 파일 하나를 어디까지 읽었는지와, 이어 읽을 때 필요한 상태
#[derive(Serialize, Deserialize, Default, Clone)]
struct Source {
  size: u64,
  offset: u64,
  session: String,
  turn: u32,
  turn_has_events: bool,
  turn_recap_set: bool,
  last_text: String,
  last_long: String,
  delegated: bool,
  /// Codex 자동 승인 검토 세션
  reviewer: bool,
  pending: HashMap<String, String>,
  /// 아직 답이 없는 이 기록의 마지막 질문(턴 키)
  asking: String,
  /// 결과를 기다리는 codex 명령의 도구 호출 번호
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  codex_runs: Vec<String>,
  /// 최근 MCP 도구 호출(번호, 이름) — 결과로 온 촬영본에 이름을 붙인다
  #[serde(default, skip_serializing_if = "Vec::is_empty")]
  mcp_calls: Vec<(String, String)>,
}

#[derive(Serialize, Deserialize, Default, Clone)]
struct Session {
  agent: String,
  title: String,
  cwd: String,
  started: String,
  /// 이 세션을 띄운 세션의 키(Claude는 UUID, Codex는 codex:<id>)
  #[serde(default, skip_serializing_if = "Option::is_none")]
  parent: Option<String>,
  /// sub(하위 에이전트) · outsource(다른 에이전트에 맡김) · guess(폴더·시각·첫 말로 맞춰 찾음) · review(Codex 자동 승인 검토)
  #[serde(default, skip_serializing_if = "Option::is_none")]
  link: Option<String>,
  /// 기록의 마지막 줄 시각
  #[serde(default, skip_serializing_if = "Option::is_none")]
  last: Option<String>,
  /// 세션을 연 프로그램(Claude entrypoint, Codex originator)
  #[serde(default, skip_serializing_if = "Option::is_none")]
  origin: Option<String>,
  /// 기록 파일이 하나도 남지 않은 세션(Claude 앱에서 지웠거나 정리됨).
  /// 문서 내력은 그대로 두고 세션 목록에서만 뺀다.
  #[serde(default, skip_serializing_if = "std::ops::Not::not")]
  gone: bool,
}

#[derive(Serialize, Deserialize, Default, Clone)]
struct Turn {
  #[serde(default)]
  session: String,
  reason: String,
  from: String,
  time: String,
  recap: String,
  /// 마무리 요약(wrap_up·Codex 마지막 보고)에서 온 것이면 true, 마지막 답변으로 대신했으면 false
  official: bool,
  /// 이 턴에서 마지막으로 무언가 한 때
  #[serde(default)]
  ended: String,
}

/// 에이전트가 마무리 상자(또는 Codex 마지막 보고)로 사장님께 물은 것
#[derive(Serialize, Deserialize, Clone)]
struct Question {
  turn: String,
  session: String,
  time: String,
  ask: String,
  /// 그 세션에서 사장님이 다시 말씀하신 때. 비어 있으면 아직 답을 기다림
  answered: String,
  answer: String,
}

/// 사장님이 직접 치신 말
#[derive(Serialize, Deserialize, Clone)]
struct Said {
  turn: String,
  session: String,
  time: String,
  text: String,
  /// 이 말이 답한 질문
  reply_to: String,
}

#[derive(Serialize, Deserialize, Clone)]
struct Event {
  path: String,
  action: String,
  time: String,
  session: String,
  turn: String,
  /// 문서를 쓰기 직전 에이전트가 남긴 말
  note: String,
}

/* ── 화면으로 보내는 모양 ── */

#[derive(Serialize)]
pub struct Output {
  docs: Vec<DocOut>,
  sessions: HashMap<String, Session>,
  turns: HashMap<String, Turn>,
  questions: Vec<Question>,
  said: Vec<Said>,
  scanned_at: u64,
}

#[derive(Serialize)]
struct DocOut {
  path: String,
  name: String,
  kind: &'static str,
  project: String,
  exists: bool,
  link: bool,
  events: Vec<EventOut>,
}

#[derive(Serialize)]
struct EventOut {
  action: String,
  time: String,
  session: String,
  turn: String,
  note: String,
}

#[derive(Serialize, Clone)]
struct Progress {
  done: u64,
  total: u64,
}

/* ── 낮은 우선순위 ── */

#[link(name = "kernel32")]
extern "system" {
  fn GetCurrentThread() -> isize;
  fn SetThreadPriority(thread: isize, priority: i32) -> i32;
  fn SetFileInformationByHandle(file: isize, class: i32, info: *const u32, size: u32) -> i32;
}

const THREAD_PRIORITY_LOWEST: i32 = -2;
const FILE_IO_PRIORITY_HINT_INFO: i32 = 12;
const IO_PRIORITY_LOW: u32 = 1;

/// CPU는 다른 프로그램이 먼저 쓰게 한다. 윈도우 백그라운드 모드는 디스크를 「매우 낮음」으로 내려
/// 디스크가 계속 바쁜 PC에서는 1초에 한두 번만 읽게 되어(12-05 시험: 6분 동안 0MB) 쓰지 않는다.
struct Background;

impl Background {
  fn begin() -> Self {
    unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_LOWEST) };
    Background
  }
}

impl Drop for Background {
  fn drop(&mut self) {
    unsafe { SetThreadPriority(GetCurrentThread(), 0) };
  }
}

/// 기록 파일 읽기는 디스크 순서 「낮음」으로(다른 프로그램 읽기가 먼저, 그래도 멈추지는 않음)
fn low_io(file: &fs::File) {
  use std::os::windows::io::AsRawHandle;
  let hint = IO_PRIORITY_LOW;
  unsafe {
    SetFileInformationByHandle(file.as_raw_handle() as isize, FILE_IO_PRIORITY_HINT_INFO, &hint, 4)
  };
}

/* ── 글 다듬기 ── */

fn text_of(value: &Value, key: &str) -> String {
  value
    .get(key)
    .and_then(Value::as_str)
    .unwrap_or_default()
    .to_string()
}

fn clip(text: &str, limit: usize) -> String {
  let mut out = String::new();
  let mut space = false;
  for ch in text.chars() {
    if ch.is_whitespace() {
      space = !out.is_empty();
      continue;
    }
    if space {
      out.push(' ');
      space = false;
    }
    out.push(ch);
    if out.chars().count() >= limit {
      out.push('…');
      break;
    }
  }
  out
}

/// 시스템이 덧붙인 태그 묶음과 붙여 넣은 긴 글을 걷어 내고 사람이 쓴 말만 남긴다.
/// 사장님 글에 섞인 HTML 태그(<b>, <div> 등)는 그대로 둔다.
fn human_words(text: &str) -> String {
  const DROP: &[&str] = &[
    "system-reminder",
    "local-command-stdout",
    "local-command-stderr",
    "command-message",
    "command-args",
    "ide_selection",
    "ide_opened_file",
    "environment_context",
    "user_instructions",
    "INSTRUCTIONS",
    "task-notification",
    "side-sessions-event",
  ];
  const UNWRAP: &[&str] = &["task", "command-name", "agent-message", "cross-session-message"];

  let mut out = String::new();
  let mut rest = text;
  while let Some(start) = rest.find('<') {
    out.push_str(&rest[..start]);
    let tail = &rest[start..];
    let name: String = tail[1..]
      .chars()
      .take_while(|ch| ch.is_ascii_alphanumeric() || *ch == '-' || *ch == '_')
      .collect();
    let known = name == "pasted_content" || DROP.contains(&name.as_str()) || UNWRAP.contains(&name.as_str());
    // 닫는 표시에 번호가 붙기도 한다: </pasted_content id="02c5">
    let close = [format!("</{name}>"), format!("</{name} ")]
      .iter()
      .filter_map(|mark| tail.find(mark.as_str()))
      .min()
      .and_then(|end| tail[end..].find('>').map(|stop| (end, end + stop + 1)));

    match (known, close, tail.find('>')) {
      (true, Some((end, after)), Some(open_end)) if open_end < end => {
        if name == "pasted_content" {
          out.push_str(" [붙여 넣은 글] ");
        } else if UNWRAP.contains(&name.as_str()) {
          out.push_str(&tail[open_end + 1..end]);
        }
        rest = &tail[after..];
      }
      _ => {
        out.push('<');
        rest = &tail[1..];
      }
    }
  }
  out.push_str(rest);
  out
}

fn content_text(content: &Value) -> String {
  match content {
    Value::String(text) => text.clone(),
    Value::Array(items) => items
      .iter()
      .filter_map(|item| item.get("text").and_then(Value::as_str))
      .collect::<Vec<_>>()
      .join("\n"),
    _ => String::new(),
  }
}

/// Codex가 일을 끝내며 남긴 마지막 보고에서 끝부분의 물음 한 줄을 찾는다.
fn closing_question(message: &str) -> Option<String> {
  message
    .lines()
    .map(str::trim)
    .filter(|line| !line.is_empty())
    .rev()
    .take(4)
    .find(|line| line.contains('?') || line.contains('？'))
    .map(|line| {
      line
        .trim_start_matches(|ch: char| matches!(ch, '-' | '*' | '#' | '>' | ' '))
        .replace("**", "")
    })
}

/// 지금으로부터 며칠 전 날짜를 기록과 같은 모양(2026-12-04T…)의 앞부분으로
fn iso_days_ago(days: i64) -> String {
  let now = std::time::SystemTime::now()
    .duration_since(std::time::UNIX_EPOCH)
    .map(|duration| duration.as_secs() as i64)
    .unwrap_or(0);
  let (year, month, day) = crate::agentlive::civil_from_days(now / 86_400 - days);
  format!("{year:04}-{month:02}-{day:02}")
}

/// 기록 시각(2026-12-08T07:52:38.618Z)을 1970년부터 센 초로
fn secs_of(time: &str) -> Option<i64> {
  let num = |range: std::ops::Range<usize>| time.get(range)?.parse::<i64>().ok();
  let (year, month, day) = (num(0..4)?, num(5..7)?, num(8..10)?);
  let (hour, minute, second) = (num(11..13)?, num(14..16)?, num(17..19)?);
  // 히넌트의 역계산(연·월·일 → 1970-01-01부터 센 날 수)
  let year = if month <= 2 { year - 1 } else { year };
  let era = year.div_euclid(400);
  let yoe = year - era * 400;
  let doy = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
  let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
  Some(days * 86_400 + hour * 3600 + minute * 60 + second)
}

/// 줄의 기록 시각. 내용 속 글의 따옴표는 \"로 바뀌어 있어 걸리지 않는다.
fn line_time(line: &[u8]) -> Option<&str> {
  const MARK: &[u8] = b"\"timestamp\":\"";
  let start = memmem::find(line, MARK)? + MARK.len();
  let end = start + memchr::memchr(b'"', line.get(start..)?)?;
  let time = std::str::from_utf8(&line[start..end]).ok()?;
  (time.len() >= 19 && time.starts_with("20")).then_some(time)
}

/// file:///C:/a%20b 모양의 폴더를 C:\a b로
pub(crate) fn file_url_path(url: &str) -> String {
  let Some(rest) = url.strip_prefix("file:///") else {
    return url.to_string();
  };
  let bytes = rest.as_bytes();
  let mut out = Vec::with_capacity(bytes.len());
  let mut at = 0;
  while at < bytes.len() {
    let escaped = (bytes[at] == b'%')
      .then(|| rest.get(at + 1..at + 3))
      .flatten()
      .and_then(|hex| u8::from_str_radix(hex, 16).ok());
    match escaped {
      Some(byte) => {
        out.push(byte);
        at += 3;
      }
      None => {
        out.push(if bytes[at] == b'/' { b'\\' } else { bytes[at] });
        at += 1;
      }
    }
  }
  String::from_utf8_lossy(&out).into_owned()
}

/// codex exec 머리글(OpenAI Codex v… 아래 session id: …)의 스레드 번호
fn codex_session_id(text: &str) -> Option<String> {
  let head = &text[text.find("OpenAI Codex v")?..];
  let id = head
    .lines()
    .find_map(|line| line.trim().strip_prefix("session id:"))?
    .trim();
  let valid = id.len() == 36 && id.chars().all(|ch| ch.is_ascii_hexdigit() || ch == '-');
  valid.then(|| id.to_string())
}

/// 명령에 claude 실행과 -p(--print)가 함께 있는가
fn runs_claude_print(command: &str) -> bool {
  let words: Vec<&str> = command
    .split(|ch: char| ch.is_whitespace() || matches!(ch, '"' | '\'' | '`' | ';' | '|' | '&' | '(' | ')'))
    .filter(|word| !word.is_empty())
    .collect();
  let claude = words.iter().any(|word| {
    let name = word.rsplit(['\\', '/']).next().unwrap_or(word).to_lowercase();
    matches!(name.as_str(), "claude" | "claude.exe" | "claude.cmd")
  });
  claude && words.iter().any(|word| *word == "-p" || *word == "--print")
}

/* ── 문서 고르기·분류 ── */

fn normalize(raw: &str, cwd: &str) -> String {
  let trimmed = raw.trim().trim_matches(|ch| ch == '"' || ch == '\'');
  let path = trimmed.replace('/', "\\");
  let absolute = path.len() > 2 && path.as_bytes()[1] == b':' || path.starts_with("\\\\");
  if absolute || cwd.is_empty() {
    path
  } else {
    format!(
      "{}\\{}",
      cwd.trim_end_matches('\\'),
      path.trim_start_matches(".\\")
    )
  }
}

fn is_image(path: &str) -> bool {
  let lower = path.to_lowercase();
  IMAGE_EXT.contains(&lower.rsplit('.').next().unwrap_or(""))
}

fn is_doc(path: &str, sent: bool) -> bool {
  let lower = path.to_lowercase();
  if is_image(path) {
    return !SKIP_PARTS
      .iter()
      .filter(|part| !part.contains("playwright") && !part.contains("tmp"))
      .any(|part| lower.contains(part));
  }
  if SKIP_PARTS.iter().any(|part| lower.contains(part)) {
    return false;
  }
  if lower.contains("\\appdata\\local\\temp\\") && !sent {
    return false;
  }
  let ext = lower.rsplit('.').next().unwrap_or("");
  if ALWAYS_DOC.contains(&ext) {
    return true;
  }
  if !SOMETIMES_DOC.contains(&ext) {
    return false;
  }
  let name = path.rsplit('\\').next().unwrap_or(path);
  let hangul = name.chars().any(|ch| ('가'..='힣').contains(&ch));
  let folder = ["\\docs\\", "\\handoff\\", "\\report", "\\보고"]
    .iter()
    .any(|part| lower.contains(part));
  sent || hangul || folder
}

fn shot_label(tool: &str) -> &'static str {
  let lower = tool.to_lowercase();
  if ["browser", "playwright", "chrome", "preview"].iter().any(|word| lower.contains(word)) {
    "브라우저 스크린샷"
  } else if lower.contains("computer") {
    "화면 스크린샷"
  } else {
    "도구 스크린샷"
  }
}

fn kind_of(name: &str) -> &'static str {
  let lower = name.to_lowercase();
  // 앞에 있는 종류가 먼저 걸린다
  const RULES: &[(&str, &str)] = &[
    ("결정·요청", "요청서 결정요청 승인 request decision keep"),
    (
      "정본·규약",
      "정본 대장 규약 원칙 claude.md agents.md skill.md governance 표준",
    ),
    (
      "인계·진행",
      "handoff 핸드오프 인계 일지 진행 progress status todo",
    ),
    ("보고", "보고 결과 report 리포트 점검 검수 review audit 회신"),
    ("조사", "조사 리서치 research 분석 비교 정보뱅크"),
    ("기획·설계", "설계 사양 spec 기획 plan 계획 로드맵 구상"),
    ("제안·견적", "제안 견적 proposal quote 포트폴리오"),
    (
      "설명서",
      "설명서 매뉴얼 manual guide 가이드 안내 readme glossary 용어 map 지도",
    ),
  ];
  RULES
    .iter()
    .find(|(_, words)| words.split(' ').any(|word| lower.contains(word)))
    .map(|(kind, _)| *kind)
    .unwrap_or("기타")
}

/// 문서가 들어 있는 저장소(.git이 있는 폴더) 이름. 없으면 드라이브 아래 첫 폴더.
fn project_of(path: &str, home: &str, cache: &mut HashMap<String, String>) -> String {
  // 작업 사본(.claude\worktrees\이름)은 원래 저장소로 묶는다
  if let Some(at) = path.to_lowercase().find("\\.claude\\worktrees\\") {
    if let Some(name) = Path::new(&path[..at]).file_name() {
      return name.to_string_lossy().into_owned();
    }
  }
  let mut dir = Path::new(path).parent();
  let mut walked = Vec::new();
  while let Some(current) = dir {
    // 드라이브 맨 위는 기억하지 않는다. 기억하면 처음 본 폴더 이름이 그 드라이브의 모든 문서에 붙는다
    if current.parent().is_some() {
      let key = current.to_string_lossy().to_lowercase();
      if let Some(found) = cache.get(&key) {
        let found = found.clone();
        walked.into_iter().for_each(|item| {
          cache.insert(item, found.clone());
        });
        return found;
      }
      walked.push(key);
    }
    if current.join(".git").exists() {
      let name = current
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
      walked.into_iter().for_each(|item| {
        cache.insert(item, name.clone());
      });
      return name;
    }
    dir = current.parent();
  }

  let lower = path.to_lowercase();
  let fallback = if !home.is_empty() && lower.starts_with(&format!("{}\\.claude", home.to_lowercase())) {
    ".claude".to_string()
  } else {
    path.split('\\').nth(1).unwrap_or(path).to_string()
  };
  walked.into_iter().for_each(|item| {
    cache.insert(item, fallback.clone());
  });
  fallback
}

/* ── 기록 파일 목록 ── */

struct Found {
  key: String,
  path: PathBuf,
  agent: &'static str,
  session: String,
  /// 하위 에이전트 기록이면 부모 세션
  parent: Option<String>,
  subagent: Option<String>,
  compressed: bool,
}

fn jsonl_in(dir: &Path) -> Vec<PathBuf> {
  fs::read_dir(dir)
    .into_iter()
    .flatten()
    .flatten()
    .map(|item| item.path())
    .filter(|path| path.extension().is_some_and(|ext| ext == "jsonl"))
    .collect()
}

fn find_sources(home: &Path) -> Vec<Found> {
  let mut found = Vec::new();
  let projects = home.join(".claude").join("projects");

  for project in fs::read_dir(&projects).into_iter().flatten().flatten() {
    for file in jsonl_in(&project.path()) {
      let session = file
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned();
      found.push(Found {
        key: file.to_string_lossy().into_owned(),
        path: file.clone(),
        agent: "claude",
        session: session.clone(),
        parent: None,
        subagent: None,
        compressed: false,
      });

      for sub in jsonl_in(&file.with_extension("").join("subagents")) {
        let meta = fs::read_to_string(sub.with_extension("meta.json")).unwrap_or_default();
        let task = serde_json::from_str::<Value>(&meta)
          .ok()
          .and_then(|value| value.get("description").and_then(Value::as_str).map(String::from))
          .unwrap_or_else(|| SUBAGENT_FALLBACK.into());
        // 하위 에이전트는 부모 아래 따로 된 세션(부모 UUID/agent-…)으로 둔다
        let stem = sub.file_stem().unwrap_or_default().to_string_lossy().into_owned();
        found.push(Found {
          key: sub.to_string_lossy().into_owned(),
          path: sub,
          agent: "claude",
          session: format!("{session}/{stem}"),
          parent: Some(session.clone()),
          subagent: Some(task),
          compressed: false,
        });
      }
    }
  }

  let mut stack = vec![home.join(".codex").join("sessions")];
  while let Some(dir) = stack.pop() {
    for item in fs::read_dir(&dir).into_iter().flatten().flatten() {
      let path = item.path();
      if path.is_dir() {
        stack.push(path);
      } else {
        // 지난 기록은 Codex가 .jsonl.zst로 압축해 둔다. 압축 전후가 같은 기록으로 묶이게 키에서 .zst를 뗀다.
        let name = path.to_string_lossy().into_owned();
        let compressed = name.ends_with(".jsonl.zst");
        if !compressed && !name.ends_with(".jsonl") {
          continue;
        }
        found.push(Found {
          key: name.trim_end_matches(".zst").to_string(),
          path,
          agent: "codex",
          session: String::new(),
          parent: None,
          subagent: None,
          compressed,
        });
      }
    }
  }
  found
}

/// Codex 스레드 이름(앱에서 붙인 제목)
fn codex_titles(home: &Path) -> HashMap<String, String> {
  let text = fs::read_to_string(home.join(".codex").join("session_index.jsonl")).unwrap_or_default();
  text
    .lines()
    .filter_map(|line| serde_json::from_str::<Value>(line).ok())
    .filter_map(|value| {
      let id = value.get("id")?.as_str()?.to_string();
      let name = value.get("thread_name")?.as_str()?.to_string();
      Some((id, name))
    })
    .collect()
}

/* ── 한 줄씩 읽기 ── */

struct Reader<'a> {
  index: &'a mut Index,
  source_key: String,
  /// 읽는 기록 파일과 지금 줄의 시작 위치(촬영본을 나중에 다시 꺼낼 때 쓴다)
  source_path: String,
  at: u64,
  state: Source,
  agent: &'static str,
  subagent: Option<String>,
}

impl Reader<'_> {
  fn session(&mut self) -> &mut Session {
    let agent = self.agent;
    self
      .index
      .sessions
      .entry(self.state.session.clone())
      .or_insert_with(|| Session {
        agent: agent.into(),
        ..Default::default()
      })
  }

  fn turn_key(&self) -> String {
    format!("{}#{}", self.source_key, self.state.turn)
  }

  /// 마무리 요약이 없는 턴은 마지막 답변을 「한 일」로 쓴다. 턴이 이어지면 다음 읽기에서 다시 덮는다.
  fn flush_recap(&mut self) {
    if self.state.turn_has_events && !self.state.turn_recap_set && !self.state.last_text.is_empty() {
      let key = self.turn_key();
      let recap = clip(&self.state.last_text, 320);
      if let Some(turn) = self.index.turns.get_mut(&key) {
        turn.recap = recap;
      }
    }
  }

  fn close_turn(&mut self) {
    self.flush_recap();
    self.state.turn_has_events = false;
    self.state.turn_recap_set = false;
    self.state.last_text.clear();
  }

  fn new_turn(&mut self, reason: &str, from: &str, time: &str) {
    self.close_turn();
    self.state.turn += 1;
    let key = self.turn_key();
    let words = clip(&human_words(reason), 500);

    // 「시작」「ㅇㅋ 진행」처럼 짧은 답이면 앞서 길게 쓴 요청을 함께 붙여 맥락을 살린다
    let reason = if words.chars().count() < 25 && !self.state.last_long.is_empty() {
      clip(&format!("{words} ← 앞선 요청: {}", self.state.last_long), 500)
    } else {
      words.clone()
    };
    if words.chars().count() >= 25 {
      self.state.last_long = words;
    }

    self.index.turns.insert(
      key,
      Turn {
        session: self.state.session.clone(),
        reason,
        from: from.into(),
        time: time.into(),
        ..Default::default()
      },
    );
  }

  /// 사장님께 쓴 한국어 말만 「작업 메모」·「한 일」 후보로 삼는다(영어 혼잣말 제외)
  fn remember_text(&mut self, text: &str) {
    if text.trim().len() > 20 && text.chars().any(|ch| ('가'..='힣').contains(&ch)) {
      self.state.last_text = clip(text, 600);
    }
  }

  fn set_recap(&mut self, recap: &str, time: &str) {
    let key = self.turn_key();
    if let Some(turn) = self.index.turns.get_mut(&key) {
      turn.recap = clip(recap, 320);
      turn.official = true;
      turn.ended = time.into();
      self.state.turn_recap_set = true;
    }
  }

  /// 사장님께 물은 것을 남긴다. 같은 턴에 다시 물으면 마지막 질문만 둔다.
  fn ask(&mut self, ask: &str, time: &str) {
    let ask = clip(ask, 300);
    if ask.is_empty() || self.subagent.is_some() {
      return;
    }
    let turn = self.turn_key();
    self.index.questions.retain(|question| question.turn != turn);
    self.index.questions.push(Question {
      turn: turn.clone(),
      session: self.state.session.clone(),
      time: time.into(),
      ask,
      answered: String::new(),
      answer: String::new(),
    });
    self.state.asking = turn;
  }

  /// 사장님이 직접 치신 말. 기다리던 질문은 「답함」이 되고, 말은 「내가 한 말」에 남는다.
  fn owner_said(&mut self, raw: &str, time: &str) {
    let text = clip(&human_words(raw), 1200);
    let trimmed = text.trim();
    let command = trimmed.starts_with('/') && trimmed.chars().count() < 40;
    if trimmed.is_empty()
      || command
      || trimmed.starts_with("[Request interrupted")
      || trimmed.starts_with("This session is being continued")
    {
      return;
    }

    let mut reply_to = String::new();
    let asking = std::mem::take(&mut self.state.asking);
    if let Some(question) = self
      .index
      .questions
      .iter_mut()
      .rev()
      .find(|question| !asking.is_empty() && question.turn == asking)
    {
      if question.answered.is_empty() {
        question.answered = time.into();
        question.answer = clip(trimmed, 200);
        reply_to = question.ask.clone();
      }
    }

    self.index.said.push(Said {
      turn: self.turn_key(),
      session: self.state.session.clone(),
      time: time.into(),
      text: trimmed.to_string(),
      reply_to,
    });
  }

  fn record(&mut self, raw_path: &str, action: &str, time: &str) {
    let cwd = self
      .index
      .sessions
      .get(&self.state.session)
      .map(|s| s.cwd.clone())
      .unwrap_or_default();
    let link = raw_path.starts_with("http") || raw_path.starts_with(SHOT);
    let path = if link {
      raw_path.to_string()
    } else {
      normalize(raw_path, &cwd)
    };
    if !link && !is_doc(&path, action == "보냄" || action == "봄") {
      return;
    }

    if self.state.turn == 0 {
      let reason = self.subagent.clone().unwrap_or_default();
      let from = if self.subagent.is_some() {
        "하위 에이전트"
      } else {
        ""
      };
      self.new_turn(&reason, from, time);
    }
    let turn = self.turn_key();
    let note = clip(&self.state.last_text, 220);
    let duplicate = self
      .index
      .events
      .iter_mut()
      .rev()
      .take(40)
      .find(|event| event.turn == turn && event.action == action && event.path.eq_ignore_ascii_case(&path));
    match duplicate {
      Some(event) => {
        event.time = time.into();
        event.note = note;
      }
      None => self.index.events.push(Event {
        path,
        action: action.into(),
        time: time.into(),
        session: self.state.session.clone(),
        turn: turn.clone(),
        note,
      }),
    }
    self.state.turn_has_events = true;
    if let Some(current) = self.index.turns.get_mut(&turn) {
      current.ended = time.into();
    }
  }

  fn claude_line(&mut self, line: &[u8]) {
    let has = |needle: &str| memmem::find(line, needle.as_bytes()).is_some();

    if has("\"type\":\"custom-title\"") {
      if let Ok(value) = serde_json::from_slice::<Value>(line) {
        if let Some(title) = value.get("customTitle").and_then(Value::as_str) {
          if self.subagent.is_none() {
            self.session().title = title.into();
          }
        }
      }
      return;
    }

    if has("\"type\":\"user\"") {
      // 코단스 대화 칸에서 보낸 말은 origin이 없고 entrypoint로 알아본다
      let human = has("\"origin\":{\"kind\":\"human\"")
        || (has("\"entrypoint\":\"hanseditor\"") && has("\"promptSource\":\"sdk\"") && !has("\"tool_use_id\""));
      let peer = has("\"origin\":{\"kind\":\"peer\"");
      let waiting = !self.state.pending.is_empty() || !self.state.codex_runs.is_empty();
      let answer = waiting && has("\"tool_use_id\"");
      // Read로 연 그림은 결과가 {"type":"image"}, MCP 촬영 도구는 결과가 배열로 온다
      let shot = has("\"toolUseResult\":[") && has("\"type\":\"image\"");
      if !(human || peer || answer || shot) {
        return;
      }
      let Ok(value) = serde_json::from_slice::<Value>(line) else {
        return;
      };
      let time = text_of(&value, "timestamp");
      self.note_cwd(&value, &time);

      if human || peer {
        let mut text = content_text(&value["message"]["content"]);
        // 하위 에이전트가 결과를 돌려준 메시지는 요청이 아니라서 턴을 나누지 않는다
        if peer && text.contains("[Subagent hand-back]") {
          return;
        }
        let from = if human {
          "나".to_string()
        } else {
          // 보낸 세션 이름을 붙이고, 앞뒤의 영어 안내문은 걷어 낸다
          let sender = text
            .split_once("from-name=\"")
            .and_then(|(_, rest)| rest.split_once('"'))
            .map(|(name, _)| format!("다른 세션 · {name}"));
          if let Some(at) = text.find("This came from another Claude session") {
            text.truncate(at);
          }
          text = text.replace("Another Claude session sent a message:", "");
          sender.unwrap_or_else(|| "다른 세션".into())
        };
        if self.subagent.is_none() && !text.trim().is_empty() {
          self.new_turn(&text, &from, &time);
          if human {
            // 제목을 붙이지 않은 세션은 첫 말로 대신한다(나중에 제목을 붙이면 그것으로 바뀜)
            if self.session().title.is_empty() {
              let first = clip(&human_words(&text), 60);
              self.session().title = first;
            }
            self.owner_said(&text, &time);
          }
        }
      } else {
        self.artifact_links(&value, &time);
        self.codex_outsource(&value);
        if shot {
          self.shots(&value, &time);
        }
      }
      return;
    }

    if !has("\"type\":\"assistant\"") {
      return;
    }
    let tools = has("\"tool_use\"");
    if !tools && !has("\"type\":\"text\"") {
      return;
    }
    let Ok(value) = serde_json::from_slice::<Value>(line) else {
      return;
    };
    let time = text_of(&value, "timestamp");
    self.note_cwd(&value, &time);

    let Some(items) = value["message"]["content"].as_array() else {
      return;
    };
    for item in items {
      match item.get("type").and_then(Value::as_str) {
        Some("text") => {
          self.remember_text(&text_of(item, "text"));
        }
        Some("tool_use") => self.claude_tool(item, &time),
        _ => {}
      }
    }
  }

  fn note_cwd(&mut self, value: &Value, time: &str) {
    let cwd = text_of(value, "cwd");
    let session = self.session();
    if session.started.is_empty() {
      session.started = time.into();
    }
    if session.cwd.is_empty() && !cwd.is_empty() {
      session.cwd = cwd;
    }
    if session.origin.is_none() {
      session.origin = value.get("entrypoint").and_then(Value::as_str).map(String::from);
    }
  }

  fn claude_tool(&mut self, item: &Value, time: &str) {
    let name = item.get("name").and_then(Value::as_str).unwrap_or_default();
    let input = &item["input"];
    let file = input
      .get("file_path")
      .or_else(|| input.get("notebook_path"))
      .and_then(Value::as_str);

    match name {
      "Write" => {
        if let Some(path) = file {
          self.record(path, "씀", time);
        }
      }
      "Read" => {
        if let Some(path) = file.filter(|path| is_image(path)) {
          self.record(path, "봄", time);
        }
      }
      "Edit" | "MultiEdit" | "NotebookEdit" => {
        if let Some(path) = file {
          self.record(path, "고침", time);
        }
      }
      "SendUserFile" => {
        for path in input["files"]
          .as_array()
          .into_iter()
          .flatten()
          .filter_map(Value::as_str)
        {
          self.record(path, "보냄", time);
        }
      }
      "mcp__ccd_turn__wrap_up" => {
        if let Some(recap) = input.get("recap").and_then(Value::as_str) {
          self.set_recap(recap, time);
        }
        if let Some(ask) = input.get("ask").and_then(Value::as_str) {
          self.ask(ask, time);
        }
      }
      "Bash" | "PowerShell" => {
        let command = input.get("command").and_then(Value::as_str).unwrap_or_default();
        let id = item.get("id").and_then(Value::as_str);
        if let Some(id) = id.filter(|_| command.contains("codex")) {
          self.state.codex_runs.push(id.into());
          // 결과가 끝내 오지 않은 호출(멈춤·배경 실행)이 쌓이지 않게
          if self.state.codex_runs.len() > 20 {
            self.state.codex_runs.remove(0);
          }
        }
      }
      _ if name.starts_with("mcp__claude-artifacts__publish") => {
        let title = input.get("title").and_then(Value::as_str).unwrap_or("아티팩트");
        if let Some(id) = item.get("id").and_then(Value::as_str) {
          self.state.pending.insert(id.into(), title.into());
        }
      }
      _ if name.starts_with("mcp__") => {
        if let Some(id) = item.get("id").and_then(Value::as_str) {
          self.state.mcp_calls.push((id.into(), name.into()));
          if self.state.mcp_calls.len() > 30 {
            self.state.mcp_calls.remove(0);
          }
        }
      }
      _ => {}
    }
  }

  /// MCP 도구가 돌려준 촬영본을 「촬영」으로 남긴다. 그림은 기록 줄 안에 그대로 있다.
  fn shots(&mut self, value: &Value, time: &str) {
    let Some(items) = value["message"]["content"].as_array() else {
      return;
    };
    let mut nth = 0;
    let mut found = Vec::new();
    for item in items {
      let id = item.get("tool_use_id").and_then(Value::as_str).unwrap_or_default();
      let tool = self
        .state
        .mcp_calls
        .iter()
        .find(|(call, _)| call == id)
        .map(|(_, name)| name.clone())
        .unwrap_or_default();
      for part in item["content"].as_array().into_iter().flatten() {
        if part.get("type").and_then(Value::as_str) == Some("image") {
          found.push(format!(
            "{SHOT}{}|{}|{nth}|{}",
            self.source_path,
            self.at,
            shot_label(&tool)
          ));
          nth += 1;
        }
      }
    }
    for path in found {
      self.record(&path, "촬영", time);
    }
  }

  /// 아티팩트 게시 결과에서 주소를 찾아 「올림」으로 남긴다.
  fn artifact_links(&mut self, value: &Value, time: &str) {
    let Some(items) = value["message"]["content"].as_array() else {
      return;
    };
    for item in items {
      let Some(id) = item.get("tool_use_id").and_then(Value::as_str) else {
        continue;
      };
      let Some(title) = self.state.pending.remove(id) else {
        continue;
      };
      let text = content_text(&item["content"]);
      let url = text
        .split(|ch: char| ch.is_whitespace() || ch == '"' || ch == ',' || ch == ')')
        .find(|word| word.starts_with("https://claude.ai/"));
      if let Some(url) = url {
        self.record(&format!("{url}#{title}"), "올림", time);
      }
    }
  }

  /// codex exec로 바로 맡긴 일: 명령 결과 머리글의 session id가 그 Codex 세션이다
  fn codex_outsource(&mut self, value: &Value) {
    let Some(items) = value["message"]["content"].as_array() else {
      return;
    };
    for item in items {
      let Some(id) = item.get("tool_use_id").and_then(Value::as_str) else {
        continue;
      };
      let Some(at) = self.state.codex_runs.iter().position(|run| run == id) else {
        continue;
      };
      self.state.codex_runs.remove(at);
      let Some(thread) = codex_session_id(&content_text(&item["content"])) else {
        continue;
      };
      // 갈라 만든 세션(fork)에는 이 결과가 그대로 복사된다. 먼저 시작한 원래 세션을 부모로 둔다.
      let key = format!("codex:{thread}");
      let started = |session: &str| self.index.sessions.get(session).map(|s| s.started.clone());
      let mine = started(&self.state.session);
      let kept = self.index.links.get(&key).and_then(|old| started(&old.parent));
      if kept.is_some_and(|kept| Some(kept) <= mine) {
        continue;
      }
      let link = Link {
        parent: self.state.session.clone(),
        link: "outsource".into(),
      };
      self.index.links.insert(key, link);
    }
  }

  /// Codex가 claude -p로 맡긴 일. 맡은 Claude 세션은 읽기를 마친 뒤 맞춰 찾는다(connect).
  fn claude_call(&mut self, item: &Value, time: &str) {
    let command = match &item["command"] {
      Value::Array(parts) => parts.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "),
      other => other.as_str().unwrap_or_default().to_string(),
    };
    let (true, Some(end)) = (runs_claude_print(&command), secs_of(time)) else {
      return;
    };
    let took = item["duration"]["secs"].as_i64().unwrap_or(0);
    let mut cwd = file_url_path(&text_of(item, "cwd"));
    if cwd.is_empty() {
      cwd = self.session().cwd.clone();
    }
    self.index.calls.push(Call {
      session: self.state.session.clone(),
      start: end - took,
      cwd,
      command: clip(&command, 4000),
    });
  }

  fn codex_line(&mut self, line: &[u8], titles: &HashMap<String, String>) {
    let has = |needle: &str| memmem::find(line, needle.as_bytes()).is_some();
    let completed = has("\"type\":\"item_completed\"");
    let meta = has("\"type\":\"session_meta\"");
    let user = completed && has("\"type\":\"UserMessage\"");
    let change = completed && has("\"type\":\"FileChange\"");
    let said = completed && has("\"type\":\"AgentMessage\"");
    let done = has("\"type\":\"task_complete\"");
    let view = completed && has("\"type\":\"ImageView\"");
    // 대충 거르고 정확한 판단은 claude_call에서
    let run = completed
      && has("\"CommandExecution\"")
      && ["claude -", "claude.exe", "claude.cmd", "claude\",\""].iter().any(|mark| has(mark));
    if !(meta || user || change || said || done || run || view) {
      return;
    }
    let Ok(value) = serde_json::from_slice::<Value>(line) else {
      return;
    };
    let time = text_of(&value, "timestamp");
    let payload = &value["payload"];

    if meta {
      let id = text_of(payload, "id");
      let origin = text_of(payload, "originator");
      self.state.session = format!("codex:{id}");
      // 사장님이 Codex 앱·VS Code에서 직접 시킨 것만 사장님 요청, 명령으로 실행된 것(codex_exec 등)은 에이전트가 맡긴 일
      self.state.delegated =
        !(origin.contains("Desktop") || origin.contains("vscode") || origin.contains("hanseditor"));
      let title = titles.get(&id).cloned().unwrap_or_default();
      let cwd = text_of(payload, "cwd");
      // 갈래(forked_from_id)는 부모가 아니다. 하위 스레드만 잇는다.
      let parent = text_of(payload, "parent_thread_id");
      let session = self.session();
      session.cwd = cwd;
      session.started = time;
      session.origin = (!origin.is_empty()).then_some(origin);
      if !parent.is_empty() {
        session.parent = Some(format!("codex:{parent}"));
        session.link = Some("sub".into());
      }
      if !title.is_empty() {
        session.title = title;
      }
      return;
    }

    let item = &payload["item"];
    if self.state.reviewer {
      return;
    }
    if user {
      let text = content_text(&item["content"]);
      if text.trim_start().starts_with(REVIEWER_MARK) {
        self.state.reviewer = true;
        self.session().link = Some("review".into());
        return;
      }
      let from = if self.state.delegated {
        "에이전트가 맡김"
      } else {
        "나"
      };
      if self.session().title.is_empty() {
        let first = clip(&human_words(&text), 60);
        self.session().title = first;
      }
      self.new_turn(&text, from, &time);
      if !self.state.delegated {
        self.owner_said(&text, &time);
      }
    } else if change {
      let Some(changes) = item["changes"].as_object() else {
        return;
      };
      for (path, detail) in changes {
        let action = match detail.get("type").and_then(Value::as_str) {
          Some("add") => "씀",
          Some("delete") => continue,
          _ => "고침",
        };
        self.record(path, action, &time);
      }
    } else if view {
      self.record(&file_url_path(&text_of(item, "path")), "봄", &time);
    } else if said {
      self.remember_text(&content_text(&item["content"]));
    } else if run {
      self.claude_call(item, &time);
    } else if done {
      let message = text_of(payload, "last_agent_message");
      if !message.is_empty() {
        self.set_recap(&message, &time);
        if !self.state.delegated {
          if let Some(ask) = closing_question(&message) {
            self.ask(&ask, &time);
          }
        }
      }
    }
  }
}

/* ── 색인 갱신 ── */

fn index_path(app: &AppHandle) -> Result<PathBuf, String> {
  // 시험용 실행은 쓰고 있는 코단스 자료 폴더에 쓰지 않는다
  let dir = if crate::workroom::isolated() {
    crate::workroom::data_dir()
  } else {
    app
      .path()
      .app_local_data_dir()
      .map_err(|error| error.to_string())?
  };
  fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
  Ok(dir.join("agent-docs-index.json"))
}

fn load_index(path: &Path) -> Index {
  fs::read(path)
    .ok()
    .and_then(|bytes| serde_json::from_slice::<Index>(&bytes).ok())
    .filter(|index| index.version == INDEX_VERSION)
    .unwrap_or_else(|| Index {
      version: INDEX_VERSION,
      ..Default::default()
    })
}

fn save_index(path: &Path, index: &Index) -> Result<(), String> {
  let temp = path.with_extension("tmp");
  let bytes = serde_json::to_vec(index).map_err(|error| error.to_string())?;
  fs::write(&temp, bytes).map_err(|error| error.to_string())?;
  fs::rename(&temp, path).map_err(|error| error.to_string())
}

/// 새로 쓰였거나 늘어난 기록 파일만 이어 읽는다.
fn update(index: &mut Index, home: &Path, progress: &mut dyn FnMut(u64, u64)) {
  let found = find_sources(home);
  let found_keys: HashSet<String> = found.iter().map(|item| item.key.clone()).collect();
  let titles = codex_titles(home);
  crate::agentlive::remember_codex_files(
    found
      .iter()
      .filter(|item| item.agent == "codex" && !item.compressed)
      .map(|item| item.path.clone())
      .collect(),
  );

  let mut work = Vec::new();
  let mut total = 0u64;
  for item in found {
    let size = fs::metadata(&item.path).map(|meta| meta.len()).unwrap_or(0);
    let known = index
      .sources
      .get(&item.key)
      .map(|source| (source.size, source.offset));
    match known {
      Some((old, _)) if old == size => continue,
      // 줄어든 기록이나 압축 파일은 이어 읽을 수 없어 처음부터 다시 읽는다
      Some((old, _)) if size < old || item.compressed => {
        let prefix = format!("{}#", item.key);
        index.events.retain(|event| !event.turn.starts_with(&prefix));
        index.questions.retain(|question| !question.turn.starts_with(&prefix));
        index.said.retain(|said| !said.turn.starts_with(&prefix));
        index.turns.retain(|key, _| !key.starts_with(&prefix));
        index.sources.remove(&item.key);
      }
      _ => {}
    }
    let offset = index
      .sources
      .get(&item.key)
      .map(|source| source.offset)
      .unwrap_or(0);
    total += size.saturating_sub(offset);
    work.push((item, size));
  }

  let mut done = 0u64;
  let mut last_emit = Instant::now();
  for (item, size) in work {
    if let (Some(parent), Some(task)) = (&item.parent, &item.subagent) {
      let session = index.sessions.entry(item.session.clone()).or_default();
      session.agent = "claude".into();
      // 설명(meta)이 없는 하위 에이전트는 맡긴 말 앞부분을 제목으로
      if task != SUBAGENT_FALLBACK {
        session.title = task.clone();
      } else if session.title.is_empty() {
        session.title = first_words(&item.path).unwrap_or_else(|| task.clone());
      }
      session.parent = Some(parent.clone());
      session.link = Some("sub".into());
    }
    if item.subagent.is_none() && item.agent == "claude" {
      let title_file = item.path.with_extension("").join("custom-title.json");
      if let Ok(text) = fs::read_to_string(title_file) {
        if let Some(title) = serde_json::from_str::<Value>(&text)
          .ok()
          .and_then(|value| value.get("customTitle").and_then(Value::as_str).map(String::from))
        {
          let session = index
            .sessions
            .entry(item.session.clone())
            .or_insert_with(|| Session {
              agent: "claude".into(),
              ..Default::default()
            });
          session.title = title;
        }
      }
    }

    let mut state = index.sources.get(&item.key).cloned().unwrap_or_else(|| Source {
      session: item.session.clone(),
      ..Default::default()
    });
    let start = state.offset;
    let Ok(mut file) = fs::File::open(&item.path) else {
      continue;
    };
    low_io(&file);
    let input: Box<dyn Read> = if item.compressed {
      match StreamingDecoder::new(file) {
        Ok(decoder) => Box::new(decoder),
        Err(_) => continue,
      }
    } else {
      if file.seek(SeekFrom::Start(start)).is_err() {
        continue;
      }
      Box::new(file)
    };
    let mut reader = BufReader::with_capacity(1 << 20, input);

    let mut parser = Reader {
      index,
      source_key: item.key.clone(),
      source_path: item.path.to_string_lossy().into_owned(),
      at: start,
      state,
      agent: item.agent,
      subagent: item.subagent.clone(),
    };
    let mut line = Vec::new();
    let mut offset = start;
    let mut latest = String::new();
    loop {
      line.clear();
      let Ok(read) = reader.read_until(b'\n', &mut line) else {
        break;
      };
      // 아직 쓰는 중인 마지막 줄은 다음에 다시 읽는다
      if read == 0 || line.last() != Some(&b'\n') {
        break;
      }
      parser.at = offset;
      offset += read as u64;
      if let Some(time) = line_time(&line).filter(|time| *time > latest.as_str()) {
        latest.clear();
        latest.push_str(time);
      }
      if item.agent == "claude" {
        parser.claude_line(&line);
      } else {
        parser.codex_line(&line, &titles);
      }

      if !item.compressed {
        done += read as u64;
      }
      if last_emit.elapsed().as_millis() > 400 {
        last_emit = Instant::now();
        progress(done, total);
      }
    }

    if item.compressed {
      done += size;
    }
    parser.flush_recap();
    state = parser.state;
    state.offset = offset;
    state.size = size;
    if state.session.is_empty() {
      state.session = format!("codex:{}", item.key);
    }
    if let Some(session) = index.sessions.get_mut(&state.session) {
      if !latest.is_empty() && session.last.as_deref().is_none_or(|last| last < latest.as_str()) {
        session.last = Some(latest);
      }
    }
    index.sources.insert(item.key, state);
  }
  mark_gone(index, &found_keys);
  connect(index, home);
}

/// 기록 파일이 하나도 남지 않은 세션에 표시한다. 파일이 돌아오면 표시를 뗀다.
fn mark_gone(index: &mut Index, found: &HashSet<String>) {
  let mut alive = HashSet::new();
  let mut dead = HashSet::new();
  for (key, source) in &index.sources {
    let set = if found.contains(key) { &mut alive } else { &mut dead };
    set.insert(source.session.clone());
  }
  for (key, session) in index.sessions.iter_mut() {
    session.gone = dead.contains(key) && !alive.contains(key);
  }
}

/// codex 플러그인 작업 기록(jobs/*.json)의 (Codex 스레드, 맡긴 Claude 세션). 작은 파일이라 매번 다 읽는다.
fn plugin_jobs(home: &Path) -> Vec<(String, String)> {
  #[derive(Deserialize)]
  #[serde(rename_all = "camelCase")]
  struct Job {
    session_id: Option<String>,
    thread_id: Option<String>,
  }
  let entries = |dir: PathBuf| {
    fs::read_dir(dir)
      .into_iter()
      .flatten()
      .flatten()
      .map(|item| item.path())
  };
  let data = home.join(".claude").join("plugins").join("data");
  entries(data)
    .flat_map(|plugin| entries(plugin.join("state")))
    .flat_map(|state| entries(state.join("jobs")))
    .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
    .filter_map(|path| serde_json::from_slice::<Job>(&fs::read(path).ok()?).ok())
    .filter_map(|job| Some((job.thread_id?, job.session_id?)))
    .collect()
}

/// Claude 기록의 첫 사용자 말 앞부분(빈칸은 한 칸으로)
fn first_words(path: &Path) -> Option<String> {
  let file = fs::File::open(path).ok()?;
  for line in BufReader::new(file).lines().take(200) {
    let line = line.ok()?;
    if !line.contains("\"type\":\"user\"") {
      continue;
    }
    let Ok(value) = serde_json::from_str::<Value>(&line) else {
      continue;
    };
    let words = clip(&human_words(&content_text(&value["message"]["content"])), 40);
    if !words.is_empty() {
      return Some(words.trim_end_matches('…').to_string());
    }
  }
  None
}

/// Codex가 claude -p로 맡긴 일의 Claude 세션: 같은 폴더, 실행 2분 안에 시작, 첫 말이 명령 안에 있음
fn guess_claude(index: &Index, call: &Call) -> Option<String> {
  let folder = call.cwd.trim_end_matches('\\');
  index
    .sessions
    .iter()
    .filter(|(key, session)| session.agent == "claude" && session.parent.is_none() && !key.contains('/'))
    .filter(|(_, session)| session.cwd.trim_end_matches('\\').eq_ignore_ascii_case(folder))
    .filter(|(_, session)| {
      secs_of(&session.started).is_some_and(|started| (call.start - 5..=call.start + 120).contains(&started))
    })
    .find(|(key, _)| {
      let file = index
        .sources
        .iter()
        .find(|(path, source)| source.session == **key && !path.contains("\\subagents\\"))
        .map(|(path, _)| PathBuf::from(path));
      file
        .and_then(|file| first_words(&file))
        .is_some_and(|words| words.chars().count() >= 8 && call.command.contains(&words))
    })
    .map(|(key, _)| key.clone())
}

/// 세션의 부모를 잇는다. 하위 에이전트·하위 스레드(sub)는 기록 자체가 부모를 말하므로 덮지 않는다.
fn connect(index: &mut Index, home: &Path) {
  for (thread, claude) in plugin_jobs(home) {
    index.links.entry(format!("codex:{thread}")).or_insert(Link {
      parent: claude,
      link: "outsource".into(),
    });
  }
  for call in std::mem::take(&mut index.calls) {
    if let Some(found) = guess_claude(index, &call) {
      index.links.entry(found).or_insert(Link {
        parent: call.session,
        link: "guess".into(),
      });
    }
  }
  for (child, link) in &index.links {
    if let Some(session) = index.sessions.get_mut(child) {
      if session.link.as_deref() != Some("sub") {
        session.parent = Some(link.parent.clone());
        session.link = Some(link.link.clone());
      }
    }
  }
}

fn build_output(index: &Index, home: &str, unlinks: &[String]) -> Output {
  let mut grouped: HashMap<String, DocOut> = HashMap::new();
  let mut projects = HashMap::new();

  for event in &index.events {
    let shot = event.path.strip_prefix(SHOT);
    let link = event.path.starts_with("http");
    // 아티팩트는 주소 뒤에 제목을 붙여 두었다. 제목 없이 다시 올린 것도 같은 문서로 묶는다.
    let (url, title) = event.path.split_once('#').unwrap_or((&event.path, "아티팩트"));
    let key = if link { url } else { &event.path }.to_lowercase();
    let doc = grouped.entry(key).or_insert_with(|| {
      let (path, name) = if let Some(shot) = shot {
        (event.path.clone(), shot.rsplit('|').next().unwrap_or("촬영").to_string())
      } else if link {
        (url.to_string(), title.to_string())
      } else {
        let name = event.path.rsplit('\\').next().unwrap_or(&event.path).to_string();
        (event.path.clone(), name)
      };
      let project = if link || shot.is_some() {
        let cwd = index
          .sessions
          .get(&event.session)
          .map(|s| s.cwd.clone())
          .unwrap_or_default();
        Path::new(&cwd)
          .file_name()
          .map(|n| n.to_string_lossy().into_owned())
          .unwrap_or_default()
      } else {
        project_of(&path, home, &mut projects)
      };
      let jsonl = shot.and_then(|shot| shot.split('|').next());
      DocOut {
        exists: link || Path::new(jsonl.unwrap_or(&path)).exists(),
        kind: if shot.is_some() || is_image(&path) { "이미지" } else { kind_of(&name) },
        path,
        name,
        project,
        link,
        events: Vec::new(),
      }
    });
    if link && title != "아티팩트" {
      doc.name = title.to_string();
    }
    doc.events.push(EventOut {
      action: event.action.clone(),
      time: event.time.clone(),
      session: event.session.clone(),
      turn: event.turn.clone(),
      note: event.note.clone(),
    });
  }

  let mut docs: Vec<DocOut> = grouped.into_values().collect();
  for doc in &mut docs {
    doc.events.sort_by(|a, b| a.time.cmp(&b.time));
  }
  docs.sort_by(|a, b| {
    let last = |doc: &DocOut| {
      doc
        .events
        .last()
        .map(|event| event.time.clone())
        .unwrap_or_default()
    };
    last(b).cmp(&last(a))
  });

  // 화면에 보낼 턴: 문서·질문에 걸린 것과 최근 14일 것(「새로 생긴 것」)
  let since = iso_days_ago(RECENT_DAYS);
  let used: std::collections::HashSet<&str> = docs
    .iter()
    .flat_map(|doc| doc.events.iter().map(|event| event.turn.as_str()))
    .chain(index.questions.iter().map(|question| question.turn.as_str()))
    .collect();
  let turns = index
    .turns
    .iter()
    .filter(|(key, turn)| used.contains(key.as_str()) || turn.time >= since)
    .map(|(key, turn)| (key.clone(), turn.clone()))
    .collect();

  // 갈라 만든 세션(fork)에는 앞 대화가 그대로 복사된다. 같은 때·같은 말은 한 번만.
  let mut seen = std::collections::HashSet::new();
  let mut said: Vec<Said> = index
    .said
    .iter()
    .filter(|said| seen.insert((said.time.clone(), said.text.clone())))
    .cloned()
    .collect();
  said.sort_by(|a, b| b.time.cmp(&a.time));

  let mut asked = std::collections::HashSet::new();
  let mut questions: Vec<Question> = index
    .questions
    .iter()
    .filter(|question| asked.insert((question.time.clone(), question.ask.clone())))
    .cloned()
    .collect();
  questions.sort_by(|a, b| b.time.cmp(&a.time));

  // 사람이 손으로 뗀 연결은 화면에만 떼고 색인에는 남겨 되붙일 수 있게 한다
  let mut sessions = index.sessions.clone();
  for key in unlinks {
    if let Some(session) = sessions.get_mut(key) {
      session.parent = None;
      session.link = None;
    }
  }

  Output {
    docs,
    sessions,
    turns,
    questions,
    said,
    scanned_at: std::time::SystemTime::now()
      .duration_since(std::time::UNIX_EPOCH)
      .map(|duration| duration.as_millis() as u64)
      .unwrap_or(0),
  }
}

#[tauri::command]
pub async fn agent_docs(app: AppHandle) -> Result<Output, String> {
  if SCANNING.swap(true, Ordering::SeqCst) {
    return Err("이미 기록을 읽는 중이에요".into());
  }
  let result = tauri::async_runtime::spawn_blocking(move || {
    let _low = Background::begin();
    let home = app.path().home_dir().map_err(|error| error.to_string())?;
    let file = index_path(&app)?;
    let mut index = load_index(&file);
    update(&mut index, &home, &mut |done, total| {
      let _ = app.emit("agent-docs-progress", Progress { done, total });
    });
    save_index(&file, &index)?;
    let unlinks = load_unlinks(&file.with_file_name(UNLINKS_FILE));
    Ok(build_output(&index, &home.to_string_lossy(), &unlinks))
  })
  .await
  .map_err(|error| error.to_string());
  SCANNING.store(false, Ordering::SeqCst);
  result?
}

/* ── 그림 꺼내기: 파일이면 그대로, 촬영본이면 기록 줄에서 ── */

const IMAGE_LIMIT: u64 = 20 * 1024 * 1024;

/// 「만든 것」·「문서」 칸의 작은 그림과 크게 보기에 쓴다
#[tauri::command]
pub async fn agent_image(path: String) -> Result<tauri::ipc::Response, String> {
  tauri::async_runtime::spawn_blocking(move || image_bytes(&path))
    .await
    .map_err(|err| err.to_string())?
    .map(tauri::ipc::Response::new)
}

fn image_bytes(path: &str) -> Result<Vec<u8>, String> {
  let Some(shot) = path.strip_prefix(SHOT) else {
    let size = fs::metadata(path).map_err(|_| "찾을 수 없는 이미지예요")?.len();
    if size > IMAGE_LIMIT {
      return Err("20MB가 넘는 이미지는 여기서 표시하지 않아요".into());
    }
    return fs::read(path).map_err(|err| err.to_string());
  };
  let mut parts = shot.split('|');
  let (Some(file), Some(at), Some(nth)) = (parts.next(), parts.next(), parts.next()) else {
    return Err("스크린샷 주소가 맞지 않아요".into());
  };
  let lower = file.to_lowercase();
  if !lower.contains("\\.claude\\projects\\") || !lower.ends_with(".jsonl") {
    return Err("작업 기록 밖의 스크린샷은 읽지 않아요".into());
  }
  let mut reader = BufReader::new(fs::File::open(file).map_err(|_| "작업 기록이 지워졌어요")?);
  reader
    .seek(SeekFrom::Start(at.parse().map_err(|_| "위치가 맞지 않아요")?))
    .map_err(|err| err.to_string())?;
  let mut line = Vec::new();
  reader.read_until(b'\n', &mut line).map_err(|err| err.to_string())?;
  let value: Value = serde_json::from_slice(&line).map_err(|_| "작업 기록이 바뀌었어요")?;
  let nth: usize = nth.parse().unwrap_or(0);
  let data = value["message"]["content"]
    .as_array()
    .into_iter()
    .flatten()
    // 사용자가 붙인 그림은 바로, 도구가 준 그림은 도구 결과 안에 들어 있다
    .flat_map(|item| match item["content"].as_array() {
      Some(parts) => parts.iter().collect(),
      None => vec![item],
    })
    .filter(|part| part.get("type").and_then(Value::as_str) == Some("image"))
    .nth(nth)
    .and_then(|part| part["source"]["data"].as_str())
    .ok_or("스크린샷을 찾지 못했어요")?;
  use base64::Engine;
  base64::engine::general_purpose::STANDARD
    .decode(data)
    .map_err(|err| err.to_string())
}

const UNLINKS_FILE: &str = "agentchat-unlinks.json";

fn load_unlinks(path: &Path) -> Vec<String> {
  fs::read(path)
    .ok()
    .and_then(|bytes| serde_json::from_slice(&bytes).ok())
    .unwrap_or_default()
}

/// 세션의 부모 연결을 손으로 떼거나(restore 없음) 다시 붙인다(restore: true). 뗀 세션 목록을 돌려준다.
#[tauri::command]
pub fn agent_session_unlink(app: AppHandle, session: String, restore: Option<bool>) -> Result<Vec<String>, String> {
  let path = index_path(&app)?.with_file_name(UNLINKS_FILE);
  let mut list = load_unlinks(&path);
  list.retain(|key| *key != session);
  if !restore.unwrap_or(false) {
    list.push(session);
  }
  let bytes = serde_json::to_vec(&list).map_err(|error| error.to_string())?;
  fs::write(&path, bytes).map_err(|error| error.to_string())?;
  Ok(list)
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  fn write_lines(path: &Path, lines: &[Value]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let text: String = lines.iter().map(|line| format!("{line}\n")).collect();
    fs::write(path, text).unwrap();
  }

  fn codex_meta(id: &str, time: &str, extra: Value) -> Value {
    let mut payload = json!({ "id": id, "cwd": "D:\\work", "originator": "codex_exec" });
    payload.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
    json!({ "timestamp": time, "type": "session_meta", "payload": payload })
  }

  /// 저장소가 아닌 두 폴더의 문서가 서로 다른 프로젝트로 묶인다
  #[test]
  fn project_without_repo() {
    let mut cache = HashMap::new();
    assert_eq!(project_of("Q:\\alpha\\notes\\a.md", "", &mut cache), "alpha");
    assert_eq!(project_of("Q:\\beta\\b.md", "", &mut cache), "beta");
    assert_eq!(project_of("Q:\\alpha\\c.md", "", &mut cache), "alpha");
  }

  /// 부모 잇기 다섯 갈래와 손으로 떼기를 가짜 기록으로 확인한다
  #[test]
  fn parents() {
    let home = std::env::temp_dir().join(format!("hanseditor-agentdocs-{}", std::process::id()));
    let _ = fs::remove_dir_all(&home);
    let (c1, c2) = ("11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222");
    let x = |n: u8| format!("0000000{n}-aaaa-bbbb-cccc-dddddddddddd");
    let project = home.join(".claude").join("projects").join("p");

    write_lines(
      &project.join(format!("{c1}.jsonl")),
      &[
        json!({ "type": "user", "origin": { "kind": "human" }, "entrypoint": "cli", "cwd": "D:\\work",
          "timestamp": "2026-12-08T01:00:00.000Z",
          "message": { "role": "user", "content": "부모 세션에서 처음 하는 말입니다" } }),
        json!({ "type": "assistant", "timestamp": "2026-12-08T01:00:05.000Z", "cwd": "D:\\work",
          "message": { "content": [{ "type": "tool_use", "id": "toolu_1", "name": "Bash",
            "input": { "command": "codex exec \"일 해 줘\"" } }] } }),
        json!({ "type": "user", "timestamp": "2026-12-08T01:09:00.000Z", "cwd": "D:\\work",
          "message": { "content": [{ "type": "tool_result", "tool_use_id": "toolu_1",
            "content": format!("OpenAI Codex v0.160.0\n--------\nworkdir: D:\\work\nsession id: {}\n--------\n", x(1)) }] } }),
      ],
    );
    write_lines(
      &project.join(c1).join("subagents").join("agent-a1.jsonl"),
      &[json!({ "type": "assistant", "timestamp": "2026-12-08T01:02:00.000Z", "cwd": "D:\\work",
        "message": { "content": [{ "type": "text", "text": "하위 작업을 하고 있습니다, 조금만 기다려 주세요" }] } })],
    );
    fs::write(
      project.join(c1).join("subagents").join("agent-a1.meta.json"),
      json!({ "description": "하위 조사" }).to_string(),
    )
    .unwrap();
    write_lines(
      &project.join(format!("{c2}.jsonl")),
      &[
        json!({ "type": "user", "cwd": "D:\\work", "timestamp": "2026-12-08T02:00:30.000Z",
          "message": { "role": "user", "content": "코덱스가 맡긴 일: 문서를 정리해 줘" } }),
        json!({ "type": "assistant", "cwd": "D:\\work", "timestamp": "2026-12-08T02:00:35.000Z",
          "message": { "content": [{ "type": "text", "text": "문서를 정리하겠습니다, 잠시만요 정리 중입니다" }] } }),
      ],
    );
    let jobs = home.join(".claude").join("plugins").join("data").join("codex").join("state").join("s").join("jobs");
    fs::create_dir_all(&jobs).unwrap();
    fs::write(jobs.join("task-1.json"), json!({ "sessionId": c1, "threadId": x(2) }).to_string()).unwrap();

    let day = home.join(".codex").join("sessions").join("2026").join("12").join("08");
    let rollout = |id: &str| day.join(format!("rollout-2026-12-08T10-00-00-{id}.jsonl"));
    write_lines(&rollout(&x(1)), &[codex_meta(&x(1), "2026-12-08T01:00:10.000Z", json!({}))]);
    write_lines(&rollout(&x(2)), &[codex_meta(&x(2), "2026-12-08T01:30:00.000Z", json!({}))]);
    write_lines(
      &rollout(&x(3)),
      &[codex_meta(
        &x(3),
        "2026-12-08T01:01:00.000Z",
        json!({ "parent_thread_id": x(1), "forked_from_id": x(2) }),
      )],
    );
    write_lines(
      &rollout(&x(4)),
      &[
        codex_meta(&x(4), "2026-12-08T01:59:00.000Z", json!({ "originator": "codex_vscode" })),
        json!({ "timestamp": "2026-12-08T02:01:20.000Z", "type": "event_msg", "payload": {
          "type": "item_completed", "item": { "type": "CommandExecution",
            "command": ["powershell.exe", "-Command", "claude -p \"코덱스가 맡긴 일: 문서를 정리해 줘\""],
            "cwd": "file:///D:/work", "duration": { "secs": 60, "nanos": 0 } } } }),
      ],
    );

    let mut index = Index {
      version: INDEX_VERSION,
      ..Default::default()
    };
    update(&mut index, &home, &mut |_, _| {});
    let parent = |key: &str| {
      let session = &index.sessions[key];
      (session.parent.clone().unwrap_or_default(), session.link.clone().unwrap_or_default())
    };
    let codex = |n: u8| format!("codex:{}", x(n));

    assert_eq!(parent(&format!("{c1}/agent-a1")), (c1.to_string(), "sub".to_string()));
    assert_eq!(index.sessions[&format!("{c1}/agent-a1")].title, "하위 조사");
    assert_eq!(parent(&codex(1)), (c1.to_string(), "outsource".to_string()));
    assert_eq!(parent(&codex(2)), (c1.to_string(), "outsource".to_string()));
    assert_eq!(parent(&codex(3)), (codex(1), "sub".to_string()));
    assert_eq!(parent(c2), (codex(4), "guess".to_string()));
    assert_eq!(parent(c1), (String::new(), String::new()));
    assert_eq!(index.sessions[c1].origin.as_deref(), Some("cli"));
    assert_eq!(index.sessions[c1].last.as_deref(), Some("2026-12-08T01:09:00.000Z"));
    assert_eq!(index.sessions[&codex(4)].origin.as_deref(), Some("codex_vscode"));

    // 부모가 없는 세션은 새 칸을 싣지 않는다
    let plain = serde_json::to_value(&index.sessions[c1]).unwrap();
    assert!(plain.get("parent").is_none() && plain.get("link").is_none());

    // 이어 읽기: 색인을 저장했다 다시 읽어도 연결이 남는다
    let bytes = serde_json::to_vec(&index).unwrap();
    let mut again: Index = serde_json::from_slice(&bytes).unwrap();
    update(&mut again, &home, &mut |_, _| {});
    assert_eq!(again.sessions[&codex(1)].parent.as_deref(), Some(c1));

    let output = build_output(&again, "", &[codex(1)]);
    assert!(output.sessions[&codex(1)].parent.is_none());
    assert_eq!(output.sessions[&codex(2)].parent.as_deref(), Some(c1));
    let _ = fs::remove_dir_all(&home);
  }

  #[test]
  fn small_parts() {
    assert_eq!(secs_of("1970-01-02T00:00:01.000Z"), Some(86_401));
    assert_eq!(secs_of("2026-12-07T13:23:15.792Z"), Some(1_796_649_795));
    assert_eq!(file_url_path("file:///D:/%ED%95%9C%EC%8A%A4/a"), "D:\\한스\\a");
    assert!(runs_claude_print("& 'C:\\npm\\claude.exe' --model haiku -p '할 일'"));
    assert!(!runs_claude_print("Get-Content C:\\Users\\me\\.claude\\x -p"));
    assert_eq!(line_time(br#"{"a":"x \"timestamp\":\"1999\"","timestamp":"2026-12-08T01:00:00Z"}"#), Some("2026-12-08T01:00:00Z"));
  }

  /// 이 PC 실제 기록을 처음부터 읽는다(읽기만). cargo test -- --ignored --nocapture
  #[test]
  #[ignore]
  fn real_records() {
    let _low = Background::begin();
    let home = PathBuf::from(std::env::var("USERPROFILE").unwrap());
    let mut index = Index {
      version: INDEX_VERSION,
      ..Default::default()
    };
    let begun = Instant::now();
    update(&mut index, &home, &mut |_, _| {});
    println!("처음 읽기 {:.1}초, 세션 {}", begun.elapsed().as_secs_f64(), index.sessions.len());
    println!("색인 크기 {}바이트", serde_json::to_vec(&index).unwrap().len());

    let target = "001004ff-2fd7-40f6-9f2e-47d98372ed98";
    let mut children: Vec<(&String, &Session)> = index
      .sessions
      .iter()
      .filter(|(_, session)| session.parent.as_deref() == Some(target))
      .collect();
    children.sort_by(|a, b| a.1.started.cmp(&b.1.started));
    println!("{target} 자식 {}개", children.len());
    for (key, session) in &children {
      println!("  {} {} {}", session.link.as_deref().unwrap_or(""), key, session.title);
    }
    let codex = "codex:01a254a3-a05a-7890-943c-85a7e03d7567";
    println!("{codex} → {}", serde_json::to_string(&index.sessions.get(codex)).unwrap());
    println!("부모 → {}", serde_json::to_string(&index.sessions.get(target)).unwrap());

    let reviewers: std::collections::HashSet<&str> = index
      .sources
      .values()
      .filter(|source| source.reviewer)
      .map(|source| source.session.as_str())
      .collect();
    let count = |agent: &str, link: &str| {
      index
        .sessions
        .iter()
        .filter(|(_, s)| s.agent == agent && s.link.as_deref() == Some(link))
        .collect::<Vec<_>>()
    };
    let codex_sub = count("codex", "sub");
    let review = codex_sub.iter().filter(|(key, _)| reviewers.contains(key.as_str())).count();
    println!("Codex 하위(parent_thread_id) {}건, 그중 자동 승인 검토 {}건", codex_sub.len(), review);
    println!("Claude 하위 에이전트 {}건", count("claude", "sub").len());
    let jobs: std::collections::HashSet<String> =
      plugin_jobs(&home).into_iter().map(|(thread, _)| format!("codex:{thread}")).collect();
    let outsource = count("codex", "outsource");
    let exec = outsource.iter().filter(|(key, _)| !jobs.contains(key.as_str())).count();
    println!(
      "Codex 외주 {}건(플러그인 작업 {}건 중 기록 있는 것 {}, codex exec {}건), 맞춰 찾음 {}건",
      outsource.len(),
      jobs.len(),
      outsource.len() - exec,
      exec,
      count("claude", "guess").len()
    );
    let orphan = index
      .sessions
      .values()
      .filter(|s| s.parent.as_ref().is_some_and(|parent| !index.sessions.contains_key(parent)))
      .count();
    println!("부모가 색인에 없는 연결 {orphan}건");

    let begun = Instant::now();
    let live = crate::agentlive::live_sessions(&home);
    println!(
      "live {:.0}ms {}",
      begun.elapsed().as_secs_f64() * 1000.0,
      serde_json::to_string(&live).unwrap()
    );
  }
}
