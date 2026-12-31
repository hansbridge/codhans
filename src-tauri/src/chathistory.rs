// 코단스 — 두 에이전트의 기록 파일에서 지난 대화를 읽는다: 진행 안내·최종 답변 구분, 첨부와 화면 이미지, 실패한 작업 (2026-12-30)
use ruzstd::decoding::StreamingDecoder;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use crate::agentdocs::{file_url_path, SHOT};

/// 기록 파일 끝에서 읽는 양. 바라는 만큼 대화가 나오지 않으면 다음 크기로 다시 읽는다(화면 이미지가 든 기록은 크다)
const READ_BYTES: [u64; 3] = [4 << 20, 16 << 20, 64 << 20];
const PACKED: &str = ".zst";
const WRITE_TOOLS: &[&str] = &["Write", "Edit", "MultiEdit", "NotebookEdit"];
const IMAGE_KIND: &str = "이미지";
/// Codex가 그림을 만들었을 때 남기는 항목
const GENERATED: &str = "image_gen.generation";

#[derive(Serialize)]
pub struct HistoryImage {
  /// 파일 경로, 또는 기록 안에 든 그림의 주소(agentdocs.rs의 SHOT)
  path: String,
  name: String,
  kind: &'static str,
  exists: bool,
}

#[derive(Serialize, Default)]
pub struct HistoryItem {
  /// me(내 메시지)·agent(에이전트 메시지)·step(도구 사용 한 줄)
  role: &'static str,
  text: String,
  time: String,
  /// commentary(일하는 중의 안내)·final(마지막 답변)
  #[serde(skip_serializing_if = "str::is_empty")]
  phase: &'static str,
  #[serde(skip_serializing_if = "std::ops::Not::not")]
  failed: bool,
  /// 단계가 만들거나 고친 파일, 내 메시지에 붙인 파일
  #[serde(skip_serializing_if = "Vec::is_empty")]
  files: Vec<String>,
  #[serde(skip_serializing_if = "Vec::is_empty")]
  images: Vec<HistoryImage>,
}

/* ── 기록 파일 찾기 ── */

pub fn home() -> PathBuf {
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
pub fn claude_cwd(id: &str) -> Option<String> {
  let file = File::open(claude_file(id)?).ok()?;
  BufReader::new(file).lines().take(50).flatten().find_map(|line| {
    let value: Value = serde_json::from_str(&line).ok()?;
    let cwd = value["cwd"].as_str()?;
    Path::new(cwd).is_dir().then(|| cwd.to_string())
  })
}

fn codex_file(id: &str) -> Option<PathBuf> {
  // 지난 기록은 Codex가 압축해 둔다. 둘 다 있으면 이어 쓰는 쪽(압축 전)을 읽는다
  let suffix = format!("{id}.jsonl");
  let packed = format!("{suffix}{PACKED}");
  let mut found = None;
  let mut stack = vec![home().join(r".codex\sessions")];
  while let Some(dir) = stack.pop() {
    for entry in std::fs::read_dir(&dir).into_iter().flatten().flatten() {
      let path = entry.path();
      if path.is_dir() {
        stack.push(path);
      } else if path.to_string_lossy().ends_with(&suffix) {
        return Some(path);
      } else if path.to_string_lossy().ends_with(&packed) {
        found = Some(path);
      }
    }
  }
  found
}

fn file_of(agent: &str, id: &str) -> Option<PathBuf> {
  if agent == "codex" {
    codex_file(id)
  } else {
    claude_file(id)
  }
}

/* ── 줄 읽기 ── */

/// 기록 한 줄과 그 줄이 파일에서 시작하는 자리
type Line = (u64, Value);

/// 파일 끝에서 limit바이트와 그 시작 자리
fn tail_bytes(path: &Path, limit: u64) -> std::io::Result<(Vec<u8>, u64)> {
  let mut file = File::open(path)?;
  let start = file.metadata()?.len().saturating_sub(limit);
  let mut bytes = Vec::new();
  file.seek(SeekFrom::Start(start))?;
  file.read_to_end(&mut bytes)?;
  Ok((bytes, start))
}

/// 압축된 기록을 풀며 끝의 limit바이트만 남긴다. 풀면 수 GB인 기록도 있어 다 담지 않는다
fn unpack_tail(source: impl Read, limit: usize) -> std::io::Result<(Vec<u8>, u64)> {
  let mut decoder = StreamingDecoder::new(source).map_err(std::io::Error::other)?;
  let mut kept = Vec::new();
  let mut start = 0;
  let mut chunk = vec![0; 1 << 20];
  loop {
    let size = decoder.read(&mut chunk)?;
    kept.extend_from_slice(&chunk[..size]);
    if kept.len() > limit * 2 || size == 0 {
      let extra = kept.len().saturating_sub(limit);
      kept.drain(..extra);
      start += extra as u64;
    }
    if size == 0 {
      return Ok((kept, start));
    }
  }
}

/// 끝부분의 줄들. 파일을 처음부터 다 읽었으면 true
fn lines_of(bytes: &[u8], start: u64) -> (Vec<Line>, bool) {
  let mut at = start;
  let mut lines = Vec::new();
  for (index, line) in bytes.split(|byte| *byte == b'\n').enumerate() {
    // 가운데서 잘린 첫 줄은 버린다
    if index > 0 || start == 0 {
      if let Ok(value) = serde_json::from_slice(line) {
        lines.push((at, value));
      }
    }
    at += line.len() as u64 + 1;
  }
  (lines, start == 0)
}

fn str_of<'a>(value: &'a Value, key: &str) -> &'a str {
  value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn parts_of(value: &Value) -> impl Iterator<Item = &Value> {
  value.as_array().into_iter().flatten()
}

