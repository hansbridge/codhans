// 코단스 — 에이전트와 직접 대화: Claude Code·Codex를 창 없이 띄워 표준 입출력으로 JSON 한 줄씩
// 주고받는 통로. 규약 해석은 화면(agentchat.js)이 하고, 여기서는 띄우기·쓰기·읽어 알리기·끄기만 한다 (2026-12-08)
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{LazyLock, Mutex, MutexGuard};
use tauri::image::Image;
use tauri::{AppHandle, Emitter, Manager, UserAttentionType};

use crate::live::job;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_SUSPENDED: u32 = 0x0000_0004;
/// 꺼질 때 화면에 함께 알릴 오류 출력 줄 수
const STDERR_TAIL: usize = 20;

struct Chat {
  pid: u32,
  stdin: ChildStdin,
  job: isize,
}

static CHATS: LazyLock<Mutex<HashMap<String, Chat>>> = LazyLock::new(Default::default);

fn chats() -> MutexGuard<'static, HashMap<String, Chat>> {
  CHATS.lock().unwrap_or_else(|poison| poison.into_inner())
}

/* ── 실행 파일 찾기 ── */

fn appdata() -> PathBuf {
  std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_default()
}

fn on_path(name: &str) -> Option<PathBuf> {
  let path = std::env::var_os("PATH")?;
  std::env::split_paths(&path)
    .map(|dir| dir.join(name))
    .find(|candidate| candidate.is_file())
}

/// root 아래 depth 단계까지 name 파일을 찾아 가장 최근 것 — 앱이 판마다 폴더를 새로 만든다
fn newest_in(root: &Path, name: &str, depth: u32) -> Option<PathBuf> {
  let modified = |path: &PathBuf| path.metadata().and_then(|meta| meta.modified()).ok();
  let mut found = Vec::new();
  let mut folders = vec![(root.to_path_buf(), 0)];
  while let Some((folder, level)) = folders.pop() {
    let Ok(entries) = std::fs::read_dir(&folder) else { continue };
    for entry in entries.flatten() {
      let path = entry.path();
      if path.is_dir() && level < depth {
        folders.push((path, level + 1));
      } else if entry.file_name().eq_ignore_ascii_case(name) {
        found.push(path);
      }
    }
  }
  found.into_iter().max_by_key(modified)
}

/// Claude 데스크톱 앱(Code 탭)이 내려받아 쓰는 Claude Code
fn claude_app_exe() -> Option<PathBuf> {
  let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_default();
  let packaged = std::fs::read_dir(local.join("Claude-Data"))
    .into_iter()
    .flatten()
    .flatten()
    .map(|entry| entry.path().join("claude-code"));
  packaged
    .chain([appdata().join(r"Claude\claude-code")])
    .filter_map(|root| newest_in(&root, "claude.exe", 3))
    .max_by_key(|path| path.metadata().and_then(|meta| meta.modified()).ok())
}

/// Codex 데스크톱 앱(스토어 앱) 안의 codex.exe — 앱 폴더 목록은 막혀 있어 윈도우가 적어 둔 앱 위치를 읽는다
fn codex_app_exe() -> Option<PathBuf> {
  const PACKAGES: &str = r"HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\CurrentVersion\AppModel\Repository\Packages";
  let query = |args: &[&str]| {
    Command::new("reg")
      .args(args)
      .creation_flags(CREATE_NO_WINDOW)
      .output()
      .ok()
      .map(|out| String::from_utf8_lossy(&out.stdout).into_owned())
  };
  let keys = query(&["query", PACKAGES, "/f", "OpenAI.Codex_", "/k"])?;
  let mut found: Vec<PathBuf> = keys
    .lines()
    .map(str::trim)
    .filter(|line| line.rsplit('\\').next().is_some_and(|name| name.starts_with("OpenAI.Codex_")))
    .filter_map(|key| query(&["query", key, "/v", "PackageRootFolder"]))
    .filter_map(|text| {
      let line = text.lines().find(|line| line.contains("REG_SZ"))?;
      Some(PathBuf::from(line.split("REG_SZ").nth(1)?.trim()).join(r"app\resources\codex.exe"))
    })
    .filter(|path| path.is_file())
    .collect();
  found.sort();
  found.pop()
}

