// 코단스 — 작업실 실시간 보기: 레포를 지켜보다 방금 바뀐 파일과 줄을 작업실 화면에 알리고,
// 빌드가 필요한 앱은 레포의 .claude/launch.json대로 개발 서버를 창 없이 켜 두었다가 끈다 (2026-12-07)
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs;
use std::net::{SocketAddr, TcpStream};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};

use crate::workroom;

/// 지켜보지 않는 폴더 — 의존 부품·빌드 결과·저장소 내부
const IGNORED_DIRS: &[&str] = &[
  "node_modules",
  ".git",
  "dist",
  "build",
  "target",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".parcel-cache",
  ".vite",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
  ".gradle",
  ".angular",
  ".idea",
  // 에이전트 도구가 레포에 남기는 작업 찌꺼기 — 브라우저 도구의 화면 기록 등
  ".playwright-mcp",
  ".codex-attachments",
];
const MAX_FILE: u64 = 1024 * 1024;
/// 바뀐 줄을 찾으려고 기억해 두는 글자 파일의 합계 한도
const CACHE_BUDGET: usize = 32 * 1024 * 1024;
const MAX_FILES: usize = 20_000;
const MAX_MARKED: usize = 400;
const DIFF_LIMIT: usize = 1_000_000;
/// 에이전트가 한 번 저장할 때 알림이 여러 번 오므로 잠잠해질 때까지 모았다가 알린다
const QUIET: Duration = Duration::from_millis(150);
const MAX_WAIT: Duration = Duration::from_millis(600);
const SERVER_WAIT: Duration = Duration::from_secs(30);
const SERVER_GIVE_UP: Duration = Duration::from_secs(120);
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const CREATE_SUSPENDED: u32 = 0x0000_0004;

const LAUNCH_HELP: &str = r#"레포의 .claude/launch.json에 개발 서버를 적어 주세요. 작업실이 이것을 읽어 서버를 창 없이 켜 두고, 탭을 닫거나 작업실이 닫히면 꺼요. 서버를 따로 켜지 마세요.
{
  "version": "0.0.1",
  "configurations": [
    { "name": "dev", "runtimeExecutable": "npm", "runtimeArgs": ["run", "dev"], "port": 5173 }
  ]
}
적은 뒤 live_view를 다시 불러 주세요(서버가 여럿이면 server에 이름)."#;

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
  mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/* ── 무엇을 보여 줄지 정하기 ── */

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchConfig {
  pub name: String,
  runtime_executable: String,
  #[serde(default)]
  runtime_args: Vec<String>,
  port: Option<u16>,
  url: Option<String>,
  cwd: Option<String>,
  #[serde(default)]
  env: HashMap<String, String>,
}

#[derive(Deserialize)]
struct LaunchFile {
  #[serde(default)]
  configurations: Vec<LaunchConfig>,
}

pub struct Plan {
  pub root: PathBuf,
  /// 처음 보여 줄 원본
  pub file: Option<PathBuf>,
  /// 서버 없이 바로 띄울 HTML
  pub page: Option<PathBuf>,
  pub server: Option<LaunchConfig>,
  /// 에이전트에게 따로 할 말(launch.json 부탁 등)
  pub note: Option<String>,
}

