// PDF 편집 명령: 글자·개체·표·주석·쪽·저장. 명령마다 되돌리기 한 단위가 된다.
// 좌표는 모두 화면에 보이는 쪽(회전 적용)의 왼쪽 위를 0으로 하는 pt 단위다
import { mergeBlocks } from "./blocks.js";
import { newPage, replaceAt } from "./core.js";
import { Draft, nextId } from "./edits.js";
import { PdfEditError } from "./engine.js";
import { describeFont, rejectLost } from "./faces.js";
import { orient } from "./judge.js";
import { IDENTITY, apply, boxOf, invert, multiply, scaleOf } from "./matrix.js";
import { fitMatrix, isOldNote, moveNote, noteBounds, oldNoteIndex } from "./notes.js";
import { QuerySession, lineBox, rectOf } from "./queries.js";
import { buildFile, buildPlain, protect } from "./save.js";
import { newShape } from "./shapes.js";
import { TableTool, moveNoteIn, removeNoteIn, writable } from "./tables.js";
import { TextTool } from "./textedit.js";
import { buildItems, placeLines } from "./typeset.js";
import { newlyOutside, readPlaces, verify } from "./verify.js";

const MARKS = ["highlight", "underline", "strikeout", "squiggly"];
const BLACK = [0, 0, 0, 255];
const DEFAULT_COLORS = { highlight: [255, 222, 64, 255], text: [255, 222, 64, 255] };

const isNoteId = (id) => /^[oa]\d+$/.test(id);
const boxFrom = ({ x, y, width, height }) => ({ x0: x, y0: y, x1: x + width, y1: y + height });

export class PdfEditSession extends QuerySession {
  /* ── 글자 ── */

  findBlock(live, id) {
    const block = live.reading.blocks.find((b) => b.id === id);
    if (!block) throw new PdfEditError("block", "글을 찾지 못했습니다", { block: id });
    return block;
  }

  blockWith(live, members) {
    const { blocks, ownerOf } = live.reading;
    return blocks.find((b) => b.lines.some((l) => l.chars.some((c) => members.has(ownerOf(c)))));
  }

  /**
   * change: { text, style: { size, color, bold, italic, font }, range: [시작, 끝], align, width }.
   * fit은 늘어난 글이 다른 내용과 겹칠 때의 처리다. 없으면 겹침만 알리고,
   * "push"는 아래 내용을 밀고, "shrink"는 글자를 줄인다
   */
  editText(index, id, change) {
    return this.command(
      "content",
      async () => {
        const live = this.page(index);
        const block = this.findBlock(live, id);
        const before = this.pageState(index);
        const was = this.boxesBefore(block, change.merge);
        let result = await this.rewriteBlock(index, block, change, was);
        if (result.overlap && change.fit === "shrink") {
          for (let scale = 0.95; scale > 0.45 && result.overlap; scale -= 0.05) {
            this.restore(index, before);
            const again = this.findBlock(this.page(index), id);
            result = await this.rewriteBlock(index, again, { ...change, scale }, was);
          }
        }
        if (result.overlap && change.fit === "push") {
          const by = result.overlap.by;
          const written = this.pageState(index);
          this.restore(index, before);
          try {
            this.pushBelow(index, id, by);
          } catch (error) {
            // 벌릴 수 없는 행이어도 글은 고쳐지고, 겹친 자리는 overlap으로 알린다
            if (error.code !== "row") throw error;
            this.restore(index, written);
            this.typing = { state: this.state, boxes: was, merge: change.merge };
            return this.withOutside(index, result);
          }
          const moved = this.findBlock(this.page(index), id);
          result = await this.rewriteBlock(index, moved, change);
          this.typing = null;
          return this.withOutside(index, result);
        }
        this.typing = { state: this.state, boxes: was, merge: change.merge };
        return this.withOutside(index, result);
      },
      change.merge,
    );
  }

  /** 겹침을 견줄 처음 자리. 한 묶음으로 이어 치는 동안에는 치기 시작할 때의 자리를 지킨다 */
  boxesBefore(block, merge) {
    const goesOn = merge && merge === this.typing?.merge && this.typing.state === this.state;
    return goesOn ? this.typing.boxes : block.lines.map(lineBox);
  }

  restore(index, page) {
    this.state = { ...this.state, pages: replaceAt(this.state.pages, index, [page]) };
  }

  async rewriteBlock(index, block, change, was = block.lines.map(lineBox)) {
    const live = this.page(index);
    const draft = new Draft(live.edit);
    const tool = new TextTool(live);
    const shift = this.centeredShift(block, change, live);
    const probe = shift ? await tool.rewrite(new Draft(live.edit), block, change) : null;
    const lines = probe ? probe.lines : 0;
    const options = probe ? { ...change, shift: shift(lines) } : change;
    const { members, substitutes, missing } = await tool.rewrite(draft, block, options);
    this.commit(index, draft);
    const next = this.page(index);
    const made = members.size ? this.blockWith(next, members) : null;
    // 글자를 줄일 때는 살짝 닿는 것도 남기지 않는다
    const overlap = made && this.overlapOf(was, next, made, change.scale ? 0 : 1);
    return { block: made?.id ?? null, substitutes, missing, overlap };
  }

  /** 세로 가운데에 놓인 칸의 글은 줄 수가 바뀌면 다시 가운데로 맞춘다 */
  centeredShift(block, { text }, live) {
    if (text == null || !block.cell || block.frame !== live.reading.frame) return null;
    const above = block.box.y0 - block.cell.y0;
    const below = block.cell.y1 - block.box.y1;
    if (Math.abs(above - below) > block.lines[0].size * 0.5) return null;
    const spacing = block.spacing || block.lines[0].size * 1.45;
    return (count) => {
      const by = ((block.lines.length - count) * spacing) / 2;
      return Math.max(by, 1 - above);
    };
  }

