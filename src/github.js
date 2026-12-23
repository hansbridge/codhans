// 코단스 — 깃허브 읽기 전용 연결: 저장소·브랜치·폴더를 github:// 주소로 둘러보고 파일을 내려받지 않고 바로 연다. 공개 저장소는 주소만으로, 내 저장소는 코드 입력 방식(기기 인증)으로 로그인해 연다. 쓰기는 막는다 (2026-12-07, 공개 저장소 12-14)
import { invoke } from "@tauri-apps/api/core";
import { toBase64, fromBase64 } from "./cloudcrypto.js";

/** 사장님 계정에 만든 깃허브 앱의 Client ID(공개값). 비어 있으면 깃허브 메뉴를 감춘다 */
const CLIENT_ID = "Iv23litoGhzUrx2WX85Y";

const PREFIX = "github://";
const TOKEN_KEY = "hb-github-token";
const IS_ANDROID = /Android/i.test(navigator.userAgent);
const API = "https://api.github.com";
const RAW = "https://raw.githubusercontent.com";

export const GITHUB_ROOT = `${PREFIX}~`;

/** 코단스가 볼 저장소를 고르는 깃허브 화면(앱 설치) */
export const INSTALL_URL = "https://github.com/apps/hanseditor-reader/installations/new";
export const isGithub = (path) => typeof path === "string" && path.startsWith(PREFIX);
export const isAvailable = () => Boolean(CLIENT_ID);

const READ_ONLY =
  "깃허브 파일은 읽기 전용이에요 — 「다른 이름으로 저장」으로 내 컴퓨터에 남길 수 있어요";

/* ── 주소: github://~ · github://주인/저장소 · github://주인/저장소@브랜치/폴더/파일 ── */

function parse(path) {
  const rest = path.slice(PREFIX.length);
  if (rest === "~") return { level: "root" };
  const [owner, repoPart = ""] = rest.split(/\/(.*)/s);
  const at = repoPart.indexOf("@");
  if (at < 0) return { level: "repo", owner, repo: repoPart };
  const repo = repoPart.slice(0, at);
  const [branch, file = ""] = repoPart.slice(at + 1).split(/\/(.*)/s);
  return { level: "tree", owner, repo, branch: decodeURIComponent(branch), file };
}

const repoPath = (owner, repo) => `${PREFIX}${owner}/${repo}`;
const branchPath = (owner, repo, branch) =>
  `${repoPath(owner, repo)}@${encodeURIComponent(branch)}`;
const encodePath = (path) => path.split("/").map(encodeURIComponent).join("/");

function contentsUrl({ owner, repo, branch, file }) {
  const tail = file ? `/${encodePath(file)}` : "";
  return `${API}/repos/${owner}/${repo}/contents${tail}?ref=${encodeURIComponent(branch)}`;
}

/** 파일 내용을 받는 주소. 로그인하지 않았으면 API 횟수(한 시간 60번)에 들지 않는 원본 주소로 받는다 */
const fileUrl = (at) =>
  isConnected()
    ? contentsUrl(at)
    : `${RAW}/${at.owner}/${at.repo}/${encodePath(at.branch)}/${encodePath(at.file)}`;

export function githubName(path) {
  const at = parse(path);
  if (at.level === "root") return "깃허브";
  if (at.level === "repo") return at.repo;
  return at.file ? at.file.split("/").pop() : at.branch;
}

export function githubParent(path) {
  const at = parse(path);
  if (at.level === "root") return "";
  if (at.level === "repo") return GITHUB_ROOT;
  if (!at.file) return repoPath(at.owner, at.repo);
  const slash = path.lastIndexOf("/");
  return path.slice(0, slash);
}

