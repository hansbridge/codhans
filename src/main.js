// 코단스 — 시작과 연결: 상태 표시줄, 단축키, 칸 크기 조절, 파일 끌어놓기, 창 닫기 확인 (2026-12-04)
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { invoke } from "@tauri-apps/api/core";
import { api, listen, dirname } from "./api.js";
import { IS_ANDROID } from "./platform.js";
import { isViewOnly } from "./kinds.js";
import { initAndroid } from "./android.js";
import { settings, setSetting, inheritSettings } from "./store.js";
import { mountEditor, getView, findLanguage, typeName } from "./editor.js";
import { guessType } from "./sniff.js";
import * as docsModule from "./docs.js";
import {
  docs,
  docEvents,
  hooks,
  newDoc,
  openPaths,
  openWithDialog,
  saveDoc,
  closeDoc,
  cycleTab,
  markChanged,
  flushSession,
  restoreSession,
  reloadFromDisk,
  ignoreExternal,
  reopenWithEncoding,
  setDocType,
} from "./docs.js";
import * as preview from "./preview.js";
import {
  renderToolbar,
  renderCheatsheet,
  setToolbarHandlers,
  toggleCheatsheet,
  runActiveFile,
  followDocSheet,
  cursorsAtLineEnds,
} from "./toolbar.js";
import { initTitlebar, setTitleText } from "./titlebar.js";
import { focusGoto } from "./goto.js";
import { applyAccent } from "./accent.js";
import {
  toggleDocsView,
  isDocsViewOpen,
  hide as hideDocsView,
  startBackgroundRefresh,
  refreshChats,
} from "./agentdocs.js";
import { startAlerts } from "./agentalerts.js";
import { startSideChat } from "./agentside.js";
import { startRemoteHost } from "./agentremote.js";
import { closeToTray, initTray } from "./trayhost.js";
import { checkOpenedFromShell, defaultAppNotice } from "./defaultapphint.js";
import { markupFlavor, runAction } from "./markup.js";
import { autoFormat, inspect, runFix } from "./tidy.js";
import {
  initExplorer,
  setRoot,
  reveal,
  insideExplorer,
  currentFolder,
  setTerminalBridge,
} from "./explorer.js";
import {
  initTerminal,
  toggleTerminal,
  isTerminalOpen,
  terminalCwd,
  cdTerminal,
  openTerminalAt,
  runFileInTerminal,
  runFileAsAdmin,
  typeIntoTerminal,
  openQuick,
  setTerminalContext,
  setTerminalHeight,
  refreshTerminalLook,
  TERMINAL_PASS_KEYS,
} from "./terminal.js";
import { el, icon, menuAt, setChildren, toast } from "./ui.js";
import { startUpdater, installOnClose } from "./updater.js";
import { initVault } from "./keyvault.js";
import { openManualOnFirstRun } from "./manual.js";
import { initSidebar, syncHandle, showSideTab } from "./sidebar.js";
import { openJump, renderOutline, scheduleOutline, watchEditor } from "./outline.js";

const workspace = document.getElementById("workspace");
const sidebarHost = document.getElementById("sidebar");
const statusHost = document.getElementById("statusbar");
const noticeHost = document.getElementById("notice");
const current = () => docsModule.active;

preview.connect({ current, text: docsModule.docText, open: docsModule.openPath, onPage: docsModule.setPage });

const KIND_LABELS = {
  markdown: "마크다운",
  html: "HTML",
  svg: "SVG",
  image: "이미지",
  pdf: "PDF",
  text: "글자",
};

/* ── 상태 표시줄 ── */

let guideTimer = 0;
let guideIssues = [];

function scheduleGuide() {
  clearTimeout(guideTimer);
  guideTimer = setTimeout(() => {
    const doc = current();
    const text = getView().state.doc;
    guideIssues =
      doc && !isViewOnly(doc) && text.length < 2_000_000
        ? inspect(text.toString(), doc.indent)
        : [];
    renderStatus();
  }, 400);
}

/* ── 문서 종류: 상태줄에서 고르기, 새 문서에 붙여 넣으면 알아보기 ── */

// "-"는 메뉴 구분선: 문서 · 데이터 · 웹 · 코드
const TYPES = [
  ["md", "마크다운"],
  ["html", "HTML"],
  ["txt", "일반 텍스트"],
  "-",
  ["json", "JSON"],
  ["yaml", "YAML"],
  ["xml", "XML"],
  ["sql", "SQL"],
  "-",
  ["css", "CSS"],
  ["svg", "SVG"],
  ["js", "자바스크립트"],
  ["ts", "타입스크립트"],
  "-",
  ["py", "파이썬"],
  ["sh", "셸"],
  ["ps1", "파워셸"],
  ["bat", "배치"],
  ["java", "자바"],
  ["kt", "코틀린"],
  ["cs", "C#"],
  ["cpp", "C·C++"],
  ["go", "Go"],
  ["rs", "러스트"],
  ["php", "PHP"],
];

