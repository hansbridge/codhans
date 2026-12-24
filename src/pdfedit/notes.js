// 주석: 형광펜·밑줄·취소선·메모·글상자·그리기·도형·도장(서명). 겉모습은 쪽 내용과 같은 항목으로 그린다
import { ItemWriter, Resources } from "./splice.js";
import { Name, PdfString, Ref, utf16 } from "./lexer.js";
import { IDENTITY, apply, boxOf, multiply } from "./matrix.js";
import { compressed } from "./pdffile.js";
import { ellipse, rectangle } from "./shapes.js";

const SUBTYPES = {
  highlight: "Highlight",
  underline: "Underline",
  strikeout: "StrikeOut",
  squiggly: "Squiggly",
  text: "Text",
  freetext: "FreeText",
  ink: "Ink",
  square: "Square",
  circle: "Circle",
  line: "Line",
  stamp: "Stamp",
};
const TYPES = Object.fromEntries(Object.entries(SUBTYPES).map(([type, name]) => [name, type]));
const PRINT = 4;
const UPRIGHT = [1, 0, 0, -1];
const HIDDEN = 2;

export const oldNoteId = (index) => "o" + index;
export const isOldNote = (id) => id.startsWith("o");
export const oldNoteIndex = (id) => Number(id.slice(1));

/* ── 새 주석의 겉모습 ── */

/**
 * upright는 쪽 좌표에서 화면과 같은 방향을 잡는 행렬의 앞 네 값이다. 메모 아이콘에만 쓴다.
 * 쪽을 돌려도 바로 서게 하는 주석 표시(NoRotate)는 뷰어마다 놓는 자리가 달라 쓰지 않는다
 */
export function noteDrawings(note, upright) {
  const list = draw(note, upright);
  return list.map((item, i) => ({ after: null, matrix: IDENTITY, ...item, id: `${note.id}#${i}` }));
}

function draw(note, upright) {
  const { type, color, fill, width = 1.5 } = note;
  const stroke = { color, width, cap: 1, join: 1 };
  if (type === "freetext") return [...frameOf(note), ...note.items];
  if (type === "stamp") {
    if (note.image) return [{ type: "image", image: note.image, matrix: note.matrix }];
    return note.strokes.map((points) => ({ type: "path", segments: smooth(points), stroke }));
  }
  if (type === "ink") {
    return note.strokes.map((points) => ({ type: "path", segments: smooth(points), stroke }));
  }
  if (type === "square" || type === "circle") {
    const shape = type === "square" ? rectangle : ellipse;
    const segments = shape(inset(note.rect, width / 2));
    return [{ type: "path", segments, stroke: width > 0 ? stroke : null, fill }];
  }
  if (type === "line") return lineDrawings(note, stroke);
  if (type === "text") return memoIcon(note, upright);
  return note.quads.map((quad) => markDrawing(type, quad, color));
}

function frameOf({ rect, fill, border }) {
  if (!fill && !border) return [];
  const width = border?.width ?? 0;
  return [{ type: "path", segments: rectangle(inset(rect, width / 2)), fill, stroke: border }];
}

const inset = ({ x0, y0, x1, y1 }, by) => ({ x0: x0 + by, y0: y0 + by, x1: x1 - by, y1: y1 - by });

/** 손으로 그은 점들을 부드러운 곡선으로 잇는다 */
function smooth(points) {
  const [first] = points;
  if (points.length < 3) {
    const [x, y] = points[1] ?? [first[0] + 0.01, first[1]];
    return [
      ["m", ...first],
      ["l", x, y],
    ];
  }
  const segments = [["m", ...first]];
  for (let i = 0; i < points.length - 1; i++) {
    const [a, b, c, d] = [points[i - 1] ?? points[i], points[i], points[i + 1], points[i + 2]];
    const end = d ?? c;
    segments.push([
      "c",
      b[0] + (c[0] - a[0]) / 6,
      b[1] + (c[1] - a[1]) / 6,
      c[0] - (end[0] - b[0]) / 6,
      c[1] - (end[1] - b[1]) / 6,
      ...c,
    ]);
  }
  return segments;
}

function lineDrawings({ line, arrow }, stroke) {
  const [x0, y0, x1, y1] = line;
  const segments = [
    ["m", x0, y0],
    ["l", x1, y1],
  ];
  const drawings = [{ type: "path", segments, stroke }];
  if (arrow) {
    const angle = Math.atan2(y1 - y0, x1 - x0);
    const size = 6 + stroke.width * 3;
    const wing = (turn) => [x1 - size * Math.cos(angle + turn), y1 - size * Math.sin(angle + turn)];
    const head = [
      ["m", ...wing(0.45)],
      ["l", x1, y1],
      ["l", ...wing(-0.45)],
    ];
    drawings.push({ type: "path", segments: head, stroke });
  }
  return drawings;
}

