// 화면이 묻는 것: 문단·개체·표·주석 목록과 좌표로 찾기.
// 좌표는 모두 화면에 보이는 쪽(회전 적용)의 왼쪽 위를 0으로 하는 pt 단위다
import { SessionCore } from "./core.js";
import { IDENTITY, boxOf, multiply, scaleOf } from "./matrix.js";
import { isOldNote, noteBounds } from "./notes.js";
import { pathItem, shownWidth } from "./shapes.js";
import { TableTool, rowReason } from "./tables.js";
import { TextTool } from "./textedit.js";
import { visibleSize } from "./typeset.js";

const KINDS = { 1: "text", 2: "path", 3: "image", 4: "shading", 5: "form" };
const round = (value) => Math.round(value * 100) / 100;

export const rectOf = ({ x0, y0, x1, y1 }) => ({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });

export const lineBox = ({ chars }) => ({
  x0: Math.min(...chars.map((c) => c.x0)),
  y0: Math.min(...chars.map((c) => c.y0)),
  x1: Math.max(...chars.map((c) => c.x1)),
  y1: Math.max(...chars.map((c) => c.y1)),
});

/** 글상자의 글 모양. 고칠 때 넣는 값과 이름이 같다 */
const textLook = ({ size, font = "", bold = false, align = "left", border = null }) => ({
  size,
  font,
  bold,
  align,
  border,
});

const isBlank = ({ char }) => /[^\S\r\n]/.test(char);

/** 줄마다 글의 몇째 글자부터 어느 글자들이 놓였는지. 줄바꿈 바로 뒤의 공백은 그 줄에 넣는다 */
function lineSpans(slots) {
  const spans = [];
  slots.forEach(({ row }, i) => {
    if (row < 0) return;
    spans[row] ??= { start: i, end: i };
    spans[row].end = i + 1;
  });
  return spans.map(({ start, end }) => {
    let head = start;
    while (head > 0 && isBlank(slots[head - 1])) head--;
    // 저절로 나뉜 줄 앞의 공백은 윗줄 끝에 있는 것이다
    const from = head === 0 || !slots[head - 1].char.trim() ? head : start;
    return { start: from, slots: slots.slice(from, end) };
  });
}

/** 글자마다의 왼쪽 자리. 쪽에 글자가 없는 공백은 앞뒤 글자 사이를 고르게 나눈다 */
function charPlaces(slots, left) {
  const places = slots.map(({ source }) => source?.x0 ?? null);
  for (let i = 0; i < places.length; i++) {
    if (places[i] !== null) continue;
    const before = slots[i - 1]?.source;
    const isSpaceBefore = before && isBlank(slots[i - 1]);
    const from = isSpaceBefore ? i - 1 : i;
    const start = isSpaceBefore ? before.x0 : (before?.x1 ?? left);
    let end = i;
    while (places[end] === null) end++;
    const step = (places[end] - start) / (end - from);
    for (; i < end; i++) places[i] = start + step * (i - from);
  }
  return places;
}

export class QuerySession extends SessionCore {
  /** 문서의 목차. page는 이동할 쪽의 id(info의 pages와 같다) */
  outline() {
    const { api } = this.engine;
    const { handle } = this.sources[0].doc;
    const items = [];
    const seen = new Set();
    const visit = (parent, depth) => {
      let mark = api.FPDFBookmark_GetFirstChild(handle, parent);
      while (mark && !seen.has(mark)) {
        seen.add(mark);
        const dest = api.FPDFBookmark_GetDest(handle, mark);
        const index = dest ? api.FPDFDest_GetDestPageIndex(handle, dest) : -1;
        const target = this.state.pages.find((page) => page.src === 0 && page.index === index);
        const title = this.engine.text((p, size) => api.FPDFBookmark_GetTitle(mark, p, size));
        items.push({ title, depth, page: target?.uid ?? null });
        visit(mark, depth + 1);
        mark = api.FPDFBookmark_GetNextSibling(handle, mark);
      }
    };
    visit(0, 0);
    return items;
  }

  /** 문단과 줄. auto가 false인 줄은 reason에 문단으로 묶지 않은 까닭이 있다 */
  blocks(index) {
    const live = this.page(index);
    const text = new TextTool(live);
    return live.reading.blocks.map((block) => this.describeBlock(live, text, block));
  }

  describeBlock(live, text, block) {
    const first = block.lines[0].chars.find((c) => c.char.trim()) ?? block.lines[0].chars[0];
    const style = text.styleOf(first);
    const across = multiply([...style.linear, 0, 0], live.reading.toView);
    const face = style.font.face && this.shelf.get(style.font.face);
    return {
      id: block.id,
      kind: block.kind,
      auto: block.auto,
      reason: block.auto ? "" : block.reason,
      text: block.text,
      ...rectOf(live.viewBox(block.frame, block.box)),
      lines: this.describeLines(live, block),
      wrap: block.width,
      align: block.align,
      size: round(visibleSize(style)),
      color: style.rgba,
      bold: style.request.bold,
      italic: style.request.italic,
      font: face ? face.label : style.request.name,
      angle: Math.round((Math.atan2(across[1], across[0]) * 180) / Math.PI),
      invisible: style.mode === 3,
    };
  }

  describeLines(live, block) {
    const spans = lineSpans(block.slots);
    return block.lines.map((line, row) => {
      const [first] = line.chars;
      const scale = scaleOf(multiply(block.frame, live.reading.toView));
      const { start, slots } = spans[row] ?? { start: 0, slots: [] };
      const edges = charPlaces(slots, block.left).map((x) => (x - first.x0) * scale);
      edges.push((line.chars.at(-1).x1 - first.x0) * scale);
      return {
        text: line.text,
        start,
        ...rectOf(live.viewBox(block.frame, lineBox(line))),
        edges: edges.map(round),
      };
    });
  }

