// 글꼴 파일(TTF·OTF·TTC)을 읽고, 쓰는 글자만 담은 작은 TrueType 글꼴을 만든다.
// OTF의 곡선은 TrueType 곡선으로 바꾼다. PDFium이 OTF를 표준과 다른 칸에 넣어
// 아크로뱃에서 열리지 않을 수 있기 때문이다

const tag = (view, at) => String.fromCharCode(...[0, 1, 2, 3].map((i) => view.getUint8(at + i)));

export class FontFile {
  constructor(source, index = 0) {
    // Node의 Buffer는 slice가 사본이 아니라 같은 메모리를 가리킨다
    this.bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    this.view = new DataView(source.buffer, source.byteOffset, source.byteLength);
    const start = tag(this.view, 0) === "ttcf" ? this.view.getUint32(12 + index * 4) : 0;
    this.tables = new Map();
    const count = this.view.getUint16(start + 4);
    for (let i = 0; i < count; i++) {
      const at = start + 12 + i * 16;
      const offset = this.view.getUint32(at + 8);
      this.tables.set(tag(this.view, at), { offset, length: this.view.getUint32(at + 12) });
    }
    this.readMetrics();
    this.map = this.readCharacterMap();
    this.drawn = new Map();
    this.cff = this.tables.has("CFF ") ? new CompactFont(this) : null;
  }

  at(name) {
    const table = this.tables.get(name);
    if (!table) throw new Error("글꼴에 필요한 표가 없음: " + name);
    return table.offset;
  }

  readMetrics() {
    const { view } = this;
    const head = this.at("head");
    const hhea = this.at("hhea");
    this.unitsPerEm = view.getUint16(head + 18);
    this.box = [36, 38, 40, 42].map((i) => view.getInt16(head + i));
    this.longOffsets = view.getInt16(head + 50) === 1;
    this.ascent = view.getInt16(hhea + 4);
    this.descent = view.getInt16(hhea + 6);
    this.metricCount = view.getUint16(hhea + 34);
    this.glyphCount = view.getUint16(this.at("maxp") + 4);
    const os2 = this.tables.get("OS/2")?.offset;
    this.weight = os2 ? view.getUint16(os2 + 4) : 400;
    this.names = this.readNames();
  }

  readNames() {
    const table = this.tables.get("name");
    if (!table) return new Map();
    const { view } = this;
    const names = new Map();
    const count = view.getUint16(table.offset + 2);
    const strings = table.offset + view.getUint16(table.offset + 4);
    for (let i = 0; i < count; i++) {
      const at = table.offset + 6 + i * 12;
      const platform = view.getUint16(at);
      const id = view.getUint16(at + 6);
      if (platform !== 3 || ![1, 2, 4, 6, 16].includes(id)) continue;
      const length = view.getUint16(at + 8);
      const start = strings + view.getUint16(at + 10);
      let text = "";
      for (let k = 0; k < length; k += 2) text += String.fromCharCode(view.getUint16(start + k));
      if (!names.has(id)) names.set(id, []);
      names.get(id).push(text);
    }
    return names;
  }

  get postscriptName() {
    return (this.names.get(6)?.[0] ?? "Font").replace(/[^A-Za-z0-9-]/g, "");
  }

  readCharacterMap() {
    const { view } = this;
    const table = this.at("cmap");
    const count = view.getUint16(table + 2);
    const rank = { "3,10": 5, "0,6": 4, "0,4": 4, "3,1": 3, "0,3": 2, "3,0": 1 };
    let best = null;
    for (let i = 0; i < count; i++) {
      const at = table + 4 + i * 8;
      const key = `${view.getUint16(at)},${view.getUint16(at + 2)}`;
      const offset = table + view.getUint32(at + 4);
      const format = view.getUint16(offset);
      if (format !== 4 && format !== 12) continue;
      if (rank[key] && rank[key] > (best?.rank ?? 0)) best = { rank: rank[key], offset, format };
    }
    if (!best) return new Map();
    return best.format === 12 ? readGroups(view, best.offset) : readSegments(view, best.offset);
  }

  glyph(codePoint) {
    // 기호 글꼴은 글자를 사용자 영역(F000)에 둔다
    return this.map.get(codePoint) ?? this.map.get(0xf000 + codePoint) ?? 0;
  }

