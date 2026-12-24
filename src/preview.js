// 코단스 — 보기 화면: 마크다운, HTML 실제 화면(미리보기 서버), 이미지, PDF, 원문과 스크롤 맞춤. 문서 칸마다 하나씩 만든다 (2026-12-04, PDF 12-14, 화면 나누기 12-23)
import { unfoldAll } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { api, errorText, isServed } from "./api.js";
import { readBytes } from "./filebytes.js";
import { dragToScroll, imageZoom } from "./imagezoom.js";
import { IS_ANDROID, isPhone, isRemote, isUri, openLink } from "./platform.js";
import { isGithub } from "./github.js";
import { settings, setSetting } from "./store.js";
import { goToLine } from "./editor.js";
import { htmlPlace, sourceOf } from "./htmlplace.js";
import { markdownPlace } from "./mdplace.js";
import cursorScript from "./framemark.js?raw";
import { isViewOnly } from "./kinds.js";
import { decorateMarkdown, drawMermaid, isRelative, renderMarkdownHtml } from "./markdown.js";
import { el, icon, iconButton, menuAt, toast, setChildren } from "./ui.js";
import { makeZoomButton, pinchZoom, stepZoom, tellZoom, wheelZoom } from "./zoom.js";

const PREVIEW_KINDS = new Set(["markdown", "html", "svg", "image", "pdf", "office"]);
const WIDTHS = [
  { id: "full", label: "전체 폭", icon: "monitor", width: null },
  { id: "tablet", label: "태블릿 768", icon: "tablet", width: 768 },
  { id: "phone", label: "휴대폰 390", icon: "phone", width: 390 },
];

/**
 * 보기 칸이 그리는 문서를 알려 주는 쪽. 편집기는 열린 문서(docs.js)를, 작업실은 실시간 보기를 이어 준다.
 * spot은 어느 문서 칸인지(createPreview에 준 것). readOnly면 보기 칸에서 원문을 고치지 않는다(체크 상자 등).
 * modeNames로 보기 방식 이름을 바꿀 수 있다.
 * onPage는 PDF에서 보던 쪽이 바뀔 때, print는 인쇄 버튼을, save(doc, { as })는 PDF 편집 화면의 저장을 누를 때 부른다.
 */
let host = {
  current: () => null,
  text: () => "",
  open: () => {},
  onPage: () => {},
  print: () => {},
  save: () => {},
  setDirty: () => {},
  modeOf: (doc) => doc.mode,
  setModeOf: (doc, mode) => (doc.mode = mode),
  readOnly: false,
  modeNames: {},
};

export function connect(next) {
  host = { ...host, ...next };
}

export function isPreviewable(doc) {
  return PREVIEW_KINDS.has(doc.kind);
}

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

/** 미리보기 서버를 거치지 않는 문서: 따로 둔 이미지·CSS는 못 불러온다 */
function frameNote(doc) {
  if (!doc.path) return "저장 전 문서 — 이미지·CSS 상대 경로는 저장 뒤에 보여요";
  if (isGithub(doc.path)) return "깃허브 · 읽기 전용 — 외부 이미지·CSS는 표시되지 않아요";
  return "이미지·CSS는 폴더째 열어야 보여요";
}

