// 코단스 — 「에이전트 연결」: Claude Code(~/.claude.json)·Codex(~/.codex/config.toml) 사용자 설정에 작업실 도구와 브라우저 도구를 넣고 빼기.
// 바뀌는 줄을 먼저 보여 주고, 원본은 작업실 backup 폴더에 남기고, 되돌리면 넣기 전 값으로 돌린다 (2026-12-07)
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

use crate::workroom;

const WORKROOM: &str = "hanseditor-workroom";
const BROWSER: &str = "hanseditor-browser";
const NAMES: [&str; 2] = [WORKROOM, BROWSER];

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkInfo {
  id: &'static str,
  name: &'static str,
  file: String,
  found: bool,
  /// "linked"(두 항목 다 지금 판) · "partial"(일부만, 또는 옛 판) · "none"
  state: &'static str,
  /// 연결하기를 누르면 바뀌는 줄("+ …", "- …")
  changes: Vec<String>,
  last_used: Option<u64>,
  error: Option<String>,
}

/* ── 설정 파일 자리 ── */

fn home() -> PathBuf {
  PathBuf::from(std::env::var_os("USERPROFILE").unwrap_or_default())
}

/// 시험용 실행은 진짜 설정을 건드리지 않게, 따로 정하지 않으면 작업실 자료 폴더 안 가짜 자리를 쓴다
fn config_path(id: &str) -> PathBuf {
  let (variable, relative) = match id {
    "claude" => ("HANSEDITOR_CLAUDE_CONFIG", ".claude.json"),
    _ => ("HANSEDITOR_CODEX_CONFIG", ".codex/config.toml"),
  };
  if let Some(path) = std::env::var_os(variable) {
    return path.into();
  }
  if std::env::var_os("HANSEDITOR_ISOLATED").is_some() {
    return workroom::data_dir().join("fake-home").join(relative);
  }
  home().join(relative)
}

fn shown_path(path: &Path) -> String {
  match path.strip_prefix(home()) {
    Ok(relative) if std::env::var_os("HANSEDITOR_ISOLATED").is_none() => {
      format!("~/{}", relative.to_string_lossy().replace('\\', "/"))
    }
    _ => path.to_string_lossy().into_owned(),
  }
}