  /** 글자표에 있어도 모양이 비었거나 네모(.notdef)인 글꼴이 있어 모양까지 확인한다 */
  draws(char) {
    if (this.drawn.has(char)) return this.drawn.get(char);
    const glyph = this.glyph(char.codePointAt(0));
    let ok = glyph > 0;
    if (ok && char.trim()) {
      const shape = String(this.outline(glyph, (g) => g));
      ok = shape !== "" && shape !== String(this.outline(0, (g) => g));
    }
    this.drawn.set(char, ok);
    return ok;
  }

  missing(text) {
    return [...new Set(text)].filter((c) => !/[\r\n]/.test(c) && !this.draws(c));
  }

  /** 글자 폭을 1000분의 1 em으로 준다 */
  width(codePoint) {
    return (this.advance(this.glyph(codePoint)) * 1000) / this.unitsPerEm;
  }

  advance(glyph) {
    const index = Math.min(glyph, this.metricCount - 1);
    return this.view.getUint16(this.at("hmtx") + index * 4);
  }

  /** 글리프의 TrueType 외곽선 자료. 합성 글리프가 쓰는 부품은 parts로 알린다 */
  outline(glyph, renumber) {
    if (this.cff) return encodeOutline(this.cff.contours(glyph));
    const { view } = this;
    const loca = this.at("loca");
    const offset = (i) =>
      this.longOffsets ? view.getUint32(loca + i * 4) : view.getUint16(loca + i * 2) * 2;
    const start = this.at("glyf") + offset(glyph);
    const end = this.at("glyf") + offset(glyph + 1);
    if (end <= start) return new Uint8Array();
    const data = this.bytes.slice(start, end);
    return view.getInt16(start) < 0 ? trimComposite(data, renumber) : trimSimple(data);
  }

  /** 글자들만 담은 글꼴 파일과 글자 → 새 글리프 번호를 준다 */
  subset(text) {
    const scale = this.cff ? CFF_SCALE : 1;
    const order = [0];
    const numbers = new Map([[0, 0]]);
    const renumber = (glyph) => {
      if (!numbers.has(glyph)) {
        numbers.set(glyph, order.length);
        order.push(glyph);
      }
      return numbers.get(glyph);
    };
    const glyphs = new Map();
    for (const char of new Set(text)) {
      const glyph = this.glyph(char.codePointAt(0));
      if (glyph) glyphs.set(char, renumber(glyph));
    }
    const outlines = [];
    for (let i = 0; i < order.length; i++) outlines.push(this.outline(order[i], renumber));
    const bytes = buildFont(this, { order, outlines, glyphs, scale });
    const widths = order.map((g) => (this.advance(g) * 1000) / this.unitsPerEm);
    return { bytes, glyphs, widths, count: order.length };
  }
}

function readSegments(view, offset) {
  const map = new Map();
  const count = view.getUint16(offset + 6) / 2;
  const ends = offset + 14;
  const starts = ends + count * 2 + 2;
  const deltas = starts + count * 2;
  const ranges = deltas + count * 2;
  for (let i = 0; i < count; i++) {
    const start = view.getUint16(starts + i * 2);
    const end = view.getUint16(ends + i * 2);
    const delta = view.getUint16(deltas + i * 2);
    const range = view.getUint16(ranges + i * 2);
    for (let code = start; code <= end && code !== 0xffff; code++) {
      let glyph = code;
      if (range) {
        const at = ranges + i * 2 + range + (code - start) * 2;
        glyph = at + 1 < view.byteLength ? view.getUint16(at) : 0;
        if (!glyph) continue;
      }
      glyph = (glyph + delta) & 0xffff;
      if (glyph) map.set(code, glyph);
    }
  }
  return map;
}

function readGroups(view, offset) {
  const map = new Map();
  const count = view.getUint32(offset + 12);
  for (let i = 0; i < count; i++) {
    const at = offset + 16 + i * 12;
    const start = view.getUint32(at);
    const end = view.getUint32(at + 4);
    const first = view.getUint32(at + 8);
    for (let code = start; code <= end; code++) map.set(code, first + code - start);
  }
  return map;
}

/* ── TrueType 글리프: 화면 맞춤 명령은 PDF에서 쓰지 않으므로 뺀다 ── */

function trimSimple(data) {
  const view = new DataView(data.buffer);
  const contours = view.getInt16(0);
  const at = 10 + contours * 2;
  if (at + 2 > data.length) return data;
  const instructions = view.getUint16(at);
  if (!instructions) return data;
  const out = new Uint8Array(data.length - instructions);
  out.set(data.subarray(0, at));
  out.set(data.subarray(at + 2 + instructions), at + 2);
  return out;
}

