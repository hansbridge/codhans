// 화면에서 쓰는 PDF 편집 문서. 부르는 일은 워커가 처리하고 결과만 돌려준다
import { PdfEditError } from "./errors.js";

const METHODS = [
  ...["info", "outline", "render", "blocks", "objects", "tables", "annotations", "hit"],
  ...["editText", "deleteText", "addText", "mergeText", "splitText"],
  ...["move", "resize", "rotate", "transform", "remove", "addShape", "styleShape"],
  ...["addImage", "replaceImage", "cropImage", "exportImage"],
  ...["insertRow", "duplicateRow", "deleteRow", "setCell"],
  ...["addAnnotation", "updateAnnotation"],
  ...["insertBlankPage", "deletePages", "duplicatePages", "movePages", "rotatePages"],
  ...["importPages", "exportPages", "addTextLayer", "showTextLayer"],
  ...["undo", "redo", "save", "currentBytes", "markSaved"],
];

class PdfDocument {
  constructor(findFont) {
    this.worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });
    this.findFont = findFont;
    this.calls = new Map();
    this.listeners = new Map();
    this.serial = 0;
    this.worker.onmessage = ({ data }) => this.receive(data);
    this.worker.onerror = (event) => {
      this.fail(new PdfEditError("engine", event.message || "PDF 엔진을 시작하지 못했습니다"));
    };
  }

  on(event, listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(listener);
    return () => this.listeners.get(event).delete(listener);
  }

  call(method, args, signal) {
    if (!this.worker) return Promise.reject(new PdfEditError("closed", "닫은 문서입니다"));
    if (signal?.aborted) return Promise.reject(new PdfEditError("aborted", "취소했습니다"));
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.worker.postMessage({ id, method, args });
      signal?.addEventListener("abort", () => this.worker?.postMessage({ cancel: id }));
    });
  }

  receive({ id, result, error, change, question, request }) {
    if (question) {
      this.answer(question, request);
      return;
    }
    if (change) {
      for (const listener of this.listeners.get("change") ?? []) listener(change);
      return;
    }
    const call = this.calls.get(id);
    this.calls.delete(id);
    if (!error) call.resolve(result);
    else call.reject(new PdfEditError(error.code, error.message, error.detail, error.stack));
  }

  async answer(question, request) {
    const found = await Promise.resolve(this.findFont(request)).catch(() => null);
    this.worker?.postMessage({ answer: question, found });
  }

  render(page, { signal, ...options } = {}) {
    return this.call("render", [page, options], signal);
  }

  fail(error) {
    for (const { reject } of this.calls.values()) reject(error);
    this.calls.clear();
  }

  close() {
    this.worker?.terminate();
    this.worker = null;
    this.fail(new PdfEditError("closed", "닫은 문서입니다"));
  }
}

for (const method of METHODS) {
  PdfDocument.prototype[method] ??= function (...args) {
    return this.call(method, args);
  };
}

/** PDF를 연다. findFont는 PC에 설치된 글꼴을 찾아 주는 함수이고 휴대폰에서는 뺀다 */
export async function openPdf(bytes, { password = "", findFont = null } = {}) {
  const pdf = new PdfDocument(findFont);
  try {
    await pdf.call("open", [bytes, { password, hasFindFont: !!findFont }]);
    return pdf;
  } catch (error) {
    pdf.close();
    throw error;
  }
}
