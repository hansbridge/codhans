// 코단스 — 보기 화면: 마크다운 렌더링, HTML 실제 화면(미리보기 서버), 이미지, PDF, 원문과 스크롤 맞춤 (2026-12-04, PDF 12-14)
import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import powershell from "highlight.js/lib/languages/powershell";
import dos from "highlight.js/lib/languages/dos";
import { unfoldAll } from "@codemirror/language";
import { api, errorText, isServed } from "./api.js";
import { IS_ANDROID, isRemote, isUri, openLink } from "./platform.js";
import { isGithub } from "./github.js";
import { settings, setSetting } from "./store.js";
import { getView, goToLine } from "./editor.js";
import { isViewOnly } from "./kinds.js";
import { el, icon, iconButton, menuAt, toast, setChildren } from "./ui.js";

hljs.registerLanguage("powershell", powershell);
hljs.registerLanguage("dos", dos);
hljs.registerAliases(["bat", "cmd"], { languageName: "dos" });

const PREVIEW_KINDS = new Set(["markdown", "html", "svg", "image", "pdf"]);
const WIDTHS = [
  { id: "full", label: "전체 폭", icon: "monitor", width: null },
  { id: "tablet", label: "태블릿 768", icon: "tablet", width: 768 },
  { id: "phone", label: "휴대폰 390", icon: "phone", width: 390 },
];

const docArea = document.getElementById("docarea");
const pane = document.getElementById("preview-pane");
const modesHost = document.getElementById("viewmodes");

/**
 * 보기 칸이 그리는 문서를 알려 주는 쪽. 편집기는 열린 문서(docs.js)를, 작업실은 실시간 보기를 이어 준다.
 * readOnly면 보기 칸에서 원문을 고치지 않는다(체크 상자 등). modeNames로 보기 방식 이름을 바꿀 수 있다.
 * onPage는 PDF에서 보던 쪽이 바뀔 때 부른다.
 */
let host = {
  current: () => null,
  text: () => "",
  open: () => {},
  onPage: () => {},
  readOnly: false,
  modeNames: {},
};

export function connect(next) {
  host = { ...host, ...next };
}

const current = () => host.current();

let renderTimer = 0;
let frameState = { docId: null, url: null, errors: [], width: "full" };
let lineMarks = [];
let syncLock = 0;

/* ── 마크다운 ── */

const md = new MarkdownIt({
  html: true,
  linkify: true,
  highlight(code, language) {
    if (language && hljs.getLanguage(language)) {
      return hljs.highlight(code, { language, ignoreIllegals: true }).value;
    }
    return "";
  },
});

function slugify(text, used) {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
  const count = used.get(base) || 0;
  used.set(base, count + 1);
  return count ? `${base}-${count}` : base;
}

// 원문 줄 번호를 각 덩어리에 달아 두 화면의 스크롤을 맞추고, 제목에 이동용 이름을 붙인다.
// env.lineOffset: 머리말(front matter)을 떼어 낸 줄 수
md.core.ruler.push("hanseditor_lines", (state) => {
  const used = new Map();
  const offset = state.env.lineOffset || 0;
  state.tokens.forEach((token, index) => {
    if (token.map && token.nesting !== -1)
      token.attrSet("data-line", String(token.map[0] + offset));
    if (token.type === "heading_open")
      token.attrSet("id", slugify(state.tokens[index + 1].content, used));
  });
});

const defaultFence = md.renderer.rules.fence;
md.renderer.rules.fence = (tokens, index, options, env, self) => {
  const token = tokens[index];
  if (token.info.trim() === "mermaid") {
    const line = token.map[0] + (env.lineOffset || 0);
    return `<div class="mermaid" data-line="${line}">${md.utils.escapeHtml(token.content)}</div>`;
  }
  return defaultFence(tokens, index, options, env, self);
};

// 깃허브와 같은 규칙: 화면 전체를 삼키는 태그(<style> 뒤 글이 통째로 사라지는 등)는 글자로 보여 준다
const SWALLOWING_TAGS =
  /<(\/?)(title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)(?=[\s>/])/gi;
