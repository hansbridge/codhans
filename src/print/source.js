// 코단스 — 인쇄할 문서를 PDF로 바꾸기: 형식마다 고를 수 있는 설정과 만드는 방법 (2026-12-24)
import { highlightTree } from "@lezer/highlight";
import { invoke } from "@tauri-apps/api/core";
import { api, errorText, extname, isServed, remoteOf } from "../api.js";
import { toBase64 } from "../cloudcrypto.js";
import { isDrawable } from "../docview/drawable.js";
import { highlight, languageSupport } from "../editor.js";
import { decorateMarkdown, drawMermaid, renderMarkdownHtml } from "../markdown.js";
import { IS_ANDROID, isRemote } from "../platform.js";
import paperStyle from "./paper.css?raw";

const OFFICE_APPS = {
  워드: ["doc", "docx", "docm", "dot", "dotx", "rtf"],
  엑셀: ["xls", "xlsx", "xlsm", "xlsb"],
  파워포인트: ["ppt", "pptx", "pptm", "pps", "ppsx"],
  한글: ["hwp", "hwpx"],
};
const OFFICE_FULL_NAMES = {
  워드: "마이크로소프트 워드",
  엑셀: "마이크로소프트 엑셀",
  파워포인트: "마이크로소프트 파워포인트",
  한글: "한컴오피스 한글",
};
const NEVER =
  /^(mp4|mkv|mov|avi|webm|mp3|wav|m4a|flac|ogg|zip|7z|rar|gz|tar|iso|exe|msi|dll|apk|so|bin)$/;
const DESIGN = /^(psd|ai|indd|sketch|fig)$/;

export const officeApp = (name) =>
  Object.keys(OFFICE_APPS).find((app) => OFFICE_APPS[app].includes(extname(name)));

/** 탐색기 메뉴에 「인쇄」를 보일 파일인가 */
export const isPrintable = (name) => !NEVER.test(extname(name)) && !DESIGN.test(extname(name));

/** 화면에 그대로 보일 실패 이유 */
export class PrintProblem extends Error {
  /** retry: 다시 해 보면 될 수 있는 일인가 */
  constructor(title, detail, retry = false) {
    super(detail);
    this.title = title;
    this.retry = retry;
  }
}

/* ── 파일 내용 ── */

async function dataUrlBytes(url) {
  return new Uint8Array(await (await fetch(url)).arrayBuffer());
}

async function fileBytes(path) {
  if (!isRemote(path)) return new Uint8Array(await invoke("read_file_bytes", { path }));
  return dataUrlBytes(isServed(path) ? await api.previewUrl(path) : await api.readDataUrl(path));
}

/** PDF 화면에서 고치는 중인 내용을 주는 쪽. 고친 것이 없으면 null을 준다 */
let editedPdf = async () => null;

/** source: async (doc) => Uint8Array | null. PDF 편집 화면이 켜질 때 한 번 잇는다 */
export function connectPdfSource(source) {
  editedPdf = source;
}

/* ── 웹페이지 → PDF ── */

const pagePdf = (url, look) =>
  IS_ANDROID
    ? import("./android.js").then((device) => device.pagePdf(url, look))
    : invoke("page_pdf", { url, look }).then((bytes) => new Uint8Array(bytes));

const PLAIN_LOOK = { background: true, scale: 1, margin: null };
/** 미리보기 서버가 디스크 대신 덧씌운 내용을 주는, 실제로는 없는 폴더 */
const PAPER_FOLDER = IS_ANDROID ? "/codhans-print" : "C:\\codhans-print";
const paperPath = (name) => `${PAPER_FOLDER}${IS_ANDROID ? "/" : "\\"}${name}`;