function trimComposite(data, renumber) {
  const view = new DataView(data.buffer);
  let at = 10;
  for (;;) {
    const flags = view.getUint16(at);
    view.setUint16(at, flags & ~0x100);
    view.setUint16(at + 2, renumber(view.getUint16(at + 2)));
    at += 4 + (flags & 1 ? 4 : 2);
    if (flags & 8) at += 2;
    else if (flags & 0x40) at += 4;
    else if (flags & 0x80) at += 8;
    if (!(flags & 0x20)) return data.subarray(0, at);
  }
}

/* ── OTF(CFF) 읽기 ── */

// 1000 단위 글꼴을 곱절로 키워 곡선을 바꿀 때 생기는 반올림 오차를 줄인다
const CFF_SCALE = 2;

class CompactFont {
  constructor(font) {
    const { offset, length } = font.tables.get("CFF ");
    this.bytes = font.bytes.subarray(offset, offset + length);
    let at = this.bytes[2];
    at = this.index(at).end;
    const top = this.index(at);
    const strings = this.index(top.end);
    this.globals = this.index(strings.end);
    const dict = this.dictionary(...top.items[0]);
    this.glyphs = this.index(dict.get(17)[0]).items;
    const fonts = dict.has(1236) ? this.index(dict.get(1236)[0]).items : null;
    this.privates = fonts
      ? fonts.map((range) => this.locals(this.dictionary(...range)))
      : [this.locals(dict)];
    this.selector = fonts ? this.select(dict.get(1237)[0]) : () => 0;
  }

  number(at, size) {
    let value = 0;
    for (let i = 0; i < size; i++) value = value * 256 + this.bytes[at + i];
    return value;
  }

  index(at) {
    const count = this.number(at, 2);
    if (!count) return { items: [], end: at + 2 };
    const size = this.bytes[at + 2];
    const base = at + 3 + (count + 1) * size - 1;
    const items = [];
    let start = this.number(at + 3, size);
    for (let i = 1; i <= count; i++) {
      const end = this.number(at + 3 + i * size, size);
      items.push([base + start, base + end]);
      start = end;
    }
    return { items, end: base + start };
  }

  dictionary(start, end) {
    const map = new Map();
    let values = [];
    for (let i = start; i < end;) {
      const b = this.bytes[i++];
      if (b <= 21) {
        const key = b === 12 ? 1200 + this.bytes[i++] : b;
        map.set(key, values);
        values = [];
      } else if (b === 28) {
        values.push((this.number(i, 2) << 16) >> 16);
        i += 2;
      } else if (b === 29) {
        values.push(this.number(i, 4) | 0);
        i += 4;
      } else if (b === 30) {
        while ((this.bytes[i] & 15) !== 15 && this.bytes[i] >> 4 !== 15) i++;
        i++;
        values.push(0);
      } else if (b < 247) values.push(b - 139);
      else if (b < 251) values.push((b - 247) * 256 + this.bytes[i++] + 108);
      else values.push(-(b - 251) * 256 - this.bytes[i++] - 108);
    }
    return map;
  }

  locals(dict) {
    const [size, offset] = dict.get(18) ?? [0, 0];
    const own = this.dictionary(offset, offset + size);
    return own.has(19) ? this.index(offset + own.get(19)[0]).items : [];
  }

  select(at) {
    if (this.bytes[at] === 0) return (glyph) => this.bytes[at + 1 + glyph];
    const count = this.number(at + 1, 2);
    const ranges = Array.from({ length: count }, (_, i) => ({
      first: this.number(at + 3 + i * 3, 2),
      font: this.bytes[at + 5 + i * 3],
    }));
    return (glyph) => ranges.findLast((r) => r.first <= glyph).font;
  }

  contours(glyph) {
    const pen = new Pen();
    if (!this.glyphs[glyph]) return pen.done();
    const locals = this.privates[this.selector(glyph)] ?? [];
    new CharstringReader(this, locals, pen).run(...this.glyphs[glyph]);
    return pen.done();
  }
}

const biasOf = (list) => (list.length < 1240 ? 107 : list.length < 33900 ? 1131 : 32768);

/** Type 2 글리프 명령을 따라 그린다 */
class CharstringReader {
  constructor(font, locals, pen) {
    this.font = font;
    this.locals = locals;
    this.pen = pen;
    this.stack = [];
    this.hints = 0;
    this.finished = false;
  }

