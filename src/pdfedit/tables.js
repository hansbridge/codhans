// 표의 행 추가·복제·삭제와 행 높이 바꾸기. 판정의 계획을 편집 상태로 옮긴다
import { PdfEditError } from "./engine.js";
import { orient, planGap, tableScope } from "./judge.js";
import { apply, invert, multiply } from "./matrix.js";
import { isOldNote, moveNote, oldNoteIndex } from "./notes.js";
import { pathItem, reshape } from "./shapes.js";
import { measureSpacing } from "./typeset.js";

const OVERFLOW = "쪽 넘침";
/** 쪽 아래에 남겨 둘 여백 */
const MARGIN = 14;
const inkOf = (list) => list.filter((c) => c.char.trim());

export class TableTool {
  constructor(live, text) {
    this.live = live;
    this.text = text;
    this.reading = live.reading;
    this.styles = new Map();
    /** 선이나 면을 여럿 묶은 도형 */
    this.bundles = new Set();
    const { lines, rects } = orient(this.reading.input);
    for (const s of [...lines.map((line) => ({ ...line, stroke: true })), ...rects]) {
      if (s.complex || this.styles.has(s.id)) this.bundles.add(s.id);
      this.styles.set(s.id, s);
    }
  }

  table(index) {
    const table = this.reading.analysis.tables[index];
    if (!table) throw new PdfEditError("table", "표를 찾지 못했습니다", { table: index });
    return table;
  }

  row(table, index) {
    const row = table.rows[index];
    if (!row) throw new PdfEditError("table", "행을 찾지 못했습니다", { row: index });
    return row;
  }

  idOf(number) {
    return this.reading.numbers.get(number).id;
  }

  /** 판정 좌표의 행렬을 쪽 좌표의 행렬로 바꾼다 */
  inPage(matrix) {
    const { frame } = this.reading;
    return multiply(multiply(invert(frame), matrix), frame);
  }

  shift(y) {
    return this.inPage([1, 0, 0, 1, 0, y]);
  }

  /** 머리행 바로 아래에 넣는 행은 본문 첫 행의 높이와 모양을 따른다 */
  gapPlan(table, index, height, model = index) {
    const by = height ?? table.ys[index + 1] - table.ys[index];
    const kept = this.mergedShifts(table, index, by);
    const plan = planGap(table, index, height, { merged: new Set(kept.keys()), model });
    plan.kept = kept;
    if (plan.reason === OVERFLOW) return { ...plan, canAdd: true };
    return plan;
  }

  /**
   * 행의 아래 경계를 지나는 합친 칸의 내용과 그것을 옮길 거리. 칸의 높이가 by만큼 바뀔 때
   * 내용이 벌어지지 않게 하고 위·가운데·아래 맞춤을 지킨다
   */
  mergedShifts(table, index, by) {
    const { page } = tableScope(table, 0);
    const shifts = new Map();
    for (const cell of table.cells) {
      if (cell.rowSpan < 2 || cell.row > index || cell.row + cell.rowSpan <= index + 1) continue;
      const inside = page.objects.filter(
        (o) =>
          (o.kind === 1 || o.kind === 3 || (o.kind === 2 && !this.styles.has(o.id))) &&
          o.x0 >= cell.x0 - 1 &&
          o.x1 <= cell.x1 + 1 &&
          o.y0 >= cell.y0 - 1 &&
          o.y1 <= cell.y1 + 1,
      );
      if (!inside.length) continue;
      const above = Math.min(...inside.map((o) => o.y0)) - cell.y0;
      const below = cell.y1 - Math.max(...inside.map((o) => o.y1));
      const part = Math.abs(above - below) < 6 ? 0.5 : above < below ? 0 : 1;
      for (const o of inside) shifts.set(o.id, by * part);
    }
    return shifts;
  }

  moveMerged(draft, shifts) {
    const moved = new Set();
    for (const [number, by] of shifts) {
      const id = this.idOf(number);
      if (by && !moved.has(id)) draft.transform(id, this.shift(by));
      moved.add(id);
    }
  }

  /**
   * 새 행이 들어갈 경계(seam), 높이와 모양을 본뜰 행(model), 높이. 첫 행 위(top)는 첫 행 아래를
   * 벌린 뒤 내용을 내려 보내 비운다
   */
  placeOf(table, { row, position = "below", height, copy = false }) {
    const above = position === "above";
    const top = above && row === 0;
    const seam = above && row > 0 ? row - 1 : row;
    const model = !above && !copy && row === 0 && table.rows[1] ? 1 : row;
    return { seam, model, top, height: height ?? table.ys[model + 1] - table.ys[model] };
  }

