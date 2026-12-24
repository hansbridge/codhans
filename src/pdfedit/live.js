// 화면에 보이는 쪽: 원본 쪽을 읽고 편집 상태를 적용한 PDFium 쪽과 그 판정 결과
import { applyEdit, createObjects, listOriginals, removeObject, restyle } from "./apply.js";
import { groupBlocks, readBlocks, viewMatrix } from "./blocks.js";
import { extract, pageOrigin } from "./extract.js";
import { analyze } from "./judge.js";
import { apply, boxOf, invert, multiply } from "./matrix.js";
import { PdfEditError } from "./errors.js";
import { isItem } from "./edits.js";
import { applyNoteChanges, noteDrawings, oldNoteId, readNotes } from "./notes.js";
import { objectKinds } from "./source.js";

const TEXT = 1;
const IMAGE = 3;

/**
 * 글꼴 파일의 높이 값은 글자보다 두세 배 큰 것도 있어, 그대로 쓰면 줄이 위아래 내용과 겹쳐
 * 보인다. 새로 쓴 글과 높이가 지나친 글은 글자 크기에 맞춘 높이로 본다
 */
function fitHeight(c, always) {
  const turned = Math.abs(Math.round(c.rotation ?? 0)) % 180;
  if (turned !== 0 && turned !== 90) return;
  const [low, high, at] = turned ? ["x0", "x1", c.x] : ["y0", "y1", c.baseline];
  if (!always && c[high] - c[low] <= c.size * 1.7) return;
  const rises = at - c[low] >= c[high] - at;
  c[low] = at - c.size * (rises ? 0.9 : 0.24);
  c[high] = at + c.size * (rises ? 0.24 : 0.9);
}

export class LivePage {
  constructor(session, state) {
    this.session = session;
    this.state = state;
    this.source = session.sources[state.src];
    const { engine } = session;
    const { edit } = state;
    // 주석을 고치거나 쪽을 돌리면 문서 자체가 바뀌므로 그 쪽만 따로 연 문서에서 고친다
    const own = edit.notes.changes.size > 0 || state.rotate !== 0;
    this.own = own ? this.source.doc.again() : null;
    this.handle = (this.own ?? this.source.doc).handle;
    this.page = (this.own ?? this.source.doc).loadPage(state.index);
    const { api } = engine;
    const { page } = this;
    const count = api.FPDFPage_CountObjects(page);
    this.kinds = objectKinds(api, count, (i) => api.FPDFPage_GetObject(page, i));
    if (state.rotate) {
      api.FPDFPage_SetRotation(page, (api.FPDFPage_GetRotation(page) + state.rotate / 90) % 4);
    }
    this.originals = listOriginals(engine, page);
    this.origins = new Map();
    this.unclipped = new Set();
    for (const [id, { object }] of this.originals) {
      const type = api.FPDFPageObj_GetType(object);
      const clip = api.FPDFPageObj_GetClipPath(object);
      if (api.FPDFClipPath_CountPaths(clip) <= 0) this.unclipped.add(id);
      if (type === TEXT) this.origins.set(id, engine.matrix(object).slice(4));
    }
    this.context = session.applyContext(this.handle, page);
    const { owners, removed } = applyEdit(this.context, page, edit, this.originals);
    this.removed = new Set(removed);
    this.owners = owners;
    /** 개체 주소 → 읽어 둔 모양 */
    this.known = new Map();
    this.skeleton = {};
    this.itemSlots = new Map(edit.items.map((item) => [item.id, this.slotOf(item)]));
    /** 남은 기존 주석의 원래 순번 */
    this.noteOrder = applyNoteChanges(engine, page, edit.notes.changes);
    this.drawNotes(edit.notes.items);
  }

  /**
   * 바뀐 것이 적으면 쪽을 다시 읽지 않고 그 개체만 바꾼다. 글자를 칠 때마다 쪽 전체를
   * 다시 읽으면 개체가 많은 문서에서 입력이 밀린다. 할 수 없는 변화면 false를 준다
   */
  update(state) {
    const { edit } = this;
    const next = state.edit;
    const same = state.src === this.state.src && state.index === this.state.index;
    if (!same || state.rotate !== this.state.rotate || next.notes !== edit.notes) return false;
    if (next.notes.items.length) return false;
    const changed = this.changedOriginals(edit.changes, next.changes);
    if (!changed) return false;
    const kept = new Set(next.items);
    const old = new Set(edit.items);
    this.dropItems(edit.items.filter((item) => !kept.has(item)));
    for (const [id, change] of changed) this.changeOriginal(id, change);
    this.insertItems(next.items, old);
    this.state = state;
    this.read = null;
    return true;
  }

