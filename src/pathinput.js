// 코단스 — 검색칸에 넣은 경로 읽기: 통합검색과 탐색기 검색칸이 함께 쓴다 (2026-12-24)
import { joinPath } from "./api.js";
import { IS_ANDROID } from "./platform.js";

export const isGithubAddress = (text) =>
  /^(https?:\/\/)?(www\.)?github\.com\/[^/\s]+\/[^/\s]+/i.test(text);

export const looksLikePath = (text) => /[\\/]|^[a-zA-Z]:|^~|^file:/i.test(text.trim());

function normalize(text, home) {
  let value = text;
  if (/^file:\/\//i.test(value)) {
    value = decodeURI(value.replace(IS_ANDROID ? /^file:\/\//i : /^file:\/\/\/?/i, ""));
  }
  if (!IS_ANDROID) value = value.replace(/^\/([a-zA-Z])\//, "$1:/");
  if (/^~[\\/]/.test(value) && home) value = joinPath(home, value.slice(2));

  const lineMatch = value.match(/:(\d+)(?::\d+)?$/);
  if (lineMatch) value = value.slice(0, lineMatch.index);
  if (!IS_ANDROID) value = value.replace(/\//g, "\\");
  if (/^[a-zA-Z]:$/.test(value)) value += "\\";

  return {
    path: value,
    line: lineMatch ? Number(lineMatch[1]) : null,
    absolute: IS_ANDROID
      ? value.startsWith("/")
      : /^[a-zA-Z]:\\/.test(value) || value.startsWith("\\\\"),
  };
}

/**
 * 에이전트·탐색기·터미널에서 복사한 여러 모양의 경로를 다듬는다. PC는 윈도우 경로로 바꾼다.
 * "D:/a/b.md", 'D:\a\b.md', file:///D:/a, /d/a/b.md(깃 배시), ~/a, b.md:42(줄 번호)
 * 「견적(최종)」처럼 괄호로 끝나는 이름이 있어, 그대로 읽은 것을 먼저 주고 끝의 문장부호를 뗀 것을 다음에 준다
 */
export function readPathInput(text, home) {
  const exact = text.trim().replace(/^["'`<]+|["'`>]+$/g, "");
  const trimmed = exact.replace(/^\(+|[),.]+$/g, "");
  return [...new Set([exact, trimmed])].filter(Boolean).map((value) => normalize(value, home));
}
