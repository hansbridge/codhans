// 코단스 — 열린 문서(탭) 관리: 열기·저장·닫기, 인코딩, 바깥 변경 감지, 작업 복원 (2026-12-04)
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { IS_ANDROID, needsPowerShellBom } from "./platform.js";
import { isGithub } from "./github.js";
import { connectionLost, lostToast } from "./reconnect.js";
import { undo } from "@codemirror/commands";
import { api, basename, dirname, extname, errorText, rememberName } from "./api.js";
import { settings, pushRecent } from "./store.js";
import { loadDrafts, storeDrafts } from "./drafts.js";
import { isFavorite, toggleFavorite } from "./favorites.js";
import { createState, detectIndent, getView, showDoc, typeName } from "./editor.js";
import { el, icon, toast, dialog, menu } from "./ui.js";
import { APP_NAME } from "./app.js";
import { isViewOnly } from "./kinds.js";

const KIND_BY_EXT = {
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  html: "html",
  htm: "html",
  svg: "svg",
  png: "image",
  jpg: "image",
  jpeg: "image",
  gif: "image",
  webp: "image",
  avif: "image",
  bmp: "image",
  ico: "image",
  pdf: "pdf",
  txt: "text",
  log: "text",
};

const SYSTEM_OPEN_EXT = new Set([
  "exe",
  "msi",
  "dll",
  "zip",
  "7z",
  "rar",
  "mp4",
  "mkv",
  "mp3",
  "wav",
  "docx",
  "xlsx",
  "pptx",
  "hwp",
  "hwpx",
  "psd",
  "ai",
  "iso",
]);

const FILE_FILTERS = [
  { name: "모든 파일", extensions: ["*"] },
  { name: "마크다운", extensions: ["md", "markdown"] },
  { name: "HTML", extensions: ["html", "htm"] },
  { name: "텍스트 파일", extensions: ["txt", "log", "csv"] },
];

export const docEvents = new EventTarget();
export const docs = [];
export let active = null;

let untitledCount = 0;
let nextId = 1;

/** 저장 직전에 부르는 처리(자동 맞춤 등). main.js에서 정한다. */
export const hooks = { beforeSave: async () => {} };

function emit(type, detail) {
  docEvents.dispatchEvent(new CustomEvent(type, { detail }));
}

export function kindOf(name) {
  return KIND_BY_EXT[extname(name)] || "code";
}

function defaultMode(kind) {
  if (isViewOnly({ kind })) return "preview";
  return kind === "markdown" || kind === "html" || kind === "svg" ? "split" : "source";
}

function makeDoc({ path = null, name, text = "", encoding = "UTF-8", mtime = 0 }) {
  const kind = kindOf(name);
  const doc = {
    id: nextId++,
    path,
    name,
    kind,
    encoding,
    eol: /\r\n/.test(text) ? "CRLF" : "LF",
    mtime,
    mode: defaultMode(kind),
    indent: detectIndent(text),
    dirty: false,
    savedText: text.replace(/\r\n?/g, "\n"),
    languageLoaded: false,
    externalChange: null,
  };
  doc.saved = { eol: doc.eol, encoding };
  doc.state = createState(doc.savedText, doc);
  return doc;
}

export function docText(doc) {
  return (doc === active ? getView().state : doc.state).doc.toString();
}

/* ── 탭 표시 ── */

const tabsHost = document.getElementById("tabs");

export function renderTabs() {
  tabsHost.replaceChildren(
    ...docs.map((doc) => {
      const close = el(
        "button.tab-close",
        {
          type: "button",
          title: "닫기 (Ctrl+W)",
          onclick: (event) => {
            event.stopPropagation();
            closeDoc(doc);
          },
        },
        [doc.dirty ? el("span.dirty-dot", {}, "●") : icon("close")],
      );

      return el(
        `div.tab${doc === active ? ".active" : ""}${doc.dirty ? ".dirty" : ""}`,
        {
          title: doc.path || "저장하지 않은 새 문서",
          onclick: () => activate(doc),
          onauxclick: (event) => event.button === 1 && closeDoc(doc),
          oncontextmenu: (event) => {
            event.preventDefault();
            tabMenu(doc, event.clientX, event.clientY);
          },
        },
        [el("span.tab-name", {}, doc.name), close],
      );
    }),
    el("button.tab-add", { type: "button", title: "새 문서 (Ctrl+N)", onclick: () => newDoc() }, [
      icon("plus"),
    ]),
  );
  tabsHost.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  updateTitle();
}

