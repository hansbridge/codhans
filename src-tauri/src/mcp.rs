// 코단스 — 작업실 도구(MCP 서버, 표준 입출력): `CodHans.exe --mcp <이름>`. 창 없이 떠서 에이전트 요청을 앱 제어 통로로 넘기고, 앱이 꺼져 있으면 창 없이 깨운다 (2026-12-07)
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::os::windows::process::CommandExt;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::{localhttp, workroom};

const DETACHED_PROCESS: u32 = 0x0000_0008;
const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;

/// 연결되면 에이전트가 읽는 쓰는 규칙 — 사용자가 따로 안내문을 쓰지 않아도 되게
const INSTRUCTIONS: &str = "\
코단스 작업실 — 사용자 PC에 있는 에이전트 전용 브라우저 창입니다. 사용자는 이 창을 보면서 필요할 때만 직접 조작합니다.

사용 규칙
1. 웹 페이지 열기·클릭·캡처는 작업실 브라우저 도구(hanseditor-browser)로 합니다. 크롬을 따로 실행하지 않습니다. 브라우저 도구가 연결되지 않으면 workroom_open을 먼저 호출합니다.
2. 비밀번호·키·토큰을 채팅으로 묻지 않습니다. 키·토큰이 필요하면 key_request로 사용자에게 요청합니다. 사용자 쪽 입력 창에 입력란이 표시되고, 에이전트에게는 「입력 완료」와 이름만 전달됩니다. 로그인이 필요하면 login_request로 요청하고, 로그인은 사용자가 작업실 창에서 직접 합니다.
3. 키·토큰은 이름으로만 참조합니다. 먼저 key_list로 등록된 이름을 조회하고, 값이 필요한 명령은 key_run으로 실행합니다(값은 환경 변수로 전달되고 출력에서는 ••••로 가려집니다). 값을 .env 같은 파일에 옮겨 적지 않습니다.
4. 키·토큰 값을 화면·파일·기록에 출력하는 명령(echo $TOKEN, printenv, set, Get-ChildItem env:, $env:이름만 쓴 줄 등)을 사용하지 않습니다. key_run은 이런 명령을 바로 실행하지 않고 사용자 허용을 기다립니다.
5. 사용자가 직접 제어 모드(F8)를 켜면 브라우저 명령은 대기했다가 모드가 해제된 뒤 차례로 실행됩니다. 응답이 늦으면 기다립니다.
6. 레포의 파일을 만들거나 수정하는 작업을 시작하면 live_view로 해당 레포를 알립니다. 사용자는 작업실에서 수정되는 원문과 화면을 함께 봅니다. 개발 서버는 직접 실행하지 않고 live_view에 맡깁니다.";

