// 편집 상태를 열려 있는 PDFium 쪽에 적용한다. 화면 표시와 판정은 이 쪽으로 한다
import { glyphRuns } from "./edits.js";
import { PdfEditError } from "./engine.js";
import { utf16 } from "./lexer.js";
import { IDENTITY, invert, multiply, scaleOf } from "./matrix.js";

const FORM = 5;

/** 쪽의 원본 개체. 폼 안쪽은 「부모/자식」 번호로 적는다 */
export function listOriginals(engine, page) {
  const { api } = engine;
  const originals = new Map();
  const visit = (object, id, parent, outer) => {
    originals.set(id, { object, parent, outer });
    if (api.FPDFPageObj_GetType(object) !== FORM || id.split("/").length > 32) return;
    const matrix = multiply(engine.matrix(object), outer);
    const count = api.FPDFFormObj_CountObjects(object);
    for (let i = 0; i < count; i++) {
      visit(api.FPDFFormObj_GetObject(object, i), `${id}/${i}`, object, matrix);
    }
  };
  const count = api.FPDFPage_CountObjects(page);
  for (let i = 0; i < count; i++) visit(api.FPDFPage_GetObject(page, i), String(i), 0, IDENTITY);
  return originals;
}

/**
 * 적용한 뒤 개체 주소 → { id, start } 표를 돌려준다.
 * start는 새 글자 항목 안에서 그 개체가 시작하는 글리프 순번이다.
 * removed는 쪽에서 뺀 개체다. 글꼴과 색을 물려줄 때 계속 읽으므로 쪽을 닫을 때 없앤다
 */
export function applyEdit(context, page, edit, given) {
  const { engine } = context;
  const { api } = engine;
  const originals = given ?? listOriginals(engine, page);
  const owners = new Map();
  const removed = [];
  for (const [id, { object }] of originals) owners.set(object, { id, start: 0 });

  // 뒤쪽 자리부터 넣어야 앞쪽 개체의 순번이 밀리지 않는다
  const count = api.FPDFPage_CountObjects(page);
  const groups = new Map();
  for (const item of edit.items) {
    const at = item.after == null ? count : Number(item.after.split("/")[0]) + 1;
    if (!groups.has(at)) groups.set(at, []);
    groups.get(at).push(item);
  }
  for (const at of [...groups.keys()].sort((a, b) => b - a)) {
    let index = at;
    for (const item of groups.get(at)) {
      for (const { object, start } of createObjects(context, item, originals)) {
        if (!api.FPDFPage_InsertObjectAtIndex(page, object, index++)) {
          throw new PdfEditError("insert", "새 내용을 쪽에 넣지 못했습니다");
        }
        owners.set(object, { id: item.id, start });
      }
    }
  }

  for (const [id, change] of edit.changes) {
    const original = originals.get(id);
    if (!original) continue;
    if (change.removed || change.crop) removed.push(original.object);
    if (change.removed) removeObject(engine, page, original);
    else restyle(context, page, id, original, change, owners);
  }
  return { owners, removed };
}

export function removeObject(engine, page, { object, parent }) {
  const { api } = engine;
  const ok = parent
    ? api.FPDFFormObj_RemoveObject(parent, object)
    : api.FPDFPage_RemoveObject(page, object);
  if (!ok) throw new PdfEditError("remove", "내용을 지우지 못했습니다");
}

export function restyle(context, page, id, original, change, owners) {
  const { engine } = context;
  const { api } = engine;
  const { object, parent, outer } = original;
  if (change.crop) {
    // PDFium에는 개체 하나만 자르는 기능이 없어 화면에는 잘라 낸 그림을 대신 놓는다
    const cropped = context.croppedImage(original, change.crop);
    const at = findIndex(api, page, parent ? topOf(id, owners) : object);
    api.FPDFPage_InsertObjectAtIndex(page, cropped, at + 1);
    removeObject(engine, page, original);
    if (change.matrix) api.FPDFPageObj_Transform(cropped, ...change.matrix);
    owners.set(cropped, { id, start: 0 });
    return;
  }
  if (change.matrix) {
    const back = parent && invert(outer);
    const matrix = back ? multiply(multiply(outer, change.matrix), back) : change.matrix;
    api.FPDFPageObj_Transform(object, ...matrix);
    if (change.clip) api.FPDFPageObj_TransformClipPath(object, ...matrix);
  }
  if (change.fill) api.FPDFPageObj_SetFillColor(object, ...change.fill);
  if (change.stroke) api.FPDFPageObj_SetStrokeColor(object, ...change.stroke);
  if (change.strokeWidth != null) {
    const scale = scaleOf(multiply(engine.matrix(object), outer)) || 1;
    api.FPDFPageObj_SetStrokeWidth(object, change.strokeWidth / scale);
  }
  if (change.paint) api.FPDFPath_SetDrawMode(object, change.paint.fill, change.paint.stroke);
}

