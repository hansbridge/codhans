const middle = ([, y, , h]) => y + h / 2;
const end = ([x, , w]) => x + w;
const median = (values) => values.sort((a, b) => a - b)[values.length >> 1] ?? 0;
const hangul = /[가-힣\p{Script=Hangul}]/u;

export function union(rects) {
  const x = Math.min(...rects.map((rect) => rect[0]));
  const y = Math.min(...rects.map((rect) => rect[1]));
  const right = Math.max(...rects.map(end));
  const bottom = Math.max(...rects.map(([, top, , h]) => top + h));
  return [x, y, right - x, bottom - y];
}

function lineText(words) {
  let text = "";
  const spans = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const prior = words[i - 1];
    if (prior) {
      const gap = word.rect[0] - end(prior.rect);
      const height = Math.min(word.rect[3], prior.rect[3]);
      const last = prior.text.at(-1);
      const first = word.text[0];
      const adjacentNumber = /[0-9.,-]/.test(last) && /[0-9.,-]/.test(first);
      const adjacentHangul = hangul.test(last) && hangul.test(first);
      if (gap > height * (adjacentNumber ? 0.26 : 0.16) ||
          (!adjacentNumber && !adjacentHangul && !/^[,.;:!?%)\]원개년월일]/u.test(first) &&
           !/[([]$/u.test(last) && !(gap <= height * 0.13 && (hangul.test(last) || hangul.test(first))))) {
        text += " ";
      }
    }
    const start = text.length;
    text += word.text;
    spans.push({ start, end: text.length, word });
  }
  return { text, spans };
}

function splitRows(words, height, width) {
  const rows = [];
  const gap = Math.max(height * 1.7, width * 0.026);
  for (const word of words.sort((a, b) => middle(a.rect) - middle(b.rect))) {
    let row = rows.at(-1);
    if (!row || middle(word.rect) - row.center > Math.min(height, word.rect[3]) * 0.56) {
      row = { words: [], center: middle(word.rect) };
      rows.push(row);
    }
    row.words.push(word);
  }
  for (const row of rows) {
    row.words.sort((a, b) => a.rect[0] - b.rect[0]);
    let parts = [];
    row.cells = [];
    const finish = () => {
      if (parts.length === 0) return;
      row.cells.push({ ...lineText(parts), rect: union(parts.map((word) => word.rect)), words: parts });
      parts = [];
    };
    for (const word of row.words) {
      const prior = parts.at(-1);
      if (prior && word.rect[0] - end(prior.rect) > gap) finish();
      parts.push(word);
    }
    finish();
    row.text = row.cells.map((cell) => cell.text).join("\t");
  }
  return rows;
}

function tableRow(row, gutter) {
  const right = row.cells.filter((cell) => cell.rect[0] > gutter).map((cell) => cell.text).join(" ");
  return row.cells.length >= 3 ||
    (row.cells.length === 2 && /^[\s₩$+\-0-9,.%]+(?:원|개|건|식)?$/u.test(right));
}

function columns(rows, height, width) {
  const gaps = rows.flatMap(({ cells }) => cells.slice(1).map((cell, i) => [
    end(cells[i].rect), cell.rect[0],
  ]));
  let best = null;
  for (const [left, right] of gaps) {
    const x = (left + right) / 2;
    if (x < width * 0.24 || x > width * 0.76) continue;
    let supported = 0;
    let tables = 0;
    for (const row of rows) {
      const leftSide = row.cells.some((cell) => end(cell.rect) <= x - height * 0.6);
      const rightSide = row.cells.some((cell) => cell.rect[0] >= x + height * 0.6);
      if (leftSide && rightSide) supported++;
      if (leftSide && rightSide && tableRow(row, x)) tables++;
    }
    const score = supported - tables * 1.5;
    if (supported >= 3 && score >= Math.max(2.5, rows.length * 0.2) && score > (best?.score ?? 0)) {
      best = { x, score };
    }
  }
  return best?.x;
}

export function orderLayout(native, mode = "auto") {
  const words = native.lines.flatMap((line) => {
    if (line.words?.length) return line.words;
    return line.rect ? [{ text: line.text, rect: line.rect }] : [];
  }).flatMap(({ rect, text, confidence }) => {
    const clean = text?.normalize("NFC").trim().replace(/\s+/gu, " ");
    if (!clean || rect?.length !== 4 || !rect.every(Number.isFinite) || rect[2] <= 0 || rect[3] <= 0) {
      return [];
    }
    return [{ rect, text: clean, ...(Number.isFinite(confidence) ? { confidence } : {}) }];
  });
  const height = median(words.map((word) => word.rect[3]));
  const rows = splitRows(words, height, native.width);
  const gutter = mode === "rows" ? undefined
    : mode === "columns" ? columns(rows, height, native.width) ?? native.width / 2
    : columns(rows, height, native.width);
  const lines = [];
  let left = [];
  let right = [];
  for (const [rowId, row] of rows.entries()) {
    const spansGutter = row.cells.some((cell) => cell.rect[0] < gutter && end(cell.rect) > gutter);
    const cells = row.cells.map((cell) => ({ ...cell, rowId }));
    if (gutter === undefined || spansGutter || (mode === "auto" && tableRow(row, gutter))) {
      lines.push(...left, ...right, ...cells);
      left = [];
      right = [];
      continue;
    }
    for (const cell of cells) {
      (cell.rect[0] < gutter ? left : right).push(cell);
    }
  }
  lines.push(...left, ...right);
  return { lines, rows };
}
