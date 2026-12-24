// PDFium WebAssembly 준비와 메모리 다루기. 워커와 Node 시험이 같은 코드를 쓴다
import { init } from "@embedpdf/pdfium";
import { PdfEditError } from "./errors.js";
import { IDENTITY } from "./matrix.js";

export { PdfEditError };

const KEEP = 0;
const REMOVE_SECURITY = 3;
const OPEN_ERRORS = { 2: "file", 3: "format", 4: "password", 5: "security", 6: "page" };

export async function createEngine(wasmBinary) {
  // 시험 파일의 경로에 한글이 있으면 엔진이 멈추므로 프로그램 이름을 정해 준다
  const api = await init({ wasmBinary, thisProgram: "pdfium" });
  api.PDFiumExt_Init();
  callDirectly(api);
  return new Engine(api);
}

/**
 * 개체마다 부르는 조회 함수는 문자열 인자가 없어 감싼 함수를 거치지 않고 바로 부른다.
 * 개체가 수만 개인 쪽을 읽는 시간이 크게 준다
 */
function callDirectly(api) {
  const many = /^FPDF(PageObj|ClipPath|Path|PathSegment|Text|TextObj|FormObj|Page)_(Get|Count|Is)/;
  const { wasmExports } = api.pdfium;
  for (const name of Object.keys(api)) {
    if (many.test(name) && wasmExports[name]) api[name] = wasmExports[name];
  }
}

export class Engine {
  constructor(api) {
    this.api = api;
    this.runtime = api.pdfium;
    this.scratch = this.runtime.wasmExports.malloc(4096);
    this.sink = null;
    const receive = (_, pointer, size) => {
      this.sink.push(this.bytes(pointer, size).slice());
      return 1;
    };
    this.writer = this.allocate(8);
    this.runtime.setValue(this.writer, 1, "i32");
    this.runtime.setValue(this.writer + 4, this.runtime.addFunction(receive, "iiii"), "i32");
  }

  /* ── 메모리 ── */

  allocate(size) {
    const pointer = this.runtime.wasmExports.malloc(size);
    if (!pointer) throw new PdfEditError("memory", "문서를 다룰 메모리가 부족합니다");
    return pointer;
  }

  free(pointer) {
    this.runtime.wasmExports.free(pointer);
  }

  bytes(pointer, size) {
    return this.runtime.HEAPU8.subarray(pointer, pointer + size);
  }

  store(data) {
    const pointer = this.allocate(data.length || 1);
    this.runtime.HEAPU8.set(data, pointer);
    return pointer;
  }

  withBytes(data, use) {
    const pointer = this.store(data);
    try {
      return use(pointer);
    } finally {
      this.free(pointer);
    }
  }

  withText(text, use) {
    const data = new Uint8Array(text.length * 2 + 2);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      data[i * 2] = code & 255;
      data[i * 2 + 1] = code >> 8;
    }
    return this.withBytes(data, use);
  }

  floats(count, call) {
    const { scratch } = this;
    const pointers = Array.from({ length: count }, (_, i) => scratch + i * 4);
    if (!call(...pointers)) return null;
    return Array.from(this.runtime.HEAPF32.subarray(scratch >> 2, (scratch >> 2) + count));
  }

  integers(count, call) {
    const { scratch } = this;
    const pointers = Array.from({ length: count }, (_, i) => scratch + i * 4);
    if (!call(...pointers)) return null;
    return Array.from(this.runtime.HEAP32.subarray(scratch >> 2, (scratch >> 2) + count));
  }

  /** 여러 값을 한 구조체에 받는 함수용 */
  struct(count, call) {
    const { scratch } = this;
    if (!call(scratch)) return null;
    return Array.from(this.runtime.HEAPF32.subarray(scratch >> 2, (scratch >> 2) + count));
  }

  withFloats(values, use) {
    return this.withBytes(new Uint8Array(Float32Array.from(values).buffer), use);
  }

  /** 길이를 먼저 묻고 내용을 받는 PDFium 문자열 함수용 */
  text(call, wide = true) {
    const size = call(0, 0);
    if (size <= (wide ? 2 : 1)) return "";
    const pointer = this.allocate(size);
    call(pointer, size);
    const value = wide
      ? this.runtime.UTF16ToString(pointer, size)
      : this.runtime.UTF8ToString(pointer, size);
    this.free(pointer);
    return value;
  }

  /* ── 문서 ── */

  open(data, password = "") {
    const pointer = this.store(data);
    try {
      return new EngineDocument(this, { pointer, size: data.length, users: 0 }, password);
    } catch (error) {
      this.free(pointer);
      throw error;
    }
  }

  blank() {
    return new EngineDocument(this, null, "", this.api.FPDF_CreateNewDocument());
  }

  save(handle, { keepSecurity = false } = {}) {
    this.sink = [];
    const flag = keepSecurity ? KEEP : REMOVE_SECURITY;
    const ok = this.api.FPDF_SaveAsCopy(handle, this.writer, flag);
    const chunks = this.sink;
    this.sink = null;
    if (!ok) throw new PdfEditError("save", "PDF를 저장하지 못했습니다");
    return joinBytes(chunks);
  }

  matrix(object) {
    return this.struct(6, (p) => this.api.FPDFPageObj_GetMatrix(object, p)) ?? IDENTITY;
  }

  setMatrix(object, matrix) {
    this.withFloats(matrix, (p) => this.api.FPDFPageObj_SetMatrix(object, p));
  }

  color(object, stroke) {
    const { api } = this;
    const read = stroke ? api.FPDFPageObj_GetStrokeColor : api.FPDFPageObj_GetFillColor;
    return this.integers(4, (...p) => read(object, ...p));
  }

  bounds(object) {
    return this.floats(4, (...p) => this.api.FPDFPageObj_GetBounds(object, ...p));
  }
}

/** 원본 바이트 하나를 여러 번 열어도 메모리에는 한 벌만 둔다 */
export class EngineDocument {
  constructor(engine, source, password, handle) {
    this.engine = engine;
    this.source = source;
    const { api } = engine;
    this.handle = handle ?? api.FPDF_LoadMemDocument64(source.pointer, source.size, password);
    if (!this.handle) {
      const reason = OPEN_ERRORS[api.FPDF_GetLastError()] ?? "unknown";
      const message = reason === "password" ? "암호가 필요한 PDF입니다" : "PDF를 열지 못했습니다";
      throw new PdfEditError(reason, message);
    }
    if (source) source.users++;
  }

  again() {
    return new EngineDocument(this.engine, this.source, "");
  }

  get pageCount() {
    return this.engine.api.FPDF_GetPageCount(this.handle);
  }

  bytes() {
    return this.engine.bytes(this.source.pointer, this.source.size);
  }

  loadPage(index) {
    const page = this.engine.api.FPDF_LoadPage(this.handle, index);
    if (!page) throw new PdfEditError("page", "쪽을 읽지 못했습니다", { index });
    return page;
  }

  close() {
    if (!this.handle) return;
    this.engine.api.FPDF_CloseDocument(this.handle);
    this.handle = 0;
    if (this.source && !--this.source.users) this.engine.free(this.source.pointer);
  }
}

export function joinBytes(chunks) {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}
