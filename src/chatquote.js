// 코단스 — 세션 사이로 넘기는 메시지: 입력창에 붙는 조각, 보낼 글에 싣고 다시 가려내는 모양 (2026-12-30)
import { el, dialog } from "./ui.js";

const SPEAKER = { me: "사용자" };
const PASSED = /\n*<전달된-메시지 출처="([^"\n]*)">\n([\s\S]*?)\n<\/전달된-메시지>/g;

/** 입력창에 붙는 조각. 첨부와 같은 자리에 놓이고, 보낼 때 글 뒤에 실린다 */
export const quoteFile = (from, text) => ({
  kind: "quote",
  name: from,
  text,
  path: "",
  state: "ready",
});

/** 메시지들을 말한 사람과 함께 한 글로. 한 건뿐이면 이름 없이 본문만 */
export function joinMessages(messages, agentLabel) {
  if (messages.length === 1) return messages[0].text;
  return messages.map(({ role, text }) => `[${SPEAKER[role] || agentLabel}]\n${text}`).join("\n\n");
}

/** 쓴 글 뒤에 넘길 메시지를 싣는다. 세션 제목이 첫 줄로 지어지므로 쓴 글이 앞에 온다 */
export function withQuotes(text, quotes) {
  if (!quotes.length) return text;
  const lead = text.trim() ? text : `${quotes[0].name} 전달`;
  const packed = quotes.map(({ name, text: body }) => {
    const from = name.replace(/["\n]/g, " ");
    const safe = body.replaceAll("</전달된-메시지>", "< /전달된-메시지>");
    return `<전달된-메시지 출처="${from}">\n${safe}\n</전달된-메시지>`;
  });
  return [lead, ...packed].join("\n\n");
}

/** 보낸 글에서 쓴 글과 넘긴 메시지를 가른다: { text, quotes: [{ name, text }] } */
export function splitQuotes(text) {
  const quotes = [...text.matchAll(PASSED)].map(([, name, body]) => ({ name, text: body }));
  return { text: quotes.length ? text.replace(PASSED, "").trimEnd() : text, quotes };
}

export const showQuote = ({ name, text }) =>
  dialog({
    title: name,
    body: el("pre.cv-quote-text", {}, text),
    buttons: [{ label: "닫기", value: null }],
  });
