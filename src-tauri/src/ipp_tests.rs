// 코단스 — IPP 시험: 요청 바이트, 응답 읽기, 가짜 프린터를 상대로 한 전송·취소·끊김. 실제 프린터에는 보내지 않는다.
// 실행: rustc --test --edition 2021 src-tauri/src/ipp.rs (2026-12-24)
use super::*;
use std::net::TcpListener;
use std::sync::atomic::AtomicI32;
use std::sync::Arc;

const UUID: &str = "urn:uuid:test-printer";

/* ── 가짜 프린터 ── */

#[derive(Clone, Copy, PartialEq)]
enum Mood {
  Normal,
  /// 작업 만들기·문서 보내기가 없어 한 번에 받는다
  OneStep,
  /// 문서를 받다가 끊고, 작업은 받다 만 상태로 남는다
  Cut,
  /// 한 번에 받는 프린터가 문서를 받다가 끊고 꺼진다
  Dies,
  /// 한 번에 받는 프린터가 답을 끊고, 작업 목록도 알려 주지 않는다
  Hides,
  /// 한 번에 받는 프린터가 답을 끊고, 작업 목록은 비어 있다
  Loses,
  /// 답을 끊은 작업이 목록에 늦게 나타난다
  Late,
  Refuse,
  /// 끝난 작업을 목록에서 바로 지운다
  Forgets,
  /// 용지가 떨어져 받기를 멈춘다. 취소하면 풀린다
  Stuck,
}

#[derive(Default)]
struct Seen {
  documents: AtomicI32,
  polls: AtomicI32,
  canceled: AtomicBool,
  bytes: Mutex<Vec<(u16, Vec<u8>)>>,
}

fn attributes(status: u16, groups: &[(u8, Vec<(u8, &str, Vec<u8>)>)]) -> Vec<u8> {
  let mut message = Message(vec![2, 0]);
  message.0.extend(status.to_be_bytes());
  message.0.extend(1i32.to_be_bytes());
  for (group, items) in groups {
    message.0.push(*group);
    for (tag, name, value) in items {
      message.put(*tag, name, value);
    }
  }
  message.finish()
}

fn number(value: i32) -> Vec<u8> {
  value.to_be_bytes().to_vec()
}

fn read_request(stream: &TcpStream, limit: usize) -> Option<(usize, Vec<u8>)> {
  let mut reader = BufReader::new(stream);
  let mut length = 0;
  loop {
    let mut line = String::new();
    if reader.read_line(&mut line).ok()? == 0 {
      return None;
    }
    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
      length = value.trim().parse().ok()?;
    }
    if line == "\r\n" {
      break;
    }
  }
  // 미리 읽어 둔 것까지 돌려줘야 나머지를 스트림에서 이어 읽을 수 있다
  let mut body = vec![0; length.min(limit)];
  reader.read_exact(&mut body).ok()?;
  body.extend(reader.buffer());
  Some((length, body))
}

fn printer(mood: Mood) -> (Address, Arc<Seen>) {
  let listener = TcpListener::bind("127.0.0.1:0").unwrap();
  let port = listener.local_addr().unwrap().port();
  let seen = Arc::new(Seen::default());
  let shared = seen.clone();
  std::thread::spawn(move || {
    for stream in listener.incoming().flatten() {
      let seen = shared.clone();
      if mood == Mood::Dies && seen.documents.load(Ordering::Relaxed) > 0 {
        continue;
      }
      std::thread::spawn(move || answer(mood, &seen, stream));
    }
  });
  (Address::parse(&format!("127.0.0.1:{port}")).unwrap(), seen)
}