/** 문서 속 상대 링크가 가리키는 저장소 파일 */
export function resolveLink(path, link) {
  const { owner, repo, branch, file } = parse(path);
  const parts = link.startsWith("/") ? [] : file.split("/").slice(0, -1);
  for (const part of link.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return `${branchPath(owner, repo, branch)}/${parts.join("/")}`;
}

/** 탐색기 머리에 보일 위치: 저장소 › 브랜치 › 폴더 */
export function githubTrail(path) {
  const at = parse(path);
  if (at.level === "root") return "깃허브";
  if (at.level === "repo") return `깃허브 › ${at.owner}`;
  return [`${at.owner}/${at.repo}`, at.branch, ...at.file.split("/").filter(Boolean)].join(" › ");
}

export function githubWebLink(path, dir) {
  const at = parse(path);
  if (at.level === "root") return "https://github.com";
  if (at.level === "repo") return `https://github.com/${at.owner}/${at.repo}`;
  const kind = dir || !at.file ? "tree" : "blob";
  return `https://github.com/${at.owner}/${at.repo}/${kind}/${at.branch}/${at.file}`;
}

/* ── 요청: github.com 로그인 주소는 화면에서 직접 부를 수 없어(CORS) 앱이 대신 보낸다 ── */

async function send(
  url,
  { method = "GET", body = null, accept, binary = false, auth = true } = {},
) {
  const args = {
    url,
    method,
    token: auth ? await token() : null,
    body: body ? JSON.stringify(body) : null,
    accept: accept || "application/vnd.github+json",
    binary,
  };
  return IS_ANDROID ? invoke("plugin:ed|githubRequest", args) : invoke("github_request", args);
}

async function request(url, options) {
  const reply = await send(url, options);
  if (reply.status === 401) {
    await forgetToken();
    throw new Error("깃허브 연결이 만료됐어요 — 다시 연결해 주세요");
  }
  if (reply.status === 404) {
    const why = isConnected()
      ? "깃허브에 없는 경로예요"
      : "공개 저장소에 없는 경로예요. 비공개 저장소는 내 깃허브를 연결하면 열려요";
    throw Object.assign(new Error(why), { missing: true });
  }
  if (reply.status >= 400) {
    const message = safeJson(reply.body)?.message || `HTTP ${reply.status}`;
    if (!isConnected() && /rate limit/i.test(message)) {
      throw new Error(
        "로그인 없이 한 시간에 볼 수 있는 횟수를 다 썼어요. 내 깃허브를 연결하면 이어서 볼 수 있어요",
      );
    }
    throw new Error(`깃허브가 요청을 거부했어요 — ${message}`);
  }
  return reply.body;
}

const safeJson = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const getJson = async (url, options) => JSON.parse(await request(url, options));

/*
 * ── 로그인 정보: PC는 윈도우 사용자 계정으로 잠가 두고, 휴대폰은 안드로이드 키 저장소 열쇠로 잠가 앱 설정에 둔다.
 *    휴대폰 화면 저장소에는 「잠가 둠」 표시만 남긴다 ──
 */

const ANDROID_SEALED = "android-keystore";
const ANDROID_SECRET = "github-token";

let cachedToken = null;

async function androidToken(saved) {
  if (saved !== ANDROID_SEALED) {
    await keepToken(saved);
    return saved;
  }
  const { value } = await invoke("plugin:ed|secretLoad", { name: ANDROID_SECRET });
  if (!value) localStorage.removeItem(TOKEN_KEY);
  return value || null;
}

async function token() {
  if (cachedToken) return cachedToken;
  const saved = localStorage.getItem(TOKEN_KEY);
  if (!saved) return null;
  if (IS_ANDROID) return (cachedToken = await androidToken(saved));
  const bytes = await invoke("unprotect_secret", { bytes: [...fromBase64(saved)] });
  return (cachedToken = new TextDecoder().decode(new Uint8Array(bytes)));
}

async function keepToken(value) {
  cachedToken = value;
  if (IS_ANDROID) {
    await invoke("plugin:ed|secretSave", { name: ANDROID_SECRET, value });
    return localStorage.setItem(TOKEN_KEY, ANDROID_SEALED);
  }
  const sealed = await invoke("protect_secret", { bytes: [...new TextEncoder().encode(value)] });
  localStorage.setItem(TOKEN_KEY, toBase64(new Uint8Array(sealed)));
}

async function forgetToken() {
  cachedToken = null;
  forgetTrees();
  localStorage.removeItem(TOKEN_KEY);
  if (IS_ANDROID) await invoke("plugin:ed|secretDelete", { name: ANDROID_SECRET }).catch(() => {});
}

/** 휴대폰: 예전 판이 화면 저장소에 평문으로 둔 토큰을 켤 때 키 저장소로 옮기고 평문은 지운다 */
export async function sealLegacyToken() {
  if (IS_ANDROID && localStorage.getItem(TOKEN_KEY)) await token();
}

export const isConnected = () => Boolean(localStorage.getItem(TOKEN_KEY));
export const needsLogin = (error) => /다시 연결/.test(String(error?.message || error));
export const disconnect = forgetToken;

/** ms만큼 쉬되, 앱이 다시 앞으로 오면 바로 깬다(휴대폰은 뒤에 있는 동안 타이머가 멈춘다) */
function napUntilVisible(ms) {
  return new Promise((resolve) => {
    const wake = () => {
      if (document.hidden) return;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      resolve();
    };
    const timer = setTimeout(() => {
      document.removeEventListener("visibilitychange", wake);
      resolve();
    }, ms);
    document.addEventListener("visibilitychange", wake);
  });
}

const withTimeout = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("시간 초과")), ms)),
  ]);

