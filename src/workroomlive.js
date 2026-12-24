// 코단스 — 작업실 실시간 보기: 에이전트가 고치는 파일을 따라가며 원본(편집기 부품, 읽기 전용)·나란히·미리보기
// (편집기의 미리보기)로 보여 준다. 바뀐 줄은 주황으로 잠깐 칠하고 그 자리로 넘긴다 (2026-12-07)
import { invoke } from "@tauri-apps/api/core";
import { EditorState, RangeSet, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, GutterMarker, gutterLineClass } from "@codemirror/view";
import { api, basename } from "./api.js";
import { agentName, timeAgo } from "./agentnames.js";
import { createState, detectIndent, getView, mountEditor, showDoc } from "./editor.js";
import * as preview from "./preview.js";
import { settings } from "./store.js";
import { el, setChildren, toast } from "./ui.js";

const PREVIEW_KINDS = { html: "html", htm: "html", svg: "svg", md: "markdown", markdown: "markdown" };
// 편집기 보기 단추와 같은 이름
const MODE_NAMES = { source: "원문", split: "나란히", preview: "보기" };
const SERVER_STATES = {
  starting: "켜는 중",
  running: "작업실이 실행함",
  outside: "이미 실행 중이던 서버",
  failed: "실행 실패",
};
const MARK_FADE = 3500;
const MARK_CLEAR = 5000;
const RELOAD_DELAY = 250;

const liveRoot = document.getElementById("wr-live");
const docArea = document.querySelector(".docarea");
const head = document.getElementById("wr-file");
const modesHost = document.querySelector(".viewmodes");

/** 탭마다: 따라가기, 보고 있는 파일, 보기 방식, 파일별 마지막 바뀜, 미리보기로 띄울 HTML */
const states = new Map();
let shown = null;
let previewDoc = null;
let previewKey = null;
let loadToken = 0;
let markTimers = [];
let reloadTimer = 0;

/* ── 바뀐 줄 칠하기 (원본 편집기에 붙이는 확장) ── */

const setMarks = StateEffect.define();
const fadeMarks = StateEffect.define();

class ChangedGutter extends GutterMarker {
  constructor(fading) {
    super();
    this.elementClass = fading ? "wr-changed-gutter fading" : "wr-changed-gutter";
  }
}

const gutterMarkers = [new ChangedGutter(false), new ChangedGutter(true)];

function markSet(state, starts, fading) {
  const lines = state ? [...new Set(starts.map((pos) => state.doc.lineAt(pos).from))] : [];
  lines.sort((a, b) => a - b);
  const line = Decoration.line({ class: fading ? "wr-changed fading" : "wr-changed" });
  const marker = gutterMarkers[fading ? 1 : 0];
  return {
    starts: lines,
    fading,
    lines: Decoration.set(lines.map((pos) => line.range(pos))),
    gutter: RangeSet.of(lines.map((pos) => marker.range(pos))),
  };
}

const marksField = StateField.define({
  create: () => markSet(null, [], false),
  update(value, transaction) {
    let { starts, fading } = value;
    if (transaction.docChanged) starts = starts.map((pos) => transaction.changes.mapPos(pos));
    for (const effect of transaction.effects) {
      if (effect.is(setMarks)) {
        const doc = transaction.state.doc;
        starts = effect.value.filter((line) => line <= doc.lines).map((line) => doc.line(line).from);
        fading = false;
      }
      if (effect.is(fadeMarks)) {
        if (effect.value === "clear") starts = [];
        fading = true;
      }
    }
    if (starts === value.starts && fading === value.fading) return value;
    return markSet(transaction.state, starts, fading);
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.lines),
    gutterLineClass.from(field, (value) => value.gutter),
  ],
});

const readOnly = [EditorState.readOnly.of(true), marksField];

/* ── 도우미 ── */

const same = (a, b) => Boolean(a && b) && a.toLowerCase() === b.toLowerCase();

const ago = (at) => el("span", { dataset: { at } }, timeAgo(at));

function previewKind(name) {
  return PREVIEW_KINDS[name.split(".").pop().toLowerCase()] || null;
}