  /** 그 자리에 행을 넣을 수 있는지와 까닭, 쪽을 넘치는지, 새 행에서 글을 넣을 수 있는 열 */
  describeInsert(table, options) {
    if (!table.auto) return { canAdd: false, reason: table.reason, overflow: false, columns: [] };
    const place = this.placeOf(table, options);
    const { canAdd, reason, overflow } = this.gapPlan(table, place.seam, place.height, place.model);
    if (!canAdd) return { canAdd, reason, overflow: false, columns: [] };
    return { canAdd, reason: "", overflow: !!overflow, columns: this.newColumns(table, place) };
  }

  /** 새 행에서 따로 생기는 칸의 열. 합친 칸이 이어지는 열에는 새 글을 넣을 자리가 없다 */
  newColumns(table, { seam, model }) {
    const spans = (c) => c.rowSpan > 1 && c.row <= seam && c.row + c.rowSpan > seam + 1;
    const merged = new Set(table.cells.filter(spans).map((c) => c.col));
    return writable(table.cells.filter((c) => c.row <= model && c.row + c.rowSpan > model))
      .map((c) => c.col)
      .filter((col) => !merged.has(col));
  }

  requirePlan(tableIndex, index, height, model) {
    const table = this.table(tableIndex);
    this.row(table, index);
    if (!table.auto)
      throw new PdfEditError("row", rowReason(table.reason), { reason: table.reason });
    const plan = this.gapPlan(table, index, height, model);
    if (!plan.canAdd) {
      throw new PdfEditError("row", rowReason(plan.reason), { reason: plan.reason });
    }
    return plan;
  }

  /* ── 계획 적용 ── */

  applyPlan(draft, plan, { drawSeam = true } = {}) {
    const down = this.shift(plan.height);
    const clipped = new Set(plan.moveClips);
    const moved = new Map();
    for (const number of plan.move) {
      const id = this.idOf(number);
      moved.set(id, moved.get(id) || clipped.has(number));
    }
    for (const [id, withClip] of moved) draft.transform(id, down, withClip);
    const { left, right, end } = plan.region;
    // 새 선을 그리는 행 추가에서는 묶인 도형의 경계선을 제자리에 둔다
    const seam = plan.draw.length ? plan.at + 1.6 : plan.at - 1.6;
    for (const { id, top, bottom } of plan.stretch) {
      const bundle = this.bundles.has(id);
      const move = (y, x) => {
        if (!bundle) return y > plan.at - 1.6 ? y + plan.height : y;
        return y > seam && y < end && x > left && x < right ? y + plan.height : y;
      };
      this.stretch(draft, id, { top, bottom, by: plan.height, move, clip: clipped.has(id) });
    }
    this.moveMerged(draft, plan.kept ?? []);
    this.moveNotes(draft, plan.moveAnnotations, down);
    for (const line of plan.draw) {
      if (!drawSeam && line.y0 === line.y1) continue;
      draft.add(this.border(line));
    }
  }

  /** 선이 있는 도형은 점을 옮겨 굵기를 지키고, 나머지는 top을 붙잡고 세로로 늘린다 */
  stretch(draft, number, { top, bottom, by, move, clip, isSpare }) {
    const id = this.idOf(number);
    if (this.bundles.has(number) || (this.styles.get(number)?.stroke && !clip)) {
      const { frame } = this.reading;
      const back = invert(frame);
      const path = this.pathOf(number);
      if (isSpare && this.bundles.has(number)) dropLines(path, back, isSpare);
      const item = reshape(path, (x, y) => {
        const [across, down] = apply(back, x, y);
        return apply(frame, across, move(down, across));
      });
      draft.remove(id);
      draft.add(item);
      return;
    }
    const factor = 1 + by / (bottom - top);
    draft.transform(id, this.inPage([1, 0, 0, factor, 0, top * (1 - factor)]), clip);
  }

