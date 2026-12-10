// 코단스 — 에이전트에게 늘 붙는 안내: 앱과 함께 오는 공유 지침 + 이 PC 사용자가 쓴 내 지침,
// 긴 절차는 스킬 폴더로, 작업실 도구는 그 대화에만 붙인다. 전역 설정 파일은 건드리지 않는다 (2026-12-09)
use serde::Serialize;
use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::path::BaseDirectory;
use tauri::{AppHandle, Manager};

use crate::workroom;

const MY_GUIDE_LIMIT: usize = 20_000;

fn resource(app: &AppHandle, relative: &str) -> Option<PathBuf> {
  let path = app.path().resolve(relative, BaseDirectory::Resource).ok()?;
  let path = PathBuf::from(path.to_string_lossy().trim_start_matches(r"\\?\"));
  path.exists().then_some(path)
}

fn guide_dir() -> PathBuf {
  workroom::data_dir().join("guide")
}

fn my_guide_path() -> PathBuf {
  guide_dir().join("내안내.md")
}

fn shared_guide(app: &AppHandle) -> String {
  resource(app, "agent/공유안내.md")
    .and_then(|path| fs::read_to_string(path).ok())
    .unwrap_or_default()
}

fn my_guide() -> String {
  fs::read_to_string(my_guide_path()).unwrap_or_default()
}

/// 두 안내를 하나로: 공유 지침 뒤에 이 PC 사용자의 안내
fn combined(app: &AppHandle) -> String {
  let mine = my_guide();
  let mut text = shared_guide(app);
  if !mine.trim().is_empty() {
    text.push_str("\n\n# 이 PC 사용자가 정한 지침\n\n");
    text.push_str(mine.trim());
    text.push('\n');
  }
  text
}

/// Claude에 줄 안내 파일. 띄울 때마다 새로 써서 방금 고친 내 지침이 바로 붙는다
pub fn claude_guide_file(app: &AppHandle) -> Option<PathBuf> {
  let text = combined(app);
  if text.trim().is_empty() {
    return None;
  }
  let path = guide_dir().join("합친안내.md");
  fs::create_dir_all(guide_dir()).ok()?;
  fs::write(&path, text).ok()?;
  Some(path)
}

/// 내 스킬 자리. skills 아래에 폴더(SKILL.md)를 두면 다음 대화부터 붙는다
fn my_plugin_dir() -> PathBuf {
  guide_dir().join("plugin")
}

fn skill_names(plugin: &Path) -> Vec<String> {
  let Ok(entries) = fs::read_dir(plugin.join("skills")) else {
    return Vec::new();
  };
  let mut names: Vec<String> = entries
    .flatten()
    .filter(|entry| entry.path().join("SKILL.md").is_file())
    .map(|entry| entry.file_name().to_string_lossy().into_owned())
    .collect();
  names.sort();
  names
}

/// 긴 절차를 담은 스킬 묶음: 앱과 함께 오는 것, 이 PC 사용자의 것(스킬이 있을 때만)
pub fn plugin_dirs(app: &AppHandle) -> Vec<PathBuf> {
  let mut dirs: Vec<PathBuf> = resource(app, "agent/plugin").into_iter().collect();
  let mine = my_plugin_dir();
  if !skill_names(&mine).is_empty() {
    let manifest = mine.join(".claude-plugin").join("plugin.json");
    if !manifest.exists() {
      let _ = fs::create_dir_all(manifest.parent().unwrap_or(&mine));
      let _ = fs::write(&manifest, r#"{ "name": "hanseditor-mine", "version": "1.0.0" }"#);
    }
    dirs.push(mine);
  }
  dirs
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionExtras {
  instructions: String,
  servers: Map<String, Value>,
  skills_roots: Vec<String>,
}

/// Codex 스레드를 열 때 화면 쪽이 함께 넘기는 것
#[tauri::command]
pub fn agent_session_extras(app: AppHandle, kind: String) -> SessionExtras {
  SessionExtras {
    instructions: combined(&app),
    servers: crate::agentlink::session_servers(&kind),
    skills_roots: plugin_dirs(&app)
      .iter()
      .map(|dir| dir.join("skills").to_string_lossy().into_owned())
      .collect(),
  }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuideInfo {
  shared: String,
  shared_skills: Vec<String>,
  mine: String,
  my_skills: Vec<String>,
  my_skills_dir: String,
}

#[tauri::command]
pub fn agent_guide_read(app: AppHandle) -> GuideInfo {
  let skills = my_plugin_dir().join("skills");
  let _ = fs::create_dir_all(&skills);
  GuideInfo {
    shared: shared_guide(&app),
    shared_skills: resource(&app, "agent/plugin").map(|dir| skill_names(&dir)).unwrap_or_default(),
    mine: my_guide(),
    my_skills: skill_names(&my_plugin_dir()),
    my_skills_dir: skills.to_string_lossy().into_owned(),
  }
}

#[tauri::command]
pub fn agent_guide_save(text: String) -> Result<(), String> {
  if text.len() > MY_GUIDE_LIMIT {
    return Err("내 지침이 너무 길어요 — 2만 자 이내로 줄여 주세요".into());
  }
  fs::create_dir_all(guide_dir()).map_err(|err| err.to_string())?;
  fs::write(my_guide_path(), text).map_err(|err| err.to_string())
}
