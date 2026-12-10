// 코단스 — key_run: 보관함 값을 환경 변수로 넣어 명령을 창 없이 돌리고, 출력에서 값(base64·주소 인코딩 등 여러 모양 포함)을
// ••••로 가려 돌려준다. 값을 찍으려는 명령은 돌리지 않고 사장님 차례에 올린다. 실행 기록에는 키 이름과 명령만 남는다 (2026-12-07)
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine;
use serde_json::{json, Value};
use std::io::Read;
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Receiver};
use std::time::{Duration, Instant};
use tauri::AppHandle;

use crate::keyvault;
use crate::live::job;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_SUSPENDED: u32 = 0x0000_0004;
const MASK: &str = "••••";
const DEFAULT_TIMEOUT: u64 = 600;
/// 표준 출력·오류 출력마다 에이전트에게 돌려줄 글자 수(넘으면 뒤쪽만)
const ANSWER_CHARS: usize = 20_000;
const CAPTURE_BYTES: usize = 4 * 1024 * 1024;
/// 한글이 깨지지 않게 PowerShell 출력은 UTF-8로
const POWERSHELL_HEAD: &str =
  "$ProgressPreference='SilentlyContinue'; [Console]::OutputEncoding=[Text.Encoding]::UTF8; $OutputEncoding=[Text.Encoding]::UTF8\n";

/* ── 값을 찍으려는 명령 알아보기 ── */

/// 이 말로 시작하는 문장이 키 이름을 담으면 값을 찍는다고 본다
const PRINT_WORDS: [&str; 20] = [
  "echo", "printf", "print", "write", "write-output", "write-host", "write-information",
  "write-warning", "write-error", "write-verbose", "write-debug", "out-host", "out-file",
  "out-string", "set-content", "add-content", "tee", "tee-object", "set-clipboard", "clip",
];
/// 문장 안에 있으면 찍는 것으로 보는 호출
const PRINT_CALLS: [&str; 8] = [
  "console.log", "console.error", "console.info", "print(", "println", "puts ", "process.stdout.write",
  "system.out",
];
/// 환경 변수를 통째로 찍는 PowerShell 명령(env: 드라이브를 읽음)
const ENV_DRIVE_READERS: [&str; 10] = [
  "get-childitem", "gci", "ls", "dir", "get-item", "gi", "get-content", "gc", "cat", "get-itemproperty",
];

fn has_word(text: &str, word: &str) -> bool {
  let is_part = |c: char| c.is_ascii_alphanumeric() || c == '_';
  text.match_indices(word).any(|(at, _)| {
    let before = text[..at].chars().next_back().is_none_or(|c| !is_part(c));
    let after = text[at + word.len()..].chars().next().is_none_or(|c| !is_part(c));
    before && after
  })
}

/// 값을 찍으려는 명령이면 그 까닭을 돌려준다. envs는 소문자 환경 변수 이름
pub fn printing(command: &str, envs: &[String]) -> Option<String> {
  let lower = command.to_lowercase();
  if lower.contains("getenvironmentvariables") {
    return Some("환경 변수 전체를 읽는 명령이에요".into());
  }
  for marker in ["process.env)", "process.env,", "os.environ)", "os.environ,"] {
    if lower.contains(marker) {
      return Some("환경 변수 전체를 출력하는 명령이에요".into());
    }
  }
  for segment in lower.split(['\n', '\r', ';', '|', '&']) {
    let segment = segment.trim();
    let mut words = segment.split_whitespace();
    let first = words
      .next()
      .unwrap_or("")
      .trim_start_matches('@')
      .trim_matches(|c| c == '"' || c == '\'')
      .trim_end_matches(".exe")
      .to_string();
    let rest: Vec<&str> = words.collect();

    let dumps = match first.as_str() {
      "printenv" => true,
      "env" => rest.iter().all(|word| word.contains('=') || word.starts_with('-')),
      "set" => rest.is_empty() || (rest.len() == 1 && !rest[0].contains('=') && !rest[0].starts_with(['-', '/'])),
      "export" | "declare" | "typeset" => rest.is_empty() || rest.iter().any(|word| *word == "-p" || *word == "-x"),
      word => ENV_DRIVE_READERS.contains(&word) && segment.contains("env:"),
    };
    if dumps {
      return Some(format!("환경 변수를 출력하는 명령이에요({first})"));
    }

    let Some(env) = envs.iter().find(|env| has_word(segment, env)) else {
      continue;
    };
    let speaks = PRINT_WORDS.contains(&first.as_str()) || PRINT_CALLS.iter().any(|call| segment.contains(call));
    // PowerShell은 식만 있는 문장(따옴표 글, 대입 없는 변수)을 그대로 찍는다
    let bare = segment.starts_with(['"', '\'']) || (segment.starts_with('$') && !segment.contains('='));
    let cmd_bare = segment.trim_matches('"') == format!("%{env}%");
    if speaks || bare || cmd_bare {
      return Some(format!("키 값({})을 화면에 출력할 수 있는 명령이에요", env.to_uppercase()));
    }
  }
  None
}

