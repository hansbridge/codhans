// 쪽 내용 스트림을 읽어 PDFium의 개체 번호와 맞추고, 고친 개체의 자리만 바꿔 쓴다.
// PDFium의 다시 쓰기는 고치지 않은 글자의 굵기·색 공간까지 바꾸므로 원본 명령을 그대로 두는 방식이다
import { END, Lexer, Name, Operator, PdfString, formatNumber } from "./lexer.js";
import { IDENTITY, apply, invert, isIdentity, multiply, translation } from "./matrix.js";
import { Stream } from "./pdffile.js";

export const KIND = { TEXT: 1, PATH: 2, IMAGE: 3, SHADING: 4, FORM: 5 };

const latin = new TextDecoder("latin1");
const encoder = new TextEncoder();
const numbers = (list) => list.map(formatNumber).join(" ");
export const cm = (m) => (isIdentity(m) ? "" : `${numbers(m)} cm\n`);
export const tm = (m) => `${numbers(m)} Tm\n`;

const PAINT = new Map(
  Object.entries({
    f: [1, 0],
    F: [1, 0],
    "f*": [1, 0],
    S: [0, 1],
    s: [0, 1],
    B: [1, 1],
    "B*": [1, 1],
    b: [1, 1],
    "b*": [1, 1],
    n: [0, 0],
  }),
);
const PATH_POINTS = { l: 1, c: 3, v: 3, y: 3, re: 5 };
const FILL_COLOR = new Set(["sc", "scn", "g", "rg", "k"]);
const STROKE_COLOR = new Set(["SC", "SCN", "G", "RG", "K"]);
const PARAMETERS = new Set(["w", "J", "j", "M", "d", "ri", "i", "Tf", "Tc", "Tw", "Tz", "TL"]);
PARAMETERS.add("Ts");
PARAMETERS.add("Tr");
const SHOW = new Set(["Tj", "TJ", "'", '"']);

/** 쪽이나 폼 하나의 내용 스트림과 자원 */
export class Content {
  constructor(file, bytes, resources, outer = null) {
    this.file = file;
    this.bytes = bytes;
    this.resources = resources;
    this.outer = outer;
  }

  static ofPage(file, page) {
    const list = file.get(page.dict.get("Contents"));
    const streams = (Array.isArray(list) ? list : [list]).map((s) => file.get(s));
    const parts = streams.filter((s) => s instanceof Stream).map((s) => file.decode(s));
    const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length + 1, 0)).fill(32);
    let at = 0;
    for (const part of parts) {
      bytes.set(part, at);
      at += part.length + 1;
    }
    return new Content(file, bytes, file.get(page.inherited.Resources) ?? new Map());
  }

  static ofForm(file, stream, outer) {
    const own = file.get(stream.dict.get("Resources"));
    return new Content(file, file.decode(stream), own ?? outer.resources, outer);
  }

  /** 자원의 참조를 준다. 폼에 없으면 PDFium처럼 바깥 자원에서 찾는다 */
  resource(kind, name) {
    const group = this.file.get(this.resources.get(kind));
    if (group instanceof Map && group.has(name)) return group.get(name);
    return this.outer?.resource(kind, name) ?? null;
  }

  *operations() {
    const lexer = new Lexer(this.bytes);
    let args = [];
    let start = -1;
    for (;;) {
      lexer.skip();
      if (start < 0) start = lexer.position;
      const value = lexer.value();
      if (value === END) return;
      if (!(value instanceof Operator)) {
        args.push(value);
        continue;
      }
      let { name } = value;
      if (name === "BI") {
        args = [readInlineImage(lexer)];
        name = "EI";
      }
      yield { name, args, start, end: lexer.position };
      args = [];
      start = -1;
    }
  }
}