  run(start, end) {
    const { bytes } = this.font;
    const { stack } = this;
    for (let i = start; i < end && !this.finished;) {
      const b = bytes[i++];
      if (b === 28) {
        stack.push((((bytes[i] << 8) | bytes[i + 1]) << 16) >> 16);
        i += 2;
      } else if (b >= 32 && b < 247) stack.push(b - 139);
      else if (b >= 247 && b < 251) stack.push((b - 247) * 256 + bytes[i++] + 108);
      else if (b >= 251 && b < 255) stack.push(-(b - 251) * 256 - bytes[i++] - 108);
      else if (b === 255) {
        stack.push((this.font.number(i, 4) | 0) / 65536);
        i += 4;
      } else if (b === 19 || b === 20) {
        this.hints += stack.length >> 1;
        stack.length = 0;
        i += (this.hints + 7) >> 3;
      } else if (b === 11) return;
      else this.command(b === 12 ? 1200 + bytes[i++] : b);
    }
  }

  call(list) {
    const range = list[this.stack.pop() + biasOf(list)];
    if (range) this.run(...range);
  }

  command(op) {
    const { stack, pen } = this;
    if (op === 10) return this.call(this.locals);
    if (op === 29) return this.call(this.font.globals.items);
    if (op === 1 || op === 3 || op === 18 || op === 23) this.hints += stack.length >> 1;
    else if (op === 21) pen.move(stack.at(-2), stack.at(-1));
    else if (op === 22) pen.move(stack.at(-1), 0);
    else if (op === 4) pen.move(0, stack.at(-1));
    else if (op === 5) this.lines(stack);
    else if (op === 6 || op === 7) this.alternate(stack, op === 6);
    else if (op === 8) this.curves(stack);
    else if (op === 24) {
      this.curves(stack.slice(0, -2));
      pen.line(...stack.slice(-2));
    } else if (op === 25) {
      this.lines(stack.slice(0, -6));
      pen.curve(...stack.slice(-6));
    } else if (op === 26) this.vertical(stack);
    else if (op === 27) this.horizontal(stack);
    else if (op === 30 || op === 31) this.tangents(stack, op === 31);
    else if (op === 14) this.finished = true;
    else if (op >= 1234 && op <= 1237) this.flex(op, stack);
    stack.length = 0;
  }

  lines(list) {
    for (let i = 0; i + 1 < list.length; i += 2) this.pen.line(list[i], list[i + 1]);
  }

  curves(list) {
    for (let i = 0; i + 5 < list.length; i += 6) this.pen.curve(...list.slice(i, i + 6));
  }

  alternate(list, horizontal) {
    for (const value of list) {
      this.pen.line(horizontal ? value : 0, horizontal ? 0 : value);
      horizontal = !horizontal;
    }
  }

  vertical(list) {
    let i = list.length % 4;
    let dx = i ? list[0] : 0;
    for (; i + 3 < list.length; i += 4) {
      this.pen.curve(dx, list[i], list[i + 1], list[i + 2], 0, list[i + 3]);
      dx = 0;
    }
  }

  horizontal(list) {
    let i = list.length % 4;
    let dy = i ? list[0] : 0;
    for (; i + 3 < list.length; i += 4) {
      this.pen.curve(list[i], dy, list[i + 1], list[i + 2], list[i + 3], 0);
      dy = 0;
    }
  }

  tangents(list, horizontal) {
    for (let i = 0; i + 3 < list.length; i += 4) {
      const [a, b, c, d] = list.slice(i, i + 4);
      const last = list.length - i === 5 ? list[i + 4] : 0;
      if (horizontal) this.pen.curve(a, 0, b, c, last, d);
      else this.pen.curve(0, a, b, c, d, last);
      horizontal = !horizontal;
    }
  }

  flex(op, s) {
    const { pen } = this;
    if (op === 1235) {
      this.curves(s.slice(0, 12));
    } else if (op === 1234) {
      pen.curve(s[0], 0, s[1], s[2], s[3], 0);
      pen.curve(s[4], 0, s[5], -s[2], s[6], 0);
    } else if (op === 1236) {
      pen.curve(s[0], s[1], s[2], s[3], s[4], 0);
      pen.curve(s[5], 0, s[6], s[7], s[8], -(s[1] + s[3] + s[7]));
    } else {
      const dx = s[0] + s[2] + s[4] + s[6] + s[8];
      const dy = s[1] + s[3] + s[5] + s[7] + s[9];
      const wide = Math.abs(dx) > Math.abs(dy);
      pen.curve(...s.slice(0, 6));
      pen.curve(...s.slice(6, 10), wide ? s[10] : -dx, wide ? -dy : s[10]);
    }
  }
}