const typeExtOf = (doc) => typeName(doc).split(".").pop().toLowerCase();

function typeLabel(doc) {
  return (
    TYPES.find((type) => type[0] === typeExtOf(doc))?.[1] ||
    findLanguage(typeName(doc))?.name ||
    KIND_LABELS[doc.kind] ||
    "일반 텍스트"
  );
}

function typeMenu(doc) {
  return TYPES.map((type) =>
    type === "-"
      ? "-"
      : {
          label: type[1],
          checked: typeExtOf(doc) === type[0],
          action: () => setDocType(doc, type[0]),
        },
  );
}

/** 저장 안 한 새 문서의 내용을 붙여 넣기로 통째로 채우면 종류를 알아본다 */
function sniffPaste(doc, update) {
  if (doc.path) return;
  const pasted = update.transactions.find((tr) => tr.isUserEvent("input.paste"));
  if (!pasted) return;
  let whole = false;
  pasted.changes.iterChanges((fromA, toA) => {
    whole ||= fromA === 0 && toA === update.startState.doc.length;
  });
  if (!whole) return;

  const before = typeExtOf(doc);
  const ext = guessType(update.state.doc.toString()) || "md";
  if (ext === before) return;
  // 편집기가 고치는 도중에는 문서를 다시 올릴 수 없어 한 박자 뒤에 바꾼다
  setTimeout(() => {
    setDocType(doc, ext);
    toast(`${typeLabel(doc)} 문서로 보고 있어요`, {
      actionLabel: "실행 취소",
      action: () => setDocType(doc, before),
      duration: 5000,
    });
  }, 0);
}

function statusButton(label, title, onclick) {
  return el("button.status-item", { type: "button", title, onclick }, label);
}

function renderStatus() {
  const doc = current();
  if (!doc) return;
  // 이미지·PDF는 줄·인코딩이 없어 종류만 보인다
  if (isViewOnly(doc)) {
    return setChildren(statusHost, el("div.spacer"), el("span.status-item", {}, typeLabel(doc)));
  }
  const state = getView().state;
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  const selected = state.selection.ranges.reduce((sum, range) => sum + range.to - range.from, 0);
  const language = typeLabel(doc);

  const guide = guideIssues.length
    ? el(
        "button.status-item.guide",
        {
          type: "button",
          title: "공백 정리 — 클릭해 정리",
          onclick: (event) =>
            menuAt(event.currentTarget, [
              ...guideIssues.map((issue) => ({
                label: `${issue.label} 정리`,
                action: () => runFix(issue.fix, doc),
              })),
              "-",
              { label: "서식 지정으로 한 번에", icon: "wand", action: () => autoFormat(doc) },
            ]),
        },
        [icon("alert"), guideIssues.map((issue) => issue.label).join(" · ")],
      )
    : el(
        "span.status-item.ok",
        { title: "줄 끝 공백·빈 줄·들여쓰기에 수정할 곳이 없어요" },
        "공백 정리됨",
      );

  const encodingMenu = (event) =>
    menuAt(event.currentTarget, [
      {
        label: "UTF-8로 다시 읽기",
        disabled: !doc.path,
        action: () => reopenWithEncoding(doc, "UTF-8"),
      },
      {
        label: "EUC-KR로 다시 읽기",
        hint: "글자가 깨져 보일 때",
        disabled: !doc.path,
        action: () => reopenWithEncoding(doc, "EUC-KR"),
      },
      "-",
      ...["UTF-8", "UTF-8 BOM", "EUC-KR", "UTF-16LE"].map((encoding) => ({
        label: `저장 형식: ${encoding}`,
        checked: doc.encoding === encoding,
        action: () => {
          doc.encoding = encoding;
          markChanged(doc);
          renderStatus();
        },
      })),
    ]);

  setChildren(
    statusHost,
    el("span.status-item", {}, `줄 ${line.number}, 열 ${head - line.from + 1}`),
    state.selection.ranges.length > 1
      ? el("span.status-item.multi", {}, `다중 커서 ${state.selection.ranges.length}개`)
      : null,
    selected ? el("span.status-item", {}, `${selected}자 선택`) : null,
    guide,
    el("div.spacer"),
    el("span.status-item", {}, `${state.doc.lines.toLocaleString()}줄`),
    statusButton(
      doc.indent === "tab" ? "탭 들여쓰기" : `공백 ${doc.indent}칸`,
      "들여쓰기 단위 — 도구 모음에서 바꿔요",
      null,
    ),
    statusButton(doc.encoding, "인코딩 — 다시 읽기·저장 형식", encodingMenu),
    statusButton(doc.eol, "줄바꿈 형식 — 눌러서 바꾸기", () => {
      doc.eol = doc.eol === "CRLF" ? "LF" : "CRLF";
      markChanged(doc);
      renderStatus();
    }),
    statusButton(language, "문서 종류 — 눌러서 바꾸기", (event) =>
      menuAt(event.currentTarget, typeMenu(doc)),
    ),
    el("span.status-zoom", {}, [
      statusButton("−", "글자 작게 (Ctrl+-)", () => setFontSize(settings.fontSize - 1)),
      el("span", {}, `${settings.fontSize}`),
      statusButton("+", "글자 크게 (Ctrl+=)", () => setFontSize(settings.fontSize + 1)),
    ]),
  );
}

