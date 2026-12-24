// PDF 편집 워커: 화면이 멈추지 않게 엔진과 세션을 이곳에서 돌리고, 부른 차례대로 하나씩 처리한다
import wasmUrl from "@embedpdf/pdfium/pdfium.wasm?url";
import { PdfEditError, createEngine } from "./engine.js";
import { needsDecoding } from "./pictures.js";
import { PdfEditSession } from "./session.js";

const fontUrls = import.meta.glob(["../fonts/*.{ttf,otf}", "!../fonts/*ExtraBold.ttf"], {
  query: "?url",
  import: "default",
  eager: true,
});

const waiting = [];
const questions = new Map();
let session = null;
let running = false;
let serial = 0;

const post = (message, transfer = []) => self.postMessage(message, transfer);

async function fetchBytes(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function loadFont(name) {
  const url = fontUrls[`../fonts/${name}`];
  return url ? fetchBytes(url) : null;
}

/** 설치된 글꼴은 화면 쪽에서만 읽을 수 있어 물어본다 */
function askFont(request) {
  const question = ++serial;
  post({ question, request });
  return new Promise((resolve) => questions.set(question, resolve));
}

/** 엔진이 바로 읽지 못하는 형식과 돌려 찍은 사진은 브라우저로 풀어 화소로 바꾼다 */
async function preparePicture(input) {
  if (!input || input.rgba) return input;
  const blob = input instanceof Blob ? input : new Blob([input]);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (!needsDecoding(bytes)) return bytes;
  try {
    const bitmap = await createImageBitmap(blob, { imageOrientation: "from-image" });
    const { width, height } = bitmap;
    const context = new OffscreenCanvas(width, height).getContext("2d");
    context.drawImage(bitmap, 0, 0);
    bitmap.close();
    return { width, height, rgba: context.getImageData(0, 0, width, height).data };
  } catch {
    throw new PdfEditError("image", "읽을 수 없는 이미지입니다");
  }
}

const prepare = {
  async addImage(page, options) {
    return [page, { ...options, image: await preparePicture(options.image) }];
  },
  async replaceImage(page, id, image, options) {
    return [page, id, await preparePicture(image), options];
  },
  async addAnnotation(page, spec) {
    return [page, spec.image ? { ...spec, image: await preparePicture(spec.image) } : spec];
  },
};

/** 새로 만든 큰 바이트는 복사하지 않고 넘긴다 */
function transferOf(method, result) {
  if (method === "render") return [result.rgba.buffer];
  if (method === "currentBytes") return [result.buffer];
  if (method === "save" || method === "exportPages") return [(result.bytes ?? result).buffer];
  return [];
}

async function open(bytes, { password, hasFindFont }) {
  const engine = await createEngine((await fetchBytes(wasmUrl)).buffer);
  const findFont = hasFindFont ? askFont : null;
  session = PdfEditSession.open({ engine, bytes, password, loadFont, findFont });
  return session.info();
}

async function handle({ id, method, args }) {
  try {
    if (method === "open") return post({ id, result: await open(...args) });
    const before = session.stamp();
    const ready = prepare[method] ? await prepare[method](...args) : args;
    const result = await session[method](...ready);
    if (session.stamp() !== before) post({ change: session.info() });
    post({ id, result }, transferOf(method, result));
  } catch (error) {
    // 엔진이 멈춘 뒤에는 같은 워커를 다시 쓸 수 없으므로 화면이 알 수 있게 따로 적는다
    const code = error.code ?? (error instanceof WebAssembly.RuntimeError ? "engine" : "unknown");
    post({ id, error: { code, message: error.message, detail: error.detail, stack: error.stack } });
  }
}

/** 그사이 온 취소를 먼저 받을 수 있게 차례를 한 번 넘긴다 */
function nextTurn() {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      resolve();
    };
    port2.postMessage(null);
  });
}

async function run() {
  running = true;
  while (waiting.length) {
    await handle(waiting.shift());
    await nextTurn();
  }
  running = false;
}

self.onmessage = ({ data }) => {
  if (data.answer) {
    questions.get(data.answer)(data.found);
    questions.delete(data.answer);
  } else if (data.cancel) {
    const at = waiting.findIndex((task) => task.id === data.cancel);
    if (at < 0) return;
    waiting.splice(at, 1);
    post({ id: data.cancel, error: { code: "aborted", message: "취소했습니다" } });
  } else {
    waiting.push(data);
    if (!running) run();
  }
};