/** 3차 곡선을 TrueType의 2차 곡선으로 바꾸며 윤곽을 모은다 */
class Pen {
  constructor() {
    this.x = 0;
    this.y = 0;
    this.contours = [];
    this.points = null;
  }

  add(x, y, on) {
    this.points.push({ x: Math.round(x * CFF_SCALE), y: Math.round(y * CFF_SCALE), on });
  }

  move(dx, dy) {
    this.close();
    this.x += dx;
    this.y += dy;
    this.points = [];
    this.add(this.x, this.y, true);
  }

  line(dx, dy) {
    if (!this.points) this.move(0, 0);
    this.x += dx;
    this.y += dy;
    this.add(this.x, this.y, true);
  }

  curve(ax, ay, bx, by, cx, cy) {
    if (!this.points) this.move(0, 0);
    const x0 = this.x;
    const y0 = this.y;
    const x1 = x0 + ax;
    const y1 = y0 + ay;
    const x2 = x1 + bx;
    const y2 = y1 + by;
    this.x = x2 + cx;
    this.y = y2 + cy;
    const xs = [x0, x1, x2, this.x];
    const ys = [y0, y1, y2, this.y];
    const error = Math.hypot(third(xs), third(ys)) * 0.0481;
    const pieces = Math.max(1, Math.ceil(Math.cbrt(error / 0.35)));
    for (let i = 0; i < pieces; i++) {
      const [qx, ex] = piece(xs, i / pieces, (i + 1) / pieces);
      const [qy, ey] = piece(ys, i / pieces, (i + 1) / pieces);
      this.add(qx, qy, false);
      this.add(ex, ey, true);
    }
  }

  close() {
    const { points } = this;
    if (!points) return;
    const first = points[0];
    const last = points.at(-1);
    if (points.length > 1 && last.on && last.x === first.x && last.y === first.y) points.pop();
    if (points.length > 2) this.contours.push(points);
    this.points = null;
  }

  done() {
    this.close();
    return this.contours;
  }
}

const third = ([a, b, c, d]) => d - 3 * c + 3 * b - a;

/** 3차 곡선의 [from, to] 구간을 2차 곡선 하나로 어림한 제어점과 끝점 */
function piece([a, b, c, d], from, to) {
  const at = (t) => {
    const s = 1 - t;
    return s * s * s * a + 3 * s * s * t * b + 3 * s * t * t * c + t * t * t * d;
  };
  const slope = (t) => {
    const s = 1 - t;
    return 3 * (s * s * (b - a) + 2 * s * t * (c - b) + t * t * (d - c));
  };
  const step = to - from;
  const start = at(from);
  const end = at(to);
  const left = start + (slope(from) * step) / 3;
  const right = end - (slope(to) * step) / 3;
  return [(3 * (left + right) - start - end) / 4, end];
}