function readInlineImage(lexer) {
  const dict = new Map();
  for (;;) {
    const key = lexer.value();
    if (key === END || key instanceof Operator) break;
    dict.set(key.name, lexer.value());
  }
  const { bytes } = lexer;
  const start = lexer.position + 1;
  for (let i = start; i < lexer.end; i++) {
    if (bytes[i] !== 69 || bytes[i + 1] !== 73 || bytes[i - 1] > 32 || bytes[i + 2] > 32) continue;
    // 이미지 자료 안에 우연히 든 「EI」를 거르려고 뒤에 오는 글자가 명령처럼 보이는지 확인한다
    const after = bytes.subarray(i + 2, i + 12);
    if (after.some((c) => c > 126 || (c < 32 && c !== 9 && c !== 10 && c !== 13 && c !== 0))) {
      continue;
    }
    lexer.position = i + 2;
    return { dict, data: bytes.subarray(start, i - 1) };
  }
  lexer.position = lexer.end;
  return { dict, data: bytes.subarray(start) };
}

/* ── 그리기 상태 ── */

class Level {
  constructor(from) {
    this.matrix = from?.matrix ?? IDENTITY;
    this.entries = new Map();
    this.line = from?.line ?? IDENTITY;
    this.leading = from?.leading ?? 0;
    this.font = from?.font ?? null;
    this.size = from?.size ?? 0;
    this.exact = from?.exact ?? true;
  }

  set(key, text, matrix = null) {
    this.entries.delete(key);
    this.entries.set(key, { text, matrix });
  }
}

export class Walker {
  /**
   * visit(object, walker)는 개체마다 불린다. 문자열을 돌려주면 원본 명령 대신 쓰고,
   * 아무것도 돌려주지 않으면 원본을 그대로 둔다
   */
  constructor(content, visit) {
    this.content = content;
    this.visit = visit;
    this.levels = [new Level()];
    this.chunks = [];
    this.copied = 0;
    this.count = 0;
    this.clips = 0;
    this.inText = false;
    this.spans = [];
    // 글자 자리를 다시 잡아야 하는지. line은 줄 시작점이 원본과 달라졌음을 뜻한다
    this.broken = { text: false, line: false };
  }

  get state() {
    return this.levels.at(-1);
  }

  write(text) {
    this.chunks.push(typeof text === "string" ? encoder.encode(text) : text);
  }

  /** 원본의 [copied, start)는 그대로 옮기고 [start, end) 자리에 text를 쓴다 */
  replace(start, end, text) {
    this.write(this.content.bytes.subarray(this.copied, start));
    this.write("\n" + text + "\n");
    this.copied = end;
  }

  source(start, end) {
    return latin.decode(this.content.bytes.subarray(start, end));
  }

  run() {
    for (const op of this.content.operations()) this.step(op);
    const end = this.content.bytes.length;
    while (this.spans.length) this.closeSpan({ start: end, end });
    return this;
  }

  result() {
    this.write(this.content.bytes.subarray(this.copied));
    this.copied = this.content.bytes.length;
    const size = this.chunks.reduce((n, c) => n + c.length, 0);
    const out = new Uint8Array(size);
    let at = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }

  step(op) {
    const { name, args } = op;
    if (this.pathStart != null || PATH_POINTS[name] || name === "m") {
      if (this.stepPath(op)) return;
    }
    if (SHOW.has(name)) this.show(op);
    else if (name === "q") this.levels.push(new Level(this.state));
    else if (name === "Q") this.pop(op);
    else if (name === "cm") this.state.matrix = multiply(matrixOf(args), this.state.matrix);
    else if (name === "BT") {
      this.inText = true;
      this.position(IDENTITY);
      this.broken = { text: false, line: false };
    } else if (name === "ET") {
      this.inText = false;
      this.broken = { text: false, line: false };
    } else if (name === "Tm") {
      this.position(matrixOf(args));
      this.broken = { text: false, line: false };
    } else if (name === "Td" || name === "TD") {
      if (name === "TD") this.setLeading(-number(args[1]));
      this.nextLine(op, number(args[0]), number(args[1]));
    } else if (name === "T*") this.nextLine(op, 0, -this.state.leading);
    else if (name === "Do") this.drawResource(op);
    else if (name === "EI") this.object(KIND.IMAGE, op, { inline: args[0] });
    else if (name === "sh") {
      const shading = this.content.resource("Shading", args[0]?.name);
      if (shading) this.object(KIND.SHADING, op, {});
    } else if (name === "BMC" || name === "BDC") this.openSpan(op);
    else if (name === "EMC") this.closeSpan(op);
    else this.setParameter(op);
  }