fn answer(mood: Mood, seen: &Seen, mut stream: TcpStream) {
  let Some((length, body)) = read_request(&stream, 4096) else { return };
  let operation = u16::from_be_bytes([body[2], body[3]]);
  let mut body = body;
  if matches!(operation, PRINT_JOB | SEND_DOCUMENT) {
    seen.documents.fetch_add(1, Ordering::Relaxed);
    if matches!(mood, Mood::Cut | Mood::Dies | Mood::Hides | Mood::Loses | Mood::Late) {
      return;
    }
    while mood == Mood::Stuck && !seen.canceled.load(Ordering::Relaxed) {
      std::thread::sleep(Duration::from_millis(50));
    }
    let mut rest = vec![0; 65536];
    while body.len() < length {
      match stream.read(&mut rest) {
        Ok(count) if count > 0 => body.extend(&rest[..count]),
        _ => return,
      }
    }
  }
  seen.bytes.lock().unwrap().push((operation, body));
  let text = |value: &str| value.as_bytes().to_vec();
  let state = |state: i32, pages: i32| {
    let items = vec![
      (TAG_INTEGER, "job-id", number(77)),
      (TAG_ENUM, "job-state", number(state)),
      (TAG_KEYWORD, "job-state-reasons", text("none")),
      (TAG_INTEGER, "job-impressions-completed", number(pages)),
    ];
    attributes(0, &[(GROUP_JOB, items)])
  };
  let reply = match operation {
    GET_PRINTER => {
      let mut items = vec![
        (TAG_URI, "printer-uuid", text(UUID)),
        (TAG_KEYWORD, "printer-state-reasons", text("media-empty")),
        (TAG_KEYWORD, "sides-supported", text("one-sided")),
        (TAG_KEYWORD, "", text("two-sided-long-edge")),
        (TAG_KEYWORD, "multiple-document-handling-supported", text(COLLATED)),
        (TAG_ENUM, "operations-supported", number(2)),
        (TAG_ENUM, "", number(4)),
      ];
      if !matches!(mood, Mood::OneStep | Mood::Dies | Mood::Hides | Mood::Loses | Mood::Late) {
        items.push((TAG_ENUM, "", number(5)));
        items.push((TAG_ENUM, "", number(6)));
      }
      attributes(0, &[(0x04, items)])
    }
    GET_JOBS if mood == Mood::Hides => attributes(0x0401, &[]),
    GET_JOBS if mood == Mood::Late => match seen.polls.fetch_add(1, Ordering::Relaxed) {
      0..4 => attributes(0, &[]),
      _ => attributes(0, &[(GROUP_JOB, vec![
        (TAG_INTEGER, "job-id", number(77)),
        (TAG_NAME, "job-name", text("문서 3F2A")),
      ])]),
    },
    GET_JOB if mood == Mood::Late && !seen.canceled.load(Ordering::Relaxed) => state(3, 0),
    GET_JOBS if mood == Mood::Loses => attributes(0, &[]),
    VALIDATE_JOB if mood == Mood::Refuse => attributes(0x040a, &[]),
    CANCEL_JOB => {
      seen.canceled.store(true, Ordering::Relaxed);
      attributes(0, &[])
    }
    GET_JOB if seen.canceled.load(Ordering::Relaxed) => state(7, 0),
    GET_JOB if mood == Mood::Stuck => state(6, 2),
    GET_JOB if mood == Mood::Cut => state(8, 0),
    GET_JOB => match seen.polls.fetch_add(1, Ordering::Relaxed) {
      0 => state(5, 3),
      _ if mood == Mood::Forgets => attributes(NOT_FOUND, &[]),
      _ => state(9, 8),
    },
    _ => state(3, 0),
  };
  // 조각으로 나눠 답하는 프린터도 있다
  let _ = stream.write_all(b"HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n");
  for part in reply.chunks(40) {
    let _ = stream.write_all(format!("{:x}\r\n", part.len()).as_bytes());
    let _ = stream.write_all(&[part, b"\r\n"].concat());
  }
  let _ = stream.write_all(b"0\r\n\r\n");
}

fn ticket() -> Ticket {
  Ticket {
    name: "문서 3F2A".into(),
    format: "application/pdf".into(),
    copies: 2,
    sides: "two-sided-long-edge".into(),
    color: "color".into(),
    media: "iso_a4_210x297mm".into(),
    ranges: vec![(1, 3), (5, 5)],
  }
}

