// 코단스 안드로이드판 — 파일 선택 창으로 고른 파일·폴더(content:// 주소, 구글 드라이브·원드라이브 포함): 읽기·저장·폴더 둘러보기·찾기·만들기·이름 바꾸기,
// 이름·윗폴더 기억(앱을 다시 켜도 탭·최근 목록에 이름이 보이게), 붙잡아 둔 권한 확인·정리 (2026-12-10)
import { invoke } from "@tauri-apps/api/core";
import { isUri } from "./platform.js";

const ed = (command, args = {}) => invoke(`plugin:ed|${command}`, args);

const STORE_KEY = "hb-doc-items";
const KEEP_ITEMS = 3000;
/** 안드로이드 10 이하는 붙잡아 둘 수 있는 권한이 128개뿐이라 그 전에 쓰지 않는 것을 놓는다 */
const KEEP_GRANTS = 100;

/* ── 이름·윗폴더 기억 ── */

const items = new Map(Object.entries(JSON.parse(localStorage.getItem(STORE_KEY) || "{}")));
let saveTimer = null;

function persist() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    while (items.size > KEEP_ITEMS) items.delete(items.keys().next().value);
    localStorage.setItem(STORE_KEY, JSON.stringify(Object.fromEntries(items)));
  }, 500);
}

function note(uri, fields) {
  const item = { ...items.get(uri), ...fields };
  items.delete(uri);
  items.set(uri, item);
  persist();
  return item;
}

/** 안드로이드가 준 항목을 기억하고 탐색기 항목 모양으로 바꾼다 */
function remember(entry, parent) {
  note(entry.uri, {
    name: entry.name,
    dir: entry.dir,
    mtime: entry.mtime,
    ...(parent === undefined ? {} : { parent }),
  });
  return { name: entry.name, path: entry.uri, dir: entry.dir, size: entry.size, mtime: entry.mtime };
}

export function rememberName(uri, name) {
  if (name) note(uri, { name });
}

const byFolderThenName = (a, b) =>
  b.dir - a.dir || a.name.localeCompare(b.name, "ko", { numeric: true, sensitivity: "base" });

/* ── 주소 도우미 ── */

export function docName(path) {
  return items.get(path)?.name || decodeURIComponent(path).split(/[/:]/).pop();
}

/** 고른 폴더 안에서 둘러본 항목만 윗폴더를 안다. 따로 고른 파일·고른 폴더의 맨 위는 "" */
export const docParent = (path) => items.get(path)?.parent || "";

/** 탐색기 머리에 보일 위치: 고른 폴더 › 폴더 › 폴더 */
export function docTrail(path) {
  const names = [];
  for (let at = path; at && names.length < 12; at = docParent(at)) names.unshift(docName(at));
  return names.join(" › ");
}

/** 새 파일·이름 바꾸기는 「폴더주소/새이름」으로 넘어온다. 주소 안의 / 는 %2F로 감싸여 있어 마지막 / 가 경계다 */
function splitTarget(path) {
  const slash = path.lastIndexOf("/");
  return { folder: path.slice(0, slash), name: path.slice(slash + 1) };
}

/** 폴더 안 문서 주소(…/tree/X/document/Y)가 기대는 나무 권한 주소(…/tree/X) */
function treeOf(uri) {
  const at = uri.indexOf("/document/");
  return uri.includes("/tree/") && at > 0 ? uri.slice(0, at) : uri;
}

/* ── 파일 선택 창. 「모든 파일 접근」을 허용했으면 휴대폰 안 파일은 주소 대신 경로(/storage/…)로 온다 ── */

export async function pickFile() {
  const picked = await ed("pickFile");
  if (!picked.uri || picked.path) return picked.path || null;
  note(picked.uri, { name: picked.name, dir: false, parent: "" });
  return picked.uri;
}

/** near(문서 주소)를 주면 그 문서가 든 폴더에서 창이 열린다 */
export async function pickFolder(near = "") {
  const picked = await ed("pickFolder", { near });
  if (!picked.uri || picked.path) return picked.path || null;
  note(picked.uri, { name: picked.name, dir: true, parent: "" });
  return picked.uri;
}