  /** 처음 바뀐 원본과, 지웠다가 되살릴 원본만 그 자리에서 바꿀 수 있다 */
  changedOriginals(before, after) {
    const list = [];
    for (const id of new Set([...before.keys(), ...after.keys()])) {
      const [old, change] = [before.get(id), after.get(id)];
      const original = this.originals.get(id);
      if (old === change || !original) continue;
      const revived = old && !change && old.removed && !original.parent;
      if (old && !revived) return null;
      if (change?.crop) return null;
      list.push([id, change]);
    }
    return list;
  }

  dropItems(items) {
    const { api } = this.engine;
    const gone = new Set(items.map((item) => item.id));
    if (!gone.size) return;
    for (const [object, { id }] of this.owners) {
      if (!gone.has(id)) continue;
      this.takeOut(object);
      api.FPDFPage_RemoveObject(this.page, object);
      api.FPDFPageObj_Destroy(object);
      this.owners.delete(object);
      this.known.delete(object);
    }
  }

  changeOriginal(id, change) {
    const original = this.originals.get(id);
    const { object } = original;
    if (!change) {
      this.insertAt(object, this.placeOf(Number(id), []));
      this.removed.delete(object);
      return;
    }
    if (change.removed) {
      this.takeOut(object);
      removeObject(this.engine, this.page, original);
      this.removed.add(object);
    } else restyle(this.context, this.page, id, original, change, this.owners);
    // 폼을 바꾸면 안쪽 개체의 자리도 함께 바뀐다
    if (this.originals.has(`${id}/0`)) this.known.clear();
    else this.known.delete(object);
  }

  insertItems(items, old) {
    for (const [i, item] of items.entries()) {
      if (old.has(item)) continue;
      const slot = this.slotOf(item);
      this.itemSlots.set(item.id, slot);
      const before = items.slice(0, i).filter((other) => this.slotOf(other) === slot);
      let at = this.placeOf(slot, before);
      for (const { object, start } of createObjects(this.context, item, this.originals)) {
        this.insertAt(object, at++);
        this.owners.set(object, { id: item.id, start });
      }
    }
  }

  /** 새 항목이 놓일 자리. n이면 원본 n번 바로 앞이다 */
  slotOf(item) {
    return item.after == null ? this.kinds.length : Number(item.after.split("/")[0]) + 1;
  }

  /** 쪽에 있는 개체의 차례. 개체가 많은 쪽에서 자리를 바로 찾으려고 따로 적어 둔다 */
  get order() {
    const { api } = this.engine;
    const { page } = this;
    this.ordered ??= Array.from({ length: api.FPDFPage_CountObjects(page) }, (_, i) =>
      api.FPDFPage_GetObject(page, i),
    );
    return this.ordered;
  }