fn is_html(path: &Path) -> bool {
  path
    .extension()
    .and_then(OsStr::to_str)
    .is_some_and(|ext| ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm"))
}

/// 파일이 든 레포의 맨 위 폴더 — launch.json·.git·package.json이 있는 가장 가까운 폴더, 없으면 그 파일의 폴더
pub(crate) fn repo_root(file: &Path) -> PathBuf {
  let parent = file.parent().unwrap_or(file);
  parent
    .ancestors()
    .find(|dir| {
      dir.join(".claude").join("launch.json").is_file()
        || dir.join(".git").exists()
        || dir.join("package.json").is_file()
    })
    .unwrap_or(parent)
    .to_path_buf()
}

fn read_launch(root: &Path) -> Result<Option<Vec<LaunchConfig>>, String> {
  let path = root.join(".claude").join("launch.json");
  let Ok(text) = fs::read_to_string(&path) else {
    return Ok(None);
  };
  let file: LaunchFile = serde_json::from_str(&text)
    .map_err(|err| format!("{}을 읽지 못했어요: {err}\n\n{LAUNCH_HELP}", path.display()))?;
  Ok(Some(file.configurations))
}

pub fn plan(path: &Path, server: Option<&str>) -> Result<Plan, String> {
  let file = path.is_file().then(|| path.to_path_buf());
  let root = match &file {
    Some(file) => repo_root(file),
    None => path.to_path_buf(),
  };
  let configs = read_launch(&root)?;
  let mut plan = Plan {
    page: file.clone().filter(|file| is_html(file)),
    root,
    file,
    server: None,
    note: None,
  };

  if let Some(name) = server {
    let configs = configs.ok_or_else(|| format!("launch.json이 없어요.\n\n{LAUNCH_HELP}"))?;
    let names: Vec<String> = configs.iter().map(|config| config.name.clone()).collect();
    let config = configs
      .into_iter()
      .find(|config| config.name == name)
      .ok_or_else(|| format!("launch.json에 「{name}」 서버가 없어요. 있는 것: {}", names.join(", ")))?;
    plan.page = None;
    plan.server = Some(config);
    return Ok(plan);
  }
  // HTML 파일을 알려 주면 서버 없이 그 파일을 띄운다
  if plan.page.is_some() {
    return Ok(plan);
  }

  match configs {
    Some(mut configs) if configs.len() == 1 => plan.server = Some(configs.remove(0)),
    Some(configs) if configs.len() > 1 => {
      let names: Vec<String> = configs.iter().map(|config| config.name.clone()).collect();
      plan.note = Some(format!(
        "launch.json에 서버가 여럿이에요({}). 실행할 서버 이름을 server로 골라 live_view를 다시 불러 주세요.",
        names.join(", ")
      ));
    }
    Some(_) => plan.note = Some(LAUNCH_HELP.into()),
    None if plan.root.join("package.json").is_file() => plan.note = Some(LAUNCH_HELP.into()),
    None => {
      let index = plan.root.join("index.html");
      plan.page = index.is_file().then_some(index);
    }
  }
  Ok(plan)
}

/* ── 레포 지켜보기 ── */

struct Watch {
  root: PathBuf,
  _watcher: RecommendedWatcher,
}

#[derive(Default)]
struct Cache {
  texts: HashMap<PathBuf, String>,
  used: usize,
  /// 처음 훑기가 끝났다 — 이때부터 기억에 없는 파일은 새 파일이다
  ready: bool,
  /// 한도를 넘어 기억하지 못한 파일이 있다
  full: bool,
}

impl Cache {
  fn remember(&mut self, path: &Path, text: &str) {
    let old = self.texts.get(path).map_or(0, String::len);
    if self.used - old + text.len() > CACHE_BUDGET {
      self.full = true;
      self.forget(path);
      return;
    }
    self.used = self.used - old + text.len();
    self.texts.insert(path.to_path_buf(), text.to_string());
  }

  fn forget(&mut self, path: &Path) {
    if let Some(old) = self.texts.remove(path) {
      self.used -= old.len();
    }
  }
}

static WATCHES: LazyLock<Mutex<HashMap<u32, Watch>>> = LazyLock::new(Default::default);

fn ignored(name: &OsStr) -> bool {
  name.to_str().is_some_and(|name| IGNORED_DIRS.contains(&name))
}

/// 편집기·도구가 저장하면서 잠깐 만드는 파일
fn temporary(path: &Path) -> bool {
  let name = path.file_name().and_then(OsStr::to_str).unwrap_or("");
  name.ends_with('~')
    || name.ends_with(".swp")
    || name.ends_with(".tmp")
    || name.contains(".tmp.")
    || name.starts_with(".#")
    || name.starts_with("~$")
}

fn watched(root: &Path, path: &Path) -> bool {
  let Ok(relative) = path.strip_prefix(root) else {
    return false;
  };
  !relative.iter().any(ignored) && !temporary(path)
}

fn read_text(path: &Path) -> Option<String> {
  let bytes = fs::read(path).ok()?;
  let (text, _) = crate::files::decode(&bytes, None).ok()?;
  Some(text.replace("\r\n", "\n"))
}

fn relative(root: &Path, path: &Path) -> String {
  path
    .strip_prefix(root)
    .unwrap_or(path)
    .to_string_lossy()
    .replace('\\', "/")
}

/// 탭이 레포를 지켜보기 시작한다. 같은 탭이 같은 레포를 이미 보고 있으면 그대로 둔다.
pub fn watch(tab: u32, root: &Path) -> Result<(), String> {
  if lock(&WATCHES).get(&tab).is_some_and(|watch| watch.root == root) {
    return Ok(());
  }
  let (sender, events) = mpsc::channel();
  let mut watcher =
    notify::recommended_watcher(sender).map_err(|err| format!("레포 변경을 감지하지 못했어요: {err}"))?;
  watcher
    .watch(root, RecursiveMode::Recursive)
    .map_err(|err| format!("레포 변경을 감지하지 못했어요: {err}"))?;

  let cache = Arc::new(Mutex::new(Cache::default()));
  let (root_copy, cache_copy) = (root.to_path_buf(), cache.clone());
  std::thread::spawn(move || snapshot(tab, &root_copy, &cache_copy));
  let root_copy = root.to_path_buf();
  std::thread::spawn(move || follow(tab, &root_copy, &cache, events));

  lock(&WATCHES).insert(
    tab,
    Watch {
      root: root.to_path_buf(),
      _watcher: watcher,
    },
  );
  Ok(())
}

/// 처음 한 번 레포의 글자 파일을 기억해 둔다(바뀐 줄을 찾는 기준). 가장 최근에 고친 파일을 처음 원본으로.
fn snapshot(tab: u32, root: &Path, cache: &Mutex<Cache>) {
  let mut dirs = vec![root.to_path_buf()];
  let mut count = 0;
  let mut newest: Option<(SystemTime, PathBuf)> = None;

  'walk: while let Some(dir) = dirs.pop() {
    let Ok(entries) = fs::read_dir(&dir) else {
      continue;
    };
    for entry in entries.flatten() {
      let path = entry.path();
      let Ok(kind) = entry.file_type() else {
        continue;
      };
      if kind.is_dir() {
        if !ignored(&entry.file_name()) {
          dirs.push(path);
        }
        continue;
      }
      count += 1;
      if count > MAX_FILES {
        lock(cache).full = true;
        break 'walk;
      }
      let Ok(meta) = entry.metadata() else {
        continue;
      };
      if !kind.is_file() || temporary(&path) || meta.len() > MAX_FILE {
        continue;
      }
      let Some(text) = read_text(&path) else {
        continue;
      };
      if let Ok(modified) = meta.modified() {
        if newest.as_ref().is_none_or(|(time, _)| modified > *time) {
          newest = Some((modified, path.clone()));
        }
      }
      let mut cache = lock(cache);
      if !cache.texts.contains_key(&path) {
        cache.remember(&path, &text);
      }
    }
  }

  lock(cache).ready = true;
  if let Some((_, path)) = newest {
    workroom::live_default_file(tab, &path);
  }
}

