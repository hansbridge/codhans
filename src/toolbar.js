// 코단스 — 상단 도구 모음(파일·편집·서식 퀵버튼·공백 정리), 제목 표시줄 보기 단추, 족보 창 (2026-12-04)
import { indentMore, indentLess, addCursorAbove, addCursorBelow } from "@codemirror/commands";
import { openSearchPanel, selectNextOccurrence, selectSelectionMatches } from "@codemirror/search";
import { EditorSelection } from "@codemirror/state";
import { settings, setSetting } from "./store.js";
import { applyGlobalSlots, getView, redo, undo } from "./editor.js";
import { active, newDoc, openWithDialog, openPath, saveDoc, setDocIndent } from "./docs.js";
import {
  ACTIONS,
  DEFAULT_QUICK,
  DEFAULT_QUICK_HTML,
  markupFlavor,
  runAction,
  insertBlockText,
  insertInlineText,
} from "./markup.js";
import { TIDY_ITEMS, autoFormat, formatParser } from "./tidy.js";
import { renderSnippet } from "./markdown.js";
import { IS_FIRST } from "./windows.js";
import { openAccentPicker } from "./accent.js";
import { setViewButtons } from "./titlebar.js";
import { isDocsViewOpen, toggleDocsView } from "./agentdocs.js";
import { sessionsCount } from "./agentsessions.js";
import { waitingCount } from "./agentdata.js";
import { api, basename, extname } from "./api.js";
import { IS_ANDROID, RUNNABLE_EXT } from "./platform.js";
import { printDoc } from "./print/entry.js";
import { appMenuButton } from "./appmenu.js";
import { el, icon, iconButton, menu, menuAt, popover, closeLayer, toast } from "./ui.js";

const host = document.getElementById("toolbar");
const sheet = document.getElementById("cheatsheet");
const handlers = { toggleExplorer: () => {}, toggleTerminal: () => {}, runFile: () => {} };

const QUICK_SETTING = { md: "quickButtons", html: "quickButtonsHtml" };
const QUICK_DEFAULT = { md: DEFAULT_QUICK, html: DEFAULT_QUICK_HTML };

export function setToolbarHandlers(next) {
  Object.assign(handlers, next);
}

function quickIds(flavor) {
  return settings[QUICK_SETTING[flavor]] || QUICK_DEFAULT[flavor];
}

function withView(run) {
  return () => {
    const view = getView();
    run(view);
    view.focus();
  };
}

/* ── 여러 곳 함께 고치기: 같은 글자·같은 부품을 한 번에 ── */

export function cursorsAtLineEnds(view) {
  const { state } = view;
  const ranges = [];
  for (const range of state.selection.ranges) {
    const first = state.doc.lineAt(range.from).number;
    const last = state.doc.lineAt(range.to).number;
    for (let number = first; number <= last; number++) {
      ranges.push(EditorSelection.cursor(state.doc.line(number).to));
    }
  }
  view.dispatch({ selection: EditorSelection.create(ranges) });
  return true;
}

function multiEditMenu(anchor) {
  const run = (command) => () => {
    const view = getView();
    command(view);
    view.focus();
  };
  menuAt(anchor, [
    { label: "다음 일치 항목 선택", hint: "Ctrl+D", action: run(selectNextOccurrence) },
    { label: "일치 항목 모두 선택", hint: "Ctrl+Shift+L", action: run(selectSelectionMatches) },
    { label: "줄 끝에 커서 추가", hint: "Shift+Alt+I", action: run(cursorsAtLineEnds) },
    { label: "위 줄에 커서 추가", hint: "Ctrl+Alt+↑", action: run(addCursorAbove) },
    { label: "아래 줄에 커서 추가", hint: "Ctrl+Alt+↓", action: run(addCursorBelow) },
    "-",
    { label: "열 선택", hint: "Alt+드래그", disabled: true },
    { label: "클릭으로 커서 추가", hint: "Ctrl+클릭", disabled: true },
    { label: "HTML 짝 태그는 한쪽만 고치면 같이 바뀌어요", disabled: true },
  ]);
}

