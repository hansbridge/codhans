// 코단스 — PDF 문단의 너비: 줄이 나뉘는 상자와 양옆 손잡이로 바꾸기 (2026-12-28)
import { el } from "../ui.js";

const MIN_WIDTH = 24;
/** 이보다 적게 움직이면 누른 것으로 친다(px) */
const DRAG_START = 4;

export const canWiden = (block) => block?.kind === "paragraph" && !block.angle;

export const widthHandles = () =>
  ["e", "w"].map((side) => el(`i.pe-handle.${side}`, { dataset: { side } }));

/** 줄이 나뉘는 너비의 상자. 줄 끝이 너비보다 짧으면 글자가 있는 자리보다 넓다 */
export function wrapBox({ x, y, width, height, wrap, align }) {
  const wide = Math.max(width, wrap);
  const spare = wide - width;
  const before = { center: spare / 2, right: spare }[align] ?? 0;
  return { x: x - before, y, width: wide, height };
}

/** 정렬에 따라 너비를 바꿔도 움직이지 않는 자리 */
const anchorOf = ({ x, width }, align) => x + ({ center: width / 2, right: width }[align] ?? 0);

/** 문단의 왼쪽·오른쪽 끝을 상자 to에 맞추고 줄을 다시 나눈다. 실행 취소는 한 번이다 */
export async function setWidth(pdf, page, block, to, options) {
  const merge = `wrap-${Date.now()}`;
  const result = await pdf.editText(page, block.id, { ...options, width: to.width, merge });
  const shift = anchorOf(to, block.align) - anchorOf(wrapBox(block), block.align);
  if (result.block && Math.abs(shift) > 0.1) {
    await pdf.move(page, [result.block], shift, 0, { merge });
  }
  return result;
}

/** 손잡이를 끄는 동안 onMove(상자)를 부르고, 떼면 마지막 상자를 준다. 끌지 않았으면 null이다 */
export function dragWidth(event, { sheet, page, block, onMove }) {
  const { side } = event.target.dataset;
  const from = wrapBox(block);
  const origin = sheet.pointAt(event, page);
  const least = Math.max(MIN_WIDTH, block.size);
  let to = null;

  const move = (next) => {
    if (next.pointerId !== event.pointerId) return;
    if (!to && Math.abs(next.clientX - event.clientX) < DRAG_START) return;
    const dx = sheet.pointAt(next, page).x - origin.x;
    const width = Math.max(least, from.width + (side === "e" ? dx : -dx));
    to = { ...from, width, x: side === "e" ? from.x : from.x + from.width - width };
    onMove(to);
  };

  return new Promise((resolve) => {
    const finish = (last) => {
      if (last.pointerId !== event.pointerId) return;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      document.body.classList.remove("pe-widening");
      resolve(last.type === "pointercancel" ? null : to);
    };
    document.body.classList.add("pe-widening");
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  });
}
