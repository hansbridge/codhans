// 코단스 — PDF 이미지 자르기: 이미지 위에서 남길 부분을 정한다. 자른 부분은 다시 되살릴 수 있다 (2026-12-24)
import { el } from "../ui.js";

const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
const LEAST = 0.03;
const WHOLE = { x0: 0, y0: 0, x1: 1, y1: 1 };

/** 이미지를 시계 방향으로 90도 돌렸을 때 같은 부분이 놓이는 자리 */
const turn = ({ x0, y0, x1, y1 }) => ({ x0: 1 - y1, y0: x0, x1: 1 - y0, y1: x1 });
function turned(area, times) {
  let result = area;
  for (let step = 0; step < times; step++) result = turn(result);
  return result;
}

/** 위아래로 뒤집힌 이미지(엔진의 mirrored)에서 같은 부분이 놓이는 자리 */
const flip = ({ x0, y0, x1, y1 }) => ({ x0, y0: 1 - y1, x1, y1: 1 - y0 });

/** data는 이미지 개체. onEnd(남길 부분 또는 undefined)는 끝내거나 그만둘 때 부른다. 남길 부분은 이미지 안의 비율 */
export function createCrop({ sheet, page, data, onEnd }) {
  const box = data.full || data;
  // 자르기 값은 원래 이미지 기준이고, 화면의 틀은 뒤집고 돌린 모습 위에 놓인다
  const mirror = data.mirrored ? flip : (same) => same;
  const quarters = (Math.round((data.angle || 0) / 90) + 4) % 4;
  const area = { ...turned(mirror(data.crop || WHOLE), quarters) };
  const frame = el(
    "div.pe-crop-frame",
    {},
    HANDLES.map((side) => el(`i.pe-handle.${side}`, { dataset: { side } })),
  );
  const shade = el("div.pe-crop-shade");
  const node = el("div.pe-crop", {}, [shade, frame]);

  function draw() {
    const [left, top, right, bottom] = [area.x0, area.y0, area.x1, area.y1].map(
      (v) => `${v * 100}%`,
    );
    const whole = "0 0, 100% 0, 100% 100%, 0 100%, 0 0";
    const kept = `${left} ${top}, ${right} ${top}, ${right} ${bottom}, ${left} ${bottom}, ${left} ${top}`;
    shade.style.clipPath = `polygon(evenodd, ${whole}, ${kept})`;
    frame.style.inset = `${area.y0 * 100}% ${(1 - area.x1) * 100}% ${(1 - area.y1) * 100}% ${area.x0 * 100}%`;
  }

  node.addEventListener("pointerdown", (event) => {
    event.stopPropagation();
    event.preventDefault();
    const side = event.target.dataset.side;
    const from = { ...area };
    const start = sheet.pointAt(event, page);
    const onMove = (next) => {
      const point = sheet.pointAt(next, page);
      const dx = (point.x - start.x) / box.width;
      const dy = (point.y - start.y) / box.height;
      if (!side) {
        const x = Math.max(-from.x0, Math.min(1 - from.x1, dx));
        const y = Math.max(-from.y0, Math.min(1 - from.y1, dy));
        Object.assign(area, { x0: from.x0 + x, x1: from.x1 + x, y0: from.y0 + y, y1: from.y1 + y });
      }
      if (side?.includes("w")) area.x0 = Math.max(0, Math.min(area.x1 - LEAST, from.x0 + dx));
      if (side?.includes("e")) area.x1 = Math.min(1, Math.max(area.x0 + LEAST, from.x1 + dx));
      if (side?.includes("n")) area.y0 = Math.max(0, Math.min(area.y1 - LEAST, from.y0 + dy));
      if (side?.includes("s")) area.y1 = Math.min(1, Math.max(area.y0 + LEAST, from.y1 + dy));
      draw();
    };
    const finish = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
  });

  sheet.over(page).append(sheet.place(node, box));
  draw();
  const end = (value) => {
    node.remove();
    onEnd(value);
  };
  return {
    accept: () => end(mirror(turned(area, (4 - quarters) % 4))),
    cancel: () => end(undefined),
    box,
    page,
  };
}