/// 따로 설치한 것을 먼저, 없으면 데스크톱 앱 안에 든 것
fn claude_exe() -> Option<PathBuf> {
  let home = std::env::var_os("USERPROFILE").map(PathBuf::from).unwrap_or_default();
  [
    appdata().join(r"npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe"),
    home.join(r".local\bin\claude.exe"),
  ]
  .into_iter()
  .find(|path| path.is_file())
  .or_else(|| on_path("claude.exe"))
  .or_else(claude_app_exe)
}

fn codex_exe() -> Option<PathBuf> {
  let vendor = r"npm\node_modules\@openai\codex\node_modules\@openai\codex-win32-x64\vendor\x86_64-pc-windows-msvc\bin\codex.exe";
  Some(appdata().join(vendor))
    .filter(|path| path.is_file())
    .or_else(|| on_path("codex.exe"))
    .or_else(codex_app_exe)
}

#[derive(Serialize)]
pub struct Tools {
  claude: Option<String>,
  codex: Option<String>,
  home: String,
  /// 격리 시험 창에서만: 폴더 고르기 창 대신 쓸 폴더
  #[serde(rename = "testFolder")]
  test_folder: Option<String>,
  /// 격리 시험 창에서만: 원격 중계 주소(로컬 중계)
  #[serde(rename = "rcBase")]
  rc_base: Option<String>,
}

/// 이 PC에 깔린 두 에이전트의 위치. 없으면 null — 화면이 설치 안내를 한다.
#[tauri::command]
pub fn agentchat_tools() -> Tools {
  let text = |path: PathBuf| path.to_string_lossy().into_owned();
  Tools {
    claude: claude_exe().map(text),
    codex: codex_exe().map(text),
    home: text(home()),
    test_folder: std::env::var_os("HANSEDITOR_ISOLATED")
      .and(std::env::var("HANSEDITOR_TEST_FOLDER").ok()),
    rc_base: std::env::var_os("HANSEDITOR_ISOLATED").and(std::env::var("HANSEDITOR_RC_BASE").ok()),
  }
}

/* ── 띄우기 ── */

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct StartOptions {
  resume: Option<String>,
  fork: Option<bool>,
  session_id: Option<String>,
  model: Option<String>,
}

fn claude_command(app: &AppHandle, cwd: &str, options: &StartOptions) -> Result<Command, String> {
  let exe = claude_exe().ok_or("Claude Code를 찾지 못했어요 — Claude 앱을 설치하고 Code 탭을 한 번 열면 생겨요")?;
  let mut command = Command::new(exe);
  command.args([
    "-p",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    // 허락 질문을 앱으로 받는다. --permission-prompts host는 2.1.337부터 질문 없이 거부한다
    "--permission-prompt-tool",
    "stdio",
  ]);
  if let Some(id) = &options.resume {
    command.args(["--resume", id]);
    if options.fork == Some(true) {
      command.arg("--fork-session");
    }
  } else if let Some(id) = &options.session_id {
    command.args(["--session-id", id]);
  }
  if let Some(model) = options.model.as_deref().filter(|model| !model.is_empty()) {
    command.args(["--model", model]);
  }
  // 코단스 안내·스킬·작업실 도구는 이 대화에만 붙인다(사용자 설정 파일은 그대로)
  if let Some(file) = crate::agentguide::claude_guide_file(app) {
    command.arg("--append-system-prompt-file").arg(file);
  }
  for dir in crate::agentguide::plugin_dirs(app) {
    command.arg("--plugin-dir").arg(dir);
  }
  let servers = serde_json::json!({ "mcpServers": crate::agentlink::session_servers("claude") });
  command.arg("--mcp-config").arg(servers.to_string());
  // 에이전트 안에서 띄운 앱이어도 바깥 세션의 표시가 새 세션에 묻어가지 않게
  for name in ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"] {
    command.env_remove(name);
  }
  // 기록에 「코단스에서 보낸 말」로 남겨, 색인이 내가 한 말로 알아보게 한다
  command.env("CLAUDE_CODE_ENTRYPOINT", "hanseditor");
  command.current_dir(cwd);
  Ok(command)
}

