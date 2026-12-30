// 문단·줄의 글자를 고친다: 글자마다 쓸 글꼴 코드를 정하고, 없는 글자는 비슷한 글꼴로 바꾼다
import { judgeMatrix } from "./blocks.js";
import { describeFont, rejectLost } from "./faces.js";
import { orient } from "./judge.js";
import { multiply, scaleOf } from "./matrix.js";
import {
  buildItems,
  dressText,
  measureSpacing,
  placeLines,
  stretchOf,
  visibleSize,
} from "./typeset.js";

const IMAGE = 3;
const isSpace = (char) => /\s/.test(char);
const isBreak = (char) => char === "\n" || char === "\r";
/** 글자 없이 띄우기만 한 자리가 띄어쓰기로 읽히는 최소 폭(em) */
const LEAST_GAP = 0.22;
const PLAIN = { face: undefined, code: undefined, thin: false, marked: false };
const anchor = (c) => c.x ?? c.x0;

/** 한 쪽의 글자 모양과 글꼴을 다루는 도구. 명령 하나를 처리하는 동안만 쓴다 */
export class TextTool {
  constructor(live) {
    this.live = live;
    this.session = live.session;
    this.reading = live.reading;
    this.styles = new Map();
    this.owners = new Map();
    this.items = new Map(live.edit.items.map((item) => [item.id, item]));
    this.styleOf = (c) => this.ownerStyle(this.reading.ownerOf(c));
  }

  /* ── 모양 ── */

  ownerStyle(id) {
    if (!this.owners.has(id)) {
      const item = this.items.get(id);
      this.owners.set(id, this.share(item ? this.itemStyle(item) : this.originalStyle(id)));
    }
    return this.owners.get(id);
  }

  /** 모양이 같으면 같은 객체를 준다. 글자마다 개체가 나뉜 문서도 한 덩이로 쓰게 된다 */
  share(style) {
    const { font, fontKey, size, linear, color, rgba, mode, outline, wanted } = style;
    const shape = [fontKey ?? font, size, linear, color, rgba, mode, outline, wanted];
    const key = JSON.stringify(shape, (_, v) => (typeof v === "number" ? +v.toFixed(4) : v));
    if (!this.styles.has(key)) this.styles.set(key, style);
    return this.styles.get(key);
  }

  originalStyle(id) {
    const { live } = this;
    const { engine } = this.session;
    const { api } = engine;
    const { object, outer } = live.originals.get(id);
    const matrix = multiply(engine.matrix(object), outer);
    const change = live.edit.changes.get(id);
    const text = live.texts.get(id);
    const mode = api.FPDFTextObj_GetTextRenderMode(object);
    const rgba = engine.color(object, false) ?? [0, 0, 0, 255];
    const top = !id.includes("/") && !change?.fill;
    let outline = null;
    if (mode === 1 || mode === 2) {
      const width = engine.floats(1, (p) => api.FPDFPageObj_GetStrokeWidth(object, p))?.[0] ?? 1;
      const color = engine.color(object, true);
      outline = { width: width * (text ? scaleOf(text.user) : 1), color };
    }
    return {
      id,
      after: id,
      source: id,
      inherit: top,
      font: { source: id },
      fontKey: api.FPDFTextObj_GetFont(object),
      size: engine.floats(1, (p) => api.FPDFTextObj_GetFontSize(object, p))[0],
      linear: matrix.slice(0, 4),
      color: top ? null : rgba,
      rgba,
      mode,
      outline,
      request: this.describe(id),
    };
  }

  itemStyle(item) {
    const { live, session } = this;
    const { source } = item;
    const face = item.font.face && session.shelf.get(item.font.face);
    const object = source && live.originals.get(source)?.object;
    const own = face && { ...describeFont(face.label), bold: face.font.weight >= 600 };
    return {
      id: item.id,
      after: item.after,
      source,
      inherit: item.inherit,
      font: item.font,
      fontKey: object && !face ? session.engine.api.FPDFTextObj_GetFont(object) : undefined,
      size: item.size,
      linear: item.linear,
      color: item.color,
      rgba: item.color ?? session.engine.color(object, false),
      mode: item.mode,
      outline: item.outline,
      request: item.request ?? own ?? this.describe(source),
    };
  }