  /** 새로 늘어난 자리에 다른 내용이 있으면 그 내용과 밀어야 할 거리를 준다 */
  overlapOf(was, live, block, slack = 1) {
    const { input, numbers, analysis, frame } = live.reading;
    if (block.frame !== frame) return null;
    const members = new Set(block.lines.flatMap((line) => line.chars.map((c) => c.id)));
    const grown = block.lines.map(lineBox);
    const touches = (a, b) =>
      a.x0 < b.x1 - 1 && b.x0 < a.x1 - 1 && a.y0 < b.y1 - slack && b.y0 < a.y1 - slack;
    const list = orient(input).objects.filter((o) => {
      // 공백만 있는 개체는 보이는 모양이 없다
      const isInkless = o.kind === 1 && o.x1 - o.x0 < 0.01 && o.y1 - o.y0 < 0.01;
      if (members.has(o.id) || isInkless) return false;
      const box = o.kind === 1 ? { ...o, y0: o.y0 + slack, y1: o.y1 - slack } : o;
      return grown.some((g) => touches(g, box)) && !was.some((w) => touches(w, box));
    });
    const bottom = Math.max(...grown.map((g) => g.y1));
    const by = bottom - Math.max(...was.map((w) => w.y1));
    const lower = by > 0.5;
    const over = block.cell && lower ? bottom - (block.cell.y1 - 1) : 0;
    const outOfPage = lower && bottom > analysis.height - 6;
    if (!list.length && over <= 0 && !outOfPage) return null;
    return {
      by: Math.max(by, over),
      outOfPage,
      outOfCell: over > 0,
      objects: list.map((o) => ({ id: numbers.get(o.id).id, ...rectOf(live.viewBox(frame, o)) })),
    };
  }

  /** 글이 늘어날 자리를 만든다. 칸 안이면 행을 늘리고, 아니면 아래 내용을 내린다 */
  pushBelow(index, id, by) {
    const live = this.page(index);
    const block = this.findBlock(live, id);
    const { analysis } = live.reading;
    const draft = new Draft(live.edit);
    const tool = new TableTool(live, new TextTool(live));
    const table = analysis.tables.findIndex((t) => t.auto && t.cells.includes(block.cell));
    if (table >= 0) {
      const { row, rowSpan } = block.cell;
      tool.grow(draft, table, row + rowSpan - 1, by);
    } else tool.pushFrom(draft, block, by);
    this.commit(index, draft);
  }

  deleteText(index, id) {
    return this.editText(index, id, { text: "" });
  }

  /** 사용자가 고른 여러 줄을 한 문단으로 묶는다 */
  mergeText(index, ids) {
    return this.command("content", async () => {
      const live = this.page(index);
      const blocks = ids.map((id) => this.findBlock(live, id));
      if (blocks.some((b) => b.frame !== blocks[0].frame)) {
        throw new PdfEditError("merge", "방향이 다른 글은 한 문단으로 묶을 수 없습니다");
      }
      const draft = new Draft(live.edit);
      const members = new TextTool(live).isolate(draft, blocks);
      const size = Math.max(...blocks.flatMap((b) => b.lines.map((l) => l.x1 - l.x0)));
      const { indent, align, unit, spacing } = mergeBlocks(blocks);
      draft.group({ members, kind: "paragraph", width: size, indent, align, unit, spacing });
      this.commit(index, draft);
      return { block: this.blockWith(this.page(index), members).id };
    });
  }

  /** 문단을 줄 단위로 나눈다 */
  splitText(index, id) {
    return this.command("content", async () => {
      const live = this.page(index);
      const draft = new Draft(live.edit);
      const members = new TextTool(live).isolate(draft, [this.findBlock(live, id)]);
      draft.group({ members, split: true });
      this.commit(index, draft);
    });
  }

  /** 글을 새로 넣는다. y는 글의 위쪽이다. width가 있으면 그 폭에서 줄을 나눈다 */
  addText(
    index,
    { x, y, text, width, size = 11, color = BLACK, font = "", bold = false, align, merge },
  ) {
    return this.command(
      "content",
      async () => {
        const live = this.page(index);
        const spec = { x, y, text, width, size, color, font, bold, align };
        const { items, lines } = await this.layoutText(live, spec);
        const draft = new Draft(live.edit);
        const members = new Set(items.map((item) => draft.add(item)));
        const kind = width || lines > 1 ? "paragraph" : "line";
        const shape = { indent: 0, spacing: size * 1.45, unit: "word", align: align ?? "left" };
        draft.group({ members, kind, text, width: width ?? 0, justified: false, ...shape });
        this.commit(index, draft);
        const written = this.blockWith(this.page(index), members);
        return this.withOutside(index, { block: written?.id ?? null });
      },
      merge,
    );
  }

  async layoutText(live, { x, y, text, width, size, color, font = "", bold = false, align }) {
    const frame = multiply([1, 0, 0, 1, x, y], invert(live.reading.toView));
    const request = { ...describeFont(font), bold };
    const style = {
      after: null,
      source: null,
      inherit: false,
      font: null,
      size,
      linear: multiply([1, 0, 0, -1, 0, 0], frame).slice(0, 4),
      color,
      rgba: color,
      mode: 0,
      outline: null,
      request,
      wanted: request,
    };
    const chars = Array.from(text, (char, from) => ({ char, style, from, slot: null }));
    await new TextTool(live).resolve(chars, { tracking: 0, space: null });
    const block = {
      kind: "paragraph",
      align: width ? (align ?? "left") : "left",
      indent: 0,
      left: 0,
      spacing: size * 1.45,
      unit: "word",
      lines: [{ x0: 0, x1: width ?? 0, y: size * 0.95, size, chars: [] }],
    };
    const lines = placeLines(block, chars, { width: width ?? Infinity });
    const items = buildItems(
      lines.flatMap((l) => l.chars),
      frame,
    );
    return { items, lines: lines.length };
  }

  /* ── 개체 ── */

  /** 글 묶음은 그 안의 개체로 풀고, 주석과 나머지 개체를 가른다 */
  selection(live, draft, ids) {
    const { reading } = live;
    const known = new Set([...reading.numbers.values()].map((owner) => owner?.id));
    const blocks = ids.filter((id) => id.includes("@")).map((id) => this.findBlock(live, id));
    const plain = ids.filter((id) => !id.includes("@"));
    const notes = plain.filter((id) => isNoteId(id));
    const objects = new Set(plain.filter((id) => !notes.includes(id)));
    for (const id of objects) {
      if (!known.has(id)) throw new PdfEditError("object", "개체를 찾지 못했습니다", { id });
    }
    if (blocks.length) for (const id of new TextTool(live).isolate(draft, blocks)) objects.add(id);
    return { objects, notes };
  }