  /* ── 표식 구간 ── */

  /** 읽을 글(ActualText)이 따로 적힌 구간은 안의 글자를 고치면 그 글도 빼야 한다 */
  openSpan({ name, args, start, end }) {
    const named = args[1] instanceof Name;
    const dict = named ? this.content.resource("Properties", args[1].name) : args[1];
    const found = this.content.file.get(dict);
    if (name !== "BDC" || !(found instanceof Map) || !found.has("ActualText")) {
      this.spans.push(null);
      return;
    }
    this.replace(start, end, this.source(start, end));
    const mcid = this.content.file.entry(found, "MCID");
    const plain = mcid == null ? "/Span BMC" : `/${args[0].name} <</MCID ${mcid}>> BDC`;
    this.spans.push({ chunk: this.chunks.length - 1, plain, waiting: [] });
  }

  closeSpan({ start, end }) {
    const span = this.spans.pop();
    if (!span?.waiting.length) return;
    const pieces = span.waiting.map((piece) => this.place(piece)).join("");
    this.replace(start, end, `EMC\n${pieces}`);
  }

  /** 읽을 글이 적힌 구간 안에 새 글을 쓰면 그 글에 가려 읽히지 않으므로 구간 뒤로 미룬다 */
  place(piece) {
    const span = this.spans.find(Boolean);
    if (!span) return this.outside(piece);
    span.waiting.push(piece);
    return "";
  }

  setParameter({ name, args, start, end }) {
    const { state } = this;
    const text = () => this.source(start, end);
    if (name === "Tf") {
      state.font = args[0]?.name ?? null;
      state.size = number(args[1]);
    }
    if (name === "TL") this.setLeading(number(args[0]));
    else if (PARAMETERS.has(name)) state.set(name, text());
    else if (name === "gs") state.set("gs" + args[0]?.name, text(), state.matrix);
    // PDFium은 색 공간만 바꾸면 앞서 정한 색을 그대로 쓰므로 앞의 색도 남겨 둔다
    else if (name === "cs" || name === "CS") state.set(name, text());
    else if (FILL_COLOR.has(name)) {
      if (!name.startsWith("sc")) state.entries.delete("cs");
      state.set("fill", text());
    } else if (STROKE_COLOR.has(name)) {
      if (!name.startsWith("SC")) state.entries.delete("CS");
      state.set("stroke", text());
    }
  }

  setLeading(value) {
    this.state.leading = value;
    this.state.set("TL", `${formatNumber(value)} TL`);
  }

  pop({ start, end }) {
    if (this.levels.length > 1) {
      this.levels.pop();
      return;
    }
    // 짝이 없는 Q는 뷰어가 무시하지만, 전체를 q로 감싸면 그 Q가 되므로 지운다
    this.replace(start, end, "");
  }

  position(line) {
    this.state.line = line;
    this.state.exact = true;
  }

  nextLine({ name, start, end }, x, y) {
    this.position(multiply(translation(x, y), this.state.line));
    if (!this.broken.line) {
      this.broken.text = false;
      return;
    }
    const leading = name === "TD" ? `${formatNumber(this.state.leading)} TL\n` : "";
    this.replace(start, end, leading + tm(this.state.line));
    this.broken = { text: false, line: false };
  }

  /* ── 경로 ── */

  stepPath(op) {
    const { name, args } = op;
    if (this.pathStart == null) {
      this.pathStart = op.start;
      this.points = 0;
      this.openMove = false;
      this.current = [0, 0];
      this.first = [0, 0];
    }
    if (name === "m") {
      if (!this.openMove) this.points++;
      this.openMove = true;
      this.first = this.current = [number(args[0]), number(args[1])];
      return true;
    }
    if (PATH_POINTS[name]) {
      this.points += PATH_POINTS[name];
      this.openMove = false;
      if (name === "re") this.first = this.current = [number(args[0]), number(args[1])];
      else this.current = [number(args.at(-2)), number(args.at(-1))];
      return true;
    }
    if (name === "h") {
      const { first, current } = this;
      if (this.points && (first[0] !== current[0] || first[1] !== current[1])) {
        this.points++;
        this.current = first;
      }
      this.openMove = false;
      return true;
    }
    if (name === "W" || name === "W*") {
      this.clip = name;
      this.clipStart = op.start;
      return true;
    }
    const paint = PAINT.get(name);
    if (!paint) return false;
    this.paintPath(op, paint);
    return true;
  }