  describe(id) {
    const { engine } = this.session;
    const { api } = engine;
    const font = api.FPDFTextObj_GetFont(this.live.originals.get(id).object);
    const own = this.live.texts.get(id)?.font;
    const flags = Math.max(0, api.FPDFFont_GetFlags(font));
    if (own?.described) {
      const { name, bold } = own.described;
      const known = describeFont(name, flags);
      return { ...known, name: known.family, bold: bold ?? known.bold };
    }
    const name =
      own?.baseName || engine.text((p, n) => api.FPDFFont_GetBaseFontName(font, p, n), false);
    return describeFont(name, flags);
  }

  pdfFont(style) {
    return style.font.source == null ? null : this.live.texts.get(style.font.source)?.font;
  }

  /** 크기·색·굵기·글꼴을 바꾼 모양 */
  restyle(style, { size, color, bold, italic, font }) {
    const next = { ...style };
    if (size) next.size = (style.size * size) / visibleSize(style);
    if (color) {
      next.color = next.rgba = [...color.slice(0, 3), color[3] ?? 255];
      if (next.outline) next.outline = { ...next.outline, color: next.color };
    }
    const wanted = { ...style.request };
    if (font) Object.assign(wanted, { name: font, family: font });
    if (bold != null) wanted.bold = bold;
    if (italic != null) wanted.italic = italic;
    if (JSON.stringify(wanted) !== JSON.stringify(style.request)) {
      next.request = next.wanted = wanted;
      if (next.outline && next.mode === 2 && bold === false) {
        next.outline = null;
        next.mode = 0;
      }
    }
    return this.share(next);
  }

  /* ── 글자 코드와 폭 ── */

  /** 원래 글꼴로 쓸 수 있으면 코드와 폭을 준다 */
  ownGlyph(char, style, source, { force = false } = {}) {
    if (style.wanted && !force) return null;
    if (style.font.face) {
      const { font } = this.session.shelf.get(style.font.face);
      if (!font.draws(char)) return null;
      return { face: style.font.face, width: font.width(char.codePointAt(0)) };
    }
    const font = this.pdfFont(style);
    if (!font) return null;
    const known = source && this.reading.glyphOf(source)?.code;
    const same = known && this.ownerStyle(this.reading.ownerOf(source)).fontKey === style.fontKey;
    const code = same ? known : font.encode(char);
    if (!code) return null;
    if (!same && !font.observed.has(char) && !isSpace(char)) {
      if (!this.session.draws(this.live, style, code)) return null;
    }
    if (isSpace(char) && font.width(code.code) == null) return this.gap(style, source);
    const width = this.codeWidth(style, font, code, source);
    // 글꼴의 글자표와 다르게 읽히던 글자는 표식을 달아야 저장한 뒤에도 같은 글자로 읽힌다
    const marked = font.charOf(code.code) !== char;
    // 원본에서 공백으로 읽히던 코드는 글자표에 없어도 다시 공백으로 읽힌다
    if (marked && isSpace(char)) {
      return same ? { code: code.code, length: code.length, width } : { blank: true, width };
    }
    return { code: code.code, length: code.length, width, marked };
  }

  /** 폭을 확실히 알 수 없는 공백은 글자로 쓰지 않고 자리만 띄운다 */
  gap(style, source) {
    const size = visibleSize(style);
    const width = source ? ((source.x1 - anchor(source)) * 1000) / size : 280;
    return { blank: true, width };
  }

  /** 폭 표가 없는 기본 글꼴은 엔진이 아는 폭을 쓴다 */
  codeWidth(style, font, { code }, source) {
    const width = font.width(code);
    if (width != null) return width;
    if (source) return ((source.x1 - anchor(source)) * 1000) / visibleSize(this.styleOf(source));
    const { engine } = this.session;
    const measure = (p) => engine.api.FPDFFont_GetGlyphWidth(style.fontKey, code, 1000, p);
    return engine.floats(1, measure)?.[0] || 1000;
  }