fn tools() -> Value {
  json!([
    {
      "name": "workroom_open",
      "title": "작업실 열기",
      "description": "작업실 창을 열고(사용자의 키 입력은 가져가지 않음) 브라우저 도구 주소와 현재 탭 목록을 반환합니다. url을 지정하면 그 주소를 새 탭으로 엽니다.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "url": { "type": "string", "description": "새 탭으로 열 웹 주소(선택)" }
        }
      }
    },
    {
      "name": "login_request",
      "title": "로그인 요청",
      "description": "사이트 로그인이 필요할 때 사용자에게 요청합니다. 작업실 오른쪽 「응답 대기」에 표시되고, 사용자가 작업실 창에서 직접 로그인합니다. 비밀번호는 에이전트에게 전달되지 않습니다.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "site": { "type": "string", "description": "사이트 이름(예: 서치 콘솔)" },
          "url": { "type": "string", "description": "로그인 화면 주소(http·https)" },
          "reason": { "type": "string", "description": "왜 로그인이 필요한지 한 줄" }
        },
        "required": ["site", "url"]
      }
    },
    {
      "name": "live_view",
      "title": "실시간 보기",
      "description": "작업 중인 레포(또는 파일)를 사용자가 작업실에서 실시간으로 볼 수 있게 합니다. 작업실이 레포 변경을 감지해 수정된 파일의 원문과 변경된 줄(주황)을 표시합니다. HTML 파일은 서버 없이 바로 표시하고(저장하면 갱신), 빌드가 필요한 앱은 레포의 .claude/launch.json에 따라 작업실이 개발 서버를 창 없이 실행했다가 탭을 닫으면 종료합니다(서버를 따로 실행하지 않습니다). launch.json이 없으면 응답에 작성 방법이 표시됩니다. 작업을 시작할 때 한 번만 호출합니다.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "path": { "type": "string", "description": "레포 폴더 또는 파일 경로(상대 경로는 현재 작업 폴더 기준). HTML 파일은 서버 없이 표시합니다." },
          "server": { "type": "string", "description": "launch.json에 서버가 여러 개일 때 실행할 서버의 name(선택)" }
        },
        "required": ["path"]
      }
    },
    {
      "name": "key_list",
      "title": "키 목록",
      "description": "사용자 보관함에서 이 레포에 사용할 수 있는 키의 이름·종류·만료일과 key_run에서 사용할 환경 변수 이름을 조회합니다. 값은 제공하지 않습니다.",
      "inputSchema": { "type": "object", "properties": {} }
    },
    {
      "name": "key_request",
      "title": "키 요청",
      "description": "키·토큰이 필요할 때 사용자에게 요청합니다. 사용자 편집기의 입력 창에 fields에 지정한 입력란이 표시되며(에이전트가 제어하는 작업실 창에는 표시되지 않음), 사용자가 입력하면 「입력 완료」와 이름만 반환됩니다. 값은 전달되지 않습니다. 사용자가 입력할 때까지(최대 15분) 기다립니다. 구글 계정 연동(서치 콘솔·애널리틱스·드라이브)은 kind: google로 요청하면 사용자가 입력 창에서 구글 「허용」을 거쳐 연동하고, 메타 광고는 kind: meta로 요청하면 지정된 입력란이 표시됩니다. 액세스 토큰은 보관함에서 자동으로 갱신됩니다.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "name": { "type": "string", "description": "에이전트가 참조할 이름(영문·숫자·_ . -, 예: cloudflare_pages_token). 환경 변수 이름은 이것을 대문자로" },
          "title": { "type": "string", "description": "사용자가 읽을 이름(예: 클라우드플레어 API 토큰)" },
          "why": { "type": "string", "description": "왜 필요한지, 어떤 권한이면 되는지 한두 줄" },
          "url": { "type": "string", "description": "값을 발급하는 페이지 주소(선택) — 입력 창에 「키 발급 페이지 열기」로 표시" },
          "kind": { "type": "string", "enum": ["key", "google", "meta"], "description": "key(기본) · google(클라이언트 ID·보안 비밀로 사용자가 구글에서 허용을 받음) · meta(앱 ID·시크릿·장기 토큰)" },
          "scopes": {
            "type": "array",
            "items": { "type": "string" },
            "description": "kind가 google일 때 미리 선택할 서비스 — search_console · analytics · drive 또는 범위 주소(https://www.googleapis.com/auth/…). 사용자가 변경할 수 있음"
          },
          "fields": {
            "type": "array",
            "description": "kind가 key일 때 입력란 설명(없으면 값 입력란 하나). 입력란이 여러 개면 env로 환경 변수 이름 지정",
            "items": {
              "type": "object",
              "properties": {
                "label": { "type": "string", "description": "입력란 이름(예: 토큰)" },
                "kind": { "type": "string", "enum": ["secret", "text", "date"], "description": "secret(가림, 기본) · text(계정 ID처럼 보여도 되는 값) · date(만료일)" },
                "hint": { "type": "string", "description": "입력란 아래 짧은 도움말" },
                "env": { "type": "string", "description": "key_run에서 이 입력란의 값을 전달할 환경 변수 이름(선택)" }
              },
              "required": ["label"]
            }
          },
          "replace": { "type": "boolean", "description": "이미 있는 이름인데 값이 틀렸거나 만료돼서 새로 받아야 할 때 true" }
        },
        "required": ["name", "why"]
      }
    },
    {
      "name": "key_run",
      "title": "키 넣고 실행",
      "description": "보관함 키를 환경 변수로 전달해 명령을 실행합니다(창 없음). 출력(표준·오류)에 포함된 값과 그 base64·주소 인코딩 형태는 ••••로 가려서 반환합니다. 키 이름 X는 환경 변수 X(대문자)로 전달되며, 다른 환경 변수 이름이 필요하면 keys에 \"CLOUDFLARE_API_TOKEN=cloudflare_pages_token\" 형식으로 지정합니다. 값을 출력하는 명령(echo·printenv·set·Get-ChildItem env: 등)은 바로 실행하지 않고 사용자 허용을 기다립니다. 실행 기록(에이전트·시각·키 이름·명령)이 저장됩니다.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "command": { "type": "string", "description": "실행할 명령. 키는 환경 변수로 참조(PowerShell $env:X, cmd %X%, bash $X)" },
          "keys": { "type": "array", "items": { "type": "string" }, "description": "사용할 키 이름 목록(key_list의 이름) 또는 \"환경변수=이름\"" },
          "cwd": { "type": "string", "description": "실행할 폴더(상대 경로면 지금 작업 폴더 기준, 없으면 작업 폴더)" },
          "shell": { "type": "string", "enum": ["powershell", "cmd", "bash"], "description": "기본 powershell" },
          "timeout": { "type": "number", "description": "최대 실행 시간(초, 기본 600 · 최대 3600). 초과하면 자식 프로세스까지 종료" }
        },
        "required": ["command", "keys"]
      }
    }
  ])
}

/* ── 앱과 말하기 ── */

struct Link {
  agent: String,
  session: String,
  cwd: String,
}

impl Link {
  fn post(&self, path: &str, extra: Value) -> Result<Value, String> {
    self.post_for(path, extra, Duration::from_secs(60))
  }