function setFontSize(size) {
  setSetting("fontSize", Math.max(10, Math.min(28, size)));
  applyFontSize();
  renderStatus();
}

function applyFontSize() {
  document.documentElement.style.setProperty("--code-size", `${settings.fontSize}px`);
  getView()?.requestMeasure();
  refreshTerminalLook();
}

/* ── 바깥 변경·기본 앱 알림 줄 ── */

function renderNotice() {
  const doc = current();
  const change = doc?.externalChange;
  const external = change !== null && change !== undefined;
  const defaultApp = external ? null : defaultAppNotice(renderNotice);
  noticeHost.hidden = !external && !defaultApp;
  if (noticeHost.hidden) return;
  if (defaultApp) {
    noticeHost.replaceChildren(icon("alert"), ...defaultApp);
    return;
  }

  noticeHost.replaceChildren(
    icon("alert"),
    el(
      "span",
      {},
      change === 0
        ? "이 파일이 지워졌거나 옮겨졌어요. 저장하면 이 자리에 다시 만들어요."
        : "이 파일이 외부에서 변경됐어요. 여기서 편집한 내용도 아직 저장하지 않았어요.",
    ),
    change === 0
      ? el("button.link", { type: "button", onclick: () => ignoreExternal(doc) }, "확인")
      : el("span.notice-actions", {}, [
          el(
            "button.link",
            { type: "button", onclick: () => reloadFromDisk(doc) },
            "디스크 내용으로 다시 불러오기",
          ),
          el("button.link", { type: "button", onclick: () => ignoreExternal(doc) }, "내 내용 유지"),
        ]),
  );
}

/** 탐색기에서 연 파일: 그 형식의 기본 앱이 코단스가 아니면 알림 줄에 한 번 알린다 */
async function checkDefaultApp(path) {
  if ((await api.pathKind(path).catch(() => "")) !== "file") return;
  if (await checkOpenedFromShell(path)) renderNotice();
}

/* ── 칸 크기 조절 ── */

function applyLayout() {
  workspace.style.setProperty("--explorer-width", `${settings.explorerWidth}px`);
  sidebarHost.hidden = !settings.explorerOpen;
  document.querySelector('[data-resize="explorer"]').hidden = !settings.explorerOpen;
  syncHandle();
}

function startResize(event) {
  const kind = event.target.dataset.resize;
  if (!kind) return;
  event.preventDefault();
  const target = event.target;
  target.setPointerCapture(event.pointerId);
  document.body.classList.add(kind === "terminal" ? "resizing-row" : "resizing-col");

  const onMove = (moveEvent) => {
    if (kind === "explorer") {
      setSetting("explorerWidth", Math.max(180, Math.min(640, moveEvent.clientX)));
      applyLayout();
    } else if (kind === "split") {
      const rect = document.getElementById("docarea").getBoundingClientRect();
      preview.setSplitRatio((moveEvent.clientX - rect.left) / rect.width);
    } else {
      const rect = document.getElementById("main").getBoundingClientRect();
      setTerminalHeight(rect.bottom - moveEvent.clientY);
    }
  };
  const onUp = () => {
    target.removeEventListener("pointermove", onMove);
    target.removeEventListener("pointerup", onUp);
    document.body.classList.remove("resizing-row", "resizing-col");
  };
  target.addEventListener("pointermove", onMove);
  target.addEventListener("pointerup", onUp);
}

