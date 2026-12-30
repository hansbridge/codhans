// 코단스 — 열린 문서(탭) 관리: 열기·저장·닫기, 칸 사이 옮기기, 인코딩, 바깥 변경 감지, 작업 복원 (2026-12-04, 화면 나누기 12-23)
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { IS_ANDROID, isRemote, needsPowerShellBom } from "./platform.js";
import { isGithub } from "./github.js";
import { isGoogleDoc } from "./drive.js";
import { connectionLost, lostToast } from "./reconnect.js";
import { Annotation, EditorState, Transaction } from "@codemirror/state";
import { api, basename, dirname, extname, errorText, rememberName, trailOf } from "./api.js";
import { settings, pushRecent } from "./store.js";
import { loadDrafts, storeDrafts } from "./drafts.js";
import { isFavorite, toggleFavorite } from "./favorites.js";
import {
  createState,
  detectIndent,
  getView,
  indentEffect,
  restoreHistory,
  saveHistory,
  showDoc,
  typeName,
  undo,
} from "./editor.js";
import { MAX_PANES, addPane, dropPane, focused, panes, setFocused } from "./panes.js";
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
  doc: "office",
  docx: "office",
  xls: "office",
  xlsx: "office",
  ppt: "office",
  pptx: "office",
  hwp: "office",
  hwpx: "office",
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

/**
 * active: 누른 칸의 문서가 바뀜(다른 칸을 누른 때도) · shown: 어느 칸에 문서를 새로 올림({ doc, pane })
 * closed: 어느 칸에도 남지 않게 닫음 · saved · external · reloaded · open-folder
 */
export const docEvents = new EventTarget();
/** 열린 문서 모두. 왼쪽 칸부터 탭 순서대로 */
export const docs = [];
/** 누른 칸에 보이는 문서 */
export let active = null;

let untitledCount = 0;
let nextId = 1;

/** 저장 직전에 부르는 처리(자동 맞춤 등). main.js에서 정한다. */
export const hooks = {
  beforeSave: async () => {},
  /** 이 파일이 다른 코단스 창에 열려 있으면 그 창을 앞으로 가져오고 true */
  shownElsewhere: async () => false,
  onEditorScroll: () => {},
  print: () => {},
  /** PDF 저장. 저장했으면 { path, mtime, dirty }, 그만뒀으면 null */
  savePdf: async () => null,
  /** 치던 글자와 열린 메모까지 PDF에 넣는다. 수정 여부는 그 뒤에 본다 */
  settlePdf: async () => {},
  /** 저장하지 않은 PDF 수정을 보관한다. 문서를 주면 그것만 */
  keepPdfs: async () => {},
};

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

/* ── 문서와 칸: 문서 하나를 두 칸에서 함께 볼 수 있다. 보기 방식은 칸마다 따로다 ── */

const holders = (doc) => panes.filter((pane) => pane.tabs.includes(doc));
const showing = (doc) => panes.filter((pane) => pane.active === doc);
/** 이 문서를 다룰 칸. 누른 칸에 있으면 그 칸 */
const paneOf = (doc) => (focused.tabs.includes(doc) ? focused : holders(doc)[0]) || focused;

export const modeOf = (doc, pane = focused) =>
  doc ? pane.modes.get(doc) || defaultMode(doc.kind) : null;

export function setModeOf(doc, mode, pane = focused) {
  pane.modes.set(doc, mode);
}

function listDocs() {
  docs.splice(0, docs.length, ...new Set(panes.flatMap((pane) => pane.tabs)));
}

/**
 * doc.home은 되돌리기 기록을 가진 칸(먼저 보인 쪽). 다른 칸은 글만 똑같이 따라간다.
 * 보이지 않는 문서의 상태는 doc.state에 있다.
 */
function keepState(doc) {
  if (doc.home) doc.state = doc.home.view.state;
}

/** 칸에서 지금 문서를 내린다. 옆 칸이 같은 문서를 보고 있으면 되돌리기 기록을 넘긴다 */
function leave(pane) {
  const doc = pane.active;
  if (!doc) return;
  pane.active = null;
  const { view } = pane;
  pane.scrolls.set(doc, { text: view.state.doc, effect: view.scrollSnapshot() });
  if (doc.home !== pane) return;
  doc.state = view.state;
  [doc.home = null] = showing(doc);
  if (!doc.home) return;
  const next = doc.home.view;
  const { selection } = next.state;
  const top = next.scrollDOM.scrollTop;
  next.setState(doc.state.update({ selection }).state);
  next.scrollDOM.scrollTop = top;
}

