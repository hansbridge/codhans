// 문서에 든 글꼴의 글자 코드 읽기: 코드 ↔ 글자, 글자 폭. 고친 글자를 같은 글꼴로 쓰는 데 필요하다
import { END, Lexer, Name, Operator, PdfString } from "./lexer.js";
import { Stream } from "./pdffile.js";

const GLYPH_NAMES = {
  space: 32,
  exclam: 33,
  quotedbl: 34,
  numbersign: 35,
  dollar: 36,
  percent: 37,
  ampersand: 38,
  quotesingle: 39,
  parenleft: 40,
  parenright: 41,
  asterisk: 42,
  plus: 43,
  comma: 44,
  hyphen: 45,
  period: 46,
  slash: 47,
  zero: 48,
  one: 49,
  two: 50,
  three: 51,
  four: 52,
  five: 53,
  six: 54,
  seven: 55,
  eight: 56,
  nine: 57,
  colon: 58,
  semicolon: 59,
  less: 60,
  equal: 61,
  greater: 62,
  question: 63,
  at: 64,
  bracketleft: 91,
  backslash: 92,
  bracketright: 93,
  asciicircum: 94,
  underscore: 95,
  grave: 96,
  braceleft: 123,
  bar: 124,
  braceright: 125,
  asciitilde: 126,
  quoteleft: 0x2018,
  quoteright: 0x2019,
  quotedblleft: 0x201c,
  quotedblright: 0x201d,
  bullet: 0x2022,
  endash: 0x2013,
  emdash: 0x2014,
  ellipsis: 0x2026,
  periodcentered: 0xb7,
  degree: 0xb0,
  multiply: 0xd7,
  plusminus: 0xb1,
  copyright: 0xa9,
  registered: 0xae,
  trademark: 0x2122,
  won: 0x20a9,
  Euro: 0x20ac,
};

/** 두 바이트 유니코드를 그대로 코드로 쓰는 한글 글자표 */
const UNICODE_CMAP = /^UniKS-(UCS2|UTF16)-/;
/** 완성형·확장 완성형. 한 바이트와 두 바이트 코드가 섞인다 */
const KOREAN_CMAP = /^KSC(ms)?-(UHC|EUC)/;

const codeOf = (bytes) => bytes.reduce((n, b) => n * 256 + b, 0);

export class PdfFont {
  constructor(file, dict) {
    this.file = file;
    this.dict = dict;
    this.subtype = file.entry(dict, "Subtype")?.name ?? "";
    this.composite = this.subtype === "Type0";
    this.baseName = decodeName(file.entry(dict, "BaseFont")?.name ?? "");
    this.subsetted = /^[A-Z]{6}\+/.test(this.baseName);
    this.described = this.type3 && !this.baseName ? this.readDescriptor() : null;
    this.characters = new Map();
    this.codes = new Map();
    this.observed = new Set();
    this.descendant = this.composite ? file.get(file.get(dict.get("DescendantFonts"))?.[0]) : null;
    const encoding = file.get(dict.get("Encoding"));
    this.encodingName = encoding instanceof Name ? encoding.name : "";
    this.ranges = null;
    this.cids = null;
    if (this.composite && encoding instanceof Stream) this.readCMap(encoding);
    if (!this.composite) this.readEncoding(encoding);
    const table = file.get(dict.get("ToUnicode"));
    if (table instanceof Stream) this.readToUnicode(table);
    this.readWidths();
  }

  get type3() {
    return this.subtype === "Type3";
  }

  get vertical() {
    return this.encodingName.endsWith("-V");
  }

  /** 크롬이 만든 Type3 글꼴은 이름과 굵기가 설명 사전에만 있다. 가변 글꼴은 이름의 굵기가 실제와 다르다 */
  readDescriptor() {
    const { file } = this;
    const descriptor = file.get(this.dict.get("FontDescriptor"));
    const name = descriptor && decodeName(file.entry(descriptor, "FontName")?.name ?? "");
    if (!name) return null;
    const weight = file.entry(descriptor, "FontWeight");
    return { name, bold: typeof weight === "number" ? weight >= 600 : null };
  }

  link(code, text, length) {
    if (!text) return;
    this.characters.set(code, text);
    if (!this.codes.has(text)) this.codes.set(text, { code, length });
  }

  /* ── 코드 길이와 글자 ── */