fn follow(
  tab: u32,
  root: &Path,
  cache: &Mutex<Cache>,
  events: Receiver<notify::Result<notify::Event>>,
) {
  let mut pending: Vec<PathBuf> = Vec::new();
  let mut since = Instant::now();
  loop {
    let wait = if pending.is_empty() {
      Duration::from_secs(3600)
    } else {
      QUIET
    };
    match events.recv_timeout(wait) {
      Ok(Ok(event)) => {
        if matches!(event.kind, EventKind::Access(_)) {
          continue;
        }
        for path in event.paths {
          if watched(root, &path) && !pending.contains(&path) {
            if pending.is_empty() {
              since = Instant::now();
            }
            pending.push(path);
          }
        }
        if pending.is_empty() || since.elapsed() < MAX_WAIT {
          continue;
        }
      }
      Ok(Err(_)) => continue,
      Err(RecvTimeoutError::Timeout) => {}
      // 탭이 닫혀 지켜보기를 거두었다
      Err(RecvTimeoutError::Disconnected) => break,
    }
    for path in pending.drain(..) {
      changed(tab, root, cache, &path);
    }
  }
}

fn changed(tab: u32, root: &Path, cache: &Mutex<Cache>, path: &Path) {
  let meta = match fs::metadata(path) {
    Ok(meta) if meta.is_file() => meta,
    Ok(_) => return,
    Err(_) => {
      lock(cache).forget(path);
      return;
    }
  };
  if meta.len() > MAX_FILE {
    return;
  }
  let Some(text) = read_text(path) else {
    return;
  };

  let (previous, created) = {
    let cache = lock(cache);
    let previous = cache.texts.get(path).cloned();
    let created = previous.is_none() && cache.ready && !cache.full;
    (previous, created)
  };
  if previous.as_deref() == Some(text.as_str()) {
    return;
  }
  let change = match &previous {
    Some(old) => diff(old, &text),
    None if created => Change::whole(&text),
    None => Change::default(),
  };
  lock(cache).remember(path, &text);

  let rel = relative(root, path);
  workroom::note_change(tab, path, &rel, change.count);
  workroom::emit_ui(
    "workroom-change",
    json!({
      "tab": tab,
      "path": path,
      "rel": rel,
      "text": text,
      "lines": change.lines,
      "at": change.at,
      "count": change.count,
      "created": created,
    }),
  );
}

