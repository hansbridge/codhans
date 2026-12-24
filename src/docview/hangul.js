import init, { HwpDocument } from "@rhwp/core";
import wasmUrl from "@rhwp/core/rhwp_bg.wasm?url";
import { safeSvg } from "./safe.js";
import { prepareFonts } from "./fonts.js";

let ready;
const styles = new CSSStyleSheet();
styles.replaceSync(`
  :host {
    position: relative;
    display: block;
    background: white;
    overflow: hidden;
    user-select: text;
  }

  svg, .textLayer {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
  }

  svg, svg * {
    pointer-events: none;
    user-select: none;
    -webkit-user-select: none;
  }

  .textLayer {
    color: transparent;
    cursor: text;
    -webkit-user-select: text;
    user-select: text;
    -webkit-text-size-adjust: none;
    text-size-adjust: none;
    forced-color-adjust: none;
  }

  span {
    position: absolute;
    white-space: pre;
    transform-origin: top left;
  }

  span::selection {
    background: rgb(42 126 245 / 35%);
    color: transparent;
  }
`);

function contents(doc) {
  const { outline } = JSON.parse(doc.getOutlineNavigation());
  if (outline.length) {
    return outline.map(({ number, title, page }) => ({
      title: [number, title].filter(Boolean).join(" "),
      page: page - 1,
    }));
  }
  return JSON.parse(doc.getBookmarks()).flatMap(({ sec, para, name }) => {
    const { page } = JSON.parse(doc.getPageOfPosition(sec, para));
    return Number.isInteger(page) && name ? [{ title: name, page }] : [];
  });
}

// 칸 좌표와 글자 위치는 별도 목록이다. 합친 칸의 다음 열을 원래 위치에 둔다.
function cellsOnPage(doc, index) {
  const cells = new Map();
  const { controls } = JSON.parse(doc.getPageControlLayout(index));
  for (const table of controls) {
    if (table.type !== "table") continue;
    const key = [table.secIdx, table.paraIdx, table.controlIdx].join();
    for (const { cellIdx, row, col } of table.cells) {
      cells.set([key, cellIdx].join(), { table: key, row, col, width: table.colCount });
    }
  }
  return cells;
}

// 본문의 위 첨자 각주 번호는 글자 목록에서 빠지므로 그리기 명령에서 복원한다.
function insertNotes(doc, index, runs) {
  if (!doc.pageHasFootnoteFootholds(index)) return;
  const { root } = JSON.parse(doc.getPageLayerTreeWithProfile(index, "screen", true, true));

  function visit(node) {
    for (const op of node.ops || []) {
      if (op.type !== "footnoteMarker" || !op.text) continue;
      const { x, y, width: w, height: h } = op.bbox;
      const near = (r, delta) => Math.abs(r.y - y) < h / 2 && Math.abs(delta) < 1;
      const left = runs.findIndex((r) => near(r, r.x + r.w - x));
      const anchor = left >= 0 ? left : runs.findIndex((r) => near(r, r.x - x - w));
      if (anchor < 0) continue;
      runs.splice(anchor + (left >= 0 ? 1 : 0), 0, {
        ...runs[anchor],
        x,
        y,
        w,
        h,
        displayText: op.text,
        fontSize: op.fontSize,
      });
    }
    if (node.child) visit(node.child);
    for (const child of node.children || []) visit(child);
  }

  visit(root);
}

function linesOnPage(doc, index) {
  const cells = cellsOnPage(doc, index);
  const { runs } = JSON.parse(doc.getPageTextLayout(index));
  insertNotes(doc, index, runs);
  const lines = [];
  for (const run of runs) {
    const text = run.displayText || run.text;
    if (!text) continue;
    const { secIdx, parentParaIdx, controlIdx, cellIdx, paraIdx, x, y, w, h } = run;
    const cell = cells.get([secIdx, parentParaIdx, controlIdx, cellIdx].join());
    const prev = lines.at(-1);
    const size = run.fontSize || h;
    const gap = prev && x - prev.right;
    if (
      prev &&
      prev.cell === cell &&
      prev.para === paraIdx &&
      Math.abs(prev.y - y) < size / 3 &&
      Math.abs(gap) < size / 2
    ) {
      prev.text += text;
      prev.right = x + w;
      prev.height = Math.max(prev.height, h);
    } else {
      lines.push({ text, cell, para: paraIdx, x, y, right: x + w, height: h, size });
    }
  }
  return lines;
}