  /**
   * 화면 좌표의 matrix로 옮기거나 늘리거나 돌린다. 글과 주석도 함께 고를 수 있다.
   * 돌려주는 outside는 이번 편집들로 쪽 밖에 나가 잘리는 글자다
   */
  transform(index, ids, matrix, { merge } = {}) {
    const onlyNotes = ids.every((id) => isNoteId(id));
    return this.command(
      onlyNotes ? "annotate" : "content",
      async () => {
        const live = this.page(index);
        const draft = new Draft(live.edit);
        const { objects, notes } = this.selection(live, draft, ids);
        const { toView } = live.reading;
        const change = multiply(multiply(toView, matrix), invert(toView));
        for (const id of objects) draft.transform(id, change, true);
        for (const id of notes) moveNoteIn(draft, live, id, change);
        const scale = scaleOf(matrix);
        if (Math.abs(scale - 1) > 1e-6) {
          draft.groups = draft.groups.map((group) =>
            [...group.members].some((id) => objects.has(id))
              ? { ...group, width: group.width * scale, spacing: group.spacing * scale }
              : group,
          );
        }
        this.commit(index, draft);
        return this.withOutside(index, {});
      },
      merge,
    );
  }

  move(index, ids, dx, dy, options) {
    return this.transform(index, ids, [1, 0, 0, 1, dx, dy], options);
  }

  /** 고른 것 전체를 감싼 상자 from을 to에 맞춘다 */
  resize(index, ids, from, to, options) {
    return this.transform(index, ids, fitMatrix(boxFrom(from), boxFrom(to)), options);
  }

  /** 가운데를 중심으로 시계 방향으로 돌린다 */
  rotate(index, ids, degrees, center, options) {
    const angle = (degrees * Math.PI) / 180;
    const [c, s] = [Math.cos(angle), Math.sin(angle)];
    const turn = [c, s, -s, c, 0, 0];
    const about = multiply(multiply([1, 0, 0, 1, -center.x, -center.y], turn), [
      1,
      0,
      0,
      1,
      center.x,
      center.y,
    ]);
    return this.transform(index, ids, about, options);
  }

  remove(index, ids) {
    const onlyNotes = ids.every((id) => isNoteId(id));
    return this.command(onlyNotes ? "annotate" : "content", async () => {
      const live = this.page(index);
      const draft = new Draft(live.edit);
      const { objects, notes } = this.selection(live, draft, ids);
      for (const id of objects) draft.remove(id);
      for (const id of notes) this.removeNote(draft, live, id);
      this.commit(index, draft);
    });
  }

  /** 도형의 색과 굵기. fill이나 stroke를 null로 주면 그 부분을 그리지 않는다 */
  styleShape(index, id, { fill, stroke, strokeWidth, merge }) {
    return this.command(
      "content",
      async () => {
        const live = this.page(index);
        const draft = new Draft(live.edit);
        const own = live.edit.items.find((item) => item.id === id);
        if (own) {
          const next = {};
          if (fill !== undefined) next.fill = fill;
          const line = { color: BLACK, width: 1, ...own.stroke };
          if (stroke) line.color = stroke;
          if (strokeWidth != null) line.width = strokeWidth / (scaleOf(own.matrix) || 1);
          if (stroke || strokeWidth != null) next.stroke = line;
          if (stroke === null) next.stroke = null;
          draft.change(id, next);
        } else {
          const now = this.objects(index).find((o) => o.id === id);
          if (now?.kind !== "path")
            throw new PdfEditError("object", "도형을 찾지 못했습니다", { id });
          const patch = {};
          if (fill) patch.fill = fill;
          if (stroke) patch.stroke = stroke;
          if (strokeWidth != null) patch.strokeWidth = strokeWidth;
          const paint = {
            fill: fill === undefined ? !!now.fill : !!fill,
            stroke: stroke === undefined ? !!now.stroke : !!stroke,
          };
          if (paint.fill !== !!now.fill || paint.stroke !== !!now.stroke) patch.paint = paint;
          draft.change(id, patch);
        }
        this.commit(index, draft);
      },
      merge,
    );
  }

  /** shape은 line·rect·ellipse, points는 [x0, y0, x1, y1] */
  addShape(index, { shape, points, fill = null, stroke = null, strokeWidth = 1 }) {
    return this.command("content", async () => {
      const live = this.page(index);
      const draft = new Draft(live.edit);
      const line = stroke && { color: stroke, width: strokeWidth };
      const edges = [...live.toPage(points[0], points[1]), ...live.toPage(points[2], points[3])];
      const id = draft.add(newShape({ shape, points: edges, fill, stroke: line }));
      this.commit(index, draft);
      return { id };
    });
  }

  /** image는 JPEG·PNG 바이트나 { width, height, rgba }. 높이를 빼면 비율대로 정한다 */
  addImage(index, { image, x, y, width, height }) {
    return this.command("content", async () => {
      const live = this.page(index);
      const draft = new Draft(live.edit);
      const { key, matrix } = this.placeImage(live, { image, x, y, width, height });
      const id = draft.add({ type: "image", image: key, after: null, matrix });
      this.commit(index, draft);
      return { id };
    });
  }

  placeImage(live, { image, x, y, width, height }) {
    const key = this.pictures.add(image);
    const picture = this.pictures.get(key);
    const tall = height ?? (width * picture.height) / picture.width;
    const view = [width, 0, 0, -tall, x, y + tall];
    return { key, matrix: multiply(view, invert(live.reading.toView)) };
  }

  imageItem(live, id) {
    const own = live.edit.items.find((item) => item.id === id && item.type === "image");
    if (own) return { own, matrix: own.matrix };
    const { engine } = this;
    const original = live.originals.get(id);
    const isImage = original && engine.api.FPDFPageObj_GetType(original.object) === 3;
    if (!isImage) throw new PdfEditError("image", "이미지를 찾지 못했습니다", { id });
    const [object] = [...live.owners].findLast(([, owner]) => owner.id === id);
    return { matrix: live.imageMatrix(id, object) };
  }

