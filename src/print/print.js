// 코단스 — 인쇄 시작: 문서를 받아 인쇄 창을 열고, 보내지 못한 인쇄를 다시 고르게 한다 (2026-12-24)
import { toast } from "../ui.js";
import { mayClose, onReopen } from "./card.js";
import { connectPdfSource, describe, refusal } from "./source.js";
import { openPrintWindow } from "./window.js";

onReopen(({ paper, carry }) => openPrintWindow(carry.source, { ...carry, paper }));

/** doc은 { path, name, kind, text, dirty, indent, mode, page }. text는 화면의 지금 내용 */
export function openPrint(doc) {
  const problem = refusal(doc.name);
  if (problem) return toast(`${problem.title} — ${problem.message}`, { duration: 6000 });
  openPrintWindow(describe(doc));
}

export { connectPdfSource, mayClose };
