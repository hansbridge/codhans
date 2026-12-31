// 코단스 — 문서 칸에서 PDF 열람과 편집을 바꿔 보이기. 고친 내용은 열람 화면과 인쇄에도 바로 보인다 (2026-12-24)
import { dirname } from "../api.js";
import { isGithub } from "../github.js";
import {
  adoptForm,
  closeDesk,
  editedBytes,
  forgetForm,
  hasDesk,
  keepUnsaved,
  loadChecks,
  openDesk,
  originalItems,
  saveChecks,
  savePdf,
  settlePdf,
  sweepDrafts,
  watchForm,
} from "./desk.js";
import { createScreen } from "./screen.js";
import { dialog } from "../ui.js";

export {
  adoptForm,
  closeDesk,
  editedBytes,
  forgetForm,
  hasDesk,
  keepUnsaved,
  savePdf,
  settlePdf,
  sweepDrafts,
  watchForm,
};

/** 전자서명이 든 문서는 고치면 서명이 깨진다. 알리고 사본으로만 저장한다 */
async function acceptSigned(desk) {
  if (!desk.info.signatures || desk.copyOnly) return true;
  const go = await dialog({
    title: "전자서명된 PDF",
    subject: desk.doc.name,
    body: "수정하면 전자서명의 효력이 사라집니다. 원본은 유지하고 사본으로 저장합니다.",
    buttons: [
      { label: "사본으로 편집", value: true, primary: true },
      { label: "취소", value: null },
    ],
  });
  desk.copyOnly = Boolean(go);
  return desk.copyOnly;
}

/** 편집 화면을 stage에 만든다. 편집할 수 없는 문서면 까닭을 던진다 */
export async function openScreen(stage, doc, host) {
  const desk = await openDesk(doc);
  const { content, annotate, assemble } = desk.info.allows;
  if (!content && !annotate && !assemble) {
    throw new Error("작성자가 편집을 제한한 PDF · 열람만 가능");
  }
  if (!(await acceptSigned(desk))) throw Object.assign(new Error("편집 취소"), { quiet: true });
  return createScreen(stage, desk, {
    ...host,
    folder: () => (isGithub(doc.path) ? "" : dirname(doc.path)),
    originals: () => originalItems(doc),
    checks: { load: () => loadChecks(doc), save: (list) => saveChecks(doc, list) },
  });
}