// 탭 줄 빈 곳을 두 번 누르면 새 문서
// 켜는 동안이나 창 크기가 바뀔 때 탭 줄이 좁아져도 보던 탭이 잘리지 않게
new ResizeObserver(() =>
  tabsHost.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" }),
).observe(tabsHost);

tabsHost.addEventListener("dblclick", (event) => event.target === tabsHost && newDoc());

function tabMenu(doc, x, y) {
  menu(
    [
      { label: "닫기", action: () => closeDoc(doc) },
      { label: "다른 탭 모두 닫기", action: () => closeOthers(doc) },
      "-",
      {
        label: doc.path && isFavorite(doc.path) ? "즐겨찾기에서 제거" : "즐겨찾기에 추가",
        icon: "star",
        disabled: !doc.path,
        action: () => toggleFavorite(doc.path),
      },
      {
        label: "경로 복사",
        icon: "copy",
        disabled: !doc.path,
        action: () => navigator.clipboard.writeText(doc.path),
      },
      {
        label: "파일 탐색기에서 보기",
        icon: "folder",
        disabled: !doc.path,
        action: () => api.revealPath(doc.path),
      },
    ],
    x,
    y,
  );
}

function updateTitle() {
  const name = active ? `${active.dirty ? "● " : ""}${active.name} — ` : "";
  if (!IS_ANDROID) getCurrentWindow().setTitle(`${name}${APP_NAME}`);
  document.dispatchEvent(new CustomEvent("title-changed", { detail: name.replace(/ — $/, "") }));
}

/* ── 활성화 ── */

export async function activate(doc) {
  if (active && active !== doc && docs.includes(active)) active.state = getView().state;
  active = doc;
  renderTabs();
  // 편집기에 새 문서를 먼저 올린 뒤 알린다. 거꾸로면 보기 칸이 앞 문서 글을 그린다.
  const shown = showDoc(doc, () => active === doc);
  emit("active", doc);
  await shown;
  // 휴대폰·태블릿에서 글 칸에 커서를 넣으면 키보드가 올라와 화면 절반을 가린다. 새 문서를 쓸 때만 넣는다
  if (!isViewOnly(doc) && !(IS_ANDROID && doc.path)) getView().focus();
  saveSession();
}

/**
 * 문서 종류 바꾸기. 저장 안 한 새 문서는 이름 끝(확장자)까지 바꿔 저장할 때 맞게 붙고,
 * 파일은 이름을 그대로 두고 보기 종류만 바꾼다.
 */
export function setDocType(doc, ext) {
  if (doc.path) doc.typeExt = extname(doc.name) === ext ? null : ext;
  else doc.name = `${doc.name.replace(/\.[^.]+$/, "")}.${ext}`;
  doc.kind = kindOf(typeName(doc));
  doc.mode = defaultMode(doc.kind);
  doc.languageLoaded = false;
  if (doc !== active) return renderTabs();
  doc.state = getView().state;
  activate(doc);
}

export function cycleTab(step) {
  if (docs.length < 2) return;
  const index = (docs.indexOf(active) + step + docs.length) % docs.length;
  activate(docs[index]);
}

/* ── 열기 ── */

export function newDoc(kindExt = "md") {
  untitledCount++;
  const doc = makeDoc({ name: `새 문서 ${untitledCount}.${kindExt}` });
  docs.push(doc);
  activate(doc);
  return doc;
}

async function readDoc(path, encoding = null) {
  const file =
    isViewOnly({ kind: kindOf(path) })
      ? { text: "", encoding: "UTF-8", mtime: 0 }
      : await api.readText(path, encoding);
  return makeDoc({ path, name: basename(path), ...file });
}

