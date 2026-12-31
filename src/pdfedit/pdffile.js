// PDFium이 저장한 PDF의 개체를 읽고, 바꾼 개체만 갈아 끼워 다시 쓴다.
// PDFium은 늘 고전 xref 표와 풀린 개체로 저장하므로 암호·개체 스트림은 여기서 다루지 않는다
import { Inflate, zlibSync } from "fflate";
import { END, Lexer, Name, Operator, Ref, serialize } from "./lexer.js";

const latin = new TextDecoder("latin1");
const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0) & 255);

export class Stream {
  constructor(dict, data) {
    this.dict = dict;
    this.data = data;
  }
}

export class PdfFile {
  /** getBytes는 부를 때마다 현재 메모리의 바이트를 준다(엔진 메모리는 커지면 자리가 바뀐다) */
  constructor(getBytes) {
    this.getBytes = getBytes;
    this.offsets = new Map();
    this.cache = new Map();
    this.changed = new Map();
    this.readTable();
    this.size = Math.max(0, ...this.offsets.keys()) + 1;
  }

  readTable() {
    const bytes = this.getBytes();
    const tail = latin.decode(bytes.subarray(Math.max(0, bytes.length - 2048)));
    const start = Number(tail.match(/startxref\s+(\d+)(?![\s\S]*startxref)/)?.[1]);
    const lexer = new Lexer(bytes, start);
    const head = lexer.value();
    if (!(head instanceof Operator) || head.name !== "xref") {
      throw new Error("PDF 개체 목록을 읽지 못함");
    }
    for (;;) {
      const first = lexer.value();
      if (first instanceof Operator || first === END) break;
      const count = lexer.value();
      for (let i = 0; i < count; i++) {
        const offset = lexer.value();
        lexer.value();
        const kind = lexer.value();
        if (kind.name === "n") this.offsets.set(first + i, offset);
      }
    }
    this.trailer = lexer.value();
    this.tableStart = start;
  }

  read(num) {
    const offset = this.offsets.get(num);
    if (offset == null) return null;
    const bytes = this.getBytes();
    const lexer = new Lexer(bytes, offset);
    lexer.value();
    lexer.value();
    lexer.value();
    const value = lexer.value();
    if (value instanceof Operator || value === END) return null;
    if (!(value instanceof Map)) return value;
    lexer.skip();
    if (latin.decode(bytes.subarray(lexer.position, lexer.position + 6)) !== "stream") return value;
    let start = lexer.position + 6;
    if (bytes[start] === 13) start++;
    if (bytes[start] === 10) start++;
    const length = this.get(value.get("Length")) ?? 0;
    const stream = new Stream(value, null);
    stream.start = start;
    stream.length = length;
    return stream;
  }

  /** 참조면 따라가서 값을 준다 */
  get(value) {
    let current = value;
    for (let depth = 0; current instanceof Ref && depth < 32; depth++) {
      const { num } = current;
      if (this.changed.has(num)) current = this.changed.get(num);
      else {
        if (!this.cache.has(num)) this.cache.set(num, this.read(num));
        current = this.cache.get(num);
      }
    }
    return current ?? null;
  }

  entry(dict, key) {
    const map = this.get(dict);
    if (map instanceof Stream) return this.get(map.dict.get(key));
    return map instanceof Map ? this.get(map.get(key)) : null;
  }

  add(value) {
    const ref = new Ref(this.size++);
    this.changed.set(ref.num, value);
    return ref;
  }

  set(ref, value) {
    this.changed.set(ref.num, value);
  }

  raw(stream) {
    if (stream.data) return stream.data;
    return this.getBytes().subarray(stream.start, stream.start + stream.length);
  }

  decode(stream) {
    let data = this.raw(stream);
    const list = (key, short) => {
      const value = this.get(stream.dict.get(key) ?? stream.dict.get(short));
      if (value == null) return [];
      return (Array.isArray(value) ? value : [value]).map((v) => this.get(v));
    };
    const parameters = list("DecodeParms", "DP");
    for (const [i, filter] of list("Filter", "F").entries()) {
      data = applyFilter(filter.name, data, parameters[i], this);
    }
    return data;
  }

