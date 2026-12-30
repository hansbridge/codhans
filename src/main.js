// 코단스 — 시작과 연결: 상태 표시줄, 단축키, 칸 크기 조절, 파일 끌어놓기, 창 닫기 (2026-12-04)
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { invoke } from "@tauri-apps/api/core";
import { api, dirname, extname, listen } from "./api.js";
import { IS_ANDROID } from "./platform.js";
import { isViewOnly } from "./kinds.js";
import { dressAndroid, initAndroid } from "./android.js";
import { settings, setSetting, inheritSettings, onOtherWindow, onSetting } from "./store.js";
import { applyGlobalSlots, findLanguage, getView, setEditorHandlers, typeName } from "./editor.js";
import { applyPaneRatio, focused, paneAt, panes, setPaneRatio } from "./panes.js";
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
  reopenClosed,
  cycleTab,
  markChanged,
  flushSession,
  restoreSession,
  reloadFromDisk,
  ignoreExternal,
  reopenWithEncoding,
  setDocType,
  focusPane,
  historyOwner,
  isMirrored,
  mirrorEdits,
  modeOf,
  moveBeside,
  openPane,
  receiveTab,
  refreshTab,
  setModeOf,
} from "./docs.js";
import {
  IS_FIRST,
  closeExtraWindow,
  closeViewers,
  flushAllWindows,
  hideBehindOthers,
  initFirstWindow,
  initWindows,
} from "./windows.js";
import { dropFromOther, hoverFromOther, initTabDrag } from "./tabdrag.js";
import * as preview from "./preview.js";
import {
  renderToolbar,
  renderCheatsheet,
  setToolbarHandlers,
  toggleCheatsheet,
  runActiveFile,
  followDocSheet,
  cursorsAtLineEnds,
  setPdfRow,
} from "./toolbar.js";
import { initTitlebar, setTitleText } from "./titlebar.js";
import { focusGoto } from "./goto.js";
import { initFullscreen, toggleFull } from "./fullscreen.js";
import { focusPageNumber } from "./pagefloat.js";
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
import { startWindows } from "./agentsessions.js";
import { dropOnChat, hoverChat } from "./chatattach.js";
import { opener } from "./opener.js";
import { jumpTo } from "./outline.js";
import { remoteState, startRemoteHost } from "./agentremote.js";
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
import { mayCloseNow, printDoc } from "./print/entry.js";
import { makeZoomStrip, stepZoom } from "./zoom.js";
import { initSidebar, syncHandle, showSideTab } from "./sidebar.js";
import { onEditorScroll, openJump, renderOutline, scheduleOutline } from "./outline.js";

const workspace = document.getElementById("workspace");
const sidebarHost = document.getElementById("sidebar");
const statusHost = document.getElementById("statusbar");
const current = () => docsModule.active;

preview.connect({
  current: (pane) => pane.active,
  text: docsModule.docText,
  open: docsModule.openPath,
  onPage: docsModule.setPage,
  print: printDoc,
  save: saveDoc,
  setDirty: docsModule.setDirty,
  modeOf,
  setModeOf,
});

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
const zoomStrip = makeZoomStrip(() => preview.zoomer(current()));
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

/** 확장자 앞 세 글자로 가린다(doc·docx) */
const OFFICE_LABELS = { doc: "워드", xls: "엑셀", ppt: "파워포인트", hwp: "한글" };

function typeLabel(doc) {
  return (
    (doc.kind === "office" && OFFICE_LABELS[extname(doc.name).slice(0, 3)]) ||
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
    setChildren(
      statusHost,
      el("div.spacer"),
      el("span.status-item", {}, typeLabel(doc)),
      zoomStrip.strip,
    );
    return zoomStrip.update();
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

  const cursorPlace = preview.cursorNote();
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
    cursorPlace ? el("span.status-item.place", { title: cursorPlace }, cursorPlace) : null,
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
    !preview.isPreviewable(doc) || modeOf(doc) !== "preview" ? fontSizeButtons() : null,
    zoomStrip.strip,
  );
  zoomStrip.update();
}

const fontSizeButtons = () =>
  el("span.status-zoom", {}, [
    statusButton("−", "글자 작게 (Ctrl+-)", () => setFontSize(settings.fontSize - 1)),
    el("span", { title: "원문 글자 크기" }, `${settings.fontSize}`),
    statusButton("+", "글자 크게 (Ctrl+=)", () => setFontSize(settings.fontSize + 1)),
  ]);