function separator(prev, line) {
  if (!prev) return "";
  const a = prev.cell;
  const b = line.cell;
  if (a && b && a.table === b.table) {
    if (a === b) return prev.para === line.para ? "" : " ";
    if (a.row === b.row) return "\t".repeat(Math.max(1, b.col - a.col));
    const empty = "\n".repeat(Math.max(1, b.row - a.row));
    return "\t".repeat(Math.max(0, a.width - a.col - 1)) + empty + "\t".repeat(b.col);
  }
  if (a || b) return "\n" + "\t".repeat(b?.col ?? 0);
  if (Math.abs(prev.y - line.y) > line.size / 2) return "\n";
  return prev.para === line.para ? "" : " ";
}

function copyLines(lines, range) {
  let result = "";
  let last;
  for (const line of lines) {
    const node = line.span.firstChild;
    if (range && !range.intersectsNode(node)) continue;
    const start = range?.startContainer === node ? range.startOffset : 0;
    const end = range?.endContainer === node ? range.endOffset : node.length;
    const part = node.data.slice(start, end);
    if (!part) continue;
    result += separator(last, line) + (line.cell ? part.replace(/[\r\n\t]/g, " ") : part);
    last = line;
  }
  return result;
}

function textLayer(lines, context) {
  const layer = document.createElement("div");
  layer.className = "textLayer";
  for (const line of lines) {
    const span = document.createElement("span");
    span.textContent = line.text;
    const font = `${line.size}px sans-serif`;
    context.font = font;
    const natural = context.measureText(line.text).width;
    const ratio = line.right > line.x && natural ? (line.right - line.x) / natural : 1;
    Object.assign(span.style, {
      left: `${line.x}px`,
      top: `${line.y}px`,
      font,
      lineHeight: `${line.height}px`,
      transform: `scaleX(${ratio})`,
    });
    layer.append(span);
    line.span = span;
  }
  return layer;
}

function renderPage(doc, index, context) {
  const { width, height } = JSON.parse(doc.getPageInfo(index));
  const el = document.createElement("div");
  el.style.width = `${width}px`;
  el.style.height = `${height}px`;
  const root = el.attachShadow({ mode: "open" });
  root.adoptedStyleSheets = [styles];
  const svg = safeSvg(doc.renderPageSvg(index));
  svg.setAttribute("aria-hidden", "true");
  const lines = linesOnPage(doc, index);
  root.append(svg, textLayer(lines, context));
  return {
    el,
    width,
    height,
    root,
    text: copyLines(lines),
    copy: (range) => copyLines(lines, range),
  };
}

export async function hangul(host, { bytes, signal, password }) {
  ready ??= init({ module_or_path: wasmUrl }).catch((error) => {
    ready = null;
    throw error;
  });
  await ready;
  signal?.throwIfAborted();
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const doc = password ? HwpDocument.openWithPassword(data, password) : new HwpDocument(data);
  try {
    const count = doc.pageCount();
    const pages = [];
    const context = document.createElement("canvas").getContext("2d");
    let start = performance.now();
    for (let index = 0; index < count; index++) {
      signal?.throwIfAborted();
      const page = renderPage(doc, index, context);
      pages.push(page);
      host.append(page.el);
      if (index + 1 < count && performance.now() - start > 25) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        start = performance.now();
      }
    }
    if (
      pages.some((p) =>
        p.root.querySelector(
          '[font-family*="나눔고딕"],[font-family*="NanumGothic" i],[font-family*="Nanum Gothic" i]',
        ),
      )
    ) {
      await prepareFonts("나눔고딕").catch(() => {});
    }
    return { pages, outline: contents(doc) };
  } finally {
    doc.free();
  }
}
