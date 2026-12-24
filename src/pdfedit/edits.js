// 편집 상태: 쪽마다 「원본 개체의 변경」과 「새로 넣은 항목」만 적는다.
// 화면과 저장본은 늘 원본에 이 상태를 적용해 만들므로, 되돌리기는 앞 상태로 바꾸는 것으로 끝난다
import { multiply } from "./matrix.js";

const EMPTY_NOTES = Object.freeze({ changes: new Map(), items: [] });
export const EMPTY_EDIT = Object.freeze({
  changes: new Map(),
  items: [],
  groups: [],
  notes: EMPTY_NOTES,
});

export const isItem = (id) => typeof id === "string" && id.startsWith("n");

let serial = 0;
export const nextId = (prefix) => prefix + ++serial;

/** 쪽 하나의 상태를 고쳐 새 상태를 만든다. 앞 상태는 건드리지 않는다 */
export class Draft {
  constructor(edit = EMPTY_EDIT) {
    this.changes = new Map(edit.changes);
    this.items = [...edit.items];
    this.groups = [...edit.groups];
    this.notes = { changes: new Map(edit.notes.changes), items: [...edit.notes.items] };
    this.previousNotes = edit.notes;
    this.notesTouched = false;
  }

  change(id, patch) {
    if (isItem(id)) {
      this.items = this.items.map((item) => (item.id === id ? { ...item, ...patch } : item));
    } else this.changes.set(id, { ...this.changes.get(id), ...patch });
  }

  remove(id) {
    if (isItem(id)) this.items = this.items.filter((item) => item.id !== id);
    else this.changes.set(id, { removed: true });
  }

  /** 쪽 좌표의 matrix만큼 옮기거나 늘린다. withClip이면 자르기 영역도 함께 옮긴다 */
  transform(id, matrix, withClip = false) {
    if (isItem(id)) {
      this.items = this.items.map((item) => (item.id === id ? moveItem(item, matrix) : item));
      return;
    }
    const old = this.changes.get(id);
    this.changes.set(id, {
      ...old,
      matrix: old?.matrix ? multiply(old.matrix, matrix) : matrix,
      clip: withClip || old?.clip || false,
    });
  }

  /** 직접 고치거나 묶은 문단. 판정이 다시 나누지 않게 구성원과 모양을 기억한다 */
  group(group) {
    const taken = (id) => group.members.has(id);
    this.groups = this.groups.filter((old) => ![...old.members].some(taken));
    this.groups.push(group);
  }

  add(item) {
    const id = item.id ?? nextId("n");
    this.items.push({ ...item, id });
    return id;
  }

  changeNote(index, patch) {
    this.notesTouched = true;
    this.notes.changes.set(index, { ...this.notes.changes.get(index), ...patch });
  }

  setNotes(items) {
    this.notesTouched = true;
    this.notes.items = items;
  }

  done() {
    return {
      changes: this.changes,
      items: this.items,
      groups: this.groups,
      notes: this.notesTouched ? this.notes : this.previousNotes,
    };
  }
}

function moveItem(item, matrix) {
  if (item.type !== "text") return { ...item, matrix: multiply(item.matrix, matrix) };
  const [a, b, c, d, x, y] = multiply([...item.linear, item.x, item.y], matrix);
  return { ...item, linear: [a, b, c, d], x, y };
}

/** 새 글자 항목의 글리프를 문서에 쓸 수 있는 끊기지 않은 묶음으로 나눈다 */
export function glyphRuns(item) {
  const runs = [];
  let run = null;
  let expected = 0;
  item.glyphs.forEach((glyph, index) => {
    if (glyph.blank) {
      run = null;
      return;
    }
    if (!run || Math.abs(glyph.at - expected) > item.size * 0.004) {
      run = { start: index, glyphs: [] };
      runs.push(run);
    }
    run.glyphs.push(glyph);
    expected = glyph.at + (glyph.width / 1000) * item.size;
  });
  return runs;
}