/** files는 html이 같은 폴더에서 읽는 파일 { 이름: 내용 } */
async function htmlPdf(html, look = PLAIN_LOOK, files = {}) {
  const page = `${crypto.randomUUID()}.html`;
  const all = Object.entries({ ...files, [page]: html });
  try {
    for (const [name, text] of all) await api.previewSetOverlay(paperPath(name), text);
    return await pagePdf(await api.previewUrl(paperPath(page)), look);
  } finally {
    for (const [name] of all) api.previewClearOverlay(paperPath(name));
  }
}

/** 용지 방향과 여백(mm). PC는 @page를 따르고 휴대폰은 인쇄 설정으로도 알려야 한다 */
const sheetLook = (landscape, margins = [0, 0, 0, 0]) => ({
  ...PLAIN_LOOK,
  sheet: { landscape, margins },
});
const pageRule = (landscape, margins = [0]) =>
  `@page { size: A4 ${landscape ? "landscape" : "portrait"}; margin: ${margins.join("mm ")}mm }`;

const escapeHtml = (text) => text.replace(/[&<>"]/g, (letter) => `&#${letter.charCodeAt(0)};`);

/** 스타일 안에 넣을 글자 */
const cssText = (text) =>
  `"${text.replace(/["\\\n]/g, (letter) => `\\${letter.charCodeAt(0).toString(16)} `)}"`;

/** 화면에서 쓰는 모양 가운데 문서 본문 것만 옮긴다. 색은 어두운 테마에서도 밝은 테마 값을 쓴다 */
function screenStyle() {
  const rules = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]);
  return rules
    .filter((rule) =>
      /^:root$|\[data-theme="?light"?\]$|\.markdown-body|\.hljs|\.alert/.test(
        rule.selectorText || "",
      ),
    )
    .map((rule) => rule.cssText)
    .join("\n");
}

const paper = (title, page, body) => `<!doctype html>
<html lang="ko" data-theme="light">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>${screenStyle()}</style>
<style>${paperStyle}</style>
<style>${page}</style>
</head>
<body>${body}</body>
</html>`;

/* ── 형식별 만들기 ── */

async function markdownPdf(doc) {
  const body = document.createElement("article");
  body.className = "markdown-body print-draft";
  body.innerHTML = renderMarkdownHtml(doc.text);
  const base = isServed(doc.path) ? new URL("./", await api.previewUrl(doc.path)).href : null;
  decorateMarkdown(body, base);
  // 다이어그램은 화면에 붙어 있어야 크기를 재서 그린다
  document.body.append(body);
  try {
    await drawMermaid(body, "default");
  } finally {
    body.remove();
  }
  for (const box of body.querySelectorAll("input")) box.toggleAttribute("checked", box.checked);
  for (const fold of body.querySelectorAll("details")) fold.open = true;
  body.classList.remove("print-draft");
  return htmlPdf(paper(doc.name, "@page { size: A4; margin: 18mm 17mm }", body.outerHTML));
}

/** 색을 입힌 줄들. 편집기와 같은 문법 분석과 색 이름을 쓴다 */
async function codeLines(doc) {
  const { text } = doc;
  const support = await languageSupport(doc);
  const parser = support.language?.parser;
  let html = "";
  let at = 0;
  const put = (from, to, classes) => {
    html += escapeHtml(text.slice(at, from));
    // 색 조각이 줄을 넘으면 줄마다 다시 연다
    const pieces = text.slice(from, to).split("\n");
    html += pieces
      .map((piece) => `<span class="${classes}">${escapeHtml(piece)}</span>`)
      .join("\n");
    at = to;
  };
  if (parser) highlightTree(parser.parse(text), highlight, put);
  html += escapeHtml(text.slice(at));
  return html.replace(/\n$/, "").split("\n");
}