/** 코단스가 다루지 않는 형식(워드·압축 파일 등)을 다른 프로그램·앱으로 연다 */
export async function openOutside(path) {
  try {
    await api.openDefault(path);
  } catch (error) {
    toast(`열지 못했어요 — ${errorText(error)}`, { tone: "danger" });
  }
}

export async function openPath(path, { encoding = null } = {}) {
  const existing = docs.find((doc) => doc.path?.toLowerCase() === path.toLowerCase());
  if (existing && !encoding) return activate(existing);

  const ext = extname(path);
  if (SYSTEM_OPEN_EXT.has(ext)) {
    await openOutside(path);
    return;
  }

  try {
    const doc = await readDoc(path, encoding);

    if (existing) {
      docs.splice(docs.indexOf(existing), 1, doc);
    } else if (active && !active.path && !active.dirty && docText(active) === "") {
      docs.splice(docs.indexOf(active), 1, doc);
      active = null;
    } else {
      docs.push(doc);
    }
    pushRecent(path);
    await activate(doc);
  } catch (error) {
    if (connectionLost(path, error)) lostToast(path, (next) => openPath(next, { encoding }));
    else toast(`열지 못했어요 — ${errorText(error)}`, { tone: "danger" });
  }
}

export async function openPaths(paths) {
  for (const path of paths) {
    let kind;
    try {
      kind = await api.pathKind(path);
    } catch (error) {
      if (connectionLost(path, error)) lostToast(path, (next) => openPaths([next]));
      else toast(`열지 못했어요 — ${errorText(error)}`, { tone: "danger" });
      continue;
    }
    if (kind === "dir") emit("open-folder", path);
    else if (kind === "file") await openPath(path);
  }
}

export async function openWithDialog() {
  if (IS_ANDROID) {
    const picked = await api.android.pickFile();
    if (picked) await openPaths([picked]);
    return;
  }
  const picked = await openDialog({
    multiple: true,
    defaultPath: active?.path ? dirname(active.path) : settings.explorerRoot || undefined,
    filters: FILE_FILTERS,
  });
  if (picked) await openPaths([].concat(picked));
}

/** 인코딩을 바꿔 다시 읽는다(한글이 깨져 보일 때). */
export async function reopenWithEncoding(doc, encoding) {
  if (!doc.path) return;
  if (doc.dirty && !(await askDiscard(doc))) return;
  await openPath(doc.path, { encoding });
}

/* ── 저장 ── */

/** 안드로이드는 파일 선택 창에서 자리(휴대폰·구글 드라이브 등)와 이름을 고른다 */
async function pickSaveUri(name) {
  const picked = await api.android.createFile(name);
  if (!picked.uri) return null;
  rememberName(picked.uri, picked.name);
  return picked.uri;
}

export async function saveDoc(doc = active, { as = false } = {}) {
  if (!doc || isViewOnly(doc)) return false;
  if (doc === active) doc.state = getView().state;

  // 깃허브 파일은 읽기 전용이라 저장하면 내 컴퓨터·휴대폰에 새로 남긴다
  const readOnly = isGithub(doc.path);
  let path = readOnly ? null : doc.path;
  if (!path || as) {
    path = IS_ANDROID
      ? await pickSaveUri(doc.name)
      : await saveDialog({
          defaultPath: (!readOnly && doc.path) || doc.name,
          filters: FILE_FILTERS,
        });
    if (!path) return false;
  }

  await hooks.beforeSave(doc);
  const text = docText(doc);
  const onDisk = doc.eol === "CRLF" ? text.replace(/\n/g, "\r\n") : text;
  if (needsPowerShellBom(path, doc.encoding, text)) doc.encoding = "UTF-8 BOM";

  try {
    doc.mtime = await api.writeText(path, onDisk, doc.encoding);
  } catch (error) {
    // 휴대폰에서 고른 파일의 권한이 사라졌으면(다른 앱이 파일을 바꿔 끼운 때 등) 쓴 글을 다른 곳에 남기는 길을 그 자리에서 준다
    const lost = connectionLost(path, error);
    const message = lost
      ? "이 파일의 권한이 사라져 저장하지 못했어요"
      : `저장하지 못했어요 — ${errorText(error)}`;
    toast(message, {
      tone: "danger",
      duration: lost ? 15_000 : 6000,
      ...(lost ? { action: () => saveDoc(doc, { as: true }), actionLabel: "다른 곳에 저장" } : {}),
    });
    return false;
  }

  const renamed = path !== doc.path;
  doc.path = path;
  doc.dirty = false;
  doc.savedText = text;
  doc.saved = { eol: doc.eol, encoding: doc.encoding };
  doc.externalChange = null;

  if (renamed) {
    doc.name = basename(path);
    doc.typeExt = null;
    doc.kind = kindOf(doc.name);
    doc.languageLoaded = false;
    pushRecent(path);
    if (doc === active) await showDoc(doc, () => active === doc);
  }

  renderTabs();
  emit("saved", doc);
  saveSession();
  return true;
}

