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
코단스 작업실 — 사용자 PC에 있는 에이전트 전용 브라우저 창이에요. 사용자은 이 창을 보면서 필요할 때만 손을 대요.

쓰는 규칙
1. 웹 페이지를 열고 누르고 찍는 일은 작업실 브라우저 도구(hanseditor-browser)로 해요. 크롬을 따로 띄우지 마세요. 브라우저 도구가 연결되지 않으면 workroom_open을 먼저 부르세요.
2. 비밀번호·키·토큰을 채팅으로 묻지 마세요. 키·토큰이 필요하면 key_request로 사용자에게 요청하세요 — 사용자 쪽 입력 창에 칸이 뜨고, 에이전트는 「넣었어요」 답과 이름만 받아요. 로그인이 필요하면 login_request로 부탁하세요. 사용자가 작업실 창에서 직접 로그인해요.
3. 키·토큰은 이름으로만 써요. 먼저 key_list로 있는 이름을 보고, 그 값이 필요한 명령은 key_run으로 돌리세요(값이 환경 변수로 들어가고 출력에서는 ••••로 가려져요). 값을 .env 같은 파일에 옮겨 적지 마세요.
4. 키·토큰 값을 화면·파일·기록에 찍는 명령(echo $TOKEN, printenv, set, Get-ChildItem env:, $env:이름만 쓴 줄 등)을 쓰지 마세요. key_run은 그런 명령을 바로 실행하지 않고 사용자 허용을 기다려요.
5. 사용자가 직접 제어 모드(F8)를 켜면 브라우저 명령은 쌓였다가 직접 제어 모드가 꺼진 뒤 차례로 실행돼요. 답이 늦으면 기다리세요.
6. 레포의 파일을 만들거나 고치는 일을 시작하면 live_view로 그 레포를 알려 주세요. 사용자가 작업실에서 고쳐지는 원본과 화면을 함께 봐요. 개발 서버는 직접 켜지 말고 live_view에 맡기세요.";

