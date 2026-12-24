// 코단스 — 엑셀 시트를 용지 너비에 맞춘 인쇄용 표로. 인쇄 영역, 반복 행, 쪽 나눔은 파일의 설정을 따른다 (2026-12-24)
import { readBook } from "./sheetBook.js";
import { layout } from "./sheetGrid.js";

const PX_PER_MM = 96 / 25.4;
/** 여백(mm): 위·오른쪽·아래·왼쪽 */
const MARGINS = [12, 10, 12, 10];
const roomOf = (landscape) => ((landscape ? 297 : 210) - MARGINS[1] - MARGINS[3]) * PX_PER_MM;
const heightOf = (landscape) => ((landscape ? 210 : 297) - MARGINS[0] - MARGINS[2]) * PX_PER_MM;
/** 세로 용지에서 이보다 작아지면 가로로 돌린다 */
const TURN_BELOW = 0.75;
/** 이보다 작으면 읽기 어려워 열을 나눠 다음 용지로 보낸다 */
const SMALLEST = 0.55;
const CELL_PADDING = 13;
/** 고정한 행이 이보다 많으면 제목으로 보지 않는다 */
const MOST_HEAD_ROWS = 5;
/** 화면 엔진은 3만 행이 넘는 표를 한 번에 PDF로 만들지 못한다. 이만큼씩 만들어 잇는다 */
const ROWS_AT_ONCE = 5000;

const BASE_STYLE = `
  .grid + .grid { break-before: page }
  table {
    table-layout: fixed;
    border-collapse: collapse;
    color: #1d2430;
    line-height: 1.15;
  }
  thead { display: table-header-group }
  tr { break-inside: avoid }
  tr.last { break-after: page }
  td {
    box-sizing: border-box;
    padding: 0 6px;
    overflow: hidden;
    text-align: left;
    vertical-align: bottom;
    white-space: pre;
  }
  td.n { text-align: right }
  td.over { overflow: visible }`;

const escapeHtml = (text) => text.replace(/[&<>]/g, (letter) => `&#${letter.charCodeAt(0)};`);

function turnedStyle(rotation) {
  if (rotation === 255) return "writing-mode: vertical-rl; text-orientation: upright";
  if (rotation === 90) return "writing-mode: vertical-rl; transform: rotate(180deg)";
  if (rotation === 180) return "writing-mode: vertical-rl";
  return `transform: rotate(${rotation <= 90 ? -rotation : rotation - 90}deg)`;
}

/** 셀 서식 하나를 클래스 하나로. 5만 행도 칸마다 모양을 되풀이해 적지 않는다 */
function lookStyle(look, index) {
  const { fontFamily, fontSize, textAlign, vertical, wrap, rotation, format, ...style } = look;
  const cell = document.createElement("i");
  Object.assign(cell.style, style, {
    fontSize: `${fontSize ?? 13}px`,
    fontFamily: `"${fontFamily || "맑은 고딕"}", "Noto Sans KR", sans-serif`,
    verticalAlign: vertical === "center" ? "middle" : vertical || "bottom",
  });
  if (textAlign && textAlign !== "general") {
    cell.style.textAlign = /^center/.test(textAlign) ? "center" : textAlign;
  }
  if (wrap) Object.assign(cell.style, { whiteSpace: "pre-wrap", overflowWrap: "anywhere" });
  const turned = rotation
    ? `td.s${index} span { display: inline-block; ${turnedStyle(rotation)} }`
    : "";
  return `td.s${index} { ${cell.style.cssText} }${turned}`;
}

const isInked = (cell, looks) => {
  if (!cell) return false;
  const { backgroundColor, borderLeft, borderRight, borderTop, borderBottom } =
    looks[cell.style] ?? {};
  return Boolean(
    cell.text || backgroundColor || borderLeft || borderRight || borderTop || borderBottom,
  );
};

/** 글자 크기에 견준 너비의 어림. 숫자와 기호는 한글보다 좁다 */
const emsOf = (text) => [...text].reduce((sum, letter) => sum + (letter < "\x7f" ? 0.6 : 1), 0);

