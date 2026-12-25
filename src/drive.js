// 코단스 안드로이드판 — 구글 드라이브 로그인: 드라이브 파일·폴더를 gdrive://ID 주소로 다루고, 이름·부모 폴더를 기억해 탐색기·탭·최근 목록·통합검색이 휴대폰 폴더처럼 쓰게 한다 (2026-12-07, 2026-12-23)
import { invoke } from "@tauri-apps/api/core";

const ed = (command, args = {}) => invoke(`plugin:ed|${command}`, args);

const PREFIX = "gdrive://";
const STORE_KEY = "hb-drive-items";
const ROOT_KEY = "hb-drive-root";
const ACCOUNT_KEY = "hb-drive-account";
const KEEP_ITEMS = 3000;

/**
 * 드라이브 로그인을 보여 줄 판인가. 구글에 등록한 서명이 플레이판 것이라,
 * 도구/안드로이드빌드.mjs에 --drive를 준 플레이판에서만 켠다
 */
export const LOGIN_READY = typeof __DRIVE_LOGIN__ !== "undefined" && __DRIVE_LOGIN__;

export const DRIVE_ROOT = `${PREFIX}root`;
export const DRIVE_SHARED = `${PREFIX}shared`;
export const DRIVE_COMPUTERS = `${PREFIX}computers`;

export const isDrive = (path) => typeof path === "string" && path.startsWith(PREFIX);

export const idOf = (path) => path.slice(PREFIX.length);
const pathOf = (id) => PREFIX + id;

/* ── 이름·부모 폴더 기억: 앱을 다시 켜도 탭·최근 목록에 이름이 보이게 ── */

const items = new Map(Object.entries(JSON.parse(localStorage.getItem(STORE_KEY) || "{}")));
let rootId = localStorage.getItem(ROOT_KEY) || "";
let saveTimer = null;

// 드라이브는 휴지통으로 옮긴 직후 목록을 물으면 그 파일을 잠시 더 준다. 그동안 목록에서 뺀다
const TRASHED_MS = 60 * 1000;
const trashed = new Set();

function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    while (items.size > KEEP_ITEMS) items.delete(items.keys().next().value);
    localStorage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(items)));
  }, 500);
}

function info(id) {
  if (id === "root") return { name: "내 드라이브", dir: true, parent: "" };
  if (id === "shared") return { name: "공유 문서함", dir: true, parent: "" };
  if (id === "computers") return { name: "컴퓨터", dir: true, parent: "" };
  return items.get(id);
}

/** 드라이브가 준 항목을 기억하고 탐색기 항목 모양으로 바꾼다. 내 드라이브 맨 위 ID는 "root"로 맞춘다 */
function remember(entry, parent = null) {
  const known = items.get(entry.id);
  const raw = parent ?? entry.parent;
  const item = {
    name: entry.name,
    dir: entry.dir,
    parent: raw && raw === rootId ? "root" : raw || known?.parent || "",
    mtime: entry.mtime,
    ...(entry.google ? { google: true } : {}),
  };
  items.delete(entry.id);
  items.set(entry.id, item);
  persist();
  return {
    name: entry.name,
    path: pathOf(entry.id),
    dir: entry.dir,
    size: entry.size,
    mtime: entry.mtime,
    hidden: entry.google,
  };
}

const byFolderThenName = (a, b) =>
  b.dir - a.dir || a.name.localeCompare(b.name, "ko", { numeric: true, sensitivity: "base" });

/** 파일 선택 창으로 고른 구글 드라이브 폴더(로그인 없이 쓰는 길)인가 */
export const isDriveFolder = (uri) => uri.startsWith("content://com.google.android.apps.docs.storage");

/* ── 주소 도우미 ── */

export function driveName(path) {
  const id = idOf(path).split("/")[0];
  return info(id)?.name || id;
}

export function driveParent(path) {
  const parent = info(idOf(path))?.parent;
  return parent ? pathOf(parent) : "";
}

/** 새 파일·이름 바꾸기는 「폴더주소/새이름」으로 넘어온다 */
function splitTarget(path) {
  const [id, name] = path.replace(PREFIX, "").split(/[\\/](.*)/s);
  return { id, name };
}