  /** 원래 자리에 다른 이미지를 넣는다. fit이 contain이면 비율을 지키고 stretch면 꽉 채운다 */
  replaceImage(index, id, image, { fit = "contain" } = {}) {
    return this.command("content", async () => {
      const live = this.page(index);
      const draft = new Draft(live.edit);
      const { own, matrix: full } = this.imageItem(live, id);
      // 잘라 둔 자리에는 보이는 부분에 맞춰 넣는다
      const [x0, y0, x1, y1] = live.cropOf(id) ?? [0, 0, 1, 1];
      const matrix = multiply([x1 - x0, 0, 0, y1 - y0, x0, y0], full);
      const key = this.pictures.add(image);
      const picture = this.pictures.get(key);
      const wide = Math.hypot(matrix[0], matrix[1]);
      const tall = Math.hypot(matrix[2], matrix[3]);
      let inner = IDENTITY;
      if (fit === "contain" && wide && tall) {
        const scale = Math.min(wide / picture.width, tall / picture.height);
        const w = (picture.width * scale) / wide;
        const h = (picture.height * scale) / tall;
        inner = [w, 0, 0, h, (1 - w) / 2, (1 - h) / 2];
      }
      const after = own ? own.after : id;
      const item = { type: "image", image: key, after, matrix: multiply(inner, matrix) };
      let made = id;
      if (own) draft.change(id, { ...item, original: undefined, crop: undefined });
      else {
        draft.remove(id);
        made = draft.add(item);
      }
      this.commit(index, draft);
      return { id: made };
    });
  }

  /** 남길 부분을 이미지 안의 비율 { x0, y0, x1, y1 }로 정한다. 왼쪽 위가 0이다. null이면 되살린다 */
  cropImage(index, id, area) {
    return this.command("content", async () => {
      const live = this.page(index);
      const draft = new Draft(live.edit);
      this.imageItem(live, id);
      draft.change(id, { crop: area ? [area.x0, 1 - area.y1, area.x1, 1 - area.y0] : undefined });
      this.commit(index, draft);
    });
  }

  /** 이미지의 원본 크기 화소와, JPEG이면 원래 바이트 */
  exportImage(index, id) {
    const live = this.page(index);
    const { own } = this.imageItem(live, id);
    if (own?.image) {
      const picture = this.pictures.get(own.image);
      return { ...this.pixels(picture), jpeg: picture.jpeg?.bytes ?? null };
    }
    const { object } = live.originals.get(own?.original ?? id);
    return {
      ...this.pictures.pixelsOf(live.handle, live.page, object),
      jpeg: this.rawJpeg(object),
    };
  }

  rawJpeg(object) {
    const { engine } = this;
    const { api } = engine;
    const read = (p, n) => api.FPDFImageObj_GetImageFilter(object, 0, p, n);
    const count = api.FPDFImageObj_GetImageFilterCount(object);
    if (count !== 1 || engine.text(read, false) !== "DCTDecode") return null;
    const size = api.FPDFImageObj_GetImageDataRaw(object, 0, 0);
    const pointer = engine.allocate(size);
    api.FPDFImageObj_GetImageDataRaw(object, pointer, size);
    const bytes = engine.bytes(pointer, size).slice();
    engine.free(pointer);
    return bytes;
  }

  /* ── 표 ── */

  /**
   * 행을 넣는다. cells는 새로 생기는 칸에 왼쪽부터 넣을 글이고, copy면 그 행의 내용까지 복제한다.
   * 쪽을 넘치면 overflow에 정한 방법("shrink" 행을 낮춤, "newPage" 새 쪽)을 쓰고,
   * 정하지 않았으면 고르라는 오류를 낸다
   */
  insertRow(index, options) {
    return this.command("content", async () => {
      const { cells, overflow } = options;
      const before = this.pageState(index);
      const edge = this.edgeOf(index, options.table);
      let result = this.applyRow(index, options);
      let place = { page: index, table: this.tableAt(index, edge), row: result.row };
      const texts = this.placeCells(index, place, cells);
      if (result.excess > 0) {
        if (!overflow) {
          throw new PdfEditError("overflow", "행을 넣으면 아래 내용이 쪽을 넘칩니다", {
            choices: ["shrink", "newPage"],
          });
        }
        if (overflow === "shrink") {
          this.restore(index, before);
          result = this.shrinkRows(index, options, result, edge);
        }
      }
      for (const [col, text] of texts) {
        await this.setCell(index, { ...place, table: this.tableAt(index, edge), col, text });
      }
      place.table = this.tableAt(index, edge);
      if (result.excess > 0 && overflow === "newPage") {
        place = this.splitPage(index, place.table, result);
      }
      return place;
    });
  }

  edgeOf(index, number) {
    const table = this.page(index).reading.analysis.tables[number];
    if (!table) throw new PdfEditError("table", "표를 찾지 못했습니다", { table: number });
    return { left: table.xs[0], right: table.xs.at(-1), top: table.ys[0] };
  }

  /** 고친 쪽을 다시 판정하면 표의 번호가 달라질 수 있어, 바뀌지 않는 위쪽 선으로 다시 찾는다 */
  tableAt(index, { left, right, top }) {
    const { tables } = this.page(index).reading.analysis;
    const far = ({ auto, xs, ys }) =>
      (auto ? 0 : 1) + Math.hypot(xs[0] - left, ys[0] - top) + Math.abs(xs.at(-1) - right);
    const nearest = tables.reduce((a, b) => (far(b) < far(a) ? b : a), tables[0]);
    return tables.indexOf(nearest);
  }

  /**
   * 넣을 글을 새 행의 칸에 왼쪽부터 짝짓는다. 합친 칸이 이어져 칸이 모자라면 어느 값을 버릴지
   * 정할 수 없으므로 행을 넣지 않고 알린다
   */
  placeCells(index, { table: number, row }, cells = []) {
    const table = this.page(index).reading.analysis.tables[number];
    const own = table.cells.filter((c) => c.row === row && c.rowSpan === 1);
    const columns = writable(own).map((c) => c.col);
    const texts = [...cells].map((text, i) => [columns[i], text]).filter(([, text]) => text);
    if (texts.some(([col]) => col == null)) {
      const message = `새 행에서 글을 넣을 수 있는 칸은 ${columns.length}개입니다`;
      throw new PdfEditError("cells", message, { columns, count: cells.length });
    }
    return texts;
  }

  applyRow(index, options) {
    const live = this.page(index);
    const draft = new Draft(live.edit);
    const result = new TableTool(live, new TextTool(live)).insert(draft, options);
    this.commit(index, draft);
    return result;
  }