  paintPath(op, [fill, stroke]) {
    const start = this.pathStart;
    const { clip } = this;
    this.pathStart = null;
    this.clip = null;
    const drawn = this.points > 1 && (fill || stroke);
    const path = clip ? this.source(start, this.clipStart) : null;
    if (drawn) {
      this.object(
        KIND.PATH,
        { ...op, start },
        { fill, stroke, clip, body: path == null ? null : `${path} ${op.name}` },
      );
    }
    if (clip) {
      const { state } = this;
      state.set("clip" + this.clips++, `${path} ${clip} n`, state.matrix);
      state.entries.get("clip" + (this.clips - 1)).clip = true;
    }
  }

  /* ── 개체 ── */

  drawResource(op) {
    const ref = this.content.resource("XObject", op.args[0]?.name);
    const stream = this.content.file.get(ref);
    if (!(stream instanceof Stream)) return;
    const subtype = this.content.file.get(stream.dict.get("Subtype"))?.name;
    if (subtype === "Image") this.object(KIND.IMAGE, op, { ref, stream });
    if (subtype === "Form") this.object(KIND.FORM, op, { ref, stream });
  }

  show(op) {
    const { state } = this;
    const { args } = op;
    let position = "";
    if (op.name === "'" || op.name === '"') {
      if (op.name === '"') {
        state.set("Tw", `${formatNumber(number(args[0]))} Tw`);
        state.set("Tc", `${formatNumber(number(args[1]))} Tc`);
        position += `${state.entries.get("Tw").text} ${state.entries.get("Tc").text}\n`;
      }
      this.position(multiply(translation(0, -state.leading), state.line));
      position += this.broken.line ? tm(state.line) : "T*\n";
      if (this.broken.line) {
        this.replace(op.start, op.end, position + showText(args.at(-1)));
        op = { ...op, start: this.copied, end: this.copied };
      }
      this.broken = { text: false, line: false };
    }
    const list = Array.isArray(args.at(-1)) ? args.at(-1) : [args.at(-1)];
    const strings = list.filter((s) => s instanceof PdfString && s.bytes.length);
    if (!strings.length || !state.font) return;
    this.object(KIND.TEXT, op, {
      items: list,
      font: this.content.resource("Font", state.font),
      fontName: state.font,
      size: state.size,
      exact: state.exact,
      position,
      show: showText(args.at(-1)),
    });
    state.exact = false;
  }

  object(kind, op, detail) {
    const { matrix } = this.state;
    const object = { kind, index: this.count++, start: op.start, end: op.end, matrix, ...detail };
    if (!object.body && kind !== KIND.TEXT) object.body = this.source(op.start, op.end);
    const text = this.visit(object, this);
    if (kind === KIND.TEXT) {
      if (text == null && this.broken.text) {
        this.replace(op.start, op.end, tm(this.textMatrix(object)) + object.show);
        this.broken = { text: false, line: true };
      } else if (text != null) this.replace(op.start, op.end, object.position + text);
      return;
    }
    if (text != null) this.replace(op.start, op.end, text);
  }

  /** 글자 개체의 시작 행렬. 앞 글자에 이어 쓴 것은 PDFium이 준 자리에서 거꾸로 구한다 */
  textMatrix(object) {
    const { line, matrix } = this.state;
    if (object.exact) return line;
    const inverse = invert(multiply(line, matrix));
    if (!inverse || !this.origin) return line;
    const [x] = apply(inverse, ...this.origin(object.index));
    return multiply(translation(x, 0), line);
  }

  /* ── 바꿔 쓸 내용 만들기 ── */