export async function saveAll() {
  for (const doc of docs.filter((item) => item.dirty)) {
    if (!(await saveDoc(doc))) return false;
  }
  return true;
}

/* ── 닫기 ── */

async function askDiscard(doc) {
  const choice = await dialog({
    subject: doc.name,
    title: "변경 내용을 저장할까요?",
    body: "저장하지 않고 닫으면 변경 내용이 사라져요.",
    buttons: [
      { label: "취소", value: "cancel" },
      { label: "저장 안 함", value: "discard", danger: true },
      { label: "저장", value: "save", primary: true },
    ],
  });
  if (choice === "save") return saveDoc(doc);
  return choice === "discard";
}

export async function closeDoc(doc = active) {
  if (!doc) return;
  if (doc.dirty && !(await askDiscard(doc))) return;

  const index = docs.indexOf(doc);
  docs.splice(index, 1);
  emit("closed", doc);

  if (doc === active) {
    active = null;
    if (docs.length) await activate(docs[Math.min(index, docs.length - 1)]);
    else newDoc();
  } else {
    renderTabs();
  }
  saveSession();
}

async function closeOthers(keep) {
  for (const doc of docs.filter((item) => item !== keep)) await closeDoc(doc);
}

/* ── 편집 반영 ── */

export function markChanged(doc) {
  const text = docText(doc);
  const metaChanged = doc.eol !== doc.saved.eol || doc.encoding !== doc.saved.encoding;
  const dirty = metaChanged || text.length !== doc.savedText.length || text !== doc.savedText;
  if (dirty !== doc.dirty) {
    doc.dirty = dirty;
    renderTabs();
  }
  saveSession();
}

/* ── 바깥 변경 감지: 코딩 에이전트가 파일을 고치면 바로 따라간다 ── */

function replaceDocText(doc, text) {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (doc === active) {
    const view = getView();
    const scrollTop = view.scrollDOM.scrollTop;
    const lineNumber = view.state.doc.lineAt(view.state.selection.main.head).number;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: normalized },
      userEvent: "external",
    });
    const line = view.state.doc.line(Math.min(lineNumber, view.state.doc.lines));
    view.dispatch({ selection: { anchor: line.from } });
    view.scrollDOM.scrollTop = scrollTop;
  } else {
    doc.state = doc.state.update({
      changes: { from: 0, to: doc.state.doc.length, insert: normalized },
    }).state;
  }
  doc.savedText = normalized;
  doc.dirty = false;
}

export async function reloadFromDisk(doc) {
  try {
    const file = await api.readText(doc.path, doc.encoding === "EUC-KR" ? "EUC-KR" : null);
    replaceDocText(doc, file.text);
    doc.mtime = file.mtime;
    doc.encoding = file.encoding;
    doc.saved = { ...doc.saved, encoding: file.encoding };
    doc.externalChange = null;
    renderTabs();
    emit("reloaded", doc);
  } catch (error) {
    toast(`다시 읽지 못했어요 — ${errorText(error)}`, { tone: "danger" });
  }
}