  naturalWidth(c) {
    const glyph = this.ownGlyph(c.char, this.styleOf(c), c);
    return glyph && (glyph.width * this.runSize(this.styleOf(c))) / 1000;
  }

  runSize(style) {
    return style.size * stretchOf(style);
  }

  /** 글자마다 글꼴·코드·폭을 채운다. 원래 글꼴에 없는 글자는 비슷한 글꼴에서 찾는다 */
  async resolve(chars, spacing, block) {
    const wanting = new Map();
    for (const c of chars) {
      c.blank = false;
      if (isBreak(c.char)) {
        Object.assign(c, { blank: true, width: 0, advance: 0, natural: 0 });
        continue;
      }
      const glyph = c.replaced ? null : this.ownGlyph(c.char, c.style, c.slot?.source);
      const missing = isSpace(c.char) && !c.replaced && !c.style.wanted && (glyph?.blank ?? true);
      const lent = missing && this.lendSpace(c, block);
      if (lent) Object.assign(c, PLAIN, lent);
      else if (glyph) Object.assign(c, PLAIN, glyph);
      else if (isSpace(c.char) && !c.style.wanted && !c.replaced) {
        Object.assign(c, { blank: true, face: undefined, width: 280 });
      } else {
        if (!wanting.has(c.style)) wanting.set(c.style, []);
        wanting.get(c.style).push(c);
      }
    }
    for (const [style, list] of wanting) {
      const text = list.map((c) => c.char).join("");
      const { faces, lost } = await this.session.shelf.choose(style.request, text);
      const rest = lost.length ? this.keepOwn(list, lost) : list;
      for (const c of rest) {
        const face = faces.get(c.char);
        c.changed = true;
        if (!face) Object.assign(c, { blank: true, face: undefined, width: 280 });
        else {
          c.face = face.key;
          c.code = undefined;
          c.marked = false;
          c.width = face.font.width(c.char.codePointAt(0));
          c.thin = style.request.bold && face.font.weight < 600;
        }
      }
    }
    for (const c of chars) if (!isBreak(c.char)) this.measure(c, spacing, block);
  }

  /**
   * 원문에 다른 글꼴로 쓸 수 없는 글자가 있으면 원문은 모두 원래 글꼴로 둔다. 글자표가 실제
   * 모양과 다른 글꼴이 대부분이라, 일부만 바꾸면 보이는 글자가 달라진다
   */
  keepOwn(list, lost) {
    const rest = [];
    for (const c of list) {
      const source = c.slot?.source;
      const glyph = source && this.ownGlyph(c.char, c.style, source, { force: true });
      if (!glyph) {
        rest.push(c);
        continue;
      }
      const { wanted } = c.style;
      const thin = !!wanted?.bold && !this.styleOf(source).request.bold;
      if (c.replaced) Object.assign(c, { replaced: false, changed: c.changedBefore });
      Object.assign(c, PLAIN, { keep: true, thin }, glyph);
    }
    rejectLost(lost.filter((char) => rest.some((c) => c.char === char)));
    return rest;
  }

  /**
   * 글꼴에 공백이 없으면 문단이나 쪽의 다른 공백을 빌려 쓴다. 자리만 띄우면 저장한 파일에서
   * 띄어쓰기가 검색·복사되지 않는다
   */
  lendSpace(c, block) {
    const isReal = (item) => item.char === " " && this.reading.glyphOf(item);
    const own = block?.lines.flatMap((line) => line.chars).find(isReal);
    const source = own ?? (this.pageSpace ??= this.reading.input.chars.find(isReal) ?? null);
    if (!source) return null;
    const lender = this.styleOf(source);
    const glyph = this.ownGlyph(" ", lender, source);
    if (!glyph || glyph.blank) return null;
    const { after, color, rgba, size, linear } = c.style;
    c.style = this.share({ ...lender, after, color, rgba, size, linear });
    return glyph;
  }