/* ── 가리기 ── */

fn percent(value: &str, plus_for_space: bool) -> String {
  value
    .bytes()
    .map(|byte| match byte {
      b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (byte as char).to_string(),
      b' ' if plus_for_space => "+".into(),
      _ => format!("%{byte:02X}"),
    })
    .collect()
}

/// 값이 출력에 나올 수 있는 모양들: 그대로, base64(표준·주소용, 앞뒤 글과 붙어 인코딩된 가운데 토막까지), 주소 인코딩, 16진수, JSON 글
pub fn shapes(value: &str) -> Vec<String> {
  let mut list = Vec::new();
  if value.chars().count() >= 3 {
    list.push(value.to_string());
  }
  if value.len() >= 6 {
    let bytes = value.as_bytes();
    for engine in [STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD] {
      list.push(engine.encode(bytes));
    }
    // 「아이디:토큰」처럼 다른 글 뒤에 붙어 인코딩돼도 값이 차지한 글자는 앞 글 길이(3으로 나눈 나머지)에만 달렸다
    for offset in 0..3 {
      let mut padded = vec![0u8; offset];
      padded.extend_from_slice(bytes);
      let text = STANDARD_NO_PAD.encode(&padded);
      let (start, end) = ((offset * 8).div_ceil(6), padded.len() * 8 / 6);
      if end >= start + 6 {
        let middle = &text[start..end];
        list.push(middle.to_string());
        list.push(middle.replace('+', "-").replace('/', "_"));
      }
    }
    list.push(percent(value, false));
    list.push(percent(value, true));
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    list.push(hex.to_uppercase());
    list.push(hex);
    if let Ok(quoted) = serde_json::to_string(value) {
      list.push(quoted[1..quoted.len() - 1].to_string());
    }
  }
  list.sort_by_key(|shape| std::cmp::Reverse(shape.len()));
  list.dedup();
  list
}

pub fn mask(text: &str, shapes: &[String]) -> String {
  shapes
    .iter()
    .fold(text.to_string(), |text, shape| text.replace(shape.as_str(), MASK))
}

/* ── 실행 ── */

fn decode(bytes: &[u8]) -> String {
  match std::str::from_utf8(bytes) {
    Ok(text) => text.to_string(),
    Err(_) => encoding_rs::EUC_KR.decode(bytes).0.into_owned(),
  }
}

fn bash_path() -> Option<PathBuf> {
  let candidates = [
    std::env::var_os("HANSEDITOR_BASH").map(PathBuf::from),
    std::env::var_os("ProgramFiles").map(|dir| PathBuf::from(dir).join("Git").join("bin").join("bash.exe")),
    std::env::var_os("LOCALAPPDATA").map(|dir| {
      PathBuf::from(dir).join("Programs").join("Git").join("bin").join("bash.exe")
    }),
  ];
  candidates.into_iter().flatten().find(|path| path.is_file())
}

fn command_for(shell: &str, command: &str) -> Result<Command, String> {
  match shell {
    "powershell" => {
      let script: Vec<u8> = format!("{POWERSHELL_HEAD}{command}")
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
      let mut process = Command::new("powershell.exe");
      process.args([
        "-NoLogo",
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        &STANDARD.encode(script),
      ]);
      Ok(process)
    }
    "cmd" => {
      let mut process = Command::new(std::env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into()));
      process.raw_arg(format!("/d /s /c \"{command}\""));
      Ok(process)
    }
    "bash" => {
      let bash = bash_path().ok_or("이 PC에서 bash(Git Bash)를 찾지 못했어요 — shell을 powershell이나 cmd로 하세요")?;
      let mut process = Command::new(bash);
      process.args(["-c", command]);
      Ok(process)
    }
    _ => Err("shell은 powershell·cmd·bash 중 하나예요".into()),
  }
}