/* ── 그룹 ── */

function fileGroup() {
  return [
    iconButton("newFile", "새 문서 (Ctrl+N)", () => newDoc()),
    iconButton("open", "열기 (Ctrl+O) — 경로가 있으면 위 검색창에 붙여 넣기", openWithDialog),
    iconButton("save", "저장 (Ctrl+S)", () => saveDoc()),
    iconButton("saveAs", "다른 이름으로 저장 (Ctrl+Shift+S)", () => saveDoc(active, { as: true })),
    // PC는 탭 줄에 인쇄 버튼이 있다
    IS_ANDROID ? iconButton("printer", "인쇄", () => printDoc()) : null,
    iconButton("history", "최근 파일", (event) => {
      const items = settings.recent.map((path) => ({
        label: basename(path),
        hint: path,
        action: () => openPath(path),
      }));
      menuAt(
        event.currentTarget,
        items.length ? items : [{ label: "최근 연 파일이 없어요", disabled: true }],
      );
    }),
  ];
}

function editGroup() {
  return [
    iconButton("undo", "실행 취소 (Ctrl+Z)", withView(undo)),
    iconButton("redo", "다시 실행 (Ctrl+Y)", withView(redo)),
    iconButton("search", "찾기 (Ctrl+F)", withView(openSearchPanel)),
    iconButton(
      "replace",
      "바꾸기 (Ctrl+H)",
      withView((view) => {
        openSearchPanel(view);
        setTimeout(() => view.dom.querySelector(".cm-search [name=replace]")?.focus(), 0);
      }),
    ),
    iconButton("multiEdit", "다중 커서", (event) => multiEditMenu(event.currentTarget)),
  ];
}

function quickButton(action, enabled) {
  const title = `${action.label}${action.key ? ` (${action.key})` : ""}`;
  const onclick = () => runAction(action.id, getView(), active);
  const button = action.tag
    ? el("button.tool.tag", { type: "button", title, onclick }, action.tag)
    : iconButton(action.icon, title, onclick);
  button.disabled = !enabled;
  return button;
}

function markupGroup() {
  const flavor = active && markupFlavor(active);
  const ids = quickIds(flavor || "md");
  const buttons = ids
    .map((id) => ACTIONS.find((action) => action.id === id))
    .filter(Boolean)
    .map((action) => quickButton(action, Boolean(flavor && action[flavor])));

  return [
    el("div.quick", { title: flavor ? "" : "마크다운·HTML·텍스트 문서에서 쓸 수 있어요" }, buttons),
    iconButton("sliders", "퀵버튼 고르기", (event) =>
      customizeQuick(event.currentTarget, flavor || "md"),
    ),
    el(
      `button.tool.labeled${settings.cheatsheetOpen ? ".on" : ""}`,
      { type: "button", title: "족보 — 언어별 문법 (F1)", onclick: toggleCheatsheet },
      [icon("book"), el("span", {}, "족보")],
    ),
    canRun(active)
      ? iconButton("play", "이 파일 실행 — 저장하고 터미널에서 (F5)", runActiveFile)
      : null,
  ];
}

/* ── 이 파일 실행: 스크립트(.cmd·.ps1·.py 등)를 저장한 뒤 앱 안 터미널에서 돌린다 ── */

function canRun(doc) {
  return !IS_ANDROID && Boolean(doc) && RUNNABLE_EXT.has(extname(doc.name));
}

export async function runActiveFile() {
  if (!canRun(active)) return;
  if (!(await saveDoc(active))) return;
  handlers.runFile(active.path);
}