async function checkExternalChanges() {
  const watched = docs.filter((doc) => doc.path && !isViewOnly(doc));
  if (!watched.length || document.visibilityState !== "visible") return;

  const mtimes = await api.fileMtimes(watched.map((doc) => doc.path));
  for (const [index, doc] of watched.entries()) {
    const mtime = mtimes[index];
    if (mtime === doc.mtime || doc.externalChange === mtime) continue;

    if (mtime === 0) {
      doc.externalChange = 0;
      emit("external", doc);
    } else if (!doc.dirty) {
      await reloadFromDisk(doc);
      if (doc === active)
        toast("외부에서 변경된 내용을 다시 불러왔어요", {
          action: () => undo(getView()),
          actionLabel: "실행 취소",
        });
    } else {
      doc.externalChange = mtime;
      emit("external", doc);
    }
  }
}

export function ignoreExternal(doc) {
  doc.mtime = doc.externalChange || doc.mtime;
  doc.externalChange = null;
  emit("external", doc);
}

setInterval(checkExternalChanges, 2000);
window.addEventListener("focus", checkExternalChanges);

/* ── 작업 복원: 창을 닫아도 묻지 않고, 탭과 저장 안 한 글을 남겼다가 다음에 그대로 연다 ── */

let sessionTimer = 0;
let restoring = false;

function snapshot() {
  const kept = docs.filter((doc) => doc.path || docText(doc) !== "");
  return {
    active: kept.indexOf(active),
    tabs: kept.map((doc) => {
      const text = docText(doc);
      const tab = { path: doc.path, name: doc.name, mode: doc.mode, mtime: doc.mtime };
      Object.assign(tab, { encoding: doc.encoding, eol: doc.eol });
      if (doc.page) tab.page = doc.page;
      if (!doc.path || doc.dirty) Object.assign(tab, { text, savedText: doc.savedText });
      return tab;
    }),
  };
}

/** PDF에서 보던 쪽. 앱을 다시 켜도 그 쪽부터 보인다 */
export function setPage(doc, page) {
  doc.page = page;
  saveSession();
}

function saveSession() {
  if (restoring) return;
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(() => storeDrafts(snapshot()), 800);
}

/** 창을 닫기 직전에 부른다. 기다리던 보관을 바로 끝낸다. */
export async function flushSession() {
  clearTimeout(sessionTimer);
  await storeDrafts(snapshot());
}

function putText(doc, text) {
  doc.state = doc.state.update({
    changes: { from: 0, to: doc.state.doc.length, insert: text },
  }).state;
  doc.dirty = text !== doc.savedText;
}

async function restoreTab(tab) {
  if (!tab.path) {
    const doc = makeDoc({ name: tab.name });
    untitledCount = Math.max(untitledCount, Number(tab.name.match(/\d+/)?.[0]) || 0);
    putText(doc, tab.text || "");
    return doc;
  }

  const kind = await api.pathKind(tab.path);
  if (kind !== "file" && tab.text === undefined) return null;

  // 그사이 에이전트가 파일을 고쳤거나 지웠으면, 맨 위 알림 줄에서 어느 쪽을 쓸지 고르게 한다
  let doc;
  if (kind === "file") {
    doc = await readDoc(tab.path, tab.encoding === "EUC-KR" ? "EUC-KR" : null);
    if (tab.text !== undefined && doc.mtime !== tab.mtime) doc.externalChange = doc.mtime;
  } else {
    doc = makeDoc({ path: tab.path, name: tab.name, text: tab.savedText });
    doc.externalChange = 0;
  }
  if (tab.text !== undefined) putText(doc, tab.text);
  Object.assign(doc, { encoding: tab.encoding || doc.encoding, eol: tab.eol || doc.eol });
  return doc;
}

export async function restoreSession() {
  const saved = await loadDrafts();
  const tabs = saved?.tabs || (settings.session?.paths || []).map((path) => ({ path }));
  let target = null;

  restoring = true;
  for (const [index, tab] of tabs.entries()) {
    const doc = await restoreTab(tab).catch(() => null);
    if (!doc) continue;
    if (tab.mode && !isViewOnly(doc)) doc.mode = tab.mode;
    if (tab.page) doc.page = tab.page;
    docs.push(doc);
    const wanted = saved ? index === saved.active : tab.path === settings.session?.active;
    if (wanted) target = doc;
  }
  restoring = false;

  if (docs.length) await activate(target || docs.at(-1));
}