  /** 도형을 새 항목으로 옮겨 적은 것. 좌표는 matrix로 쪽 좌표가 된다 */
  pathOf(number) {
    const id = this.idOf(number);
    const { engine, originals, edit } = this.live;
    const own = edit.items.find((item) => item.id === id);
    if (own) return { ...own, id: undefined };
    const object = this.reading.objects.get(number);
    const matrix = multiply(engine.matrix(object), originals.get(id).outer);
    return { ...pathItem(engine, object), after: id, matrix };
  }

  border({ x0, y0, x1, y1, source }) {
    const style = this.styles.get(source);
    const thin = style.fill && !style.stroke;
    const width = thin ? Math.min(style.x1 - style.x0, style.y1 - style.y0) : style.weight;
    const { frame } = this.reading;
    return {
      type: "path",
      after: this.idOf(source),
      matrix: [1, 0, 0, 1, 0, 0],
      segments: [
        ["m", ...apply(frame, x0, y0)],
        ["l", ...apply(frame, x1, y1)],
      ],
      stroke: { color: style.color, width, cap: 0 },
      fill: null,
    };
  }

  moveNotes(draft, ids, matrix) {
    for (const id of ids) moveNoteIn(draft, this.live, id, matrix);
  }

  /* ── 행 안의 내용 ── */

  /** 행 안에 온전히 들어 있는 개체. 글자는 기준선으로, 나머지는 경계로 찾는다 */
  rowContents(table, index) {
    const top = table.ys[index];
    const bottom = table.ys[index + 1];
    const { input, analysis } = this.reading;
    const { page, borders } = tableScope(table, 0);
    const onEdge = (e) => !e.vertical && (e.p < top + 1.6 || e.p > bottom - 1.6);
    const edges = new Set(borders.filter(onEdge).map((e) => e.id));
    const inside = (o) =>
      o.y0 >= top - 1.2 &&
      o.y1 <= bottom + 1.2 &&
      o.x0 >= table.xs[0] - 1.5 &&
      o.x1 <= table.xs.at(-1) + 1.5;
    const flat = (o) =>
      o.y1 - o.y0 <= 2.2 && (edges.has(o.id) || o.y1 < top + 1.6 || o.y0 > bottom - 1.6);
    const objects = page.objects.filter((o) => o.kind !== 1 && inside(o) && !flat(o));
    const chars = page.chars.filter(
      (c) =>
        c.baseline > top && c.baseline <= bottom && c.x >= table.xs[0] && c.x < table.xs.at(-1),
    );
    return { top, bottom, objects, chars, input, analysis };
  }

  /** 칸 바탕색처럼 행마다 따로 칠한 면은 새 행에도 같은 것을 둔다 */
  copyFills(draft, table, index, by) {
    const { objects } = this.rowContents(table, index);
    for (const o of objects) {
      const style = this.styles.get(o.id);
      if (style?.fill) this.copyObject(draft, o.id, by);
    }
  }

  copyObject(draft, number, by) {
    const { engine, edit, originals } = this.live;
    const object = this.reading.objects.get(number);
    const id = this.idOf(number);
    const kind = engine.api.FPDFPageObj_GetType(object);
    const own = edit.items.find((item) => item.id === id);
    if (own || kind === 2) {
      const item = own ? { ...own, id: undefined } : this.pathOf(number);
      draft.add({ ...item, matrix: multiply(item.matrix, by) });
    } else if (kind === 3) {
      const matrix = multiply(engine.matrix(object), originals.get(id).outer);
      const crop = edit.changes.get(id)?.crop;
      draft.add({ type: "image", original: id, after: id, crop, matrix: multiply(matrix, by) });
    }
  }

  /* ── 명령 ── */

  /** 새 행의 순번을 돌려준다. position이 above면 row 위에 넣는다 */
  insert(draft, options) {
    const { table: tableIndex, row, copy = false } = options;
    const table = this.table(tableIndex);
    this.row(table, row);
    const { seam, model, top, height } = this.placeOf(table, options);
    const plan = this.requirePlan(tableIndex, seam, height, model);
    this.applyPlan(draft, plan);
    if (top) {
      const { objects, chars } = this.rowContents(table, 0);
      const borders = tableScope(table, 0).borders.filter((e) => e.vertical);
      const sides = new Set(borders.map((e) => e.id));
      const inside = objects.filter((o) => !sides.has(o.id) || o.x1 - o.x0 > 2.2);
      const ids = new Set([...inside, ...chars].map((o) => this.idOf(o.id)));
      for (const id of ids) draft.transform(id, this.shift(height));
      return this.inserted(tableIndex, plan, { row: 0, model: 0 });
    }
    const by = this.shift(table.ys[seam + 1] - table.ys[model]);
    if (copy) this.copyContents(draft, table, model, by);
    else this.copyFills(draft, table, model, by);
    return this.inserted(tableIndex, plan, { row: seam + 1, model });
  }