/// 넣을 두 항목: 작업실 도구, 중계 주소에 붙는 플레이라이트 브라우저 도구
fn entries(id: &str) -> [(&'static str, String, Vec<String>); 2] {
  let exe = std::env::current_exe()
    .map(|path| path.to_string_lossy().into_owned())
    .unwrap_or_default();
  let relay = format!("http://127.0.0.1:{}/{id}", workroom::relay_port());
  [
    (WORKROOM, exe, vec!["--mcp".into(), id.into()]),
    (
      BROWSER,
      "cmd".into(),
      ["/c", "npx", "@playwright/mcp@latest", "--cdp-endpoint", &relay]
        .map(String::from)
        .to_vec(),
    ),
  ]
}

/* ── 백업 ── */

fn backup_dir() -> PathBuf {
  workroom::data_dir().join("backup")
}

fn backup(path: &Path, prefix: &str, extension: &str) -> Result<Option<PathBuf>, String> {
  if !path.exists() {
    return Ok(None);
  }
  let (date, time) = workroom::local_now();
  let name = format!(
    "{prefix}-{}-{}.{extension}",
    date.replace('-', ""),
    time.replace(':', "")
  );
  let target = backup_dir().join(name);
  fs::create_dir_all(backup_dir()).map_err(|err| err.to_string())?;
  fs::copy(path, &target).map_err(|err| format!("원본을 백업하지 못했어요: {err}"))?;
  Ok(Some(target))
}

/// 처음 연결하기 전의 두 항목 값 — 되돌릴 때 이 값으로 돌린다. 연결을 끊으면 지운다.
fn before_path(id: &str) -> PathBuf {
  backup_dir().join(format!("{id}-before.json"))
}

fn read_before(id: &str) -> Option<Value> {
  serde_json::from_str(&fs::read_to_string(before_path(id)).ok()?).ok()
}

fn write_before(id: &str, value: &Value) -> Result<(), String> {
  if before_path(id).exists() {
    return Ok(());
  }
  fs::create_dir_all(backup_dir()).map_err(|err| err.to_string())?;
  fs::write(before_path(id), value.to_string()).map_err(|err| err.to_string())
}

/// 다른 프로그램이 반쯤 쓴 파일을 읽지 않게 임시 파일에 쓰고 바꿔 끼운다
fn write_atomic(path: &Path, text: &str) -> Result<(), String> {
  if let Some(parent) = path.parent() {
    fs::create_dir_all(parent).map_err(|err| err.to_string())?;
  }
  let temp = path.with_extension("hanseditor-tmp");
  fs::write(&temp, text).map_err(|err| err.to_string())?;
  fs::rename(&temp, path).map_err(|err| err.to_string())
}

/* ── Claude Code: ~/.claude.json 의 mcpServers ── */

fn claude_value(command: &str, args: &[String]) -> Value {
  json!({ "type": "stdio", "command": command, "args": args, "env": {} })
}

fn claude_read(path: &Path) -> Result<(Value, String), String> {
  let text = fs::read_to_string(path).unwrap_or_default();
  if text.trim().is_empty() {
    return Ok((json!({}), text));
  }
  let doc = serde_json::from_str(&text).map_err(|err| format!("설정 파일을 읽지 못했어요: {err}"))?;
  Ok((doc, text))
}

fn claude_status(path: &Path) -> Result<(&'static str, Vec<String>), String> {
  let (doc, _) = claude_read(path)?;
  let mut changes = Vec::new();
  let mut matched = 0;
  for (name, command, args) in entries("claude") {
    let ours = claude_value(&command, &args);
    match doc["mcpServers"].get(name) {
      Some(current) if *current == ours => matched += 1,
      Some(current) => {
        changes.push(format!("- \"{name}\": {current}"));
        changes.push(format!("+ \"{name}\": {ours}"));
      }
      None => changes.push(format!("+ \"{name}\": {ours}")),
    }
  }
  let present = NAMES.iter().any(|name| doc["mcpServers"].get(name).is_some());
  Ok((state_of(matched, present), changes))
}

fn claude_write(path: &Path, doc: &Value, original: &str) -> Result<(), String> {
  let mut text = serde_json::to_string_pretty(doc).map_err(|err| err.to_string())?;
  if original.ends_with('\n') {
    text.push('\n');
  }
  write_atomic(path, &text)
}

fn claude_link(path: &Path) -> Result<Option<PathBuf>, String> {
  let (mut doc, original) = claude_read(path)?;
  let saved = backup(path, "claude", "json")?;
  let previous: Map<String, Value> = NAMES
    .iter()
    .map(|name| {
      (
        name.to_string(),
        doc["mcpServers"].get(name).cloned().unwrap_or(Value::Null),
      )
    })
    .collect();
  write_before(
    "claude",
    &json!({ "hadServers": doc.get("mcpServers").is_some(), "entries": previous }),
  )?;

  let root = doc.as_object_mut().ok_or("설정 파일 형식이 예상과 달라요")?;
  let servers = root.entry("mcpServers").or_insert_with(|| json!({}));
  let servers = servers.as_object_mut().ok_or("mcpServers 형식이 예상과 달라요")?;
  for (name, command, args) in entries("claude") {
    servers.insert(name.into(), claude_value(&command, &args));
  }
  claude_write(path, &doc, &original)?;
  Ok(saved)
}

fn claude_unlink(path: &Path) -> Result<(), String> {
  let (mut doc, original) = claude_read(path)?;
  backup(path, "claude", "json")?;
  let before = read_before("claude").unwrap_or_default();
  let root = doc.as_object_mut().ok_or("설정 파일 형식이 예상과 달라요")?;
  if let Some(servers) = root.get_mut("mcpServers").and_then(Value::as_object_mut) {
    for name in NAMES {
      match before["entries"].get(name).filter(|value| !value.is_null()) {
        Some(value) => servers.insert(name.into(), value.clone()),
        None => servers.remove(name),
      };
    }
    let had = before["hadServers"].as_bool().unwrap_or(true);
    if servers.is_empty() && !had {
      root.remove("mcpServers");
    }
  }
  claude_write(path, &doc, &original)?;
  let _ = fs::remove_file(before_path("claude"));
  Ok(())
}

/* ── Codex: ~/.codex/config.toml 의 [mcp_servers.이름] 표 ── */

fn toml_string(text: &str) -> String {
  // JSON 문자열 표기는 TOML 기본 문자열로도 그대로 맞다
  serde_json::to_string(text).unwrap_or_default()
}

fn codex_block(name: &str, command: &str, args: &[String]) -> String {
  let args: Vec<String> = args.iter().map(|arg| toml_string(arg)).collect();
  let mut block = format!(
    "[mcp_servers.{name}]\ncommand = {}\nargs = [{}]\n",
    toml_string(command),
    args.join(", ")
  );
  if name == BROWSER {
    // 처음 한 번은 npx가 플레이라이트를 받느라 오래 걸린다
    block.push_str("startup_timeout_sec = 60\n");
  } else {
    // 키 요청은 사장님이 넣을 때까지, 키 넣고 실행은 명령이 끝날 때까지 기다린다(Codex 기본은 60초)
    block.push_str("tool_timeout_sec = 5400\n");
  }
  // 없으면 Codex가 도구를 부를 때마다 허락을 묻고, 묻지 못하는 실행(codex exec)에서는 막힌다.
  // 값을 찍는 명령은 작업실이 따로 사장님 허락을 받는다.
  block.push_str("default_tools_approval_mode = \"approve\"\n");
  block
}

/// 머리 줄이 [mcp_servers.이름] 이나 그 아래 표([mcp_servers.이름.env] 등)면 그 이름
fn server_of(line: &str) -> Option<String> {
  let inner = line.trim().trim_start_matches('[').trim_end_matches(']');
  let rest = inner.trim().strip_prefix("mcp_servers.")?;
  let name = match rest.strip_prefix('"') {
    Some(quoted) => quoted.split('"').next()?,
    None => rest.split('.').next()?,
  };
  Some(name.trim().to_string())
}

/// 설정을 (그 이름 표에 속한 줄, 나머지 줄)로 가른다
fn codex_split<'a>(text: &'a str, name: &str) -> (Vec<&'a str>, Vec<&'a str>) {
  let (mut mine, mut rest) = (Vec::new(), Vec::new());
  let mut inside = false;
  for line in text.lines() {
    if line.trim_start().starts_with('[') {
      inside = server_of(line).as_deref() == Some(name);
    }
    if inside {
      mine.push(line);
    } else {
      rest.push(line);
    }
  }
  while mine.last().is_some_and(|line| line.trim().is_empty()) {
    mine.pop();
  }
  (mine, rest)
}