function encodeOutline(contours) {
  if (!contours.length) return new Uint8Array();
  const points = contours.flat();
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const out = new Writer();
  out.int16(contours.length, Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
  let last = -1;
  for (const contour of contours) out.int16((last += contour.length));
  out.int16(0);
  const flags = [];
  const dx = new Writer();
  const dy = new Writer();
  let x = 0;
  let y = 0;
  for (const point of points) {
    let flag = point.on ? 1 : 0;
    flag |= delta(dx, point.x - x, 2, 16);
    flag |= delta(dy, point.y - y, 4, 32);
    flags.push(flag);
    ({ x, y } = point);
  }
  out.uint8(...flags);
  out.append(dx.bytes(), dy.bytes());
  return out.bytes();
}

function delta(out, value, short, same) {
  if (!value) return same;
  if (Math.abs(value) < 256) {
    out.uint8(Math.abs(value));
    return value > 0 ? short | same : short;
  }
  out.int16(value);
  return 0;
}

/* ── 새 글꼴 파일 쓰기 ── */

class Writer {
  constructor() {
    this.data = [];
  }

  uint8(...values) {
    for (const v of values) this.data.push(v & 255);
    return this;
  }

  int16(...values) {
    for (const v of values) this.data.push((v >> 8) & 255, v & 255);
    return this;
  }

  int32(...values) {
    for (const v of values) this.int16(v >>> 16, v & 0xffff);
    return this;
  }

  append(...lists) {
    for (const list of lists) for (const v of list) this.data.push(v);
    return this;
  }

  bytes() {
    return Uint8Array.from(this.data);
  }
}

function buildFont(font, { order, outlines, glyphs, scale }) {
  const copy = (name, length) => {
    const { offset } = font.tables.get(name);
    return font.bytes.slice(offset, offset + length);
  };
  const locations = new Writer();
  let size = 0;
  for (const outline of outlines) {
    locations.int32(size);
    size += (outline.length + 3) & ~3;
  }
  locations.int32(size);
  const glyf = new Uint8Array(size);
  let at = 0;
  for (const outline of outlines) {
    glyf.set(outline, at);
    at += (outline.length + 3) & ~3;
  }

  const head = copy("head", 54);
  const headView = new DataView(head.buffer);
  headView.setUint32(8, 0);
  headView.setUint16(18, font.unitsPerEm * scale);
  font.box.forEach((v, i) => headView.setInt16(36 + i * 2, v * scale));
  headView.setInt16(50, 1);
  const hhea = copy("hhea", 36);
  const hheaView = new DataView(hhea.buffer);
  for (const i of [4, 6, 8, 10, 12, 14, 16]) {
    hheaView.setInt16(i, hheaView.getInt16(i) * scale);
  }
  hheaView.setUint16(34, order.length);
  const metrics = new Writer();
  outlines.forEach((outline, i) => {
    const left = outline.length ? (outline[2] << 8) | outline[3] : 0;
    metrics.int16(font.advance(order[i]) * scale, left);
  });

  return assemble([
    ["cmap", characterMap(glyphs)],
    ["glyf", glyf],
    ["head", head],
    ["hhea", hhea],
    ["hmtx", metrics.bytes()],
    ["loca", locations.bytes()],
    ["maxp", maximums(font, outlines)],
    ["post", new Writer().int32(0x30000, 0, 0, 0, 0, 0, 0, 0).bytes()],
  ]);
}

function maximums(font, outlines) {
  const out = new Writer();
  let points = 0;
  let contours = 0;
  for (const outline of outlines) {
    if (outline.length < 12) continue;
    const view = new DataView(outline.buffer, outline.byteOffset);
    const count = view.getInt16(0);
    if (count <= 0) continue;
    contours = Math.max(contours, count);
    points = Math.max(points, view.getUint16(8 + count * 2) + 1);
  }
  // 합성 글리프의 한도는 원래 글꼴 값을 따른다
  const composite = font.cff
    ? [0, 0, 0, 0]
    : [10, 12, 28, 30].map((i) => font.view.getUint16(font.at("maxp") + i));
  const [compositePoints, compositeContours, elements, depth] = composite;
  out.int32(0x10000);
  out.int16(outlines.length, points, contours, compositePoints, compositeContours);
  out.int16(2, 0, 0, 0, 0, 0, 0, elements, depth);
  return out.bytes();
}

function characterMap(glyphs) {
  const entries = [...glyphs].map(([char, glyph]) => [char.codePointAt(0), glyph]);
  entries.sort((a, b) => a[0] - b[0]);
  const out = new Writer();
  out.int16(0, 1, 3, 10).int32(12);
  out.int16(12, 0).int32(16 + entries.length * 12, 0, entries.length);
  for (const [code, glyph] of entries) out.int32(code, code, glyph);
  return out.bytes();
}

function checksum(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 4) {
    const word =
      ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
    sum = (sum + word) >>> 0;
  }
  return sum;
}

function assemble(tables) {
  const power = Math.floor(Math.log2(tables.length));
  const header = new Writer();
  header.int32(0x10000).int16(tables.length, 16 << power, power);
  header.int16(tables.length * 16 - (16 << power));
  let offset = 12 + tables.length * 16;
  for (const [name, data] of tables) {
    header.append(Array.from(name, (c) => c.charCodeAt(0)));
    header.int32(checksum(data), offset, data.length);
    offset += (data.length + 3) & ~3;
  }
  const out = new Uint8Array(offset);
  out.set(header.bytes());
  let at = 12 + tables.length * 16;
  for (const [name, data] of tables) {
    out.set(data, at);
    if (name === "head") {
      tables.headAt = at;
    }
    at += (data.length + 3) & ~3;
  }
  new DataView(out.buffer).setUint32(tables.headAt + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}