  inserted(tableIndex, plan, { row, model }) {
    return {
      row,
      height: plan.height,
      excess: this.excessOf(tableIndex, plan),
      smallest: this.smallest(this.table(tableIndex), model),
      fixed: this.fixedBelow(tableIndex, plan),
    };
  }

  copyContents(draft, table, index, by) {
    const { objects, chars } = this.rowContents(table, index);
    // 여러 행을 합친 칸의 내용은 한 행의 것이 아니므로 다시 넣지 않는다
    const covers = (c) => c.rowSpan > 1 && c.row <= index && c.row + c.rowSpan > index;
    const shared = table.cells.filter(covers);
    const isShared = (x) => shared.some((c) => x > c.x0 && x < c.x1);
    for (const o of objects) {
      if (!isShared((o.x0 + o.x1) / 2)) this.copyObject(draft, o.id, by);
    }
    const { frame } = this.reading;
    const [, dy] = apply(multiply(multiply(frame, by), invert(frame)), 0, 0);
    const lines = new Map();
    for (const c of inkOf(chars)) {
      if (isShared(c.x)) continue;
      const key = `${c.id} ${Math.round(c.baseline * 10)}`;
      if (!lines.has(key)) lines.set(key, []);
      lines.get(key).push(c);
    }
    for (const line of lines.values()) {
      this.text.recreate(draft, line, (x, y) => [x, y + dy], frame);
    }
  }

  remove(draft, { table: tableIndex, row }) {
    const table = this.table(tableIndex);
    this.row(table, row);
    if (!table.auto)
      throw new PdfEditError("row", rowReason(table.reason), { reason: table.reason });
    if (table.rows.length < 2) throw new PdfEditError("row", "마지막 남은 행은 지울 수 없습니다");
    const found = this.rowContents(table, row);
    const { top, bottom } = found;
    const height = bottom - top;
    // 다른 행까지 이어진 합친 칸은 내용을 남기고 높이만 줄인다
    const last = row === table.rows.length - 1;
    const kept = this.mergedShifts(table, last ? row - 1 : row, -height);
    const own = (o) => !kept.has(o.id);
    if (!last) {
      for (const [id, by] of this.mergedShifts(table, row - 1, -height)) kept.set(id, by);
    }
    const objects = found.objects.filter(own);
    const chars = found.chars.filter(own);
    this.moveMerged(draft, kept);
    const gone = new Set(objects.map((o) => this.idOf(o.id)));
    for (const id of gone) draft.remove(id);
    if (chars.length) this.text.clearChars(draft, chars);
    const texts = new Set(chars.map((c) => this.idOf(c.id)));
    const scope = tableScope(table, height);
    const up = this.shift(-height);
    const done = new Set([...gone, ...texts, ...[...kept.keys()].map((id) => this.idOf(id))]);
    const inTable = new Set(scope.borders.map((e) => e.id));
    // 위아래 선이 한자리에 겹치면 굵어 보이므로 바깥 테두리 쪽의 선만 남긴다
    const spare = this.spareLines(scope.borders, last ? [bottom, top] : [top, bottom]);
    const isSpare = (y, x0, x1) =>
      spare.some((e) => Math.abs(e.p - y) < 0.6 && e.a <= x0 + 1 && e.b >= x1 - 1);
    for (const o of scope.page.objects) {
      const id = this.idOf(o.id);
      if (done.has(id) || (scope.background.has(o.id) && !inTable.has(o.id))) continue;
      const own = scope.borders.filter((e) => e.id === o.id);
      if (own.length && own.every((e) => spare.includes(e))) {
        draft.remove(id);
        done.add(id);
        continue;
      }
      if (o.y1 <= bottom - 1.6 && !(o.y1 > top + 1.6)) continue;
      if (!inTable.has(o.id) && (o.y0 >= scope.end || outOfSide(o, scope))) continue;
      done.add(id);
      const onBottom = own.length && own.every((e) => !e.vertical && e.p > bottom - 1.6);
      if (onBottom || o.y0 >= bottom - 1.6) draft.transform(id, up, o.clipped);
      else if (o.y0 <= top + 1.6 && o.y1 >= bottom - 1.6) {
        const from = o.y0;
        const move = (y) => (y > top + 1.6 ? Math.max(top, y - height) : y);
        const shape = { top: from, bottom: o.y1, by: -height, move, clip: o.clipped, isSpare };
        if (o.y1 - from <= height + 0.1) draft.remove(id);
        else this.stretch(draft, o.id, shape);
      }
    }
    for (const note of scope.page.annotations) {
      if (note.unknown || outOfSide(note, scope)) continue;
      const middle = (note.y0 + note.y1) / 2;
      if (middle > top && middle < bottom) removeNoteIn(draft, note.id);
      else if (note.y0 >= bottom - 1 && note.y0 < scope.end) this.moveNotes(draft, [note.id], up);
    }
    return { row: Math.min(row, table.rows.length - 2), height };
  }