  measure(c, { tracking, space }, block) {
    const size = visibleSize(c.style);
    const own = (c.width * this.runSize(c.style)) / 1000;
    c.natural = isSpace(c.char) && space != null ? space * size : own + tracking * size;
    if (c.blank) c.natural = Math.max(c.natural, (LEAST_GAP - Math.min(0, tracking)) * size);
    const measured = c.changed ? null : block?.widths?.[c.from];
    c.advance = measured ?? c.natural;
  }

  /* ── 문단 다시 쓰기 ── */

  /**
   * 문단의 글과 모양을 바꾼 결과를 draft에 적고 새 구성원을 돌려준다.
   * scale은 줄 간격과 들여쓰기의 배율, shift는 세로로 옮길 거리다
   */
  async rewrite(draft, block, change) {
    const { text = block.text, style, range, align, scale = 1, shift = 0 } = change;
    const chars = dressText(block, text, this.styleOf);
    chars.forEach((c, order) => (c.order = order));
    if (style) {
      const [from, to] = range ?? [0, chars.length];
      for (const c of chars.slice(from, to)) {
        const next = this.restyle(c.style, style);
        c.changed ||= next !== c.style;
        c.style = next;
      }
    }
    if (scale !== 1) {
      for (const c of chars) {
        c.style = this.restyle(c.style, { size: visibleSize(c.style) * scale });
        c.changed = true;
      }
    }
    const spacing = measureSpacing(block, this.styleOf, (c) => this.naturalWidth(c));
    const width = change.width ?? this.limitOf(block, align ?? block.align);
    const options = { width, align, scale, shift };
    let lines = [];
    for (let round = 0; round < 5; round++) {
      await this.resolve(chars, spacing, block);
      lines = text ? placeLines(block, chars, options) : [];
      if (!this.spreadSubstitutes(chars, lines)) break;
    }
    const kept = this.keepLines(block, lines);
    const fresh = lines.filter((l) => !kept.has(l.row)).flatMap((l) => l.chars);
    const removed = this.clearLines(draft, block, kept);
    const members = new Set();
    const after = this.placeOf(fresh);
    for (const item of buildItems(fresh, block.frame)) {
      members.add(draft.add(after === undefined ? item : { ...item, after }));
    }
    for (const row of kept) {
      for (const c of block.lines[row].chars) members.add(this.reading.ownerOf(c));
    }
    await this.moveAttachments(draft, block, lines, { kept, removed });
    const wrapped = lines.length > 1 || block.kind === "paragraph" || change.width != null;
    const shape = {
      kind: wrapped ? "paragraph" : "line",
      text,
      width: Number.isFinite(width) ? width : block.width,
      indent: block.kind === "paragraph" ? block.indent * scale : 0,
      spacing: (block.spacing || block.lines[0].size * 1.45) * scale,
      unit: block.unit,
      align: align ?? block.align,
      justified: block.justified,
    };
    if (members.size) draft.group({ members, ...shape });
    const { shelf } = this.session;
    const swapped = fresh.filter((c) => c.face && c.changed);
    const others = swapped.filter((c) => !shelf.isAsked(c.style.request, c.face));
    const substitutes = [...new Set(others.map((c) => shelf.get(c.face).label))];
    // 줄의 모양을 맞추려고 함께 바꾼 글자는 문서 글꼴에 있던 것이다
    const absent = others.filter((c) => !c.matched && !isSpace(c.char));
    const missing = [...new Set(absent.map((c) => c.char))].join("");
    return { members, substitutes, missing, lines: lines.length };
  }

  /**
   * 다시 쓴 글이 쪽의 개체 순서에서 들어갈 자리. 글자마다 흩어 놓으면 저장한 파일에서 글이 다른
   * 순서로 읽혀 검색·복사가 어긋난다
   */
  placeOf(chars) {
    const first = chars.find((c) => c.slot?.source);
    if (!first) return undefined;
    const owner = this.reading.ownerOf(first.slot.source);
    const item = this.items.get(owner);
    return item ? item.after : owner;
  }