/* ── 바뀐 줄 찾기 ── */

#[derive(Default)]
struct Change {
  /// 새 글에서 바뀌거나 늘어난 줄 번호(1부터)
  lines: Vec<u32>,
  /// 넘겨 볼 줄 — 지우기만 했으면 지운 자리
  at: u32,
  count: u32,
}

impl Change {
  fn whole(text: &str) -> Change {
    let total = text.lines().count().max(1);
    Change {
      lines: (1..=total.min(MAX_MARKED) as u32).collect(),
      at: 1,
      count: total as u32,
    }
  }
}

fn diff(old: &str, new: &str) -> Change {
  let before: Vec<&str> = old.split('\n').collect();
  let after: Vec<&str> = new.split('\n').collect();
  let prefix = before.iter().zip(&after).take_while(|(a, b)| a == b).count();
  let room = before.len().min(after.len()) - prefix;
  let suffix = before
    .iter()
    .rev()
    .zip(after.iter().rev())
    .take(room)
    .take_while(|(a, b)| a == b)
    .count();
  let old_middle = &before[prefix..before.len() - suffix];
  let new_middle = &after[prefix..after.len() - suffix];

  let kept = common_lines(old_middle, new_middle);
  let kept_count = kept.iter().filter(|kept| **kept).count();
  let changed: Vec<u32> = (0..new_middle.len())
    .filter(|index| !kept[*index])
    .map(|index| (prefix + index + 1) as u32)
    .collect();
  let removed = old_middle.len() - kept_count;
  Change {
    at: changed
      .first()
      .copied()
      .unwrap_or((prefix + 1).min(after.len()) as u32),
    count: changed.len().max(removed) as u32,
    lines: changed.into_iter().take(MAX_MARKED).collect(),
  }
}