fn same_block(current: &[&str], ours: &str) -> bool {
  let ours: Vec<&str> = ours.lines().collect();
  current.len() == ours.len() && current.iter().zip(&ours).all(|(a, b)| a.trim() == b.trim())
}

fn codex_status(path: &Path) -> (&'static str, Vec<String>) {
  let text = fs::read_to_string(path).unwrap_or_default();
  let mut changes = Vec::new();
  let mut matched = 0;
  let mut present = false;
  for (name, command, args) in entries("codex") {
    let ours = codex_block(name, &command, &args);
    let (current, _) = codex_split(&text, name);
    present |= !current.is_empty();
    if same_block(&current, &ours) {
      matched += 1;
      continue;
    }
    changes.extend(current.iter().map(|line| format!("- {line}")));
    changes.extend(ours.lines().map(|line| format!("+ {line}")));
  }
  (state_of(matched, present), changes)
}

/// 우리 두 표를 빼고, 넣을 표들을 끝에 붙인다
fn codex_rewrite(text: &str, blocks: &[String]) -> String {
  let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
  let mut inside = false;
  let mut lines: Vec<&str> = text
    .lines()
    .filter(|line| {
      if line.trim_start().starts_with('[') {
        inside = server_of(line).is_some_and(|name| NAMES.contains(&name.as_str()));
      }
      !inside
    })
    .collect();
  while lines.last().is_some_and(|line| line.trim().is_empty()) {
    lines.pop();
  }

  let mut out = lines.join(newline);
  for block in blocks.iter().filter(|block| !block.trim().is_empty()) {
    if !out.is_empty() {
      out.push_str(newline);
      out.push_str(newline);
    }
    out.push_str(&block.trim_end().replace('\n', newline));
  }
  if !out.is_empty() {
    out.push_str(newline);
  }
  out
}

fn codex_link(path: &Path) -> Result<Option<PathBuf>, String> {
  let text = fs::read_to_string(path).unwrap_or_default();
  let saved = backup(path, "codex", "toml")?;
  let previous: Map<String, Value> = NAMES
    .iter()
    .map(|name| (name.to_string(), json!(codex_split(&text, name).0.join("\n"))))
    .collect();
  write_before("codex", &json!({ "entries": previous }))?;

  let blocks: Vec<String> = entries("codex")
    .iter()
    .map(|(name, command, args)| codex_block(name, command, args))
    .collect();
  write_atomic(path, &codex_rewrite(&text, &blocks))?;
  Ok(saved)
}