/** 숫자와 날짜는 끝이 잘리면 다른 값으로 읽힌다. 다 들어가게 열을 넓힌다 */
function fitNumbers(sheet) {
  const widths = [...sheet.widths];
  const merged = new Set(sheet.merges.map(({ r, c }) => `${r}:${c}`));
  sheet.rows.forEach((row, r) =>
    row.forEach(({ number, text, style }, c) => {
      const width = widths[c] ?? sheet.width;
      if (number == null || !width || merged.has(`${r}:${c}`)) return;
      const need = emsOf(text) * (sheet.looks[style]?.fontSize ?? 13) + CELL_PADDING;
      if (need > width) widths[c] = Math.ceil(need);
    }),
  );
  return widths;
}

/** 인쇄할 범위(보이는 행·열의 순번). 정한 인쇄 영역이 없으면 내용이나 서식이 있는 데까지 */
function areasOf(sheet, grid, ranges) {
  const { x, y, full } = grid;
  if (ranges.length) {
    const span = (ids, from, to) => [
      ids.findIndex((id) => id >= from),
      ids.findLastIndex((id) => id <= to),
    ];
    return ranges
      .map(({ r, c, b, d }) => ({ rows: span(y.ids, r, b), cols: span(x.ids, c, d) }))
      .filter(({ rows, cols }) => rows[0] >= 0 && cols[0] >= 0);
  }
  let bottom = -1;
  let right = -1;
  for (let r = 0; r <= full.b; r++) {
    for (let c = full.d; c >= 0; c--) {
      if (!isInked(grid.cell(r, c), sheet.looks)) continue;
      bottom = r;
      right = Math.max(right, grid.merge(r, c)?.d ?? c);
      break;
    }
  }
  return bottom < 0 ? [] : [{ rows: [0, bottom], cols: [0, right] }];
}

function rowHtml(sheet, grid, r, [left, right], groupEnd) {
  const cells = [];
  for (let c = left; c <= right; c++) {
    const merge = grid.merge(r, c);
    if (merge && (merge.c < c ? c > left : false)) continue;
    // 위 행에서 이어지는 병합은 그 행이 이미 그렸다
    if (merge && merge.r < r) continue;
    const cell = merge ? grid.cell(merge.r, merge.c) : grid.cell(r, c);
    const style = cell?.style ?? 0;
    const text = cell?.text ?? "";
    const { wrap, rotation } = sheet.looks[style] ?? {};
    const next = c < right ? grid.cell(r, c + 1) : null;
    const over = text && !merge && !wrap && cell.number == null && !next?.text;
    const names = [`s${style}`, cell?.number != null && "n", over && "over"].filter(Boolean);
    const cols = merge ? Math.min(merge.d, right) - c + 1 : 1;
    const rows = merge ? Math.min(merge.b, groupEnd) - r + 1 : 1;
    const span = (cols > 1 ? ` colspan="${cols}"` : "") + (rows > 1 ? ` rowspan="${rows}"` : "");
    const inner = rotation ? `<span>${escapeHtml(text)}</span>` : escapeHtml(text);
    cells.push(`<td class="${names.join(" ")}"${span}>${inner}</td>`);
  }
  const height = grid.y.start[r + 1] - grid.y.start[r];
  const last = sheet.breaks.has(grid.y.ids[r]) ? ' class="last"' : "";
  return `<tr${last} style="height: ${height}px">${cells.join("")}</tr>`;
}

function tableHtml(sheet, grid, head, body, cols) {
  const widths = [];
  for (let c = cols[0]; c <= cols[1]; c++) widths.push(grid.x.start[c + 1] - grid.x.start[c]);
  const group = ([from, to]) => {
    let html = "";
    for (let r = from; r <= to; r++) html += rowHtml(sheet, grid, r, cols, to);
    return html;
  };
  const total = widths.reduce((sum, width) => sum + width, 0);
  return `<table style="width: ${total}px">
    <colgroup>${widths.map((width) => `<col style="width: ${width}px">`).join("")}</colgroup>
    ${head ? `<thead>${group(head)}</thead>` : ""}<tbody>${group(body)}</tbody></table>`;
}