/** 탐색기 머리에 보일 위치: 내 드라이브 › 폴더 › 폴더 */
export function driveTrail(path) {
  const names = [];
  for (let id = idOf(path); id && names.length < 12; id = info(id)?.parent) {
    names.unshift(info(id)?.name || "…");
    if (!info(id)) break;
  }
  return names.join(" › ");
}

export function driveWebLink(path) {
  const id = idOf(path);
  return info(id)?.dir
    ? `https://drive.google.com/drive/folders/${id}`
    : `https://drive.google.com/file/d/${id}/view`;
}

/* ── 연결 ── */

export const isConnected = () => LOGIN_READY && Boolean(rootId);
export const accountName = () => localStorage.getItem(ACCOUNT_KEY) || "";

/** 처음이면 구글 동의 화면이 뜬다. 그다음부터는 바로 된다 */
export async function connect() {
  const result = await ed("driveConnect");
  rootId = result.rootId;
  localStorage.setItem(ROOT_KEY, rootId);
  localStorage.setItem(ACCOUNT_KEY, result.account);
}

export async function disconnect() {
  await ed("driveDisconnect").catch(() => {});
  rootId = "";
  items.clear();
  localStorage.removeItem(ROOT_KEY);
  localStorage.removeItem(ACCOUNT_KEY);
  localStorage.removeItem(STORE_KEY);
  localStorage.removeItem(COMPUTERS_KEY);
}

export const needsConsent = (error) => /다시 연결/.test(String(error?.message || error));

/* ── 파일 다루기: api.js가 gdrive:// 주소일 때 부른다 ── */

export async function listDir(path) {
  const folder = idOf(path);
  const { entries } = await ed("driveList", { folder });
  if (folder === "computers") return listComputers(entries);
  return entries
    .filter((entry) => !trashed.has(entry.id))
    .map((entry) => remember(entry, folder))
    .sort(byFolderThenName);
}

/* ── 컴퓨터: 흔한 이름은 바로 찾고, 이름을 바꾼 컴퓨터는 일주일에 한 번 뒤에서 전체를 훑어 기억한다 ── */

const COMPUTERS_KEY = "hb-drive-computers";
const RESCAN_MS = 7 * 24 * 60 * 60 * 1000;
let scanning = false;

function listComputers(quick) {
  const saved = JSON.parse(localStorage.getItem(COMPUTERS_KEY) || "null");
  const byId = new Map([...(saved?.entries || []), ...quick].map((entry) => [entry.id, entry]));
  if (!scanning && (!saved || Date.now() - saved.at > RESCAN_MS)) scanComputers();
  return [...byId.values()].map((entry) => remember(entry, "computers")).sort(byFolderThenName);
}

async function scanComputers() {
  scanning = true;
  try {
    const { entries } = await ed("driveComputers");
    localStorage.setItem(COMPUTERS_KEY, JSON.stringify({ at: Date.now(), entries }));
    document.dispatchEvent(new CustomEvent("drive-computers"));
  } catch {
    // 끊기면 다음에 「컴퓨터」를 열 때 다시 훑는다
  } finally {
    scanning = false;
  }
}

export async function search(query, limit) {
  const { entries } = await ed("driveSearch", { query, limit });
  return entries.filter((entry) => !trashed.has(entry.id)).map((entry) => remember(entry));
}

/** 이름을 모르는 윗폴더를 위로 차례로 물어 채운다. 찾은 파일의 위치(폴더 › 폴더)와 옆 파일 찾기에 쓴다 */
export async function learnParents(paths, levels = 8) {
  let asking = paths.map((path) => info(idOf(path))?.parent);
  for (let level = 0; level < levels; level++) {
    asking = [...new Set(asking.map(firstUnknown).filter(Boolean))].slice(0, 40);
    if (!asking.length) return;
    const { items: found } = await ed("driveMeta", { ids: asking });
    const known = found.filter((entry) => entry?.id).map((entry) => remember(entry));
    if (!known.length) return;
    asking = known.map((entry) => info(idOf(entry.path)).parent);
  }
}

