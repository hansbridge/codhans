// 코단스 — 작업실 중계(127.0.0.1:39200): 에이전트 브라우저 도구가 /<이름>/… 으로 붙으면 작업실 브라우저의 원격 조종 통로로 이어 준다.
// 새 탭은 작업실 탭으로 만들고, 사용자 손 모드 동안 명령을 쌓아 두고, 연 주소를 기록한다 (2026-12-07)
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::AppHandle;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::{localhttp, workroom};

type AgentSocket = WebSocketStream<TcpStream>;
type BrowserSocket = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct Head {
  path: String,
  headers: HashMap<String, String>,
}

/// 중계 연결마다 붙는 번호 — 탭이 어느 연결 몫인지 가른다
static NEXT_LINK: AtomicU64 = AtomicU64::new(1);
/// 중계가 브라우저에 직접 보내는 명령 번호 — 플레이라이트 번호와 겹치지 않게 큰 수부터(브라우저는 32비트 정수만 받는다)
const OWN_ID_BASE: u64 = 2_000_000_000;

/// 한 연결이 보고 있는 탭들: 세션 번호 → 탭 번호(targetId), 붙었다는 알림을 받은 탭,
/// 다른 연결 몫이라 숨긴 탭과 그 세션, 중계가 보낸 명령 번호(답을 에이전트에 넘기지 않음)
#[derive(Default)]
struct Sessions {
  targets: Mutex<HashMap<String, String>>,
  attached: Mutex<HashSet<String>>,
  shown: Mutex<HashSet<String>>,
  hidden: Mutex<HashSet<String>>,
  hidden_sessions: Mutex<HashSet<String>>,
  own_ids: Mutex<HashSet<u64>>,
  next_own: AtomicU64,
}

/// 한 중계 연결: 에이전트 이름, 연결 번호, 탭을 가려 보일지(브라우저 전체에 붙은 연결만 가린다)
struct Link {
  agent: String,
  id: u64,
  filter: bool,
}

/// 브라우저에서 온 글을 어떻게 할지 — 그대로 넘기거나, 넘기지 않고 브라우저에 보낼 명령만 돌려준다
enum Pass {
  Forward,
  Drop(Vec<String>),
}

impl Sessions {
  fn target(&self, message: &Value) -> Option<String> {
    let session = message["sessionId"].as_str()?;
    self.targets.lock().ok()?.get(session).cloned()
  }
}

pub async fn serve(app: AppHandle) {
  let Ok(listener) = TcpListener::bind(("127.0.0.1", workroom::relay_port())).await else {
    return;
  };
  while let Ok((stream, _)) = listener.accept().await {
    tokio::spawn(handle(app.clone(), stream));
  }
}

/* ── 요청 받기 ── */

async fn read_head(stream: &mut TcpStream) -> Option<(Head, Vec<u8>)> {
  let mut raw = Vec::new();
  let mut chunk = [0u8; 4096];
  loop {
    let read = tokio::time::timeout(Duration::from_secs(10), stream.read(&mut chunk))
      .await
      .ok()?
      .ok()?;
    if read == 0 || raw.len() > 64 * 1024 {
      return None;
    }
    raw.extend_from_slice(&chunk[..read]);
    let Some(end) = raw.windows(4).position(|window| window == b"\r\n\r\n") else {
      continue;
    };

    let text = String::from_utf8_lossy(&raw[..end]).into_owned();
    let mut lines = text.split("\r\n");
    let path = lines.next()?.split_whitespace().nth(1)?.to_string();
    let headers = lines
      .filter_map(|line| line.split_once(':'))
      .map(|(name, value)| (name.trim().to_lowercase(), value.trim().to_string()))
      .collect();
    return Some((Head { path, headers }, raw[end + 4..].to_vec()));
  }
}