  /** 원본 slot번 바로 앞에서, 같은 자리의 앞선 항목(before) 다음 순번을 찾는다 */
  placeOf(slot, before) {
    const { order } = this;
    const ahead = new Set(before.map((item) => item.id));
    const isEarlier = (object) => {
      const { id } = this.owners.get(object);
      const item = this.itemSlots.get(id);
      return item == null ? Number(id) < slot : item < slot || ahead.has(id);
    };
    let low = 0;
    let high = order.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (isEarlier(order[middle])) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  insertAt(object, index) {
    if (!this.engine.api.FPDFPage_InsertObjectAtIndex(this.page, object, index)) {
      throw new PdfEditError("insert", "새 내용을 쪽에 넣지 못했습니다");
    }
    this.order.splice(index, 0, object);
  }

  takeOut(object) {
    const at = this.order.indexOf(object);
    if (at >= 0) this.order.splice(at, 1);
  }

  get engine() {
    return this.session.engine;
  }

  get edit() {
    return this.state.edit;
  }

  /** 화면에서 바로 서는 방향을 쪽 좌표로 나타낸 행렬의 앞 네 값 */
  get upright() {
    const turn = this.engine.api.FPDFPage_GetRotation(this.page);
    return [
      [1, 0, 0, -1],
      [0, 1, 1, 0],
      [-1, 0, 0, 1],
      [0, -1, -1, 0],
    ][turn];
  }

  /** 새 주석은 저장 전까지 쪽 위에 겹쳐 그린다 */
  drawNotes(notes) {
    this.noteObjects = new Set();
    const items = notes.flatMap((note) => noteDrawings(note, this.upright));
    if (!items.length) return;
    const { owners } = applyEdit(this.context, this.page, { items, changes: new Map() });
    const ids = new Set(items.map((item) => item.id));
    for (const [object, { id }] of owners) if (ids.has(id)) this.noteObjects.add(object);
  }

  close() {
    const { api } = this.engine;
    for (const object of this.removed) api.FPDFPageObj_Destroy(object);
    api.FPDF_ClosePage(this.page);
    if (!this.own) return;
    this.session.forgetFaces(this.handle);
    this.own.close();
  }

  /** 저장할 때 이어 쓴 글자의 시작점을 구하는 데 쓴다. 폼 안쪽은 폼의 좌표다 */
  localOrigin(id) {
    return this.origins.get(id) ?? [0, 0];
  }

  /** 원래 있던 주석. 차례는 문서에 적힌 그대로다 */
  get oldNotes() {
    const { file, pages } = this.source;
    this.notes ??= readNotes(file, pages[this.state.index]);
    return this.notes;
  }

  /* ── 판정 ── */

  /** 원본 스트림을 고칠 수 있는 쪽인지. PDFium과 개체 차례가 같아야 한다 */
  get matched() {
    this.isMatched ??=
      JSON.stringify(this.source.content(this.state.index).kinds) === JSON.stringify(this.kinds);
    return this.isMatched;
  }

  get texts() {
    return this.matched ? this.source.content(this.state.index).texts : new Map();
  }

  get reading() {
    this.read ??= this.readPage();
    return this.read;
  }

  readPage() {
    const { engine, page, edit } = this;
    const pointers = new Map();
    const input = extract(engine, page, {
      pointers,
      flat: true,
      skip: this.noteObjects,
      known: this.known,
    });
    // 이 엔진은 주석의 모든 좌표를 함께 옮길 수 있어 종류로 막지 않는다
    for (const note of input.annotations) {
      note.movable = !note.unknown;
      note.id = oldNoteId(this.noteOrder[note.id]);
    }
    const origin = pageOrigin(engine, page);
    for (const { id, rect } of edit.notes.items) {
      input.annotations.push({ id, movable: true, ...topDown(rect, origin) });
    }
    const numbers = new Map();
    const objects = new Map();
    for (const [object, number] of pointers) {
      numbers.set(number, this.owners.get(object));
      objects.set(number, object);
    }
    const ownerOf = (number) => numbers.get(number)?.id;
    for (const c of input.chars) fitHeight(c, isItem(ownerOf(c.id)));
    input.objects = input.objects.map((o) => {
      const shown = o.kind === IMAGE && this.shownPart(ownerOf(o.id), objects.get(o.id));
      return shown ? { ...o, ...topDown(shown, origin) } : o;
    });
    const analysis = analyze(input, this.skeleton);
    const { frame, blocks } = readBlocks(input, analysis, origin);
    const reading = { input, analysis, origin, frame, numbers, objects };
    reading.toView = invert(viewMatrix(input, origin));
    reading.ownerOf = (c) => numbers.get(c.id)?.id;
    // 줄을 읽으며 채워 넣은 공백은 앞 글자의 사본이라 글자가 다르다
    reading.glyphOf = (c) => {
      const glyph = reading.glyphs.get(c.serial);
      return glyph?.char === c.char ? glyph : null;
    };
    reading.glyphs = this.indexGlyphs(input.chars, numbers);
    reading.blocks = groupBlocks(blocks, edit.groups, reading.ownerOf);
    nameBlocks(reading);
    return reading;
  }

  /** 이미지의 자르기 비율. PDF의 차례(왼쪽, 아래, 오른쪽, 위)다 */
  cropOf(id) {
    const { items, changes } = this.edit;
    return changes.get(id)?.crop ?? items.find((item) => item.id === id)?.crop ?? null;
  }

  /** 이미지의 한 변이 1인 칸을 쪽에 놓는 행렬 */
  imageMatrix(id, object) {
    const matrix = this.engine.matrix(object);
    const { outer } = this.cropOf(id) ? {} : (this.originals.get(id) ?? {});
    return outer ? multiply(matrix, outer) : matrix;
  }

  /** 자른 이미지가 보이는 자리. 자르지 않았으면 null */
  shownPart(id, object) {
    const crop = this.cropOf(id);
    if (!crop) return null;
    const [x0, y0, x1, y1] = crop;
    return boxOf(this.imageMatrix(id, object), { x0, y0, x1, y1 });
  }

  /** 글자 자료마다 개체 안의 몇째 글리프인지와 글꼴 코드를 붙인다 */
  indexGlyphs(chars, numbers) {
    const groups = new Map();
    for (const c of chars) {
      if (c.id == null) continue;
      if (!groups.has(c.id)) groups.set(c.id, []);
      groups.get(c.id).push(c);
    }
    const items = new Map(this.edit.items.map((item) => [item.id, item]));
    const glyphs = new Map();
    for (const [number, group] of groups) {
      const { id, start } = numbers.get(number);
      const item = items.get(id);
      const text = item ? null : this.texts.get(id);
      const codes = item
        ? item.glyphs.slice(start).map((g) => ({ ...g, text: g.char }))
        : (text?.codes ?? []).map((c) => ({ ...c, text: text.font?.charOf(c.code) ?? "" }));
      const places = alignCodes(codes, group, !item);
      group.forEach((c, i) => {
        const at = places[i];
        const index = start + Math.max(at, 0);
        glyphs.set(c.serial, { owner: id, char: c.char, index, code: codes[at] });
        if (codes[at] && text?.font) text.font.observe(codes[at], c.char);
      });
    }
    return glyphs;
  }

  /** 읽을 글(ActualText)이 적힌 표식 구간. 구간의 글은 첫 개체의 글자로만 읽힌다 */
  spanOf(object) {
    const { api, scratch } = this.engine;
    for (let i = 0; i < api.FPDFPageObj_CountMarks(object); i++) {
      const mark = api.FPDFPageObj_GetMark(object, i);
      if (api.FPDFPageObjMark_GetParamStringValue(mark, "ActualText", 0, 0, scratch)) return mark;
    }
    return 0;
  }

  /** 지울 글자와 함께 지워야 하지만 PDFium의 글자 목록에는 없는 개체. 겹쳐 찍은 글자 등이다 */
  hiddenTwins(removed) {
    const { api } = this.engine;
    const seen = new Set([...this.reading.glyphs.values()].map((g) => g.owner));
    const codesOf = (id) =>
      this.texts
        .get(id)
        ?.codes.map((c) => c.code)
        .join();
    const objectOf = (id) => this.originals.get(id)?.object;
    const spans = new Set([...removed].map((id) => objectOf(id) && this.spanOf(objectOf(id))));
    const found = [];
    for (const [id, { object }] of this.originals) {
      if (seen.has(id) || this.edit.changes.get(id)?.removed) continue;
      if (api.FPDFPageObj_GetType(object) !== TEXT) continue;
      const span = this.spanOf(object);
      if (span && spans.has(span)) found.push(id);
      if (found.at(-1) === id || !codesOf(id)) continue;
      const twin = [...removed].some((other) => {
        const target = objectOf(other);
        return target && codesOf(other) === codesOf(id) && this.isNear(object, target);
      });
      if (twin) found.push(id);
    }
    return found;
  }

  isNear(a, b) {
    const [first, second] = [this.engine.bounds(a), this.engine.bounds(b)];
    const size = Math.max(4, second[3] - second[1]);
    return first.every((v, i) => Math.abs(v - second[i]) < size * 0.3);
  }

  /* ── 좌표: 화면은 회전한 쪽의 왼쪽 위가 0이다 ── */

  viewBox(frame, box) {
    return boxOf(this.reading.toView, boxOf(frame, box));
  }

  toPage(x, y) {
    return apply(invert(this.reading.toView), x, y);
  }
}

export function topDown({ x0, y0, x1, y1 }, { left, top }) {
  return { x0: x0 - left, x1: x1 - left, y0: top - y1, y1: top - y0 };
}

/** 편집 묶음의 이름은 첫 글자가 든 개체와 그 안의 순번이다 */
function nameBlocks({ blocks, glyphOf }) {
  const used = new Map();
  for (const block of blocks) {
    const chars = block.lines[0].chars;
    const first = glyphOf(chars.find(glyphOf) ?? chars[0]);
    const name = `${first?.owner}@${first?.index ?? 0}`;
    const count = (used.get(name) ?? 0) + 1;
    used.set(name, count);
    block.id = count > 1 ? `${name}~${count}` : name;
  }
}

/** PDFium은 겹친 글자를 빼고, 한 코드가 여러 글자인 것은 나누어 주므로 차례를 맞춰 본다 */
function alignCodes(codes, chars, loose) {
  if (codes.length === chars.length) return chars.map((_, i) => i);
  const places = [];
  let at = 0;
  let rest = "";
  for (const { char } of chars) {
    if (rest.startsWith(char)) {
      places.push(-1);
      rest = rest.slice(char.length);
      continue;
    }
    const fits = ({ text }) => text.startsWith(char) || (loose && !text);
    let k = at;
    while (k < codes.length && !fits(codes[k])) k++;
    if (k === codes.length) {
      places.push(-1);
      continue;
    }
    places.push(k);
    rest = codes[k].text.slice(char.length);
    at = k + 1;
  }
  return places;
}
