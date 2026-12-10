// 코단스 — 작업실 제어 통로(127.0.0.1:39201): 작업실 도구(--mcp)가 앱만 아는 1회용 열쇠를 붙여 부르면 작업실을 열고, 「응답 대기」에 올리고,
// 실시간 보기 자리를 만들고, 보관함 키를 요청·목록·명령에 넣어 실행한다. 보고함이 보낸 답을 에이전트 대화에 넣는다(/chat-send) (2026-12-08)
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::AppHandle;
use tiny_http::{Header, Method, Request, Response, Server};

use crate::{agentchat, keyrun, keyvault, live, workroom};

pub fn start(app: AppHandle) {
  // 통로를 먼저 연다 — 이미 다른 앱이 쓰고 있으면 그 앱의 열쇠를 덮지 않는다
  let Ok(server) = Server::http(("127.0.0.1", workroom::control_port())) else {
    return;
  };
  let key = new_key();
  let dir = workroom::data_dir();
  if fs::create_dir_all(&dir).is_err() || fs::write(dir.join("control.key"), &key).is_err() {
    return;
  }
  std::thread::spawn(move || {
    for request in server.incoming_requests() {
      let (app, key) = (app.clone(), key.clone());
      std::thread::spawn(move || answer(&app, &key, request));
    }
  });
}

fn new_key() -> String {
  let mut bytes = [0u8; 32];
  let _ = getrandom::fill(&mut bytes);
  bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn header(request: &Request, name: &str) -> Option<String> {
  request
    .headers()
    .iter()
    .find(|item| item.field.as_str().as_str().eq_ignore_ascii_case(name))
    .map(|item| item.value.as_str().to_string())
}

fn answer(app: &AppHandle, key: &str, mut request: Request) {
  // 열쇠가 맞고, 웹페이지가 보낸 요청(Origin)이 아닐 때만 받는다
  let allowed = *request.method() == Method::Post
    && header(&request, "X-Workroom-Key").as_deref() == Some(key)
    && header(&request, "Origin").is_none();
  if !allowed {
    let _ = request.respond(Response::from_string("{}").with_status_code(403));
    return;
  }

  let mut body = String::new();
  let _ = request.as_reader().read_to_string(&mut body);
  let input: Value = serde_json::from_str(&body).unwrap_or_default();
  let text = |name: &str| input[name].as_str().unwrap_or("").to_string();
  let (session, agent, cwd) = (text("session"), text("agent"), text("cwd"));

  let output = match request.url() {
    "/hello" => {
      workroom::hello(&session, &agent, &cwd);
      json!({ "ok": true })
    }
    "/bye" => {
      workroom::bye(app, &session);
      json!({ "ok": true })
    }
    "/call" => {
      workroom::hello(&session, &agent, &cwd);
      match call(app, &agent, &session, &cwd, &text("tool"), &input["args"]) {
        Ok(text) => json!({ "text": text, "isError": false }),
        Err(text) => json!({ "text": text, "isError": true }),
      }
    }
    "/chat-send" => {
      let (ok, message) = agentchat::inbox(app, &session, &agent, &text("text"), &text("by"));
      json!({ "ok": ok, "message": message })
    }
    _ => json!({ "error": "없는 주소예요" }),
  };
  let content = Header::from_bytes("Content-Type", "application/json; charset=UTF-8").unwrap();
  let _ = request.respond(Response::from_string(output.to_string()).with_header(content));
}

/* ── 작업실 도구 ── */

fn call(
  app: &AppHandle,
  agent: &str,
  session: &str,
  cwd: &str,
  tool: &str,
  args: &Value,
) -> Result<String, String> {
  let arg = |name: &str| {
    args[name]
      .as_str()
      .map(str::trim)
      .filter(|value| !value.is_empty())
  };
  match tool {
    "workroom_open" => {
      workroom::open(app, true)?;
      if let Some(url) = arg("url") {
        workroom::create_tab(app, Some(agent.to_string()), None, url, false, true)?;
      }
      workroom::set_doing(session, "작업실 사용 중");
      Ok(format!(
        "작업실이 열려 있어요.\n브라우저 도구(hanseditor-browser) 주소: http://127.0.0.1:{}/{agent}\n\n탭\n{}",
        workroom::relay_port(),
        workroom::describe_tabs()
      ))
    }
    "login_request" => {
      let site = arg("site").ok_or("site(사이트 이름)를 적어 주세요")?;
      let url = arg("url").ok_or("url(로그인 화면 주소)을 적어 주세요")?;
      if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("url은 http:// 또는 https://로 시작해야 해요".into());
      }
      workroom::open(app, true)?;
      workroom::request_login(app, agent, site, url, arg("reason").unwrap_or(""));
      workroom::set_doing(session, &format!("로그인 기다리는 중 · {site}"));
      Ok(format!(
        "「응답 대기」에 「로그인이 필요해요 — {site}」를 올렸어요.\n\
         사용자가 「이 창에서 로그인」을 누르면 직접 제어 모드가 켜져, 그동안 보내는 브라우저 명령은 쌓였다가 \
         사용자가 로그인을 마치면(직접 제어 모드 끔) 차례로 실행돼요.\n\
         로그인이 됐는지는 브라우저 도구로 그 사이트를 다시 열어 확인하세요."
      ))
    }
    "live_view" => {
      let given = arg("path").ok_or("path(파일 또는 레포 경로)를 적어 주세요")?;
      let path = PathBuf::from(given);
      let path = if path.is_absolute() {
        path
      } else {
        PathBuf::from(cwd).join(path)
      };
      // 「.」 같은 군더더기를 걷어야 같은 레포가 같은 탭·같은 서버가 된다
      let path: PathBuf = path.components().collect();
      if !path.exists() {
        return Err(format!("없는 경로예요: {}", path.display()));
      }
      let plan = live::plan(&path, arg("server"))?;
      workroom::open(app, true)?;
      let id = workroom::add_live(app, agent, session, &path, &plan);
      live::watch(id, &plan.root)?;
      Ok(live_answer(id, &path, &plan))
    }
    "key_list" => Ok(keyvault::list_for(cwd)),
    "key_request" => keyvault::request(app, agent, session, cwd, args),
    "key_run" => keyrun::run(app, agent, session, cwd, args),
    _ => Err(format!("없는 도구예요: {tool}")),
  }
}