  /** 새 행을 글이 들어갈 만큼만 낮추고, 그래도 모자라면 다른 행의 남는 높이를 줄인다 */
  shrinkRows(index, options, { excess, height, smallest }, edge) {
    const result = this.applyRow(index, {
      ...options,
      height: Math.max(smallest, height - excess),
    });
    let rest = result.excess;
    for (let row = Infinity; rest > 0.1 && row > 0; row--) {
      const live = this.page(index);
      const draft = new Draft(live.edit);
      const tool = new TableTool(live, new TextTool(live));
      const table = this.tableAt(index, edge);
      row = Math.min(row, tool.table(table).rows.length - 1);
      const by = Math.min(rest, tool.slack(table, row));
      if (by < 0.5) continue;
      tool.grow(draft, table, row, -by);
      tool.liftRow(draft, table, row, by / 2);
      this.commit(index, draft);
      rest -= by;
    }
    if (rest > 0.1) {
      const message = "행 높이를 줄여도 쪽을 넘칩니다";
      throw new PdfEditError("overflow", message, { choices: ["newPage"] });
    }
    return result;
  }

  /** 넘친 부분을 행 경계에서 잘라 바로 뒤 새 쪽으로 옮긴다 */
  splitPage(index, table, { row, fixed }) {
    const live = this.page(index);
    const first = new Draft(live.edit);
    const second = new Draft(live.edit);
    const tool = new TableTool(live, new TextTool(live));
    const { seam } = tool.split(first, second, { table, fixed });
    const page = this.pageState(index);
    const next = { ...page, uid: nextId("page"), edit: second.done() };
    const edge = this.edgeOf(index, table);
    this.commit(index, first);
    this.setPages(replaceAt(this.state.pages, index + 1, [next], 0));
    if (row < seam) return { page: index, table: this.tableAt(index, edge), row };
    // 옮긴 부분은 새 쪽의 맨 위에 놓인다
    return {
      page: index + 1,
      table: this.tableAt(index + 1, { ...edge, top: 0 }),
      row: row - seam,
    };
  }

  duplicateRow(index, options) {
    return this.insertRow(index, { ...options, copy: true });
  }

  deleteRow(index, options) {
    return this.command("content", async () => {
      const live = this.page(index);
      const draft = new Draft(live.edit);
      new TableTool(live, new TextTool(live)).remove(draft, options);
      this.commit(index, draft);
    });
  }

  /** 칸에 글을 넣거나 바꾼다. 빈 칸은 같은 열의 가까운 칸과 같은 모양·정렬로 쓴다 */
  setCell(index, { table: number, row, col, text, merge }) {
    return this.command(
      "content",
      async () => {
        const live = this.page(index);
        const text_ = new TextTool(live);
        const tool = new TableTool(live, text_);
        const table = tool.table(number);
        const cell = tool.cell(table, row, col);
        const inside = tool.blocksIn(cell);
        const edge = this.edgeOf(index, number);
        if (inside.length) {
          const done = await this.editText(index, inside[0].id, { text, fit: "push" });
          return { ...done, table: this.tableAt(index, edge) };
        }
        const { block, style } = tool.cellModel(table, cell);
        const chars = Array.from(text, (char, from) => ({ char, style, from, slot: null }));
        await text_.resolve(chars, block.measure);
        const lines = placeLines(block, chars, { width: Math.max(block.width, block.size * 2) });
        const extra = lines.at(-1).y + block.size * 0.3 - (cell.y1 - 1);
        const items = buildItems(
          lines.flatMap((l) => l.chars),
          live.reading.frame,
        );
        const draft = new Draft(live.edit);
        if (extra > 0) tool.grow(draft, number, cell.row + cell.rowSpan - 1, extra);
        const members = new Set(items.map((item) => draft.add(item)));
        const { width, align, spacing } = block;
        const kind = lines.length > 1 ? "paragraph" : "line";
        const shape = { indent: 0, unit: "word", justified: false };
        draft.group({ members, kind, text, width, align, spacing, ...shape });
        this.commit(index, draft);
        const written = this.blockWith(this.page(index), members);
        const found = { block: written?.id ?? null, table: this.tableAt(index, edge) };
        return this.withOutside(index, found);
      },
      merge,
    );
  }

  /* ── 주석 ── */

  /**
   * type별로 쓰는 값: 형광펜·밑줄·취소선·물결은 block과 range 또는 boxes(줄마다 하나), 그리기(ink)와 서명(stamp)은
   * strokes([[x, y], …]의 목록) 또는 image, 글상자(freetext)는 box와 text·size·align,
   * 사각형·원은 box, 선은 line과 arrow, 메모(text)는 x·y와 contents
   */
  addAnnotation(index, spec) {
    return this.command("annotate", async () => {
      const live = this.page(index);
      const note = await this.makeNote(index, live, spec);
      const draft = new Draft(live.edit);
      draft.setNotes([...draft.notes.items, note]);
      this.commit(index, draft);
      return { id: note.id };
    });
  }

  async makeNote(index, live, spec) {
    const { type } = spec;
    const time = Date.now();
    const { toView } = live.reading;
    const back = invert(toView);
    const at = ([x, y]) => apply(back, x, y);
    const note = {
      width: type === "ink" || type === "stamp" ? 2 : 1.5,
      color: DEFAULT_COLORS[type] ?? [220, 38, 38, 255],
      fill: null,
      contents: "",
      author: "",
      ...spec,
      id: nextId("a"),
      name: crypto.randomUUID(),
      created: time,
      modified: time,
    };
    if (MARKS.includes(type)) {
      note.quads = spec.block
        ? this.rangeQuads(live, spec)
        : this.boxQuads(index, live, spec.boxes);
      delete note.boxes;
    }
    if (spec.strokes) note.strokes = spec.strokes.map((points) => points.map(at));
    if (spec.line) note.line = [...at(spec.line.slice(0, 2)), ...at(spec.line.slice(2))];
    if (type === "text") note.at = at([spec.x, spec.y]);
    if (spec.box) note.rect = boxOf(back, boxFrom(spec.box));
    if (spec.image) {
      const { x, y, width, height } = spec.box;
      const placed = this.placeImage(live, { image: spec.image, x, y, width, height });
      note.image = placed.key;
      note.matrix = placed.matrix;
    }
    if (type === "freetext") {
      Object.assign(note, { color: spec.color ?? BLACK, size: spec.size ?? 11 });
      return this.layoutNote(live, note);
    }
    return { ...note, rect: noteBounds(note, live.upright) };
  }