/** 휴대폰 미리보기 주소의 앞부분은 켤 때마다 바뀌는 열쇠라 파일 이름만 보인다 */
function shownAddress(url) {
  return IS_ANDROID
    ? decodeURIComponent(new URL(url).pathname.slice(1))
    : url.replace(/^http:\/\//, "");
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
  for (let node = page.elementFromPoint(view.innerWidth / 2, 1); node && node !== page.body;) {
    if (/fixed|sticky/.test(view.getComputedStyle(node).position)) {
      const overlap = node.getBoundingClientRect().bottom - heading.getBoundingClientRect().top;
      if (overlap > 0) view.scrollBy(0, -(overlap + 12));
      return;
    }
    node = node.parentElement;
  }
}

/* ── 커서 위치 표시: 단어는 문서를 건드리지 않고 색만 입히는 강조(Highlight)로, 문단은 위에 얹는 판으로 칠한다 ── */

/** 나란히 볼 때 여백으로 두는 높이. 표시한 자리가 화면 가장자리에 붙지 않게 한다 */
const MARK_MARGIN = 40;

function sharedHighlight(name) {
  if (!globalThis.Highlight) return null;
  if (!CSS.highlights.has(name)) CSS.highlights.set(name, new Highlight());
  return CSS.highlights.get(name);
}

/* ── 문서 칸마다 하나 ── */

const previews = new Set();
/** 지금 누른 칸의 보기 */
let focused = null;

export function focusPreview(preview) {
  focused = preview;
}

export const setMode = (mode) => focused.setMode(mode);
export const setHeadingsOnly = (doc, on) =>
  previews.forEach((item) => item.setHeadingsOnly(doc, on));
export const scrollPreviewToLine = (line) => focused.scrollToLine(line);
export const scrollFrameToHeading = (target) => focused.scrollFrameToHeading(target);
/** 보이는 화면의 배율 조절(zoom.js). 배율이 없는 화면이면 null */
export const zoomer = (doc) => focused?.zoomerOf(doc) || null;
export const pdfControls = (doc) => focused?.pdfControls(doc) || null;
/** 지금 칸에서 고치는 중인 PDF 화면. 열람 중이면 null */
export const pdfScreen = (doc) => focused?.pdfScreen(doc) || null;
export const onEdited = (doc) => previews.forEach((item) => item.onEdited(doc));
/** 원문의 커서가 움직였을 때. 같은 문서를 보이는 칸마다 표시를 옮긴다 */
export const onCursor = (doc) => previews.forEach((item) => item.onCursor(doc));
/** 상태 표시줄에 보일 커서 위치 설명(HTML). 없으면 null */
export const cursorNote = () => focused?.cursorNote() || null;
document.addEventListener("pdf-reopen", ({ detail: doc }) =>
  previews.forEach((item) => item.reopenPdf(doc)),
);
export const renderAll = () => previews.forEach((item) => item.refresh());

/** 전체보기처럼 화면 크기를 바꾸는 일을 하고, 크기가 자리 잡는 동안 보던 자리를 지킨다 */
export function keepPlace(change) {
  const restores = [...previews].map((item) => item.holdPlace());
  change();
  const restore = () => restores.forEach((back) => back());
  requestAnimationFrame(restore);
  window.addEventListener("resize", restore);
  setTimeout(() => window.removeEventListener("resize", restore), 800);
}

/** 마크다운 보기의 배율. 창 안의 모든 칸이 같은 값을 쓴다 */
export const applyTextZoom = () =>
  document.documentElement.style.setProperty("--markdown-zoom", settings.markdownZoom);

export function setSplitRatio(ratio) {
  setSetting("splitRatio", Math.max(0.2, Math.min(0.8, ratio)));
  previews.forEach((item) => item.applySplit());
}

export function onSaved(doc) {
  if ((doc.kind === "html" || doc.kind === "svg") && !isRemote(doc.path)) {
    api.previewClearOverlay(doc.path);
  }
  previews.forEach((item) => item.onSaved(doc));
}

/** 어느 칸에도 남지 않고 완전히 닫힌 문서 */
export function onClosed(doc) {
  if (doc.path) api.previewClearOverlay(doc.path);
  previews.forEach((item) => item.forget(doc));
}

/**
 * docArea 안의 pane에 보기를 그리고, modesHost에 「원문·나란히·보기」를 놓는다. view는 짝이 되는 편집기.
 * spot은 host에게 돌려주는 칸 표시.
 */
export function createPreview({ docArea, pane, modesHost, view, spot = null }) {
  const current = () => host.current(spot);
  const modeOf = (doc) => (doc ? host.modeOf(doc, spot) : null);

  let renderTimer = 0;
  let frameState = { docId: null, url: null, errors: [], width: "full" };
  let lineMarks = [];
  let syncLock = 0;
  let cursorRanges = [];
  let cursorTimer = 0;
  let followCursor = false;
  let framePlace = null;

  /** 렌더링 뒤 손질. 보기 화면의 체크 상자는 눌러서 원문을 고친다 */
  function decorate(body, baseUrl) {
    decorateMarkdown(body, baseUrl);
    for (const box of body.querySelectorAll("li.task input[type=checkbox]")) {
      box.disabled = host.readOnly;
      box.addEventListener("change", () => toggleTask(Number(box.closest("li").dataset.line)));
    }

    if (baseUrl || !isUri(current().path)) return;
    const missing = [...body.querySelectorAll("img[src]")].some((image) =>
      isRelative(image.getAttribute("src")),
    );
    if (!missing) return;
    body.prepend(
      el("div.folder-hint", {}, [
        el("span", {}, "문서에 딸린 이미지는 폴더째 열어야 보여요"),
        folderButton(current()),
      ]),
    );
  }

  /** 보기 화면의 체크 상자를 누르면 원문의 [ ] / [x] 를 바꾼다. */
  function toggleTask(lineIndex) {
    if (host.readOnly) return;
    const line = view.state.doc.line(lineIndex + 1);
    const match = line.text.match(/\[( |x|X)\]/);
    if (!match) return;
    const from = line.from + match.index + 1;
    view.dispatch({ changes: { from, to: from + 1, insert: match[1] === " " ? "x" : " " } });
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
    markCursor(doc);
    const theme = settings.theme === "dark" ? "dark" : "default";
    drawMermaid(body, theme).then(() => doc === current() && markCursor(doc));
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
  function setHeadingsOnly(doc, on) {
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
      unfoldAll(view);
      heading.scrollIntoView({ block: "start" });
      return;
    }
    doc.previewFolds ||= new Set();
    if (!doc.previewFolds.delete(heading.id)) doc.previewFolds.add(heading.id);
    applyFolds(pane.querySelector(".markdown-body"), doc);
    markCursor(doc);
  }

  /** 목차·장 이동 칸에서 보기 칸만 보고 있을 때 그 줄의 덩어리로 옮긴다 */
  function scrollToLine(lineNumber) {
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
    const target = await api
      .resolveLink(current().path, decodeURIComponent(href))
      .catch(() => null);
    const kind = target && (await api.pathKind(target).catch(() => null));
    if (kind === "file") host.open(target, spot);
    else toast("링크한 파일을 찾을 수 없어요");
  }

  function onMarkdownDoubleClick(event) {
    const node = event.target.closest("[data-line]");
    if (node) goToLine(Number(node.dataset.line) + 1, view);
  }

  /* ── 스크롤 맞춤 ── */

  function nodeTop(node, scroller) {
    return (
      node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop
    );
  }

  function syncFromEditor() {
    const scroller = pane.querySelector(".preview-scroll");
    if (!scroller || modeOf(current()) !== "split" || !lineMarks.length || Date.now() < syncLock)
      return;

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
    if (modeOf(current()) !== "split") return;

    const top = scroller.scrollTop + 12;
    const mark =
      [...lineMarks].reverse().find((item) => nodeTop(item.node, scroller) <= top) || lineMarks[0];
    if (!mark) return;

    const line = view.state.doc.line(Math.min(mark.line + 1, view.state.doc.lines));
    syncLock = Date.now() + 150;
    view.scrollDOM.scrollTop = view.lineBlockAt(line.from).top;
  }

  /* ── 커서 위치 표시 ── */

  const marksCursor = (doc) =>
    settings.cursorMark && ["markdown", "html"].includes(doc?.kind) && modeOf(doc) === "split";

  function clearCursor() {
    pane.querySelectorAll(".cursor-block, .cursor-cell").forEach((node) => node.remove());
    for (const [name, range] of cursorRanges) sharedHighlight(name)?.delete(range);
    cursorRanges = [];
  }

  function paintRange(name, range) {
    if (!range) return;
    sharedHighlight(name)?.add(range);
    cursorRanges.push([name, range]);
  }

  /** 하위 목록이 있는 항목은 제 글까지만 칠한다 */
  function paintBox(scroller, node, className, until) {
    const rect = node.getBoundingClientRect();
    if (!rect.height) return null;
    const bottom = until ? until.getBoundingClientRect().top : rect.bottom;
    const frame = scroller.getBoundingClientRect();
    const box = el(`div.${className}`);
    box.style.left = `${rect.left - frame.left + scroller.scrollLeft}px`;
    box.style.top = `${rect.top - frame.top + scroller.scrollTop}px`;
    box.style.width = `${rect.width}px`;
    box.style.height = `${bottom - rect.top}px`;
    scroller.append(box);
    return { top: rect.top - frame.top, bottom: bottom - frame.top };
  }

  function markMarkdown(follow) {
    clearCursor();
    const scroller = pane.querySelector(".preview-scroll");
    const body = scroller?.querySelector(".markdown-body");
    const place = body && markdownPlace(view.state, body);
    if (!place) return;

    const block = paintBox(scroller, place.box, "cursor-block", place.until);
    if (!block) return;
    if (place.cell) paintBox(scroller, place.cell, "cursor-cell");
    paintRange("cursor-row", place.row);
    paintRange("cursor-word", place.word);
    if (!follow) return;

    const frame = scroller.getBoundingClientRect();
    const exact = (place.word || place.row)?.getBoundingClientRect();
    const spot = exact ? { top: exact.top - frame.top, bottom: exact.bottom - frame.top } : block;
    const below = spot.bottom - (scroller.clientHeight - MARK_MARGIN);
    const shift =
      spot.top < 0 ? spot.top - MARK_MARGIN : Math.min(below, spot.top - MARK_MARGIN);
    if (spot.top >= 0 && below <= 0) return;
    const before = scroller.scrollTop;
    scroller.dataset.programmatic = "1";
    scroller.scrollTop = before + shift;
    if (scroller.scrollTop === before) delete scroller.dataset.programmatic;
  }

  function markFrame(follow) {
    const frame = pane.querySelector("iframe");
    if (!frame?.contentWindow) return;
    framePlace = { ...htmlPlace(view.state), count: null };
    const target = ["tag", "rule"].includes(framePlace.kind) ? framePlace : null;
    frame.contentWindow.postMessage({ hb: "mark", target, follow }, "*");
    document.dispatchEvent(new CustomEvent("cursor-place-changed"));
  }

  function markCursor(doc, follow = followCursor) {
    followCursor = false;
    if (!marksCursor(doc)) {
      clearCursor();
      if (framePlace) {
        framePlace = null;
        pane.querySelector("iframe")?.contentWindow?.postMessage({ hb: "mark", target: null }, "*");
        document.dispatchEvent(new CustomEvent("cursor-place-changed"));
      }
      return;
    }
    if (doc.kind === "markdown") markMarkdown(follow);
    else markFrame(follow);
  }

  /** 고치는 중에는 곧 다시 그리면서 표시하므로, 그때 따라가도록 기억만 한다 */
  function onCursor(doc) {
    if (doc !== current()) return;
    cancelAnimationFrame(cursorTimer);
    cursorTimer = requestAnimationFrame(() => doc === current() && markCursor(doc, true));
  }

  function cursorNote() {
    if (!framePlace || !marksCursor(current())) return null;
    if (framePlace.kind === "hidden") return "화면에 표시되지 않는 코드";
    if (framePlace.kind === "tag") {
      return framePlace.count === 0 ? "보기 화면에 없는 태그" : framePlace.path;
    }
    if (framePlace.kind !== "rule" || framePlace.count === null) return null;
    return framePlace.count
      ? `${framePlace.label} · 적용 위치 ${framePlace.count}곳`
      : `${framePlace.label} · 적용 위치 없음`;
  }

  /** 보기 화면에서 더블클릭한 태그의 원문으로 옮긴다 */
  function goToSource(path) {
    if (current()?.kind !== "html" || modeOf(current()) !== "split") return;
    const position = sourceOf(view.state, path);
    if (position === null) toast("원문에서 해당 태그를 찾을 수 없어요");
    else goToLine(view.state.doc.lineAt(position).number, view);
  }

  const paneSize = new ResizeObserver(() => {
    if (current()?.kind === "markdown") markCursor(current());
  });
  paneSize.observe(pane);

  /* ── HTML·SVG: 미리보기 서버 주소로 실제 사이트처럼 띄운다 ── */

  function frameElements() {
    let frame = pane.querySelector("iframe");
    if (frame) return frame;

    frame = el("iframe", { title: "미리보기" });
    frame.addEventListener("load", () => addCursorScript(frame));
    const stage = el("div.frame-stage", {}, [el("div.frame-hold", {}, [frame])]);
    pane.replaceChildren(el("div.preview-bar"), stage);
    return frame;
  }

  /** 저장 전 문서는 미리보기 서버를 거치지 않아 여기서 표시 스크립트를 넣는다 */
  function addCursorScript(frame) {
    const page = frame.hasAttribute("srcdoc") && frame.contentDocument;
    if (!page) return;
    const script = page.createElement("script");
    script.textContent = cursorScript;
    page.head.append(script);
    script.remove();
  }

  function renderFrameBar(doc) {
    const bar = pane.querySelector(".preview-bar");
    const errors = frameState.errors;
    const width = WIDTHS.find((item) => item.id === frameState.width);
    bar.classList.toggle("note", !frameState.url);

    barZoom = makeZoomButton(() => zoomerOf(current()));
    barZoom.update();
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
      iconButton(width.icon, `화면 폭: ${width.label}`, (event) =>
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
      barZoom.button,
      iconButton("refresh", "새로고침", () => reloadFrame(doc)),
      IS_ANDROID ? iconButton("printer", "인쇄", () => host.print(doc)) : null,
      iconButton(
        "external",
        "기본 브라우저로 열기",
        () => frameState.url && openLink(frameState.url),
      ),
    );
  }

  /** 브라우저의 확대처럼, 화면을 그만큼 좁거나 넓게 그린 뒤 키우거나 줄인다. 글 줄바꿈까지 따라온다 */
  function applyFrameWidth() {
    const frame = pane.querySelector("iframe");
    const width = WIDTHS.find((item) => item.id === frameState.width).width;
    const zoom = current()?.previewZoom || 1;
    const hold = frame.parentElement;
    hold.style.width = width ? `${width * zoom}px` : "100%";
    frame.style.width = width ? `${width}px` : `${100 / zoom}%`;
    frame.style.height = `${100 / zoom}%`;
    frame.style.transform = zoom === 1 ? "" : `scale(${zoom})`;
    hold.parentElement.classList.toggle("device", Boolean(width));
  }

  /* ── 배율 ── */

  const frameZoomer = {
    min: 0.1,
    max: 4,
    get value() {
      return current()?.previewZoom || 1;
    },
    set(value) {
      current().previewZoom = value;
      applyFrameWidth();
      barZoom?.update();
      tellZoom();
    },
    fits: [],
  };

  /** 마크다운 보기의 배율은 글자 크기처럼 모든 문서에 이어진다 */
  const textZoomer = {
    min: 0.5,
    max: 3,
    get value() {
      return settings.markdownZoom;
    },
    set(value) {
      const scroller = pane.querySelector(".preview-scroll");
      const mark =
        scroller && lineMarks.find(({ node }) => nodeTop(node, scroller) >= scroller.scrollTop);
      const before = mark?.node.getBoundingClientRect().top;
      setSetting("markdownZoom", value);
      applyTextZoom();
      if (mark) scroller.scrollTop += mark.node.getBoundingClientRect().top - before;
      markCursor(current());
      tellZoom();
    },
    fits: [],
  };

  let barZoom = null;
  let imageZoomer = null;
  const imageSize = new ResizeObserver(() => !current()?.previewZoom && imageZoomer?.draw());

  function zoomerOf(doc) {
    if (!doc || doc !== current() || !isPreviewable(doc)) return null;
    if (doc.kind === "pdf" || doc.kind === "office") {
      return isEditing(doc) ? pdfScreen(doc)?.zoomer : pdfStages.get(doc.id)?.zoomer;
    }
    if (modeOf(doc) === "source") return null;
    if (doc.kind === "image") return imageZoomer;
    return doc.kind === "markdown" ? textZoomer : frameZoomer;
  }

  pane.addEventListener(
    "wheel",
    (event) => {
      const zoomer = event.ctrlKey && zoomerOf(current());
      if (!zoomer) return;
      event.preventDefault();
      wheelZoom(zoomer, event.deltaY, event);
    },
    { passive: false },
  );
  pinchZoom(pane, () => current()?.kind === "image" && imageZoomer);

  async function renderFrame(doc) {
    const frame = frameElements();
    const sameDoc = frameState.docId === doc.id;
    frameState.docId = doc.id;

    // address: 작업실이 켜 둔 개발 서버처럼 파일 대신 띄울 주소
    if (doc.address || isServed(doc.path)) {
      // 휴대폰에서 고른 폴더의 문서는 읽어 둔 내용을 그대로 준다(다시 읽는 시간, EUC-KR 글자 깨짐을 던다)
      if (doc.dirty || isRemote(doc.path)) await api.previewSetOverlay(doc.path, host.text(doc));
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
  function scrollFrameToHeading(target) {
    const frame = pane.querySelector("iframe");
    if (!frame) return;
    const page = frame.contentDocument;
    if (page) showHeading(page, findHeading(page, target));
    else frame.contentWindow?.postMessage({ hb: "heading", ...target }, "*");
  }

  function onFrameMessage(event) {
    const frame = pane.querySelector("iframe");
    if (!frame || event.source !== frame.contentWindow) return;
    if (event.data?.hb === "open" && current()?.path) openFileLink(String(event.data.link));
    if (event.data?.hb === "wheel") wheelZoom(frameZoomer, event.data.deltaY);
    if (event.data?.hb === "zoom") {
      if (event.data.step) stepZoom(frameZoomer, event.data.step);
      else frameZoomer.set(1);
    }
    if (event.data?.hb === "ready") markCursor(current());
    if (event.data?.hb === "pick") goToSource(event.data.path);
    if (event.data?.hb === "marked" && framePlace) {
      framePlace.count = event.data.count;
      document.dispatchEvent(new CustomEvent("cursor-place-changed"));
    }
    if (event.data?.hb !== "error") return;
    frameState.errors.push(event.data.message);
    if (current()) renderFrameBar(current());
  }
  window.addEventListener("message", onFrameMessage);

  /* ── 이미지 ── */

  async function renderImage(doc) {
    const url = isRemote(doc.path)
      ? await api.readDataUrl(doc.path)
      : await api.previewUrl(doc.path);
    const image = el("img", { src: url, alt: doc.name });
    const size = el("span.preview-address");
    const stage = el("div.image-stage", { onpointerdown: dragToScroll }, [image]);
    barZoom = makeZoomButton(() => imageZoomer);
    imageZoomer = null;
    image.addEventListener("load", () => {
      size.textContent = `${doc.name} · ${image.naturalWidth} × ${image.naturalHeight}`;
      if (!image.naturalWidth || !stage.isConnected) return;
      imageZoomer = imageZoom(doc, stage, image, () => {
        barZoom?.update();
        tellZoom();
      });
      imageZoomer.draw();
      imageSize.disconnect();
      imageSize.observe(stage);
    });
    pane.replaceChildren(
      el("div.preview-bar", {}, [
        size,
        barZoom.button,
        IS_ANDROID
          ? iconButton("printer", "인쇄", () => host.print(doc))
          : iconButton("external", "기본 프로그램으로 열기", () => api.openDefault(doc.path)),
      ]),
      stage,
    );
  }

  /* ── PDF: 문서마다 칸을 따로 두어, 다른 탭에 다녀와도 보던 자리가 그대로다 ── */

  const pdfStages = new Map();
  /** 문서마다의 편집 화면: { stage, screen, opening } */
  const pdfEdits = new Map();

  const isEditing = (doc) => doc.kind === "pdf" && modeOf(doc) === "edit";

  function showPdfStage(doc) {
    const editing = isEditing(doc);
    for (const [id, { stage }] of pdfStages) stage.hidden = id !== doc.id || editing;
    for (const [id, { stage }] of pdfEdits) stage.hidden = id !== doc.id || !editing;
  }

  const pdfScreen = (doc) => (doc && isEditing(doc) && pdfEdits.get(doc.id)?.screen) || null;

  async function editPdf(doc) {
    const kept = pdfEdits.get(doc.id);
    if (kept) return kept.screen?.start();
    const stage = el("div.pdf-stage.pdf-edit", {}, [el("p.preview-empty", {}, "편집 준비 중…")]);
    const entry = { stage, screen: null };
    pdfEdits.set(doc.id, entry);
    docArea.append(stage);
    try {
      const { openScreen } = await import("./pdfscreen/view.js");
      const screen = await openScreen(stage, doc, {
        page: pdfStages.get(doc.id)?.page || doc.page,
        zoom: pdfStages.get(doc.id)?.zoomer?.kept,
        onPage: (page) => host.onPage(doc, page),
        onTools: () => document.dispatchEvent(new CustomEvent("pdf-tools-changed")),
        save: () => host.save(doc),
        saveAs: () => host.save(doc, { as: true }),
        print: () => host.print(doc),
      });
      // 준비하는 사이에 탭을 닫았으면 바로 정리한다
      if (pdfEdits.get(doc.id) !== entry) return screen.close();
      stage.querySelector(".preview-empty")?.remove();
      entry.screen = screen;
      screen.start();
      document.dispatchEvent(new CustomEvent("pdf-tools-changed"));
      tellZoom();
    } catch (error) {
      dropEdit(doc);
      if (!error.quiet) toast(errorText(error), { tone: "danger", duration: 6000 });
      await setMode("preview");
    }
  }

  function dropEdit(doc) {
    const entry = pdfEdits.get(doc.id);
    if (!entry) return;
    pdfEdits.delete(doc.id);
    entry.screen?.close();
    entry.stage.remove();
  }

  /** 열람 화면이 고친 내용을 보이게 다시 연다 */
  function refreshPdf(doc) {
    const entry = pdfStages.get(doc.id);
    if (!entry || entry.shown === versionOf(doc)) return;
    doc.pdfZoom = entry.zoomer?.kept;
    closePdf(doc);
  }

  const versionOf = (doc) => `${doc.path}|${doc.mtime}|${doc.dirty ? doc.revision : ""}`;

  /** 고친 내용이 있으면 그것을, 없으면 파일을 보인다. 엔진이 받은 바이트를 가져가므로 늘 새로 읽어 준다 */
  async function shownPdf(doc) {
    if (doc.dirty) {
      const { editedBytes } = await import("./pdfscreen/view.js");
      const bytes = await editedBytes(doc);
      if (bytes) return { data: bytes.slice() };
    }
    if (IS_ANDROID && isServed(doc.path)) return { url: await api.previewUrl(doc.path) };
    return { data: await readBytes(doc.path) };
  }

  function closePdf(doc) {
    const entry = pdfStages.get(doc.id);
    if (!entry) return;
    pdfStages.delete(doc.id);
    entry.stage.remove();
    entry.close();
  }

  async function renderPdf(doc) {
    if (isEditing(doc)) return editPdf(doc);
    refreshPdf(doc);
    if (pdfStages.has(doc.id)) return;
    const shown = versionOf(doc);
    const entry = { stage: el("div.pdf-stage"), close: () => {}, controls: null, shown };
    pdfStages.set(doc.id, entry);
    docArea.append(entry.stage);
    try {
      Object.assign(entry, await (doc.kind === "office" ? showOffice : drawPdf)(doc, entry.stage));
      tellZoom();
      document.dispatchEvent(new CustomEvent("mode-changed"));
    } catch (error) {
      closePdf(doc);
      throw error;
    }
    // 여는 사이에 탭을 닫았으면 바로 정리한다
    if (!pdfStages.has(doc.id)) entry.close();
  }

  /** 워드·엑셀·파워포인트·한글 읽기 화면. 인쇄·전체보기는 PC에서는 탭 줄에 이미 있다 */
  async function showOffice(doc, stage) {
    const { openDocTab } = await import("./docview/tab.js");
    return openDocTab(stage, doc, {
      onPlace: (page) => host.onPage(doc, page),
      print: isPhone() ? () => host.print(doc) : null,
      fullscreen: false,
    });
  }

  async function drawPdf(doc, stage) {
    const { openPdf } = await import("./pdfview.js");
    const openOutside = () =>
      api.openDefault(doc.path).catch((error) => toast(errorText(error), { tone: "danger" }));
    const view = await openPdf(stage, {
      source: await shownPdf(doc),
      name: doc.name,
      place: doc.page,
      zoom: doc.pdfZoom,
      onPlace: (page) => host.onPage(doc, page),
      print: IS_ANDROID ? () => host.print(doc) : null,
      reload: IS_ANDROID ? null : () => reloadPdf(doc),
      openOutside,
      ...(canEditPdf(doc) ? formKeeper(doc) : {}),
    });
    if (!canEditPdf(doc)) return view;
    const { forgetForm, watchForm } = await import("./pdfscreen/view.js");
    watchForm(doc, view.flush);
    return {
      ...view,
      close() {
        forgetForm(doc);
        view.close();
      },
    };
  }

  /** 열람 화면에서 채운 양식은 저장하지 않은 수정이 된다. 보던 화면은 이미 그 내용이라 다시 열지 않는다 */
  function formKeeper(doc) {
    const same = () => {
      const entry = pdfStages.get(doc.id);
      if (entry) entry.shown = versionOf(doc);
    };
    return {
      onForm() {
        if (doc.dirty) return;
        host.setDirty(doc, true);
        same();
      },
      async keepForm(bytes) {
        const { adoptForm } = await import("./pdfscreen/view.js");
        dropEdit(doc);
        await adoptForm(doc, bytes);
        same();
      },
    };
  }

  function reloadPdf(doc) {
    doc.pdfZoom = pdfStages.get(doc.id)?.zoomer?.kept;
    closePdf(doc);
    render(doc);
  }

  /** 전체보기 메뉴가 쓰는 PDF 조작(찾기·쪽 이동) */
  const pdfControls = (doc) => pdfScreen(doc)?.controls || pdfStages.get(doc?.id)?.controls || null;

  /* ── 보기 방식 전환 ── */

  const MODES = [
    ["source", "원문", "Ctrl+1"],
    ["split", "나란히", "Ctrl+2"],
    ["preview", "보기", "Ctrl+3"],
  ];
  const PDF_MODES = [
    ["preview", "열람", "Ctrl+3"],
    ["edit", "편집", "Ctrl+1"],
  ];

  /** PDF 편집 화면은 문서(편집기)에만 있다. 작업실의 실시간 보기에서는 열람만 한다 */
  const canEditPdf = (doc) => doc.kind === "pdf" && !host.readOnly;

  function renderModes(doc) {
    if (!isPreviewable(doc) || (isViewOnly(doc) && !canEditPdf(doc))) {
      modesHost.replaceChildren();
      return;
    }
    const modes = doc.kind === "pdf" ? PDF_MODES : MODES;
    modesHost.replaceChildren(
      ...modes.map(([mode, defaultLabel, key]) => {
        const label = host.modeNames[mode] || defaultLabel;
        return el(
          `button.mode${modeOf(doc) === mode ? ".on" : ""}`,
          { type: "button", title: `${label} (${key})`, onclick: () => setMode(mode) },
          label,
        );
      }),
    );
  }

  async function setMode(mode) {
    const doc = current();
    if (doc && canEditPdf(doc)) return setPdfMode(doc, mode === "source" ? "edit" : mode);
    if (!doc || !isPreviewable(doc) || isViewOnly(doc)) return;
    const place = placeOf(doc);
    host.setModeOf(doc, mode, spot);
    applyMode(doc);
    document.dispatchEvent(new CustomEvent("mode-changed"));
    if (mode !== "preview") view.focus();
    if (mode !== "source") await render(doc);
    showPlace(doc, place);
    markCursor(doc);
  }

  async function setPdfMode(doc, mode) {
    if (mode === "split" || mode === modeOf(doc)) return;
    await pdfScreen(doc)?.settle();
    await pdfStages.get(doc.id)?.flush?.();
    host.setModeOf(doc, mode, spot);
    applyMode(doc);
    showPdfStage(doc);
    document.dispatchEvent(new CustomEvent("mode-changed"));
    document.dispatchEvent(new CustomEvent("pdf-tools-changed"));
    await render(doc);
    showPdfStage(doc);
    tellZoom();
  }

  /* ── 보던 자리: 원문과 보기를 오가거나 화면 폭이 바뀌어도 같은 줄이 맨 위에 오게 한다 ── */

  /** 맨 위에 보이는 원문 줄(0부터)과, 그 덩어리 안에서 지나간 비율. 알 수 없으면 null */
  function placeOf(doc) {
    if (!doc || isViewOnly(doc)) return null;
    if (!isPreviewable(doc) || modeOf(doc) !== "preview") {
      const block = view.lineBlockAtHeight(view.scrollDOM.scrollTop);
      return { line: view.state.doc.lineAt(block.from).number - 1, part: 0 };
    }
    const scroller = pane.querySelector(".preview-scroll");
    if (!scroller || !lineMarks.length) return null;
    const top = scroller.scrollTop;
    if (top < 8) return { line: 0, part: 0 };
    const mark = [...lineMarks].reverse().find((item) => nodeTop(item.node, scroller) <= top + 1);
    if (!mark) return { line: 0, part: 0 };
    const height = mark.node.getBoundingClientRect().height;
    const part = height ? (top - nodeTop(mark.node, scroller)) / height : 0;
    return { line: mark.line, part: Math.min(1, part) };
  }

  function showPlace(doc, place) {
    if (!place || doc !== current()) return;
    if (!isPreviewable(doc) || modeOf(doc) !== "preview") {
      const line = view.state.doc.line(Math.min(place.line + 1, view.state.doc.lines));
      view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: "start" }) });
      return;
    }
    const scroller = pane.querySelector(".preview-scroll");
    const mark = [...lineMarks].reverse().find((item) => item.line <= place.line);
    if (!scroller) return;
    if (!mark || !place.line) return void (scroller.scrollTop = 0);
    const height = mark.node.getBoundingClientRect().height;
    scroller.scrollTop = nodeTop(mark.node, scroller) + height * place.part;
  }

  /** 지금 자리를 기억해 두고, 부르면 그 자리로 되돌리는 함수를 준다 */
  function holdPlace() {
    const doc = current();
    const place = placeOf(doc);
    return () => showPlace(doc, place);
  }

  function applySplit() {
    docArea.style.setProperty("--split", `${settings.splitRatio * 100}%`);
  }

  function applyMode(doc) {
    const mode = !isPreviewable(doc) ? "source" : isEditing(doc) ? "preview" : modeOf(doc);
    docArea.className = `docarea mode-${mode}`;
    applySplit();
    renderModes(doc);
  }

  async function render(doc) {
    if (!isPreviewable(doc) || modeOf(doc) === "source") return;
    try {
      if (doc.kind === "markdown") await renderMarkdown(doc);
      else if (doc.kind === "image") await renderImage(doc);
      else if (doc.kind === "pdf" || doc.kind === "office") await renderPdf(doc);
      else await renderFrame(doc);
    } catch (error) {
      pane.replaceChildren(
        el(
          "p.preview-empty",
          {},
          `${isViewOnly(doc) ? "문서를 열지" : "미리보기를 만들지"} 못했어요 — ${errorText(error)}`,
        ),
      );
    }
  }

  /* ── 문서 이벤트에 맞춰 다시 그리기 ── */

  function onActivated(doc) {
    clearTimeout(renderTimer);
    if (doc.kind !== "markdown") lineMarks = [];
    clearCursor();
    framePlace = null;
    if (pane.dataset.doc !== String(doc.id)) {
      pane.replaceChildren();
      pane.dataset.doc = doc.id;
      frameState.docId = null;
    }
    showPdfStage(doc);
    applyMode(doc);
    render(doc);
  }

  function onEdited(doc) {
    if (doc !== current() || !isPreviewable(doc) || modeOf(doc) === "source") return;
    followCursor = true;
    clearTimeout(renderTimer);
    renderTimer = setTimeout(
      () => doc === current() && render(doc),
      doc.kind === "markdown" ? 120 : 450,
    );
  }

  function onSaved(doc) {
    if (doc === current()) applyMode(doc);
  }

  /** 이 칸에서 닫은 문서 */
  function forget(doc) {
    if (frameState.docId === doc.id) frameState.docId = null;
    dropEdit(doc);
    closePdf(doc);
  }

  /** 파일이 통째로 바뀌었다(원본으로 되돌리기). 열려 있던 화면을 새로 연다 */
  function reopenPdf(doc) {
    dropEdit(doc);
    closePdf(doc);
    if (doc === current()) render(doc).then(() => showPdfStage(doc));
  }

  /** 색 테마가 바뀌면 그림(mermaid)까지 새 색으로 다시 그린다 */
  function refresh() {
    if (current()?.kind === "markdown") render(current());
  }

  function destroy() {
    clearTimeout(renderTimer);
    cancelAnimationFrame(cursorTimer);
    paneSize.disconnect();
    imageSize.disconnect();
    clearCursor();
    window.removeEventListener("message", onFrameMessage);
    for (const { close } of pdfStages.values()) close();
    for (const { screen } of pdfEdits.values()) screen?.close();
    previews.delete(preview);
  }

  const preview = {
    setMode,
    setHeadingsOnly,
    scrollToLine,
    scrollFrameToHeading,
    zoomerOf,
    pdfControls,
    pdfScreen,
    reopenPdf,
    onCursor,
    cursorNote,
    syncFromEditor,
    holdPlace,
    applySplit,
    render,
    refresh,
    onActivated,
    onEdited,
    onSaved,
    forget,
    destroy,
  };
  previews.add(preview);
  focused ||= preview;
  return preview;
}