  /** 글자 표시 명령의 바이트를 코드 단위로 나눈다 */
  split(bytes) {
    const list = [];
    for (let i = 0; i < bytes.length;) {
      const length = Math.min(this.codeLength(bytes, i), bytes.length - i);
      list.push({ code: codeOf(bytes.subarray(i, i + length)), length });
      i += length;
    }
    return list;
  }

  codeLength(bytes, at) {
    if (!this.composite) return 1;
    if (KOREAN_CMAP.test(this.encodingName)) return bytes[at] > 0x80 ? 2 : 1;
    if (!this.ranges) return 2;
    for (const { low, high } of this.ranges) {
      const inside = low.every((v, k) => bytes[at + k] >= v && bytes[at + k] <= high[k]);
      if (inside) return low.length;
    }
    return this.ranges[0]?.low.length ?? 2;
  }

  charOf(code) {
    const known = this.characters.get(code);
    if (known) return known;
    if (UNICODE_CMAP.test(this.encodingName)) return String.fromCharCode(code);
    if (KOREAN_CMAP.test(this.encodingName)) {
      const bytes = code > 255 ? [code >> 8, code & 255] : [code];
      return new TextDecoder("euc-kr").decode(Uint8Array.from(bytes));
    }
    return "";
  }

  /** 이 글꼴에서 글자를 나타내는 코드. 없으면 null */
  encode(char) {
    const known = this.codes.get(char);
    if (known) return known;
    if (this.composite && UNICODE_CMAP.test(this.encodingName) && char.length === 1) {
      return { code: char.charCodeAt(0), length: 2 };
    }
    if (this.composite && KOREAN_CMAP.test(this.encodingName)) return koreanCode(char);
    return null;
  }

  /** 문서에서 실제로 쓰인 짝. 글꼴 안에 모양이 있음이 확인된 글자다 */
  observe({ code, length }, char) {
    if (!char.trim() || char === "\ufffd") return;
    if (!this.observed.has(char)) this.codes.set(char, { code, length });
    this.observed.add(char);
  }

  readCMap(stream) {
    const data = this.file.decode(stream);
    this.ranges = [];
    eachCMapBlock(data, "codespacerange", 2, ([low, high]) => {
      this.ranges.push({ low: [...low.bytes], high: [...high.bytes] });
    });
    this.ranges.sort((a, b) => a.low.length - b.low.length);
    const cids = new Map();
    eachCMapBlock(data, "cidchar", 2, ([code, cid]) => cids.set(codeOf(code.bytes), cid));
    eachCMapBlock(data, "cidrange", 3, ([from, to, cid]) => {
      const start = codeOf(from.bytes);
      const end = Math.min(codeOf(to.bytes), start + 65535);
      for (let code = start; code <= end; code++) cids.set(code, cid + code - start);
    });
    if (cids.size) this.cids = cids;
  }

  readToUnicode(stream) {
    const data = this.file.decode(stream);
    const next = (text, step) => {
      const last = text.length - 1;
      return text.slice(0, last) + String.fromCharCode(text.charCodeAt(last) + step);
    };
    eachCMapBlock(data, "bfchar", 2, ([from, to]) => {
      this.link(codeOf(from.bytes), wideText(to), from.bytes.length);
    });
    eachCMapBlock(data, "bfrange", 3, ([from, to, target]) => {
      const start = codeOf(from.bytes);
      const end = Math.min(codeOf(to.bytes), start + 65535);
      for (let code = start; code <= end; code++) {
        const text = Array.isArray(target)
          ? wideText(target[code - start])
          : next(wideText(target), code - start);
        this.link(code, text, from.bytes.length);
      }
    });
  }

  readEncoding(encoding) {
    const base = encoding instanceof Map ? this.file.entry(encoding, "BaseEncoding") : encoding;
    const standard = /^(Helvetica|Times|Courier|Arial)/.test(this.baseName);
    if (base instanceof Name || standard) {
      const label = base?.name === "MacRomanEncoding" ? "macintosh" : "windows-1252";
      const decoder = new TextDecoder(label);
      for (let code = 32; code < 256; code++) {
        if (code !== 127) this.link(code, decoder.decode(Uint8Array.of(code)), 1);
      }
    }
    const list = encoding instanceof Map ? this.file.entry(encoding, "Differences") : null;
    let code = 0;
    for (const item of list ?? []) {
      if (typeof item === "number") code = item;
      else if (item instanceof Name) {
        const old = this.characters.get(code);
        if (old && this.codes.get(old)?.code === code) this.codes.delete(old);
        this.link(code++, characterOfName(item.name), 1);
      }
    }
  }