fn codex_command(cwd: &str) -> Result<Command, String> {
  let exe = codex_exe().ok_or("Codex를 찾지 못했어요 — Codex 앱을 설치하면 돼요")?;
  let mut command = Command::new(exe);
  command.arg("app-server").current_dir(cwd);
  Ok(command)
}

/// 대화 하나를 띄운다. kind는 claude(세션마다 하나) 또는 codex(app-server 하나가 여러 스레드를 맡음).
#[tauri::command]
pub fn agentchat_start(
  app: AppHandle,
  chat: String,
  kind: String,
  cwd: String,
  options: Option<StartOptions>,
) -> Result<u32, String> {
  if chats().contains_key(&chat) {
    return Err("이미 열려 있는 대화예요".into());
  }
  let options = options.unwrap_or_default();
  // 이어 하는 Claude 세션은 처음 일하던 폴더에서 띄워야 기록을 찾는다
  let cwd = match &options.resume {
    Some(id) if kind == "claude" && !std::path::Path::new(&cwd).is_dir() => {
      claude_cwd(id).unwrap_or(cwd)
    }
    _ => cwd,
  };
  let mut command = match kind.as_str() {
    "claude" => claude_command(&app, &cwd, &options)?,
    "codex" => codex_command(&cwd)?,
    _ => return Err(format!("모르는 에이전트예요: {kind}")),
  };

  // 멈춘 채로 만들어 묶음에 넣은 뒤 깨운다 — 에이전트가 띄운 명령까지 앱과 함께 꺼지게
  let mut child = command
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
    .spawn()
    .map_err(|err| format!("에이전트를 실행하지 못했어요: {err}"))?;
  let job = job::contain(&child);
  job::resume(&child);

  let pid = child.id();
  let stdin = child.stdin.take().ok_or("입력 스트림을 열지 못했어요")?;
  let stdout = child.stdout.take().ok_or("출력 스트림을 열지 못했어요")?;
  let stderr = child.stderr.take().ok_or("오류 스트림을 열지 못했어요")?;
  chats().insert(chat.clone(), Chat { pid, stdin, job });

  let tail = std::sync::Arc::new(Mutex::new(VecDeque::new()));
  spawn_stderr(stderr, tail.clone());
  std::thread::spawn(move || pump(app, chat, child, stdout, tail));
  Ok(pid)
}

fn spawn_stderr(stderr: impl Read + Send + 'static, tail: std::sync::Arc<Mutex<VecDeque<String>>>) {
  std::thread::spawn(move || {
    for line in BufReader::new(stderr).lines().map_while(Result::ok) {
      let mut tail = tail.lock().unwrap_or_else(|poison| poison.into_inner());
      if tail.len() == STDERR_TAIL {
        tail.pop_front();
      }
      tail.push_back(line);
    }
  });
}

/// 출력 한 줄마다 화면에 알리고, 끝나면 꺼진 사실과 마지막 오류 출력을 알린다
fn pump(
  app: AppHandle,
  chat: String,
  mut child: Child,
  stdout: impl Read,
  tail: std::sync::Arc<Mutex<VecDeque<String>>>,
) {
  let mut reader = BufReader::new(stdout);
  let mut buffer = Vec::new();
  loop {
    buffer.clear();
    match reader.read_until(b'\n', &mut buffer) {
      Ok(0) | Err(_) => break,
      Ok(_) => {
        let line = String::from_utf8_lossy(&buffer);
        let line = line.trim_end();
        if !line.is_empty() {
          let _ = app.emit_to("main", "agentchat-line", json!({ "chat": chat, "line": line }));
        }
      }
    }
  }
  let code = child.wait().ok().and_then(|status| status.code());
  let pid = child.id();
  {
    let mut chats = chats();
    if chats.get(&chat).is_some_and(|open| open.pid == pid) {
      if let Some(closed) = chats.remove(&chat) {
        close_job(closed.job);
      }
    }
  }
  let tail: Vec<String> = tail
    .lock()
    .unwrap_or_else(|poison| poison.into_inner())
    .iter()
    .cloned()
    .collect();
  let _ = app.emit_to(
    "main",
    "agentchat-exit",
    json!({ "chat": chat, "code": code, "stderr": tail }),
  );
}

fn close_job(handle: isize) {
  if handle != 0 {
    job::end(handle);
  }
}

