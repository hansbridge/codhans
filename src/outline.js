// 코단스 — 목차: 문서의 장 제목 모음, 장 이동 칸(Ctrl+Shift+O), 제목만 보기·모두 펴기 (2026-12-05)
import { foldEffect, unfoldAll } from "@codemirror/language";
import { extname } from "./api.js";
import { isViewOnly } from "./kinds.js";
import { getView, goToLine } from "./editor.js";
import { active, docText } from "./docs.js";
import { scrollFrameToHeading, scrollPreviewToLine, setHeadingsOnly } from "./preview.js";
import { el, iconButton, setChildren } from "./ui.js";

const host = document.getElementById("outline");

/* ── 장 제목 찾기: 마크다운 # 제목, HTML h1~h6, 코드는 함수·구획 주석, 글자 문서는 번호 줄 ── */

const CODE_RULES = {
  script: [
    /^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([\w$]+)/,
    /^(\s*)(?:export\s+)?(?:default\s+)?class\s+([\w$]+)/,
    /^(\s*)(?:export\s+)?(?:const|let)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:function|\([^)]*\)\s*=>|[\w$]+\s*=>)/,
  ],
  python: [/^(\s*)(?:async\s+)?def\s+(\w+)/, /^(\s*)class\s+(\w+)/],
  rust: [
    /^(\s*)(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait|mod|impl)\s+([^\s({<]+)/,
  ],
  powershell: [/^(\s*)function\s+([\w-]+)/i],
};

const RULE_BY_EXT = {
  js: "script",
  mjs: "script",
  cjs: "script",
  jsx: "script",
  ts: "script",
  tsx: "script",
  vue: "script",
  py: "python",
  rs: "rust",
  ps1: "powershell",
  psm1: "powershell",
};

// 「/* ── 구획 ── */」「// ── 구획 ──」「# ── 구획 ──」처럼 줄을 그어 나눈 주석
const SECTION_COMMENT =
  /^\s*(?:\/\*|\/\/|#|<!--)\s*[─━=-]{2,}\s*(.+?)\s*[─━=-]*\s*(?:\*\/|-->)?\s*$/;
const TEXT_NUMBER = /^\s*((?:제\s*)?\d+(?:\.\d+)*\s*(?:[.)장절조]|(?=\s))|[가-하][.)])\s+\S/;

function markdownHeadings(lines) {
  const found = [];
  let fence = null;
  let start = 0;
  if (lines[0] === "---") start = lines.indexOf("---", 1) + 1;

  for (let index = start; index < lines.length; index++) {
    const line = lines[index];
    const marker = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1][0];
      else if (marker[1][0] === fence) fence = null;
      continue;
    }
    const heading = !fence && line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) found.push({ level: heading[1].length, title: heading[2], line: index + 1 });
  }
  return found;
}

function htmlHeadings(text) {
  const found = [];
  for (const match of text.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)) {
    const title = match[2]
      .replace(/<[^>]+>/g, "")
      .replace(/\s+/g, " ")
      .trim();
    const line = text.slice(0, match.index).split("\n").length;
    if (title) found.push({ level: Number(match[1]), title, line });
  }
  return found;
}

function codeHeadings(lines, rules) {
  const found = [];
  lines.forEach((line, index) => {
    const section = line.match(SECTION_COMMENT);
    if (section) {
      found.push({ level: 1, title: section[1], line: index + 1 });
      return;
    }
    for (const rule of rules) {
      const match = line.match(rule);
      if (match) {
        found.push({ level: match[1].length ? 3 : 2, title: match[2], line: index + 1 });
        return;
      }
    }
  });
  return found;
}

function textHeadings(lines) {
  const found = [];
  lines.forEach((line, index) => {
    const match = line.match(TEXT_NUMBER);
    if (match) {
      const depth = (match[1].match(/\./g) || []).length;
      found.push({ level: Math.min(3, depth + 1), title: line.trim(), line: index + 1 });
    }
  });
  return found;
}

export function headingsOf(doc) {
  if (!doc || isViewOnly(doc)) return [];
  const text = docText(doc);
  if (text.length > 3_000_000) return [];
  const lines = text.split("\n");

  if (doc.kind === "markdown") return markdownHeadings(lines);
  if (doc.kind === "html" || doc.kind === "svg") return htmlHeadings(text);
  if (doc.kind === "text") return textHeadings(lines);
  return codeHeadings(lines, CODE_RULES[RULE_BY_EXT[extname(doc.name)]] || []);
}

/* ── 이동 ── */

export function jumpTo(heading) {
  const framed = active?.kind === "html" || active?.kind === "svg";
  if (framed && active.mode !== "source") scrollFrameToHeading(frameTarget(heading));
  if (active?.mode !== "preview") goToLine(heading.line);
  else if (!framed) scrollPreviewToLine(heading.line);
}

/** 미리보기 페이지에서 같은 제목을 찾을 단서: 제목 글자, 같은 제목 중 몇 번째인지, 전체 순서 */
function frameTarget(heading) {
  const all = headingsOf(active);
  const index = all.findIndex((item) => item.line === heading.line && item.title === heading.title);
  const nth = all.slice(0, index).filter((item) => item.title === heading.title).length;
  return { title: heading.title, nth, index };
}

