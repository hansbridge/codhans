// 코단스 — 처음 켤 때 B의 저장 자료(설정·깃허브 연결·에이전트 자료·저장 안 한 글·문서 색인)를 복사해 이어 쓴다 (2026-12-07)
use std::fs;
use std::io;
use std::path::Path;

const FROM: &str = "kr.hansbridge.editor.b";
const TO: &str = "kr.hansbridge.editor.c";
const PARTS: [&str; 3] = [
  r"EBWebView\Default\Local Storage",
  r"EBWebView\Default\IndexedDB",
  "agent-docs-index.json",
];

/// 화면 엔진이 뜨기 전에 불러야 한다. C 자료가 이미 있거나 B가 없으면 아무것도 안 한다.
/// 복사가 중간에 실패하면 반쯤 옮긴 자료를 지워 빈 상태로 시작한다(그때는 설정만 따로 이어받는다).
pub fn from_b() {
  let Some(local) = std::env::var_os("LOCALAPPDATA") else {
    return;
  };
  let local = Path::new(&local);
  let (from, to) = (local.join(FROM), local.join(TO));
  if to.join("EBWebView").exists() || !from.join("EBWebView").exists() {
    return;
  }

  let copied = PARTS
    .iter()
    .try_for_each(|part| copy_tree(&from.join(part), &to.join(part)));
  if copied.is_err() {
    let _ = fs::remove_dir_all(to.join("EBWebView"));
  }
}

fn copy_tree(from: &Path, to: &Path) -> io::Result<()> {
  if from.is_file() {
    if let Some(parent) = to.parent() {
      fs::create_dir_all(parent)?;
    }
    return fs::copy(from, to).map(|_| ());
  }
  if !from.exists() {
    return Ok(());
  }

  fs::create_dir_all(to)?;
  for entry in fs::read_dir(from)? {
    let entry = entry?;
    // LOCK은 B가 쓰는 중이라는 표시라 옮기지 않는다
    if entry.file_name() != "LOCK" {
      copy_tree(&entry.path(), &to.join(entry.file_name()))?;
    }
  }
  Ok(())
}