/** 메모 아이콘. at은 아이콘의 왼쪽 위다 */
function memoIcon({ at, color }, upright = UPRIGHT) {
  const frame = [...upright, ...at];
  const line = (x0, x1, y) => ({
    type: "path",
    matrix: frame,
    segments: [
      ["m", x0, y],
      ["l", x1, y],
    ],
    stroke: { color: [70, 70, 70, 255], width: 1, cap: 1 },
  });
  const page = [
    ["m", 1, 1],
    ["l", 19, 1],
    ["l", 19, 15],
    ["l", 9, 15],
    ["l", 5, 19],
    ["l", 5, 15],
    ["l", 1, 15],
    ["h"],
  ];
  const outline = { color: [70, 70, 70, 255], width: 1, join: 1 };
  return [
    { type: "path", matrix: frame, segments: page, fill: color, stroke: outline },
    line(5, 15, 5.5),
    line(5, 15, 8.5),
    line(5, 11, 11.5),
  ];
}

/** quad는 왼쪽 위, 오른쪽 위, 왼쪽 아래, 오른쪽 아래 점의 차례다 */
function markDrawing(type, quad, color) {
  const [ax, ay, bx, by, cx, cy, dx, dy] = quad;
  if (type === "highlight") {
    const segments = [["m", ax, ay], ["l", bx, by], ["l", dx, dy], ["l", cx, cy], ["h"]];
    return { type: "path", segments, fill: color, blend: "Multiply" };
  }
  const height = Math.hypot(ax - cx, ay - cy);
  const stroke = { color, width: Math.max(0.6, height * 0.06), cap: 0, join: 1 };
  const at = (along, up) => [
    cx + (dx - cx) * along + (ax - cx) * up,
    cy + (dy - cy) * along + (ay - cy) * up,
  ];
  if (type === "squiggly") {
    const count = Math.max(2, Math.round((Math.hypot(dx - cx, dy - cy) / height) * 6));
    const segments = Array.from({ length: count + 1 }, (_, i) => [
      i ? "l" : "m",
      ...at(i / count, i % 2 ? 0.12 : 0.03),
    ]);
    return { type: "path", segments, stroke };
  }
  const up = type === "strikeout" ? 0.42 : 0.07;
  const segments = [
    ["m", ...at(0, up)],
    ["l", ...at(1, up)],
  ];
  return { type: "path", segments, stroke };
}

/** 주석이 차지하는 사각형. 선 굵기와 화살촉까지 담는다 */
export function noteBounds(note, upright) {
  if (["freetext", "square", "circle"].includes(note.type)) return note.rect;
  const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const item of draw(note, upright)) {
    const matrix = item.matrix ?? IDENTITY;
    const pad = (item.stroke?.width ?? 0) / 2 + 0.5;
    const points = item.segments
      ? item.segments.flatMap(([, ...v]) => v.flatMap((_, i) => (i % 2 ? [[v[i - 1], v[i]]] : [])))
      : [
          [0, 0],
          [1, 1],
          [0, 1],
          [1, 0],
        ];
    for (const point of points) {
      const [x, y] = apply(matrix, ...point);
      box.x0 = Math.min(box.x0, x - pad);
      box.y0 = Math.min(box.y0, y - pad);
      box.x1 = Math.max(box.x1, x + pad);
      box.y1 = Math.max(box.y1, y + pad);
    }
  }
  return box;
}

/** 새 주석을 쪽 좌표의 matrix만큼 옮기거나 늘린다 */
export function moveNote(note, matrix) {
  const point = ([x, y]) => apply(matrix, x, y);
  const list = (values) => {
    const out = [];
    for (let i = 0; i < values.length; i += 2) out.push(...apply(matrix, values[i], values[i + 1]));
    return out;
  };
  const next = { ...note, rect: boxOf(matrix, note.rect) };
  if (note.quads) next.quads = note.quads.map(list);
  if (note.strokes) next.strokes = note.strokes.map((points) => points.map(point));
  if (note.line) next.line = list(note.line);
  if (note.matrix) next.matrix = multiply(note.matrix, matrix);
  if (note.at) next.at = apply(matrix, ...note.at);
  if (note.items) {
    next.items = note.items.map((item) => {
      const [a, b, c, d, x, y] = multiply([...item.linear, item.x, item.y], matrix);
      return { ...item, linear: [a, b, c, d], x, y };
    });
  }
  return next;
}

/* ── 원래 있던 주석 ── */

export const textOf = (value) => {
  if (!(value instanceof PdfString)) return "";
  const { bytes } = value;
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes);
  if (bytes[0] === 0xef && bytes[1] === 0xbb) return new TextDecoder().decode(bytes);
  return new TextDecoder("windows-1252").decode(bytes);
};