/// 실시간 보기 도구의 답 — 무엇을 띄웠는지, 서버를 어떻게 했는지, 에이전트가 할 일
fn live_answer(id: u32, path: &Path, plan: &live::Plan) -> String {
  let mut lines = vec![format!(
    "작업실에 실시간 보기 탭을 열었어요: {}
레포 {}를 지켜보다가 파일을 고치면 사용자 화면에 그 파일과 바뀐 줄이 바로 보여요.",
    path.display(),
    plan.root.display()
  )];
  if let Some(page) = &plan.page {
    lines.push(format!(
      "미리보기: {}를 서버 없이 바로 띄워요(저장하면 바뀜).",
      page.display()
    ));
  }
  if plan.server.is_none() {
    live::unserve(id);
  }
  if let Some(config) = &plan.server {
    let server = live::serve(id, &plan.root, config);
    lines.push(match server.state {
      "running" => format!(
        "개발 서버 「{}」를 작업실이 켰어요: {} (창 없이, 출력 기록 {}). 탭이 닫히거나 작업실이 닫히면 서버도 꺼져요. 서버를 따로 켜지 마세요.",
        server.name, server.url, server.log
      ),
      "outside" => format!(
        "{}에 이미 서버가 실행 중이어서 그 서버를 열었어요. 작업실이 실행한 서버가 아니라 종료하지도 않아요.",
        server.url
      ),
      "starting" => format!(
        "개발 서버 「{}」를 켜는 중이에요({}). 켜지면 탭에 저절로 떠요. 출력 기록: {}",
        server.name, server.url, server.log
      ),
      _ => format!(
        "개발 서버 「{}」를 켜지 못했어요: {} 출력 기록: {}
launch.json을 고친 뒤 live_view를 다시 불러 주세요.",
        server.name, server.message, server.log
      ),
    });
  }
  if let Some(note) = &plan.note {
    lines.push(note.clone());
  }
  lines.join("

")
}