/// 사람이 쓴 것이 아닌 글(명령 표시·시스템 안내·지침 묶음)
fn machine_text(text: &str) -> bool {
  const MARKS: &[&str] = &[
    "<command-",
    "<local-command",
    "<system-reminder",
    "<environment_context",
    "<user_instructions",
    "# AGENTS.md",
    "Caveat:",
  ];
  let text = text.trim_start();
  text.is_empty() || MARKS.iter().any(|mark| text.starts_with(mark))
}

/// 도구 한 번을 한 줄로: 명령이면 명령, 파일이면 파일 경로
fn step_line(name: &str, input: &Value) -> String {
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

/// 붙인 파일은 메시지 끝에 「@경로」 줄로 간다 — 다시 읽을 때 글과 첨부로 나눈다
fn split_attachments(text: &str) -> (String, Vec<String>) {
  let is_list = |tail: &str| !tail.is_empty() && tail.lines().all(|line| line.starts_with('@'));
  let (body, tail) = text.rsplit_once("\n\n").unwrap_or(("", text));
  if !is_list(tail) {
    return (text.to_string(), Vec::new());
  }
  (body.to_string(), tail.lines().map(|line| line[1..].to_string()).collect())
}

fn image_at(path: &str) -> HistoryImage {
  HistoryImage {
    name: path.rsplit(['\\', '/']).next().unwrap_or(path).to_string(),
    exists: Path::new(path).is_file(),
    path: path.to_string(),
    kind: IMAGE_KIND,
  }
}

/// 기록 줄 안에 든 nth번째 그림
fn image_in(source: &Path, at: u64, nth: usize, name: &str) -> HistoryImage {
  HistoryImage {
    path: format!("{SHOT}{}|{at}|{nth}|{name}", source.display()),
    name: name.to_string(),
    kind: IMAGE_KIND,
    exists: true,
  }
}

fn is_image(part: &Value) -> bool {
  str_of(part, "type") == "image"
}

/* ── 두 에이전트의 기록 ── */

fn claude_history(source: &Path, lines: &[Line]) -> Vec<HistoryItem> {
  let mut items: Vec<HistoryItem> = Vec::new();
  let mut steps: HashMap<String, usize> = HashMap::new();
  for (at, line) in lines {
    let flag = |key: &str| line.get(key).and_then(Value::as_bool) == Some(true);
    if flag("isMeta") || flag("isCompactSummary") {
      continue;
    }
    let time = str_of(line, "timestamp").to_string();
    let message = &line["message"];
    match str_of(line, "type") {
      "user" => {
        if let Some(text) = message["content"].as_str() {
          push_mine(&mut items, text, time, Vec::new());
          continue;
        }
        let mut texts = Vec::new();
        let mut images = Vec::new();
        let mut nth = 0;
        for part in parts_of(&message["content"]) {
          match str_of(part, "type") {
            "text" if !machine_text(str_of(part, "text")) => texts.push(str_of(part, "text")),
            "image" => {
              images.push(image_in(source, *at, nth, &format!("첨부 이미지 {}", nth + 1)));
              nth += 1;
            }
            "tool_result" => {
              let shots = parts_of(&part["content"]).filter(|part| is_image(part)).count();
              if let Some(step) = steps.get(str_of(part, "tool_use_id")) {
                let step = &mut items[*step];
                step.failed = part["is_error"].as_bool() == Some(true);
                for index in 0..shots {
                  step.images.push(image_in(source, *at, nth + index, "화면 이미지"));
                }
              }
              nth += shots;
            }
            _ => {}
          }
        }
        push_mine(&mut items, &texts.join("\n\n"), time, images);
      }
      "assistant" => {
        let phase = match str_of(message, "stop_reason") {
          "tool_use" => "commentary",
          "end_turn" | "stop_sequence" | "max_tokens" => "final",
          _ => "",
        };
        for part in parts_of(&message["content"]) {
          match str_of(part, "type") {
            "text" if !str_of(part, "text").trim().is_empty() => items.push(HistoryItem {
              role: "agent",
              text: str_of(part, "text").to_string(),
              time: time.clone(),
              phase,
              ..Default::default()
            }),
            "tool_use" => {
              let name = str_of(part, "name");
              let input = &part["input"];
              let written = ["file_path", "notebook_path"]
                .iter()
                .map(|key| str_of(input, key))
                .find(|path| !path.is_empty() && WRITE_TOOLS.contains(&name));
              steps.insert(str_of(part, "id").to_string(), items.len());
              items.push(HistoryItem {
                role: "step",
                text: step_line(name, input),
                time: time.clone(),
                files: written.map(str::to_string).into_iter().collect(),
                ..Default::default()
              });
            }
            _ => {}
          }
        }
      }
      _ => {}
    }
  }
  items
}

fn push_mine(items: &mut Vec<HistoryItem>, text: &str, time: String, images: Vec<HistoryImage>) {
  if machine_text(text) && images.is_empty() {
    return;
  }
  let (text, files) = split_attachments(text);
  items.push(HistoryItem { role: "me", text, time, files, images, ..Default::default() });
}

fn codex_history(lines: &[Line]) -> Vec<HistoryItem> {
  let mut items = Vec::new();
  for (_, line) in lines {
    let payload = &line["payload"];
    if str_of(payload, "type") != "item_completed" {
      continue;
    }
    let item = &payload["item"];
    let time = str_of(line, "timestamp").to_string();
    let text: String = parts_of(&item["content"]).map(|part| str_of(part, "text")).collect();
    let step = |text: String, files: Vec<String>, images: Vec<HistoryImage>| HistoryItem {
      role: "step",
      text,
      time: time.clone(),
      failed: str_of(item, "status") == "failed",
      files,
      images,
      ..Default::default()
    };
    match str_of(item, "type") {
      "UserMessage" => {
        let images = parts_of(&item["content"])
          .filter(|part| str_of(part, "type") == "local_image")
          .map(|part| image_at(&file_url_path(str_of(part, "path"))))
          .collect();
        push_mine(&mut items, &text, time.clone(), images);
      }
      "AgentMessage" if !text.trim().is_empty() => items.push(HistoryItem {
        role: "agent",
        text,
        time: time.clone(),
        phase: match str_of(item, "phase") {
          "commentary" => "commentary",
          "final_answer" => "final",
          _ => "",
        },
        ..Default::default()
      }),
      "CommandExecution" => {
        let command = parts_of(&item["command"]).last().and_then(Value::as_str).unwrap_or("");
        let first = command.lines().next().unwrap_or("");
        items.push(step(format!("명령 · {first}"), Vec::new(), Vec::new()));
      }
      "FileChange" => {
        let files: Vec<String> =
          item["changes"].as_object().map(|all| all.keys().cloned().collect()).unwrap_or_default();
        items.push(step(format!("파일 · {}", files.join(", ")), files, Vec::new()));
      }
      "ImageView" => {
        let path = file_url_path(str_of(item, "path"));
        items.push(step(format!("이미지 열람 · {path}"), Vec::new(), vec![image_at(&path)]));
      }
      "Extension" if str_of(item, "kind") == GENERATED && !str_of(item, "savedPath").is_empty() => {
        items.push(HistoryItem {
          role: "picture",
          time: time.clone(),
          images: vec![image_at(&file_url_path(str_of(item, "savedPath")))],
          ..Default::default()
        });
      }
      _ => {}
    }
  }
  items
}

/* ── 화면이 부르는 것 ── */

fn read(agent: &str, file: &Path, limit: usize) -> Vec<HistoryItem> {
  let mut items = Vec::new();
  let unpacked = file.to_string_lossy().ends_with(PACKED).then(|| {
    let source = File::open(file)?;
    unpack_tail(std::io::BufReader::with_capacity(1 << 20, source), READ_BYTES[2] as usize)
  });
  for size in READ_BYTES {
    let (lines, whole) = match &unpacked {
      Some(Ok((bytes, start))) => {
        let skip = bytes.len().saturating_sub(size as usize);
        lines_of(&bytes[skip..], start + skip as u64)
      }
      Some(Err(_)) => return items,
      None => match tail_bytes(file, size) {
        Ok((bytes, start)) => lines_of(&bytes, start),
        Err(_) => return items,
      },
    };
    items = if agent == "codex" { codex_history(&lines) } else { claude_history(file, &lines) };
    if whole || items.len() >= limit {
      break;
    }
  }
  if items.len() > limit {
    items.drain(..items.len() - limit);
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
    let file = file_of(&agent, &id).ok_or("이 세션의 기록 파일을 찾을 수 없음")?;
    Ok(read(&agent, &file, limit.unwrap_or(200)))
  })
  .await
  .map_err(|err| err.to_string())?
}