/// 바뀐 구간 안에서 그대로 남은 새 줄(가장 긴 공통 줄). 구간이 너무 크면 모두 바뀐 것으로 본다.
fn common_lines(old: &[&str], new: &[&str]) -> Vec<bool> {
  let (rows, columns) = (old.len(), new.len());
  let mut kept = vec![false; columns];
  if rows == 0 || columns == 0 || rows * columns > DIFF_LIMIT {
    return kept;
  }
  // table[i][j] = old[i..]와 new[j..]가 함께 가진 줄 수
  let width = columns + 1;
  let mut table = vec![0u32; (rows + 1) * width];
  for i in (0..rows).rev() {
    for j in (0..columns).rev() {
      table[i * width + j] = if old[i] == new[j] {
        table[(i + 1) * width + j + 1] + 1
      } else {
        table[(i + 1) * width + j].max(table[i * width + j + 1])
      };
    }
  }
  let (mut i, mut j) = (0, 0);
  while i < rows && j < columns {
    if old[i] == new[j] {
      kept[j] = true;
      i += 1;
      j += 1;
    } else if table[(i + 1) * width + j] >= table[i * width + j + 1] {
      i += 1;
    } else {
      j += 1;
    }
  }
  kept
}

/* ── 개발 서버 ── */

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerView {
  pub name: String,
  pub port: u16,
  pub url: String,
  /// starting(켜는 중) · running(켜짐) · outside(이미 떠 있던 서버) · failed(켜지 못함·꺼짐)
  pub state: &'static str,
  pub message: String,
  pub log: String,
}

struct Server {
  view: ServerView,
  users: HashSet<u32>,
  /// 작업실이 켠 서버의 묶음(자식 프로세스까지). 0이면 작업실이 켠 것이 아니다.
  job: isize,
  child: Option<Child>,
}

static SERVERS: LazyLock<Mutex<HashMap<String, Server>>> = LazyLock::new(Default::default);

fn server_key(root: &Path, name: &str) -> String {
  format!("{}|{name}", root.to_string_lossy().to_lowercase())
}

pub fn server_view(key: &str) -> Option<ServerView> {
  lock(&SERVERS).get(key).map(|server| server.view.clone())
}

fn port_open(port: u16) -> bool {
  let addresses = [
    SocketAddr::from(([127, 0, 0, 1], port)),
    SocketAddr::from(([0, 0, 0, 0, 0, 0, 0, 1], port)),
  ];
  addresses
    .iter()
    .any(|address| TcpStream::connect_timeout(address, Duration::from_millis(150)).is_ok())
}

fn port_of(url: &str) -> Option<u16> {
  tauri::Url::parse(url).ok()?.port_or_known_default()
}

