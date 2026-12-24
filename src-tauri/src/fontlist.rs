// 코단스 — 이 PC에 설치된 글꼴 목록: PDF에 없는 글자를 같은 글꼴로 채우고 글꼴 고르기에 보이려고 이름표만 읽는다 (2026-12-24)
use serde::Serialize;
use std::fs::{self, File};
use std::io::{BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const KOREAN: u16 = 0x0412;
const ENGLISH: u16 = 0x0409;
const WINDOWS: u16 = 3;

/// 이름표의 항목 번호: 1 계열, 4 전체 이름, 6 포스트스크립트 이름, 16 굵기를 묶은 계열
const NAMES: [u16; 4] = [1, 4, 6, 16];

#[derive(Serialize, Debug)]
pub struct Font {
  path: PathBuf,
  index: usize,
  /// 찾을 때 쓰는 이름들. 공백·이음표를 빼고 소문자로
  names: Vec<String>,
  family: String,
  bold: bool,
  italic: bool,
}

struct Source(BufReader<File>);

impl Source {
  fn bytes(&mut self, at: u64, count: usize) -> Option<Vec<u8>> {
    let mut bytes = vec![0; count];
    self.0.seek(SeekFrom::Start(at)).ok()?;
    self.0.read_exact(&mut bytes).ok()?;
    Some(bytes)
  }
}

fn u16_at(bytes: &[u8], at: usize) -> Option<u16> {
  Some(u16::from_be_bytes(bytes.get(at..at + 2)?.try_into().ok()?))
}

fn u32_at(bytes: &[u8], at: usize) -> Option<u32> {
  Some(u32::from_be_bytes(bytes.get(at..at + 4)?.try_into().ok()?))
}

fn plain(name: &str) -> String {
  name.to_lowercase().chars().filter(|c| !c.is_whitespace() && !"-_,".contains(*c)).collect()
}

/// 이름표에서 (항목, 언어, 이름)
fn names_of(table: &[u8]) -> Option<Vec<(u16, u16, String)>> {
  let count = u16_at(table, 2)? as usize;
  let texts = u16_at(table, 4)? as usize;
  let mut names = Vec::new();
  for record in (0..count).map(|index| 6 + index * 12) {
    let [platform, language, id, length, offset] =
      [0, 4, 6, 8, 10].map(|at| u16_at(table, record + at).unwrap_or(0));
    if platform != WINDOWS || !NAMES.contains(&id) {
      continue;
    }
    let start = texts + offset as usize;
    let Some(raw) = table.get(start..start + length as usize) else { continue };
    let units: Vec<u16> = raw.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
    names.push((id, language, String::from_utf16_lossy(&units)));
  }
  Some(names)
}

fn face(source: &mut Source, path: &Path, index: usize, start: u32) -> Option<Font> {
  let start = u64::from(start);
  let count = u16_at(&source.bytes(start + 4, 2)?, 0)? as usize;
  let tables = source.bytes(start + 12, count * 16)?;
  let find = |tag: &[u8]| {
    let record = tables.chunks_exact(16).find(|record| &record[..4] == tag)?;
    Some((u64::from(u32_at(record, 8)?), u32_at(record, 12)? as usize))
  };

  let (at, length) = find(b"name")?;
  let names = names_of(&source.bytes(at, length.min(1 << 20))?)?;
  let pick = |id, language| names.iter().find(|name| (name.0, name.1) == (id, language));
  let family = pick(16, KOREAN)
    .or_else(|| pick(1, KOREAN))
    .or_else(|| pick(16, ENGLISH))
    .or_else(|| pick(1, ENGLISH))
    .or_else(|| names.first())?
    .2
    .clone();

  let look = find(b"OS/2").and_then(|(at, _)| source.bytes(at, 64)).unwrap_or(vec![0; 64]);
  let (weight, style) = (u16_at(&look, 4)?, u16_at(&look, 62)?);
  let mut plain_names: Vec<String> = names.iter().map(|name| plain(&name.2)).collect();
  plain_names.sort();
  plain_names.dedup();
  Some(Font {
    path: path.into(),
    index,
    names: plain_names,
    family,
    bold: weight >= 600 || style & 0x20 != 0,
    italic: style & 1 != 0,
  })
}

fn read(path: &Path) -> Option<Vec<Font>> {
  let mut source = Source(BufReader::new(File::open(path).ok()?));
  let head = source.bytes(0, 12)?;
  if &head[..4] != b"ttcf" {
    return Some(face(&mut source, path, 0, 0).into_iter().collect());
  }
  let count = (u32_at(&head, 8)? as usize).min(64);
  let starts = source.bytes(12, count * 4)?;
  let fonts = (0..count).filter_map(|index| {
    let start = u32_at(&starts, index * 4)?;
    face(&mut source, path, index, start)
  });
  Some(fonts.collect())
}

/// 모든 사용자 글꼴과, 관리자 권한 없이 이 사용자만 설치한 글꼴
fn folders() -> Vec<PathBuf> {
  let system = std::env::var_os("WINDIR").map(|root| PathBuf::from(root).join("Fonts"));
  let own = std::env::var_os("LOCALAPPDATA")
    .map(|root| PathBuf::from(root).join("Microsoft").join("Windows").join("Fonts"));
  system.into_iter().chain(own).collect()
}

#[tauri::command(async)]
pub fn installed_fonts() -> Vec<Font> {
  let is_font = |path: &PathBuf| {
    let extension = path.extension().map(|text| text.to_ascii_lowercase());
    matches!(extension.as_deref().and_then(|text| text.to_str()), Some("ttf" | "ttc" | "otf"))
  };
  folders()
    .iter()
    .filter_map(|folder| fs::read_dir(folder).ok())
    .flat_map(|entries| entries.flatten().map(|entry| entry.path()))
    .filter(is_font)
    .filter_map(|path| read(&path))
    .flatten()
    .collect()
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn 맑은_고딕을_한글과_영문_이름으로_찾는다() {
    let fonts = installed_fonts();
    let found = |name: &str, right: fn(&Font) -> bool| {
      fonts.iter().any(|font| font.names.iter().any(|known| known == name) && right(font))
    };
    assert!(found("맑은고딕", |_| true));
    assert!(found("malgungothic", |font| font.family == "맑은 고딕" && !font.bold));
    assert!(found("malgungothicbold", |font| font.bold));
  }
}