async fn respond(stream: &mut TcpStream, status: u16, body: &str) {
  let reason = match status {
    200 => "OK",
    403 => "Forbidden",
    404 => "Not Found",
    _ => "Service Unavailable",
  };
  let head = format!(
    "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=UTF-8\r\n\
     Content-Length: {}\r\nConnection: close\r\n\r\n",
    body.len()
  );
  let _ = stream.write_all(head.as_bytes()).await;
  let _ = stream.write_all(body.as_bytes()).await;
  let _ = stream.shutdown().await;
}

/// "/claude/json/version" → ("claude", "/json/version")
fn split_agent(path: &str) -> Option<(String, String)> {
  let (agent, rest) = path.strip_prefix('/')?.split_once('/')?;
  let valid = !agent.is_empty()
    && agent.len() <= 32
    && agent
      .chars()
      .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
  valid.then(|| (agent.to_lowercase(), format!("/{rest}")))
}

async fn handle(app: AppHandle, mut stream: TcpStream) {
  let Some((head, rest)) = read_head(&mut stream).await else {
    return;
  };
  // 이 PC의 프로그램만 받는다 — 웹페이지가 보낸 요청(Origin)이나 다른 주소 이름(Host)은 거절
  let host = head.headers.get("host").map(String::as_str).unwrap_or("");
  let local = ["127.0.0.1", "localhost"]
    .iter()
    .any(|name| host == *name || host.starts_with(&format!("{name}:")));
  if head.headers.contains_key("origin") || !local {
    return respond(
      &mut stream,
      403,
      r#"{"error":"이 PC의 프로그램만 연결할 수 있어요"}"#,
    )
    .await;
  }
  let Some((agent, path)) = split_agent(&head.path) else {
    return respond(
      &mut stream,
      404,
      r#"{"error":"주소 앞에 에이전트 이름을 붙여 주세요(/claude/…)"}"#,
    )
    .await;
  };

  let upgrade = head
    .headers
    .get("upgrade")
    .is_some_and(|value| value.eq_ignore_ascii_case("websocket"));
  if upgrade && path.starts_with("/devtools/") {
    bridge(app, stream, head, agent, path, rest).await;
  } else if path.starts_with("/json") {
    match json_answer(&app, &agent, &path).await {
      Ok(body) => respond(&mut stream, 200, &body).await,
      Err(err) => respond(&mut stream, 503, &json!({ "error": err }).to_string()).await,
    }
  } else {
    respond(&mut stream, 404, "{}").await;
  }
}

/* ── 작업실 브라우저 깨우기·목록 ── */

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> T + Send + 'static) -> Option<T> {
  tauri::async_runtime::spawn_blocking(work).await.ok()
}

async fn browser_up() -> bool {
  blocking(|| localhttp::get(workroom::browser_port(), "/json/version").is_ok())
    .await
    .unwrap_or(false)
}