function tidyGroup() {
  const indentLabel = active?.indent === "tab" ? "탭" : `${active?.indent || 2}칸`;
  const toggle = (key, iconName, title) =>
    el(
      `button.tool${settings[key] ? ".on" : ""}`,
      {
        type: "button",
        title,
        onclick: () => {
          setSetting(key, !settings[key]);
          applyGlobalSlots();
          renderToolbar();
        },
      },
      [icon(iconName)],
    );

  return [
    iconButton("indent", "들여쓰기 (Tab)", withView(indentMore)),
    iconButton("outdent", "내어쓰기 (Shift+Tab)", withView(indentLess)),
    el(
      "button.tool.text",
      {
        type: "button",
        title: "들여쓰기 단위",
        onclick: (event) =>
          menuAt(
            event.currentTarget,
            [2, 4, "tab"].map((unit) => ({
              label: unit === "tab" ? "탭" : `공백 ${unit}칸`,
              checked: active?.indent === unit,
              action: () => {
                setDocIndent(active, unit);
                renderToolbar();
              },
            })),
          ),
      },
      indentLabel,
    ),
    toggle("whitespace", "whitespace", "공백·탭 문자 보기"),
    toggle("wrap", "wrap", "긴 줄 자동 줄바꿈"),
    toggle("cursorMark", "cursorMark", "보기 화면에 커서 위치 표시"),
    iconButton("eraser", "공백 정리", (event) => tidyMenu(event.currentTarget)),
    el(
      "button.tool.labeled",
      {
        type: "button",
        title: "서식 지정 — 형식 규칙대로 줄바꿈·들여쓰기·공백을 정리 (Shift+Alt+F)",
        onclick: () => active && autoFormat(active),
      },
      [icon("wand"), el("span", {}, "서식 지정")],
    ),
  ];
}

function viewButtons() {
  return [
    IS_ANDROID ? iconButton("turn", "가로·세로 전환", () => api.android.turn(), "tb-turn") : null,
    el(
      `button.tool.tb-explorer${settings.explorerOpen ? ".on" : ""}`,
      { type: "button", title: "탐색기 (Ctrl+Shift+E)", onclick: () => handlers.toggleExplorer() },
      [icon("sidebar")],
    ),
    IS_ANDROID
      ? null
      : el(
          `button.tool${handlers.terminalOpen?.() ? ".on" : ""}`,
          { type: "button", title: "터미널 (Ctrl+`)", onclick: () => handlers.toggleTerminal() },
          [icon("terminal")],
        ),
    IS_FIRST
      ? el(
          `button.tool${isDocsViewOpen() ? ".on" : ""}`,
          {
            type: "button",
            title: "에이전트 — 세션과 대화·기다리는 질문·최근 활동·내가 한 말·문서 (Ctrl+Shift+D)",
            onclick: toggleDocsView,
          },
          [icon("library"), agentBadge()],
        )
      : null,
    iconButton("palette", "포인트 색", (event) => openAccentPicker(event.currentTarget)),
    iconButton(settings.theme === "dark" ? "sun" : "moon", "테마 전환 (라이트/다크)", () => {
      setSetting("theme", settings.theme === "dark" ? "light" : "dark");
      document.documentElement.dataset.theme = settings.theme;
      document.dispatchEvent(new CustomEvent("theme-changed"));
      renderToolbar();
    }),
  ];
}

/** 책장 버튼 숫자: 지금 내 차례인 대화 + 답을 기다리는 지난 질문 */
function agentBadge() {
  const count = (sessionsCount() || 0) + waitingCount();
  return count ? el("span.tool-badge", {}, count) : null;
}