  /** 쪽 사전을 차례대로 준다. 물려받는 값은 쪽에 직접 있는 것처럼 찾는다 */
  pages() {
    const list = [];
    const seen = new Set();
    const visit = (ref, inherited) => {
      if (!(ref instanceof Ref) || seen.has(ref.num)) return;
      seen.add(ref.num);
      const node = this.get(ref);
      if (!(node instanceof Map)) return;
      const next = { ...inherited };
      for (const key of ["Resources", "MediaBox", "CropBox", "Rotate"]) {
        if (node.has(key)) next[key] = node.get(key);
      }
      const kids = this.get(node.get("Kids"));
      if (Array.isArray(kids)) for (const kid of kids) visit(kid, next);
      else list.push({ ref, dict: node, inherited: next });
    };
    const root = this.get(this.trailer.get("Root"));
    visit(root?.get("Pages"), {});
    return list;
  }

  /** 어디서도 쓰지 않는 개체는 빼고 쓴다. 지운 글자와 이미지가 파일에 남지 않게 한다 */
  write() {
    const bytes = this.getBytes();
    const used = this.reachable();
    const starts = [...this.offsets.values(), this.tableStart].sort((a, b) => a - b);
    const chunks = [];
    const offsets = [];
    let position = 0;
    const emit = (chunk) => {
      chunks.push(chunk);
      position += chunk.length;
    };
    emit(bytes.subarray(0, starts[0]));
    for (const num of [...used].sort((a, b) => a - b)) {
      offsets.push([num, position]);
      if (this.changed.has(num)) {
        for (const chunk of objectChunks(num, this.changed.get(num))) emit(chunk);
        continue;
      }
      const start = this.offsets.get(num);
      emit(bytes.subarray(start, nextStart(starts, start)));
      if (bytes[nextStart(starts, start) - 1] > 32) emit(ascii("\n"));
    }
    const table = position;
    const size = offsets.at(-1)[0] + 1;
    let text = "xref\n0 1\n0000000000 65535 f\r\n";
    for (let i = 0; i < offsets.length;) {
      let j = i;
      while (j + 1 < offsets.length && offsets[j + 1][0] === offsets[j][0] + 1) j++;
      text += `${offsets[i][0]} ${j - i + 1}\n`;
      for (; i <= j; i++) text += `${String(offsets[i][1]).padStart(10, "0")} 00000 n\r\n`;
    }
    const trailer = new Map(this.trailer);
    trailer.set("Size", size);
    text += `trailer\n${serialize(trailer)}\nstartxref\n${table}\n%%EOF\n`;
    emit(ascii(text));

    const out = new Uint8Array(position);
    let at = 0;
    for (const chunk of chunks) {
      out.set(chunk, at);
      at += chunk.length;
    }
    return out;
  }

  reachable() {
    const used = new Set();
    const queue = [this.trailer];
    while (queue.length) {
      const value = queue.pop();
      if (value instanceof Ref) {
        const exists = this.changed.has(value.num) || this.offsets.has(value.num);
        if (used.has(value.num) || !exists) continue;
        used.add(value.num);
        const cached = this.cache.has(value.num);
        queue.push(this.get(value));
        // 큰 문서에서 모든 개체를 메모리에 남기지 않는다
        if (!cached) this.cache.delete(value.num);
      } else if (Array.isArray(value)) {
        for (const item of value) if (item && typeof item === "object") queue.push(item);
      } else if (value instanceof Map) {
        for (const item of value.values()) if (item && typeof item === "object") queue.push(item);
      } else if (value instanceof Stream) queue.push(value.dict);
    }
    return used;
  }
}

function nextStart(starts, start) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (starts[middle] > start) high = middle;
    else low = middle + 1;
  }
  return starts[low];
}

function objectChunks(num, value) {
  if (!(value instanceof Stream)) return [ascii(`${num} 0 obj\n${serialize(value)}\nendobj\n`)];
  const dict = new Map(value.dict);
  dict.set("Length", value.data.length);
  return [
    ascii(`${num} 0 obj\n${serialize(dict)}\nstream\n`),
    value.data,
    ascii("\nendstream\nendobj\n"),
  ];
}

export function compressed(data, entries = {}) {
  const dict = new Map(Object.entries(entries));
  dict.set("Filter", new Name("FlateDecode"));
  return new Stream(dict, zlibSync(data));
}

/* ── 압축 풀기 ── */

function applyFilter(name, data, parameters, file) {
  if (name === "FlateDecode" || name === "Fl") {
    return predict(inflate(data), parameters, file);
  }
  if (name === "LZWDecode" || name === "LZW") {
    const early = file.entry(parameters, "EarlyChange") ?? 1;
    return predict(unlzw(data, early), parameters, file);
  }
  if (name === "ASCIIHexDecode" || name === "AHx") {
    const lexer = new Lexer(data, -1);
    return lexer.hex().bytes;
  }
  if (name === "ASCII85Decode" || name === "A85") return unascii85(data);
  if (name === "RunLengthDecode" || name === "RL") return unrun(data);
  throw new Error("지원하지 않는 압축 형식: " + name);
}