/// 세션 기록 파일을 마지막으로 고친 때(밀리초). 다른 앱이 같은 세션에 말했는지 보려고 쓴다.
#[tauri::command]
pub async fn agentchat_touched(agent: String, id: String) -> Result<u64, String> {
  tauri::async_runtime::spawn_blocking(move || {
    let modified = file_of(&agent, &id)
      .and_then(|path| std::fs::metadata(path).ok())
      .and_then(|meta| meta.modified().ok())
      .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok());
    Ok(modified.map_or(0, |since| since.as_millis() as u64))
  })
  .await
  .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::json;

  fn lines(values: Vec<Value>) -> Vec<Line> {
    values.into_iter().enumerate().map(|(index, value)| (index as u64 * 10, value)).collect()
  }

  #[test]
  fn claude_phases_images_and_failures() {
    let read = claude_history(
      Path::new("a.jsonl"),
      &lines(vec![
        json!({ "type": "user", "message": { "content": [
          { "type": "text", "text": "봐줘\n\n@D:\\a\\b.md" }, { "type": "image" }] } }),
        json!({ "type": "assistant", "message": { "stop_reason": "tool_use", "content": [
          { "type": "text", "text": "확인합니다" },
          { "type": "tool_use", "id": "t1", "name": "Write", "input": { "file_path": "D:\\c.md" } }] } }),
        json!({ "type": "user", "message": { "content": [
          { "type": "tool_result", "tool_use_id": "t1", "is_error": true, "content": [
            { "type": "text", "text": "x" }, { "type": "image" }] }] } }),
        json!({ "type": "assistant", "message": { "stop_reason": "end_turn", "content": [
          { "type": "text", "text": "끝" }] } }),
      ]),
    );
    let roles: Vec<_> = read.iter().map(|item| (item.role, item.phase)).collect();
    assert_eq!(roles, [("me", ""), ("agent", "commentary"), ("step", ""), ("agent", "final")]);
    assert_eq!(read[0].text, "봐줘");
    assert_eq!(read[0].files, ["D:\\a\\b.md"]);
    assert_eq!(read[0].images[0].path, format!("{SHOT}a.jsonl|0|0|첨부 이미지 1"));
    assert!(read[2].failed);
    assert_eq!(read[2].files, ["D:\\c.md"]);
    assert_eq!(read[2].images[0].path, format!("{SHOT}a.jsonl|20|0|화면 이미지"));
  }

  #[test]
  fn codex_images_are_plain_paths() {
    let read = codex_history(&lines(vec![
      json!({ "payload": { "type": "item_completed",
        "item": { "type": "ImageView", "path": "file:///D:/%ED%95%9C/a%20b.png" } } }),
      json!({ "payload": { "type": "item_completed",
        "item": { "type": "Extension", "kind": GENERATED, "savedPath": "D:\\c.png" } } }),
    ]));
    assert_eq!(read[0].images[0].path, "D:\\한\\a b.png");
    assert_eq!((read[1].role, read[1].images[0].name.as_str()), ("picture", "c.png"));
  }

  #[test]
  fn packed_tail_keeps_the_end() {
    let source: Vec<u8> = (0..5000).flat_map(|n| format!("{{\"n\":{n}}}\n").into_bytes()).collect();
    let packed = ruzstd::encoding::compress_to_vec(
      source.as_slice(),
      ruzstd::encoding::CompressionLevel::Fastest,
    );
    let (kept, start) = unpack_tail(packed.as_slice(), 1000).unwrap();
    assert_eq!(kept, source[source.len() - 1000..]);
    assert_eq!(start as usize, source.len() - 1000);
    let (lines, whole) = lines_of(&kept, start);
    assert_eq!(lines.last().unwrap().1["n"], 4999);
    assert!(!whole);
  }

  #[test]
  fn attachments_only_when_every_line_is_one() {
    assert_eq!(split_attachments("@D:\\a.md").1, ["D:\\a.md"]);
    assert!(split_attachments("본문\n\n@이름 봐줘\n다음").1.is_empty());
  }
}