function tidyMenu(anchor) {
  const parser = active && formatParser(active);
  menuAt(anchor, [
    ...TIDY_ITEMS.filter((item) => !item.kinds || item.kinds.includes(active?.kind)).map(
      (item) => ({
        label: item.label,
        action: () => item.run(active),
      }),
    ),
    "-",
    {
      label: `줄바꿈 형식: ${active?.eol === "CRLF" ? "CRLF(윈도우)" : "LF(리눅스·깃)"} → 바꾸기`,
      action: () => {
        active.eol = active.eol === "CRLF" ? "LF" : "CRLF";
        document.dispatchEvent(new CustomEvent("doc-meta-changed"));
        toast(`저장할 때 ${active.eol}로 저장해요`);
      },
    },
    {
      label: "저장 시 서식 지정",
      checked: settings.formatOnSave,
      hint: parser ? "" : "이 형식은 공백 정리만",
      action: () => setSetting("formatOnSave", !settings.formatOnSave),
    },
  ]);
}

function customizeQuick(anchor, flavor) {
  const key = QUICK_SETTING[flavor];
  const available = ACTIONS.filter((action) => action[flavor]);
  const list = el("div.quick-picker");

  const render = () => {
    const chosen = new Set(quickIds(flavor));
    list.replaceChildren(
      el("div.picker-head", {}, [
        el("strong", {}, flavor === "html" ? "HTML 퀵버튼" : "마크다운 퀵버튼"),
        el(
          "button.link",
          {
            type: "button",
            onclick: () => {
              setSetting(key, null);
              render();
              renderToolbar();
            },
          },
          "기본값으로",
        ),
      ]),
      ...available.map((action) =>
        el("label.picker-row", {}, [
          el("input", {
            type: "checkbox",
            checked: chosen.has(action.id),
            onchange: (event) => {
              const ids = available
                .map((item) => item.id)
                .filter((id) => (id === action.id ? event.target.checked : chosen.has(id)));
              setSetting(key, ids);
              render();
              renderToolbar();
            },
          }),
          action.tag ? el("span.picker-tag", {}, action.tag) : icon(action.icon),
          el("span", {}, action.label),
        ]),
      ),
    );
  };
  render();
  popover(anchor, list);
}

/* ── 그리기: 간편(아이콘만 한 줄)·자세히(이름까지, 문서 다루기와 서식을 두 줄로) ── */

const GROUP_NAMES = { file: "파일", edit: "편집", tidy: "정리", markup: "서식" };

// 자세히 모드에서 버튼 옆에 붙일 이름. 마우스를 올리면 뜨는 설명에서 단축키·부연을 뗀다.
const SHORT_LABELS = {
  "다른 이름으로 저장": "다른 이름",
  "공백·탭 문자 보기": "공백 보기",
  "긴 줄 자동 줄바꿈": "줄바꿈",
};

