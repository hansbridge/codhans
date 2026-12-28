// 코단스 — 코드 편집기(CodeMirror): 문서별 상태, 언어 색 구분, 보기 설정 (2026-12-04)
import { EditorState, Compartment } from "@codemirror/state";
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  drawSelection,
  dropCursor,
  rectangularSelection,
  crosshairCursor,
  highlightWhitespace,
  highlightTrailingWhitespace,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyField,
  historyKeymap,
  indentWithTab,
  redo as redoIn,
  undo as undoIn,
} from "@codemirror/commands";
import {
  syntaxHighlighting,
  HighlightStyle,
  indentOnInput,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentUnit,
  LanguageDescription,
  syntaxTree,
} from "@codemirror/language";
import { search, searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { languages } from "@codemirror/language-data";
import { indentationMarkers } from "@replit/codemirror-indentation-markers";
import { tags as t } from "@lezer/highlight";
import { settings } from "./store.js";

/* ── 색 구분 규칙: 색 값은 styles.css 변수에서 받아 밝은·어두운 화면을 함께 처리한다 ── */

export const highlight = HighlightStyle.define([
  {
    tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword],
    color: "var(--syn-keyword)",
  },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--syn-string)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--syn-number)" },
  {
    tag: [t.comment, t.lineComment, t.blockComment],
    color: "var(--syn-comment)",
    fontStyle: "italic",
  },
  { tag: [t.tagName], color: "var(--syn-tag)" },
  { tag: [t.attributeName], color: "var(--syn-attr)" },
  { tag: [t.attributeValue], color: "var(--syn-string)" },
  { tag: [t.propertyName, t.definition(t.propertyName)], color: "var(--syn-prop)" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "var(--syn-func)" },
  { tag: [t.typeName, t.className, t.namespace], color: "var(--syn-type)" },
  { tag: [t.definition(t.variableName)], color: "var(--syn-def)" },
  { tag: [t.operator, t.punctuation, t.bracket, t.angleBracket], color: "var(--syn-punct)" },
  { tag: [t.meta, t.processingInstruction], color: "var(--syn-comment)" },
  { tag: t.heading1, color: "var(--syn-heading)", fontWeight: "700", fontSize: "1.25em" },
  { tag: t.heading2, color: "var(--syn-heading)", fontWeight: "700", fontSize: "1.12em" },
  {
    tag: [t.heading3, t.heading4, t.heading5, t.heading6],
    color: "var(--syn-heading)",
    fontWeight: "700",
  },
  { tag: t.strong, fontWeight: "700", color: "var(--syn-strong)" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through" },
  { tag: [t.link, t.url], color: "var(--syn-link)", textDecoration: "underline" },
  { tag: t.quote, color: "var(--syn-quote)" },
  { tag: t.monospace, color: "var(--syn-code)" },
  { tag: [t.list, t.contentSeparator], color: "var(--syn-keyword)" },
  { tag: t.invalid, color: "var(--danger)" },
]);