  /** 글의 range 부분을 줄마다 감싼 네 점. 기울거나 세운 글도 글줄을 따라간다 */
  rangeQuads(live, { block: id, range: [from, to] = [0, Infinity] }) {
    const { frame, slots, lines } = this.findBlock(live, id);
    const rows = new Map();
    slots.slice(from, to).forEach(({ source, row }) => {
      if (!source) return;
      if (!rows.has(row)) rows.set(row, []);
      rows.get(row).push(source);
    });
    if (!rows.size) throw new PdfEditError("annotation", "표시할 글자를 고르지 않았습니다");
    return [...rows].map(([row, chars]) => {
      const { y0, y1 } = lineBox(lines[row]);
      const x0 = Math.min(...chars.map((c) => c.x0));
      const x1 = Math.max(...chars.map((c) => c.x1));
      const edges = [x0, y0, x1, y0, x0, y1, x1, y1];
      return edges.flatMap((x, i) => (i % 2 ? [] : apply(frame, x, edges[i + 1])));
    });
  }

  /** 화면에서 그은 상자. 그 자리의 글이 세워져 있으면 글의 방향으로 네 점의 차례를 정한다 */
  boxQuads(index, live, boxes) {
    const back = invert(live.reading.toView);
    const words = this.blocks(index);
    return boxes.map((box) => {
      const { x, y, width, height } = box;
      const middle = { x: x + width / 2, y: y + height / 2 };
      const inside = (l) =>
        middle.x > l.x && middle.x < l.x + l.width && middle.y > l.y && middle.y < l.y + l.height;
      const angle = words.find((b) => b.lines.some(inside))?.angle ?? 0;
      const edges = [
        [x, y],
        [x + width, y],
        [x + width, y + height],
        [x, y + height],
      ];
      const turn = ((Math.round(angle / 90) % 4) + 4) % 4;
      const [a, b, c, d] = edges.map((_, i) => apply(back, ...edges[(i + turn) % 4]));
      return [...a, ...b, ...d, ...c];
    });
  }

  /** 글상자의 글을 상자 폭에 맞춰 나누고, 넘치면 상자를 아래로 늘린다 */
  async layoutNote(live, note) {
    const box = boxOf(live.reading.toView, note.rect);
    const pad = 3 + (note.border?.width ?? 0);
    const { text = "", size, color, font, bold, align } = note;
    const width = Math.max(size, box.x1 - box.x0 - pad * 2);
    const place = { x: box.x0 + pad, y: box.y0 + pad, width };
    const { items, lines } = await this.layoutText(live, {
      ...place,
      text,
      size,
      color,
      font,
      bold,
      align,
    });
    const height = Math.max(box.y1 - box.y0, lines * size * 1.45 + pad * 2);
    const rect = boxOf(invert(live.reading.toView), { ...box, y1: box.y0 + height });
    return { ...note, items, rect, contents: text };
  }

  /** patch: color, width, fill, contents, author, text, size, align, bold, font, arrow, box */
  updateAnnotation(index, id, patch) {
    return this.command(
      "annotate",
      async () => {
        const live = this.page(index);
        const draft = new Draft(live.edit);
        const { box, merge: _, ...values } = patch;
        const rect = box && boxOf(invert(live.reading.toView), boxFrom(box));
        const plain = Object.keys(values).every((key) => ["contents", "author"].includes(key));
        const old = isOldNote(id) ? this.oldNote(live, id) : null;
        if (old && plain && !(old.type === "freetext" && values.contents != null)) {
          draft.changeNote(old.index, { ...values, ...(rect && { rect }), modified: Date.now() });
          this.commit(index, draft);
          return { id };
        }
        let note = old ? this.convertNote(old) : draft.notes.items.find((n) => n.id === id);
        if (!note) throw new PdfEditError("annotation", "주석을 찾지 못했습니다", { id });
        const freetext = note.type === "freetext";
        if (freetext && values.contents != null) values.text ??= values.contents;
        if (rect && !freetext) note = moveNote(note, fitMatrix(note.rect, rect));
        note = { ...note, ...values, modified: Date.now(), ...(rect && { rect }) };
        if (freetext) note = await this.layoutNote(live, note);
        else note.rect = noteBounds(note, live.upright);
        if (old) this.removeNote(draft, live, id);
        const rest = draft.notes.items;
        const found = rest.some((n) => n.id === note.id);
        draft.setNotes(found ? rest.map((n) => (n.id === note.id ? note : n)) : [...rest, note]);
        this.commit(index, draft);
        return { id: note.id };
      },
      patch.merge,
    );
  }

  oldNote(live, id) {
    const old = live.oldNotes[oldNoteIndex(id)];
    const change = live.edit.notes.changes.get(oldNoteIndex(id));
    if (!old || change?.removed) {
      throw new PdfEditError("annotation", "주석을 찾지 못했습니다", { id });
    }
    return { ...old, ...change };
  }

  /** 다른 프로그램이 만든 주석의 모양을 바꿀 때는 같은 내용의 새 주석으로 바꿔 넣는다 */
  convertNote(old) {
    const known = [...MARKS, "text", "freetext", "ink", "square", "circle", "line"];
    if (!known.includes(old.type)) {
      const message = "이 종류의 주석은 위치와 내용만 바꿀 수 있습니다";
      throw new PdfEditError("annotation", message, { type: old.type });
    }
    const { rect } = old;
    const note = { ...old, id: nextId("a"), name: crypto.randomUUID(), created: Date.now() };
    note.color = old.color ?? DEFAULT_COLORS[old.type] ?? BLACK;
    if (old.type === "text") note.at = [rect.x0, rect.y1];
    if (old.type === "freetext") {
      note.text = old.contents;
    }
    if (!old.quads.length) delete note.quads;
    if (old.type !== "ink") delete note.strokes;
    if (old.type !== "line") delete note.line;
    return note;
  }

  removeNote(draft, live, id) {
    removeNoteIn(draft, id);
    if (!isOldNote(id)) return;
    const popup = live.oldNotes[oldNoteIndex(id)]?.popup ?? -1;
    if (popup >= 0) draft.changeNote(popup, { removed: true });
  }

  /* ── 쪽 ── */

  insertBlankPage(at, { width, height } = {}) {
    return this.command("assemble", async () => {
      const near = this.pageSize(this.state.pages[Math.max(0, at - 1)]);
      const src = this.addSource(blankPdf(width ?? near.width, height ?? near.height));
      this.setPages(replaceAt(this.state.pages, at, [newPage(src, 0)], 0));
    });
  }

  deletePages(indexes) {
    return this.command("assemble", async () => {
      this.setPages(this.state.pages.filter((_, i) => !indexes.includes(i)));
    });
  }