for (const rule of ["html_block", "html_inline"]) {
  md.renderer.rules[rule] = (tokens, index) =>
    tokens[index].content.replace(SWALLOWING_TAGS, "&lt;$1$2");
}

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/** 맨 위 --- 사이 머리말(이름·설명 같은 문서 정보)을 떼어 작은 표로 만든다. */
function frontMatterTable(source) {
  const rows = [];
  for (const line of source.split(/\r?\n/)) {
    const pair = line.match(/^([\w.-]+):\s?(.*)$/);
    if (pair) rows.push([pair[1], pair[2]]);
    else if (rows.length && line.trim()) rows.at(-1)[1] += "\n" + line.trim();
  }
  const cells = rows
    .map(([key, value]) => {
      const text = md.utils.escapeHtml(value.replace(/^["']|["']$/g, ""));
      return `<tr><th>${md.utils.escapeHtml(key)}</th><td>${text}</td></tr>`;
    })
    .join("");
  return `<table class="front-matter" data-line="0"><tbody>${cells}</tbody></table>`;
}

function renderMarkdownHtml(text) {
  const match = text.match(FRONT_MATTER);
  const body = match ? text.slice(match[0].length) : text;
  const lineOffset = match ? match[0].split("\n").length - 1 : 0;
  const head = match ? frontMatterTable(match[1]) : "";
  return DOMPurify.sanitize(head + md.render(body, { lineOffset }));
}

const ALERT_TITLES = {
  NOTE: "참고",
  TIP: "팁",
  IMPORTANT: "중요",
  WARNING: "주의",
  CAUTION: "경고",
};

const isRelative = (src) => !/^(https?:|data:|blob:)/i.test(src);

/** 휴대폰에서 파일 하나만 고르면 안드로이드가 옆 파일을 못 읽게 한다. 폴더를 고르면 그 안의 같은 문서로 바꿔 연다 */
const folderButton = (doc) =>
  el(
    "button.btn.small",
    {
      type: "button",
      onclick: () => document.dispatchEvent(new CustomEvent("open-doc-folder", { detail: doc })),
    },
    "폴더 열기",
  );

/** 렌더링 뒤 손질: 체크 목록, 깃허브 알림 상자, 상대 경로 이미지. */
function decorate(body, baseUrl) {
  for (const item of body.querySelectorAll("li")) {
    const first =
      item.firstChild?.nodeType === 3 ? item.firstChild : item.firstElementChild?.firstChild;
    const match = first?.nodeType === 3 && first.textContent.match(/^\[( |x|X)\]\s/);
    if (!match) continue;

    first.textContent = first.textContent.slice(match[0].length);
    const box = el("input", {
      type: "checkbox",
      checked: match[1] !== " ",
      disabled: host.readOnly,
    });
    box.addEventListener("change", () => toggleTask(Number(item.dataset.line)));
    first.before(box);
    item.classList.add("task");
  }

  for (const quote of body.querySelectorAll("blockquote")) {
    const first = quote.querySelector("p");
    const match = first?.textContent.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/);
    if (!match) continue;
    first.innerHTML = first.innerHTML.replace(/^\[!\w+\]\s*(<br>)?/, "");
    quote.classList.add("alert", `alert-${match[1].toLowerCase()}`);
    quote.prepend(el("div.alert-title", {}, ALERT_TITLES[match[1]]));
  }

  if (baseUrl) {
    for (const image of body.querySelectorAll("img[src]")) {
      const src = image.getAttribute("src");
      if (isRelative(src)) image.src = new URL(src, baseUrl).href;
    }
  } else if (isUri(current().path)) {
    const missing = [...body.querySelectorAll("img[src]")].some((image) =>
      isRelative(image.getAttribute("src")),
    );
    if (missing) {
      body.prepend(
        el("div.folder-hint", {}, [
          el("span", {}, "문서에 딸린 이미지는 폴더째 열어야 보여요"),
          folderButton(current()),
        ]),
      );
    }
  }
}

/** 보기 화면의 체크 상자를 누르면 원문의 [ ] / [x] 를 바꾼다. */
function toggleTask(lineIndex) {
  if (host.readOnly) return;
  const view = getView();
  const line = view.state.doc.line(lineIndex + 1);
  const match = line.text.match(/\[( |x|X)\]/);
  if (!match) return;
  const from = line.from + match.index + 1;
  view.dispatch({ changes: { from, to: from + 1, insert: match[1] === " " ? "x" : " " } });
}

async function renderMermaid(body) {
  const nodes = body.querySelectorAll(".mermaid");
  if (!nodes.length) return;
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({ startOnLoad: false, theme: settings.theme === "dark" ? "dark" : "default" });
  try {
    await mermaid.run({ nodes });
  } catch (error) {
    console.warn(error);
  }
}

async function renderMarkdown(doc) {
  let body = pane.querySelector(".markdown-body");
  if (!body) {
    pane.replaceChildren(el("div.preview-scroll", {}, [(body = el("article.markdown-body"))]));
    pane.querySelector(".preview-scroll").addEventListener("scroll", onPreviewScroll);
    body.addEventListener("click", onMarkdownClick);
    body.addEventListener("dblclick", onMarkdownDoubleClick);
  }

  const baseUrl = isServed(doc.path) ? new URL("./", await api.previewUrl(doc.path)).href : null;
  if (doc !== current()) return;
  body.innerHTML = renderMarkdownHtml(host.text(doc));
  decorate(body, baseUrl);
  applyFolds(body, doc);
  lineMarks = [...body.querySelectorAll("[data-line]")].map((node) => ({
    line: Number(node.dataset.line),
    node,
  }));
  syncFromEditor();
  renderMermaid(body);
}

/* ── 장 접기: 제목을 누르면 그 장(아래 작은 장 포함)을 접고 편다 ── */

const HEADING_TAG = /^H([1-6])$/;

function applyFolds(body, doc) {
  const folds = doc.previewFolds || new Set();
  let hideBelow = 0;
  for (const node of body.children) {
    const level = Number(node.tagName.match(HEADING_TAG)?.[1] || 0);
    if (level && hideBelow && level <= hideBelow) hideBelow = 0;
    node.classList.toggle("fold-hidden", doc.headingsOnly ? !level : Boolean(hideBelow));
    if (!level) continue;

    const folded = !doc.headingsOnly && folds.has(node.id);
    node.classList.add("foldable");
    node.classList.toggle("folded", folded);
    if (folded && !hideBelow) hideBelow = level;
  }
}

/** 「제목만 보기」를 켜거나 끈다. 끌 때는 하나씩 접어 둔 장도 모두 편다. */
export function setHeadingsOnly(doc, on) {
  if (!doc) return;
  doc.headingsOnly = on;
  if (!on) doc.previewFolds?.clear();
  const body = pane.querySelector(".markdown-body");
  if (body && doc === current()) applyFolds(body, doc);
}

function toggleFold(heading) {
  const doc = current();
  if (doc.headingsOnly) {
    // 제목만 보던 중 누른 장으로 들어간다
    setHeadingsOnly(doc, false);
    unfoldAll(getView());
    heading.scrollIntoView({ block: "start" });
    return;
  }
  doc.previewFolds ||= new Set();
  if (!doc.previewFolds.delete(heading.id)) doc.previewFolds.add(heading.id);
  applyFolds(pane.querySelector(".markdown-body"), doc);
}

/** 목차·장 이동 칸에서 보기 칸만 보고 있을 때 그 줄의 덩어리로 옮긴다 */
export function scrollPreviewToLine(lineNumber) {
  const mark = [...lineMarks].reverse().find((item) => item.line <= lineNumber - 1);
  mark?.node.scrollIntoView({ block: "start" });
}

async function onMarkdownClick(event) {
  const link = event.target.closest("a[href]");
  if (!link) {
    const heading = event.target.closest("h1, h2, h3, h4, h5, h6");
    if (heading && !getSelection().toString()) toggleFold(heading);
    return;
  }
  event.preventDefault();
  const href = link.getAttribute("href");

  if (href.startsWith("#")) {
    pane
      .querySelector(`[id="${CSS.escape(decodeURIComponent(href.slice(1)))}"]`)
      ?.scrollIntoView({ block: "start" });
  } else if (/^(https?:|mailto:)/i.test(href)) {
    openLink(href);
  } else if (current()?.path) {
    openFileLink(href.split("#")[0]);
  }
}

/** 문서 속 파일 링크(문서 기준 상대 경로)를 편집기에서 연다 */
async function openFileLink(href) {
  const target = await api.resolveLink(current().path, decodeURIComponent(href)).catch(() => null);
  const kind = target && (await api.pathKind(target).catch(() => null));
  if (kind === "file") host.open(target);
  else toast("링크한 파일을 찾을 수 없어요");
}

function onMarkdownDoubleClick(event) {
  const node = event.target.closest("[data-line]");
  if (node) goToLine(Number(node.dataset.line) + 1);
}

/* ── 스크롤 맞춤 ── */

function nodeTop(node, scroller) {
  return (
    node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
  );
}

export function syncFromEditor() {
  const scroller = pane.querySelector(".preview-scroll");
  if (!scroller || current()?.mode !== "split" || !lineMarks.length || Date.now() < syncLock) return;

  const view = getView();
  const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop);
  const line = view.state.doc.lineAt(block.from).number - 1;
  const fraction = block.height ? (view.scrollDOM.scrollTop - block.top) / block.height : 0;
  const position = line + Math.max(0, Math.min(1, fraction));

  const nextIndex = lineMarks.findIndex((mark) => mark.line > position);
  const previous = lineMarks[(nextIndex < 0 ? lineMarks.length : nextIndex) - 1];
  const next = nextIndex < 0 ? null : lineMarks[nextIndex];

  let target = 0;
  if (previous) {
    const from = nodeTop(previous.node, scroller);
    const to = next ? nodeTop(next.node, scroller) : scroller.scrollHeight;
    const span = (next ? next.line : view.state.doc.lines) - previous.line || 1;
    target = from + (to - from) * ((position - previous.line) / span);
  }
  syncLock = 0;
  scroller.dataset.programmatic = "1";
  scroller.scrollTop = target - 12;
}

function onPreviewScroll(event) {
  const scroller = event.currentTarget;
  if (scroller.dataset.programmatic) {
    delete scroller.dataset.programmatic;
    return;
  }
  if (current()?.mode !== "split") return;

  const top = scroller.scrollTop + 12;
  const mark =
    [...lineMarks].reverse().find((item) => nodeTop(item.node, scroller) <= top) || lineMarks[0];
  if (!mark) return;

  const view = getView();
  const line = view.state.doc.line(Math.min(mark.line + 1, view.state.doc.lines));
  syncLock = Date.now() + 150;
  view.scrollDOM.scrollTop = view.lineBlockAt(line.from).top;
}

/* ── HTML·SVG: 미리보기 서버 주소로 실제 사이트처럼 띄운다 ── */

function frameElements() {
  let frame = pane.querySelector("iframe");
  if (frame) return frame;

  frame = el("iframe", { title: "미리보기" });
  const stage = el("div.frame-stage", {}, [frame]);
  pane.replaceChildren(el("div.preview-bar"), stage);
  return frame;
}

/** 미리보기 서버를 거치지 않는 문서: 따로 둔 이미지·CSS는 못 불러온다 */
function frameNote(doc) {
  if (!doc.path) return "저장 전 문서 — 이미지·CSS 상대 경로는 저장 뒤에 보여요";
  if (isGithub(doc.path)) return "깃허브 · 읽기 전용 — 외부 이미지·CSS는 표시되지 않아요";
  return "이미지·CSS는 폴더째 열어야 보여요";
}

/** 휴대폰 미리보기 주소의 앞부분은 켤 때마다 바뀌는 열쇠라 파일 이름만 보인다 */
function shownAddress(url) {
  return IS_ANDROID ? decodeURIComponent(new URL(url).pathname.slice(1)) : url.replace(/^http:\/\//, "");
}

function renderFrameBar(doc) {
  const bar = pane.querySelector(".preview-bar");
  const errors = frameState.errors;
  const current = WIDTHS.find((item) => item.id === frameState.width);
  bar.classList.toggle("note", !frameState.url);

  setChildren(
    bar,
    el(
      "span.preview-address",
      { title: frameState.url || "" },
      frameState.url ? shownAddress(frameState.url) : frameNote(doc),
    ),
    !frameState.url && isUri(doc.path) ? folderButton(doc) : null,
    errors.length
      ? el(
          "button.badge-danger",
          {
            type: "button",
            title: "페이지 오류",
            onclick: (event) =>
              menuAt(
                event.currentTarget,
                errors.slice(-12).map((message) => ({ label: message.slice(0, 140) })),
              ),
          },
          [icon("alert"), `오류 ${errors.length}`],
        )
      : null,
    iconButton(current.icon, `화면 폭: ${current.label}`, (event) =>
      menuAt(
        event.currentTarget,
        WIDTHS.map((item) => ({
          label: item.label,
          icon: item.icon,
          checked: item.id === frameState.width,
          action: () => {
            frameState.width = item.id;
            applyFrameWidth();
            renderFrameBar(doc);
          },
        })),
      ),
    ),
    iconButton("refresh", "새로고침", () => reloadFrame(doc)),
    iconButton(
      "external",
      "기본 브라우저로 열기",
      () => frameState.url && openLink(frameState.url),
    ),
  );
}

function applyFrameWidth() {
  const frame = pane.querySelector("iframe");
  const width = WIDTHS.find((item) => item.id === frameState.width).width;
  frame.style.width = width ? `${width}px` : "100%";
  frame.parentElement.classList.toggle("device", Boolean(width));
}

async function renderFrame(doc) {
  const frame = frameElements();
  const sameDoc = frameState.docId === doc.id;
  frameState.docId = doc.id;

  // address: 작업실이 켜 둔 개발 서버처럼 파일 대신 띄울 주소
  if (doc.address || isServed(doc.path)) {
    // 휴대폰에서 고른 폴더의 문서는 읽어 둔 내용을 그대로 준다(다시 읽는 시간, EUC-KR 글자 깨짐을 던다)
    if (doc.dirty || isUri(doc.path)) await api.previewSetOverlay(doc.path, host.text(doc));
    const url = doc.address || (await api.previewUrl(doc.path));
    if (!sameDoc || frameState.url !== url) {
      frameState = { ...frameState, url, errors: [] };
      frame.removeAttribute("srcdoc");
      frame.src = url;
    } else {
      reloadFrame(doc);
    }
  } else {
    frameState = { ...frameState, url: null, errors: [] };
    frame.srcdoc = host.text(doc);
  }
  applyFrameWidth();
  renderFrameBar(doc);
}

function reloadFrame(doc) {
  const frame = pane.querySelector("iframe");
  if (!frame) return;
  frameState.errors = [];
  if (doc.address) frame.src = doc.address;
  else if (isServed(doc.path)) frame.contentWindow?.postMessage("hb-reload", "*");
  else frame.srcdoc = host.text(doc);
  renderFrameBar(doc);
}

/** 목차에서 고른 제목으로 미리보기 페이지를 옮긴다. 미리보기 서버 페이지는 도우미 스크립트가 받는다. */
export function scrollFrameToHeading(target) {
  const frame = pane.querySelector("iframe");
  if (!frame) return;
  const page = frame.contentDocument;
  if (page) showHeading(page, findHeading(page, target));
  else frame.contentWindow?.postMessage({ hb: "heading", ...target }, "*");
}

// preview.rs 도우미 스크립트에도 같은 찾기·옮기기가 있다
function findHeading(page, { title, nth, index }) {
  const decoder = page.createElement("textarea");
  decoder.innerHTML = title;
  const wanted = decoder.value.replace(/\s+/g, " ").trim();
  const all = [...page.querySelectorAll("h1, h2, h3, h4, h5, h6")];
  const same = all.filter((node) => node.textContent.replace(/\s+/g, " ").trim() === wanted);
  return same[nth] || same[0] || all[index];
}

/** 제목을 맨 위로 올리고, 페이지의 고정 머리 띠가 제목을 덮으면 그만큼 내린다 */
function showHeading(page, heading) {
  if (!heading) return;
  const view = page.defaultView;
  heading.scrollIntoView({ block: "start" });
  for (let node = page.elementFromPoint(view.innerWidth / 2, 1); node && node !== page.body; ) {
    if (/fixed|sticky/.test(view.getComputedStyle(node).position)) {
      const overlap = node.getBoundingClientRect().bottom - heading.getBoundingClientRect().top;
      if (overlap > 0) view.scrollBy(0, -(overlap + 12));
      return;
    }
    node = node.parentElement;
  }
}

window.addEventListener("message", (event) => {
  const frame = pane.querySelector("iframe");
  if (!frame || event.source !== frame.contentWindow) return;
  if (event.data?.hb === "open" && current()?.path) openFileLink(String(event.data.link));
  if (event.data?.hb !== "error") return;
  frameState.errors.push(event.data.message);
  if (current()) renderFrameBar(current());
});

/* ── 이미지 ── */

async function renderImage(doc) {
  const url = isRemote(doc.path) ? await api.readDataUrl(doc.path) : await api.previewUrl(doc.path);
  const image = el("img", { src: url, alt: doc.name });
  const size = el("span.preview-address");
  image.addEventListener(
    "load",
    () => (size.textContent = `${doc.name} · ${image.naturalWidth} × ${image.naturalHeight}`),
  );
  pane.replaceChildren(
    el("div.preview-bar", {}, [
      size,
      IS_ANDROID
        ? null
        : iconButton("external", "기본 프로그램으로 열기", () => api.openDefault(doc.path)),
    ]),
    el("div.image-stage", {}, [image]),
  );
}

/* ── PDF: 문서마다 칸을 따로 두어, 다른 탭에 다녀와도 보던 자리가 그대로다 ── */

const pdfStages = new Map();

function showPdfStage(doc) {
  for (const [id, { stage }] of pdfStages) stage.hidden = id !== doc.id;
}

function closePdf(doc) {
  const entry = pdfStages.get(doc.id);
  if (!entry) return;
  pdfStages.delete(doc.id);
  entry.stage.remove();
  entry.close();
}

async function renderPdf(doc) {
  if (pdfStages.has(doc.id)) return;
  const entry = { stage: el("div.pdf-stage"), close: () => {} };
  pdfStages.set(doc.id, entry);
  docArea.append(entry.stage);
  try {
    entry.close = await (IS_ANDROID ? drawPdf : framePdf)(doc, entry.stage);
  } catch (error) {
    closePdf(doc);
    throw error;
  }
  // 여는 사이에 탭을 닫았으면 바로 정리한다
  if (!pdfStages.has(doc.id)) entry.close();
}

/** 파일 자리에서 바로 받는 주소. 파일 하나만 고른 문서와 깃허브 문서는 읽어서 만든 임시 주소를 준다 */
async function pdfAddress(doc) {
  if (isServed(doc.path)) return api.previewUrl(doc.path);
  const answer = await fetch(await api.readDataUrl(doc.path));
  return URL.createObjectURL(new Blob([await answer.blob()], { type: "application/pdf" }));
}

const releaseAddress = (url) => url.startsWith("blob:") && URL.revokeObjectURL(url);

async function drawPdf(doc, stage) {
  const { openPdf } = await import("./pdfview.js");
  const url = await pdfAddress(doc);
  const close = await openPdf(stage, {
    url,
    name: doc.name,
    place: doc.page,
    onPlace: (page) => host.onPage(doc, page),
    openOutside: () =>
      api.openDefault(doc.path).catch((error) => toast(errorText(error), { tone: "danger" })),
  });
  return () => {
    close();
    releaseAddress(url);
  };
}

/** PC는 웹뷰에 든 PDF 보기를 쓴다(찾기·확대·쪽 이동·인쇄가 들어 있다) */
async function framePdf(doc, stage) {
  const url = await pdfAddress(doc);
  const frame = el("iframe", { title: doc.name, src: url });
  stage.replaceChildren(
    el("div.preview-bar", {}, [
      el("span.preview-address", {}, doc.name),
      iconButton("refresh", "새로고침", () => (frame.src = url)),
      isRemote(doc.path)
        ? null
        : iconButton("external", "기본 프로그램으로 열기", () => api.openDefault(doc.path)),
    ]),
    el("div.frame-stage", {}, [frame]),
  );
  return () => releaseAddress(url);
}

/** 족보 창의 결과 예시용. 줄 번호 표시는 빼고 같은 규칙으로 그린다. */
export function renderSnippet(text) {
  return renderMarkdownHtml(text).replace(/ data-line="\d+"/g, "");
}

/* ── 보기 방식 전환 ── */

export function isPreviewable(doc) {
  return PREVIEW_KINDS.has(doc.kind);
}

function renderModes(doc) {
  if (!isPreviewable(doc) || isViewOnly(doc)) {
    modesHost.replaceChildren();
    return;
  }
  const modes = [
    ["source", "원문", "Ctrl+1"],
    ["split", "나란히", "Ctrl+2"],
    ["preview", "보기", "Ctrl+3"],
  ];
  modesHost.replaceChildren(
    ...modes.map(([mode, defaultLabel, key]) => {
      const label = host.modeNames[mode] || defaultLabel;
      return el(
        `button.mode${doc.mode === mode ? ".on" : ""}`,
        { type: "button", title: `${label} (${key})`, onclick: () => setMode(mode) },
        label,
      );
    }),
  );
}

export function setMode(mode) {
  const doc = current();
  if (!doc || !isPreviewable(doc) || isViewOnly(doc)) return;
  doc.mode = mode;
  applyMode(doc);
  if (mode !== "source") render(doc);
  if (mode !== "preview") getView().focus();
}

function applyMode(doc) {
  const mode = isPreviewable(doc) ? doc.mode : "source";
  docArea.className = `mode-${mode}`;
  docArea.style.setProperty("--split", `${settings.splitRatio * 100}%`);
  renderModes(doc);
}

export async function render(doc) {
  if (!isPreviewable(doc) || doc.mode === "source") return;
  try {
    if (doc.kind === "markdown") await renderMarkdown(doc);
    else if (doc.kind === "image") await renderImage(doc);
    else if (doc.kind === "pdf") await renderPdf(doc);
    else await renderFrame(doc);
  } catch (error) {
    pane.replaceChildren(
      el("p.preview-empty", {}, `${doc.kind === "pdf" ? "PDF를 열지" : "미리보기를 만들지"} 못했어요 — ${errorText(error)}`),
    );
  }
}

/* ── 문서 이벤트에 맞춰 다시 그리기 ── */

export function onActivated(doc) {
  clearTimeout(renderTimer);
  if (doc.kind !== "markdown") lineMarks = [];
  if (pane.dataset.doc !== String(doc.id)) {
    pane.replaceChildren();
    pane.dataset.doc = doc.id;
    frameState.docId = null;
  }
  showPdfStage(doc);
  applyMode(doc);
  render(doc);
}

export function onEdited(doc) {
  if (!isPreviewable(doc) || doc.mode === "source") return;
  clearTimeout(renderTimer);
  renderTimer = setTimeout(
    () => doc === current() && render(doc),
    doc.kind === "markdown" ? 120 : 450,
  );
}

export function onSaved(doc) {
  if ((doc.kind === "html" || doc.kind === "svg") && !isUri(doc.path)) {
    api.previewClearOverlay(doc.path);
  }
  if (doc === current()) applyMode(doc);
}

export function onClosed(doc) {
  if (doc.path) api.previewClearOverlay(doc.path);
  if (frameState.docId === doc.id) frameState.docId = null;
  closePdf(doc);
}

export function setSplitRatio(ratio) {
  setSetting("splitRatio", Math.max(0.2, Math.min(0.8, ratio)));
  docArea.style.setProperty("--split", `${settings.splitRatio * 100}%`);
}