  fn post_for(&self, path: &str, extra: Value, wait: Duration) -> Result<Value, String> {
    let key = std::fs::read_to_string(workroom::data_dir().join("control.key"))
      .map_err(|_| "코단스가 실행 중이 아님".to_string())?;
    let mut body = json!({ "agent": self.agent, "session": self.session, "cwd": self.cwd });
    if let (Some(body), Some(extra)) = (body.as_object_mut(), extra.as_object()) {
      body.extend(extra.clone());
    }
    let (status, text) = localhttp::request(
      workroom::control_port(),
      "POST",
      path,
      &[("X-Workroom-Key", key.trim())],
      &body.to_string(),
      wait,
    )
    .map_err(|err| err.to_string())?;
    if status != 200 {
      return Err(format!("코단스가 요청을 처리하지 못함(응답 {status})"));
    }
    serde_json::from_str(&text).map_err(|err| err.to_string())
  }

  /// 앱이 꺼져 있으면 편집기 창을 보이지 않고 띄운 뒤 제어 통로가 열릴 때까지 기다린다
  fn wake(&self) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|err| err.to_string())?;
    Command::new(exe)
      .arg("--background")
      .stdin(Stdio::null())
      .stdout(Stdio::null())
      .stderr(Stdio::null())
      .creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP)
      .spawn()
      .map_err(|err| format!("코단스 실행 실패: {err}"))?;
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
      std::thread::sleep(Duration::from_millis(300));
      if self.post("/hello", json!({})).is_ok() {
        return Ok(());
      }
    }
    Err("코단스가 30초 안에 실행되지 않음".into())
  }

  fn call(&self, tool: &str, args: Value) -> Result<String, String> {
    if self.post("/hello", json!({})).is_err() {
      self.wake()?;
    }
    // 키 요청·명령은 사용자 답(최대 15분)과 명령 실행(최대 60분)을 기다린다
    let wait = if tool.starts_with("key_") && tool != "key_list" { 90 * 60 } else { 60 };
    let answer = self.post_for("/call", json!({ "tool": tool, "args": args }), Duration::from_secs(wait))?;
    let text = answer["text"].as_str().unwrap_or("").to_string();
    if answer["isError"].as_bool().unwrap_or(false) {
      Err(text)
    } else {
      Ok(text)
    }
  }
}

/* ── MCP 주고받기 (한 줄에 JSON-RPC 메시지 하나) ── */

fn handle(link: &Link, message: &Value) -> Option<Value> {
  let id = message.get("id")?.clone();
  let method = message["method"].as_str()?;
  let result = match method {
    "initialize" => Ok(json!({
      "protocolVersion": message["params"]["protocolVersion"].as_str().unwrap_or("2025-06-18"),
      "capabilities": { "tools": { "listChanged": false } },
      "serverInfo": { "name": "hanseditor-workroom", "title": "코단스 작업실", "version": env!("CARGO_PKG_VERSION") },
      "instructions": INSTRUCTIONS,
    })),
    "ping" => Ok(json!({})),
    "tools/list" => Ok(json!({ "tools": tools() })),
    "tools/call" => {
      let params = &message["params"];
      let name = params["name"].as_str().unwrap_or("");
      let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
      let (text, error) = match link.call(name, args) {
        Ok(text) => (text, false),
        Err(text) => (text, true),
      };
      Ok(json!({ "content": [{ "type": "text", "text": text }], "isError": error }))
    }
    _ => Err(json!({ "code": -32601, "message": format!("지원하지 않는 요청: {method}") })),
  };
  Some(match result {
    Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
    Err(error) => json!({ "jsonrpc": "2.0", "id": id, "error": error }),
  })
}

pub fn run(agent: &str) {
  let agent: String = agent
    .to_lowercase()
    .chars()
    .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
    .take(32)
    .collect();
  let link = Link {
    session: format!("{agent}-{}", std::process::id()),
    cwd: std::env::current_dir()
      .map(|dir| dir.to_string_lossy().into_owned())
      .unwrap_or_default(),
    agent,
  };

  // 살아 있다고 20초마다 알린다 — 앱이 떠 있을 때만(이것 때문에 앱을 깨우지는 않는다)
  let beat = Link {
    agent: link.agent.clone(),
    session: link.session.clone(),
    cwd: link.cwd.clone(),
  };
  std::thread::spawn(move || loop {
    let _ = beat.post("/hello", json!({}));
    std::thread::sleep(Duration::from_secs(20));
  });

  // 도구 부르기는 따로 돌린다 — 사용자 답을 기다리는 동안에도 다른 요청(ping 등)에 답하게
  let link = Arc::new(link);
  let say = |reply: Value| {
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{reply}");
    let _ = stdout.flush();
  };
  for line in std::io::stdin().lock().lines() {
    let Ok(line) = line else {
      break;
    };
    if line.trim().is_empty() {
      continue;
    }
    let Ok(message) = serde_json::from_str::<Value>(&line) else {
      say(json!({
        "jsonrpc": "2.0",
        "id": null,
        "error": { "code": -32700, "message": "JSON 읽기 실패" }
      }));
      continue;
    };
    if message["method"] == "tools/call" {
      let link = link.clone();
      std::thread::spawn(move || {
        if let Some(reply) = handle(&link, &message) {
          say(reply);
        }
      });
    } else if let Some(reply) = handle(&link, &message) {
      say(reply);
    }
  }
  let _ = link.post("/bye", json!({}));
}
