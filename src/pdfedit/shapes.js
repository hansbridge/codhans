// 도형: 원본 경로를 새 항목으로 옮겨 적기와 새 도형 만들기
import { IDENTITY, apply, scaleOf } from "./matrix.js";

const LINE = 0;
const CURVE = 1;
const EVEN_ODD = 1;
// 원을 네 곡선으로 그릴 때 쓰는 조절점 비율
const ROUND = 0.5523;

/** 원본 경로 개체와 같은 모양의 항목. 좌표는 개체의 것이므로 matrix는 부르는 쪽이 정한다 */
export function pathItem(engine, object) {
  const { api } = engine;
  const segments = [];
  const count = api.FPDFPath_CountSegments(object);
  let curve = [];
  for (let i = 0; i < count; i++) {
    const part = api.FPDFPath_GetPathSegment(object, i);
    const point = engine.floats(2, (x, y) => api.FPDFPathSegment_GetPoint(part, x, y));
    const kind = api.FPDFPathSegment_GetType(part);
    if (kind === CURVE) {
      curve.push(...point);
      if (curve.length === 6) {
        segments.push(["c", ...curve]);
        curve = [];
      }
    } else segments.push([kind === LINE ? "l" : "m", ...point]);
    if (api.FPDFPathSegment_GetClose(part)) segments.push(["h"]);
  }
  const [fill, stroke] = engine.integers(2, (f, s) => api.FPDFPath_GetDrawMode(object, f, s));
  const width = engine.floats(1, (p) => api.FPDFPageObj_GetStrokeWidth(object, p))?.[0] ?? 1;
  return {
    type: "path",
    segments,
    fill: fill ? engine.color(object, false) : null,
    evenOdd: fill === EVEN_ODD,
    stroke: stroke
      ? {
          color: engine.color(object, true),
          width,
          cap: Math.max(0, api.FPDFPageObj_GetLineCap(object)),
          join: Math.max(0, api.FPDFPageObj_GetLineJoin(object)),
          dash: readDash(engine, object),
        }
      : null,
  };
}

function readDash(engine, object) {
  const { api } = engine;
  const count = api.FPDFPageObj_GetDashCount(object);
  if (count <= 0) return null;
  const pointer = engine.allocate(count * 4 + 4);
  api.FPDFPageObj_GetDashArray(object, pointer, count);
  api.FPDFPageObj_GetDashPhase(object, pointer + count * 4);
  const values = Array.from(
    engine.runtime.HEAPF32.subarray(pointer >> 2, (pointer >> 2) + count + 1),
  );
  engine.free(pointer);
  return { phase: values.pop(), array: values };
}

/** 경로의 점을 하나씩 옮긴 모양을 쪽 좌표로 만든다. 늘려도 선 굵기는 그대로다 */
export function reshape(item, move) {
  const scale = scaleOf(item.matrix);
  const segments = item.segments.map(([kind, ...points]) => {
    const moved = [];
    for (let i = 0; i < points.length; i += 2) {
      moved.push(...move(...apply(item.matrix, points[i], points[i + 1])));
    }
    return [kind, ...moved];
  });
  const { stroke } = item;
  const dash = stroke?.dash && {
    phase: stroke.dash.phase * scale,
    array: stroke.dash.array.map((v) => v * scale),
  };
  const line = stroke && { ...stroke, width: stroke.width * scale, dash };
  return { ...item, matrix: IDENTITY, segments, stroke: line };
}

export function rectangle({ x0, y0, x1, y1 }) {
  return [["m", x0, y0], ["l", x1, y0], ["l", x1, y1], ["l", x0, y1], ["h"]];
}

export function ellipse({ x0, y0, x1, y1 }) {
  const [x, y] = [(x0 + x1) / 2, (y0 + y1) / 2];
  const [rx, ry] = [(x1 - x0) / 2, (y1 - y0) / 2];
  const [kx, ky] = [rx * ROUND, ry * ROUND];
  return [
    ["m", x1, y],
    ["c", x1, y + ky, x + kx, y1, x, y1],
    ["c", x - kx, y1, x0, y + ky, x0, y],
    ["c", x0, y - ky, x - kx, y0, x, y0],
    ["c", x + kx, y0, x1, y - ky, x1, y],
    ["h"],
  ];
}

/** 새 선·사각형·원. 좌표는 쪽 좌표다 */
export function newShape({ shape, points, fill = null, stroke = null }) {
  const [x0, y0, x1, y1] = points;
  const box = { x0, y0, x1, y1 };
  const line = [
    ["m", x0, y0],
    ["l", x1, y1],
  ];
  const segments = { rect: rectangle, ellipse }[shape]?.(box) ?? line;
  return { type: "path", after: null, matrix: IDENTITY, segments, fill, stroke };
}

/** 화면에 보이는 선 굵기 */
export const shownWidth = (stroke, matrix) => (stroke ? stroke.width * scaleOf(matrix) : 0);
