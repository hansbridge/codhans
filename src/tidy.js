// 코단스 — 공백·줄바꿈·들여쓰기 정리, 자동 맞춤(Prettier), 정리 가이드(문제 개수 세기) (2026-12-04)
import { indentRange } from "@codemirror/language";
import { undo } from "@codemirror/commands";
import { getView, replaceAll } from "./editor.js";
import { extname } from "./api.js";
import { toast } from "./ui.js";

/* ── 줄 단위 정리 ── */

const lineFixers = {
  trailing: (text) => text.replace(/[ \t]+$/gm, ""),
  blankLines: (text) =>
    text
      .replace(/\n{3,}/g, "\n\n")
      .replace(/^\n+/, "")
      .replace(/\n*$/, "\n"),
  tabsToSpaces: (text, size) => text.replace(/^\t+/gm, (tabs) => " ".repeat(tabs.length * size)),
  spacesToTabs: (text, size) =>
    text.replace(new RegExp(`^(?: {${size}})+`, "gm"), (spaces) =>
      "\t".repeat(spaces.length / size),
    ),
  // 제목·코드 블록·표 앞뒤에 빈 줄 하나: 마크다운 덩어리가 붙어 보이지 않게 한다
  blockSpacing: (text) => {
    const lines = text.split("\n");
    const out = [];
    let inFence = false;
    const isBlockStart = (line) => /^(#{1,6}\s|```|~~~|\|)/.test(line);

    lines.forEach((line, index) => {
      const fence = /^(```|~~~)/.test(line);
      const previous = out[out.length - 1];
      const startsBlock =
        !inFence && isBlockStart(line) && !(line.startsWith("|") && previous?.startsWith("|"));
      if (startsBlock && previous !== undefined && previous.trim() !== "") out.push("");
      out.push(line);

      if (fence) inFence = !inFence;
      const next = lines[index + 1];
      const endsBlock =
        (!inFence && fence) ||
        (/^#{1,6}\s/.test(line) && !inFence) ||
        (line.startsWith("|") && !next?.startsWith("|"));
      if (endsBlock && next !== undefined && next.trim() !== "") out.push("");
    });
    return out.join("\n");
  },
};

function applyFix(name, doc) {
  const view = getView();
  const before = view.state.doc.toString();
  const size = doc.indent === "tab" ? 4 : doc.indent;
  const after = lineFixers[name](before, size);
  if (after === before) {
    toast("변경할 곳이 없어요");
    return;
  }
  replaceAll(after);
  toast(`${countChangedLines(before, after)}줄을 정리했어요`, {
    action: () => undoLast(),
    actionLabel: "실행 취소",
  });
}

function undoLast() {
  undo(getView());
}

export const TIDY_ITEMS = [
  { id: "trailing", label: "줄 끝 공백 지우기", run: (doc) => applyFix("trailing", doc) },
  { id: "blankLines", label: "연속 빈 줄을 하나로", run: (doc) => applyFix("blankLines", doc) },
  {
    id: "blockSpacing",
    label: "제목·표·코드 앞뒤 빈 줄 맞추기",
    kinds: ["markdown", "text"],
    run: (doc) => applyFix("blockSpacing", doc),
  },
  { id: "tabsToSpaces", label: "들여쓰기 탭 → 공백", run: (doc) => applyFix("tabsToSpaces", doc) },
  { id: "spacesToTabs", label: "들여쓰기 공백 → 탭", run: (doc) => applyFix("spacesToTabs", doc) },
  { id: "reindent", label: "들여쓰기 다시 계산", run: () => reindent() },
];

function reindent() {
  const view = getView();
  const changes = indentRange(view.state, 0, view.state.doc.length);
  if (changes.empty) {
    toast("이 형식은 들여쓰기 규칙이 없거나 이미 맞아요");
    return;
  }
  view.dispatch({ changes, userEvent: "input.indent" });
  toast("들여쓰기를 다시 맞췄어요");
}

function countChangedLines(before, after) {
  const pool = new Map();
  for (const line of before.split("\n")) pool.set(line, (pool.get(line) || 0) + 1);

  let changed = 0;
  for (const line of after.split("\n")) {
    const left = pool.get(line);
    if (left) pool.set(line, left - 1);
    else changed++;
  }
  return changed;
}

/* ── 자동 맞춤: 형식별 정식 규칙(Prettier)으로 줄바꿈·들여쓰기·공백을 한 번에 맞춘다 ── */

const PARSERS = {
  md: "markdown",
  markdown: "markdown",
  html: "html",
  htm: "html",
  vue: "vue",
  css: "css",
  scss: "scss",
  less: "less",
  js: "babel",
  mjs: "babel",
  cjs: "babel",
  jsx: "babel",
  ts: "typescript",
  tsx: "typescript",
  json: "json",
  jsonc: "json",
  yml: "yaml",
  yaml: "yaml",
};

async function loadPrettier() {
  const [prettier, ...plugins] = await Promise.all([
    import("prettier/standalone"),
    import("prettier/plugins/markdown"),
    import("prettier/plugins/html"),
    import("prettier/plugins/postcss"),
    import("prettier/plugins/babel"),
    import("prettier/plugins/estree"),
    import("prettier/plugins/typescript"),
    import("prettier/plugins/yaml"),
  ]);
  return { prettier, plugins };
}

export function formatParser(doc) {
  return PARSERS[extname(doc.name)] || null;
}

/** 자동 맞춤. 정식 규칙이 없는 형식은 줄 끝 공백·빈 줄·들여쓰기만 정리한다. */
export async function autoFormat(doc, { quiet = false } = {}) {
  const view = getView();
  const before = view.state.doc.toString();
  const parser = formatParser(doc);
  let after;

  if (parser) {
    try {
      const { prettier, plugins } = await loadPrettier();
      after = await prettier.format(before, {
        parser,
        plugins,
        printWidth: 100,
        tabWidth: doc.indent === "tab" ? 4 : doc.indent,
        useTabs: doc.indent === "tab",
        proseWrap: "preserve",
        endOfLine: "lf",
      });
    } catch (error) {
      const line = error.loc?.start?.line;
      toast(
        line
          ? `${line}번째 줄 문법이 맞지 않아 서식을 지정하지 못했어요`
          : `서식을 지정하지 못했어요 — ${error.message}`,
        {
          tone: "danger",
          duration: 6000,
        },
      );
      return false;
    }
  } else {
    after = lineFixers.blankLines(lineFixers.trailing(before));
  }

  if (after === before) {
    if (!quiet) toast("이미 맞춰져 있어요");
    return true;
  }
  replaceAll(after);
  if (!parser) reindentQuietly();
  if (!quiet) {
    toast(`${countChangedLines(before, after)}줄의 서식을 지정했어요`, {
      action: () => undoLast(),
      actionLabel: "실행 취소",
    });
  }
  return true;
}

function reindentQuietly() {
  const view = getView();
  const changes = indentRange(view.state, 0, view.state.doc.length);
  if (!changes.empty) view.dispatch({ changes, userEvent: "input.indent" });
}

/* ── 정리 가이드: 지금 문서에서 손볼 곳을 센다 ── */

export function inspect(text, indent) {
  const trailing = (text.match(/[ \t]+$/gm) || []).length;
  const extraBlank = (text.match(/\n{3,}/g) || []).length;
  const tabIndented = (text.match(/^\t/gm) || []).length;
  const spaceIndented = (text.match(/^ +\S/gm) || []).length;
  const mixedIndent = tabIndented && spaceIndented ? Math.min(tabIndented, spaceIndented) : 0;
  const issues = [];

  if (trailing) issues.push({ label: `줄 끝 공백 ${trailing}곳`, fix: "trailing" });
  if (extraBlank) issues.push({ label: `연속 빈 줄 ${extraBlank}곳`, fix: "blankLines" });
  if (mixedIndent) {
    issues.push({
      label: `탭·공백 섞인 들여쓰기 ${mixedIndent}줄`,
      fix: indent === "tab" ? "spacesToTabs" : "tabsToSpaces",
    });
  }
  return issues;
}

export function runFix(fix, doc) {
  applyFix(fix, doc);
}