  /**
   * 지운 행의 두 경계가 한자리에 모일 때 겹쳐서 뺄 선. 되도록 kept 쪽을 남기고, 사각형의
   * 한 변처럼 따로 뺄 수 없는 선이면 맞은편 선을 뺀다
   */
  spareLines(borders, [kept, gone]) {
    const at = (y) => borders.filter((e) => !e.vertical && Math.abs(e.p - y) < 1.6);
    const pick = (y, other, cover, bundled) => {
      const covered = at(y).filter((e) => isCovered(e, e.p - y + other, cover));
      const alone = ({ id }) => borders.every((e) => e.id !== id || covered.includes(e));
      return covered.filter((e) => (bundled ? this.bundles.has(e.id) : alone(e)));
    };
    const first = pick(gone, kept, at(kept), false);
    const left = (y, dropped) => at(y).filter((e) => !dropped.includes(e));
    const second = pick(kept, gone, left(gone, first), false);
    const third = pick(gone, kept, left(kept, second), true);
    return [...first, ...second, ...third];
  }

  /** 행의 아래 경계를 by만큼 내린다. 칸의 글이 늘어났을 때 쓴다 */
  grow(draft, tableIndex, index, by) {
    const plan = this.requirePlan(tableIndex, index, by);
    const table = this.table(tableIndex);
    const at = table.ys[index + 1];
    const seam = new Set(plan.draw.filter((d) => d.y0 === d.y1).map((d) => d.source));
    const uprights = new Set(plan.draw.filter((d) => d.x0 === d.x1).map((d) => d.source));
    const moved = new Set(plan.move);
    const stretched = new Set(plan.stretch.map((s) => s.id));
    const { page } = tableScope(table, by);
    const extra = { move: [], stretch: [] };
    for (const number of new Set([...seam, ...uprights])) {
      if (moved.has(number) || stretched.has(number)) continue;
      const o = page.objects.find((x) => x.id === number);
      if (o.y1 - o.y0 <= 2.2) extra.move.push(number);
      else extra.stretch.push({ id: number, top: o.y0, bottom: o.y1 });
    }
    for (const o of page.objects) {
      const style = this.styles.get(o.id);
      const known = moved.has(o.id) || stretched.has(o.id) || seam.has(o.id) || uprights.has(o.id);
      if (known || !style?.fill || o.y1 - o.y0 < 3) continue;
      const inRow =
        Math.abs(o.y1 - at) < 1.6 && o.x0 >= table.xs[0] - 1.5 && o.x1 <= table.xs.at(-1) + 1.5;
      if (inRow) extra.stretch.push({ id: o.id, top: o.y0, bottom: o.y1 });
    }
    this.applyPlan(draft, {
      ...plan,
      move: [...plan.move, ...extra.move],
      stretch: [...plan.stretch, ...extra.stretch],
      draw: [],
    });
    return plan;
  }

  /** 계획대로 옮겼을 때 쪽 아래로 넘치는 길이 */
  excessOf(tableIndex, plan) {
    if (!plan.overflow) return 0;
    const { page } = tableScope(this.table(tableIndex), 0);
    const ids = new Set([...plan.move, ...plan.stretch.map((s) => s.id)]);
    const ends = page.objects.filter((o) => ids.has(o.id)).map((o) => o.y1);
    return Math.max(0, Math.max(plan.at, ...ends) + plan.height - (page.height - MARGIN));
  }