function toggleExplorer() {
  setSetting("explorerOpen", !settings.explorerOpen);
  applyLayout();
  renderToolbar();
}

function showFolder(path) {
  if (!settings.explorerOpen) toggleExplorer();
  showSideTab("files");
  setRoot(path);
}

/* ── 단축키 ── */

const SHORTCUTS = {
  "ctrl+n": () => newDoc(),
  "ctrl+o": () => openWithDialog(),
  "ctrl+s": () => saveDoc(),
  "ctrl+shift+s": () => saveDoc(current(), { as: true }),
  "ctrl+w": () => closeDoc(),
  "ctrl+tab": () => cycleTab(1),
  "ctrl+shift+tab": () => cycleTab(-1),
  "ctrl+shift+e": () => toggleExplorer(),
  "ctrl+`": () => toggleTerminal(),
  "ctrl+q": () => openQuick(),
  "ctrl+p": () => focusGoto(),
  "ctrl+shift+d": () => toggleDocsView(),
  "ctrl+shift+o": () => current() && openJump(),
  "shift+alt+i": () => cursorsAtLineEnds(getView()),
  f1: () => toggleCheatsheet(),
  f5: () => runActiveFile(),
  "shift+alt+f": () => current() && autoFormat(current()),
  "ctrl+1": () => preview.setMode("source"),
  "ctrl+2": () => preview.setMode("split"),
  "ctrl+3": () => preview.setMode("preview"),
  "ctrl+=": () => setFontSize(settings.fontSize + 1),
  "ctrl+-": () => setFontSize(settings.fontSize - 1),
  "ctrl+0": () => setFontSize(14),
};

// 마크다운·HTML 문서일 때만 서식 단축키로 쓴다
const MARKUP_SHORTCUTS = { "ctrl+b": "bold", "ctrl+i": "italic", "ctrl+k": "link" };

// 한글 입력 상태에서도 Ctrl+S 등이 먹도록 글자·숫자 키는 자판 위치(code)로 읽는다
function comboOf(event) {
  const physical = event.code.match(/^(?:Key|Digit)(\w)$/);
  const key = physical ? physical[1].toLowerCase() : event.key.toLowerCase();
  return [event.ctrlKey && "ctrl", event.shiftKey && "shift", event.altKey && "alt", key]
    .filter(Boolean)
    .join("+");
}

window.addEventListener(
  "keydown",
  (event) => {
    const combo = comboOf(event);
    const inTerminal = event.target.closest?.("#terminal-panel .term-body");
    const passes =
      event.ctrlKey && TERMINAL_PASS_KEYS.includes(combo.split("+").pop()) && combo !== "ctrl+v";
    if (inTerminal && !passes) return;

    const markupAction = MARKUP_SHORTCUTS[combo];
    if (
      markupAction &&
      current() &&
      markupFlavor(current()) &&
      event.target.closest?.(".cm-editor")
    ) {
      event.preventDefault();
      event.stopPropagation();
      runAction(markupAction, getView(), current());
      return;
    }
    const handler = SHORTCUTS[combo];
    if (handler) {
      event.preventDefault();
      event.stopPropagation();
      handler();
    }
  },
  true,
);

window.addEventListener(
  "wheel",
  (event) => {
    if (!event.ctrlKey) return;
    event.preventDefault();
    setFontSize(settings.fontSize + (event.deltaY < 0 ? 1 : -1));
  },
  { passive: false },
);

/* ── 문서 이벤트 연결 ── */

function onEditorUpdate(update) {
  const doc = current();
  if (!doc) return;
  if (update.docChanged) {
    sniffPaste(doc, update);
    markChanged(doc);
    preview.onEdited(doc);
    scheduleGuide();
    scheduleOutline();
  }
  if (update.docChanged || update.selectionSet) renderStatus();
}

docEvents.addEventListener("active", ({ detail: doc }) => {
  if (isDocsViewOpen()) hideDocsView();
  preview.onActivated(doc);
  renderOutline();
  followDocSheet();
  renderToolbar();
  renderNotice();
  scheduleGuide();
  renderStatus();
  if (doc.path && settings.explorerOpen && insideExplorer(doc.path)) reveal(doc.path);
});
docEvents.addEventListener("saved", ({ detail: doc }) => {
  preview.onSaved(doc);
  renderNotice();
  renderStatus();
});
docEvents.addEventListener("closed", ({ detail: doc }) => preview.onClosed(doc));
docEvents.addEventListener("external", renderNotice);
docEvents.addEventListener("reloaded", ({ detail: doc }) => {
  renderNotice();
  if (doc === current()) preview.onEdited(doc);
});
docEvents.addEventListener("open-folder", ({ detail: path }) => showFolder(path));
document.addEventListener("doc-meta-changed", () => {
  markChanged(current());
  renderStatus();
});
document.addEventListener("terminal-toggled", () => renderToolbar());
document.addEventListener("docs-view-toggled", () => renderToolbar());
document.addEventListener("theme-changed", () => {
  applyAccent();
  refreshTerminalLook();
  if (current()?.kind === "markdown") preview.render(current());
});
document.addEventListener("accent-changed", () => refreshTerminalLook());
document.addEventListener("title-changed", ({ detail }) => setTitleText(detail));