  /** 고른 쪽들을 차례를 지켜 to번째 앞으로 옮긴다. to는 옮기기 전의 순번이다 */
  movePages(indexes, to) {
    return this.command("assemble", async () => {
      const { pages } = this.state;
      const moving = pages.filter((_, i) => indexes.includes(i));
      const before = pages.filter((_, i) => i < to && !indexes.includes(i));
      const after = pages.filter((_, i) => i >= to && !indexes.includes(i));
      this.setPages([...before, ...moving, ...after]);
    });
  }

  duplicatePages(indexes) {
    return this.command("assemble", async () => {
      const copy = (page) => ({ ...page, uid: nextId("page") });
      const pages = this.state.pages.flatMap((p, i) => (indexes.includes(i) ? [p, copy(p)] : [p]));
      this.setPages(pages);
    });
  }

  rotatePages(indexes, degrees = 90) {
    return this.command("assemble", async () => {
      const turn = (page) => ({ ...page, rotate: (page.rotate + degrees + 360) % 360 });
      this.setPages(this.state.pages.map((p, i) => (indexes.includes(i) ? turn(p) : p)));
    });
  }

  /** 다른 PDF의 쪽을 at번째 앞에 넣는다. pages를 빼면 모두 가져온다 */
  importPages(bytes, { at = this.state.pages.length, pages, password = "" } = {}) {
    return this.command("assemble", async () => {
      const doc = this.engine.open(bytes, password);
      const normalized = this.engine.save(doc.handle);
      const count = doc.pageCount;
      doc.close();
      const src = this.addSource(normalized);
      const wanted = pages ?? Array.from({ length: count }, (_, i) => i);
      if (wanted.some((i) => !(i >= 0 && i < count))) {
        throw new PdfEditError("page", "가져올 PDF에 없는 쪽입니다", { count });
      }
      const added = wanted.map((i) => newPage(src, i));
      this.setPages(replaceAt(this.state.pages, at, added, 0));
      return { count: added.length };
    });
  }

  /** 고른 쪽만 담은 새 PDF 바이트. check면 save처럼 대조한 결과를 { bytes, problems }로 준다 */
  exportPages(indexes, { check = false } = {}) {
    return this.exclusive(() => {
      const state = { ...this.state, pages: indexes.map((i) => this.pageState(i)) };
      return check ? this.checked(state) : buildFile(this, state);
    });
  }

  /* ── 스캔 글자 인식 결과 ── */

  /**
   * words: [{ text, x, y, width, height }]. visible이 아니면 검색·복사만 되는 보이지 않는
   * 글자로, visible이면 원래 그림 위를 바탕색으로 덮고 보이는 글자로 넣는다
   */
  addTextLayer(index, words, { visible = false, color } = {}) {
    return this.command("content", async () => {
      const live = this.page(index);
      const draft = new Draft(live.edit);
      const list = words.filter((w) => w.text.trim() && w.width > 0 && w.height > 0);
      const sample = visible ? this.sampler(live) : null;
      const back = invert(live.reading.toView);
      const all = list.map((w) => w.text).join("");
      const { faces, lost } = await this.shelf.choose(describeFont(""), all);
      rejectLost(lost);
      const items = [];
      for (const word of list) {
        const look = sample?.(word);
        if (look) items.push(coverItem(word, look.paper, back));
        items.push(...wordItems(word, faces, back, { visible, color: color ?? look?.ink }));
      }
      const ids = items.map((item) => draft.add(item));
      this.commit(index, draft);
      return { ids };
    });
  }

  /** 이미 있는 보이지 않는 글자층을 보이는 글자로 바꾼다. ids는 blocks()가 준 묶음 이름이다 */
  showTextLayer(index, ids, { color } = {}) {
    return this.command("content", async () => {
      const live = this.page(index);
      const draft = new Draft(live.edit);
      const tool = new TextTool(live);
      const sample = this.sampler(live);
      const back = invert(live.reading.toView);
      for (const block of ids.map((id) => this.findBlock(live, id))) {
        for (const line of block.lines) {
          const word = rectOf(live.viewBox(block.frame, lineBox(line)));
          const look = sample(word);
          draft.add(coverItem(word, look.paper, back));
          const made = tool.recreate(draft, line.chars, undefined, block.frame);
          for (const id of made) {
            draft.change(id, { after: null, inherit: false, mode: 0, color: color ?? look.ink });
          }
        }
        tool.clearChars(
          draft,
          block.lines.flatMap((l) => l.chars),
        );
      }
      this.commit(index, draft);
    });
  }