function join(chunks) {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** 끝이 잘린 압축도 읽히는 데까지 읽는다. PDFium과 다른 뷰어도 그렇게 보여 준다 */
function inflate(data) {
  const chunks = [];
  const tool = new Inflate((chunk) => chunks.push(chunk));
  try {
    for (let i = 2; i < data.length; i += 65536) {
      tool.push(data.subarray(i, i + 65536), i + 65536 >= data.length);
    }
  } catch {
    // 읽힌 앞부분만 쓴다
  }
  return chunks.length ? join(chunks) : new Uint8Array();
}

function unlzw(data, early) {
  const chunks = [];
  let table;
  let width;
  let previous;
  const reset = () => {
    table = Array.from({ length: 258 }, (_, i) => (i < 256 ? Uint8Array.of(i) : null));
    width = 9;
    previous = null;
  };
  reset();
  let buffer = 0;
  let bits = 0;
  for (const byte of data) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    if (bits < width) continue;
    bits -= width;
    const code = (buffer >>> bits) & ((1 << width) - 1);
    buffer &= (1 << bits) - 1;
    if (code === 256) {
      reset();
      continue;
    }
    if (code === 257) break;
    const known = table[code];
    if (!known && !previous) break;
    const entry = known ?? Uint8Array.of(...previous, previous[0]);
    chunks.push(entry);
    if (previous && table.length < 4096) table.push(Uint8Array.of(...previous, entry[0]));
    previous = entry;
    if (table.length + early >= 1 << width && width < 12) width++;
  }
  return chunks.length ? join(chunks) : new Uint8Array();
}

function unascii85(data) {
  const out = [];
  let group = [];
  const flush = () => {
    if (group.length < 2) return;
    const count = group.length - 1;
    while (group.length < 5) group.push(84);
    let value = group.reduce((n, d) => n * 85 + d, 0);
    const bytes = [];
    for (let i = 0; i < 4; i++) {
      bytes.unshift(value % 256);
      value = Math.floor(value / 256);
    }
    out.push(...bytes.slice(0, count));
    group = [];
  };
  for (const c of data) {
    if (c === 126) break;
    if (c === 122 && !group.length) out.push(0, 0, 0, 0);
    else if (c >= 33 && c <= 117) {
      group.push(c - 33);
      if (group.length === 5) flush();
    }
  }
  flush();
  return Uint8Array.from(out);
}

function unrun(data) {
  const out = [];
  for (let i = 0; i < data.length;) {
    const n = data[i++];
    if (n === 128) break;
    if (n < 128) {
      for (let k = 0; k <= n; k++) out.push(data[i++]);
    } else {
      for (let k = 0; k < 257 - n; k++) out.push(data[i]);
      i++;
    }
  }
  return Uint8Array.from(out);
}

function predict(data, parameters, file) {
  const predictor = file.entry(parameters, "Predictor") ?? 1;
  if (predictor < 2) return data;
  const colors = file.entry(parameters, "Colors") ?? 1;
  const depth = file.entry(parameters, "BitsPerComponent") ?? 8;
  const columns = file.entry(parameters, "Columns") ?? 1;
  const unit = Math.max(1, (colors * depth) >> 3);
  const width = (columns * colors * depth + 7) >> 3;
  if (predictor === 2) {
    if (depth !== 8) return data;
    const out = data.slice();
    for (let i = 0; i < out.length; i++) if (i % width >= unit) out[i] += out[i - unit];
    return out;
  }
  const rows = Math.ceil(data.length / (width + 1));
  const out = new Uint8Array(rows * width);
  for (let y = 0; y < rows; y++) {
    const kind = data[y * (width + 1)];
    for (let x = 0; x < width; x++) {
      const raw = data[y * (width + 1) + 1 + x] ?? 0;
      const at = y * width + x;
      const left = x >= unit ? out[at - unit] : 0;
      const up = y ? out[at - width] : 0;
      const corner = y && x >= unit ? out[at - width - unit] : 0;
      out[at] = raw + pngGuess(kind, left, up, corner);
    }
  }
  return out;
}

function pngGuess(kind, left, up, corner) {
  if (kind === 1) return left;
  if (kind === 2) return up;
  if (kind === 3) return (left + up) >> 1;
  if (kind !== 4) return 0;
  const guess = left + up - corner;
  const a = Math.abs(guess - left);
  const b = Math.abs(guess - up);
  const c = Math.abs(guess - corner);
  if (a <= b && a <= c) return left;
  return b <= c ? up : corner;
}
