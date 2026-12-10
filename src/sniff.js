// 코단스 — 붙여 넣은 글의 종류 알아보기: 저장 안 한 새 문서에 통째로 붙여 넣으면 HTML·코드 등으로 바꿔 보여 준다 (2026-12-07)
import hljs from "highlight.js/lib/common";

// highlight.js가 알아본 언어 → 문서 끝(확장자). 마크다운으로 보이면 그대로 둔다
const AUTO_EXT = {
  python: "py",
  javascript: "js",
  typescript: "ts",
  sql: "sql",
  css: "css",
  scss: "scss",
  yaml: "yaml",
  bash: "sh",
  java: "java",
  csharp: "cs",
  cpp: "cpp",
  go: "go",
  rust: "rs",
  php: "php",
  kotlin: "kt",
  ruby: "rb",
  xml: "xml",
  powershell: "ps1",
  markdown: null,
};

const PYTHON = /^(def \w+\(.*\):|class \w+.*:$|from [\w.]+ import |import [\w.]+$|if __name__)/m;
const SQL =
  /^\s*(select\s[\s\S]+\sfrom\s|insert\s+into|update\s+\w+\s+set|delete\s+from|create\s+(table|view|index)|alter\s+table)/i;
const HTML_TAGS = /<(html|head|body|div|section|main|header|nav|script|style|table|p|span)[\s>]/i;

/** 알아보면 확장자("html", "py" …), 모르겠거나 마크다운이면 null */
export function guessType(text) {
  const head = text.trimStart().slice(0, 4000);
  if (/^(<!doctype html|<html[\s>])/i.test(head)) return "html";
  if (/^(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(head)) return "svg";
  if (/^[[{]/.test(head)) {
    try {
      JSON.parse(text);
      return "json";
    } catch {
      // JSON처럼 시작해도 아니면 아래에서 다시 본다
    }
  }
  if (head.startsWith("<") && HTML_TAGS.test(head)) return "html";
  // 코드 울타리(```)가 있으면 코드를 담은 마크다운이다
  if (/^```/m.test(head)) return null;
  if (PYTHON.test(head)) return "py";
  if (SQL.test(head)) return "sql";

  // 짧은 글은 점수가 낮게 나온다. 2등과 확실히 차이 날 때만 믿는다
  const result = hljs.highlightAuto(text.slice(0, 20_000), Object.keys(AUTO_EXT));
  const second = result.secondBest?.relevance ?? 0;
  if (result.relevance < 5 || result.relevance <= second) return null;
  return AUTO_EXT[result.language] ?? null;
}