function colorOf(file, dict, key = "C") {
  const values = file.entry(dict, key)?.map((v) => file.get(v));
  if (!values?.length) return null;
  const alpha = Math.round((file.entry(dict, "CA") ?? 1) * 255);
  const byte = (v) => Math.round(v * 255);
  if (values.length === 1) return [byte(values[0]), byte(values[0]), byte(values[0]), alpha];
  if (values.length === 3) return [...values.map(byte), alpha];
  const [c, m, y, k] = values;
  return [...[c, m, y].map((v) => byte((1 - v) * (1 - k))), alpha];
}

/** 글상자는 C가 바탕색이고, 글자의 색과 크기는 DA에 그리기 명령으로 적혀 있다 */
function freeTextLook(file, dict) {
  const da = textOf(file.entry(dict, "DA"));
  const found = da.match(/((?:[\d.]+\s+)+)(g|rg|k)\b/);
  const values = found?.[1].trim().split(/\s+/).map(Number) ?? [0];
  const color = colorOf(file, new Map([["C", values]]));
  const width = file.entry(file.entry(dict, "BS"), "W") ?? 0;
  return {
    size: Number(da.match(/([\d.]+)\s+Tf/)?.[1]) || 12,
    align: ["left", "center", "right"][file.entry(dict, "Q")] ?? "left",
    color,
    fill: colorOf(file, dict),
    border: width > 0 ? { width, color } : null,
  };
}

export function readNotes(file, page) {
  const list = file.get(page.dict.get("Annots"));
  if (!Array.isArray(list)) return [];
  return list.map((ref, index) => {
    const dict = file.get(ref);
    if (!(dict instanceof Map)) return null;
    const value = (key) => file.entry(dict, key);
    const numbers = (key) => value(key)?.map((v) => file.get(v)) ?? [];
    const [a, b, c, d] = numbers("Rect");
    if (![a, b, c, d].every(Number.isFinite)) return null;
    const quads = [];
    const points = numbers("QuadPoints");
    for (let i = 0; i + 8 <= points.length; i += 8) quads.push(points.slice(i, i + 8));
    const subtype = value("Subtype")?.name ?? "";
    const look = subtype === "FreeText" ? freeTextLook(file, dict) : null;
    return {
      id: oldNoteId(index),
      index,
      type: TYPES[subtype] ?? subtype.toLowerCase(),
      rect: { x0: Math.min(a, c), y0: Math.min(b, d), x1: Math.max(a, c), y1: Math.max(b, d) },
      contents: textOf(value("Contents")),
      author: textOf(value("T")),
      modified: textOf(value("M")),
      color: colorOf(file, dict),
      fill: colorOf(file, dict, "IC"),
      width: file.entry(value("BS"), "W") ?? 1,
      quads,
      strokes: (value("InkList") ?? []).map((s) => pairs(file.get(s).map((v) => file.get(v)))),
      line: numbers("L"),
      arrow: numbers("LE").some((n) => /Arrow/.test(n?.name ?? "")),
      popup: list.findIndex((r) => r instanceof Ref && r.num === dict.get("Popup")?.num),
      hidden: subtype === "Popup" || ((value("F") ?? 0) & HIDDEN) !== 0,
      ...look,
    };
  });
}

function pairs(values) {
  const points = [];
  for (let i = 0; i + 1 < values.length; i += 2) points.push([values[i], values[i + 1]]);
  return points;
}

/** 원래 있던 주석의 삭제와 이동을 열린 쪽에 적용하고 남은 주석의 원래 순번을 준다 */
export function applyNoteChanges(engine, page, changes) {
  const { api } = engine;
  const order = Array.from({ length: api.FPDFPage_GetAnnotCount(page) }, (_, i) => i);
  for (const [index, { rect }] of changes) {
    if (!rect) continue;
    const note = api.FPDFPage_GetAnnot(page, index);
    // FS_RECTF는 왼쪽, 위, 오른쪽, 아래 차례다
    engine.withFloats([rect.x0, rect.y1, rect.x1, rect.y0], (p) => api.FPDFAnnot_SetRect(note, p));
    api.FPDFPage_CloseAnnot(note);
  }
  const removed = [...changes].filter(([, change]) => change.removed).map(([index]) => index);
  for (const index of removed.sort((a, b) => b - a)) {
    if (api.FPDFPage_RemoveAnnot(page, index)) order.splice(index, 1);
  }
  return order;
}

/* ── 저장 ── */

const encoder = new TextEncoder();

export function pdfText(text) {
  if (/^[\x20-\x7e]*$/.test(text)) return new PdfString(encoder.encode(text));
  return new PdfString(utf16(text));
}

export function pdfDate(time) {
  const digits = new Date(time).toISOString().replace(/\D/g, "").slice(0, 14);
  return new PdfString(encoder.encode(`D:${digits}Z`));
}

