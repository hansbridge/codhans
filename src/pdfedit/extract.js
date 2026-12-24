// 쪽의 글자·개체·선·주석을 판정 모듈(judge.js)의 입력으로 뽑는다. 판정모듈/extract.py와 값이 같다
import { IDENTITY, apply, boxOf, multiply, scaleOf } from "./matrix.js";

const PATH = 2;
const FORM = 5;
const LINETO = 0;
const MOVETO = 2;
const LINK = 2;
const READONLY_OR_LOCKED = (1 << 6) | (1 << 7);

export function pageOrigin(engine, page) {
  const [left, top, right, bottom] = engine.struct(4, (p) =>
    engine.api.FPDF_GetPageBoundingBox(page, p),
  );
  return { left, bottom, right, top };
}

/**
 * pointers에는 개체 주소 → 개체 번호가 담긴다. 편집 명령이 판정 결과를 개체로 되돌릴 때 쓴다.
 * flat이면 폼 안쪽 개체도 바깥 개체처럼 차례대로 번호를 매긴다. 이 엔진은 폼 안쪽도
 * 고칠 수 있으므로 판정이 폼을 통째로 막지 않게 한다. skip에 든 개체(주석 그림)는 뺀다.
 * known은 앞서 읽은 개체의 모양이다. 같은 쪽을 다시 읽을 때 바뀐 개체만 새로 읽는다
 */
export function extract(
  engine,
  page,
  { pointers = new Map(), flat = false, skip, known = new Map() } = {},
) {
  const { api } = engine;
  const { left, bottom, right, top } = pageOrigin(engine, page);
  const objects = [];
  const lines = [];
  const rects = [];

  let serial = 0;
  function visit(object, number, parent, depth, outerClip) {
    if (skip?.has(object)) return;
    const old = known.get(object);
    if (old) {
      const id = serial++;
      pointers.set(object, id);
      // 번호까지 그대로면 같은 자료를 돌려주어 판정이 표의 선을 다시 찾지 않게 한다
      if (old.object.id !== id) {
        old.object = { ...old.object, id };
        old.lines = old.lines.map((line) => ({ ...line, id }));
        old.rects = old.rects.map((rect) => ({ ...rect, id }));
      }
      objects.push(old.object);
      for (const line of old.lines) lines.push(line);
      for (const rect of old.rects) rects.push(rect);
      return;
    }
    const kind = api.FPDFPageObj_GetType(object);
    const leaf = !flat || kind !== FORM;
    const id = flat && leaf ? serial++ : number;
    if (leaf) pointers.set(object, id);
    const clip = flat || !depth ? clipOf(engine, object, left, top, parent) : null;
    if (flat ? leaf : !depth) {
      const [x0, y0, x1, y1] = engine.bounds(object);
      const box = depth ? boxOf(parent, { x0, y0, x1, y1 }) : { x0, y0, x1, y1 };
      objects.push({
        id,
        kind,
        ...(outerClip ? mergeClips(clip, outerClip) : clip),
        x0: box.x0 - left,
        y0: top - box.y1,
        x1: box.x1 - left,
        y1: top - box.y0,
      });
    }
    if (kind === PATH) {
      const matrix = multiply(engine.matrix(object), parent);
      const found = pathOf(engine, object, id, { left, top, matrix });
      lines.push(...found.lines);
      rects.push(...found.rects);
      if (flat) known.set(object, { object: objects.at(-1), ...found });
    } else if (flat && leaf) {
      known.set(object, { object: objects.at(-1), lines: [], rects: [] });
    } else if (kind === FORM && depth < 32) {
      const matrix = multiply(engine.matrix(object), parent);
      const inner = flat ? mergeClips(clip, outerClip) : null;
      const count = api.FPDFFormObj_CountObjects(object);
      for (let i = 0; i < count; i++) {
        visit(api.FPDFFormObj_GetObject(object, i), `${number}/${i}`, matrix, depth + 1, inner);
      }
    }
  }

  const count = api.FPDFPage_CountObjects(page);
  for (let i = 0; i < count; i++) visit(api.FPDFPage_GetObject(page, i), i, IDENTITY, 0);
  return {
    width: right - left,
    height: top - bottom,
    chars: charactersOf(engine, page, { pointers, left, top, flat, skip }),
    objects,
    lines,
    rects,
    rotation: api.FPDFPage_GetRotation(page) * 90,
    annotations: annotationsOf(engine, page, left, top),
  };
}

/* ── 자르기 영역 ── */