  /** 그리기 상태를 처음부터 다시 만든다. 자르기 영역은 필요할 때만 넣는다 */
  replay(levels, { clip, nested }) {
    let text = "";
    let current = IDENTITY;
    const move = (target) => {
      const inverse = invert(current);
      if (inverse) text += cm(multiply(target, inverse));
      current = target;
    };
    for (const level of levels) {
      if (nested) text += "q\n";
      for (const entry of level.entries.values()) {
        if (entry.clip && !clip) continue;
        if (entry.matrix) move(entry.matrix);
        text += entry.text + "\n";
      }
      if (nested) move(level.matrix);
    }
    if (!nested) move(levels.at(-1).matrix);
    return text;
  }

  /** 모든 자르기 영역과 좌표 변환 밖에서 body를 그리고 원래 상태로 돌아온다 */
  outside(body) {
    const { levels } = this;
    return this.apart(
      "Q\n".repeat(levels.length) + body + this.replay(levels, { clip: true, nested: true }),
    );
  }

  /** 글자 구간 안에서는 q를 쓸 수 없어 구간을 닫고 다시 연다 */
  apart(body) {
    if (!this.inText) return body;
    this.broken = { text: true, line: true };
    return `ET\n${body}BT\n`;
  }

  /** 상태(색·글꼴)는 그대로 두고 좌표는 쪽 기준으로 되돌린 자리에서 그린다 */
  inherit(body) {
    const back = invert(this.state.matrix);
    const state = this.replay(this.levels, { clip: false, nested: false });
    return this.place(`q\n${state}${back ? cm(back) : ""}${body}Q\n`);
  }

  body(object) {
    if (object.kind !== KIND.TEXT) return object.body + "\n";
    return `BT\n${tm(this.textMatrix(object))}${object.show}\nET\n`;
  }

  /**
   * 개체를 쪽 좌표의 matrix만큼 옮겨 그린다. withClip이면 자르기 영역도 함께 옮긴다.
   * 자르기 영역 안에 다 들어 있던 개체는 잘리지 않던 것이라, 옮길 때는 그 영역에서 뺀다
   */
  moved(object, matrix, { withClip, style = "" }) {
    const escapes = !withClip && this.unclipped(object.index) && this.hasClip();
    if (withClip || escapes) {
      const state = this.replay(this.levels, { clip: withClip, nested: false });
      const back = object.outer && invert(object.outer);
      const shift = back ? multiply(multiply(object.outer, matrix), back) : matrix;
      return this.outside(`q\n${cm(shift)}${state}${style}${this.body(object)}Q\n`);
    }
    const ctm = object.outer ? multiply(this.state.matrix, object.outer) : this.state.matrix;
    const inverse = invert(ctm);
    const change = inverse ? multiply(multiply(ctm, matrix), inverse) : IDENTITY;
    return this.apart(`q\n${cm(change)}${style}${this.body(object)}Q\n`);
  }

  hasClip() {
    return this.levels.some(({ entries }) => [...entries.values()].some((e) => e.clip));
  }

  /** 개체를 지우고 이어지는 글자의 자리와 자르기 영역은 지킨다 */
  removed(object) {
    if (object.kind === KIND.TEXT) {
      this.broken = { text: true, line: this.broken.line };
      for (const span of this.spans) {
        if (span) this.chunks[span.chunk] = encoder.encode(`\n${span.plain}\n`);
      }
    }
    return object.clip ? this.clipOnly(object) : "";
  }

  clipOnly(object) {
    return `${this.source(object.start, this.clipStart)} ${object.clip} n\n`;
  }
}

const number = (value) => (typeof value === "number" ? value : 0);

function matrixOf(args) {
  const list = args.slice(-6).map(number);
  return list.length === 6 ? list : IDENTITY;
}

function showText(value) {
  const list = Array.isArray(value) ? value : [value];
  const parts = list.map((item) => {
    if (typeof item === "number") return formatNumber(item);
    if (!(item instanceof PdfString)) return "";
    let hex = "<";
    for (const b of item.bytes) hex += (b < 16 ? "0" : "") + b.toString(16);
    return hex + ">";
  });
  return Array.isArray(value) ? `[${parts.join(" ")}] TJ` : `${parts[0]} Tj`;
}