/** 권한이 사라진 항목을 다시 고른다. 파일이었으면 파일 창, 폴더였으면 폴더 창 */
export const pickAgain = (path) => (items.get(path)?.dir ? pickFolder() : pickFile());

export const needsAccess = (error) => /다시 골라/.test(String(error?.message || error));

const noAccess = () => new Error("권한이 사라졌어요 — 다시 골라 주세요");

/* ── 붙잡아 둔 권한 ── */

export async function grantedSet() {
  return new Set((await ed("persistedUris")).uris);
}

/** 고른 폴더(나무 권한)들의 맨 위 주소 */
export async function pickedFolders() {
  const trees = [...(await grantedSet())].filter((uri) => uri.includes("/tree/"));
  return trees.map((tree) => `${tree}/document/${tree.split("/tree/").pop()}`);
}

export const isPhoneFolder = (uri) => uri.startsWith("content://com.android.externalstorage.");

const PROVIDERS = [
  ["com.google.android.apps.docs", "구글 드라이브"],
  ["com.microsoft.skydrive", "원드라이브"],
  ["com.dropbox", "드롭박스"],
  ["com.android.", "이 휴대폰"],
];

export const providerName = (uri) =>
  PROVIDERS.find(([authority]) => uri.startsWith(`content://${authority}`))?.[1] || "연결한 폴더";

/** 휴대폰 안 경로(/storage/…)는 골라서 받은 권한이 아니라 「모든 파일 접근」을 쓴다 */
export const hasAccess = (path, granted) =>
  !isUri(path) || granted.has(path) || granted.has(treeOf(path));

/** 권한이 KEEP_GRANTS개를 넘으면 keep(최근·즐겨찾기·열린 탭 등)이 쓰지 않는 권한을 놓는다 */
export async function prune(keep) {
  const granted = await grantedSet();
  if (granted.size <= KEEP_GRANTS) return;
  const used = new Set(keep.filter(isUri).map(treeOf));
  for (const uri of granted) {
    if (!used.has(uri)) await ed("releaseUri", { uri }).catch(() => {});
  }
}

/* ── 문서에 딸린 파일: 폴더째 고른 문서만 옆 파일(이미지·CSS·링크한 문서)을 볼 수 있다 ── */

/** 문서가 든 폴더부터 고른 폴더의 맨 위까지. 파일 하나만 골랐으면 빈 목록 */
function foldersAbove(path) {
  const folders = [];
  for (let at = docParent(path); at && folders.length < 12; at = docParent(at)) folders.push(at);
  return folders;
}

export const hasNeighbors = (path) => Boolean(docParent(path));

export const previewUrl = (path) =>
  invoke("preview_doc_url", { folders: foldersAbove(path), name: docName(path) });

/** 미리보기 서버가 저장 전 내용을 찾는 자리(폴더 주소/파일 이름) */
export const overlayPlace = (path) => `${docParent(path)}/${docName(path)}`;

/** 문서 속 상대 링크(../표/a.md)가 가리키는 항목의 주소. 못 찾으면 null */
export async function resolveLink(path, link) {
  let at = docParent(path);
  for (const name of link.split("/").filter((part) => part && part !== ".")) {
    if (!at) return null;
    at = name === ".." ? docParent(at) : (await listDir(at)).find((entry) => entry.name === name)?.path;
  }
  return at || null;
}

/* ── 파일 다루기: api.js가 content:// 주소일 때 부른다 ── */

/*
 * 바깥 바뀜 감지: 화면에 알려 준 시각(reported)과 그때 제공자가 준 시각(seen)을 짝지어 둔다.
 * 미디어 저장소·구글 드라이브 같은 제공자는 저장 직후에는 옛 시각을 주다가 조금 뒤에 바꾼다(12-10 흉내 기기 실측).
 * 저장 뒤 SETTLE_MS 동안 바뀐 시각은 내 저장으로 보고 짝만 고친다
 */