/* ── 쓰기·끄기 ── */

/// JSON 한 줄을 보낸다(줄바꿈은 여기서 붙인다)
#[tauri::command]
pub fn agentchat_write(chat: String, line: String) -> Result<(), String> {
  let mut chats = chats();
  let open = chats.get_mut(&chat).ok_or("닫힌 대화예요")?;
  open
    .stdin
    .write_all(line.trim_end().as_bytes())
    .and_then(|_| open.stdin.write_all(b"\n"))
    .and_then(|_| open.stdin.flush())
    .map_err(|err| format!("보내지 못했어요: {err}"))
}

/// 대화를 내린다. 에이전트가 띄운 명령까지 함께 꺼진다. 세션 기록은 에이전트 쪽에 남아 이어 쓸 수 있다.
#[tauri::command]
pub fn agentchat_stop(chat: String) {
  if let Some(open) = chats().remove(&chat) {
    if open.job != 0 {
      job::end(open.job);
    } else {
      let _ = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &open.pid.to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
    }
  }
}

/* ── 문서 까닭 요약 ── */

const SUMMARY_PROMPT: &str = "아래는 AI 에이전트가 파일 하나를 만들거나 고친 작업 기록이다. \
이 파일이 왜 만들어졌고 무엇을 담는지 한국어 한두 문장으로 요약한다. \
기록에 없는 내용은 지어내지 않는다. 문장은 명사형이나 '~함'으로 끝낸다. 요약만 답한다.";

/// 문서 하나를 만든 까닭을 가장 작은 모델로 한두 문장에 요약한다.
/// 사용자가 단추를 눌렀을 때만 부르고, 도구는 끄고 세션 기록도 남기지 않는다.
#[tauri::command]
pub async fn agentchat_summary(text: String) -> Result<String, String> {
  tauri::async_runtime::spawn_blocking(move || summarize(&text, SUMMARY_PROMPT))
    .await
    .map_err(|err| err.to_string())?
}

const GUIDE_DRAFT_PROMPT: &str = "아래는 코단스 안에서 AI 에이전트가 사용자의 기대와 다르게 움직인 \
기록과 사용자의 한 줄 설명이다. 같은 일이 다시 생기지 않게 에이전트에게 줄 안내를 한국어 한 문장으로 쓴다. \
「~한다」 「~하지 않는다」로 끝내고, 특정 파일·사람 이름은 넣지 않는다. 안내 문장만 답한다.";

/// 「이상함」에서 「내 지침으로」를 누르면 가장 작은 모델이 안내 한 줄 초안을 쓴다(저장은 사용자가 고친 뒤에만)
#[tauri::command]
pub async fn agentchat_guide_draft(text: String) -> Result<String, String> {
  tauri::async_runtime::spawn_blocking(move || summarize(&text, GUIDE_DRAFT_PROMPT))
    .await
    .map_err(|err| err.to_string())?
}

fn summarize(text: &str, prompt: &str) -> Result<String, String> {
  let exe = claude_exe().ok_or("Claude Code를 찾지 못했어요 — Claude 앱을 설치하고 Code 탭을 한 번 열면 생겨요")?;
  let mut command = Command::new(exe);
  command.args([
    "-p",
    "--model",
    "haiku",
    "--tools",
    "",
    "--no-session-persistence",
    "--strict-mcp-config",
    "--setting-sources",
    "",
    "--system-prompt",
    prompt,
  ]);
  for name in ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SSE_PORT"] {
    command.env_remove(name);
  }
  let mut child = command
    .current_dir(std::env::temp_dir())
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .creation_flags(CREATE_NO_WINDOW)
    .spawn()
    .map_err(|err| format!("요약을 시작하지 못했어요: {err}"))?;
  if let Some(mut stdin) = child.stdin.take() {
    stdin
      .write_all(text.as_bytes())
      .map_err(|err| format!("요약할 내용을 전달하지 못했어요: {err}"))?;
  }
  let output = child.wait_with_output().map_err(|err| err.to_string())?;
  let answer = String::from_utf8_lossy(&output.stdout).trim().to_string();
  if output.status.success() && !answer.is_empty() {
    return Ok(answer);
  }
  let error = String::from_utf8_lossy(&output.stderr).trim().to_string();
  Err(if answer.is_empty() { error } else { answer })
}