function stateOf(tabId) {
  if (!states.has(tabId)) {
    states.set(tabId, {
      following: true,
      path: null,
      page: null,
      mode: "split",
      changes: new Map(),
      docs: new Map(),
      source: null,
      pending: null,
      tab: null,
    });
  }
  return states.get(tabId);
}

function relativePath(st, path) {
  const root = st.tab.live?.root || "";
  return same(path.slice(0, root.length), root)
    ? path.slice(root.length).replace(/^[\\/]+/, "").replace(/\\/g, "/")
    : basename(path);
}

/** 보기 칸에 넘기는 문서. 보기 방식은 탭이 기억한다(보기 칸이 바꾸면 탭에 남는다). */
function docFor(st, id, fields) {
  let doc = st.docs.get(id);
  if (!doc) {
    doc = {
      get mode() {
        return st.mode;
      },
      set mode(value) {
        st.mode = value;
      },
    };
    st.docs.set(id, doc);
  }
  return Object.assign(doc, { id, dirty: false, typeExt: null }, fields);
}

const fileDocId = (st, path) => `live-${st.tab.id}-${path.toLowerCase()}`;

/* ── 보기 칸 이어 주기 ── */

preview.connect({
  current: () => previewDoc,
  text: (doc) => (doc === shown?.source ? getView().state.doc.toString() : ""),
  open: (path) => shown && openFile(shown, path, null),
  readOnly: true,
  modeNames: MODE_NAMES,
});

/** 미리보기로 띄울 것: 개발 서버 → 지금 원본이 HTML·마크다운이면 그것 → 마지막으로 본 HTML */
function previewTarget(st) {
  const server = st.tab.live?.server;
  if (server) {
    if (server.state !== "running" && server.state !== "outside") return null;
    return docFor(st, `live-${st.tab.id}-server`, {
      name: server.url,
      kind: "html",
      path: null,
      address: server.url,
    });
  }
  if (st.source && previewKind(st.source.name)) return st.source;
  const page = st.page || st.tab.live?.page;
  if (!page) return null;
  return docFor(st, fileDocId(st, page), { name: basename(page), kind: "html", path: page });
}

function updatePreview(st) {
  const target = previewTarget(st) || st.source;
  previewDoc = target;
  const key = target?.id ?? null;
  if (key === previewKey) return;
  previewKey = key;
  if (target) livePreview.onActivated(target);
  else modesHost.replaceChildren();
}

/** 레포에서 무엇이 바뀌면 미리보기를 다시 그린다(개발 서버는 서버가 스스로 고친다) */
function scheduleReload(st) {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(() => {
    if (shown !== st || !previewDoc || previewDoc.address || st.mode === "source") return;
    livePreview.render(previewDoc);
  }, RELOAD_DELAY);
}

/* ── 원본 ── */

function mark(change, scroll) {
  const view = getView();
  const at = Math.min(Math.max(change.at || 1, 1), view.state.doc.lines);
  const effects = [setMarks.of(change.lines || [])];
  if (scroll) {
    effects.push(EditorView.scrollIntoView(view.state.doc.line(at).from, { y: "center" }));
  }
  view.dispatch({ effects });

  markTimers.forEach(clearTimeout);
  markTimers = [
    setTimeout(() => getView().dispatch({ effects: fadeMarks.of("fade") }), MARK_FADE),
    setTimeout(() => getView().dispatch({ effects: fadeMarks.of("clear") }), MARK_CLEAR),
  ];
}

/** 원본으로 파일을 연다. change가 있으면 그 글을 쓰고 바뀐 줄을 칠한다. */
async function openFile(st, path, change) {
  const token = ++loadToken;
  let text = change && same(change.path, path) ? change.text : null;
  if (text === null) {
    try {
      text = (await invoke("read_text", { path })).text.replace(/\r\n?/g, "\n");
    } catch (error) {
      toast(`원문을 열지 못했어요 — ${error}`, { tone: "danger" });
      return;
    }
  }
  if (token !== loadToken || shown !== st) return;

  if (st.source && st.source !== previewDoc) st.source.state = null;
  const name = basename(path);
  const doc = docFor(st, fileDocId(st, path), {
    name,
    path,
    kind: previewKind(name) || "code",
    indent: detectIndent(text),
    languageLoaded: false,
  });
  doc.state = createState(text, doc, readOnly);
  st.source = doc;
  st.path = path;
  if (doc.kind === "html") st.page = path;

  const loading = showDoc(doc, getView(), () =>
    st.source === doc && shown === st ? [getView()] : [],
  );
  if (change) mark(change, true);
  updatePreview(st);
  renderHead(st);
  await loading;
}