/// 문서 하나를 가짜 프린터에 보내고 결과를 돌려준다. during: 보내는 동안 할 일
fn print(address: &Address, uuid: &str, size: usize, during: impl FnOnce(&Job)) -> Status {
  static COUNT: AtomicI32 = AtomicI32::new(0);
  let name = format!("ipp-test-{}-{}", std::process::id(), COUNT.fetch_add(1, Ordering::Relaxed));
  let path = std::env::temp_dir().join(name);
  std::fs::write(&path, vec![7u8; size]).unwrap();
  let job = Job::default();
  std::thread::scope(|scope| {
    scope.spawn(|| job.run(address, uuid, &ticket(), &path));
    during(&job);
  });
  let _ = std::fs::remove_file(path);
  job.status()
}

/* ── 시험 ── */

#[test]
fn addresses() {
  let full = Address::parse("http://172.30.1.70:631/ipp/print").unwrap();
  assert_eq!(Address::parse("ipp://172.30.1.70/ipp/print").unwrap(), full);
  assert_eq!(Address::parse(" 172.30.1.70 ").unwrap(), full);
  assert_eq!(Address::parse("SEC842519DFFB43").unwrap().host, "SEC842519DFFB43");
  assert_eq!(Address::parse("[fe80::1]:631/ipp").unwrap().host, "[fe80::1]");
  for wrong in ["", "https://a/b", "a b", "1.2.3.4:port", "a\r\nHost: b"] {
    assert!(Address::parse(wrong).is_none(), "{wrong:?}");
  }
}

#[test]
fn request_bytes() {
  let address = Address::parse("1.2.3.4").unwrap();
  let request = printer_request(&address);
  assert_eq!(&request[..9], &[1, 1, 0, 0x0b, 0, 0, 0, 1, GROUP_OPERATION]);
  assert_eq!(request.last(), Some(&GROUP_END));
  let read = Reply::parse(&request).unwrap();
  let order: Vec<_> = read.attributes.iter().take(3).map(|item| item.name.as_str()).collect();
  assert_eq!(order, ["attributes-charset", "attributes-natural-language", "printer-uri"]);
  assert_eq!(read.text("printer-uri"), "ipp://1.2.3.4:631/ipp/print");
}

#[test]
fn normal_job() {
  let (address, seen) = printer(Mood::Normal);
  let status = print(&address, UUID, 300_000, |_| {});
  assert_eq!((status.phase, status.job, status.pages), (phase::DONE, Some(77), 8));
  assert_eq!((status.sent, status.total), (300_000, 300_000));
  let bytes = seen.bytes.lock().unwrap();
  let body = |operation: u16| bytes.iter().find(|item| item.0 == operation).unwrap().1.clone();
  let create = Reply::parse(&body(CREATE_JOB)).unwrap();
  assert_eq!(create.text("job-name"), "문서 3F2A");
  assert_eq!(create.text("sides"), "two-sided-long-edge");
  assert_eq!(create.integer("copies"), Some(2));
  assert_eq!(create.text("multiple-document-handling"), COLLATED);
  // 프린터가 알린 적 없는 항목은 보내지 않는다
  assert!(create.first("print-color-mode").is_none() && create.first("page-ranges").is_none());
  let document = body(SEND_DOCUMENT);
  assert!(document.ends_with(&vec![7u8; 300_000]));
  assert_eq!(Reply::parse(&document).unwrap().first("last-document"), Some(&Value::Boolean(true)));
}

#[test]
fn one_step_job() {
  let (address, seen) = printer(Mood::OneStep);
  let status = print(&address, UUID, 1000, |_| {});
  assert_eq!((status.phase, status.job), (phase::DONE, Some(77)));
  assert_eq!(seen.documents.load(Ordering::Relaxed), 1);
}