  /** 행 추가로 움직이지 않은 아래쪽 내용. 꼬리말과 쪽 번호가 여기에 든다 */
  fixedBelow(tableIndex, plan) {
    const { page } = tableScope(this.table(tableIndex), 0);
    const ids = new Set([...plan.move, ...plan.stretch.map((s) => s.id)]);
    const below = page.objects.filter((o) => !ids.has(o.id) && (o.y0 + o.y1) / 2 > plan.at);
    return new Set(below.map((o) => this.idOf(o.id)));
  }

  /** 글이 들어가는 데 필요한 행 높이 */
  smallest(table, index) {
    const chars = inkOf(this.rowContents(table, index).chars);
    if (!chars.length) return 12;
    const lines = chars.map((c) => c.baseline);
    const size = Math.max(...chars.map((c) => c.size));
    return Math.max(...lines) - Math.min(...lines) + size * 1.45;
  }

  slack(tableIndex, index) {
    const table = this.table(tableIndex);
    return Math.max(0, table.ys[index + 1] - table.ys[index] - this.smallest(table, index));
  }

  /** 낮춘 행의 글을 다시 세로 가운데 쪽으로 올린다 */
  liftRow(draft, tableIndex, index, by) {
    const table = this.table(tableIndex);
    const ids = new Set(this.rowContents(table, index).chars.map((c) => this.idOf(c.id)));
    for (const id of ids) draft.transform(id, this.shift(-by));
  }

  /* ── 글이 늘어날 자리 ── */

  /** 표 밖의 글 아래에 있는 내용을 다음 여백까지 내린다. 글을 두른 상자는 늘린다 */
  pushFrom(draft, block, by) {
    const page = orient(this.reading.input);
    const own = new Set(block.lines.flatMap((l) => l.chars.map((c) => c.id)));
    const bottom = block.box.y1;
    const area = { x0: block.box.x0, x1: Math.max(block.box.x1, block.left + block.width) };
    const scope = { low: bottom, done: new Set() };
    const objects = page.objects.filter((o) => !own.has(o.id)).sort((a, b) => a.y0 - b.y0);
    for (const o of objects) {
      const id = this.idOf(o.id);
      const beside = o.x1 <= area.x0 || o.x0 >= area.x1;
      if (beside || scope.done.has(id) || o.y1 <= bottom) continue;
      if (o.y0 < bottom - 1) {
        const frame = this.styles.get(o.id);
        const holds = o.y0 <= block.box.y0 && o.x0 <= area.x0 && o.x1 >= block.box.x1;
        const whole = o.y1 - o.y0 > page.height * 0.7;
        if (!frame || !holds || whole) continue;
        const factor = 1 + by / (o.y1 - o.y0);
        draft.transform(id, this.inPage([1, 0, 0, factor, 0, o.y0 * (1 - factor)]), o.clipped);
        scope.low = Math.max(scope.low, o.y1);
        scope.done.add(id);
        continue;
      }
      if (o.y0 - scope.low > by + 3) break;
      if (o.y1 + by > page.height) {
        throw new PdfEditError("overflow", "내용을 밀면 쪽을 넘칩니다", { choices: ["shrink"] });
      }
      draft.transform(id, this.shift(by), o.clipped);
      scope.low = Math.max(scope.low, o.y1);
      scope.done.add(id);
    }
    for (const note of page.annotations) {
      const beside = note.x1 <= area.x0 || note.x0 >= area.x1;
      if (note.unknown || beside || note.y0 < bottom - 1 || note.y0 > scope.low) continue;
      this.moveNotes(draft, [note.id], this.shift(by));
    }
  }

  /* ── 쪽 나누기 ── */