fn tools() -> Value {
  json!([
    {
      "name": "workroom_open",
      "title": "작업실 열기",
      "description": "작업실 창을 열고(사용자 키 입력은 가져가지 않음) 브라우저 도구 주소와 지금 탭 목록을 알려 줘요. url을 주면 그 주소를 새 탭으로 열어요.",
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
      "description": "사이트 로그인이 필요할 때 사용자에게 부탁해요. 작업실 오른쪽 「응답 대기」에 올라가고, 사용자가 작업실 창에서 직접 로그인해요. 비밀번호는 에이전트에게 오지 않아요.",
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
      "description": "지금 만들거나 고치는 레포(또는 파일)를 사용자가 작업실에서 실시간으로 보게 해요. 작업실이 레포를 지켜보다가 방금 고친 파일을 원본으로 열고 바뀐 줄을 주황으로 보여 줘요. HTML 파일은 서버 없이 바로 띄우고(저장하면 바뀜), 빌드가 필요한 앱은 레포의 .claude/launch.json대로 작업실이 개발 서버를 창 없이 켜 두었다가 탭을 닫으면 꺼요(서버를 따로 켜지 마세요). launch.json이 없으면 답에 적는 법이 나와요. 일을 시작할 때 한 번 부르면 돼요.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "path": { "type": "string", "description": "레포 폴더 또는 파일 경로(상대 경로면 지금 작업 폴더 기준). HTML 파일이면 그 파일을 서버 없이 띄워요." },
          "server": { "type": "string", "description": "launch.json에 서버가 여럿일 때 띄울 서버의 name(선택)" }
        },
        "required": ["path"]
      }
    },
    {
      "name": "key_list",
      "title": "키 목록",
      "description": "사용자 보관함에서 이 레포에 쓸 수 있는 키의 이름·종류·만료일과 key_run에서 들어갈 환경 변수 이름을 알려 줘요. 값은 알려 주지 않아요.",
      "inputSchema": { "type": "object", "properties": {} }
    },
    {
      "name": "key_request",
      "title": "키 요청",
      "description": "키·토큰이 필요할 때 사용자에게 요청해요. 사용자 편집기 쪽 입력 창에 fields대로 칸이 그려지고(에이전트가 제어하는 작업실 창에는 뜨지 않음), 사용자가 입력하면 「입력됐어요」와 이름만 돌아와요. 값은 오지 않아요. 사용자가 넣을 때까지(최대 15분) 기다려요. 구글 계정 연동(서치 콘솔·애널리틱스·드라이브)은 kind: google로 요청하면 사용자가 입력 창에서 구글 「허용」을 받아 오고, 메타 광고는 kind: meta로 요청하면 정해진 칸이 떠요. 액세스 토큰은 보관함이 알아서 새로 받아요.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "name": { "type": "string", "description": "에이전트가 참조할 이름(영문·숫자·_ . -, 예: cloudflare_pages_token). 환경 변수 이름은 이것을 대문자로" },
          "title": { "type": "string", "description": "사용자가 읽을 이름(예: 클라우드플레어 API 토큰)" },
          "why": { "type": "string", "description": "왜 필요한지, 어떤 권한이면 되는지 한두 줄" },
          "url": { "type": "string", "description": "그 값을 발급하는 페이지 주소(선택) — 입력 창에 「키 발급 페이지 열기」로 보여요" },
          "kind": { "type": "string", "enum": ["key", "google", "meta"], "description": "key(기본) · google(클라이언트 ID·보안 비밀로 사용자가 구글에서 허용을 받음) · meta(앱 ID·시크릿·장기 토큰)" },
          "scopes": {
            "type": "array",
            "items": { "type": "string" },
            "description": "kind가 google일 때 미리 선택할 서비스 — search_console · analytics · drive 또는 범위 주소(https://www.googleapis.com/auth/…). 사용자가 바꿀 수 있어요"
          },
          "fields": {
            "type": "array",
            "description": "kind가 key일 때 칸 설명(없으면 값 칸 하나). 칸이 여럿이면 env로 환경 변수 이름을 정해 주세요",
            "items": {
              "type": "object",
              "properties": {
                "label": { "type": "string", "description": "칸 이름(예: 토큰)" },
                "kind": { "type": "string", "enum": ["secret", "text", "date"], "description": "secret(가림, 기본) · text(계정 ID처럼 보여도 되는 값) · date(만료일)" },
                "hint": { "type": "string", "description": "칸 아래 짧은 도움말" },
                "env": { "type": "string", "description": "key_run에서 이 칸 값이 들어갈 환경 변수 이름(선택)" }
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
      "description": "보관함 키를 환경 변수로 넣어 명령을 실행해요(창 없이). 출력(표준·오류)에서 값과 그 base64·주소 인코딩 모양은 ••••로 가려져 돌아와요. 키 이름 X는 환경 변수 X(대문자)로 들어가요 — 다른 환경 변수 이름이 필요하면 keys에 \"CLOUDFLARE_API_TOKEN=cloudflare_pages_token\"처럼 적어요. 값을 출력하는 명령(echo·printenv·set·Get-ChildItem env: 등)은 바로 실행하지 않고 사용자 허용을 기다려요. 실행 기록(누가·언제·키 이름·명령)이 남아요.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "command": { "type": "string", "description": "실행할 명령. 키는 환경 변수로 참조(PowerShell $env:X, cmd %X%, bash $X)" },
          "keys": { "type": "array", "items": { "type": "string" }, "description": "넣을 키 이름들(key_list의 이름), 또는 \"환경변수=이름\"" },
          "cwd": { "type": "string", "description": "실행할 폴더(상대 경로면 지금 작업 폴더 기준, 없으면 작업 폴더)" },
          "shell": { "type": "string", "enum": ["powershell", "cmd", "bash"], "description": "기본 powershell" },
          "timeout": { "type": "number", "description": "최대 실행 시간(초, 기본 600 · 최대 3600). 넘으면 자식 프로세스까지 종료해요" }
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
      .map_err(|_| "코단스가 꺼져 있어요".to_string())?;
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
      return Err(format!("코단스가 요청을 받지 않았어요(응답 {status})"));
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
      .map_err(|err| format!("코단스를 실행하지 못했어요: {err}"))?;
    let deadline = Instant::now() + Duration::from_secs(30);
    while Instant::now() < deadline {
      std::thread::sleep(Duration::from_millis(300));
      if self.post("/hello", json!({})).is_ok() {
        return Ok(());
      }
    }
    Err("코단스가 30초 안에 실행되지 않았어요".into())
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
    _ => Err(json!({ "code": -32601, "message": format!("없는 요청이에요: {method}") })),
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
        "error": { "code": -32700, "message": "JSON으로 읽지 못했어요" }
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