/// 지금 열려 있는 대화 이름과 프로세스 번호
#[tauri::command]
pub fn agentchat_open() -> HashMap<String, u32> {
  chats()
    .iter()
    .map(|(chat, open)| (chat.clone(), open.pid))
    .collect()
}

/* ── 작업 표시줄 ── */

/// 답을 기다리는 대화 수를 작업 표시줄 아이콘에 겹쳐 보인다(숫자 그림은 화면이 그려 보낸다).
/// 수가 늘면 작업 표시줄 단추를 한 번 깜빡인다.
#[tauri::command]
pub fn agentchat_badge(app: AppHandle, png: Option<Vec<u8>>, flash: bool) -> Result<(), String> {
  let window = app.get_webview_window("main").ok_or("편집기 창이 없어요")?;
  let icon = match png {
    Some(bytes) => Some(Image::from_bytes(&bytes).map_err(|err| err.to_string())?),
    None => None,
  };
  window.set_overlay_icon(icon).map_err(|err| err.to_string())?;
  if flash && !window.is_focused().unwrap_or(false) {
    let _ = window.request_user_attention(Some(UserAttentionType::Informational));
  }
  Ok(())
}

/* ── 지난 대화 읽기 ── */

/// 기록 파일 끝에서 읽는 양 — 긴 세션도 화면을 여는 데 오래 걸리지 않게
const HISTORY_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Serialize)]
pub struct HistoryItem {
  /// me(내가 한 말)·agent(에이전트 답)·step(에이전트가 한 일 한 줄)
  role: &'static str,
  text: String,
  time: String,
  /// 단계가 만들거나 고친 파일, 내 말에 붙인 파일(「이 세션이 만든 것」·첨부 표시)
  #[serde(skip_serializing_if = "Vec::is_empty")]
  files: Vec<String>,
}

/// 대화 칸에서 붙인 파일은 말 끝에 「@경로」 줄로 간다 — 다시 읽을 때 글과 첨부로 나눈다
fn split_attachments(text: &str) -> (String, Vec<String>) {
  if let Some((body, tail)) = text.rsplit_once("\n\n") {
    let lines: Vec<&str> = tail.lines().collect();
    if !lines.is_empty() && lines.iter().all(|line| line.starts_with('@')) {
      let files = lines.iter().map(|line| line[1..].to_string()).collect();
      return (body.to_string(), files);
    }
  }
  (text.to_string(), Vec::new())
}

fn me_item(text: &str, time: String) -> HistoryItem {
  let (text, files) = split_attachments(text);
  HistoryItem { role: "me", text, time, files }
}

const WRITE_TOOLS: &[&str] = &["Write", "Edit", "MultiEdit", "NotebookEdit"];

fn home() -> PathBuf {
  std::env::var_os("USERPROFILE").map(PathBuf::from).unwrap_or_default()
}

/// Claude 세션 기록. id가 「세션/agent-…」이면 그 세션이 맡긴 하위 에이전트 기록.
fn claude_file(id: &str) -> Option<PathBuf> {
  let (session, sub) = id.split_once('/').map_or((id, None), |(a, b)| (a, Some(b)));
  let projects = home().join(r".claude\projects");
  std::fs::read_dir(projects).ok()?.flatten().find_map(|project| {
    let path = match sub {
      Some(sub) => project.path().join(session).join("subagents").join(format!("{sub}.jsonl")),
      None => project.path().join(format!("{session}.jsonl")),
    };
    path.is_file().then_some(path)
  })
}

/// 기록 첫머리에 남은 작업 폴더
fn claude_cwd(id: &str) -> Option<String> {
  let file = std::fs::File::open(claude_file(id)?).ok()?;
  BufReader::new(file).lines().take(50).flatten().find_map(|line| {
    let value: serde_json::Value = serde_json::from_str(&line).ok()?;
    let cwd = value["cwd"].as_str()?;
    std::path::Path::new(cwd).is_dir().then(|| cwd.to_string())
  })
}

fn codex_file(id: &str) -> Option<PathBuf> {
  let suffix = format!("{id}.jsonl");
  let mut stack = vec![home().join(r".codex\sessions")];
  while let Some(dir) = stack.pop() {
    for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
      let path = entry.path();
      if path.is_dir() {
        stack.push(path);
      } else if path.to_string_lossy().ends_with(&suffix) {
        return Some(path);
      }
    }
  }
  None
}