/** 보고 있는 파일이 또 바뀌었다 — 바뀐 곳만 갈아 끼워 스크롤을 지킨다 */
function applyInPlace(st, change) {
  const view = getView();
  const before = view.state.doc.toString();
  const after = change.text;
  if (before !== after) {
    let start = 0;
    while (start < before.length && start < after.length && before[start] === after[start]) start++;
    let endBefore = before.length;
    let endAfter = after.length;
    while (endBefore > start && endAfter > start && before[endBefore - 1] === after[endAfter - 1]) {
      endBefore--;
      endAfter--;
    }
    view.dispatch({ changes: { from: start, to: endBefore, insert: after.slice(start, endAfter) } });
  }
  mark(change, st.following);
}

/* ── 파일 머리줄 ── */

function changeText(change) {
  if (!change) return null;
  if (change.created) return [ago(change.at), ` 새 파일 ${change.count}줄`];
  if (!change.count) return [ago(change.at), " 변경됨"];
  return [ago(change.at), ` ${change.count}줄 변경됨`];
}

function serverText(server) {
  if (!server || server.state === "running") return null;
  const port = server.port ? `:${server.port}` : "";
  const message = server.message ? ` — ${server.message}` : "";
  return `개발 서버${port} ${SERVER_STATES[server.state] || ""}${message}`;
}

function renderHead(st) {
  const change = st.path ? st.changes.get(st.path.toLowerCase()) : null;
  const changed = changeText(change);
  const server = serverText(st.tab.live?.server);

  setChildren(
    head,
    el("strong.wr-file-name", { title: st.path || "" }, st.path ? relativePath(st, st.path) : "원문"),
    el(
      "span.wr-file-meta",
      {},
      st.path ? agentName(st.tab.owner) : "에이전트가 파일을 수정하면 여기 열려요",
    ),
    st.path && changed ? el("span.wr-file-change", {}, ["· ", ...changed]) : null,
    el(
      `button.wr-follow${st.following ? ".on" : ""}`,
      {
        type: "button",
        title: st.following
          ? "에이전트가 수정하는 파일을 따라가요. 누르면 현재 파일에 머물러요."
          : "현재 파일에 머물러요. 누르면 에이전트가 수정하는 파일을 다시 따라가요.",
        onclick: () => setFollowing(st, !st.following),
      },
      st.following ? "따라가기" : "따라가기 꺼짐",
    ),
    server ? el("span.wr-file-server", { title: server }, server) : null,
    el("div.spacer"),
    st.path
      ? el(
          "button.wr-open",
          {
            type: "button",
            title: "편집기 창에서 이 파일을 열어요(여기서는 읽기 전용이에요)",
            onclick: () => invoke("workroom_open_in_editor", { path: st.path }),
          },
          "편집기에서 열기",
        )
      : null,
  );
}

function setFollowing(st, following) {
  st.following = following;
  // 다시 켜면 그동안 고친 파일로 바로 간다
  if (following && st.pending && !same(st.pending.path, st.path)) {
    const change = st.pending;
    st.pending = null;
    openFile(st, change.path, change);
    return;
  }
  st.pending = null;
  renderHead(st);
}

/* ── 나란히 칸 너비 — 편집기 설정에 저장하지 않고 이 창에서만 ── */