/// 작업실이 닫혀 있으면 (키 입력을 가져가지 않고) 열고, 원격 조종 통로가 뜰 때까지 기다린다
async fn ensure_browser(app: &AppHandle) -> Result<(), String> {
  if browser_up().await {
    return Ok(());
  }
  let handle = app.clone();
  blocking(move || workroom::open(&handle, true))
    .await
    .ok_or("작업실을 열지 못했어요")??;
  for _ in 0..150 {
    if browser_up().await {
      return Ok(());
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
  }
  Err("작업실 브라우저가 열리지 않았어요".into())
}

/// 브라우저 통로의 주소를 중계 주소로 바꿔 돌려준다
fn rewrite(body: &str, agent: &str) -> String {
  let to = format!("127.0.0.1:{}/{agent}/", workroom::relay_port());
  let port = workroom::browser_port();
  body
    .replace(&format!("127.0.0.1:{port}/"), &to)
    .replace(&format!("localhost:{port}/"), &to)
}

async fn json_answer(app: &AppHandle, agent: &str, path: &str) -> Result<String, String> {
  ensure_browser(app).await?;
  let (base, query) = path.split_once('?').unwrap_or((path, ""));
  let base = base.trim_end_matches('/');

  if base == "/json/new" {
    let (handle, owner) = (app.clone(), agent.to_string());
    let address = if query.is_empty() {
      "about:blank".to_string()
    } else {
      query.to_string()
    };
    workroom::record(agent, "new-tab", &address);
    let target = blocking(move || {
      let id = workroom::create_tab(&handle, Some(owner), None, &address, false, true)?;
      workroom::target_of(id).ok_or_else(|| "탭 번호를 찾지 못했어요".to_string())
    })
    .await
    .ok_or("탭을 만들지 못했어요")??;
    let list = blocking(|| localhttp::get(workroom::browser_port(), "/json/list"))
      .await
      .ok_or("목록을 받지 못했어요")?
      .map_err(|err| err.to_string())?;
    let list: Vec<Value> = serde_json::from_str(&list).unwrap_or_default();
    let entry = list
      .into_iter()
      .find(|item| item["id"] == target.as_str())
      .unwrap_or_default();
    return Ok(rewrite(&entry.to_string(), agent));
  }
  if let Some(id) = base
    .strip_prefix("/json/close/")
    .and_then(workroom::tab_of_target)
  {
    let handle = app.clone();
    blocking(move || workroom::close_tab(&handle, id)).await;
    return Ok("\"Target is closing\"".into());
  }
  if let Some(id) = base
    .strip_prefix("/json/activate/")
    .and_then(workroom::tab_of_target)
  {
    workroom::select(app, id);
    return Ok("\"Target activated\"".into());
  }

  let path = path.to_string();
  let body = blocking(move || localhttp::get(workroom::browser_port(), &path))
    .await
    .ok_or("목록을 받지 못했어요")?
    .map_err(|err| err.to_string())?;
  Ok(rewrite(&body, agent))
}

/* ── 웹소켓 잇기 ── */

fn socket_config() -> WebSocketConfig {
  // 화면 찍기처럼 큰 메시지도 그대로 넘긴다
  WebSocketConfig::default()
    .max_message_size(None)
    .max_frame_size(None)
}

async fn bridge(
  app: AppHandle,
  mut stream: TcpStream,
  head: Head,
  agent: String,
  path: String,
  rest: Vec<u8>,
) {
  if let Err(err) = ensure_browser(&app).await {
    return respond(&mut stream, 503, &json!({ "error": err }).to_string()).await;
  }
  let Some(key) = head.headers.get("sec-websocket-key") else {
    return respond(&mut stream, 404, "{}").await;
  };
  let upstream = format!("ws://127.0.0.1:{}{path}", workroom::browser_port());
  let Ok((browser, _)) =
    tokio_tungstenite::connect_async_with_config(&upstream, Some(socket_config()), true).await
  else {
    return respond(&mut stream, 503, r#"{"error":"작업실 브라우저에 연결하지 못했어요"}"#).await;
  };

  let answer = format!(
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\
     Sec-WebSocket-Accept: {}\r\n\r\n",
    derive_accept_key(key.as_bytes())
  );
  if stream.write_all(answer.as_bytes()).await.is_err() {
    return;
  }
  let _ = stream.set_nodelay(true);
  let agent_socket =
    WebSocketStream::from_partially_read(stream, rest, Role::Server, Some(socket_config())).await;

  let link = Link {
    id: NEXT_LINK.fetch_add(1, Ordering::Relaxed),
    filter: path.starts_with("/devtools/browser"),
    agent,
  };
  workroom::link(&link.agent);
  pump(&app, &link, agent_socket, browser).await;
  let handle = app.clone();
  blocking(move || workroom::unlink(&handle, &link.agent, link.id)).await;
}

/// 한 연결에서 오가는 메시지. 에이전트 → 브라우저는 손 모드면 쌓아 두고,
/// 새 탭 만들기·닫기는 작업실이 대신 한다(답은 replies로 따로 돌려준다).
async fn pump(app: &AppHandle, link: &Link, agent_socket: AgentSocket, browser: BrowserSocket) {
  let agent = link.agent.as_str();
  let (mut to_agent, mut from_agent) = agent_socket.split();
  let (mut to_browser, mut from_browser) = browser.split();
  let (reply, mut replies) = unbounded_channel::<String>();
  let mut hand = workroom::HAND.subscribe();
  let mut held: VecDeque<String> = VecDeque::new();
  // 쌓인 것 중 에이전트가 실제로 하려는 일의 수(아래 줄 「명령 N개 기다리는 중」)
  let mut held_actions = 0usize;
  let sessions = Arc::new(Sessions::default());

  'link: loop {
    tokio::select! {
      message = from_agent.next() => {
        let Some(Ok(message)) = message else { break };
        match message {
          Message::Text(text) => {
            let action = is_action(text.as_str());
            if action {
              workroom::touch(agent);
            }
            // 새 탭은 붙은 도구들이 「시작해도 좋다」를 보낼 때까지 멈춰 있다 — 이것까지 쌓으면 사용자가 연 로그인 탭이 안 뜬다
            let starts_page = text.as_str().contains("\"Runtime.runIfWaitingForDebugger\"");
            if (*hand.borrow() || !held.is_empty()) && !starts_page {
              held.push_back(text.to_string());
              if action {
                held_actions += 1;
                workroom::QUEUED.fetch_add(1, Ordering::Relaxed);
                workroom::publish();
              }
              continue;
            }
            if let Some(text) = intercept(app, link, &sessions, text.as_str(), &reply) {
              if to_browser.send(Message::text(text)).await.is_err() {
                break;
              }
            }
          }
          Message::Binary(data) => {
            if to_browser.send(Message::Binary(data)).await.is_err() {
              break;
            }
          }
          Message::Close(_) => break,
          _ => {}
        }
      }
      message = from_browser.next() => {
        let Some(Ok(message)) = message else { break };
        match message {
          Message::Text(text) => match observe(link, &sessions, text.as_str()) {
            Pass::Forward => {
              if to_agent.send(Message::Text(text)).await.is_err() {
                break;
              }
            }
            Pass::Drop(commands) => {
              for command in commands {
                if to_browser.send(Message::text(command)).await.is_err() {
                  break 'link;
                }
              }
            }
          },
          Message::Binary(data) => {
            if to_agent.send(Message::Binary(data)).await.is_err() {
              break;
            }
          }
          Message::Close(_) => break,
          _ => {}
        }
      }
      Some(answer) = replies.recv() => {
        if to_agent.send(Message::text(answer)).await.is_err() {
          break;
        }
      }
      changed = hand.changed() => {
        if changed.is_err() || *hand.borrow() {
          continue;
        }
        // 손 모드가 꺼지면 쌓아 둔 명령을 받은 차례대로 보낸다
        workroom::QUEUED.fetch_sub(held_actions, Ordering::Relaxed);
        held_actions = 0;
        while let Some(text) = held.pop_front() {
          if let Some(text) = intercept(app, link, &sessions, &text, &reply) {
            if to_browser.send(Message::text(text)).await.is_err() {
              break 'link;
            }
          }
        }
        workroom::publish();
      }
    }
  }

  if held_actions > 0 {
    workroom::QUEUED.fetch_sub(held_actions, Ordering::Relaxed);
    workroom::publish();
  }
}

/* ── 에이전트가 실제로 하는 일 ── */

/// 플레이라이트가 탭이 붙을 때마다·페이지를 옮길 때마다 저절로 보내는 준비·설정 명령
const HOUSEKEEPING: [&str; 17] = [
  "Runtime.runIfWaitingForDebugger",
  "Runtime.addBinding",
  "Target.setAutoAttach",
  "Target.setDiscoverTargets",
  "Target.attachToTarget",
  "Target.attachToBrowserTarget",
  "Target.detachFromTarget",
  "Target.getTargetInfo",
  "Target.getTargets",
  "Page.setLifecycleEventsEnabled",
  "Page.getFrameTree",
  "Page.addScriptToEvaluateOnNewDocument",
  "Page.removeScriptToEvaluateOnNewDocument",
  "Page.createIsolatedWorld",
  "Page.setInterceptFileChooserDialog",
  "Page.setBypassCSP",
  "Page.setDownloadBehavior",
];
/// 통째로 준비·설정에 쓰이는 영역(화면 크기·네트워크·기록 등)
const HOUSEKEEPING_DOMAINS: [&str; 10] = [
  "Browser.",
  "Emulation.",
  "Network.",
  "Log.",
  "Fetch.",
  "Security.",
  "ServiceWorker.",
  "Performance.",
  "Inspector.",
  "Audits.",
];

/// 에이전트가 실제로 하는 일(이동·누르기·입력·찍기 등)의 명령인가. 플레이라이트는 한 동작의 명령을 하나씩
/// 답을 받아 가며 보내므로, 손 모드 동안 쌓이는 이런 명령 하나가 기다리는 동작 하나다.
fn is_action(text: &str) -> bool {
  let Some(start) = text.find("\"method\":\"").map(|index| index + 10) else {
    return false;
  };
  let Some(length) = text[start..].find('"') else {
    return false;
  };
  let method = &text[start..start + length];
  !(method.ends_with(".enable")
    || method.ends_with(".disable")
    || HOUSEKEEPING.contains(&method)
    || HOUSEKEEPING_DOMAINS.iter().any(|domain| method.starts_with(domain)))
}

/* ── 명령 가로채기·지켜보기 ── */

/// 에이전트가 보낸 명령. 작업실이 대신 처리하면 None, 아니면 브라우저로 보낼 글을 돌려준다.
fn intercept(
  app: &AppHandle,
  link: &Link,
  sessions: &Arc<Sessions>,
  text: &str,
  reply: &UnboundedSender<String>,
) -> Option<String> {
  let agent = link.agent.as_str();
  let Ok(message) = serde_json::from_str::<Value>(text) else {
    return Some(text.to_string());
  };
  match message["method"].as_str().unwrap_or("") {
    "Target.createTarget" => {
      create_target(app, link, sessions, message, reply);
      None
    }
    "Target.closeTarget" => {
      let target = message["params"]["targetId"].as_str().unwrap_or("");
      match workroom::tab_of_target(target) {
        Some(id) => {
          close_target(app, id, workroom::pinned_target(target), message.clone(), reply);
          None
        }
        None => Some(text.to_string()),
      }
    }
    "Page.navigate" => {
      if let Some(target) = sessions.target(&message) {
        workroom::claim(&target, agent);
      }
      if let Some(url) = message["params"]["url"].as_str() {
        workroom::record(agent, "navigate", url);
      }
      Some(text.to_string())
    }
    "Page.bringToFront" => {
      if let Some(id) = sessions
        .target(&message)
        .and_then(|target| workroom::tab_of_target(&target))
      {
        workroom::select(app, id);
      }
      Some(text.to_string())
    }
    _ => Some(text.to_string()),
  }
}

/// 답에 요청 번호(와 세션)를 붙인다
fn answer_for(message: &Value, body: Value) -> String {
  let mut answer = body;
  answer["id"] = message["id"].clone();
  if let Some(session) = message.get("sessionId") {
    answer["sessionId"] = session.clone();
  }
  answer.to_string()
}

/// 새 탭은 작업실 탭으로 만든다. 에이전트가 그 탭에 붙었다는 알림을 받은 뒤 답한다
/// (플레이라이트는 답을 받는 순간 그 탭을 이미 알고 있어야 한다).
fn create_target(
  app: &AppHandle,
  link: &Link,
  sessions: &Arc<Sessions>,
  message: Value,
  reply: &UnboundedSender<String>,
) {
  let (app, agent, sessions, reply) = (app.clone(), link.agent.clone(), sessions.clone(), reply.clone());
  let link_id = link.id;
  let url = message["params"]["url"]
    .as_str()
    .unwrap_or("about:blank")
    .to_string();
  workroom::record(&agent, "new-tab", &url);

  tokio::spawn(async move {
    let (owner, handle) = (agent.clone(), app.clone());
    let created = blocking(move || {
      let id = workroom::create_tab(&handle, Some(owner), Some(link_id), &url, false, true)?;
      workroom::target_of(id).ok_or_else(|| "새 탭 번호를 찾지 못했어요".to_string())
    })
    .await
    .unwrap_or_else(|| Err("새 탭을 만들지 못했어요".into()));

    // 만드는 사이에 에이전트 연결이 끊겼으면 그 몫의 탭은 거둔다 — 주인 없는 빈 탭으로 남지 않게
    if reply.is_closed() {
      if let Ok(target) = &created {
        if let Some(id) = workroom::tab_of_target(target) {
          let handle = app.clone();
          blocking(move || workroom::close_tab(&handle, id)).await;
        }
      }
      return;
    }
    let body = match created {
      Ok(target) => {
        for _ in 0..60 {
          if sessions.attached.lock().is_ok_and(|seen| seen.contains(&target)) {
            break;
          }
          tokio::time::sleep(Duration::from_millis(50)).await;
        }
        json!({ "result": { "targetId": target } })
      }
      Err(err) => json!({ "error": { "code": -32000, "message": err } }),
    };
    let _ = reply.send(answer_for(&message, body));
  });
}

fn close_target(app: &AppHandle, id: u32, pinned: bool, message: Value, reply: &UnboundedSender<String>) {
  if pinned {
    let body = json!({ "error": { "code": -32000, "message": "사용자가 고정한 탭이라 닫지 않았어요" } });
    let _ = reply.send(answer_for(&message, body));
    return;
  }
  let (app, reply) = (app.clone(), reply.clone());
  tokio::spawn(async move {
    let closed = blocking(move || workroom::close_tab(&app, id)).await;
    let body = match closed {
      Some(Ok(())) => json!({ "result": { "success": true } }),
      Some(Err(err)) => json!({ "error": { "code": -32000, "message": err } }),
      None => json!({ "error": { "code": -32000, "message": "탭을 닫지 못했어요" } }),
    };
    let _ = reply.send(answer_for(&message, body));
  });
}

/// 브라우저에서 오는 알림 중 탭 붙음·떨어짐, 최상위 페이지 이동을 본다
fn observe(link: &Link, sessions: &Sessions, text: &str) -> Pass {
  if link.filter {
    if let Some(pass) = hide(link, sessions, text) {
      return pass;
    }
  }
  let agent = link.agent.as_str();
  let wanted = [
    "\"Target.attachedToTarget\"",
    "\"Target.detachedFromTarget\"",
    "\"Page.frameNavigated\"",
  ];
  if !wanted.iter().any(|method| text.contains(method)) {
    return Pass::Forward;
  }
  let Ok(message) = serde_json::from_str::<Value>(text) else {
    return Pass::Forward;
  };
  let params = &message["params"];
  match message["method"].as_str().unwrap_or("") {
    "Target.attachedToTarget" => {
      let session = params["sessionId"].as_str().unwrap_or_default().to_string();
      let target = params["targetInfo"]["targetId"]
        .as_str()
        .unwrap_or_default()
        .to_string();
      if let Ok(mut seen) = sessions.attached.lock() {
        seen.insert(target.clone());
      }
      if let Ok(mut targets) = sessions.targets.lock() {
        targets.insert(session, target);
      }
    }
    "Target.detachedFromTarget" => {
      if let (Some(session), Ok(mut targets)) = (params["sessionId"].as_str(), sessions.targets.lock()) {
        targets.remove(session);
      }
    }
    "Page.frameNavigated" if params["frame"]["parentId"].is_null() => {
      let mine = sessions
        .target(&message)
        .and_then(|target| workroom::owner_of_target(&target))
        .is_some_and(|owner| owner == agent);
      if let (true, Some(url)) = (mine, params["frame"]["url"].as_str()) {
        workroom::record(agent, "page", url);
      }
    }
    _ => {}
  }
  Pass::Forward
}

/* ── 다른 연결의 탭 숨기기 ── */

/// 다른 연결 몫의 탭이면 붙음 알림을 넘기지 않고, (멈춰 있으면 풀어 준 뒤) 떼어 내고, 그 세션의 글은 버린다.
/// 넘길 글이면 None.
fn hide(link: &Link, sessions: &Sessions, text: &str) -> Option<Pass> {
  if text.starts_with("{\"id\":") {
    let id = text[6..]
      .split(|c: char| !c.is_ascii_digit())
      .next()
      .and_then(|digits| digits.parse::<u64>().ok());
    if id.is_some_and(|id| sessions.own_ids.lock().is_ok_and(|mut own| own.remove(&id))) {
      return Some(Pass::Drop(Vec::new()));
    }
  }
  if let (Ok(mut hidden), Some(session)) = (sessions.hidden_sessions.lock(), last_session(text)) {
    if hidden.contains(session) {
      if text.contains("\"Target.detachedFromTarget\"") {
        hidden.remove(session);
      }
      return Some(Pass::Drop(Vec::new()));
    }
  }

  let events = [
    "\"Target.attachedToTarget\"",
    "\"Target.targetCreated\"",
    "\"Target.targetInfoChanged\"",
    "\"Target.targetDestroyed\"",
  ];
  if !events.iter().any(|event| text.contains(event)) {
    return None;
  }
  let message = serde_json::from_str::<Value>(text).ok()?;
  // 페이지 안의 프레임·워커는 그 페이지를 따른다
  if message.get("sessionId").is_some() {
    return None;
  }
  let params = &message["params"];
  let method = message["method"].as_str().unwrap_or("");
  if method == "Target.targetDestroyed" {
    let target = params["targetId"].as_str()?;
    let hidden = sessions.hidden.lock().ok()?.remove(target);
    return hidden.then(|| Pass::Drop(Vec::new()));
  }
  let info = &params["targetInfo"];
  let target = info["targetId"].as_str()?;
  if info["type"] != "page" || shown(link, sessions, target) {
    return None;
  }

  let mut commands = Vec::new();
  if method == "Target.attachedToTarget" {
    let session = params["sessionId"].as_str()?.to_string();
    if params["waitingForDebugger"].as_bool() == Some(true) {
      commands.push(own_command(sessions, "Runtime.runIfWaitingForDebugger", json!({}), Some(&session)));
    }
    commands.push(own_command(
      sessions,
      "Target.detachFromTarget",
      json!({ "sessionId": session }),
      None,
    ));
    sessions.hidden_sessions.lock().ok()?.insert(session);
  }
  Some(Pass::Drop(commands))
}

/// 이 연결에 보일 탭인가 — 처음 본 때 정한 대로 계속 간다
fn shown(link: &Link, sessions: &Sessions, target: &str) -> bool {
  if sessions.shown.lock().is_ok_and(|shown| shown.contains(target)) {
    return true;
  }
  if sessions.hidden.lock().is_ok_and(|hidden| hidden.contains(target)) {
    return false;
  }
  let visible = workroom::visible_to(target, &link.agent, link.id);
  let set = if visible { &sessions.shown } else { &sessions.hidden };
  if let Ok(mut set) = set.lock() {
    set.insert(target.to_string());
  }
  visible
}

/// 글 맨 끝에 붙는 세션 번호(페이지 세션에서 온 글)
fn last_session(text: &str) -> Option<&str> {
  let start = text.rfind("\"sessionId\":\"")? + 13;
  let length = text[start..].find('"')?;
  Some(&text[start..start + length])
}

/// 중계가 브라우저에 직접 보내는 명령 — 답은 에이전트에 넘기지 않는다
fn own_command(sessions: &Sessions, method: &str, params: Value, session: Option<&str>) -> String {
  let id = OWN_ID_BASE + sessions.next_own.fetch_add(1, Ordering::Relaxed);
  if let Ok(mut own) = sessions.own_ids.lock() {
    own.insert(id);
  }
  let mut command = json!({ "id": id, "method": method, "params": params });
  if let Some(session) = session {
    command["sessionId"] = json!(session);
  }
  command.to_string()
}