  /** 넘친 표를 행 경계에서 나눈다. first에는 위쪽만, second에는 아래쪽만 남긴다 */
  split(first, second, { table: tableIndex, fixed }) {
    const table = this.table(tableIndex);
    const scope = tableScope(table, 0);
    const { page } = scope;
    const limit = page.height - MARGIN;
    const seam = table.ys.findLastIndex((y) => y <= limit);
    if (seam < 1) throw new PdfEditError("overflow", "한 행이 쪽보다 높아 나눌 수 없습니다");
    const line = page.objects.find(
      (o) => o.y1 - o.y0 <= 2.2 && Math.abs((o.y0 + o.y1) / 2 - table.ys[seam]) < 1.6,
    );
    const middle = line ? (line.y0 + line.y1) / 2 : table.ys[seam];
    const cut = seam === table.ys.length - 1 ? middle + 1 : middle;
    const top = Math.min(table.ys[0], 50);
    const up = this.shift(top - cut);
    const done = new Set();
    for (const o of page.objects) {
      const id = this.idOf(o.id);
      if (done.has(id) || scope.background.has(o.id)) continue;
      done.add(id);
      if (fixed.has(id)) {
        second.remove(id);
        continue;
      }
      const onSeam = o.y1 - o.y0 <= 2.2 && Math.abs((o.y0 + o.y1) / 2 - cut) < 1.6;
      if (onSeam) second.transform(id, up, true);
      else if (o.y0 >= cut - 1.6) {
        first.remove(id);
        second.transform(id, up, true);
      } else if (o.y1 <= cut + 1.6) second.remove(id);
      else if (o.kind === 2) {
        const { y0, y1, clipped: clip } = o;
        const above = (y) => Math.min(y, cut);
        this.stretch(first, o.id, { top: y0, bottom: y1, by: cut - y1, move: above, clip });
        // 아래쪽은 끝을 붙잡고 줄인 뒤 새 쪽의 위로 올린다
        const below = (y) => Math.max(y, cut) - cut + top;
        this.stretch(second, o.id, { top: y1, bottom: y0, by: cut - y0, move: below, clip });
        second.transform(id, up, true);
      } else if ((o.y0 + o.y1) / 2 < cut) second.remove(id);
      else {
        first.remove(id);
        second.transform(id, up, true);
      }
    }
    for (const note of page.annotations) {
      if (note.unknown) continue;
      if ((note.y0 + note.y1) / 2 < cut) removeNoteIn(second, note.id);
      else {
        removeNoteIn(first, note.id);
        moveNoteIn(second, this.live, note.id, up);
      }
    }
    return { seam };
  }

  /* ── 칸 ── */

  cell(table, row, col) {
    const cell = table.cells.find(
      (c) => row >= c.row && row < c.row + c.rowSpan && col >= c.col && col < c.col + c.colSpan,
    );
    if (!cell) throw new PdfEditError("table", "칸을 찾지 못했습니다", { row, col });
    return cell;
  }

  blocksIn(cell) {
    return this.reading.blocks.filter(({ box, frame }) => {
      const [x, y] = [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2];
      return (
        frame === this.reading.frame && x > cell.x0 && x < cell.x1 && y > cell.y0 && y < cell.y1
      );
    });
  }

  /** 본뜰 칸에서 글이 가운데로부터 벗어난 거리. 행을 합친 칸이면 글이 놓인 행을 기준으로도 본다 */
  textOffset(table, source, block, cell) {
    const middle = (block.lines[0].y + block.lines.at(-1).y) / 2;
    const fromCenter = middle - (source.y0 + source.y1) / 2;
    if (source.rowSpan === 1) return fromCenter;
    const room = Math.max(0, (cell.y1 - cell.y0) / 2 - block.lines[0].size * 0.4);
    if (Math.abs(fromCenter) <= room) return fromCenter;
    const row = table.ys.findLastIndex((y) => y <= middle);
    const fromRow = middle - (table.ys[row] + table.ys[row + 1]) / 2;
    return Math.abs(fromRow) <= room ? fromRow : 0;
  }

  /** 빈 칸에 쓸 글의 모양을 같은 열의 가까운 칸에서, 없으면 같은 표의 글에서 따온다 */
  cellModel(table, cell) {
    const far = (c) => Math.abs(c.row - cell.row) + (c.row < cell.row ? 0 : 0.5) + (c.row ? 0 : 50);
    const filled = table.cells
      .filter((c) => c !== cell && this.blocksIn(c).length)
      .sort((a, b) => far(a) - far(b));
    const same = filled.find((c) => c.col === cell.col && c.colSpan === cell.colSpan);
    const source = same ?? filled[0];
    if (!source) throw new PdfEditError("table", "표에 글이 없어 글자 모양을 정할 수 없습니다");
    const [block] = this.blocksIn(source);
    const char = block.lines[0].chars.find((c) => c.char.trim());
    const style = this.text.styleOf(char);
    const size = block.lines[0].size;
    const measure = same
      ? measureSpacing(block, this.text.styleOf, (c) => this.text.naturalWidth(c))
      : { tracking: 0, space: null };
    const y = (cell.y0 + cell.y1) / 2 + this.textOffset(table, source, block, cell);
    const align = same ? block.align : "left";
    const before = same && align === "left" ? block.lines[0].x0 - source.x0 : 4;
    const after = same && align === "right" ? source.x1 - block.lines[0].x1 : 4;
    const [x0, x1] = [cell.x0 + before, cell.x1 - after];
    const line = { x0, x1, y, size, chars: [] };
    const shape = { kind: "paragraph", indent: 0, left: x0, unit: "word", justified: false, cell };
    const spacing = block.spacing || size * 1.45;
    return {
      style,
      block: { ...shape, align, spacing, size, measure, width: x1 - x0, lines: [line] },
    };
  }
}