function startSplitResize(event) {
  if (event.target.dataset.resize !== "split") return;
  event.preventDefault();
  const handle = event.target;
  handle.setPointerCapture(event.pointerId);
  const onMove = (moveEvent) => {
    const rect = docArea.getBoundingClientRect();
    const ratio = (moveEvent.clientX - rect.left) / rect.width;
    settings.splitRatio = Math.max(0.2, Math.min(0.8, ratio));
    docArea.style.setProperty("--split", `${settings.splitRatio * 100}%`);
  };
  const onUp = () => {
    handle.removeEventListener("pointermove", onMove);
    handle.removeEventListener("pointerup", onUp);
  };
  handle.addEventListener("pointermove", onMove);
  handle.addEventListener("pointerup", onUp);
}

/* ── 작업실 화면이 부르는 것 ── */

/** 실시간 보기 탭을 보인다. 상태가 바뀔 때마다 불리므로 바뀐 것만 고친다. */
export function show(tab) {
  const st = stateOf(tab.id);
  st.tab = tab;
  liveRoot.hidden = false;
  const first = shown !== st;
  shown = st;

  if (first) {
    previewKey = null;
    const change = st.pending;
    st.pending = null;
    const path = st.path || tab.live?.file;
    if (path) {
      openFile(st, path, change && same(change.path, path) ? change : null);
      return;
    }
    getView().setState(EditorState.create({ doc: "", extensions: readOnly }));
    st.source = null;
  } else if (!st.path && tab.live?.file) {
    openFile(st, tab.live.file, null);
    return;
  }
  updatePreview(st);
  renderHead(st);
}

export function hide() {
  liveRoot.hidden = true;
  shown = null;
  previewDoc = null;
  previewKey = null;
  modesHost.replaceChildren();
}

/** 백엔드가 알린 파일 바뀜 */
export function onChange(change) {
  const st = stateOf(change.tab);
  st.changes.set(change.path.toLowerCase(), {
    at: Date.now(),
    count: change.count,
    created: change.created,
  });

  if (shown !== st) {
    if (st.following) {
      st.path = change.path;
      st.pending = change;
    }
    return;
  }
  if (same(st.path, change.path) && st.source) applyInPlace(st, change);
  else if (st.following) openFile(st, change.path, change);
  else st.pending = change;
  if (!st.following || same(st.path, change.path)) renderHead(st);
  scheduleReload(st);
}

/** 왼쪽 「방금 바꾼 파일」을 누르면 그 원본 */
export function openPath(tabId, path) {
  const st = stateOf(tabId);
  st.path = path;
  st.pending = null;
  if (shown === st) openFile(st, path, null);
}

/** 원본 칸의 파일, 없으면 미리보기에 띄운 화면을 인쇄한다 */
export async function print() {
  const doc = shown?.source || previewDoc;
  if (!doc) return toast("인쇄할 문서 없음");
  if (document.querySelector(".backdrop, .print-window")) return;
  const { path, name, address } = doc;
  const { openPrint } = await import("./print/print.js");
  if (address) return openPrint({ name, address });
  const text =
    doc === shown.source ? getView().state.doc.toString() : (await api.readText(path)).text;
  openPrint({ path, name, kind: previewKind(name) || "code", text, mode: shown.mode });
}

export function setMode(mode) {
  if (shown) preview.setMode(mode);
}

/** 맨 위 주소 칸에 보일 글 */
export function addressOf(tab) {
  const st = states.get(tab.id);
  const server = tab.live?.server;
  const where = st?.path || tab.address;
  const how = server ? `개발 서버 ${server.url.replace(/^https?:\/\//, "")}` : "저장하면 바로 반영";
  return `실시간 보기 · ${where} · ${how}`;
}

/** 「보는 중」 목록의 종류 줄 */
export function kindOf(tab) {
  const server = tab.live?.server;
  if (!server) return "파일 바로 열기";
  return `개발 서버 :${server.port} · ${SERVER_STATES[server.state] || ""}`;
}

/** 닫힌 탭의 기억은 버린다 */
export function prune(tabs) {
  for (const id of states.keys()) {
    if (!tabs.some((tab) => tab.id === id)) states.delete(id);
  }
}

const livePreview = preview.createPreview({
  docArea,
  pane: docArea.querySelector(".preview-pane"),
  modesHost,
  view: mountEditor(docArea.querySelector(".editor-pane")),
});
docArea.addEventListener("pointerdown", startSplitResize);