/// 출력 통로를 끝까지 읽는다(너무 길면 앞부분만 모으고 나머지는 흘려보낸다 — 막히지 않게)
fn drain(mut pipe: impl Read + Send + 'static) -> Receiver<Vec<u8>> {
  let (sender, receiver) = channel();
  std::thread::spawn(move || {
    let mut kept = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    while let Ok(read) = pipe.read(&mut chunk) {
      if read == 0 {
        break;
      }
      if kept.len() < CAPTURE_BYTES {
        kept.extend_from_slice(&chunk[..read]);
      }
    }
    let _ = sender.send(kept);
  });
  receiver
}

struct Finished {
  code: Option<i32>,
  stdout: String,
  stderr: String,
  timed_out: bool,
  elapsed: Duration,
}

fn execute(shell: &str, command: &str, cwd: &Path, envs: &[(String, String)], limit: Duration) -> Result<Finished, String> {
  let mut process = command_for(shell, command)?;
  let started = Instant::now();
  // 멈춘 채로 만들어 묶음(job)에 넣은 뒤 깨운다 — 시간이 다 되면 자식 프로세스까지 한 번에 끈다
  let mut child: Child = process
    .current_dir(cwd)
    .envs(envs.iter().map(|(name, value)| (name, value)))
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped())
    .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
    .spawn()
    .map_err(|err| format!("명령을 시작하지 못했어요: {err}"))?;
  let bundle = job::contain(&child);
  job::resume(&child);
  let stdout = drain(child.stdout.take().ok_or("출력 스트림이 없어요")?);
  let stderr = drain(child.stderr.take().ok_or("출력 스트림이 없어요")?);

  let deadline = started + limit;
  let (code, timed_out) = loop {
    if let Ok(Some(status)) = child.try_wait() {
      break (status.code(), false);
    }
    if Instant::now() >= deadline {
      let _ = child.kill();
      let _ = child.wait();
      break (None, true);
    }
    std::thread::sleep(Duration::from_millis(100));
  };
  // 명령이 끝나면 남은 자식 프로세스도 끈다(출력 통로를 붙든 채 남지 않게)
  if bundle != 0 {
    job::end(bundle);
  }
  let collect = |receiver: Receiver<Vec<u8>>| decode(&receiver.recv_timeout(Duration::from_secs(5)).unwrap_or_default());
  Ok(Finished {
    code,
    stdout: collect(stdout),
    stderr: collect(stderr),
    timed_out,
    elapsed: started.elapsed(),
  })
}

fn tail(text: &str) -> String {
  let count = text.chars().count();
  if count <= ANSWER_CHARS {
    return text.trim_end().to_string();
  }
  let kept: String = text.chars().skip(count - ANSWER_CHARS).collect();
  format!("(앞부분 {}자 생략)\n{}", count - ANSWER_CHARS, kept.trim_end())
}

/* ── key_run ── */