async function codePdf(doc, { numbers, size }) {
  const lines = await codeLines(doc);
  const body = lines
    .map((line, index) => `<div class="line" data-n="${index + 1}">${line}</div>`)
    .join("");
  const head = `
    font: 8.5pt var(--font-ui);
    color: #6b7075;
    vertical-align: bottom;
    padding-bottom: 2mm;
    border-bottom: 0.5pt solid #d0d3d6;`;
  const tab = doc.indent === "tab" ? 4 : doc.indent || 4;
  const page = `
    ${highlight.module?.getRules() || ""}
    @page {
      size: A4;
      margin: 20mm 15mm 15mm;
      @top-left { content: ${cssText(doc.name)}; width: 75%; ${head} }
      @top-right { content: counter(page) " / " counter(pages); width: 25%; ${head} }
    }
    .code { --digits: ${String(lines.length).length}; font-size: ${size}pt; tab-size: ${tab} }`;
  const code = `<div class="code${numbers ? " numbered" : ""}">${body}</div>`;
  return htmlPdf(paper(doc.name, page, code));
}

function pictureSize(url) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () =>
      reject(new PrintProblem("이미지 읽기 실패", "파일이 손상되었거나 지원하지 않는 형식"));
    image.src = url;
  });
}

async function picturePdf(name, url) {
  const { width, height } = await pictureSize(url);
  const wide = width > height;
  const picture = `<div class="picture"><img src="${escapeHtml(url)}"></div>`;
  return htmlPdf(paper(name, pageRule(wide), picture), sheetLook(wide));
}

async function svgPdf(doc) {
  const url = URL.createObjectURL(new Blob([doc.text], { type: "image/svg+xml" }));
  const { width, height } = await pictureSize(url).finally(() => URL.revokeObjectURL(url));
  const wide = width > height;
  // 이미지 주소로 넣으면 따로 둔 글꼴·이미지를 읽지 못해 내용을 그대로 넣는다
  const svg = new DOMParser().parseFromString(doc.text, "image/svg+xml").documentElement;
  if (!svg.hasAttribute("viewBox")) svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.removeAttribute("width");
  svg.removeAttribute("height");
  const picture = `<div class="picture">${svg.outerHTML}</div>`;
  return htmlPdf(paper(doc.name, pageRule(wide), picture), sheetLook(wide));
}

const MARGINS = { normal: null, narrow: 5, none: 0 };

async function webPdf(doc, { background, scale, margin }) {
  const look = { background, scale: scale / 100, margin: MARGINS[margin] };
  if (doc.address) return pagePdf(doc.address, look);
  if (!isServed(doc.path)) return htmlPdf(doc.text, look);
  // 저장하지 않은 수정은 보기 화면과 같은 자리에 덧씌운다. 저장하거나 닫을 때 보기 화면이 걷는다
  if (doc.dirty || isRemote(doc.path)) await api.previewSetOverlay(doc.path, doc.text);
  return pagePdf(await api.previewUrl(doc.path), look);
}

const OFFICE_PROBLEMS = {
  missing: (app) => [
    `${app} 없음`,
    `이 문서의 변환에 ${OFFICE_FULL_NAMES[app]} 필요. 이 PC에 설치되어 있지 않음`,
  ],
  password: () => ["암호가 설정된 문서", "암호를 해제하거나 PDF로 저장한 문서만 인쇄 가능"],
  timeout: (app) => [`${app} 응답 없음`, `${app}에 열린 알림 창이 있으면 닫은 뒤 다시 시도`, true],
  refused: (app) => [`${app} 변환 실패`, `${app}에서 문서가 열리는지 확인 후 다시 시도`, true],
};

/** 앱 글꼴을 인쇄용 문서에 등록하는 스크립트 */
const fontScript = ({ bytes, faces }) => `{
  const bytes = Uint8Array.from(atob("${toBase64(bytes)}"), (letter) => letter.charCodeAt(0));
  for (const { family, ...look } of ${JSON.stringify(faces)}) {
    document.fonts.add(new FontFace(family, bytes, look));
  }
}`;