/** 「10」이면 10장(10. 10장 제10조)으로, 글자면 제목에 그 글자가 든 장으로 */
export function matchHeadings(headings, query) {
  const wanted = query.trim().toLowerCase();
  if (!wanted) return headings;
  if (/^[\d.]+$/.test(wanted)) {
    const number = new RegExp(`^(?:제\\s*)?${wanted.replace(/\./g, "\\.")}(?![\\d])`);
    return headings.filter((item) => number.test(item.title.replace(/^[#\s]+/, "")));
  }
  return headings.filter((item) => item.title.toLowerCase().includes(wanted));
}

/* ── 제목만 보기·모두 펴기: 원문 칸은 장마다 접고, 보기 칸은 제목만 남긴다 ── */

export function foldToHeadings() {
  const view = getView();
  const { doc } = view.state;
  const headings = headingsOf(active);
  const effects = headings
    .map((heading, index) => {
      const from = doc.line(heading.line).to;
      const nextLine = headings[index + 1]?.line ?? doc.lines + 1;
      const to = doc.line(nextLine - 1).to;
      return to > from ? foldEffect.of({ from, to }) : null;
    })
    .filter(Boolean);
  unfoldAll(view);
  if (effects.length) view.dispatch({ effects });
  setHeadingsOnly(active, true);
}

export function unfoldEverything() {
  unfoldAll(getView());
  setHeadingsOnly(active, false);
}

/* ── 목차 탭 ── */

let headings = [];
let refreshTimer = 0;

function currentIndex() {
  const view = getView();
  if (!view || active?.mode === "preview") return -1;
  // 장으로 옮기면 제목이 맨 위에서 조금 내려와 앉으므로(여백 60) 그 아래를 기준으로 본다
  const top = view.lineBlockAtHeight(view.scrollDOM.scrollTop + 72);
  const line = view.state.doc.lineAt(top.from).number;
  let index = -1;
  headings.forEach((item, position) => item.line <= line && (index = position));
  return index;
}

function markCurrent() {
  const index = currentIndex();
  host.querySelectorAll(".ol-item").forEach((node, position) => {
    node.classList.toggle("current", position === index);
  });
}

export function renderOutline() {
  if (host.hidden) return;
  headings = headingsOf(active);
  const base = Math.min(...headings.map((item) => item.level));

  const list = headings.length
    ? el(
        "div.ol-list",
        {},
        headings.map((item) =>
          el(
            "button.ol-item",
            {
              type: "button",
              title: `${item.line}줄`,
              style: `--depth:${item.level - base}`,
              dataset: { level: item.level - base },
              onclick: () => jumpTo(item),
            },
            item.title.replace(/\*\*|__|`/g, ""),
          ),
        ),
      )
    : el("p.ol-empty", {}, "이 문서에는 제목이 없어요");

  setChildren(
    host,
    el("div.ol-head", {}, [
      el("strong", {}, active?.name || ""),
      el("div.ol-tools", {}, [
        iconButton("foldAll", "제목만 보기 — 제목 아래 내용을 모두 접기", foldToHeadings),
        iconButton("unfoldAll", "모두 펴기", unfoldEverything),
      ]),
    ]),
    list,
  );
  markCurrent();
}

export function scheduleOutline() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(renderOutline, 300);
}

export function onEditorScroll() {
  if (!host.hidden && headings.length) markCurrent();
}

/* ── 장 이동 칸(Ctrl+Shift+O): 문서 칸 위에 잠깐 뜨는 작은 칸 ── */

let jumpBox = null;

function closeJump() {
  jumpBox?.remove();
  jumpBox = null;
}

export function openJump() {
  if (jumpBox) return jumpBox.querySelector("input").select();
  const all = headingsOf(active);
  let shown = all;
  let picked = 0;

  const input = el("input.field", {
    placeholder: all.length ? "번호나 제목 — 예: 10, 적용 범위" : "이 문서에는 제목이 없어요",
    spellcheck: false,
  });
  const list = el("div.jump-list");

  const paint = () => {
    setChildren(
      list,
      ...shown.slice(0, 200).map((item, index) =>
        el(
          `button.jump-item${index === picked ? ".on" : ""}`,
          {
            type: "button",
            style: `--depth:${item.level - 1}`,
            onmousedown: (event) => event.preventDefault(),
            onclick: () => go(item),
          },
          [el("span", {}, item.title.replace(/\*\*|__|`/g, "")), el("small", {}, `${item.line}`)],
        ),
      ),
    );
    list.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  };

  const go = (item) => {
    closeJump();
    if (item) jumpTo(item);
  };

  input.addEventListener("input", () => {
    shown = matchHeadings(all, input.value);
    picked = 0;
    paint();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      picked = Math.max(0, Math.min(shown.length - 1, picked + step));
      paint();
    } else if (event.key === "Enter") {
      event.preventDefault();
      go(shown[picked]);
    } else if (event.key === "Escape") {
      event.stopPropagation();
      closeJump();
      getView().focus();
    }
  });
  input.addEventListener("blur", () => setTimeout(closeJump, 0));

  jumpBox = el("div.jump-box", {}, [input, list]);
  document.getElementById("docarea").append(jumpBox);
  paint();
  input.focus();
}

/** 원문 칸이 스크롤되면 목차의 「지금 읽는 장」 표시를 옮긴다 */
export function watchEditor(view) {
  view.scrollDOM.addEventListener("scroll", onEditorScroll, { passive: true });
}
