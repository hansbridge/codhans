// PDF 문법 읽기: 파일의 개체와 쪽 내용 스트림이 같은 낱말 규칙을 쓴다

const SPACE = new Uint8Array(256);
for (const c of [0, 9, 10, 12, 13, 32]) SPACE[c] = 1;
const DELIMITER = new Uint8Array(256);
for (const c of "()<>[]{}/%") DELIMITER[c.charCodeAt(0)] = 1;

const latin = new TextDecoder("latin1");
const ESCAPES = { n: 10, r: 13, t: 9, b: 8, f: 12 };

export class Name {
  constructor(name) {
    this.name = name;
  }
}

export class Ref {
  constructor(num, gen = 0) {
    this.num = num;
    this.gen = gen;
  }
}

/** 글자가 아니라 바이트 그대로 둔다. 글꼴 코드와 암호 자료가 섞여 있다 */
export class PdfString {
  constructor(bytes) {
    this.bytes = bytes;
  }
}

export class Operator {
  constructor(name) {
    this.name = name;
  }
}

/** 낱말 하나가 끝났음을 알리는 값. null은 PDF 값이라 쓸 수 없다 */
export const END = Symbol("end");

export class Lexer {
  constructor(bytes, position = 0, end = bytes.length) {
    this.bytes = bytes;
    this.position = position;
    this.end = end;
  }

  skip() {
    const { bytes, end } = this;
    while (this.position < end) {
      const c = bytes[this.position];
      if (SPACE[c]) this.position++;
      else if (c === 37) {
        while (this.position < end && bytes[this.position] !== 10 && bytes[this.position] !== 13) {
          this.position++;
        }
      } else break;
    }
  }

  word() {
    const start = this.position;
    while (this.position < this.end) {
      const c = this.bytes[this.position];
      if (SPACE[c] || DELIMITER[c]) break;
      this.position++;
    }
    return latin.decode(this.bytes.subarray(start, this.position));
  }