async function joinPdf(pieces) {
  if (pieces.length === 1) return pieces[0];
  const { openPdf } = await import("../pdfedit/index.js");
  const pdf = await openPdf(pieces[0]);
  try {
    for (const piece of pieces.slice(1)) await pdf.importPages(piece);
    const { pages } = await pdf.info();
    return await pdf.exportPages(pages.map((_, index) => index));
  } finally {
    pdf.close();
  }
}

/** 문서 보기가 그린 내용으로 만든다. 휴대폰과, 그 문서의 프로그램이 없는 PC에서 쓴다 */
async function drawnPdf(doc) {
  const { drawPaper } = await import("../docview/paper.js");
  const file = await fileBytes(doc.path);
  const { runs, fonts, ...missing } = await drawPaper(doc.name, file).catch((error) => {
    throw drawnProblem(error);
  });
  const id = crypto.randomUUID();
  const files = Object.fromEntries(
    fonts.map((font, index) => [`${id}-${index}.js`, fontScript(font)]),
  );
  const scripts = Object.keys(files).map((name) => `<script src="${name}"></script>`);
  const pieces = [];
  for (const { landscape, margins, html } of runs) {
    const page = paper(doc.name, pageRule(landscape, margins), scripts.join("") + html);
    pieces.push(await htmlPdf(page, sheetLook(landscape, margins), files));
  }
  return { bytes: await joinPdf(pieces), ...missing };
}

function drawnProblem(error) {
  const text = errorText(error);
  if (/password|암호|비밀번호|encrypted/i.test(text)) {
    return new PrintProblem(...OFFICE_PROBLEMS.password());
  }
  if (text === "empty") return new PrintProblem("인쇄할 내용 없음", "비어 있는 문서");
  return new PrintProblem("문서 읽기 실패", "파일이 손상되었거나 지원하지 않는 형식", true);
}

/** 프로그램이 없는 PC에서는 코단스가 그린 내용으로 잇는다 */
function officeSource(doc, app) {
  const drawable = isDrawable(doc.name);
  let drawn = IS_ANDROID;
  let lost = "";
  let uncomputed = 0;
  const note = () =>
    IS_ANDROID
      ? "코단스에서 PDF로 변환"
      : drawn
        ? `코단스에서 PDF로 변환 · ${app} 없음`
        : `${app}에서 PDF로 변환`;
  const draw = async () => {
    const made = await drawnPdf(doc);
    ({ lost, uncomputed } = made);
    return made.bytes;
  };
  return {
    waiting: IS_ANDROID ? "PDF로 변환 중" : `${app}에서 PDF로 변환 중`,
    rows: () => [
      { id: "convert", label: "변환", note: note() },
      ...(lost ? [{ id: "lost", label: "제외", note: `${lost} 인쇄 미지원` }] : []),
      ...(uncomputed
        ? [{ id: "uncomputed", label: "수식", note: `계산값 없는 ${uncomputed}칸은 수식으로 인쇄` }]
        : []),
    ],
    async make() {
      if (drawn) return draw();
      try {
        return await officePdf(doc, app);
      } catch (error) {
        if (!drawable || error.reason !== "missing") throw error;
        drawn = true;
        return draw();
      }
    },
  };
}

async function officePdf(doc, app) {
  let { path } = doc;
  if (remoteOf(path)) {
    const headers = { "x-name": encodeURIComponent(doc.name) };
    path = await invoke("save_temp", await fileBytes(path), { headers });
  }
  try {
    return new Uint8Array(await invoke("office_pdf", { path }));
  } catch (error) {
    const known = OFFICE_PROBLEMS[error];
    const problem = known
      ? new PrintProblem(...known(app))
      : new PrintProblem(`${app} 변환 실패`, errorText(error), true);
    throw Object.assign(problem, { reason: error });
  }
}

/* ── 문서 종류마다의 설정 줄과 만드는 방법 ── */