function mergeClips(a, b) {
  if (!b?.clipped) return a;
  if (!a?.clipped) return b;
  if (!a.clip || !b.clip) return { clipped: true };
  const clip = {
    x0: Math.max(a.clip.x0, b.clip.x0),
    y0: Math.max(a.clip.y0, b.clip.y0),
    x1: Math.min(a.clip.x1, b.clip.x1),
    y1: Math.min(a.clip.y1, b.clip.y1),
  };
  return { clipped: true, clip };
}

function clipOf(engine, object, left, top, parent) {
  const { api } = engine;
  const clip = api.FPDFPageObj_GetClipPath(object);
  const count = clip ? api.FPDFClipPath_CountPaths(clip) : 0;
  if (count <= 0) return { clipped: false };
  const region = { x0: -Infinity, y0: -Infinity, x1: Infinity, y1: Infinity };
  for (let i = 0; i < count; i++) {
    const box = clipBox(engine, clip, i, { left, top, parent });
    if (!box) return { clipped: true };
    region.x0 = Math.max(region.x0, box.x0);
    region.y0 = Math.max(region.y0, box.y0);
    region.x1 = Math.min(region.x1, box.x1);
    region.y1 = Math.min(region.y1, box.y1);
  }
  return { clipped: true, clip: region };
}

function clipBox(engine, clip, index, { left, top, parent }) {
  const { api } = engine;
  const count = api.FPDFClipPath_CountPathSegments(clip, index);
  if (count !== 4 && count !== 5) return null;
  const points = [];
  for (let i = 0; i < count; i++) {
    const segment = api.FPDFClipPath_GetPathSegment(clip, index, i);
    const kind = segment ? api.FPDFPathSegment_GetType(segment) : -1;
    const point = engine.floats(2, (x, y) => api.FPDFPathSegment_GetPoint(segment, x, y));
    if (kind !== (i ? LINETO : MOVETO) || !point) return null;
    const [x, y] = apply(parent, ...point);
    points.push([x - left, top - y]);
  }
  const closed = points[0][0] === points[4]?.[0] && points[0][1] === points[4]?.[1];
  if (count === 5 && !closed) return null;
  return rectangleOf(points);
}

function rectangleOf(points) {
  const xs = new Set(points.map((p) => p[0]));
  const ys = new Set(points.map((p) => p[1]));
  const corners = new Set(points.map((p) => p.join()));
  if (xs.size !== 2 || ys.size !== 2 || corners.size !== 4) return null;
  const slanted = points.some((p, i) => {
    const next = points[(i + 1) % points.length];
    return p[0] !== next[0] && p[1] !== next[1];
  });
  return slanted ? null : boxOfSets(xs, ys);
}

const boxOfSets = (xs, ys) => ({
  x0: Math.min(...xs),
  x1: Math.max(...xs),
  y0: Math.min(...ys),
  y1: Math.max(...ys),
});

/* ── 경로 ── */

function pathOf(engine, object, id, { left, top, matrix }) {
  const { api } = engine;
  const weight = engine.floats(1, (p) => api.FPDFPageObj_GetStrokeWidth(object, p))?.[0] ?? 0;
  const [fill, stroke] = engine.integers(2, (f, s) => api.FPDFPath_GetDrawMode(object, f, s)) ?? [];
  const style = {
    id,
    color: engine.color(object, !!stroke) ?? [0, 0, 0, 255],
    dashed: api.FPDFPageObj_GetDashCount(object) > 0,
    weight: weight * scaleOf(matrix),
  };
  const edges = [];
  let start = null;
  let last = null;
  let simple = true;
  const count = api.FPDFPath_CountSegments(object);
  for (let i = 0; i < count; i++) {
    const part = api.FPDFPath_GetPathSegment(object, i);
    const raw = engine.floats(2, (x, y) => api.FPDFPathSegment_GetPoint(part, x, y)) ?? [0, 0];
    const [u, v] = apply(matrix, ...raw);
    let point = [u - left, top - v];
    const kind = api.FPDFPathSegment_GetType(part);
    if (kind === MOVETO) {
      simple &&= !start;
      start = point;
    } else if (kind === LINETO && last) edges.push([last, point]);
    else simple = false;
    const returns = start && (point[0] !== start[0] || point[1] !== start[1]);
    if (api.FPDFPathSegment_GetClose(part) && returns) {
      edges.push([point, start]);
      point = start;
    }
    last = point;
  }
  const closed = last && start && last[0] === start[0] && last[1] === start[1];
  if (simple && (edges.length === 3 || edges.length === 4) && (closed || fill)) {
    const points = edges.flat();
    const xs = new Set(points.map((p) => p[0]));
    const ys = new Set(points.map((p) => p[1]));
    const upright = edges.every(([a, b]) => a[0] === b[0] || a[1] === b[1]);
    if (xs.size === 2 && ys.size === 2 && upright) {
      const box = boxOfSets(xs, ys);
      return { lines: [], rects: [{ ...style, ...box, stroke: !!stroke, fill: !!fill }] };
    }
  }
  if (!stroke) return { lines: [], rects: [] };
  const lines = edges
    .filter(([a, b]) => a[0] !== b[0] || a[1] !== b[1])
    .map(([a, b]) => ({
      ...style,
      complex: !simple,
      x0: a[0],
      y0: a[1],
      x1: b[0],
      y1: b[1],
    }));
  return { lines, rects: [] };
}