const SETTLE_MS = 10_000;

function track(path, mtime, settle = 0) {
  note(path, { reported: mtime, seen: mtime, settle });
}

export async function readText(path, encoding) {
  const file = await ed("readUri", { uri: path, encoding });
  note(path, { name: file.name });
  track(path, file.mtime);
  return file;
}

export async function writeText(path, text, encoding) {
  const { mtime } = await ed("writeUri", { uri: path, text, encoding });
  track(path, mtime, Date.now() + SETTLE_MS);
  return mtime;
}

export async function readDataUrl(path) {
  return (await ed("readUriData", { uri: path })).url;
}

export async function listDir(path) {
  const { entries } = await ed("listDocs", { uri: path });
  return entries.map((entry) => remember(entry, path)).sort(byFolderThenName);
}

export async function search(root, query, limit) {
  const { entries, above } = await ed("searchDocs", { uri: root, query, limit });
  for (const folder of above) remember(folder, folder.parent);
  return entries.map((entry) => remember(entry, entry.parent));
}

/** 통합검색: 저장해 둔 이름 목록에서 찾는다. busy면 아직 하위 폴더를 훑는 중 */
export async function find(root, query, limit, retry) {
  note(root, { dir: true });
  const answer = await ed("findDocs", { uri: root, query, limit, retry });
  for (const folder of answer.above) remember(folder, folder.parent);
  const error =
    answer.error === "NO_ACCESS" ? noAccess() : answer.error ? new Error("폴더를 읽지 못했어요") : null;
  return { ...answer, error, entries: answer.entries.map((entry) => remember(entry, entry.parent)) };
}

async function metaOf(paths) {
  return (await ed("docMeta", { uris: paths })).items;
}

/** 따로 고른 파일은 늘 파일. 모르는 항목은 묻고, 권한이 사라졌으면 「다시 골라」 오류로 알린다 */
export async function pathKind(path) {
  const known = items.get(path);
  if (known?.dir !== undefined) return known.dir ? "dir" : "file";
  const [meta] = await metaOf([path]);
  if (meta.state === "denied") throw noAccess();
  if (meta.state !== "ok") return "none";
  return remember(meta).dir ? "dir" : "file";
}

/**
 * 바깥(PC·다른 앱)에서 바뀌었는지 보려고 고친 시각을 묻는다.
 * 지워졌으면 0, 권한이 사라졌거나 잠깐 못 읽었거나 제공자가 시각을 주지 않거나 내 저장 직후면 아는 값 그대로(바뀌지 않음으로 본다)
 */
export async function fileMtimes(paths) {
  const tracked = paths.map((path) => items.get(path) || {});
  const known = tracked.map((item) => item.reported ?? item.mtime ?? 0);
  try {
    const found = await metaOf(paths);
    return found.map((meta, index) => {
      const item = tracked[index];
      if (meta.state === "gone") return 0;
      if (meta.state !== "ok" || !meta.mtime || meta.mtime === item.seen) return known[index];
      if (Date.now() < (item.settle || 0)) {
        note(paths[index], { seen: meta.mtime });
        return known[index];
      }
      track(paths[index], meta.mtime);
      return meta.mtime;
    });
  } catch {
    return known;
  }
}

export async function create(target, dir) {
  const { folder, name } = splitTarget(target);
  const entry = await ed("createDoc", { parent: folder, name, dir });
  return remember(entry, folder).path;
}

/** 제공자에 따라 이름을 바꾸면 주소가 바뀐다. 기억한 윗폴더는 새 주소로 옮긴다 */
export async function rename(from, target) {
  const { name } = splitTarget(target);
  const entry = await ed("renameDoc", { uri: from, name });
  const parent = docParent(from);
  if (entry.uri !== from) {
    items.delete(from);
    persist();
  }
  return remember(entry, parent).path;
}

export async function trash() {
  throw new Error("휴대폰 파일 앱에서 지워 주세요");
}