  /** 값 하나를 읽는다. 배열과 사전은 안쪽까지 읽고, 그 밖의 낱말은 Operator로 준다 */
  value() {
    this.skip();
    if (this.position >= this.end) return END;
    const { bytes } = this;
    const c = bytes[this.position];
    if (c === 47) {
      this.position++;
      const raw = this.word();
      return new Name(
        raw.replace(/#([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))),
      );
    }
    if (c === 40) return this.literal();
    if (c === 60) {
      if (bytes[this.position + 1] !== 60) return this.hex();
      this.position += 2;
      return this.dictionary();
    }
    if (c === 91) {
      this.position++;
      const list = [];
      for (;;) {
        this.skip();
        if (this.position >= this.end) return list;
        if (bytes[this.position] === 93) {
          this.position++;
          return list;
        }
        push(list, this.value());
      }
    }
    if (DELIMITER[c]) {
      this.position += c === 62 && bytes[this.position + 1] === 62 ? 2 : 1;
      return new Operator(String.fromCharCode(c));
    }
    return this.plain();
  }

  plain() {
    const text = this.word();
    const c = text.charCodeAt(0);
    if ((c >= 48 && c <= 57) || c === 43 || c === 45 || c === 46) {
      const number = Number(text);
      // 「--5」「1.2-3」처럼 어긋난 숫자도 다른 뷰어는 앞부분을 읽는다
      if (Number.isFinite(number)) return number;
      return parseFloat(text.replace(/^([+-])[+-]+/, "$1")) || 0;
    }
    if (text === "true") return true;
    if (text === "false") return false;
    if (text === "null") return null;
    return new Operator(text);
  }

  dictionary() {
    const map = new Map();
    for (;;) {
      this.skip();
      if (this.position >= this.end) return map;
      if (this.bytes[this.position] === 62) {
        this.position += 2;
        return map;
      }
      const key = this.value();
      if (!(key instanceof Name)) continue;
      const list = [];
      this.skip();
      while (this.position < this.end) {
        const c = this.bytes[this.position];
        if (list.length && (c === 47 || c === 62)) break;
        push(list, this.value());
        this.skip();
        if (list.at(-1) instanceof Operator) {
          list.pop();
          break;
        }
        const next = this.bytes[this.position];
        if (typeof list[0] !== "number" && list.length) break;
        if (next === 47 || next === 62) break;
      }
      map.set(key.name, list[0] ?? null);
    }
  }

  literal() {
    const { bytes, end } = this;
    const out = [];
    let depth = 1;
    let i = this.position + 1;
    for (; i < end; i++) {
      let c = bytes[i];
      if (c === 92) {
        c = bytes[++i];
        const mapped = ESCAPES[String.fromCharCode(c)];
        if (mapped != null) out.push(mapped);
        else if (c >= 48 && c <= 55) {
          let value = c - 48;
          for (let n = 0; n < 2 && bytes[i + 1] >= 48 && bytes[i + 1] <= 55; n++) {
            value = value * 8 + bytes[++i] - 48;
          }
          out.push(value & 255);
        } else if (c === 13) {
          if (bytes[i + 1] === 10) i++;
        } else if (c !== 10) out.push(c);
        continue;
      }
      if (c === 40) depth++;
      if (c === 41 && !--depth) break;
      if (c === 13) {
        if (bytes[i + 1] === 10) i++;
        c = 10;
      }
      out.push(c);
    }
    this.position = i + 1;
    return new PdfString(Uint8Array.from(out));
  }

  hex() {
    const digits = [];
    let i = this.position + 1;
    for (; i < this.end && this.bytes[i] !== 62; i++) {
      const value = parseInt(String.fromCharCode(this.bytes[i]), 16);
      if (value >= 0) digits.push(value);
    }
    this.position = i + 1;
    if (digits.length % 2) digits.push(0);
    const out = new Uint8Array(digits.length / 2);
    for (let k = 0; k < out.length; k++) out[k] = digits[k * 2] * 16 + digits[k * 2 + 1];
    return new PdfString(out);
  }
}

/** 배열·사전 안의 「12 0 R」은 낱말 셋이라 읽는 도중에 참조 하나로 합친다 */
function push(list, value) {
  if (value === END) return;
  const isReference = value instanceof Operator && value.name === "R" && list.length > 1;
  if (isReference) {
    const gen = list.pop();
    list.push(new Ref(list.pop(), gen));
    return;
  }
  list.push(value);
}

/** 유효 숫자를 지키면서 지수 표기를 쓰지 않는다. PDF는 지수 표기를 모른다 */
export function formatNumber(value) {
  if (Number.isInteger(value)) return String(value);
  if (!Number.isFinite(value)) return "0";
  const digits = Math.abs(value) < 1 ? 8 : 5;
  return value.toFixed(digits).replace(/\.?0+$/, "") || "0";
}

export function formatName(name) {
  return (
    "/" +
    name.replace(/[^!-~]|[#()<>[\]{}/%]/g, (c) => {
      return "#" + c.charCodeAt(0).toString(16).padStart(2, "0");
    })
  );
}

export function formatHex(bytes) {
  let text = "<";
  for (const b of bytes) text += (b < 16 ? "0" : "") + b.toString(16);
  return text + ">";
}

export function serialize(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number") return formatNumber(value);
  if (typeof value === "boolean") return String(value);
  if (value instanceof Name) return formatName(value.name);
  if (value instanceof Ref) return `${value.num} ${value.gen} R`;
  if (value instanceof PdfString) return formatHex(value.bytes);
  if (Array.isArray(value)) return `[${value.map(serialize).join(" ")}]`;
  if (value instanceof Map) {
    let text = "<<";
    for (const [key, item] of value) text += `${formatName(key)} ${serialize(item)}\n`;
    return text + ">>";
  }
  throw new TypeError("PDF에 사용할 수 없는 값");
}

/** PDF 문자열에 유니코드를 담는 방식. 앞에 순서 표시를 붙인 UTF-16BE다 */
export function utf16(text) {
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes.set([0xfe, 0xff]);
  for (let i = 0; i < text.length; i++) {
    bytes[2 + i * 2] = text.charCodeAt(i) >> 8;
    bytes[3 + i * 2] = text.charCodeAt(i) & 255;
  }
  return bytes;
}