function labelOf(title) {
  const base = title.split(/ \(| — /)[0];
  return SHORT_LABELS[base] || base;
}

function modeMenu(event) {
  event.preventDefault();
  const mode = settings.toolbarMode || "simple";
  const pick = (next) => () => {
    setSetting("toolbarMode", next);
    renderToolbar();
  };
  menu(
    [
      {
        label: "도구 모음: 간단히 보기 — 아이콘만 한 줄",
        checked: mode === "simple",
        action: pick("simple"),
      },
      {
        label: "도구 모음: 자세히 보기 — 이름까지 두 줄",
        checked: mode === "detail",
        action: pick("detail"),
      },
    ],
    event.clientX,
    event.clientY,
  );
}

host.addEventListener("contextmenu", modeMenu);
document.addEventListener("toolbar-mode-changed", () => renderToolbar());

/** PDF를 고치는 동안 도구 모음 자리에 들어갈 버튼들. 아니면 null */
let pdfRow = () => null;
export const setPdfRow = (row) => (pdfRow = row);

export function renderToolbar() {
  const pdfTools = pdfRow();
  document.body.classList.toggle("pdf-tools", Boolean(pdfTools));
  if (pdfTools) {
    host.classList.remove("detail");
    host.replaceChildren(...pdfTools);
    return setViewButtons([...viewButtons(), appMenuButton()]);
  }
  const detail = settings.toolbarMode === "detail";
  const group = (name, children) =>
    el(`div.group.${name}`, {}, [
      detail ? el("span.group-name", {}, GROUP_NAMES[name]) : null,
      ...children,
    ]);
  const file = group("file", fileGroup());
  const edit = group("edit", editGroup());
  const markup = group("markup", markupGroup());
  const tidy = group("tidy", tidyGroup());

  host.classList.toggle("detail", detail);
  if (detail) {
    host.replaceChildren(el("div.tb-row", {}, [file, edit, tidy]), el("div.tb-row", {}, [markup]));
    for (const button of host.querySelectorAll("button.tool:not(.labeled):not(.text)")) {
      button.append(el("span.tool-label", {}, labelOf(button.title)));
    }
  } else {
    host.replaceChildren(file, edit, markup, tidy);
  }
  setViewButtons([...viewButtons(), appMenuButton()]);
}

/* ── 족보: 언어별 장. 따로 고르지 않으면 지금 문서에 맞는 장을 연다. 장 데이터는 처음 열 때 불러온다 ── */

const SHEETS = [
  { id: "md", label: "마크다운", hint: "표, 링크, 체크", load: () => import("./sheets/md.js") },
  { id: "html", label: "HTML", hint: "메뉴, 표, 입력", load: () => import("./sheets/html.js") },
  {
    id: "css",
    label: "CSS",
    hint: "가운데, 그림자, 반응형",
    load: () => import("./sheets/css.js"),
  },
  { id: "js", label: "JS", hint: "배열, 날짜, 이벤트", load: () => import("./sheets/js.js") },
  {
    id: "python",
    label: "파이썬",
    hint: "반복, 날짜, 엑셀",
    load: () => import("./sheets/python.js"),
  },
  { id: "sql", label: "SQL", hint: "합계, 조인, 날짜", load: () => import("./sheets/sql.js") },
];

const SHEET_BY_EXT = {
  css: "css",
  scss: "css",
  less: "css",
  js: "js",
  mjs: "js",
  cjs: "js",
  jsx: "js",
  ts: "js",
  tsx: "js",
  py: "python",
  pyw: "python",
  sql: "sql",
};

const loadedSheets = new Map();

export function toggleCheatsheet() {
  setSetting("cheatsheetOpen", !settings.cheatsheetOpen);
  renderCheatsheet();
  renderToolbar();
  if (settings.cheatsheetOpen) document.dispatchEvent(new Event("cheatsheet-open"));
}

export function closeCheatsheet() {
  if (settings.cheatsheetOpen) toggleCheatsheet();
}

let sheetTab = null;
let renderedSheet = null;
let renderToken = 0;

function sheetOfDoc(doc) {
  if (!doc) return "md";
  const flavor = markupFlavor(doc);
  return flavor || SHEET_BY_EXT[extname(doc.name)] || "md";
}

function currentSheet() {
  return sheetTab || sheetOfDoc(active);
}

/** 그 장의 문법을 지금 문서에 넣을 수 있는가. HTML 문서에는 CSS·JS도 넣는다. */
function fitsDoc(kind) {
  const docSheet = active ? sheetOfDoc(active) : null;
  const flavor = active && markupFlavor(active);
  if (kind === "md") return flavor === "md";
  if (kind === "html") return Boolean(flavor);
  if (kind === "css" || kind === "js") return docSheet === kind || flavor === "html";
  return docSheet === kind;
}

function insertSyntax(syntax, kind) {
  if (!fitsDoc(kind)) {
    const label = SHEETS.find((item) => item.id === kind).label;
    navigator.clipboard.writeText(syntax.replace("‸", ""));
    toast(`복사만 했어요 — ${label} 문서가 아니라서`);
    return;
  }
  const view = getView();
  const block =
    syntax.includes("\n") ||
    (kind === "md" && /^(#|>|-|\d+\.|\||```|---)/.test(syntax)) ||
    (kind === "html" && /^<(!doctype|meta|link|script)/i.test(syntax));
  if (block) insertBlockText(view, syntax);
  else insertInlineText(view, syntax);
  view.focus();
}

/* ── 내 족보: 기본으로 자주 쓰는 항목(데이터의 셋째 값 1)에서 사람마다 넣고 뺀 것만 따로 기억한다 ── */

function picksOf(kind) {
  return settings.sheetPicks?.[kind] || { add: [], remove: [] };
}

function isMine(kind, [syntax, , common]) {
  const picks = picksOf(kind);
  if (picks.remove.includes(syntax)) return false;
  return common === 1 || picks.add.includes(syntax);
}

function toggleMine(kind, item) {
  const [syntax, , common] = item;
  const picks = picksOf(kind);
  const mine = isMine(kind, item);
  const without = (list) => list.filter((entry) => entry !== syntax);
  const next = {
    add: mine || common === 1 ? without(picks.add) : [...picks.add, syntax],
    remove: mine && common === 1 ? [...picks.remove, syntax] : without(picks.remove),
  };
  setSetting("sheetPicks", { ...settings.sheetPicks, [kind]: next });
}

function resetMine(kind) {
  const { [kind]: _dropped, ...rest } = settings.sheetPicks || {};
  setSetting("sheetPicks", rest);
}

function sheetItem(item, kind, onToggle) {
  const [syntax, desc] = item;
  const shown = syntax.replace("‸", "");
  const mine = isMine(kind, item);
  return el("div.sheet-entry", {}, [
    el(
      `button.sheet-item${kind === "md" ? "" : ".plain"}`,
      { type: "button", title: "클릭해 삽입", onclick: () => insertSyntax(syntax, kind) },
      [
        el("pre.sheet-syntax", {}, shown),
        kind === "md"
          ? el("div.sheet-result.markdown-body", { innerHTML: renderSnippet(shown) })
          : null,
        el("p.sheet-desc", {}, desc),
      ],
    ),
    el(
      `button.sheet-star${mine ? ".on" : ""}`,
      {
        type: "button",
        title: mine ? "내 족보에서 제거" : "내 족보에 추가",
        onclick: () => onToggle(item),
      },
      [icon("star")],
    ),
  ]);
}

/** 장 목록은 접어 두고, 지금 읽는 장 이름만 맨 위에 붙여 둔다. 누르면 펼치고 장을 고르면 다시 접는다 */
function chapterBar(sections, body) {
  const now = el("span.sheet-now", {}, sections[0].section.title);
  const setOpen = (open) => {
    list.hidden = !open;
    bar.classList.toggle("open", open);
  };
  const list = el(
    "div.sheet-chapters",
    { hidden: true },
    sections.map(({ section, index }) =>
      el(
        "button.sheet-chapter",
        {
          type: "button",
          onclick: () => {
            setOpen(false);
            body.querySelector(`[data-chapter="${index}"]`)?.scrollIntoView();
          },
        },
        section.title,
      ),
    ),
  );
  const bar = el("nav.sheet-nav", {}, [
    el("button.sheet-now-toggle", { type: "button", onclick: () => setOpen(list.hidden) }, [
      el("span.sheet-now-label", {}, `장 ${sections.length}`),
      now,
      icon("chevronDown"),
    ]),
    list,
  ]);

  body.onscroll = () => {
    const edge = body.scrollTop + bar.offsetHeight + 8;
    const passed = [...body.querySelectorAll("section")].filter((item) => item.offsetTop <= edge);
    now.textContent = (passed.at(-1)?.querySelector(".sheet-title") || now).textContent;
  };
  return bar;
}

export async function renderCheatsheet() {
  sheet.hidden = !settings.cheatsheetOpen;
  if (sheet.hidden) return;

  const kind = currentSheet();
  const info = SHEETS.find((item) => item.id === kind);
  const token = ++renderToken;
  renderedSheet = kind;
  if (!loadedSheets.has(kind)) loadedSheets.set(kind, (await info.load()).default);
  if (token !== renderToken) return;

  const sections = loadedSheets.get(kind);
  const search = el("input.field.search", {
    placeholder: `찾기 — 예: ${info.hint}`,
    spellcheck: false,
  });
  const views = el("div.sheet-views");
  const body = el("div.sheet-body");

  const matches = (section, [syntax, desc], query) =>
    section.title.toLowerCase().includes(query) ||
    desc.toLowerCase().includes(query) ||
    syntax.toLowerCase().includes(query);

  const renderViews = () => {
    const all = sections.flatMap((section) => section.items);
    const mineCount = all.filter((item) => isMine(kind, item)).length;
    sheet.classList.toggle("all", settings.sheetView === "all");
    const viewButton = (id, label, count) =>
      el(
        `button.sheet-view${settings.sheetView === id ? ".on" : ""}`,
        { type: "button", onclick: () => setView(id) },
        [label, el("span.sheet-count", {}, String(count))],
      );
    const changed = picksOf(kind).add.length + picksOf(kind).remove.length > 0;
    const resetButton = el(
      "button.sheet-reset",
      { type: "button", title: "추가·제거한 항목을 초기화하고 기본 묶음으로", onclick: reset },
      "기본으로",
    );
    views.replaceChildren(
      viewButton("mine", "내 족보", mineCount),
      viewButton("all", "전체", all.length),
      ...(settings.sheetView === "mine" && changed ? [resetButton] : []),
    );
  };

  /** 찾을 때는 보기와 관계없이 전체에서 찾는다 */
  const fill = (keepScroll = false) => {
    const query = search.value.trim().toLowerCase();
    const onlyMine = !query && settings.sheetView === "mine";
    const shown = sections
      .map((section, index) => ({
        section,
        index,
        items: section.items.filter((item) =>
          query ? matches(section, item, query) : !onlyMine || isMine(kind, item),
        ),
      }))
      .filter(({ items }) => items.length);
    const blocks = shown.map(({ section, index, items }) =>
      el("section", { dataset: { chapter: index } }, [
        el("h3.sheet-title", {}, section.title),
        ...items.map((item) => sheetItem(item, kind, toggle)),
      ]),
    );
    const empty = onlyMine && !shown.length;
    const scroll = body.scrollTop;
    body.replaceChildren(
      ...[
        !query && shown.length > 6 ? chapterBar(shown, body) : null,
        empty ? el("p.sheet-empty", {}, "비어 있어요. 「전체」에서 ★을 눌러 추가하세요") : null,
        ...blocks,
      ].filter(Boolean),
    );
    body.scrollTop = keepScroll ? scroll : 0;
    renderViews();
  };

  function setView(id) {
    setSetting("sheetView", id);
    fill();
  }

  function toggle(item) {
    toggleMine(kind, item);
    fill(true);
  }

  function reset() {
    resetMine(kind);
    fill();
  }

  search.addEventListener("input", () => fill());
  fill();

  const tab = ({ id, label }) =>
    el(
      `button.sheet-tab${kind === id ? ".on" : ""}`,
      {
        type: "button",
        onclick: () => {
          sheetTab = id;
          renderCheatsheet();
        },
      },
      label,
    );

  sheet.replaceChildren(
    el("div.sheet-head", {}, [
      el("div.sheet-tabs", {}, SHEETS.map(tab)),
      iconButton("close", "닫기 (F1)", toggleCheatsheet),
    ]),
    views,
    search,
    body,
  );
  closeLayer();
}

/** 문서를 바꾸면 따로 고른 족보 장을 풀고 그 문서에 맞는 장으로 돌아간다. */
export function followDocSheet() {
  sheetTab = null;
  if (settings.cheatsheetOpen && currentSheet() !== renderedSheet) renderCheatsheet();
}