fn safe_name(text: &str) -> String {
  text
    .chars()
    .map(|c| if c.is_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
    .collect()
}

/// cmd 한 줄로 넘길 때 띄어쓰기·특수 문자가 든 말만 따옴표로 감싼다
fn quote(part: &str) -> String {
  if part.is_empty() || part.contains(|c: char| c.is_whitespace() || "&|<>^()".contains(c)) {
    format!("\"{part}\"")
  } else {
    part.to_string()
  }
}

/// 탭에 레포의 개발 서버를 붙인다. 같은 레포·같은 서버가 이미 있으면 그것을 같이 쓴다.
/// 켜질 때까지 잠깐 기다렸다가 지금 상태를 돌려준다.
pub fn serve(tab: u32, root: &Path, config: &LaunchConfig) -> ServerView {
  let key = server_key(root, &config.name);
  for server in leave(tab, Some(&key)) {
    stop(server);
  }
  let joined = lock(&SERVERS)
    .get_mut(&key)
    .map(|server| server.users.insert(tab))
    .is_some();
  if !joined {
    start(&key, tab, root, config);
  }
  workroom::set_live_server(tab, Some(&key));

  let deadline = Instant::now() + SERVER_WAIT;
  loop {
    let view = server_view(&key).expect("방금 연결한 서버");
    if view.state != "starting" || Instant::now() > deadline {
      return view;
    }
    std::thread::sleep(Duration::from_millis(200));
  }
}

fn start(key: &str, tab: u32, root: &Path, config: &LaunchConfig) {
  let port = config.port.or_else(|| config.url.as_deref().and_then(port_of));
  let mut server = Server {
    view: ServerView {
      name: config.name.clone(),
      port: port.unwrap_or(0),
      url: config
        .url
        .clone()
        .unwrap_or_else(|| format!("http://localhost:{}", port.unwrap_or(0))),
      state: "starting",
      message: String::new(),
      log: String::new(),
    },
    users: HashSet::from([tab]),
    job: 0,
    child: None,
  };

  match port {
    None => {
      server.view.state = "failed";
      server.view.message = "launch.json에 port(포트 번호)가 없어요".into();
    }
    Some(port) if port_open(port) => {
      server.view.state = "outside";
      server.view.message = "이미 실행 중이던 서버라 작업실이 종료하지 않아요".into();
    }
    Some(port) => match spawn(root, config) {
      Ok((child, job, log)) => {
        server.view.log = log.to_string_lossy().into_owned();
        server.job = job;
        server.child = Some(child);
        let key = key.to_string();
        std::thread::spawn(move || monitor(&key, port, &log));
      }
      Err(message) => {
        server.view.state = "failed";
        server.view.message = message;
      }
    },
  }
  lock(&SERVERS).insert(key.to_string(), server);
}

/// 창 없이(cmd 한 줄) 켜고, 자식 프로세스까지 한 묶음(job)에 넣는다. 출력은 작업실 기록 폴더로.
fn spawn(root: &Path, config: &LaunchConfig) -> Result<(Child, isize, PathBuf), String> {
  let dir = workroom::data_dir().join("devserver");
  fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
  let repo = root
    .file_name()
    .map(|name| name.to_string_lossy().into_owned())
    .unwrap_or_default();
  let log = dir.join(format!("{}-{}.log", safe_name(&repo), safe_name(&config.name)));
  let output = fs::File::create(&log).map_err(|err| err.to_string())?;
  let errors = output.try_clone().map_err(|err| err.to_string())?;

  let line = std::iter::once(&config.runtime_executable)
    .chain(&config.runtime_args)
    .map(|part| quote(part))
    .collect::<Vec<_>>()
    .join(" ");
  let shell = std::env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into());
  let cwd = config
    .cwd
    .as_deref()
    .map(|cwd| root.join(cwd))
    .unwrap_or_else(|| root.to_path_buf());

  // 멈춘 채로 만들어 묶음에 넣은 뒤 깨운다 — 그 사이에 자식이 먼저 생기면 묶음 밖에 남는다
  let child = Command::new(shell)
    .raw_arg(format!("/d /s /c \"{line}\""))
    .current_dir(cwd)
    .envs(&config.env)
    .stdin(Stdio::null())
    .stdout(output)
    .stderr(errors)
    .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED)
    .spawn()
    .map_err(|err| format!("서버를 켜지 못했어요: {err}"))?;
  let job = job::contain(&child);
  job::resume(&child);
  Ok((child, job, log))
}

fn log_tail(log: &Path) -> String {
  let text = fs::read_to_string(log).unwrap_or_default();
  let lines: Vec<&str> = text.lines().filter(|line| !line.trim().is_empty()).collect();
  lines[lines.len().saturating_sub(3)..].join(" / ")
}