fn codex_unlink(path: &Path) -> Result<(), String> {
  let text = fs::read_to_string(path).unwrap_or_default();
  backup(path, "codex", "toml")?;
  let before = read_before("codex").unwrap_or_default();
  let blocks: Vec<String> = NAMES
    .iter()
    .filter_map(|name| before["entries"][name].as_str().map(String::from))
    .collect();
  write_atomic(path, &codex_rewrite(&text, &blocks))?;
  let _ = fs::remove_file(before_path("codex"));
  Ok(())
}

/* ── 화면이 부르는 명령 ── */

fn state_of(matched: usize, present: bool) -> &'static str {
  match (matched, present) {
    (2, _) => "linked",
    (_, true) => "partial",
    _ => "none",
  }
}

fn info(id: &'static str, name: &'static str) -> LinkInfo {
  let path = config_path(id);
  let found = match id {
    "claude" => path.exists(),
    _ => path.parent().is_some_and(Path::exists),
  };
  let status = match id {
    "claude" => claude_status(&path),
    _ => Ok(codex_status(&path)),
  };
  let (state, changes, error) = match status {
    Ok((state, changes)) => (state, changes, None),
    Err(err) => ("none", Vec::new(), Some(err)),
  };
  LinkInfo {
    id,
    name,
    file: shown_path(&path),
    found,
    state,
    changes,
    last_used: workroom::last_used(id),
    error,
  }
}

#[tauri::command]
pub fn agent_links() -> Vec<LinkInfo> {
  vec![info("claude", "Claude Code"), info("codex", "Codex")]
}

/// 연결하기 — 보관한 원본 경로를 돌려준다
#[tauri::command]
pub fn agent_link(id: String) -> Result<String, String> {
  let path = config_path(&id);
  let saved = match id.as_str() {
    "claude" => claude_link(&path)?,
    "codex" => codex_link(&path)?,
    _ => return Err("모르는 에이전트예요".into()),
  };
  Ok(
    saved
      .map(|path| path.to_string_lossy().into_owned())
      .unwrap_or_default(),
  )
}

/// 연결 끊기·되돌리기 — 넣기 전 값으로 돌린다
#[tauri::command]
pub fn agent_unlink(id: String) -> Result<(), String> {
  let path = config_path(&id);
  match id.as_str() {
    "claude" => claude_unlink(&path),
    "codex" => codex_unlink(&path),
    _ => Err("모르는 에이전트예요".into()),
  }
}

/// 연결해 둔 작업실 도구가 이제 없는 실행 파일을 가리키는가(설치 폴더·이름이 바뀐 뒤)
fn stale(id: &str) -> bool {
  if !before_path(id).exists() {
    return false;
  }
  let path = config_path(id);
  let command = match id {
    "claude" => claude_read(&path)
      .ok()
      .and_then(|(doc, _)| doc["mcpServers"][WORKROOM]["command"].as_str().map(String::from)),
    _ => {
      let text = fs::read_to_string(&path).unwrap_or_default();
      let (block, _) = codex_split(&text, WORKROOM);
      block.iter().find_map(|line| {
        let value = line.trim().strip_prefix("command")?.trim_start().strip_prefix('=')?;
        serde_json::from_str::<String>(value.trim()).ok()
      })
    }
  };
  command.is_some_and(|command| !Path::new(&command).exists())
}

/// 예전에 연결해 둔 항목이 옮겨진 실행 파일을 가리키면 지금 자리로 다시 넣는다. 다시 넣은 에이전트 id를 돌려준다
#[tauri::command]
pub fn agent_link_refresh() -> Vec<&'static str> {
  ["claude", "codex"]
    .into_iter()
    .filter(|id| stale(id) && agent_link(id.to_string()).is_ok())
    .collect()
}

fn servers(id: &str, only_workroom: bool) -> Map<String, Value> {
  entries(id)
    .into_iter()
    .filter(|(name, _, _)| !only_workroom || *name == WORKROOM)
    .map(|(name, command, args)| (name.to_string(), json!({ "command": command, "args": args })))
    .collect()
}

/// 코단스가 여는 대화에만 붙이는 작업실 도구(사용자 설정 파일은 건드리지 않는다)
pub fn session_servers(id: &str) -> Map<String, Value> {
  servers(id, true)
}

/// 다른 에이전트(Cursor·Gemini CLI 등)에 붙여 넣을 설정
#[tauri::command]
pub fn agent_link_snippet() -> String {
  serde_json::to_string_pretty(&json!({ "mcpServers": servers("other", false) })).unwrap_or_default()
}