/** 배율 단축키: 보기 화면을 보고 있으면 그 배율을, 원문을 고치는 중이면 글자 크기를 바꾼다 */
function zoomKey(step) {
  const doc = current();
  const zoomer = preview.zoomer(doc);
  const watching = modeOf(doc) === "preview" || document.activeElement?.closest(".preview-pane");
  if (zoomer && (watching || isViewOnly(doc))) {
    if (step) stepZoom(zoomer, step);
    else zoomer.set(1);
  } else if (!isViewOnly(doc)) setFontSize(step ? settings.fontSize + step : 14);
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

const renderNotices = () => panes.forEach(renderNotice);

function renderNotice(pane) {
  const { active: doc, noticeHost } = pane;
  const change = doc?.externalChange;
  const late = Boolean(doc?.unread || (doc?.unchecked && doc.why));
  const external = late || (change !== null && change !== undefined);
  const defaultApp = external || pane !== panes[0] ? null : defaultAppNotice(renderNotices);
  noticeHost.hidden = !external && !defaultApp;
  noticeHost.classList.toggle("casual", !external);
  if (noticeHost.hidden) return;
  if (defaultApp) {
    noticeHost.replaceChildren(icon("alert"), ...defaultApp);
    return;
  }
  if (late) {
    const retry = () => refreshTab(doc, { now: true });
    const failed = doc.unread
      ? "문서를 불러오지 못했어요"
      : "마지막으로 본 내용이에요. 최신 내용인지 확인하지 못했어요";
    noticeHost.replaceChildren(
      icon("alert"),
      el("span", {}, doc.why ? `${failed} — ${doc.why}` : "문서를 불러오는 중이에요"),
      doc.why ? el("button.link", { type: "button", onclick: retry }, "다시 불러오기") : "",
    );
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
  if (await checkOpenedFromShell(path)) renderNotices();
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
    } else if (kind === "panes") {
      setPaneRatio(moveEvent.clientX);
    } else if (kind === "split") {
      const rect = target.parentElement.getBoundingClientRect();
      // 세로로 든 휴대폰의 전체보기에서는 위아래로 나눈다
      const stacked = target.offsetWidth > target.offsetHeight;
      preview.setSplitRatio(
        stacked
          ? (moveEvent.clientY - rect.top) / rect.height
          : (moveEvent.clientX - rect.left) / rect.width,
      );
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
  "ctrl+p": () => printDoc(),
  "ctrl+w": () => closeDoc(),
  "ctrl+shift+t": () => reopenClosed(),
  "ctrl+\\": () => moveBeside(),
  "ctrl+tab": () => cycleTab(1),
  "ctrl+shift+tab": () => cycleTab(-1),
  "ctrl+shift+e": () => toggleExplorer(),
  "ctrl+`": () => toggleTerminal(),
  "ctrl+q": () => openQuick(),
  "ctrl+shift+f": () => focusGoto(),
  "ctrl+shift+d": () => IS_FIRST && toggleDocsView(),
  "ctrl+shift+o": () => current() && openJump(),
  "shift+alt+i": () => cursorsAtLineEnds(getView()),
  f1: () => toggleCheatsheet(),
  f5: () => runActiveFile(),
  f11: () => toggleFull(),
  "shift+alt+f": () => current() && autoFormat(current()),
  "ctrl+1": () => preview.setMode("source"),
  "ctrl+2": () => preview.setMode("split"),
  "ctrl+3": () => preview.setMode("preview"),
  "ctrl+=": () => zoomKey(1),
  "ctrl+-": () => zoomKey(-1),
  "ctrl+0": () => zoomKey(0),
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

    // 인쇄 창이나 이미지 크게 보기가 떠 있는 동안 뒤의 문서를 바꾸는 단축키는 쉰다
    if (document.querySelector(".print-window, .iv")) {
      if (SHORTCUTS[combo]) event.preventDefault();
      return;
    }

    const pdfScreen = preview.pdfScreen(current());
    if (pdfScreen && !document.querySelector(".backdrop") && pdfScreen.shortcut(combo, event)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }

    const pdf = preview.pdfControls(current());
    if (pdf?.nav && !document.querySelector(".backdrop, .layer")) {
      const typing = event.target.closest?.("input, textarea, select, [contenteditable]");
      const onPdf =
        event.target === document.body || event.target.closest?.(".pdf-stage, .page-float");
      const moved =
        combo === "ctrl+alt+g"
          ? focusPageNumber()
          : onPdf && !typing && !event.isComposing && pdf.keys?.(combo, event);
      if (moved) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
    }

    // PDF·오피스 열람 화면의 찾기
    const viewer = combo === "ctrl+f" && pdf;
    if (
      viewer?.find &&
      !document.querySelector(".backdrop") &&
      !event.target.closest?.("#sidebar")
    ) {
      event.preventDefault();
      event.stopPropagation();
      viewer.find(true);
      return;
    }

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
    // 보기 화면이 제 배율을 바꿨으면 글자 크기는 그대로 둔다
    if (!event.ctrlKey || event.defaultPrevented) return;
    event.preventDefault();
    if (isViewOnly(current())) return;
    setFontSize(settings.fontSize + (event.deltaY < 0 ? 1 : -1));
  },
  { passive: false },
);

/* ── 문서 이벤트 연결 ── */

function onEditorUpdate(update) {
  const pane = panes.find((item) => item.view === update.view);
  const doc = pane?.active;
  if (!doc || isMirrored(update)) return;
  if (update.docChanged) mirrorEdits(pane, update);
  if (update.docChanged) {
    sniffPaste(doc, update);
    markChanged(doc);
    preview.onEdited(doc);
    scheduleGuide();
    scheduleOutline();
  }
  // 고친 뒤의 표시는 보기 화면을 다시 그리면서 함께 옮긴다
  if (update.selectionSet && !update.docChanged) preview.onCursor(doc);
  if (update.docChanged || update.selectionSet) renderStatus();
}

docEvents.addEventListener("shown", ({ detail: { doc, pane } }) => {
  pane.preview.onActivated(doc);
  renderNotice(pane);
});
docEvents.addEventListener("active", ({ detail: doc }) => {
  if (isDocsViewOpen()) hideDocsView();
  // 이미지·PDF만 보고 있으면 편집 도구가 필요 없어 도구 모음을 접는다
  document.body.classList.toggle(
    "view-only",
    panes.every((pane) => isViewOnly(pane.active)),
  );
  renderOutline();
  followDocSheet();
  renderToolbar();
  scheduleGuide();
  renderStatus();
  if (doc.path && settings.explorerOpen && insideExplorer(doc.path)) reveal(doc.path);
});
docEvents.addEventListener("saved", ({ detail: doc }) => {
  preview.onSaved(doc);
  renderNotices();
  renderStatus();
});
docEvents.addEventListener("closed", async ({ detail: doc }) => {
  preview.onClosed(doc);
  if (doc.kind === "pdf") (await import("./pdfscreen/view.js")).closeDesk(doc);
});
document.addEventListener("mode-changed", renderStatus);
docEvents.addEventListener("external", renderNotices);
docEvents.addEventListener("reloaded", ({ detail: doc }) => {
  renderNotices();
  preview.onEdited(doc);
});
docEvents.addEventListener("open-folder", ({ detail: path }) => showFolder(path));
document.addEventListener("doc-meta-changed", () => {
  markChanged(current());
  renderStatus();
});
document.addEventListener("cursor-place-changed", renderStatus);
setPdfRow(() => preview.pdfScreen(current())?.toolRow());
document.addEventListener("pdf-tools-changed", () => renderToolbar());
onSetting("cursorMark", () => panes.forEach((pane) => preview.onCursor(pane.active)));
document.addEventListener("terminal-toggled", () => renderToolbar());
document.addEventListener("docs-view-toggled", () => renderToolbar());
document.addEventListener("theme-changed", () => {
  applyAccent();
  refreshTerminalLook();
  preview.renderAll();
});
document.addEventListener("accent-changed", () => refreshTerminalLook());
document.addEventListener("title-changed", ({ detail }) => setTitleText(detail));

/* ── 창 바깥과 연결 ── */

/** 보기 칸의 페이지(iframe)를 누르면 누른 신호 대신 창이 초점을 잃는다. 그 칸을 누른 것으로 친다 */
function watchFrames() {
  const follow = () => {
    const frame = document.activeElement;
    if (panes.length > 1 && frame?.tagName === "IFRAME") focusPane(paneAt(frame) || focused);
  };
  window.addEventListener("blur", () => setTimeout(follow));
  // 페이지에서 옆 칸 페이지로 바로 건너가면 아무 신호도 오지 않는다
  setInterval(follow, 500);
}

/** 다른 창에서 바꾼 테마·글자 크기·보기 설정·즐겨찾기를 이 창에도 입힌다 */
function followOtherWindow(keys) {
  if (keys.includes("theme") || keys.includes("accent")) {
    document.documentElement.dataset.theme = settings.theme;
    document.dispatchEvent(new CustomEvent("theme-changed"));
  }
  if (keys.includes("fontSize")) applyFontSize();
  if (keys.includes("favorites") || keys.includes("favoriteTree")) {
    document.dispatchEvent(new CustomEvent("favorites-changed"));
  }
  applyGlobalSlots();
  renderToolbar();
  renderStatus();
}

async function onDrop(paths, x, y) {
  if (dropOnChat(paths, x, y)) return;
  const target = document.elementFromPoint(x, y);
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
  setEditorHandlers({ onUpdate: onEditorUpdate, ownerOf: historyOwner });
  hooks.onEditorScroll = onEditorScroll;
  hooks.print = printDoc;
  opener.files = async (paths, line) => {
    await openPaths(paths);
    const isShown = current()?.path?.toLowerCase() === paths[0].toLowerCase();
    if (line && isShown) jumpTo({ line, title: "" });
  };
  opener.draft = receiveTab;
  // PDF 편집은 처음 쓸 때 불러온다
  const pdfParts = () => import("./pdfscreen/view.js");
  hooks.savePdf = async (doc, options) => (await pdfParts()).savePdf(doc, options);
  hooks.settlePdf = async (doc) => (await pdfParts()).settlePdf(doc);
  hooks.keepPdfs = async (doc) => {
    if (docs.some((item) => item.kind === "pdf")) await (await pdfParts()).keepUnsaved(doc);
  };
  openPane();
  watchFrames();
  initSidebar(() => toggleExplorer());
  initFullscreen();
  applyLayout();
  applyPaneRatio();
  applyFontSize();
  preview.applyTextZoom();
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

  if (!IS_ANDROID) {
    initTabDrag();
    initWindows({ dropTab: dropFromOther, hover: hoverFromOther });
    onOtherWindow(followOtherWindow);
  }

  if (IS_ANDROID) await dressAndroid();
  // 파일을 눌러 켠 것은 첫 창이 연다
  const startup = IS_FIRST ? await api.startupPaths() : [];
  // 휴대폰은 파일 목록을 기다리지 않는다. 드라이브 폴더면 받는 동안 앱을 쓰지 못한다
  const explorer = initExplorer();
  if (!IS_ANDROID) await Promise.all([initTerminal(), explorer]);
  await restoreSession();
  if (startup.length) await openPaths(startup);
  if (!docs.length) newDoc();
  if (!IS_ANDROID && startup[0]) checkDefaultApp(startup[0]);
  // 우클릭·더블클릭으로 연 파일이면 탐색기도 그 폴더를 보여 준다
  const opened = current()?.path;
  if (startup.includes(opened)) reveal(opened);

  renderToolbar();
  renderCheatsheet();
  if (IS_ANDROID) {
    await initAndroid({ openPaths });
    await explorer;
    const path = current()?.path;
    if (path && settings.explorerOpen && insideExplorer(path)) reveal(path);
    return;
  }
  const appWindow = getCurrentWindow();
  const shown = await api.showMain();
  getCurrentWebview().onDragDropEvent(({ payload }) => {
    const ratio = window.devicePixelRatio || 1;
    const at = payload.position && [payload.position.x / ratio, payload.position.y / ratio];
    if (payload.type === "leave") hoverChat();
    else if (payload.type !== "drop") hoverChat(...at);
    else if (payload.paths.length) onDrop(payload.paths, ...at);
  });
  listen("open-paths", async ({ payload }) => {
    await openPaths(payload);
    if (payload[0]) checkDefaultApp(payload[0]);
  });
  if (!IS_FIRST) {
    appWindow.onCloseRequested(async (event) => {
      event.preventDefault();
      if (await mayCloseNow()) closeExtraWindow();
    });
    return;
  }

  initVault();
  // 에이전트가 깨워 숨어 뜬 때는 열지 않는다 — 사람이 처음 켠 때 열린다
  if (shown) await openManualOnFirstRun();

  listen("show-agent-links", () =>
    import("./agentlink.js").then((links) => links.showAgentLinks()),
  );
  startBackgroundRefresh();
  startAlerts(refreshChats);
  startSideChat();
  startWindows();
  listen("chat-open-files", ({ payload: { paths, line } }) => opener.files(paths, line));
  listen("chat-open-draft", ({ payload }) => opener.draft(payload));
  startRemoteHost();
  // 0.91에서 실행 파일 이름·설치 폴더가 바뀌었다. 예전에 연결해 둔 에이전트 도구를 새 자리로 옮긴다
  invoke("agent_link_refresh").catch(() => {});
  initTray({ flushSession: flushAllWindows, installOnClose });
  startUpdater(flushAllWindows);
  const finish = async () => {
    await flushSession();
    await installOnClose();
    await closeViewers().catch(() => {});
    await appWindow.destroy();
  };
  initFirstWindow({ whenAlone: () => !remoteState().on && finish() });
  // 메모장처럼 묻지 않고 닫는다. 저장 안 한 글은 보관했다가 다음에 그대로 연다.
  // 원격 제어가 켜져 있으면 휴대폰과 이어지도록 알림 영역에 남는다.
  appWindow.onCloseRequested(async (event) => {
    event.preventDefault();
    await flushSession();
    if (await closeToTray()) return;
    if (await hideBehindOthers()) return;
    if (await mayCloseNow()) await finish();
  });
}

if (await inheritSettings()) location.reload();
else start();
