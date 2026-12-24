// 저장본 대조: 만든 바이트를 다시 열어 글자·모양·주석·양식 값이 화면의 내용과 같은지 본다
import { FormList, fieldChain, fieldName, fieldValue, isWidget } from "./forms.js";
import { Name, PdfString } from "./lexer.js";
import { noteBounds, readNotes, textOf } from "./notes.js";
import { PdfFile } from "./pdffile.js";

const TOLERANCE = 0.75;
const INVISIBLE = 3;

/**
 * 글자와 그 자리. 공백과 PDFium이 채워 넣은 글자는 뺀다. detail(글 목록, 순번)이 있으면 그
 * 값을 함께 담고, null인 글자는 뺀다
 */
export function readPlaces(engine, page, skip, detail) {
  const { api, runtime, scratch } = engine;
  const text = api.FPDFText_LoadPage(page);
  if (!text) return [];
  const places = [];
  const count = api.FPDFText_CountChars(text);
  for (let i = 0; i < count; i++) {
    const code = api.FPDFText_GetUnicode(text, i);
    if (code <= 32 || code === 0xa0 || code === 0x3000 || api.FPDFText_IsGenerated(text, i))
      continue;
    if (skip?.size && skip.has(api.FPDFText_GetTextObject(text, i))) continue;
    const more = detail?.(text, i);
    if (more === null) continue;
    api.FPDFText_GetCharOrigin(text, i, scratch, scratch + 8);
    const at = scratch >> 3;
    places.push({ ...more, code, x: runtime.HEAPF64[at], y: runtime.HEAPF64[at + 1] });
  }
  api.FPDFText_ClosePage(text);
  return places;
}

/** 기대한 글자 가운데 저장본에 없는 것과, 저장본에만 있는 것 */
export function comparePlaces(expected, actual) {
  const cells = new Map();
  const key = (code, x, y) => `${code} ${x} ${y}`;
  for (const place of actual) {
    const name = key(place.code, Math.floor(place.x), Math.floor(place.y));
    if (!cells.has(name)) cells.set(name, []);
    cells.get(name).push(place);
  }
  const missing = [];
  for (const place of expected) {
    if (!take(place)) missing.push(place);
  }
  function take({ code, x, y }) {
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        const list = cells.get(key(code, Math.floor(x) + i, Math.floor(y) + j)) ?? [];
        const at = list.findIndex(
          (p) => Math.abs(p.x - x) < TOLERANCE && Math.abs(p.y - y) < TOLERANCE,
        );
        if (at >= 0) return list.splice(at, 1);
      }
    }
    return null;
  }
  return { missing, extra: [...cells.values()].flat() };
}

/** 쪽 밖으로 나가 잘리거나 보이지 않는 글자와 그 상자(쪽 좌표). 원래 보이지 않게 쓴 글자는 뺀다 */
function readOutside(engine, page, skip) {
  const { api, runtime, scratch } = engine;
  const [left, top, right, bottom] = engine.struct(4, (p) => api.FPDF_GetPageBoundingBox(page, p));
  return readPlaces(engine, page, skip, (text, i) => {
    if (api.FPDFTextObj_GetTextRenderMode(api.FPDFText_GetTextObject(text, i)) === INVISIBLE) {
      return null;
    }
    api.FPDFText_GetCharBox(text, i, scratch, scratch + 8, scratch + 16, scratch + 24);
    const at = scratch >> 3;
    const [x0, x1, y0, y1] = runtime.HEAPF64.subarray(at, at + 4);
    const over = Math.max(left - x0, x1 - right, bottom - y0, y1 - top);
    return over > TOLERANCE ? { x0, y0, x1, y1 } : null;
  });
}

/**
 * 이번 편집으로 쪽 밖에 나간 글자. 원래부터 밖에 있던 글자는 자리가 같은 것을 먼저 빼고,
 * 글을 고치며 자리가 바뀐 것은 같은 글자끼리 짝지어 뺀다
 */
export function newlyOutside(session, page) {
  const { engine } = session;
  const live = session.open(page);
  const now = readOutside(engine, live.page, live.noteObjects);
  if (!now.length) return now;
  const { doc } = session.sources[page.src];
  const handle = doc.loadPage(page.index);
  const before = readOutside(engine, handle);
  engine.api.FPDF_ClosePage(handle);
  const { missing, extra } = comparePlaces(now, before);
  const counts = new Map();
  for (const { code } of extra) counts.set(code, (counts.get(code) ?? 0) + 1);
  return missing.filter(({ code }) => {
    const left = counts.get(code) ?? 0;
    counts.set(code, left - 1);
    return left <= 0;
  });
}

/* ── 주석과 양식 ── */