/// 켜질 때까지(번호가 열릴 때까지) 지켜보고, 켜진 뒤에는 꺼지는지 본다
fn monitor(key: &str, port: u16, log: &Path) {
  let started = Instant::now();
  loop {
    let (state, exited) = {
      let mut servers = lock(&SERVERS);
      let Some(server) = servers.get_mut(key) else {
        return;
      };
      let exited = server
        .child
        .as_mut()
        .and_then(|child| child.try_wait().ok().flatten());
      (server.view.state, exited)
    };

    let update = match (state, exited) {
      (_, Some(status)) => Some((
        "failed",
        format!(
          "서버가 꺼졌어요(종료 코드 {}) — {}",
          status.code().unwrap_or(-1),
          log_tail(log)
        ),
      )),
      ("starting", None) if port_open(port) => Some(("running", String::new())),
      ("starting", None) if started.elapsed() > SERVER_GIVE_UP => {
        Some(("failed", format!("2분 안에 켜지지 않았어요 — {}", log_tail(log))))
      }
      _ => None,
    };
    if let Some((state, message)) = update {
      if let Some(server) = lock(&SERVERS).get_mut(key) {
        server.view.state = state;
        server.view.message = message;
      }
      workroom::publish();
      if state == "failed" {
        return;
      }
    }
    let pause = if state == "starting" { 300 } else { 2000 };
    std::thread::sleep(Duration::from_millis(pause));
  }
}

/// 탭이 쓰던 서버에서 빠진다(keep은 남긴다). 아무도 안 쓰게 된 서버를 돌려준다.
fn leave(tab: u32, keep: Option<&str>) -> Vec<Server> {
  let mut servers = lock(&SERVERS);
  for (key, server) in servers.iter_mut() {
    if Some(key.as_str()) != keep {
      server.users.remove(&tab);
    }
  }
  let unused: Vec<String> = servers
    .iter()
    .filter(|(_, server)| server.users.is_empty())
    .map(|(key, _)| key.clone())
    .collect();
  unused.iter().filter_map(|key| servers.remove(key)).collect()
}

fn stop(server: Server) {
  if server.job != 0 {
    job::end(server.job);
  }
  if let Some(mut child) = server.child {
    if server.job == 0 {
      let _ = Command::new("taskkill")
        .args(["/T", "/F", "/PID", &child.id().to_string()])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
    }
    let _ = child.wait();
  }
}

/// 탭이 서버 없이 보게 됐다 — 쓰던 서버에서 빠진다
pub fn unserve(tab: u32) {
  for server in leave(tab, None) {
    stop(server);
  }
}

/// 탭이 닫혔다 — 지켜보기를 거두고, 아무도 안 쓰게 된 서버를 끈다
pub fn release(tab: u32) {
  lock(&WATCHES).remove(&tab);
  unserve(tab);
}

/// 작업실이 닫혔다 — 모든 지켜보기와 서버를 끈다
pub fn release_all() {
  lock(&WATCHES).clear();
  let servers: Vec<Server> = lock(&SERVERS).drain().map(|(_, server)| server).collect();
  for server in servers {
    stop(server);
  }
}

/// 자식 프로세스까지 한 번에 끄는 묶음(job). 앱이 갑자기 꺼져도 윈도우가 묶음째 끈다.
pub(crate) mod job {
  use std::ffi::c_void;
  use std::os::windows::io::AsRawHandle;
  use std::process::Child;
  use windows::core::PCWSTR;
  use windows::Win32::Foundation::{CloseHandle, HANDLE};
  use windows::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  };

  #[link(name = "ntdll")]
  extern "system" {
    fn NtResumeProcess(process: *mut c_void) -> i32;
  }

  pub fn contain(child: &Child) -> isize {
    unsafe {
      let Ok(job) = CreateJobObjectW(None, PCWSTR::null()) else {
        return 0;
      };
      let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
      info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
      let limited = SetInformationJobObject(
        job,
        JobObjectExtendedLimitInformation,
        &info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION as *const c_void,
        std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
      );
      let assigned = AssignProcessToJobObject(job, HANDLE(child.as_raw_handle()));
      if limited.is_err() || assigned.is_err() {
        let _ = CloseHandle(job);
        return 0;
      }
      job.0 as isize
    }
  }

  pub fn resume(child: &Child) {
    unsafe {
      NtResumeProcess(child.as_raw_handle());
    }
  }

  pub fn end(job: isize) {
    unsafe {
      let handle = HANDLE(job as *mut c_void);
      let _ = TerminateJobObject(handle, 1);
      let _ = CloseHandle(handle);
    }
  }
}