  /* ── 폭 ── */

  readWidths() {
    const { file, dict } = this;
    this.widths = new Map();
    if (!this.composite) {
      const first = file.entry(dict, "FirstChar") ?? 0;
      const list = file.entry(dict, "Widths");
      list?.forEach((w, i) => this.widths.set(first + i, file.get(w)));
      const descriptor = file.entry(dict, "FontDescriptor");
      this.defaultWidth = list ? (file.entry(descriptor, "MissingWidth") ?? 0) : null;
      // Type3 글꼴의 폭은 1000분의 1이 아니라 글꼴 행렬을 따른다
      this.unit = this.type3 ? Math.abs(file.entry(dict, "FontMatrix")?.[0] ?? 0.001) * 1000 : 1;
      return;
    }
    this.unit = 1;
    this.defaultWidth = file.entry(this.descendant, "DW") ?? 1000;
    const list = file.entry(this.descendant, "W") ?? [];
    for (let i = 0; i < list.length;) {
      const first = file.get(list[i]);
      const second = file.get(list[i + 1]);
      if (Array.isArray(second)) {
        second.forEach((w, k) => this.widths.set(first + k, file.get(w)));
        i += 2;
      } else {
        const width = file.get(list[i + 2]);
        for (let cid = first; cid <= second; cid++) this.widths.set(cid, width);
        i += 3;
      }
    }
    // 폭 표는 글리프 번호로 적혀 있어, 코드를 번호로 바꿀 수 있는 글꼴만 표에서 찾는다
    this.direct = this.encodingName.startsWith("Identity") || this.cids !== null;
  }

  /** 1000분의 1 em 폭. 표에서 알 수 없으면 null */
  width(code) {
    if (this.composite && !this.direct) return null;
    const value = this.widths.get(this.cids?.get(code) ?? code) ?? this.defaultWidth;
    return value == null ? null : value * this.unit;
  }
}

function eachCMapBlock(data, kind, size, use) {
  const lexer = new Lexer(data);
  let inside = false;
  let group = [];
  for (let value = lexer.value(); value !== END; value = lexer.value()) {
    if (value instanceof Operator) {
      inside = value.name === "begin" + kind;
      group = [];
      continue;
    }
    if (!inside) continue;
    group.push(value);
    if (group.length === size) {
      if (group[0] instanceof PdfString) use(group);
      group = [];
    }
  }
}

function wideText(value) {
  if (!(value instanceof PdfString)) return "";
  const { bytes } = value;
  if (bytes.length === 1) return String.fromCharCode(bytes[0]);
  let text = "";
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    text += String.fromCharCode(bytes[i] * 256 + bytes[i + 1]);
  }
  return text === "\0" ? "" : text;
}

function characterOfName(name) {
  if (/^[A-Za-z]$/.test(name)) return name;
  if (GLYPH_NAMES[name]) return String.fromCharCode(GLYPH_NAMES[name]);
  const hex = name.match(/^(?:uni|u)([0-9A-Fa-f]{4,6})$/)?.[1];
  return hex ? String.fromCodePoint(parseInt(hex, 16)) : "";
}

/** 옛 문서는 글꼴 이름을 완성형 바이트로 적는다 */
export function decodeName(name) {
  if (!/[\x80-\xff]/.test(name)) return name;
  const bytes = Uint8Array.from(name, (c) => c.charCodeAt(0));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("euc-kr").decode(bytes);
  }
}

let koreanTable = null;

function koreanCode(char) {
  if (char.charCodeAt(0) < 128) return { code: char.charCodeAt(0), length: 1 };
  if (!koreanTable) {
    koreanTable = new Map();
    const decoder = new TextDecoder("euc-kr");
    for (let high = 0x81; high < 0xff; high++) {
      for (let low = 0x41; low < 0xff; low++) {
        const text = decoder.decode(Uint8Array.of(high, low));
        if (text.length === 1 && text !== "\ufffd") koreanTable.set(text, high * 256 + low);
      }
    }
  }
  const code = koreanTable.get(char);
  return code ? { code, length: 2 } : null;
}