  /** 글자 둘레의 바탕색과 글자색을 그림에서 읽는다 */
  sampler(live) {
    const scale = 2;
    const { width, height, rgba } = this.draw(live.page, { scale });
    const pixel = (x, y) => {
      const at =
        (Math.min(height - 1, Math.max(0, y)) * width + Math.min(width - 1, Math.max(0, x))) * 4;
      return [rgba[at], rgba[at + 1], rgba[at + 2]];
    };
    const light = (c) => c[0] * 0.3 + c[1] * 0.6 + c[2] * 0.1;
    return (word) => {
      const box = [word.x, word.y, word.x + word.width, word.y + word.height];
      const [x0, y0, x1, y1] = box.map((v) => Math.round(v * scale));
      const edge = [];
      const inner = [];
      for (let x = x0; x <= x1; x++) edge.push(pixel(x, y0 - 1), pixel(x, y1 + 1));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) inner.push(pixel(x, y));
      const paper = edge.sort((a, b) => light(a) - light(b))[edge.length >> 1];
      const far = (c) => Math.abs(light(c) - light(paper));
      const [ink] = inner.sort((a, b) => far(b) - far(a)).slice(inner.length >> 5);
      return { paper: [...paper, 255], ink: [...ink, 255] };
    };
  }

  /* ── 저장 ── */

  exclusive(run) {
    const task = this.queue.then(run);
    this.queue = task.catch(() => {});
    return task;
  }

  /** 저장 전의 현재 내용을 담은 PDF 바이트. 인쇄에 쓴다 */
  currentBytes() {
    return this.exclusive(() => buildFile(this, this.state));
  }

  /**
   * 저장할 바이트와 다시 열어 대조한 결과. problems가 비어 있어야 온전한 저장이다.
   * version은 바이트에 담긴 편집 상태의 이름이고, 이어서 치는 글은 새 실행 취소 단위가 된다
   */
  save() {
    return this.exclusive(() => {
      const version = this.versionOf(this.state);
      this.versions.set(version, this.state);
      this.lastMerge = null;
      return { ...this.checked(this.state), version };
    });
  }

  checked(state) {
    const plain = buildPlain(this, state);
    const bytes = protect(this, plain);
    return { bytes, problems: verify(this, state, { bytes, plain }) };
  }

  /** 파일에 다 쓴 뒤에 save가 준 version으로 부른다. 그 뒤에 고친 내용은 저장 전으로 남는다 */
  markSaved(version) {
    const state = version == null ? this.state : this.versions.get(version);
    if (!state) throw new PdfEditError("version", "저장하지 않은 버전입니다", { version });
    this.savedState = state;
    if (state === this.state) this.lastMerge = null;
  }

  isEdited({ edit, rotate }) {
    const { notes } = edit;
    return (
      edit.items.length + edit.changes.size + notes.items.length + notes.changes.size + rotate > 0
    );
  }

  /** 저장본에 있어야 할 글자. 고치지 않은 쪽은 원본에서 바로 읽는다 */
  expectedPlaces(page) {
    if (this.isEdited(page)) {
      const live = this.open(page);
      return readPlaces(this.engine, live.page, live.noteObjects);
    }
    const { doc } = this.sources[page.src];
    const handle = doc.loadPage(page.index);
    const places = readPlaces(this.engine, handle);
    this.engine.api.FPDF_ClosePage(handle);
    return places;
  }

  /** 쪽 좌표의 상자를 화면 좌표로 */
  viewRect(page, box) {
    return rectOf(boxOf(this.open(page).reading.toView, box));
  }

  /** 글자 목록의 수와 내용, 그 글자들을 감싼 화면 좌표의 상자 */
  describePlaces(page, places) {
    const list = places.map(({ x, y, ...p }) => ({ x0: x, y0: y, x1: x, y1: y, ...p }));
    const box = {
      x0: Math.min(...list.map((p) => p.x0)),
      y0: Math.min(...list.map((p) => p.y0)),
      x1: Math.max(...list.map((p) => p.x1)),
      y1: Math.max(...list.map((p) => p.y1)),
    };
    const text = String.fromCodePoint(...list.slice(0, 200).map((p) => p.code));
    return { count: list.length, text, ...this.viewRect(page, box) };
  }

  withOutside(index, result) {
    return { ...result, outside: this.outsideOf(index) };
  }

  /** 이번 편집으로 쪽 밖에 나가 잘리는 글자. 없으면 null */
  outsideOf(index) {
    const page = this.pageState(index);
    const { width, height, chars } = this.page(index).reading.input;
    const near = (c) => c.x0 < 1 || c.y0 < 1 || c.x1 > width - 1 || c.y1 > height - 1;
    if (!chars.some(near)) return null;
    const list = newlyOutside(this, page);
    return list.length ? this.describePlaces(page, list) : null;
  }

  /** 화면의 쪽과 저장본을 같은 크기로 그려, 뭉쳐서 다른 곳이 있으면 그 자리를 준다 */
  compareLook(page, saved) {
    const a = this.draw(this.open(page).page, { scale: 1 });
    const b = this.draw(saved, { scale: 1 });
    if (a.width !== b.width || a.height !== b.height) return { x: 0, y: 0, ...a, rgba: undefined };
    const step = 8;
    const area = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    for (let y = 0; y < a.height; y += step) {
      for (let x = 0; x < a.width; x += step) {
        if (!differs(a, b, x, y, step)) continue;
        area.x0 = Math.min(area.x0, x);
        area.y0 = Math.min(area.y0, y);
        area.x1 = Math.max(area.x1, x + step);
        area.y1 = Math.max(area.y1, y + step);
      }
    }
    return area.x1 > area.x0 ? rectOf(area) : null;
  }
}

/** 칸마다 색의 합을 비교한다. 글자 가장자리가 반 화소쯤 어긋난 것은 같은 것으로 본다 */
function differs(a, b, left, top, step) {
  const sum = [0, 0, 0];
  let count = 0;
  for (let y = top; y < Math.min(a.height, top + step); y++) {
    for (let x = left; x < Math.min(a.width, left + step); x++) {
      const at = (y * a.width + x) * 4;
      for (let k = 0; k < 3; k++) sum[k] += a.rgba[at + k] - b.rgba[at + k];
      count++;
    }
  }
  return Math.max(...sum.map(Math.abs)) / count > 40;
}

function coverItem({ x, y, width, height }, color, back) {
  const { x0, y0, x1, y1 } = boxOf(back, boxFrom({ x, y, width, height }));
  return newShape({ shape: "rect", points: [x0, y0, x1, y1], fill: color });
}

/** 인식한 낱말을 그 상자의 폭과 높이에 꼭 맞춰 쓴다 */
function wordItems({ text, x, y, width, height }, faces, back, { visible, color = BLACK }) {
  const size = height * 0.86;
  const chars = Array.from(text);
  const widths = chars.map((c) => faces.get(c)?.font.width(c.codePointAt(0)) ?? 280);
  const natural = (widths.reduce((n, w) => n + w, 0) * size) / 1000;
  const frame = multiply([width / (natural || 1), 0, 0, -1, x, y + height * 0.82], back);
  const items = [];
  let at = 0;
  chars.forEach((char, i) => {
    const face = faces.get(char)?.key;
    if (face) {
      if (items.at(-1)?.font.face !== face) {
        const [px, py] = apply(frame, at, 0);
        items.push({
          type: "text",
          after: null,
          source: null,
          inherit: false,
          font: { face },
          size,
          linear: frame.slice(0, 4),
          x: px,
          y: py,
          start: at,
          color,
          mode: visible ? 0 : 3,
          outline: null,
          glyphs: [],
        });
      }
      const item = items.at(-1);
      item.glyphs.push({ char, width: widths[i], at: at - item.start });
    }
    at += (widths[i] * size) / 1000;
  });
  return items;
}

/** 빈 쪽도 다른 PDF에서 가져온 쪽과 똑같이 다루려고 한 쪽짜리 PDF를 만든다 */
function blankPdf(width, height) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Resources << >> >>`,
  ];
  let text = "%PDF-1.7\n";
  const offsets = objects.map((body, i) => {
    const at = text.length;
    text += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const table = text.length;
  text += "xref\n0 4\n0000000000 65535 f\r\n";
  for (const at of offsets) text += `${String(at).padStart(10, "0")} 00000 n\r\n`;
  text += `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`;
  return new TextEncoder().encode(text);
}