/* ── 글자 ── */

function charactersOf(engine, page, { pointers, left, top, flat, skip }) {
  const { api, runtime } = engine;
  const text = api.FPDFText_LoadPage(page);
  if (!text) return [];
  const chars = [];
  const fonts = new Map();
  const { scratch } = engine;
  let high = 0;
  const count = api.FPDFText_CountChars(text);
  for (let i = 0; i < count; i++) {
    const code = api.FPDFText_GetUnicode(text, i);
    // 그림 문자처럼 둘로 나뉘어 오는 글자는 하나로 합친다
    if (code >= 0xdc00 && code <= 0xdfff && high) {
      chars.at(-1).char = String.fromCharCode(high, code);
      high = 0;
      continue;
    }
    high = code >= 0xd800 && code <= 0xdbff ? code : 0;
    if (code === 10 || code === 13 || api.FPDFText_IsGenerated(text, i)) continue;
    const object = api.FPDFText_GetTextObject(text, i);
    if (skip?.has(object)) continue;
    api.FPDFText_GetCharOrigin(text, i, scratch, scratch + 8);
    const x = runtime.HEAPF64[scratch >> 3];
    const y = runtime.HEAPF64[(scratch >> 3) + 1];
    api.FPDFText_GetLooseCharBox(text, i, scratch);
    const [boxLeft, boxTop, boxRight, boxBottom] = runtime.HEAPF32.subarray(
      scratch >> 2,
      (scratch >> 2) + 4,
    );
    api.FPDFText_GetMatrix(text, i, scratch);
    const c = runtime.HEAPF32[(scratch >> 2) + 2];
    const d = runtime.HEAPF32[(scratch >> 2) + 3];
    if (!fonts.has(object)) fonts.set(object, fontNameOf(engine, text, i));
    let rotation = (api.FPDFText_GetCharAngle(text, i) * 180) / Math.PI;
    if (rotation > 180) rotation -= 360;
    chars.push({
      char: code && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd",
      id: pointers.get(object) ?? null,
      x: x - left,
      baseline: top - y,
      x0: boxLeft - left,
      x1: boxRight - left,
      y0: top - boxTop,
      y1: top - boxBottom,
      rotation,
      size: api.FPDFText_GetFontSize(text, i) * (Math.hypot(c, d) || 1),
      font: fonts.get(object),
      ...(flat ? { serial: chars.length } : null),
    });
  }
  api.FPDFText_ClosePage(text);
  return chars;
}

function fontNameOf(engine, text, index) {
  const { api, runtime, scratch } = engine;
  const size = api.FPDFText_GetFontInfo(text, index, scratch, 512, scratch + 1024);
  return size > 1 && size <= 512 ? runtime.UTF8ToString(scratch, size) : "";
}

/* ── 주석 ── */

function annotationsOf(engine, page, left, top) {
  const { api } = engine;
  const list = [];
  const count = api.FPDFPage_GetAnnotCount(page);
  for (let id = 0; id < count; id++) {
    const annotation = api.FPDFPage_GetAnnot(page, id);
    const box = annotation && engine.struct(4, (p) => api.FPDFAnnot_GetRect(annotation, p));
    if (!box) {
      list.push({ id, unknown: true });
      if (annotation) api.FPDFPage_CloseAnnot(annotation);
      continue;
    }
    const kind = api.FPDFAnnot_GetSubtype(annotation);
    const fixed = api.FPDFAnnot_GetFlags(annotation) & READONLY_OR_LOCKED;
    const quads = api.FPDFAnnot_CountAttachmentPoints(annotation);
    list.push({
      id,
      kind,
      movable: kind === LINK && !quads && !fixed,
      x0: Math.min(box[0], box[2]) - left,
      x1: Math.max(box[0], box[2]) - left,
      y0: top - Math.max(box[1], box[3]),
      y1: top - Math.min(box[1], box[3]),
    });
    api.FPDFPage_CloseAnnot(annotation);
  }
  return list;
}