  /** 이미지·도형 등 글자가 아닌 개체 */
  objects(index) {
    const live = this.page(index);
    const { input, objects, numbers } = live.reading;
    return input.objects
      .filter((o) => o.kind !== 1)
      .map((o) => {
        const { id } = numbers.get(o.id);
        const item = {
          id,
          kind: KINDS[o.kind],
          ...rectOf(boxOf(this.topDownToView(live), o)),
        };
        if (o.kind === 2) return { ...item, ...this.pathStyle(live, objects.get(o.id), id) };
        if (o.kind === 3) return { ...item, ...this.cropState(live, objects.get(o.id), id) };
        return item;
      });
  }

  /**
   * 이미지 전체의 자리와 지금 남긴 비율, 화면에 보이는 방향. 비율은 cropImage에 넣는 값과 같다.
   * mirrored면 위아래로 뒤집은 뒤 angle만큼 돌린 모습이다
   */
  cropState(live, object, id) {
    const matrix = multiply(live.imageMatrix(id, object), live.reading.toView);
    const full = rectOf(boxOf(matrix, { x0: 0, y0: 0, x1: 1, y1: 1 }));
    const [a, b, c, d] = matrix;
    const angle = (Math.round((Math.atan2(b, a) * 180) / Math.PI) + 360) % 360;
    const shown = { full, angle, mirrored: a * d - b * c > 0 };
    const crop = live.cropOf(id);
    if (!crop) return { ...shown, crop: null };
    const [x0, y0, x1, y1] = crop;
    return { ...shown, crop: { x0, y0: round(1 - y1), x1, y1: round(1 - y0) } };
  }

  topDownToView(live) {
    const { toView, origin } = live.reading;
    return multiply([1, 0, 0, -1, origin.left, origin.top], toView);
  }

  pathStyle(live, object, id) {
    const { engine } = this;
    const { fill, stroke } = pathItem(engine, object);
    const outer = live.originals.get(id)?.outer ?? IDENTITY;
    const width = shownWidth(stroke, multiply(engine.matrix(object), outer));
    return { fill, stroke: stroke?.color ?? null, strokeWidth: round(width) };
  }

  /** 표와 행. 행마다 아래·위에 추가하거나 복제할 수 있는지와 할 수 없는 까닭을 함께 준다 */
  tables(index) {
    const live = this.page(index);
    const { analysis, frame } = live.reading;
    const tool = new TableTool(live);
    const view = (x0, y0, x1, y1) => rectOf(live.viewBox(frame, { x0, y0, x1, y1 }));
    return analysis.tables.map((table, number) => {
      const { xs, ys } = table;
      return {
        table: number,
        auto: table.auto,
        reason: table.auto ? "" : rowReason(table.reason),
        ...view(xs[0], ys[0], xs.at(-1), ys.at(-1)),
        rows: table.rows.map((_, row) => {
          const describe = (options) => {
            const place = tool.describeInsert(table, { row, ...options });
            return { ...place, reason: rowReason(place.reason) };
          };
          const below = describe({});
          return {
            row,
            ...view(xs[0], ys[row], xs.at(-1), ys[row + 1]),
            ...below,
            below,
            above: describe({ position: "above" }),
            copy: describe({ copy: true }),
          };
        }),
        cells: table.cells.map(({ row, col, rowSpan, colSpan, x0, y0, x1, y1 }) => ({
          row,
          col,
          rowSpan,
          colSpan,
          ...view(x0, y0, x1, y1),
        })),
      };
    });
  }

  noteRect(live, note) {
    return note.at ? noteBounds(note, live.upright) : note.rect;
  }

  annotations(index) {
    const live = this.page(index);
    const { notes } = live.edit;
    const old = live.oldNotes
      .filter((note) => note && !note.hidden && !notes.changes.get(note.index)?.removed)
      .map((note) => ({ ...note, ...notes.changes.get(note.index) }));
    return [...old, ...notes.items].map((note) => ({
      id: note.id,
      type: note.type,
      ...rectOf(boxOf(live.reading.toView, this.noteRect(live, note))),
      contents: note.contents ?? "",
      text: note.text ?? note.contents ?? "",
      author: note.author ?? "",
      modified: note.modified,
      color: note.color,
      fill: note.fill ?? null,
      strokeWidth: note.width,
      own: !isOldNote(note.id),
      ...(note.type === "freetext" ? textLook(note) : null),
    }));
  }

  /** 좌표에 있는 것. 주석, 글, 가장 작은 개체의 차례로 고르고 칸은 따로 준다 */
  hit(index, x, y, tolerance = 2) {
    const inside = (r, pad = 0) =>
      x >= r.x - pad && x <= r.x + r.width + pad && y >= r.y - pad && y <= r.y + r.height + pad;
    const annotation = this.annotations(index).findLast((note) => inside(note, tolerance));
    const block = this.blocks(index).find((b) => b.lines.some((line) => inside(line, tolerance)));
    const line = block?.lines.findIndex((l) => inside(l, tolerance)) ?? -1;
    const object = this.objects(index)
      .filter((o) => inside(o, tolerance))
      .sort((a, b) => a.width * a.height - b.width * b.height)[0];
    let cell = null;
    for (const table of this.tables(index)) {
      const found = table.auto && table.cells.find((c) => inside(c));
      if (found) cell = { table: table.table, ...found };
    }
    return {
      annotation: annotation ?? null,
      block: block ? { ...block, line } : null,
      object: object ?? null,
      cell,
    };
  }
}