#[test]
fn never_sends_twice() {
  let (address, seen) = printer(Mood::Cut);
  let status = print(&address, UUID, 4_000_000, |_| {});
  assert_eq!(status.phase, phase::ABORTED);
  assert_eq!(seen.documents.load(Ordering::Relaxed), 1);

  let (address, seen) = printer(Mood::Dies);
  let status = print(&address, UUID, 4_000_000, |job| {
    while job.status().phase != phase::UNCLEAR {
      std::thread::sleep(Duration::from_millis(50));
    }
    job.leave();
  });
  assert_eq!(status.phase, phase::UNCLEAR);
  assert_eq!(seen.documents.load(Ordering::Relaxed), 1);
}

/// 다시 인쇄를 권하는 답(none)은 두 목록을 다 받아 작업이 없을 때만
#[test]
fn unknown_is_not_missing() {
  for (mood, expected) in [(Mood::Hides, "unlisted"), (Mood::Loses, "none")] {
    let (address, seen) = printer(mood);
    let status = print(&address, UUID, 4_000_000, |job| {
      while !matches!(job.status().detail.as_str(), "unlisted" | "none" | "silent") {
        std::thread::sleep(Duration::from_millis(50));
      }
      job.leave();
    });
    assert_eq!((status.phase, status.detail.as_str()), (phase::UNCLEAR, expected));
    assert_eq!(seen.documents.load(Ordering::Relaxed), 1);
  }
}

#[test]
fn cancels_a_job_found_later() {
  let (address, seen) = printer(Mood::Late);
  let status = print(&address, UUID, 4_000_000, |job| {
    while job.status().phase != phase::UNCLEAR {
      std::thread::sleep(Duration::from_millis(20));
    }
    job.cancel();
  });
  assert_eq!(status.phase, phase::CANCELED);
  assert!(seen.canceled.load(Ordering::Relaxed));
}

#[test]
fn cancel_while_printer_is_stuck() {
  let (address, _) = printer(Mood::Stuck);
  let status = print(&address, UUID, 20_000_000, |job| {
    while job.status().pages != 2 {
      std::thread::sleep(Duration::from_millis(50));
    }
    let status = job.status();
    assert_eq!((status.phase, status.reasons.as_slice()), (phase::SEND, &["media-empty".to_string()][..]));
    assert!(status.sent < status.total);
    job.cancel();
  });
  assert_eq!(status.phase, phase::CANCELED);
}

#[test]
fn completion_only_when_printer_says_so() {
  let (address, _) = printer(Mood::Forgets);
  assert_eq!(print(&address, UUID, 1000, |_| {}).phase, phase::SENT);
}

#[test]
fn nothing_sent() {
  let (address, seen) = printer(Mood::Refuse);
  let status = print(&address, UUID, 1000, |_| {});
  assert_eq!((status.phase, status.detail.as_str()), (phase::REJECTED, "0x040a"));
  assert_eq!(print(&address, "urn:uuid:someone-else", 1000, |_| {}).phase, phase::OTHER);
  assert_eq!(seen.documents.load(Ordering::Relaxed), 0);

  let closed = Address::parse("127.0.0.1:9").unwrap();
  assert_eq!(print(&closed, UUID, 1000, |_| {}).phase, phase::OFFLINE);
}

#[test]
fn broken_replies() {
  let reply = attributes(0, &[(0x04, vec![(TAG_NAME, "printer-name", b"HP".to_vec())])]);
  for end in 0..reply.len() {
    assert!(Reply::parse(&reply[..end]).is_none());
  }
}

#[test]
fn finds_job_by_name() {
  let job = |id: i32, name: &str| {
    let items = vec![
      (TAG_INTEGER, "job-id", number(id)),
      (TAG_NAME, "job-name", name.as_bytes().to_vec()),
    ];
    (GROUP_JOB, items)
  };
  let reply = Reply::parse(&attributes(0, &[job(5, "문서 AAAA"), job(6, "문서 3F2A")])).unwrap();
  assert_eq!(reply.job_named("문서 3F2A"), Some(6));
  assert_eq!(reply.job_named("문서 없음"), None);
}
