// 코단스 — 서식 동작(마크다운·HTML 퀵버튼)과 마크다운·HTML 족보 자료 (2026-12-04)
import { EditorSelection } from "@codemirror/state";
import { indentUnit } from "@codemirror/language";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { dirname, relativePath } from "./api.js";

/* ── 기본 동작 ── */

/** 선택 글자를 앞뒤 기호로 감싼다. 이미 감싸져 있으면 벗긴다. */
function wrap(before, after = before, placeholder = "") {
  return (view) => {
    const { state } = view;
    const transaction = state.changeByRange((range) => {
      const text = state.sliceDoc(range.from, range.to);
      const outerBefore = state.sliceDoc(range.from - before.length, range.from);
      const outerAfter = state.sliceDoc(range.to, range.to + after.length);

      if (outerBefore === before && outerAfter === after) {
        return {
          changes: [
            { from: range.from - before.length, to: range.from },
            { from: range.to, to: range.to + after.length },
          ],
          range: EditorSelection.range(range.from - before.length, range.to - before.length),
        };
      }
      if (
        text.length >= before.length + after.length &&
        text.startsWith(before) &&
        text.endsWith(after)
      ) {
        const inner = text.slice(before.length, text.length - after.length);
        return {
          changes: { from: range.from, to: range.to, insert: inner },
          range: EditorSelection.range(range.from, range.from + inner.length),
        };
      }

      const body = text || placeholder;
      return {
        changes: { from: range.from, to: range.to, insert: before + body + after },
        range: EditorSelection.range(
          range.from + before.length,
          range.from + before.length + body.length,
        ),
      };
    });
    view.dispatch(state.update(transaction, { scrollIntoView: true, userEvent: "input" }));
    return true;
  };
}

/** 선택한 줄마다 앞머리를 바꾼다. 모든 줄이 이미 그 머리면 지운다. */
function linePrefix(makePrefix, pattern) {
  return (view) => {
    const { state } = view;
    const lines = [];
    for (const range of state.selection.ranges) {
      for (
        let number = state.doc.lineAt(range.from).number;
        number <= state.doc.lineAt(range.to).number;
        number++
      ) {
        const line = state.doc.line(number);
        if (!lines.some((item) => item.number === number)) lines.push(line);
      }
    }

    const prefixOf = (line) => (line.text.trimStart().match(pattern)?.[0] || "").trimEnd();
    const same = lines.every((line, index) => prefixOf(line) === makePrefix(index).trimEnd());
    const changes = lines.map((line, index) => {
      const indent = line.text.match(/^\s*/)[0];
      const existing = line.text.slice(indent.length).match(pattern)?.[0] || "";
      const from = line.from + indent.length;
      return { from, to: from + existing.length, insert: same ? "" : makePrefix(index) };
    });
    view.dispatch({ changes, scrollIntoView: true, userEvent: "input" });
    return true;
  };
}

const CURSOR = "‸";

/**
 * 독립된 덩어리를 넣고 CURSOR 자리에 커서를 둔다. 글이 있는 줄에서 누르면 그 줄 아래에 넣는다.
 * 바로 윗줄에 글이 붙어 있으면 빈 줄을 하나 띄운다(「글\n---」은 구분선이 아니라 제목이 된다).
 */