fn tail_lines(path: &PathBuf) -> Vec<serde_json::Value> {
  use std::io::{Seek, SeekFrom};
  let Ok(mut file) = std::fs::File::open(path) else {
    return Vec::new();
  };
  let size = file.metadata().map(|meta| meta.len()).unwrap_or(0);
  let start = size.saturating_sub(HISTORY_BYTES);
  let _ = file.seek(SeekFrom::Start(start));
  let mut bytes = Vec::new();
  let _ = file.read_to_end(&mut bytes);
  let mut lines = bytes.split(|byte| *byte == b'\n');
  if start > 0 {
    lines.next();
  }
  lines.filter_map(|line| serde_json::from_slice(line).ok()).collect()
}

fn str_of<'a>(value: &'a serde_json::Value, key: &str) -> &'a str {
  value.get(key).and_then(|v| v.as_str()).unwrap_or("")
}

/// 사람이 쓴 말이 아닌 것(명령 표시·시스템 안내·지침 묶음)
fn machine_text(text: &str) -> bool {
  let text = text.trim_start();
  text.is_empty()
    || text.starts_with("<command-")
    || text.starts_with("<local-command")
    || text.starts_with("<system-reminder")
    || text.starts_with("<environment_context")
    || text.starts_with("<user_instructions")
    || text.starts_with("# AGENTS.md")
    || text.starts_with("Caveat:")
}

/// 도구 한 번을 한 줄로: 명령이면 명령, 파일이면 파일 경로
fn step_line(name: &str, input: &serde_json::Value) -> String {
  let detail = ["command", "file_path", "path", "pattern", "url", "description", "prompt"]
    .iter()
    .map(|key| str_of(input, key))
    .find(|text| !text.is_empty())
    .unwrap_or("");
  let detail: String = detail.lines().next().unwrap_or("").chars().take(200).collect();
  if detail.is_empty() {
    name.to_string()
  } else {
    format!("{name} · {detail}")
  }
}

fn claude_history(lines: &[serde_json::Value]) -> Vec<HistoryItem> {
  let mut items = Vec::new();
  for line in lines {
    let kind = str_of(line, "type");
    if (kind != "user" && kind != "assistant")
      || line.get("isMeta").and_then(|v| v.as_bool()) == Some(true)
      || line.get("isCompactSummary").and_then(|v| v.as_bool()) == Some(true)
    {
      continue;
    }
    let time = str_of(line, "timestamp").to_string();
    let content = &line["message"]["content"];
    let parts: Vec<serde_json::Value> = match content {
      serde_json::Value::String(text) => vec![json!({ "type": "text", "text": text })],
      serde_json::Value::Array(parts) => parts.clone(),
      _ => continue,
    };
    for part in parts {
      match (kind, str_of(&part, "type")) {
        ("user", "text") if !machine_text(str_of(&part, "text")) => {
          items.push(me_item(str_of(&part, "text"), time.clone()))
        }
        ("assistant", "text") if !str_of(&part, "text").trim().is_empty() => {
          items.push(HistoryItem {
            role: "agent",
            text: str_of(&part, "text").to_string(),
            time: time.clone(),
            files: Vec::new(),
          })
        }
        ("assistant", "tool_use") => {
          let name = str_of(&part, "name");
          let written = ["file_path", "notebook_path"]
            .iter()
            .map(|key| str_of(&part["input"], key))
            .find(|path| !path.is_empty());
          items.push(HistoryItem {
            role: "step",
            text: step_line(name, &part["input"]),
            time: time.clone(),
            files: match written {
              Some(path) if WRITE_TOOLS.contains(&name) => vec![path.to_string()],
              _ => Vec::new(),
            },
          })
        }
        _ => {}
      }
    }
  }
  items
}

