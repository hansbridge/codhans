// 코단스 — 이 PC 안(127.0.0.1)에서 주고받는 짧은 HTTP 요청: 작업실 브라우저 탭 목록 묻기, 작업실 도구 → 앱 제어 통로 (2026-12-07)
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

/// 응답 상태 번호와 본문을 돌려준다. 연결이 안 되면 오류(앱·브라우저가 아직 안 떠 있음).
pub fn request(
  port: u16,
  method: &str,
  path: &str,
  headers: &[(&str, &str)],
  body: &str,
  wait: Duration,
) -> io::Result<(u16, String)> {
  let address = SocketAddr::from(([127, 0, 0, 1], port));
  let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2))?;
  stream.set_read_timeout(Some(wait))?;

  let mut head = format!(
    "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\
     Content-Type: application/json\r\nContent-Length: {}\r\n",
    body.len()
  );
  for (name, value) in headers {
    head.push_str(&format!("{name}: {value}\r\n"));
  }
  head.push_str("\r\n");
  stream.write_all(head.as_bytes())?;
  stream.write_all(body.as_bytes())?;

  let mut raw = Vec::new();
  let mut chunk = [0u8; 16 * 1024];
  loop {
    let read = stream.read(&mut chunk)?;
    if read == 0 {
      break;
    }
    raw.extend_from_slice(&chunk[..read]);
    if let Some((end, length)) = body_bounds(&raw) {
      if raw.len() >= end + length {
        raw.truncate(end + length);
        break;
      }
    }
  }

  let end = find(&raw, b"\r\n\r\n").ok_or_else(|| io::Error::other("응답이 비었어요"))?;
  let head = String::from_utf8_lossy(&raw[..end]);
  let status = head
    .split_whitespace()
    .nth(1)
    .and_then(|code| code.parse().ok())
    .unwrap_or(0);
  Ok((status, String::from_utf8_lossy(&raw[end + 4..]).into_owned()))
}

pub fn get(port: u16, path: &str) -> io::Result<String> {
  let (status, body) = request(port, "GET", path, &[], "", Duration::from_secs(5))?;
  if status == 200 {
    Ok(body)
  } else {
    Err(io::Error::other(format!("응답 {status}")))
  }
}

/// 머리 끝 위치와 Content-Length(없으면 None — 연결이 닫힐 때까지 읽는다)
fn body_bounds(raw: &[u8]) -> Option<(usize, usize)> {
  let end = find(raw, b"\r\n\r\n")?;
  let head = String::from_utf8_lossy(&raw[..end]).to_lowercase();
  let length = head
    .lines()
    .find_map(|line| line.strip_prefix("content-length:"))?
    .trim()
    .parse()
    .ok()?;
  Some((end + 4, length))
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
  haystack.windows(needle.len()).position(|window| window == needle)
}