export function insertBlockText(view, template) {
  const { state } = view;
  const range = state.selection.main;
  const selected = state.sliceDoc(range.from, range.to);
  const line = state.doc.lineAt(range.from);
  const belowLine = !selected && line.text.trim() !== "";
  const previous = line.number > 1 ? state.doc.line(line.number - 1).text.trim() : "";
  const from = belowLine ? line.to : range.from;
  const lead = belowLine ? "\n\n" : previous && range.from === line.from ? "\n" : "";
  const filled = template.replace("{sel}", selected);
  const cursor = filled.indexOf(CURSOR);
  const body = filled.replace(CURSOR, "");

  view.dispatch({
    changes: { from, to: belowLine ? from : range.to, insert: lead + body + "\n" },
    selection: { anchor: from + lead.length + (cursor < 0 ? body.length : cursor) },
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

function insertBlock(template) {
  return (view) => insertBlockText(view, template);
}

/** 글 사이에 넣는다. CURSOR가 있으면 그 자리, 없으면 넣은 글 끝에 커서를 둔다. */
export function insertInlineText(view, template) {
  const range = view.state.selection.main;
  const filled = template.replace("{sel}", view.state.sliceDoc(range.from, range.to));
  const cursor = filled.indexOf(CURSOR);
  const body = filled.replace(CURSOR, "");
  view.dispatch({
    changes: { from: range.from, to: range.to, insert: body },
    selection: { anchor: range.from + (cursor < 0 ? body.length : cursor) },
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

function insertText(text) {
  return (view) => insertInlineText(view, text);
}

/**
 * 구역 태그로 감싼다. 선택한 줄이 있으면 그 줄들을 한 단계 들여 안에 넣고,
 * 없으면 빈 태그 쌍을 만들어 안쪽 줄에 커서를 둔다. 들여쓰기는 지금 줄을 따른다.
 */
function tagBlock(tag, attrs = "") {
  return (view) => {
    const { state } = view;
    const unit = state.facet(indentUnit);
    const range = state.selection.main;
    const first = state.doc.lineAt(range.from);
    const last = state.doc.lineAt(range.to);
    const base = first.text.match(/^\s*/)[0];
    const open = `${base}<${tag}${attrs}>`;
    const close = `${base}</${tag}>`;

    if (range.empty) {
      const blank = first.text.trim() === "";
      const from = blank ? first.from : first.to;
      const head = `${blank ? "" : "\n"}${open}\n${base}${unit}`;
      view.dispatch({
        changes: { from, to: blank ? first.to : from, insert: `${head}\n${close}` },
        selection: { anchor: from + head.length },
        scrollIntoView: true,
        userEvent: "input",
      });
      return true;
    }

    const inner = state
      .sliceDoc(first.from, last.to)
      .split("\n")
      .map((line) => (line.trim() ? unit + line : line))
      .join("\n");
    const insert = `${open}\n${inner}\n${close}`;
    view.dispatch({
      changes: { from: first.from, to: last.to, insert },
      selection: EditorSelection.range(first.from, first.from + insert.length),
      scrollIntoView: true,
      userEvent: "input",
    });
    return true;
  };
}

const HTML_SKELETON = `<!doctype html>
<html lang="ko">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>‸제목</title>
  <link rel="stylesheet" href="style.css">
</head>
<body>

</body>
</html>`;

const LIST_PREFIX = /^([-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/;
const HEADING_PREFIX = /^#{1,6}\s+/;
const QUOTE_PREFIX = /^>\s?/;

const heading = (level) => linePrefix(() => "#".repeat(level) + " ", HEADING_PREFIX);

async function pickImage(view, doc, asHtml) {
  const picked = await openDialog({
    filters: [{ name: "이미지", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg", "avif"] }],
  });
  const path = picked
    ? doc.path
      ? relativePath(dirname(doc.path), picked)
      : picked.replace(/\\/g, "/")
    : "경로";
  const range = view.state.selection.main;
  const alt = view.state.sliceDoc(range.from, range.to) || "설명";
  const text = asHtml ? `<img src="${path}" alt="${alt}">` : `![${alt}](${path})`;
  view.dispatch(view.state.replaceSelection(text));
  view.focus();
}

/* ── 퀵버튼 목록: 마크다운 문서와 HTML 문서에서 같은 버튼이 각자 맞는 문법을 넣는다 ── */

export const ACTIONS = [
  {
    id: "bold",
    label: "굵게",
    icon: "bold",
    key: "Ctrl+B",
    md: wrap("**"),
    html: wrap("<strong>", "</strong>"),
  },
  {
    id: "italic",
    label: "기울임",
    icon: "italic",
    key: "Ctrl+I",
    md: wrap("*"),
    html: wrap("<em>", "</em>"),
  },
  { id: "strike", label: "취소선", icon: "strike", md: wrap("~~"), html: wrap("<del>", "</del>") },
  {
    id: "underline",
    label: "밑줄",
    icon: "underline",
    md: wrap("<u>", "</u>"),
    html: wrap("<u>", "</u>"),
  },
  {
    id: "mark",
    label: "형광펜",
    icon: "mark",
    md: wrap("<mark>", "</mark>"),
    html: wrap("<mark>", "</mark>"),
  },
  { id: "h1", label: "제목 1", icon: "h1", md: heading(1), html: wrap("<h1>", "</h1>") },
  { id: "h2", label: "제목 2", icon: "h2", md: heading(2), html: wrap("<h2>", "</h2>") },
  { id: "h3", label: "제목 3", icon: "h3", md: heading(3), html: wrap("<h3>", "</h3>") },
  {
    id: "ul",
    label: "글머리 기호 목록",
    icon: "list",
    md: linePrefix(() => "- ", LIST_PREFIX),
    html: insertBlock("<ul>\n  <li>‸{sel}</li>\n</ul>"),
  },
  {
    id: "ol",
    label: "번호 목록",
    icon: "listOrdered",
    md: linePrefix((index) => `${index + 1}. `, LIST_PREFIX),
    html: insertBlock("<ol>\n  <li>‸{sel}</li>\n</ol>"),
  },
  {
    id: "task",
    label: "작업 목록",
    icon: "listChecks",
    md: linePrefix(() => "- [ ] ", LIST_PREFIX),
    html: insertText('<label><input type="checkbox"> </label>'),
  },
  {
    id: "quote",
    label: "인용",
    icon: "quote",
    md: linePrefix(() => "> ", QUOTE_PREFIX),
    html: wrap("<blockquote>", "</blockquote>"),
  },
  {
    id: "code",
    label: "인라인 코드",
    icon: "code",
    md: wrap("`"),
    html: wrap("<code>", "</code>"),
  },
  {
    id: "codeblock",
    label: "코드 블록",
    icon: "codeBlock",
    md: insertBlock("```‸\n{sel}\n```"),
    html: insertBlock("<pre><code>‸{sel}</code></pre>"),
  },
  {
    id: "link",
    label: "링크",
    icon: "link",
    key: "Ctrl+K",
    md: wrap("[", "](https://)", "텍스트"),
    html: wrap('<a href="">', "</a>", "텍스트"),
  },
  {
    id: "image",
    label: "이미지",
    icon: "image",
    md: (view, doc) => pickImage(view, doc, false),
    html: (view, doc) => pickImage(view, doc, true),
  },
  {
    id: "table",
    label: "표",
    icon: "table",
    md: insertBlock("| ‸항목 | 내용 | 비고 |\n| --- | --- | --- |\n|  |  |  |\n|  |  |  |"),
    html: insertBlock(
      "<table>\n  <thead>\n    <tr><th>‸항목</th><th>내용</th></tr>\n  </thead>\n  <tbody>\n    <tr><td></td><td></td></tr>\n  </tbody>\n</table>",
    ),
  },
  { id: "hr", label: "구분선", icon: "minus", md: insertBlock("---‸"), html: insertBlock("<hr>‸") },
  {
    id: "br",
    label: "줄 바꿈(<br>)",
    icon: "br",
    md: insertText("<br>"),
    html: insertText("<br>"),
  },
  {
    id: "footnote",
    label: "각주",
    icon: "footnote",
    md: insertText("[^1]"),
    html: wrap("<sup>", "</sup>"),
  },
  {
    id: "details",
    label: "접기 블록",
    icon: "details",
    md: insertBlock("<details>\n<summary>‸제목</summary>\n\n{sel}\n\n</details>"),
    html: insertBlock("<details>\n  <summary>‸제목</summary>\n  {sel}\n</details>"),
  },
  {
    id: "kbd",
    label: "키보드 키",
    icon: "kbd",
    md: wrap("<kbd>", "</kbd>"),
    html: wrap("<kbd>", "</kbd>"),
  },
  {
    id: "comment",
    label: "주석",
    icon: "comment",
    md: wrap("<!-- ", " -->"),
    html: wrap("<!-- ", " -->"),
  },
  {
    id: "mermaid",
    label: "다이어그램(mermaid)",
    icon: "diagram",
    md: insertBlock("```mermaid\nflowchart LR\n  A[시작‸] --> B[끝]\n```"),
  },

  /* HTML 전용: 위계를 만드는 구역 태그. 버튼에는 태그 이름을 그대로 쓴다 */
  { id: "skeleton", label: "HTML 기본 구조", tag: "<!>", html: insertBlock(HTML_SKELETON) },
  { id: "div", label: "div — 컨테이너", tag: "div", html: tagBlock("div") },
  { id: "section", label: "section — 주제 구역", tag: "section", html: tagBlock("section") },
  { id: "header", label: "header — 머리글", tag: "header", html: tagBlock("header") },
  { id: "nav", label: "nav — 탐색", tag: "nav", html: tagBlock("nav") },
  { id: "main", label: "main — 본문", tag: "main", html: tagBlock("main") },
  { id: "article", label: "article — 완결된 글", tag: "article", html: tagBlock("article") },
  { id: "aside", label: "aside — 사이드 콘텐츠", tag: "aside", html: tagBlock("aside") },
  { id: "footer", label: "footer — 바닥글", tag: "footer", html: tagBlock("footer") },
  { id: "p", label: "p — 문단", tag: "p", html: wrap("<p>", "</p>") },
  { id: "span", label: "span — 인라인 컨테이너", tag: "span", html: wrap("<span>", "</span>") },
  {
    id: "button",
    label: "button — 버튼",
    tag: "button",
    html: wrap('<button type="button">', "</button>", "버튼"),
  },
  { id: "form", label: "form — 양식", tag: "form", html: tagBlock("form", ' method="post"') },
  {
    id: "input",
    label: "input — 입력란",
    tag: "input",
    html: insertText('<input type="text" name="‸" placeholder="">'),
  },
  { id: "script", label: "script — 자바스크립트", tag: "script", html: tagBlock("script") },
  { id: "style", label: "style — CSS", tag: "style", html: tagBlock("style") },
];

export const DEFAULT_QUICK_HTML = [
  "div",
  "section",
  "header",
  "nav",
  "main",
  "footer",
  "h1",
  "h2",
  "p",
  "span",
  "link",
  "image",
  "ul",
  "button",
];

export const DEFAULT_QUICK = [
  "bold",
  "italic",
  "strike",
  "h1",
  "h2",
  "h3",
  "ul",
  "ol",
  "task",
  "quote",
  "code",
  "codeblock",
  "link",
  "table",
  "hr",
];

export function markupFlavor(doc) {
  if (doc.kind === "markdown" || doc.kind === "text") return "md";
  if (doc.kind === "html" || doc.kind === "svg") return "html";
  return null;
}

export function runAction(id, view, doc) {
  const action = ACTIONS.find((item) => item.id === id);
  const flavor = markupFlavor(doc);
  const handler = flavor && action?.[flavor];
  if (!handler) return false;
  handler(view, doc);
  view.focus();
  return true;
}