/**
 * 기기 인증: 깃허브가 준 코드를 사장님이 github.com/login/device 에 넣으면 로그인된다.
 * show(code, url)로 화면에 코드를 띄우고, 돌려받은 signal로 취소를 안다
 */
export async function login(show) {
  if (await token()) return;
  const start = await getJson(`https://github.com/login/device/code?client_id=${CLIENT_ID}`, {
    method: "POST",
    accept: "application/json",
    auth: false,
  });
  const view = show(start.user_code, start.verification_uri);
  let wait = (start.interval || 5) * 1000;
  const deadline = Date.now() + start.expires_in * 1000;
  const tokenUrl =
    "https://github.com/login/oauth/access_token" +
    `?client_id=${CLIENT_ID}&device_code=${start.device_code}` +
    "&grant_type=urn:ietf:params:oauth:grant-type:device_code";

  while (Date.now() < deadline) {
    await napUntilVisible(wait);
    if (view.canceled()) throw Object.assign(new Error("취소"), { code: "CANCELED" });
    // 앱이 뒤로 갔던 사이 걸려 있던 요청은 답이 안 올 수 있다. 오래 걸리면 버리고 다시 묻는다
    const reply = await withTimeout(
      getJson(tokenUrl, { method: "POST", accept: "application/json", auth: false }),
      20_000,
    ).catch(() => ({ error: "authorization_pending" }));
    if (reply.access_token) {
      await keepToken(reply.access_token);
      view.done();
      return;
    }
    if (reply.error === "slow_down") wait += 5000;
    else if (reply.error !== "authorization_pending") {
      view.done();
      throw new Error(reply.error === "access_denied" ? "깃허브에서 거부했어요" : reply.error);
    }
  }
  view.done();
  throw new Error("코드 입력 시간이 초과됐어요. 다시 해 주세요");
}

/* ── 주소로 열기: 공개 저장소는 로그인 없이 ── */

/** 주소에 든 「브랜치/폴더/파일」에서 브랜치를 가려낸다. 브랜치 이름에 /가 들어갈 수 있다 */
async function splitBranch(owner, repo, tail) {
  const whole = tail.join("/");
  const refs = await getJson(
    `${API}/repos/${owner}/${repo}/git/matching-refs/heads/${encodeURIComponent(tail[0])}`,
  );
  const branch =
    refs
      .map((ref) => ref.ref.replace("refs/heads/", ""))
      .filter((name) => whole === name || whole.startsWith(`${name}/`))
      .sort((a, b) => b.length - a.length)[0] || tail[0];
  return { branch, file: whole.slice(branch.length + 1) };
}