pub fn run(app: &AppHandle, agent: &str, session: &str, agent_cwd: &str, args: &Value) -> Result<String, String> {
  let command = args["command"].as_str().map(str::trim).unwrap_or("");
  if command.is_empty() {
    return Err("command(실행할 명령)를 적어 주세요".into());
  }
  let shell = args["shell"].as_str().unwrap_or("powershell").to_lowercase();
  let given = PathBuf::from(args["cwd"].as_str().unwrap_or(""));
  let cwd = if given.as_os_str().is_empty() {
    PathBuf::from(agent_cwd)
  } else if given.is_absolute() {
    given
  } else {
    Path::new(agent_cwd).join(given)
  };
  let cwd: PathBuf = cwd.components().collect();
  if !cwd.is_dir() {
    return Err(format!("없는 폴더예요: {}", cwd.display()));
  }
  let limit = args["timeout"].as_u64().unwrap_or(DEFAULT_TIMEOUT).clamp(5, 3600);
  let specs: Vec<&str> = args["keys"]
    .as_array()
    .map(|keys| keys.iter().filter_map(Value::as_str).map(str::trim).filter(|key| !key.is_empty()).collect())
    .unwrap_or_default();
  if specs.is_empty() {
    return Err("keys(넣을 키 이름)를 하나 이상 적어 주세요. 이름은 key_list로 봐요".into());
  }

  // 「환경변수=이름」이면 그 이름의 값을 그 환경 변수로 넣는다
  let mut envs: Vec<(String, String)> = Vec::new();
  let mut names = Vec::new();
  for spec in specs {
    let (rename, name) = match spec.split_once('=') {
      Some((env, name)) => (Some(env.trim()), name.trim()),
      None => (None, spec),
    };
    let item = keyvault::find(name)
      .ok_or_else(|| format!("보관함에 「{name}」가 없어요 — key_list로 이름을 보거나 key_request로 사용자에게 요청하세요"))?;
    if item.kind == "login" {
      return Err(format!("「{name}」는 로그인이라 명령에 넣지 않아요(사용자만 작업실에서 입력해요)"));
    }
    if !keyvault::usable(&item, &cwd) {
      return Err(format!("「{name}」는 {} 레포에서만 써요", item.repo));
    }
    envs.extend(keyvault::env_values(&item, rename)?);
    names.push(item.name);
  }

  let hidden: Vec<String> = {
    let mut all: Vec<String> = envs.iter().flat_map(|(_, value)| shapes(value)).collect();
    all.sort_by_key(|shape| std::cmp::Reverse(shape.len()));
    all.dedup();
    all
  };
  let shown_command = mask(command, &hidden);
  let cwd_text = cwd.to_string_lossy().into_owned();
  let log = |decision: &str, extra: Value| {
    let mut entry = json!({
      "kind": "run", "agent": agent, "cwd": cwd_text, "shell": shell, "keys": names,
      "command": shown_command, "decision": decision,
    });
    if let (Some(entry), Some(extra)) = (entry.as_object_mut(), extra.as_object()) {
      entry.extend(extra.clone());
    }
    keyvault::log_event(entry);
  };

  let env_names: Vec<String> = envs.iter().map(|(env, _)| env.to_lowercase()).collect();
  let decision = match printing(command, &env_names) {
    None => "auto",
    Some(reason) => match keyvault::ask_run(app, agent, session, &shown_command, &names, &cwd_text, &reason) {
      Some(true) => "allowed",
      Some(false) => {
        log("denied", json!({ "reason": reason }));
        return Ok(format!(
          "실행하지 않았어요 — {reason}. 사용자가 거부했어요. 값을 출력하지 않는 방법(값을 쓰는 도구에 환경 변수로만 넘기기)으로 바꿔 주세요."
        ));
      }
      None => {
        log("timeout", json!({ "reason": reason }));
        return Ok(format!("실행하지 않았어요 — {reason}. 사용자가 15분 안에 허용하지 않았어요."));
      }
    },
  };

  workroom_doing(session, &names);
  let finished = execute(&shell, command, &cwd, &envs, Duration::from_secs(limit));
  crate::workroom::set_doing(session, "대기 중");
  let finished = match finished {
    Ok(finished) => finished,
    Err(err) => {
      log(decision, json!({ "error": err }));
      return Err(err);
    }
  };
  log(
    decision,
    json!({
      "exit": finished.code, "ms": finished.elapsed.as_millis() as u64, "timedOut": finished.timed_out
    }),
  );

  let head = if finished.timed_out {
    format!("{limit}초가 지나 명령을 멈췄어요(자식 프로세스까지)")
  } else {
    format!(
      "명령을 마쳤어요 · 종료 코드 {} · {:.1}초",
      finished.code.map(|code| code.to_string()).unwrap_or_else(|| "없음".into()),
      finished.elapsed.as_secs_f64()
    )
  };
  let allowed = if decision == "allowed" { " · 사용자가 허용함" } else { "" };
  let mut answer = vec![format!(
    "{head} · 넣은 키 {} (값은 {MASK}로 가림){allowed}",
    names.join(", ")
  )];
  for (label, text) in [("표준 출력", &finished.stdout), ("오류 출력", &finished.stderr)] {
    let text = tail(&mask(text, &hidden));
    if !text.is_empty() {
      answer.push(format!("[{label}]\n{text}"));
    }
  }
  Ok(answer.join("\n\n"))
}

fn workroom_doing(session: &str, names: &[String]) {
  crate::workroom::set_doing(session, &format!("키 넣고 명령 실행 중 · {}", names.join(", ")));
}