/** 겹선 사이처럼 글자가 들어가지 않는 좁은 칸을 빼고 왼쪽부터 준다 */
export const writable = (cells) =>
  cells.filter((c) => c.x1 - c.x0 > 8).sort((a, b) => a.col - b.col);

const outOfSide = (o, scope) => scope.side && (o.x1 <= scope.left || o.x0 >= scope.right);

const REASONS = {
  "병합 또는 불완전한 행": "합친 칸이 걸친 행이라 새 행의 칸을 나눌 수 없습니다",
  "행 높이 부족": "행이 너무 낮아 같은 높이의 행을 넣을 수 없습니다",
  "삽입 경계 횡단 개체": "행 경계를 가로지르는 내용이 있어 벌리면 끊어집니다",
  "삽입 경계 횡단 주석": "행 경계를 가로지르는 주석이 있어 벌리면 어긋납니다",
  "불완전한 경계": "표의 선이 끊겨 있어 칸을 정할 수 없습니다",
  "복합 경로": "표의 선이 하나로 묶여 있어 일부만 옮길 수 없습니다",
  "선 없는 정렬 후보": "선이 없어 표의 범위를 정할 수 없습니다",
  "칸을 가로지르는 글": "글이 칸을 넘어 이어져 있어 표로 다룰 수 없습니다",
  "내용 배치 근거 부족": "칸에 든 내용이 적어 표인지 정할 수 없습니다",
};

export const rowReason = (reason) => REASONS[reason] ?? reason;

/* ── 주석 이동 ── */

export function moveNoteIn(draft, live, id, matrix) {
  if (!isOldNote(id)) {
    draft.setNotes(draft.notes.items.map((n) => (n.id === id ? moveNote(n, matrix) : n)));
    return;
  }
  const index = oldNoteIndex(id);
  const old = live.oldNotes[index];
  const rect = draft.notes.changes.get(index)?.rect ?? old.rect;
  const [x0, y0] = apply(matrix, rect.x0, rect.y0);
  const [x1, y1] = apply(matrix, rect.x1, rect.y1);
  const next = {
    x0: Math.min(x0, x1),
    y0: Math.min(y0, y1),
    x1: Math.max(x0, x1),
    y1: Math.max(y0, y1),
  };
  draft.changeNote(index, { rect: next });
}

export function removeNoteIn(draft, id) {
  if (isOldNote(id)) draft.changeNote(oldNoteIndex(id), { removed: true });
  else draft.setNotes(draft.notes.items.filter((n) => n.id !== id));
}

/** 선 e를 높이 y로 옮기면 그 자리의 선들(cover)에 모두 가려지는지 */
function isCovered(e, y, cover) {
  let reach = e.a;
  for (const c of [...cover].sort((a, b) => a.a - b.a)) {
    if (Math.abs(c.p - y) < 0.6 && c.a <= reach + 1) reach = Math.max(reach, c.b);
  }
  return reach >= e.b - 1;
}

/** 여러 선을 묶은 도형에서 겹치게 될 가로선만 뺀다. back은 쪽 좌표를 판정 좌표로 바꾼다 */
function dropLines(path, back, isSpare) {
  const toFrame = multiply(path.matrix, back);
  const parts = [];
  for (const segment of path.segments) {
    if (segment[0] === "m") parts.push([]);
    parts.at(-1)?.push(segment);
  }
  path.segments = parts
    .filter((part) => {
      if (part.length !== 2 || part[1][0] !== "l") return true;
      const [[x0, y0], [x1, y1]] = part.map(([, x, y]) => apply(toFrame, x, y));
      if (Math.abs(y0 - y1) > 0.1) return true;
      return !isSpare(y0, Math.min(x0, x1), Math.max(x0, x1));
    })
    .flat();
}