const baseTheme = EditorView.theme({
  "&": { height: "100%", color: "var(--text)", backgroundColor: "var(--bg)" },
  ".cm-scroller": {
    fontFamily: "var(--font-code)",
    fontSize: "var(--code-size)",
    lineHeight: "1.6",
  },
  ".cm-content": { caretColor: "var(--accent)", padding: "12px 0 40vh" },
  ".cm-cursor": { borderLeftColor: "var(--accent)", borderLeftWidth: "2px" },
  ".cm-gutters": { backgroundColor: "var(--bg)", color: "var(--faint)", border: "none" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 10px 0 14px" },
  ".cm-activeLine": { backgroundColor: "var(--active-line)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--text)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": {
    backgroundColor: "var(--selection) !important",
  },
  ".cm-selectionMatch": { backgroundColor: "var(--match)" },
  ".cm-searchMatch": { backgroundColor: "var(--match)", outline: "1px solid var(--accent)" },
  ".cm-searchMatch-selected": { backgroundColor: "var(--accent-soft)" },
  "&.cm-focused .cm-matchingBracket": { backgroundColor: "var(--match)", outline: "none" },
  ".cm-foldGutter span": { color: "var(--muted)", padding: "0 3px", cursor: "pointer" },
  ".cm-foldGutter span:hover": { color: "var(--accent)" },
  ".cm-highlightSpace": {
    backgroundImage: "radial-gradient(circle at 50% 55%, var(--faint) 13%, transparent 15%)",
  },
  ".cm-highlightTab": { opacity: "0.55" },
  ".cm-trailingSpace": { backgroundColor: "var(--danger-soft)" },
  ".cm-panels": { backgroundColor: "var(--bg)", color: "var(--text)" },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--line)" },
  // 찾기·바꾸기 줄의 기본 색은 밝은 테마로 고정되어 있어 어두운 테마에서 버튼 글자가 안 보인다
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--hover)",
    border: "1px solid var(--line)",
    borderRadius: "4px",
    color: "var(--text)",
  },
  ".cm-button:hover, .cm-button:active": {
    backgroundImage: "none",
    backgroundColor: "var(--selected-row)",
  },
  ".cm-textfield": {
    backgroundColor: "var(--bg)",
    border: "1px solid var(--line)",
    borderRadius: "4px",
    color: "var(--text)",
  },
  ".cm-textfield:focus": { outline: "none", borderColor: "var(--accent)" },
  ".cm-tooltip": { backgroundColor: "var(--float)", border: "1px solid var(--line)" },
});

// 찾기·바꾸기 창의 글자를 한국어로
const KOREAN_PHRASES = EditorState.phrases.of({
  Find: "찾을 내용",
  Replace: "바꿀 내용",
  next: "다음",
  previous: "이전",
  all: "모두 선택",
  "match case": "대소문자 구분",
  regexp: "정규식",
  "by word": "단어 단위",
  replace: "바꾸기",
  "replace all": "모두 바꾸기",
  close: "닫기",
  "Go to line": "줄 번호로 이동",
  go: "이동",
  "Folded lines": "접힌 줄",
  "Unfolded lines": "펼친 줄",
  "Fold line": "줄 접기",
  "Unfold line": "줄 펼치기",
});

/* ── 짝 태그 함께 고치기: <div>의 이름을 고치면 </div>도 같이 바뀐다(HTML) ── */

function tagNameAt(tree, from, to) {
  for (const side of [-1, 1]) {
    const node = tree.resolveInner(from, side);
    if (node.name === "TagName" && node.from <= from && to <= node.to) return node;
  }
  return null;
}

function partnerTagName(name) {
  const tag = name.parent;
  const element = tag?.parent;
  if (element?.name !== "Element") return null;
  const partner =
    tag.name === "OpenTag"
      ? element.lastChild
      : tag.name === "CloseTag"
        ? element.firstChild
        : null;
  if (!partner || partner === tag || !/^(OpenTag|CloseTag)$/.test(partner.name)) return null;
  return partner.getChild("TagName");
}

const linkedTagEditing = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || !(tr.isUserEvent("input") || tr.isUserEvent("delete"))) return tr;

  const changes = [];
  tr.changes.iterChanges((from, to, _fromB, _toB, inserted) =>
    changes.push({ from, to, inserted }),
  );
  if (changes.length !== 1) return tr;

  const { from, to, inserted } = changes[0];
  const doc = tr.startState.doc;
  const name = tagNameAt(syntaxTree(tr.startState), from, to);
  const partner = name && partnerTagName(name);
  if (!partner || doc.sliceString(name.from, name.to) !== doc.sliceString(partner.from, partner.to))
    return tr;

  const start = partner.from + (from - name.from);
  return [tr, { changes: { from: start, to: start + (to - from), insert: inserted } }];
});

/* ── 보기 설정 칸(Compartment): 설정이 바뀌면 이 칸만 갈아 끼운다 ── */