/** 칸에 문서를 올린다. 언어 색까지 다 입히면 끝난다 */
function show(pane, doc) {
  keepState(doc);
  if (pane.active !== doc) leave(pane);
  pane.active = doc;
  doc.home ||= pane;
  // 편집기에 새 문서를 먼저 올린 뒤 알린다. 거꾸로면 보기 칸이 앞 문서 글을 그린다
  const done = showDoc(doc, pane.view, () => showing(doc).map((item) => item.view));
  const kept = pane.scrolls.get(doc);
  if (kept?.text === pane.view.state.doc) pane.view.dispatch({ effects: kept.effect });
  emit("shown", { doc, pane });
  return done;
}

const MIRRORED = Annotation.define();

/** 옆 칸에서 옮겨 온 수정이면 true */
export const isMirrored = (update) => update.transactions.some((tr) => tr.annotation(MIRRORED));

/** 같은 문서를 보고 있는 옆 칸에 수정을 그대로 옮긴다 */
export function mirrorEdits(pane, update) {
  const doc = pane.active;
  for (const other of showing(doc)) {
    if (other === pane) continue;
    for (const tr of update.transactions) {
      if (!tr.docChanged) continue;
      other.view.dispatch({
        changes: tr.changes,
        annotations: [MIRRORED.of(true), Transaction.addToHistory.of(other === doc.home)],
      });
    }
  }
}

/** 되돌리기는 기록을 가진 칸에서 한다 */
export function historyOwner(view) {
  const pane = panes.find((item) => item.view === view);
  return pane?.active?.home?.view || view;
}

export function setDocIndent(doc, unit) {
  doc.indent = unit;
  for (const { view } of showing(doc)) view.dispatch({ effects: indentEffect(unit) });
}

/** 다른 칸을 눌렀을 때 */
export function focusPane(pane) {
  if (pane === focused) return;
  setFocused(pane);
  active = pane.active;
  updateTitle();
  emit("active", active);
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
    indent: detectIndent(text),
    dirty: false,
    savedText: text.replace(/\r\n?/g, "\n"),
    languageLoaded: false,
    externalChange: null,
    home: null,
  };
  doc.saved = { eol: doc.eol, encoding };
  doc.state = createState(doc.savedText, doc);
  return doc;
}

export function docText(doc) {
  return (doc.home ? doc.home.view.state : doc.state).doc.toString();
}

/* ── 탭 표시 ── */

let startDrag = () => {};

/** 탭 끌기는 tabdrag.js가 맡는다 */
export function setTabDrag(start) {
  startDrag = start;
}

function tabNode(doc, pane) {
  const close = el(
    "button.tab-close",
    {
      type: "button",
      title: "닫기 (Ctrl+W)",
      onclick: (event) => {
        event.stopPropagation();
        closeDoc(doc, pane);
      },
    },
    [doc.dirty ? el("span.dirty-dot", {}, "●") : icon("close")],
  );

  return el(
    `div.tab${doc === pane.active ? ".active" : ""}${doc.dirty ? ".dirty" : ""}`,
    {
      title: doc.path || "저장하지 않은 새 문서",
      onclick: () => activate(doc, pane),
      onauxclick: (event) => event.button === 1 && closeDoc(doc, pane),
      onpointerdown: (event) => startDrag(event, doc, pane),
      oncontextmenu: (event) => {
        event.preventDefault();
        tabMenu(doc, pane, event.clientX, event.clientY);
      },
    },
    [el("span.tab-name", {}, doc.name), close],
  );
}

const keepActiveTabInView = (pane) =>
  pane.tabsHost
    .querySelector(".tab.active")
    ?.scrollIntoView({ block: "nearest", inline: "nearest" });

export function renderTabs() {
  for (const pane of panes) {
    pane.tabsHost.replaceChildren(
      ...pane.tabs.map((doc) => tabNode(doc, pane)),
      el(
        "button.tab-add",
        { type: "button", title: "새 문서 (Ctrl+N)", onclick: () => newDoc("md", pane) },
        [icon("plus")],
      ),
    );
    keepActiveTabInView(pane);
  }
  updateTitle();
}

/** 문서 칸을 하나 만든다. 처음 켤 때 한 번, 화면을 나눌 때 한 번 */
export function openPane(at) {
  const pane = addPane(at, { onScroll: () => pane === focused && hooks.onEditorScroll() });
  // 켜는 동안이나 창 크기가 바뀔 때 탭 줄이 좁아져도 보던 탭이 잘리지 않게
  new ResizeObserver(() => keepActiveTabInView(pane)).observe(pane.tabsHost);
  // 탭 줄 빈 곳을 두 번 누르면 새 문서
  pane.tabsHost.addEventListener("dblclick", (event) => {
    if (event.target === pane.tabsHost) newDoc("md", pane);
  });
  // 누르기 전에 칸부터 바꿔야 도구 모음·단축키가 이 칸에 먹는다
  pane.root.addEventListener("pointerdown", () => focusPane(pane), true);
  pane.root.addEventListener("focusin", () => focusPane(pane));
  return pane;
}