export function writeNotes(file, page, notes, { assets, upright }) {
  const dict = new Map(file.get(page.ref));
  const old = file.get(dict.get("Annots")) ?? [];
  const list = [];
  for (const [index, ref] of old.entries()) {
    const change = notes.changes.get(index);
    if (change?.removed) continue;
    list.push(change ? changedNote(file, ref, change) : ref);
  }
  for (const note of notes.items)
    list.push(file.add(noteDictionary(file, page, note, { assets, upright })));
  dict.set("Annots", list);
  file.set(page.ref, dict);
}

function changedNote(file, ref, change) {
  const dict = new Map(file.get(ref));
  if (change.contents != null) dict.set("Contents", pdfText(change.contents));
  if (change.modified) dict.set("M", pdfDate(change.modified));
  if (change.rect) {
    const [a, b, c, d] = file.get(dict.get("Rect")).map((v) => file.get(v));
    const old = { x0: Math.min(a, c), y0: Math.min(b, d), x1: Math.max(a, c), y1: Math.max(b, d) };
    const matrix = fitMatrix(old, change.rect);
    const { x0, y0, x1, y1 } = change.rect;
    dict.set("Rect", [x0, y0, x1, y1]);
    for (const key of ["QuadPoints", "Vertices", "L", "CL"]) {
      const values = file.get(dict.get(key))?.map((v) => file.get(v));
      if (values)
        dict.set(
          key,
          pairs(values).flatMap(([x, y]) => apply(matrix, x, y)),
        );
    }
    const strokes = file.get(dict.get("InkList"));
    if (strokes) {
      const move = (s) => pairs(file.get(s).map((v) => file.get(v)));
      const lists = strokes.map((s) => move(s).flatMap(([x, y]) => apply(matrix, x, y)));
      dict.set("InkList", lists);
    }
  }
  if (!(ref instanceof Ref)) return file.add(dict);
  file.set(ref, dict);
  return ref;
}

/** 사각형을 다른 사각형에 맞추는 행렬 */
export function fitMatrix(from, to) {
  const sx = from.x1 > from.x0 ? (to.x1 - to.x0) / (from.x1 - from.x0) : 1;
  const sy = from.y1 > from.y0 ? (to.y1 - to.y0) / (from.y1 - from.y0) : 1;
  return [sx, 0, 0, sy, to.x0 - from.x0 * sx, to.y0 - from.y0 * sy];
}

function noteDictionary(file, page, note, { assets, upright }) {
  const { type, color } = note;
  const rect = type === "text" ? noteBounds(note, upright) : note.rect;
  const box = [rect.x0, rect.y0, rect.x1, rect.y1];
  const resources = new Resources(file, new Map());
  const writer = new ItemWriter(assets, resources);
  const body = noteDrawings(note, upright)
    .map((item) => `q\n${writer.write(item)}Q\n`)
    .join("");
  const look = compressed(encoder.encode(body), {
    Type: new Name("XObject"),
    Subtype: new Name("Form"),
    BBox: box,
    Resources: resources.dict,
  });
  const dict = new Map(
    Object.entries({
      Type: new Name("Annot"),
      Subtype: new Name(SUBTYPES[type]),
      Rect: box,
      P: page.ref,
      F: PRINT,
      NM: pdfText(note.name),
      Contents: pdfText(note.contents ?? ""),
      M: pdfDate(note.modified),
      CreationDate: pdfDate(note.created),
      AP: new Map([["N", file.add(look)]]),
    }),
  );
  if (note.author) dict.set("T", pdfText(note.author));
  const unit = (c) => c.slice(0, 3).map((v) => v / 255);
  if (color && type !== "freetext" && type !== "stamp") dict.set("C", unit(color));
  if (color && color[3] < 255) dict.set("CA", color[3] / 255);
  if (note.quads) dict.set("QuadPoints", note.quads.flat());
  if (type === "ink")
    dict.set(
      "InkList",
      note.strokes.map((points) => points.flat()),
    );
  if (note.line) {
    dict.set("L", note.line);
    dict.set("LE", [new Name("None"), new Name(note.arrow ? "OpenArrow" : "None")]);
  }
  if (note.width && !note.quads) dict.set("BS", new Map([["W", note.width]]));
  if (note.fill) dict.set(type === "freetext" ? "C" : "IC", unit(note.fill));
  if (type === "text") dict.set("Name", new Name("Comment"));
  if (type === "freetext") {
    const [r, g, b] = unit(color);
    dict.set("DA", new PdfString(encoder.encode(`/Helv ${note.size} Tf ${r} ${g} ${b} rg`)));
    dict.set("Q", { left: 0, center: 1, right: 2 }[note.align ?? "left"]);
    dict.set("BS", new Map([["W", note.border?.width ?? 0]]));
  }
  return dict;
}