/** 쪽마다 되풀이할 행. 파일에 정한 반복 행이 없으면 화면에 고정해 둔 제목 행 */
function headRows(sheet, grid, titles, [top, bottom]) {
  const frozen = sheet.freezeRow <= MOST_HEAD_ROWS ? sheet.freezeRow : 0;
  const [from, to] = titles || (frozen ? [1, frozen] : []);
  if (!from) return null;
  const first = grid.y.ids.findIndex((id) => id >= from);
  const last = grid.y.ids.findLastIndex((id) => id <= to);
  return first >= top && last >= first && last < bottom ? [first, last] : null;
}

/** 너비가 room을 넘지 않게 열을 나눈다 */
function columnBands({ start }, [left, right], room) {
  const bands = [];
  let from = left;
  for (let c = left; c <= right; c++) {
    if (c > from && start[c + 1] - start[from] > room) {
      bands.push([from, c - 1]);
      from = c;
    }
  }
  return [...bands, [from, right]];
}

/** 많은 행을 쪽이 끝나는 자리에서 나눈다. 병합된 칸의 가운데서는 나누지 않는다 */
function rowParts(grid, [first, last], [left, right], height) {
  const { start } = grid.y;
  const splitsMerge = (r) => {
    for (let c = left; c <= right; c++) if (grid.merge(r, c)?.r < r) return true;
    return false;
  };
  const parts = [];
  let from = first;
  let page = first;
  for (let r = first; r <= last; r++) {
    if (start[r + 1] - start[page] <= height || r === page) continue;
    page = r;
    if (r - from < ROWS_AT_ONCE || splitsMerge(r)) continue;
    parts.push([from, r - 1]);
    from = r;
  }
  return [...parts, [from, last]];
}

function areaPapers(sheet, grid, { rows, cols }, titles) {
  const wide = grid.x.start[cols[1] + 1] - grid.x.start[cols[0]];
  const wanted = sheet.scale;
  const landscape = sheet.landscape || Math.min(wanted, roomOf(false) / wide) < TURN_BELOW * wanted;
  const room = roomOf(landscape);
  const fit = Math.max(SMALLEST, Math.min(wanted, room / wide));
  const head = headRows(sheet, grid, titles, rows);
  const headHeight = head ? grid.y.start[head[1] + 1] - grid.y.start[head[0]] : 0;
  const body = [head ? head[1] + 1 : rows[0], rows[1]];
  return columnBands(grid.x, cols, room / fit + 1).flatMap((band) => {
    const above =
      head?.[0] > rows[0] ? tableHtml(sheet, grid, null, [rows[0], head[0] - 1], band) : "";
    const parts = rowParts(grid, body, band, heightOf(landscape) / fit - headHeight);
    return parts.map((part, index) => {
      const tables = (index ? "" : above) + tableHtml(sheet, grid, head, part, band);
      const html = `<div class="grid" style="zoom: ${fit}">${tables}</div>`;
      return { landscape, apart: index > 0, html };
    });
  });
}

export async function sheetPapers({ bytes, signal }) {
  const { sheets, fontNames } = await readBook(bytes, signal);
  const list = [];
  let looks = [];
  let uncomputed = 0;
  for (const { state, load, printArea, printTitles } of sheets) {
    if (state && state !== "visible") continue;
    const sheet = await load();
    looks = sheet.looks;
    uncomputed += sheet.uncomputed;
    const plain = { widths: fitNumbers(sheet), height: sheet.paperHeight, filters: new Map() };
    const grid = layout({ ...sheet, ...plain }, 1);
    for (const area of areasOf(sheet, grid, printArea)) {
      list.push(...areaPapers(sheet, grid, area, printTitles));
    }
  }
  if (!list.length) throw new Error("empty");
  const sample = looks.map((_, index) => `<tr><td class="s${index}">가A1</td></tr>`).join("");
  return {
    fontNames,
    uncomputed,
    style: BASE_STYLE + looks.map(lookStyle).join("\n"),
    papers: { list, sample, margins: MARGINS },
  };
}