fn codex_history(lines: &[serde_json::Value]) -> Vec<HistoryItem> {
  let mut items = Vec::new();
  for line in lines {
    let payload = &line["payload"];
    if str_of(payload, "type") != "item_completed" {
      continue;
    }
    let item = &payload["item"];
    let time = str_of(line, "timestamp").to_string();
    let text_of = |item: &serde_json::Value| -> String {
      item["content"]
        .as_array()
        .map(|parts| parts.iter().map(|part| str_of(part, "text")).collect::<Vec<_>>().join(""))
        .unwrap_or_default()
    };
    let mut files = Vec::new();
    let (role, text) = match str_of(item, "type") {
      "UserMessage" => ("me", text_of(item)),
      "AgentMessage" => ("agent", text_of(item)),
      "CommandExecution" => {
        let command = item["command"]
          .as_array()
          .and_then(|parts| parts.last())
          .and_then(|last| last.as_str())
          .unwrap_or("");
        ("step", format!("명령 · {}", command.lines().next().unwrap_or("")))
      }
      "FileChange" => {
        files = item["changes"]
          .as_object()
          .map(|changes| changes.keys().cloned().collect())
          .unwrap_or_default();
        ("step", format!("파일 · {}", files.join(", ")))
      }
      _ => continue,
    };
    if role == "me" && machine_text(&text) {
      continue;
    }
    if text.trim().is_empty() {
      continue;
    }
    if role == "me" {
      items.push(me_item(&text, time));
    } else {
      items.push(HistoryItem { role, text, time, files });
    }
  }
  items
}

/// 세션의 지난 대화(끝에서 limit개). 이어 말하기 전에 화면에 깔아 둔다.
#[tauri::command]
pub async fn agentchat_history(
  agent: String,
  id: String,
  limit: Option<usize>,
) -> Result<Vec<HistoryItem>, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let (file, codex) = if agent == "codex" {
      (codex_file(&id), true)
    } else {
      (claude_file(&id), false)
    };
    let file = file.ok_or("이 세션의 기록 파일을 찾지 못했어요")?;
    let lines = tail_lines(&file);
    let mut items = if codex {
      codex_history(&lines)
    } else {
      claude_history(&lines)
    };
    let keep = limit.unwrap_or(200);
    if items.len() > keep {
      items.drain(..items.len() - keep);
    }
    Ok(items)
  })
  .await
  .map_err(|err| err.to_string())?
}

/// 세션 기록 파일을 마지막으로 고친 때(밀리초). 다른 앱이 같은 세션에 말했는지 보려고 쓴다.
#[tauri::command]
pub async fn agentchat_touched(agent: String, id: String) -> Result<u64, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let file = if agent == "codex" { codex_file(&id) } else { claude_file(&id) };
    let modified = file
      .and_then(|path| std::fs::metadata(path).ok())
      .and_then(|meta| meta.modified().ok())
      .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok());
    Ok(modified.map_or(0, |since| since.as_millis() as u64))
  })
  .await
  .map_err(|err| err.to_string())?
}

/* ── 다른 프로그램(보고함 등)이 보낸 말 ── */

static INBOX: LazyLock<Mutex<HashMap<u64, std::sync::mpsc::Sender<(bool, String)>>>> =
  LazyLock::new(Default::default);
static INBOX_NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// 화면에 말을 넘기고, 화면이 받았는지(다른 곳에서 열려 있으면 거절) 5초까지 기다린다
pub fn inbox(app: &AppHandle, session: &str, agent: &str, text: &str, by: &str) -> (bool, String) {
  if session.is_empty() || text.trim().is_empty() {
    return (false, "세션과 메시지가 필요해요".into());
  }
  let id = INBOX_NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
  let (sender, receiver) = std::sync::mpsc::channel();
  INBOX.lock().unwrap().insert(id, sender);
  let payload = json!({ "id": id, "session": session, "agent": agent, "text": text, "by": by });
  let sent = app.emit_to("main", "agentchat-inbox", payload).is_ok();
  let result = if sent {
    receiver
      .recv_timeout(std::time::Duration::from_secs(5))
      .unwrap_or((false, "앱이 응답하지 않아요".into()))
  } else {
    (false, "앱 화면이 없어요".into())
  };
  INBOX.lock().unwrap().remove(&id);
  result
}

#[tauri::command]
pub fn agentchat_inbox_reply(id: u64, ok: bool, message: String) {
  if let Some(sender) = INBOX.lock().unwrap().remove(&id) {
    let _ = sender.send((ok, message));
  }
}