/** 깃허브 웹 주소나 「소유자/저장소」를 앱이 여는 주소로 바꾼다. 저장소 주소면 기본 브랜치를 연다 */
export async function openAddress(text) {
  const rest = text
    .trim()
    .replace(/^(https?:\/\/)?(www\.)?github\.com\//i, "")
    .replace(/[?#].*$/, "");
  const [owner, name = "", kind, ...tail] = rest.split("/").filter(Boolean).map(decodeURIComponent);
  const repo = name.replace(/\.git$/, "");
  if (![owner, repo].every((part) => /^[\w.-]+$/.test(part || ""))) {
    throw new Error("깃허브 저장소 주소를 확인해 주세요");
  }
  if (tail.length && (kind === "tree" || kind === "blob")) {
    const { branch, file } = await splitBranch(owner, repo, tail);
    const base = branchPath(owner, repo, branch);
    return { path: file ? `${base}/${file}` : base, dir: kind === "tree" };
  }
  const { default_branch: branch } = await getJson(`${API}/repos/${owner}/${repo}`);
  return { path: branchPath(owner, repo, branch), dir: true };
}

/* ── 둘러보기 ── */

/** 한 번 본 항목이 폴더인지 기억해 둔다(즐겨찾기·최근 목록에서 다시 열 때) */
const known = new Map();

function entry(path, name, dir, extra = {}) {
  known.set(path, dir);
  return { name, path, dir, size: extra.size || 0, mtime: extra.mtime || 0 };
}

const byFolderThenName = (a, b) =>
  b.dir - a.dir || a.name.localeCompare(b.name, "ko", { numeric: true, sensitivity: "base" });

async function listRepos() {
  if (!isConnected()) return [];
  const repos = await getJson(`${API}/user/repos?per_page=100&sort=pushed`);
  // 저장소 주인이 한 명뿐이면 「주인/」을 떼어 이름이 잘리지 않게
  const owners = new Set(repos.map((repo) => repo.owner.login));
  return repos.map((repo) => {
    const name = owners.size > 1 ? repo.full_name : repo.name;
    const mtime = Date.parse(repo.pushed_at) || 0;
    return entry(repoPath(repo.owner.login, repo.name), name, true, { mtime });
  });
}

/** 브랜치는 최근에 올라온 것부터 — 클라우드 세션이 방금 올린 보고서를 바로 찾게. 날짜 순 목록은 로그인해야 받는다 */
async function listBranches(owner, repo) {
  const query = `query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){
    refs(refPrefix:"refs/heads/",first:100,orderBy:{field:TAG_COMMIT_DATE,direction:DESC}){
      nodes{name target{...on Commit{committedDate}}}}}}`;
  const reply = isConnected()
    ? await getJson(`${API}/graphql`, {
        method: "POST",
        body: { query, variables: { owner, repo } },
      }).catch(() => null)
    : null;
  const nodes = reply?.data?.repository?.refs?.nodes;
  if (!nodes) {
    // 날짜 순 목록을 못 받으면 이름 순으로라도 보여 준다
    const branches = await getJson(`${API}/repos/${owner}/${repo}/branches?per_page=100`);
    return branches.map((branch) => entry(branchPath(owner, repo, branch.name), branch.name, true));
  }
  return nodes.map((node) =>
    entry(branchPath(owner, repo, node.name), node.name, true, {
      mtime: Date.parse(node.target?.committedDate) || 0,
    }),
  );
}

/** 브랜치 안의 모든 폴더·파일을 한 번에 받는다 */
const getTree = ({ owner, repo, branch }) =>
  getJson(`${API}/repos/${owner}/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);

/**
 * 로그인하지 않으면 한 시간에 60번만 물을 수 있다. 폴더마다 묻지 않고
 * 브랜치 전체 목록을 한 번 받아 두고 쓴다. 새로고침하면 다시 받는다
 */
const TREE_KEEP_MS = 30 * 60_000;
const trees = new Map();

export function forgetTrees() {
  trees.clear();
  repoList = null;
}

async function publicTree(at) {
  const key = branchPath(at.owner, at.repo, at.branch);
  const kept = trees.get(key);
  if (kept && Date.now() - kept.at < TREE_KEEP_MS) return kept.tree;
  const tree = await getTree(at);
  trees.set(key, { tree, at: Date.now() });
  return tree;
}

/** 검색은 글자를 칠 때마다 부르므로 내 레포 목록도 잠깐 쥐고 쓴다 */
let repoList = null;

async function keptRepos() {
  if (!repoList || Date.now() - repoList.at > TREE_KEEP_MS) {
    repoList = { at: Date.now(), repos: await listRepos() };
  }
  return repoList.repos;
}

/** 로그인하지 않았을 때의 폴더 목록. 목록이 너무 커서 잘려 온 저장소면 null */
async function publicDir(at) {
  const { tree, truncated } = await publicTree(at);
  if (truncated) return null;
  const base = at.file ? `${at.file}/` : "";
  const branchRoot = branchPath(at.owner, at.repo, at.branch);
  return tree
    .filter(({ path }) => path.startsWith(base) && !path.slice(base.length).includes("/"))
    .map((item) =>
      entry(`${branchRoot}/${item.path}`, item.path.slice(base.length), item.type === "tree", item),
    );
}

export async function listDir(path) {
  const at = parse(path);
  if (at.level === "root") return listRepos();
  if (at.level === "repo") return listBranches(at.owner, at.repo);
  const all = isConnected() ? null : await publicDir(at);
  if (all) return all.sort(byFolderThenName);
  const items = await getJson(contentsUrl(at));
  if (!Array.isArray(items)) throw new Error("폴더가 아니에요");
  return items
    .map((item) => entry(`${path}/${item.name}`, item.name, item.type === "dir", item))
    .sort(byFolderThenName);
}

export async function pathKind(path) {
  const at = parse(path);
  if (at.level !== "tree" || !at.file) return "dir";
  if (known.has(path)) return known.get(path) ? "dir" : "file";
  try {
    const found = await getJson(contentsUrl(at));
    known.set(path, Array.isArray(found));
    return Array.isArray(found) ? "dir" : "file";
  } catch {
    return "none";
  }
}

/** 지금 보는 곳 안에서 이름 찾기: 브랜치 안이면 파일 전체 목록, 그 위면 저장소·브랜치 이름 */
export async function search(root, query, limit) {
  const at = parse(root);
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (name) => terms.every((term) => name.toLowerCase().includes(term));
  if (at.level !== "tree") {
    const list = at.level === "root" ? await keptRepos() : await listBranches(at.owner, at.repo);
    return list.filter((item) => matches(item.name)).slice(0, limit);
  }
  const tree = await publicTree(at);
  const base = at.file ? `${at.file}/` : "";
  const branchRoot = branchPath(at.owner, at.repo, at.branch);
  return tree.tree
    .filter((item) => item.path.startsWith(base))
    .filter((item) => matches(item.path.split("/").pop()))
    .slice(0, limit)
    .map((item) =>
      entry(`${branchRoot}/${item.path}`, item.path.split("/").pop(), item.type === "tree", item),
    );
}

/* ── 파일 읽기: 원본 그대로 받는다. 고친 시각은 바뀌지 않는 값(1)으로 두어 2초마다 묻지 않는다 ── */

export async function readText(path) {
  const at = parse(path);
  const text = await request(fileUrl(at), { accept: "application/vnd.github.raw" });
  known.set(path, false);
  return { text, encoding: "UTF-8", size: text.length, mtime: 1, name: githubName(path) };
}

const MIME = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  bmp: "image/bmp",
  ico: "image/x-icon",
  pdf: "application/pdf",
};

export async function readDataUrl(path) {
  const base64 = await request(fileUrl(parse(path)), {
    accept: "application/vnd.github.raw",
    binary: true,
  });
  const ext = path.split(".").pop().toLowerCase();
  return `data:${MIME[ext] || "application/octet-stream"};base64,${base64}`;
}

export const fileMtimes = (paths) => paths.map(() => 1);

export const readOnly = () => Promise.reject(new Error(READ_ONLY));