  /** 문단이 아닌 줄은 칸이나 쪽의 오른쪽 끝에 닿을 때만 줄을 나눈다 */
  limitOf(block, align) {
    if (block.kind === "paragraph") return block.width;
    const { x0, x1 } = block.lines[0];
    const page = this.reading.analysis;
    const area = block.cell ?? { x0: 0, x1: page.width };
    if (block.frame !== this.reading.frame) return Infinity;
    const edge = block.cell ? 2 : 18;
    const before = Math.max(edge, Math.min(x0 - area.x0, block.cell ? 6 : 57));
    if (align === "left") {
      const end = Math.min(area.x1 - before, this.pictureBeside(block.lines[0]) - 6);
      return Math.max(x1 - x0, end - x0);
    }
    if (align === "right") return Math.max(x1 - x0, x1 - area.x0 - edge);
    return Math.max(x1 - x0, 2 * Math.min(x1 - area.x0, area.x1 - x0) - (x1 - x0) - 2 * edge);
  }

  /** 이 줄 높이에 걸쳐 오른쪽에 놓인 그림의 왼쪽 끝. 글이 그림을 덮으며 늘어나지 않게 한다 */
  pictureBeside({ x1, y, size }) {
    const { objects } = orient(this.reading.input);
    const beside = objects.filter(
      (o) =>
        o.kind === IMAGE && o.x0 >= x1 - 1 && o.y0 < y && o.y1 > y - size && o.y1 - o.y0 > size,
    );
    return Math.min(Infinity, ...beside.map((o) => o.x0));
  }

  /** 한 줄 안에서 글꼴이 섞여 보이지 않게, 대신 쓴 글자가 있으면 그 줄의 같은 모양을 함께 바꾼다 */
  spreadSubstitutes(chars, lines) {
    let spread = false;
    for (const line of lines) {
      const styles = new Set();
      for (const c of line.chars) if (c.face && c.changed) styles.add(c.style);
      for (const { order } of styles.size ? line.chars : []) {
        const c = chars[order];
        if (!styles.has(c.style) || c.replaced || c.keep) continue;
        c.changedBefore = c.changed ?? false;
        c.matched = !c.face;
        c.replaced = c.changed = true;
        spread = true;
      }
    }
    return spread;
  }

  /** 원본 개체를 그대로 둘 줄. 그 줄의 개체가 고친 줄이나 다른 글에도 쓰이면 둘 수 없다 */
  keepLines(block, lines) {
    const { ownerOf, input } = this.reading;
    const kept = new Set(lines.filter((l) => l.untouched).map((l) => l.row));
    const counts = new Map();
    for (const c of input.chars) counts.set(ownerOf(c), (counts.get(ownerOf(c)) ?? 0) + 1);
    for (let changed = true; changed;) {
      changed = false;
      const inside = new Map();
      for (const row of kept) {
        for (const c of block.lines[row].chars) {
          if (!this.reading.glyphOf(c)) continue;
          inside.set(ownerOf(c), (inside.get(ownerOf(c)) ?? 0) + 1);
        }
      }
      for (const row of kept) {
        const shared = block.lines[row].chars.some((c) => {
          const rest = counts.get(ownerOf(c)) - (inside.get(ownerOf(c)) ?? 0);
          return rest > 0 && this.hasInkOutside(ownerOf(c), block, kept);
        });
        if (!shared) continue;
        kept.delete(row);
        changed = true;
      }
    }
    return kept;
  }

  hasInkOutside(owner, block, kept) {
    const inside = new Set();
    for (const row of kept) for (const c of block.lines[row].chars) inside.add(c.serial);
    return this.reading.input.chars.some(
      (c) => this.reading.ownerOf(c) === owner && c.char.trim() && !inside.has(c.serial),
    );
  }

  /** 고친 줄의 개체를 지우고, 그 개체에 함께 들어 있던 다른 글자는 제자리에 다시 쓴다 */
  clearLines(draft, block, kept) {
    const lines = block.lines.filter((_, row) => !kept.has(row));
    return this.clearChars(
      draft,
      lines.flatMap((l) => l.chars),
    );
  }