const choice = (id, label, options) => ({ id, label, options });
const number = (id, label, { min, max, step, unit = "" }) => ({ id, label, min, max, step, unit });

const VIEW_ROW = choice("view", "내용", { result: "결과 화면", source: "원문" });
const SIZE_ROW = number("size", "글자", { min: 6, max: 20, step: 1 });
const CODE_ROWS = [choice("numbers", "줄 번호", { true: "포함", false: "제외" }), SIZE_ROW];
const WEB_ROWS = [
  choice("background", "배경색", { true: "포함", false: "제외" }),
  number("scale", "배율", { min: 30, max: 200, step: 10, unit: "%" }),
  choice("margin", "여백", { normal: "보통", narrow: "좁게", none: "없음" }),
];

const START = {
  view: "result",
  numbers: true,
  size: 10,
  background: true,
  scale: 100,
  margin: "normal",
};

const RESULT = {
  markdown: { rows: [], make: markdownPdf },
  html: { rows: WEB_ROWS, make: webPdf },
  svg: { rows: [], make: svgPdf },
};

const nothingIfEmpty = (doc) => {
  if (!doc.text.trim()) throw new PrintProblem("인쇄할 내용 없음", "비어 있는 문서");
};

/**
 * 인쇄 창이 쓰는 문서. doc은 { path, name, kind, text, dirty, indent, mode, page },
 * 작업실의 개발 서버 화면은 { name, address }.
 * rows(options)는 지금 설정에서 보일 줄, make(options)는 PDF 바이트, own은 코단스가 만든 PDF인지
 * (글꼴이 모두 들어 있음), key(options)가 같으면 다시 만들지 않는다
 */
export function describe(doc) {
  const app = officeApp(doc.name);
  const start = { ...START, view: doc.mode === "source" ? "source" : "result" };
  const base = { name: doc.name, page: doc.page || 1, start, own: true, rows: () => [] };

  if (doc.address) {
    return { ...base, rows: () => WEB_ROWS, make: (options) => webPdf(doc, options) };
  }
  if (app) {
    return { ...base, ...officeSource(doc, app) };
  }
  if (doc.kind === "pdf") {
    return { ...base, own: false, make: async () => (await editedPdf(doc)) || fileBytes(doc.path) };
  }
  if (doc.kind === "image") {
    const url = () => (isServed(doc.path) ? api.previewUrl(doc.path) : api.readDataUrl(doc.path));
    return { ...base, make: async () => picturePdf(doc.name, await url()) };
  }

  const result = RESULT[doc.kind];
  const plain = doc.kind === "text" || extname(doc.name) === "csv";
  const code = {
    rows: plain ? [SIZE_ROW] : CODE_ROWS,
    make: (doc_, options) => codePdf(doc_, { ...options, numbers: !plain && options.numbers }),
  };
  const chosen = (options) => (result && options.view === "result" ? result : code);
  return {
    ...base,
    rows: (options) => [...(result ? [VIEW_ROW] : []), ...chosen(options).rows],
    async make(options) {
      nothingIfEmpty(doc);
      return chosen(options).make(doc, options);
    },
  };
}

/** 인쇄할 수 없는 파일이면 이유를 준다 */
export function refusal(name) {
  const extension = extname(name);
  if (DESIGN.test(extension)) {
    return new PrintProblem("인쇄 미지원 형식", "디자인 프로그램에서 PDF로 저장한 뒤 인쇄 가능");
  }
  if (NEVER.test(extension)) {
    return new PrintProblem(
      "인쇄 미지원 형식",
      "동영상, 음악, 압축 파일, 실행 파일은 인쇄 대상이 아님",
    );
  }
  if (IS_ANDROID && officeApp(name) && !isDrawable(name)) {
    return new PrintProblem(
      "휴대폰에서 변환할 수 없는 문서",
      "해당 앱에서 PDF로 공유하면 코단스에서 열어 인쇄 가능",
    );
  }
  return null;
}