/** 대조할 값을 글로 적는다 */
function plainValue(file, value) {
  const target = file.get(value);
  if (target instanceof PdfString) return textOf(target);
  if (target instanceof Name) return `/${target.name}`;
  if (Array.isArray(target)) return target.map((item) => plainValue(file, item)).join(", ");
  return target == null ? "" : String(target);
}

/** 입력 칸의 이름과 값. 서명 칸은 옮기면 값이 없어지므로 뺀다 */
function readField(file, ref) {
  if (!isWidget(file, ref)) return null;
  const chain = fieldChain(file, ref);
  if (fieldValue(file, chain, "FT")?.name === "Sig") return null;
  const value = plainValue(file, fieldValue(file, chain, "V"));
  const look = file.entry(ref, "AS")?.name ?? "";
  return { root: chain.at(-1)?.num, name: fieldName(file, chain), value, look };
}

/** 골라 둔 선택 단추가 빠진 쪽에 있었으면 남은 단추는 모두 고르지 않은 상태가 된다 */
function isSameField(saved, expected) {
  if (saved?.look !== expected.look) return false;
  return saved.value === expected.value || (saved.value === "/Off" && saved.look === "Off");
}

const listOf = (file, page) => file.get(file.get(page.ref)?.get("Annots")) ?? [];

/** 화면에 있는 주석. 저장본에 적히는 차례와 같다 */
function expectedNotes(session, { src, index, edit }) {
  const { file, pages } = session.sources[src];
  const page = pages[index];
  const refs = listOf(file, page);
  const { changes, items } = edit.notes;
  const old = readNotes(file, page).flatMap((note, i) => {
    const change = changes.get(i);
    if (change?.removed) return [];
    return [note && { ...note, ...change, field: readField(file, refs[i]) }];
  });
  return [...old, ...items];
}

/** 저장본의 주석 내용·자리와 양식 값을 화면의 내용과 맞춰 본다 */
function verifyNotes(session, state, bytes) {
  const problems = [];
  const file = new PdfFile(() => bytes);
  const saved = file.pages();
  const roots = new Set(new FormList(file).fields.map((ref) => ref?.num));
  for (const [number, page] of state.pages.entries()) {
    const expected = expectedNotes(session, page);
    const refs = listOf(file, saved[number]);
    if (!expected.length && !refs.length) continue;
    const actual = readNotes(file, saved[number]);
    const report = (kind, note, text) => {
      const box = note && rectOnPage(session, page, note);
      problems.push({ page: number, kind, count: 1, text, ...box });
    };
    if (expected.length !== actual.length) {
      report(
        "annotation",
        expected.find((_, i) => !actual[i]),
        "",
      );
      continue;
    }
    for (const [i, note] of expected.entries()) {
      const found = actual[i];
      if (!note || !found) {
        if (note || found) report("annotation", note, note?.contents ?? "");
        continue;
      }
      const rect = shownRect(session, page, note);
      const moved = Object.keys(rect).some((key) => Math.abs(rect[key] - found.rect[key]) > 0.5);
      if (moved || found.type !== note.type || found.contents !== (note.contents ?? "")) {
        report("annotation", note, note.contents ?? "");
      }
      if (!note.field) continue;
      const field = readField(file, refs[i]);
      if (!isSameField(field, note.field) || !roots.has(field.root)) {
        report("field", note, note.field.value);
      }
    }
  }
  return problems;
}

const shownRect = (session, page, note) =>
  note.at ? noteBounds(note, session.open(page).upright) : note.rect;

const rectOnPage = (session, page, note) => session.viewRect(page, shownRect(session, page, note));

/* ── 전체 ── */

/**
 * bytes를 다시 열어 모든 쪽의 글자를, 고친 쪽은 모양과 쪽 밖으로 나간 글자까지 화면과 맞춰
 * 본다. plain은 암호를 걸기 전의 바이트로, 주석과 양식 값을 읽는 데 쓴다
 */
export function verify(session, state, { bytes, plain }) {
  const { engine } = session;
  const problems = [];
  const doc = engine.open(bytes, session.security?.password);
  try {
    if (doc.pageCount !== state.pages.length) {
      problems.push({ kind: "pages", expected: state.pages.length, actual: doc.pageCount });
      return problems;
    }
    state.pages.forEach((page, number) => {
      const saved = doc.loadPage(number);
      const expected = session.expectedPlaces(page);
      const { missing, extra } = comparePlaces(expected, readPlaces(engine, saved));
      const report = (kind, list) => {
        if (!list.length) return;
        problems.push({ page: number, kind, ...session.describePlaces(page, list) });
      };
      report("missing", missing);
      report("extra", extra);
      if (session.isEdited(page)) {
        const area = session.compareLook(page, saved);
        if (area) problems.push({ page: number, kind: "look", ...area });
        report("outside", newlyOutside(session, page));
      }
      engine.api.FPDF_ClosePage(saved);
    });
  } finally {
    doc.close();
  }
  return [...problems, ...verifyNotes(session, state, plain)];
}