  clearChars(draft, chars) {
    const { reading } = this;
    const gone = new Set(chars.map((c) => c.serial));
    const owners = new Set(chars.map(reading.ownerOf));
    const rest = new Map();
    for (const c of reading.input.chars) {
      const owner = reading.ownerOf(c);
      if (!owners.has(owner) || gone.has(c.serial)) continue;
      if (!rest.has(owner)) rest.set(owner, []);
      rest.get(owner).push(c);
    }
    for (const list of rest.values()) {
      if (list.some((c) => c.char.trim())) this.recreate(draft, list);
    }
    const twins = this.live.hiddenTwins(owners);
    for (const id of [...owners, ...twins]) draft.remove(id);
    return owners;
  }

  /** 글자를 지금 자리에 새 항목으로 쓴다. 원본 좌표를 그대로 쓰므로 모양이 변하지 않는다 */
  recreate(draft, chars, move = (x, y) => [x, y], frame = this.pageFrame) {
    const placed = chars.map((c) => this.fixed(c, move)).filter(Boolean);
    const upright = chars.every((c) => Math.abs(c.rotation ?? 0) < 0.5);
    const runs = upright ? [placed] : placed.map((c) => [c]);
    return runs.flatMap((run) => buildItems(run, frame).map((item) => draft.add(item)));
  }

  fixed(c, move) {
    const style = this.styleOf(c);
    const glyph = this.ownGlyph(c.char, style, c) ?? { blank: true, width: 0 };
    const [x, y] = move(anchor(c), c.baseline);
    return { char: c.char, style, ...glyph, x, y };
  }

  get pageFrame() {
    return judgeMatrix(this.reading.input, { rotation: 0 }, this.reading.origin);
  }

  /** 각주 번호처럼 본문에 붙은 작은 글자를 붙어 있던 글자를 따라 옮긴다 */
  async moveAttachments(draft, block, lines, { kept }) {
    for (const { line, row, pos, dy } of block.attachments) {
      const order = block.slots.findIndex((s) => s.row === row && s.index === pos - 1);
      const placed = lines.flatMap((l) => l.chars.map((c, i) => ({ c, l, i })));
      const host = placed.filter(({ c }) => c.from != null && c.from <= order).at(-1);
      if (host && host.l.untouched && kept.has(host.l.row)) continue;
      const chars = line.chars;
      const next = host?.l.chars[host.i + 1];
      const end = host && (next ? next.x : host.c.x + host.c.advance);
      const old = block.lines[row].chars;
      const before = old[pos] ? anchor(old[pos]) : old.at(-1).x1;
      this.clearChars(draft, chars);
      if (!host) continue;
      const gap = Math.min(0, anchor(chars[0]) - before);
      const dx = end + gap - anchor(chars[0]);
      const drop = host.l.y + dy - line.y;
      this.recreate(draft, chars, (x, y) => [x + dx, y + drop], block.frame);
    }
  }

  /* ── 여러 글자를 통째로 옮기거나 지울 때 ── */

  /** 묶음만의 개체 번호를 준다. 다른 글과 개체를 함께 쓰면 먼저 나눈다 */
  isolate(draft, blocks) {
    const chars = blocks.flatMap((b) => [
      ...b.lines.flatMap((l) => l.chars),
      ...b.attachments.flatMap((a) => a.line.chars),
    ]);
    const inside = new Set(chars.map((c) => c.serial));
    const { ownerOf, input } = this.reading;
    const owners = new Set(chars.map(ownerOf));
    const shared = new Set();
    for (const c of input.chars) {
      if (owners.has(ownerOf(c)) && !inside.has(c.serial) && c.char.trim()) shared.add(ownerOf(c));
    }
    const ids = new Set([...owners].filter((id) => !shared.has(id)));
    for (const id of this.live.hiddenTwins(ids)) ids.add(id);
    if (shared.size) {
      const raw = input.chars.filter((c) => inside.has(c.serial) && shared.has(ownerOf(c)));
      for (const owner of shared) {
        for (const id of this.recreate(
          draft,
          raw.filter((c) => ownerOf(c) === owner),
        ))
          ids.add(id);
      }
      this.clearChars(draft, raw);
    }
    return ids;
  }
}