const slots = {
  language: new Compartment(),
  wrap: new Compartment(),
  whitespace: new Compartment(),
  guides: new Compartment(),
  indent: new Compartment(),
};

function globalSlotValues() {
  return {
    wrap: settings.wrap ? EditorView.lineWrapping : [],
    whitespace: settings.whitespace ? [highlightWhitespace(), highlightTrailingWhitespace()] : [],
    guides: settings.guides
      ? indentationMarkers({
          colors: {
            light: "var(--guide)",
            dark: "var(--guide)",
            activeLight: "var(--guide-on)",
            activeDark: "var(--guide-on)",
          },
        })
      : [],
  };
}

export function indentExtension(unit) {
  const size = unit === "tab" ? 4 : unit;
  return [indentUnit.of(unit === "tab" ? "\t" : " ".repeat(size)), EditorState.tabSize.of(size)];
}

/** 들여쓰기 단위 짐작: 탭 줄이 더 많으면 탭, 가장 작은 공백 들여쓰기가 4면 4칸, 아니면 2칸. */
export function detectIndent(text) {
  const lines = text.split("\n", 2000);
  let tabLines = 0;
  let spaceLines = 0;
  let smallest = Infinity;

  for (const line of lines) {
    if (line.startsWith("\t")) tabLines++;
    const spaces = line.match(/^ +(?=\S)/)?.[0].length;
    if (spaces) {
      spaceLines++;
      smallest = Math.min(smallest, spaces);
    }
  }
  if (tabLines > spaceLines) return "tab";
  return smallest === 4 ? 4 : 2;
}

/* ── 언어 ── */

const EXTRA_NAMES = {
  ps1: "PowerShell",
  psm1: "PowerShell",
  bat: null,
  cmd: null,
  log: null,
  txt: null,
};

export function findLanguage(fileName) {
  const ext = fileName.split(".").pop().toLowerCase();
  if (ext in EXTRA_NAMES && EXTRA_NAMES[ext] === null) return null;
  if (EXTRA_NAMES[ext]) return LanguageDescription.matchLanguageName(languages, EXTRA_NAMES[ext]);
  return LanguageDescription.matchFilename(languages, fileName);
}

/** 문서 종류를 정하는 이름. 파일 이름은 두고 보기 종류만 바꿨으면(typeExt) 그 종류를 따른다 */
export const typeName = (doc) => (doc.typeExt ? `종류.${doc.typeExt}` : doc.name);

export async function languageSupport(doc) {
  if (doc.kind === "markdown")
    return markdown({ base: markdownLanguage, codeLanguages: languages });
  const description = findLanguage(typeName(doc));
  return description ? await description.load() : [];
}

/* ── 편집기 ── */

/** 문서 칸마다 하나씩 띄운 편집기와, 그중 마지막에 누른 것 */
const views = new Set();
let view = null;
let updateHandler = () => {};
/** 같은 문서를 두 칸에서 볼 때, 되돌리기 기록을 가진 편집기를 알려 주는 쪽(docs.js) */
let historyOwner = (asked) => asked;

export function setEditorHandlers({ onUpdate, ownerOf }) {
  updateHandler = onUpdate;
  historyOwner = ownerOf;
}

const withHistory = (command) => (asked) => {
  const owner = historyOwner(asked);
  const done = command(owner);
  if (done && owner !== asked) {
    asked.dispatch({ selection: owner.state.selection, scrollIntoView: true });
  }
  return done;
};
export const undo = withHistory(undoIn);
export const redo = withHistory(redoIn);

/** extra: 더 붙일 확장(작업실 실시간 보기의 읽기 전용·바뀐 줄 표시 등) */
export function createState(text, doc, extra = []) {
  return EditorState.create({ doc: text, extensions: [extensionsFor(doc), extra] });
}

/** 되돌리기 기록까지 담은 꾸러미. 탭을 다른 창으로 옮길 때 쓴다 */
export const saveHistory = (state) => state.toJSON({ history: historyField });