/** 앱에서 더 붙이는 탭 메뉴(새 창으로 이동) */
let extraTabItems = () => [];

export function setTabMenu(items) {
  extraTabItems = items;
}

function tabMenu(doc, pane, x, y) {
  menu(
    [
      { label: "닫기", action: () => closeDoc(doc, pane) },
      { label: "다른 탭 모두 닫기", action: () => closeOthers(doc, pane) },
      {
        label: "닫은 탭 다시 열기",
        hint: "Ctrl+Shift+T",
        disabled: !closedDocs.length,
        action: reopenClosed,
      },
      "-",
      { label: "인쇄", icon: "printer", hint: "Ctrl+P", action: () => hooks.print(doc) },
      IS_ANDROID
        ? null
        : {
            label: `${pane === panes[1] ? "왼쪽" : "오른쪽"} 칸으로 이동`,
            icon: "split",
            hint: "Ctrl+\\",
            disabled: panes.length === 1 && pane.tabs.length < 2,
            action: () => moveBeside(doc, pane),
          },
      IS_ANDROID
        ? null
        : { label: "양쪽 칸에 함께 열기", icon: "copy", action: () => openBeside(doc, pane) },
      ...extraTabItems(doc, pane),
      IS_ANDROID ? null : "-",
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
    ].filter(Boolean),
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

export async function activate(doc, pane = paneOf(doc)) {
  if (!pane.tabs.includes(doc)) {
    pane.tabs.push(doc);
    listDocs();
  }
  setFocused(pane);
  active = doc;
  const shown = pane.active === doc ? null : show(pane, doc);
  renderTabs();
  emit("active", doc);
  refreshTab(doc);
  await shown;
  // 휴대폰·태블릿에서 글 칸에 커서를 넣으면 키보드가 올라와 화면 절반을 가린다. 새 문서를 쓸 때만 넣는다
  if (!isViewOnly(doc) && !(IS_ANDROID && doc.path) && active === doc) getView().focus();
  // PDF처럼 원문이 없는 문서로 넘어왔으면, 옆 칸 원문에 남은 초점으로 글자와 단축키가 새지 않게 한다
  const focusedNode = document.activeElement;
  if (isViewOnly(doc) && active === doc && focusedNode?.closest(".cm-editor")) {
    focusedNode.blur();
    getSelection()?.removeAllRanges();
  }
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
  doc.languageLoaded = false;
  for (const pane of holders(doc)) pane.modes.delete(doc);
  for (const pane of showing(doc)) show(pane, doc);
  activate(doc);
}

export function cycleTab(step) {
  const { tabs } = focused;
  if (tabs.length < 2) return;
  const index = (tabs.indexOf(active) + step + tabs.length) % tabs.length;
  activate(tabs[index]);
}

/* ── 칸 나누기와 탭 옮기기 ── */

/** 옆 칸으로 옮긴다. 칸이 하나면 둘로 나눈다. 남을 탭이 없으면 나눌 것이 없어 양쪽에 함께 연다 */
export async function moveBeside(doc = active, from = focused) {
  if (!doc || IS_ANDROID) return;
  const other = panes.find((pane) => pane !== from);
  if (other) await moveTab(doc, from, other);
  else await dropBeside(doc, from, "right");
}

/** 옆 칸에도 함께 연다. 칸이 하나면 둘로 나눈다. side: 새 칸이 놓일 쪽 */
export async function openBeside(doc = active, from = focused, side = "right") {
  if (!doc || IS_ANDROID) return;
  const other = panes.find((pane) => pane !== from) || openPane(side === "left" ? 0 : 1);
  other.modes.set(doc, modeOf(doc, from));
  await activate(doc, other);
}

/** 탭을 옮긴다. 같은 칸이면 순서만 바꾼다. index는 옮긴 뒤의 자리 */
export async function moveTab(doc, from, to, index = to.tabs.length) {
  if (from !== to && !to.tabs.includes(doc)) to.modes.set(doc, modeOf(doc, from));
  const at = to.tabs.indexOf(doc);
  if (at >= 0) to.tabs.splice(at, 1);
  to.tabs.splice(at >= 0 && at < index ? index - 1 : index, 0, doc);
  if (from !== to) await takeOut(doc, from);
  listDocs();
  await activate(doc, to);
}

/** 탭을 끌어 문서 칸의 왼쪽·오른쪽 절반에 놓았을 때 */
export async function dropBeside(doc, from, side) {
  if (panes.length === MAX_PANES || from.tabs.length < 2) return openBeside(doc, from, side);
  await moveTab(doc, from, openPane(side === "left" ? 0 : 1));
}

/** 칸에서 탭 하나를 뺀다. 마지막 탭이었으면 칸이 사라지고 남은 칸이 넓어진다 */
async function takeOut(doc, pane) {
  const index = pane.tabs.indexOf(doc);
  if (index < 0) return;
  pane.tabs.splice(index, 1);
  const wasShown = pane.active === doc;
  if (wasShown) leave(pane);
  pane.preview.forget(doc);
  listDocs();

  if (pane.tabs.length) {
    const next = pane.tabs[Math.min(index, pane.tabs.length - 1)];
    if (wasShown && pane === focused) await activate(next, pane);
    else if (wasShown) show(pane, next);
    renderTabs();
  } else if (panes.length > 1) {
    const wasFocused = pane === focused;
    dropPane(pane);
    if (wasFocused) await activate(focused.active);
    else renderTabs();
  } else {
    newDoc("md", pane);
  }
}

/* ── 열기 ── */

export function newDoc(kindExt = "md", pane = focused) {
  untitledCount++;
  const doc = makeDoc({ name: `새 문서 ${untitledCount}.${kindExt}` });
  activate(doc, pane);
  return doc;
}

/** 탭 자리는 그대로 두고 문서만 바꿔 끼운다(인코딩 다시 읽기, 빈 새 문서 자리에 열기) */
function swapDoc(old, doc) {
  for (const pane of holders(old)) {
    pane.tabs.splice(pane.tabs.indexOf(old), 1, doc);
    if (pane.active !== old) continue;
    leave(pane);
    if (pane !== focused) show(pane, doc);
  }
  listDocs();
}

async function readDoc(path, encoding = null) {
  const file = isViewOnly({ kind: kindOf(path) })
    ? { text: "", encoding: "UTF-8", mtime: 0 }
    : await api.readText(path, encoding);
  return makeDoc({ path, name: basename(path), ...file });
}

/** 워드·엑셀·한글 파일을 누르면 코단스에서 볼지. PC는 하던 대로 그 프로그램을, 휴대폰은 코단스를 기본으로 */
export const officeInside = () => settings.officeInside ?? IS_ANDROID;

/** 휴대폰에는 구형 오피스 문서를 바꿔 줄 프로그램이 없어 다른 앱으로 넘긴다 */
const isOldOffice = (path) => ["doc", "xls", "ppt"].includes(extname(path));
export const canViewOffice = (path) =>
  kindOf(path) === "office" && !(isOldOffice(path) && (IS_ANDROID || isRemote(path)));

/** 코단스가 다루지 않는 형식(워드·압축 파일 등)을 다른 프로그램·앱으로 연다 */
export async function openOutside(path) {
  try {
    await api.openDefault(path);
  } catch (error) {
    toast(`열지 못했어요 — ${errorText(error)}`, { tone: "danger" });
  }
}

/** inside: 워드·엑셀·한글 파일을 설정과 관계없이 코단스에서 본다 */
export async function openPath(
  path,
  { encoding = null, inside = officeInside(), recent = true } = {},
) {
  const existing = docs.find((doc) => doc.path?.toLowerCase() === path.toLowerCase());
  if (existing && !encoding) return activate(existing);
  if (!existing && (await hooks.shownElsewhere(path))) return;

  const ext = extname(path);
  const elsewhere = kindOf(path) === "office" && !(inside && canViewOffice(path));
  if (SYSTEM_OPEN_EXT.has(ext) || elsewhere || isGoogleDoc(path)) {
    await openOutside(path);
    return;
  }

  try {
    const doc = await readDoc(path, encoding);

    const emptyTab = active && !active.path && !active.dirty && docText(active) === "";
    if (existing) swapDoc(existing, doc);
    else if (emptyTab) swapDoc(active, doc);
    if (recent) pushRecent(path);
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

/** 저장한 파일이 새 자리면 탭을 그 파일로 바꾸고, 저장됐다고 알린다 */
async function finishSave(doc, path, dirty = false) {
  const renamed = path !== doc.path;
  doc.path = path;
  doc.dirty = dirty;
  Object.assign(doc, { externalChange: null, unchecked: false });

  if (renamed) {
    doc.name = basename(path);
    doc.typeExt = null;
    doc.kind = kindOf(doc.name);
    doc.languageLoaded = false;
    pushRecent(path);
    for (const pane of showing(doc)) await show(pane, doc);
  }

  renderTabs();
  emit("saved", doc);
  saveSession();
  return true;
}

async function savePdfDoc(doc, options) {
  try {
    await hooks.settlePdf(doc);
    if (!doc.dirty && !options.as) return true;
    const saved = await hooks.savePdf(doc, options);
    if (!saved) return false;
    doc.mtime = saved.mtime;
    return finishSave(doc, saved.path, saved.dirty);
  } catch (error) {
    if (!error.quiet) {
      toast(`저장하지 못했어요 — ${errorText(error)}`, { tone: "danger", duration: 6000 });
    }
    return false;
  }
}

export async function saveDoc(doc = active, { as = false } = {}) {
  if (doc?.kind === "pdf") return savePdfDoc(doc, { as });
  if (!doc || isViewOnly(doc)) return false;
  if ((doc.unread || !as) && !(await readyToSave(doc))) return false;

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

  doc.savedText = text;
  doc.saved = { eol: doc.eol, encoding: doc.encoding };
  return finishSave(doc, path);
}

export async function saveAll() {
  for (const doc of docs) if (doc.kind === "pdf") await hooks.settlePdf(doc);
  for (const doc of docs.filter((item) => item.dirty)) {
    if (!(await saveDoc(doc))) return false;
  }
  return true;
}

/* ── 닫기 ── */

async function askDiscard(doc) {
  const choice = await dialog({
    title: "저장되지 않은 변경 내용",
    subject: doc.name,
    place: doc.path ? trailOf(dirname(doc.path)) : "저장 위치 미지정",
    buttons: [
      { label: "저장", value: "save", primary: true, key: "S" },
      { label: "저장 안 함", value: "discard", key: "N" },
      { label: "취소", value: "cancel" },
    ],
  });
  if (choice === "save") return saveDoc(doc);
  return choice === "discard";
}

/* ── 닫은 탭: 「저장 안 함」으로 닫은 글까지 코단스를 끝낼 때까지 들고 있다가 다시 연다 ── */

const CLOSED_LIMIT = 20;
const closedDocs = [];

function rememberClosed(doc, pane) {
  if (!doc.path && docText(doc) === "") return;
  closedDocs.push({ doc, index: pane.tabs.indexOf(doc), mode: modeOf(doc, pane) });
  if (closedDocs.length > CLOSED_LIMIT) closedDocs.shift();
}

export async function reopenClosed() {
  const last = closedDocs.pop();
  if (!last) return toast("닫은 탭이 없어요");
  const { doc, index, mode } = last;
  const open = doc.path && docs.find((item) => item.path?.toLowerCase() === doc.path.toLowerCase());
  if (!open) {
    focused.tabs.splice(Math.min(index, focused.tabs.length), 0, doc);
    focused.modes.set(doc, mode);
    listDocs();
    return activate(doc, focused);
  }
  // 그사이 같은 파일을 다시 열었으면 그 탭에 고치던 글을 되살린다
  await activate(open);
  if (doc.dirty && !open.dirty) {
    const view = getView();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: doc.state.doc } });
  }
}

/** 닫았으면 true. 저장 여부를 묻는 창에서 취소하면 false. 옆 칸에도 열려 있으면 묻지 않고 이 칸에서만 닫는다 */
export async function closeDoc(doc = active, pane = doc && paneOf(doc)) {
  if (!doc) return false;
  if (doc.kind === "pdf") await hooks.settlePdf(doc);
  const last = holders(doc).length < 2;
  if (last && doc.dirty && !(await askDiscard(doc))) return false;

  if (last) {
    keepState(doc);
    rememberClosed(doc, pane);
  }
  if (last && doc.dirty) {
    toast(`저장하지 않고 닫았어요 — ${doc.name}`, {
      action: reopenClosed,
      actionLabel: "다시 열기",
      duration: 6000,
    });
  }
  await takeOut(doc, pane);
  if (last) emit("closed", doc);
  saveSession();
  return true;
}

async function closeOthers(keep, pane) {
  for (const doc of pane.tabs.filter((item) => item !== keep)) {
    if (!(await closeDoc(doc, pane))) return;
  }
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

/** 글이 아닌 문서(PDF)를 고쳤거나 되돌렸다 */
export function setDirty(doc, on) {
  doc.revision = (doc.revision || 0) + 1;
  if (doc.dirty !== on) {
    doc.dirty = on;
    renderTabs();
  }
  saveSession();
}

/* ── 바깥 변경 감지: 코딩 에이전트가 파일을 고치면 바로 따라간다 ── */

function replaceDocText(doc, text, { undoable = true } = {}) {
  const normalized = text.replace(/\r\n?/g, "\n");
  // 드라이브는 이름만 바꿔도 수정 시각이 달라진다. 글이 그대로면 건드리지 않는다
  if (!doc.dirty && normalized === doc.savedText) return false;

  if (doc.home) {
    const places = showing(doc).map(({ view }) => ({
      view,
      top: view.scrollDOM.scrollTop,
      line: view.state.doc.lineAt(view.state.selection.main.head).number,
    }));
    const { view } = doc.home;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: normalized },
      userEvent: "external",
      annotations: Transaction.addToHistory.of(undoable),
    });
    for (const place of places) {
      const line = place.view.state.doc.line(Math.min(place.line, place.view.state.doc.lines));
      place.view.dispatch({ selection: { anchor: line.from } });
      place.view.scrollDOM.scrollTop = place.top;
    }
  } else {
    doc.state = doc.state.update({
      changes: { from: 0, to: doc.state.doc.length, insert: normalized },
      annotations: Transaction.addToHistory.of(undoable),
    }).state;
  }
  doc.savedText = normalized;
  doc.dirty = false;
  return true;
}