/* ── 창 바깥과 연결 ── */

async function onDrop(paths, position) {
  const ratio = window.devicePixelRatio || 1;
  const target = document.elementFromPoint(position.x / ratio, position.y / ratio);
  if (target?.closest("#terminal-panel")) {
    typeIntoTerminal(paths.map((path) => `"${path}"`).join(" "));
  } else {
    await openPaths(paths);
  }
}

async function start() {
  document.documentElement.dataset.theme = settings.theme;
  applyAccent();
  initTitlebar();
  const view = mountEditor(document.getElementById("editor-pane"), onEditorUpdate);
  view.scrollDOM.addEventListener("scroll", preview.syncFromEditor);
  watchEditor(view);
  initSidebar(() => toggleExplorer());
  applyLayout();
  applyFontSize();
  document.addEventListener("pointerdown", startResize);

  hooks.beforeSave = async (doc) => {
    if (settings.formatOnSave && doc === current()) await autoFormat(doc, { quiet: true });
  };

  setToolbarHandlers({
    toggleExplorer,
    toggleTerminal,
    terminalOpen: isTerminalOpen,
    runFile: runFileInTerminal,
  });
  setTerminalBridge({
    cd: cdTerminal,
    openAt: openTerminalAt,
    typeText: typeIntoTerminal,
    runFile: runFileInTerminal,
    runFileAsAdmin,
    cwd: terminalCwd,
  });
  setTerminalContext({
    folder: () => currentFolder() || (current()?.path ? dirname(current().path) : null),
    file: () => current()?.path || null,
    goToFolder: showFolder,
  });

  const startup = await api.startupPaths();
  await Promise.all([IS_ANDROID ? null : initTerminal(), initExplorer()]);
  await restoreSession();
  if (startup.length) await openPaths(startup);
  if (!docs.length) newDoc();
  if (!IS_ANDROID && startup[0]) checkDefaultApp(startup[0]);
  // 우클릭·더블클릭으로 연 파일이면 탐색기도 그 폴더를 보여 준다
  if (startup[0] && (await api.pathKind(startup[0])) === "file") reveal(startup[0]);

  renderToolbar();
  renderCheatsheet();
  if (IS_ANDROID) {
    await initAndroid({ openPaths });
    return;
  }
  const appWindow = getCurrentWindow();
  const shown = await api.showMain();
  initVault();
  // 에이전트가 깨워 숨어 뜬 때는 열지 않는다 — 사람이 처음 켠 때 열린다
  if (shown) await openManualOnFirstRun();

  listen("open-paths", async ({ payload }) => {
    await openPaths(payload);
    if (payload[0]) checkDefaultApp(payload[0]);
  });
  listen("show-agent-links", () => import("./agentlink.js").then((links) => links.showAgentLinks()));
  startBackgroundRefresh();
  startAlerts(refreshChats);
  startSideChat();
  startRemoteHost();
  // 0.91에서 실행 파일 이름·설치 폴더가 바뀌었다. 예전에 연결해 둔 에이전트 도구를 새 자리로 옮긴다
  invoke("agent_link_refresh").catch(() => {});
  initTray({ flushSession, installOnClose });
  startUpdater(flushSession);
  getCurrentWebview().onDragDropEvent(({ payload }) => {
    if (payload.type === "drop" && payload.paths.length) onDrop(payload.paths, payload.position);
  });
  // 메모장처럼 묻지 않고 닫는다. 저장 안 한 글은 보관했다가 다음에 그대로 연다.
  // 원격 제어가 켜져 있으면 휴대폰과 이어지도록 알림 영역에 남는다.
  appWindow.onCloseRequested(async (event) => {
    event.preventDefault();
    await flushSession();
    if (await closeToTray()) return;
    await installOnClose();
    await appWindow.destroy();
  });
}

if (await inheritSettings()) location.reload();
else start();