/** 글이 그대로일 때만 기록을 살린다 */
export function restoreHistory(doc, saved) {
  if (saved.doc !== doc.state.doc.toString()) return doc.state;
  return EditorState.fromJSON(saved, { extensions: extensionsFor(doc) }, { history: historyField });
}

function extensionsFor(doc) {
  const values = globalSlotValues();
  return [
    lineNumbers(),
    highlightActiveLineGutter(),
    highlightSpecialChars(),
    history(),
    foldGutter({ openText: "▾", closedText: "▸" }),
    drawSelection(),
    dropCursor(),
    EditorState.allowMultipleSelections.of(true),
    indentOnInput(),
    syntaxHighlighting(highlight),
    bracketMatching(),
    closeBrackets(),
    rectangularSelection(),
    crosshairCursor(),
    highlightActiveLine(),
    highlightSelectionMatches(),
    search({ top: true }),
    KOREAN_PHRASES,
    baseTheme,
    linkedTagEditing,
    keymap.of([
      { key: "Mod-z", run: undo, preventDefault: true },
      { key: "Mod-y", run: redo, preventDefault: true },
      { key: "Mod-Shift-z", run: redo, preventDefault: true },
      ...closeBracketsKeymap,
      ...defaultKeymap,
      ...searchKeymap,
      ...historyKeymap,
      ...foldKeymap,
      indentWithTab,
    ]),
    slots.language.of([]),
    slots.wrap.of(values.wrap),
    slots.whitespace.of(values.whitespace),
    slots.guides.of(values.guides),
    slots.indent.of(indentExtension(doc.indent)),
    EditorView.updateListener.of((update) => updateHandler(update)),
  ];
}

export function mountEditor(parent) {
  const mounted = new EditorView({ parent, state: EditorState.create({ doc: "" }) });
  views.add(mounted);
  view ||= mounted;
  return mounted;
}

export function unmountEditor(mounted) {
  views.delete(mounted);
  mounted.destroy();
}

export function focusView(next) {
  view = next;
}

/** 마지막에 누른 칸의 편집기 */
export function getView() {
  return view;
}

/**
 * 문서를 편집기에 올린다. 언어는 처음 한 번만 불러온다.
 * viewsNow: 언어를 다 불러왔을 때 이 문서를 보이고 있는 편집기들
 */
export async function showDoc(doc, target, viewsNow) {
  target.setState(doc.state);
  applySlots(target);
  if (doc.languageLoaded) return;

  doc.languageLoaded = true;
  let support;
  try {
    support = await languageSupport(doc);
  } catch {
    // 언어 조각을 못 불러오면 다음에 이 문서를 볼 때 다시 불러온다
    doc.languageLoaded = false;
    return;
  }
  const effects = slots.language.reconfigure(support);
  const shown = viewsNow();
  for (const item of shown) item.dispatch({ effects });
  if (!shown.length) doc.state = doc.state.update({ effects }).state;
}

export const applyGlobalSlots = () => views.forEach(applySlots);

function applySlots(target) {
  const values = globalSlotValues();
  target.dispatch({
    effects: [
      slots.wrap.reconfigure(values.wrap),
      slots.whitespace.reconfigure(values.whitespace),
      slots.guides.reconfigure(values.guides),
    ],
  });
}

export const indentEffect = (unit) => slots.indent.reconfigure(indentExtension(unit));

export function replaceAll(text, userEvent = "input.format") {
  const line = view.state.doc.lineAt(view.state.selection.main.head).number;
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: text },
    userEvent,
  });
  const target = view.state.doc.line(Math.min(line, view.state.doc.lines));
  view.dispatch({ selection: { anchor: target.from }, scrollIntoView: true });
}

export function goToLine(lineNumber, target = view) {
  const line = target.state.doc.line(Math.max(1, Math.min(lineNumber, target.state.doc.lines)));
  target.dispatch({
    selection: { anchor: line.from },
    effects: EditorView.scrollIntoView(line.from, { y: "start", yMargin: 60 }),
  });
  target.focus();
}