/** 다시 읽어 글이 달라졌으면 true */
export async function reloadFromDisk(doc) {
  try {
    const file = await api.readText(doc.path, doc.encoding === "EUC-KR" ? "EUC-KR" : null);
    const changed = replaceDocText(doc, file.text);
    doc.mtime = file.mtime;
    doc.encoding = file.encoding;
    doc.saved = { ...doc.saved, encoding: file.encoding };
    doc.externalChange = null;
    renderTabs();
    emit("reloaded", doc);
    return changed;
  } catch (error) {
    toast(`다시 읽지 못했어요 — ${errorText(error)}`, { tone: "danger" });
    return false;
  }
}

async function checkExternalChanges() {
  if (document.visibilityState !== "visible") return;
  const shown = docs.filter((doc) => showing(doc).length);
  shown.forEach((doc) => refreshTab(doc));
  const watched = docs.filter(
    (doc) =>
      doc.path &&
      !isViewOnly(doc) &&
      !doc.unread &&
      !doc.unchecked &&
      (!isRemote(doc.path) || shown.includes(doc)),
  );
  if (!watched.length) return;

  const mtimes = await api.fileMtimes(watched.map((doc) => doc.path));
  for (const [index, doc] of watched.entries()) {
    const mtime = mtimes[index];
    if (mtime === doc.mtime || doc.externalChange === mtime) continue;

    if (mtime === 0) {
      doc.externalChange = 0;
      emit("external", doc);
    } else if (!doc.dirty) {
      const changed = await reloadFromDisk(doc);
      if (changed && doc === active)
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
  saveSession();
}

setInterval(checkExternalChanges, 2000);
window.addEventListener("focus", checkExternalChanges);
window.addEventListener("online", () =>
  docs.filter((doc) => showing(doc).length).forEach((doc) => refreshTab(doc, { now: true })),
);

/* ── 작업 복원: 창을 닫아도 묻지 않고, 탭과 저장 안 한 글을 남겼다가 다음에 그대로 연다 ── */

let sessionTimer = 0;
let restoring = false;

function tabRecord(doc, pane = paneOf(doc)) {
  if (doc.unread) return { ...doc.unread, mode: modeOf(doc, pane) };
  const { path, name, mtime, encoding, eol, page } = doc;
  const tab = { path, name, mode: modeOf(doc, pane), mtime, encoding, eol };
  if (page) tab.page = page;
  if (isViewOnly(doc)) return doc.draft ? { ...tab, draft: doc.draft } : tab;
  if (!path || doc.dirty) Object.assign(tab, { text: docText(doc), savedText: doc.savedText });
  else if (isRemote(path) && doc.savedText.length <= CACHE_LIMIT) tab.cache = doc.savedText;
  if (isRemote(path)) tab.saved = doc.saved;
  return tab;
}

function snapshot() {
  const kept = docs.filter((doc) => doc.path || docText(doc) !== "");
  const session = { active: kept.indexOf(active), tabs: kept.map((doc) => tabRecord(doc)) };
  if (panes.length > 1) {
    session.panes = panes.map((pane) => {
      const tabs = pane.tabs.filter((doc) => kept.includes(doc));
      return {
        tabs: tabs.map((doc) => kept.indexOf(doc)),
        modes: tabs.map((doc) => modeOf(doc, pane)),
        active: kept.indexOf(pane.active),
        focused: pane === focused,
      };
    });
  }
  return session;
}

/** 다른 창으로 넘길 탭. 되돌리기 기록까지 담는다 */
export function packTab(doc, pane) {
  keepState(doc);
  if (doc.unread) return tabRecord(doc, pane);
  return { ...tabRecord(doc, pane), history: saveHistory(doc.state) };
}

/** 저장하지 않은 글이 있는 탭 모두(창을 닫을 때 첫 창으로 넘긴다) */
export const packUnsaved = () =>
  docs
    .filter((doc) => doc.dirty || (!doc.path && docText(doc) !== ""))
    .map((doc) => packTab(doc, paneOf(doc)));

/** 다른 창으로 넘긴 탭을 묻지 않고 뺀다 */
export async function releaseTab(doc, pane) {
  const last = holders(doc).length < 2;
  await takeOut(doc, pane);
  if (last) emit("closed", doc);
  saveSession();
}

/** 다른 창에서 온 탭을 연다 */
export async function receiveTab(tab, pane = focused, index = pane.tabs.length) {
  const opened =
    tab.path && docs.find((item) => item.path?.toLowerCase() === tab.path.toLowerCase());
  const doc = opened || (await restoreTab(tab));
  if (!doc) return;
  if (!opened) {
    const empty = pane.active && !pane.active.path && docText(pane.active) === "" && pane.active;
    if (empty) {
      swapDoc(empty, doc);
    } else {
      pane.tabs.splice(index, 0, doc);
      listDocs();
    }
    if (tab.mode) pane.modes.set(doc, tab.mode);
  }
  await activate(doc, opened ? undefined : pane);
}

/** PDF에서 보던 쪽. 앱을 다시 켜도 그 쪽부터 보인다 */
export function setPage(doc, page) {
  doc.page = page;
  saveSession();
}

function saveSession() {
  if (restoring) return;
  clearTimeout(sessionTimer);
  sessionTimer = setTimeout(() => {
    storeDrafts(snapshot());
    emit("kept");
  }, 800);
}

/** 창을 닫기 직전에 부른다. 기다리던 보관을 바로 끝낸다. */
export async function flushSession() {
  await hooks.keepPdfs();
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
    if (tab.history) doc.state = restoreHistory(doc, tab.history);
    return doc;
  }

  if (isRemote(tab.path) && !tab.draft) return restoreRemote(tab);

  const kind = await api.pathKind(tab.path).catch(() => "none");
  if (kind !== "file" && tab.text === undefined && !tab.draft) return null;

  if (tab.draft) {
    const doc = makeDoc({ path: tab.path, name: tab.name, mtime: tab.mtime });
    return Object.assign(doc, { draft: tab.draft, dirty: true });
  }

  // 그사이 에이전트가 파일을 고쳤거나 지웠으면, 맨 위 알림 줄에서 어느 쪽을 쓸지 고르게 한다
  let doc;
  if (kind === "file") {
    try {
      doc = await readDoc(tab.path, readPlan(tab));
    } catch (error) {
      if (tab.text === undefined) return makeUnread(tab, error);
      const { path, name, mtime, encoding, savedText } = tab;
      doc = makeDoc({ path, name, mtime, encoding, text: savedText });
    }
    if (tab.text !== undefined && doc.mtime !== tab.mtime) doc.externalChange = doc.mtime;
  } else {
    doc = makeDoc({ path: tab.path, name: tab.name, text: tab.savedText });
    doc.externalChange = 0;
  }
  if (tab.text !== undefined) putText(doc, tab.text);
  if (tab.history) doc.state = restoreHistory(doc, tab.history);
  Object.assign(doc, { encoding: tab.encoding || doc.encoding, eol: tab.eol || doc.eol });
  return doc;
}

/* ── 인터넷 저장소(드라이브·깃허브·고른 파일) 탭: 켤 때 받지 않는다. 마지막으로 본 글을 먼저 보이고, 그 탭을 볼 때 그 문서만 받는다 ── */

const RETRY_MS = 15_000;
/** 이보다 긴 글은 남기지 않고 볼 때 받는다. 작업을 보관할 때마다 함께 쓰므로 가볍게 둔다 */
const CACHE_LIMIT = 300_000;

const readPlan = (tab) => (tab.encoding === "EUC-KR" ? "EUC-KR" : null);

function restoreRemote(tab) {
  const { path, mtime, encoding = "UTF-8" } = tab;
  const name = tab.name || basename(path);
  if (isViewOnly({ kind: kindOf(name) })) return makeDoc({ path, name });

  const seen = tab.text === undefined ? tab.cache : tab.savedText;
  if (seen === undefined) return makeUnread(tab);

  const doc = makeDoc({ path, name, mtime, encoding, text: seen });
  doc.eol = tab.eol || doc.eol;
  doc.saved = tab.saved || { eol: doc.eol, encoding };
  if (tab.text !== undefined) putText(doc, tab.text);
  doc.dirty ||= doc.eol !== doc.saved.eol || encoding !== doc.saved.encoding;
  if (tab.history) doc.state = restoreHistory(doc, tab.history);
  return Object.assign(doc, { unchecked: true, triedAt: 0 });
}

/** 아직 내용이 없는 탭. 빈 칸을 고치거나 저장하지 못하게 둔다 */
function makeUnread(tab, error = null) {
  const doc = makeDoc({ path: tab.path, name: tab.name || basename(tab.path) });
  doc.state = createState("", doc, EditorState.readOnly.of(true));
  return Object.assign(doc, { unread: tab, why: error && errorText(error), triedAt: 0 });
}

/** 아직 받지 않은 탭의 문서를 받는다. 받는 중이면 그 일이 끝나기를 함께 기다린다 */
export function refreshTab(doc, { now = false } = {}) {
  if (!doc.unread && !doc.unchecked) return null;
  if (!doc.reading) {
    if (!now && Date.now() - doc.triedAt < RETRY_MS) return null;
    doc.reading = (doc.unread ? fillUnread(doc) : checkCached(doc))
      .catch((error) => {
        doc.why = errorText(error);
        emit("external", doc);
      })
      .finally(() => Object.assign(doc, { reading: null, triedAt: Date.now() }));
  }
  return doc.reading;
}

async function fillUnread(doc) {
  const tab = doc.unread;
  const next = await readDoc(tab.path, readPlan(tab));
  if (!holders(doc).length) return;

  Object.assign(next, { page: tab.page, wasSplit: doc.wasSplit });
  for (const pane of holders(doc)) {
    if (pane.modes.has(doc)) pane.modes.set(next, pane.modes.get(doc));
  }
  const wasActive = active === doc;
  swapDoc(doc, next);
  if (wasActive) await activate(next);
  else renderTabs();
  saveSession();
}

/** 먼저 보인 글이 원본과 같은지 본다. 그사이 고친 글이 있으면 덮지 않고 알림 줄에서 고르게 한다 */
async function checkCached(doc) {
  const file = await api.readText(doc.path, readPlan(doc));
  const same = file.text.replace(/\r\n?/g, "\n") === doc.savedText;
  const edited = doc.dirty || docText(doc) !== doc.savedText;
  Object.assign(doc, { unchecked: false, why: null });

  // 「내 내용 유지」를 고른 판이면 수정 시각이 같다. 시각을 주지 않는 곳은 글만으로 본다
  if (!same && edited && (!file.mtime || file.mtime !== doc.mtime)) {
    doc.externalChange = file.mtime;
    emit("external", doc);
    return;
  }
  doc.mtime = file.mtime;
  doc.saved = { eol: /\r\n/.test(file.text) ? "CRLF" : "LF", encoding: file.encoding };
  if (!edited) {
    replaceDocText(doc, file.text, { undoable: false });
    Object.assign(doc, doc.saved);
  }
  renderTabs();
  emit(same ? "external" : "reloaded", doc);
  if (!same && doc === active) toast("새 내용으로 바꿨어요");
  saveSession();
}

/** 저장하기 전에 원본이 그사이 바뀌지 않았는지 본다. 저장해도 되면 true */
async function readyToSave(doc) {
  if (doc.unread) {
    toast("아직 불러오지 못한 문서라 저장하지 않았어요", { tone: "danger" });
    return false;
  }
  if (!doc.unchecked) return true;

  await refreshTab(doc, { now: true });
  if (doc.unchecked) {
    toast(`최신 내용을 확인하지 못해 저장하지 않았어요 — ${doc.why}`, {
      tone: "danger",
      duration: 15_000,
      action: () => saveDoc(doc, { as: true }),
      actionLabel: "다른 곳에 저장",
    });
    return false;
  }
  if (doc.externalChange === null) return true;
  toast("이 파일이 외부에서 변경돼 저장하지 않았어요. 위 알림에서 골라 주세요", {
    tone: "danger",
    duration: 6000,
  });
  return false;
}

export async function restoreSession() {
  const saved = await loadDrafts();
  const tabs = saved?.tabs || (settings.session?.paths || []).map((path) => ({ path }));
  restoring = true;
  const opened = [];
  for (const tab of tabs) {
    const doc = await restoreTab(tab).catch(() => null);
    if (doc && tab.page) doc.page = tab.page;
    opened.push(doc);
  }

  const legacy = saved
    ? saved.active
    : tabs.findIndex((tab) => tab.path === settings.session?.active);
  const single = { tabs: tabs.map((_, index) => index), active: legacy, focused: true };
  const layout = (!IS_ANDROID && saved?.panes) || [single];
  for (const [at, part] of layout.entries()) {
    const kept = part.tabs.filter((index) => opened[index]);
    if (!kept.length) continue;
    const pane = panes[0].tabs.length || at === 0 ? panes[at] || openPane(at) : panes[0];
    for (const index of kept) {
      const doc = opened[index];
      const mode = part.modes?.[part.tabs.indexOf(index)] || tabs[index].mode;
      if (mode && !isViewOnly(doc)) pane.modes.set(doc, mode);
      pane.tabs.push(doc);
    }
    listDocs();
    show(pane, opened[part.active] || opened[kept.at(-1)]);
    if (part.focused) setFocused(pane);
  }
  restoring = false;

  if (docs.length) await activate(focused.active);
}