function topOf(id, owners) {
  const top = id.split("/")[0];
  for (const [object, owner] of owners) if (owner.id === top) return object;
  return 0;
}

function findIndex(api, page, object) {
  const count = api.FPDFPage_CountObjects(page);
  for (let i = 0; i < count; i++) if (api.FPDFPage_GetObject(page, i) === object) return i;
  return count;
}

export function createObjects(context, item, originals) {
  if (item.type === "text") return createText(context, item, originals);
  const object =
    item.type === "path"
      ? createPath(context, item)
      : context.liveImage(item, originals.get(item.original));
  if (item.blend) context.engine.api.FPDFPageObj_SetBlendMode(object, item.blend);
  return [{ object, start: 0 }];
}

function fontOf(context, item, originals) {
  if (item.font.face) return context.liveFace(item.font.face, item);
  const { object } = originals.get(item.font.source);
  const font = context.engine.api.FPDFTextObj_GetFont(object);
  return { font, codeOf: (glyph) => glyph.code };
}

function createText(context, item, originals) {
  const { engine } = context;
  const { api } = engine;
  const { font, codeOf } = fontOf(context, item, originals);
  const color = item.color ?? engine.color(originals.get(item.source).object, false);
  const [a, b, c, d] = item.linear;
  return glyphRuns(item).map(({ start, glyphs }) => {
    const object = api.FPDFPageObj_CreateTextObj(context.handle, font, item.size);
    const codes = Uint32Array.from(glyphs, codeOf);
    const ok = engine.withBytes(new Uint8Array(codes.buffer), (p) =>
      api.FPDFText_SetCharcodes(object, p, codes.length),
    );
    if (!ok) throw new PdfEditError("text", "글자를 넣지 못했습니다");
    const { at } = glyphs[0];
    engine.setMatrix(object, [a, b, c, d, item.x + at * a, item.y + at * b]);
    if (color) api.FPDFPageObj_SetFillColor(object, ...color);
    if (item.mode) api.FPDFTextObj_SetTextRenderMode(object, item.mode);
    if (item.outline) {
      api.FPDFPageObj_SetStrokeColor(object, ...(item.outline.color ?? color));
      api.FPDFPageObj_SetStrokeWidth(object, item.outline.width);
    }
    if (item.actual) markActual(context, object, item.actual);
    return { object, start };
  });
}

function markActual({ engine, handle }, object, char) {
  const { api } = engine;
  const mark = api.FPDFPageObj_AddMark(object, "Span");
  const bytes = utf16(char);
  engine.withBytes(bytes, (p) =>
    api.FPDFPageObjMark_SetBlobParam(handle, object, mark, "ActualText", p, bytes.length),
  );
}

function createPath({ engine }, item) {
  const { api } = engine;
  const [[, x, y], ...rest] = item.segments;
  const object = api.FPDFPageObj_CreateNewPath(x, y);
  for (const [kind, ...points] of rest) {
    if (kind === "m") api.FPDFPath_MoveTo(object, ...points);
    if (kind === "l") api.FPDFPath_LineTo(object, ...points);
    if (kind === "c") api.FPDFPath_BezierTo(object, ...points);
    if (kind === "h") api.FPDFPath_Close(object);
  }
  if (item.stroke) {
    api.FPDFPageObj_SetStrokeColor(object, ...item.stroke.color);
    api.FPDFPageObj_SetStrokeWidth(object, item.stroke.width);
    api.FPDFPageObj_SetLineCap(object, item.stroke.cap ?? 0);
    api.FPDFPageObj_SetLineJoin(object, item.stroke.join ?? 0);
    const { dash } = item.stroke;
    if (dash) {
      engine.withBytes(new Uint8Array(Float32Array.from(dash.array).buffer), (p) =>
        api.FPDFPageObj_SetDashArray(object, p, dash.array.length, dash.phase),
      );
    }
  }
  if (item.fill) api.FPDFPageObj_SetFillColor(object, ...item.fill);
  api.FPDFPath_SetDrawMode(object, item.fill ? (item.evenOdd ? 1 : 2) : 0, !!item.stroke);
  api.FPDFPageObj_Transform(object, ...item.matrix);
  return object;
}