/** id에서 위로 올라가며 아직 이름을 모르는 첫 폴더 */
function firstUnknown(id) {
  for (let at = id, step = 0; at && step < 12; at = info(at).parent, step++) {
    if (!info(at)) return at;
  }
  return null;
}

/** 구글 문서·시트·슬라이드는 코단스가 읽을 수 없어 드라이브 앱·브라우저로 연다 */
export const isGoogleDoc = (path) => isDrive(path) && Boolean(info(idOf(path))?.google);

/* ── 문서에 딸린 파일: 문서가 든 폴더부터 위로 찾는다 ── */

export const hasNeighbors = (path) => Boolean(info(idOf(path))?.parent);

function foldersAbove(path) {
  const folders = [];
  for (let at = driveParent(path); at && folders.length < 6; at = driveParent(at)) folders.push(at);
  return folders;
}

export async function previewUrl(path) {
  await learnParents([path], 3).catch(() => {});
  return invoke("preview_doc_url", { folders: foldersAbove(path), name: driveName(path) });
}

export const overlayPlace = (path) => `${driveParent(path)}/${driveName(path)}`;

/** 문서 속 상대 링크가 가리키는 항목의 주소. 못 찾으면 null */
export async function resolveLink(path, link) {
  let at = driveParent(path);
  for (const name of link.split("/").filter((part) => part && part !== ".")) {
    if (!at) return null;
    at = name === ".." ? driveParent(at) : (await listDir(at)).find((entry) => entry.name === name)?.path;
  }
  return at || null;
}

export async function readText(path, encoding) {
  const file = await ed("driveRead", { id: idOf(path), encoding });
  remember(file.entry);
  return {
    text: file.text,
    encoding: file.encoding,
    size: file.size,
    mtime: file.mtime,
    name: file.entry.name,
  };
}

export async function readDataUrl(path) {
  return (await ed("driveReadData", { id: idOf(path) })).url;
}

export async function writeText(path, text, encoding) {
  const { mtime } = await ed("driveWrite", { id: idOf(path), text, encoding });
  const item = items.get(idOf(path));
  if (item) item.mtime = mtime;
  return mtime;
}

export async function pathKind(path) {
  const known = info(idOf(path));
  if (known) return known.dir ? "dir" : "file";
  try {
    const [entry] = (await ed("driveMeta", { ids: [idOf(path)] })).items;
    return entry?.id ? (remember(entry).dir ? "dir" : "file") : "none";
  } catch {
    return "none";
  }
}

/** 열린 문서를 2초마다 확인하지만 드라이브에는 이 간격으로만 묻는다 */
const ASK_EVERY_MS = 15_000;
let askedAt = 0;

/**
 * 바깥(PC·다른 기기)에서 바뀌었는지 보려고 고친 시각을 묻는다.
 * 지워졌으면 0, 인터넷이 끊겼거나 연결이 풀렸으면 아는 값 그대로(바뀌지 않음으로 본다)
 */
export async function fileMtimes(paths) {
  const known = paths.map((path) => items.get(idOf(path))?.mtime ?? 0);
  if (Date.now() - askedAt < ASK_EVERY_MS) return known;
  askedAt = Date.now();
  try {
    const { items: found } = await ed("driveMeta", { ids: paths.map(idOf) });
    return found.map((entry, index) => {
      if (entry === null) return 0;
      if (!entry.id) return known[index];
      return remember(entry).mtime;
    });
  } catch {
    return known;
  }
}

export async function create(target, dir) {
  const { id: parent, name } = splitTarget(target);
  const { entry } = await ed("driveCreate", { parent, name, dir });
  return remember(entry, parent).path;
}

/** 드라이브는 이름을 바꿔도 ID가 그대로라 주소도 그대로다 */
export async function rename(from, target) {
  const { name } = splitTarget(target);
  const { entry } = await ed("driveRename", { id: idOf(from), name });
  remember(entry);
  return from;
}

export async function trash(path) {
  const id = idOf(path);
  await ed("driveTrash", { id });
  trashed.add(id);
  setTimeout(() => trashed.delete(id), TRASHED_MS);
  items.delete(id);
  persist();
}
