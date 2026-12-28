// 고친 글을 줄로 나누고 글자마다 자리를 정해 새 글자 항목을 만든다.
// 바뀌지 않은 줄은 원본 개체를 그대로 두어 원래 모양을 지킨다
import { reflow } from "./judge.js";
import { apply } from "./matrix.js";

const isSpace = (char) => /\s/.test(char);
const isBreak = (char) => char === "\n" || char === "\r";
const anchor = (c) => c.x ?? c.x0;
export const stretchOf = (style) => Math.hypot(style.linear[0], style.linear[1]);
const heightOf = (style) => Math.hypot(style.linear[2], style.linear[3]);
export const visibleSize = (style) => style.size * heightOf(style);

/** 앞뒤에서 같은 부분을 찾아, 남은 글자는 원래 모양을 이어받게 한다 */
export function matchText(slots, text) {
  const chars = Array.from(text);
  const limit = Math.min(slots.length, chars.length);
  let head = 0;
  while (head < limit && slots[head].char === chars[head]) head++;
  let tail = 0;
  while (tail < limit - head && slots.at(-1 - tail).char === chars.at(-1 - tail)) tail++;
  return { chars, head, tail };
}

/** 새 글자마다 원본 자리(from)와 이어받을 모양(style)을 정한다 */
export function dressText(block, text, styleOf) {
  const { slots } = block;
  const { chars, head, tail } = matchText(slots, text);
  const nearest = (index) => {
    for (let i = index; i >= 0; i--) if (slots[i]?.source) return styleOf(slots[i].source);
    return styleOf(slots.find((s) => s.source).source);
  };
  // 바뀐 부분은 지워진 첫 글자의 모양을 따르고, 끼워 넣기만 했으면 바로 앞 글자를 따른다
  const replaced = slots.length - head - tail > 0;
  const middle = nearest(replaced && slots[head]?.source ? head : head - 1);
  return chars.map((char, i) => {
    let from = null;
    if (i < head) from = i;
    else if (i >= chars.length - tail) from = slots.length - (chars.length - i);
    if (from == null) return { char, style: middle, slot: null, from };
    return { char, style: nearest(from), slot: slots[from], from };
  });
}

const median = (list) => list.sort((a, b) => a - b)[list.length >> 1] ?? 0;

/** 이어진 공백은 하나로 읽힐 때가 있다. 읽힌 공백 하나가 맡은 칸 수를 준다 */
function countSpaces(slots) {
  const shares = new Map();
  let run = [];
  for (const slot of [...slots, { char: "" }]) {
    if (isSpace(slot.char) && !isBreak(slot.char)) {
      run.push(slot);
      continue;
    }
    const read = run.filter(({ source }) => source);
    for (const { source } of read) shares.set(source, run.length / read.length);
    run = [];
  }
  return shares;
}

/** 원문의 자간과 띄어쓰기 폭. 글꼴의 원래 폭과 다른 만큼을 새 글자에도 준다 */
export function measureSpacing(block, styleOf, naturalOf) {
  const letters = [];
  const spaces = [];
  const shares = countSpaces(block.slots);
  const rows = block.justified ? block.lines.slice(-1) : block.lines;
  for (const { chars } of rows) {
    chars.slice(0, -1).forEach((c, i) => {
      const size = visibleSize(styleOf(c));
      const step = anchor(chars[i + 1]) - anchor(c);
      if (isSpace(c.char)) spaces.push(step / size / (shares.get(c) ?? 1));
      else if (!isSpace(chars[i + 1].char)) {
        const natural = naturalOf(c);
        if (natural != null) letters.push((step - natural) / size);
      }
    });
  }
  const tracking = letters.length > 2 ? median(letters) : 0;
  return {
    tracking: Math.abs(tracking) < 0.008 ? 0 : tracking,
    space: spaces.length ? median(spaces) : null,
  };
}

/** reflow가 준 줄을 글자 순번 구간으로 되돌린다 */
function lineRanges(chars, lines) {
  let at = 0;
  // 공백이 이어진 곳에서 나뉘면 다음 줄이 남은 공백으로 시작한다
  const startsHere = (letters) =>
    letters.length > 0 && letters.every((letter, k) => chars[at + k]?.char === letter);
  const skips = (letters) => {
    const { char } = chars[at] ?? { char: "" };
    return isSpace(char) && !isBreak(char) && !startsHere(letters);
  };
  return lines.map((line, i) => {
    let fresh = !i;
    if (i) {
      while (skips(Array.from(line))) at++;
      if (isBreak(chars[at]?.char ?? "")) {
        at += chars[at].char === "\r" && chars[at + 1]?.char === "\n" ? 2 : 1;
        fresh = true;
      }
    }
    const start = at;
    at += Array.from(line).length;
    return { start, end: at, fresh };
  });
}

/**
 * chars에는 폭이 정해져 있다. advance는 줄을 나눌 때의 폭, natural은 그릴 때의 폭이다.
 * 줄마다 글자의 자리를 정해 돌려준다. untouched인 줄은 원본 개체를 그대로 쓴다
 */
export function placeLines(block, chars, { width, align, scale = 1, shift = 0 }) {
  const side = align ?? block.align;
  const indent = block.kind === "paragraph" ? block.indent * scale : 0;
  const text = chars.map((c) => c.char).join("");
  const flow = { width: Math.max(width, indent + 1, 1), indent, unit: block.unit };
  const lines = reflow(
    text,
    chars.map((c) => c.advance),
    flow,
  );
  const ranges = lineRanges(chars, lines);
  const spacing = (block.spacing || block.lines[0].size * 1.45) * scale;
  const count = block.lines.length;
  const baseline = (row) => {
    if (scale === 1 && row < count) return block.lines[row].y + shift;
    const from = scale === 1 ? count - 1 : 0;
    return block.lines[from].y + (row - from) * spacing + shift;
  };
  const edges = blockEdges(block, side, width);
  const moved = scale !== 1 || shift !== 0 || side !== block.align;
  return ranges.map(({ start, end, fresh }, row) => {
    const line = chars.slice(start, end);
    while (line.length && isSpace(line.at(-1).char)) line.pop();
    const y = baseline(row);
    if (!moved && isUntouched(block, line, row)) return { row, y, chars: line, untouched: true };
    const lead = fresh ? indent : 0;
    const last = ranges[row + 1]?.fresh ?? true;
    // 줄을 이으며 넣은 공백과 줄 끝에 있던 글자의 advance는 이어 쓴 줄의 간격과 다르다
    const wasLast = ({ row, index }) => index === block.lines[row].chars.length - 1;
    const asDrawn = (c) => block.justified || !c.slot?.source || wasLast(c.slot);
    const steps = line.map((c) => (asDrawn(c) ? c.natural : c.advance));
    if (block.justified && side === "left" && !last) justify(line, steps, width - lead);
    const used = steps.reduce((n, s) => n + s, 0);
    let x = edges.left + lead;
    if (side === "right") x = edges.right - used;
    if (side === "center") x = (edges.left + edges.right - used) / 2;
    // 줄 첫머리의 공백은 줄로 읽히지 않아, 글자로 쓰면 다시 고칠 때 지워지지 않고 남는다
    const inkAt = line.findIndex((c) => !isSpace(c.char));
    const placed = line.map((c, i) => {
      const item = { ...c, x, y, blank: c.blank || i < inkAt };
      x += steps[i];
      return item;
    });
    return { row, y, chars: placed, untouched: false };
  });
}

/** 글이 지킬 왼쪽·오른쪽 끝 */
function blockEdges(block, side, width) {
  const left = Math.min(...block.lines.map((l) => l.x0));
  const right = Math.max(...block.lines.map((l) => l.x1));
  if (side === block.align && side !== "left") return { left, right };
  if (side !== "left" && block.cell) {
    // 정렬을 바꾸면 칸의 반대쪽 여백도 원래 여백과 같게 맞춘다
    const margin = Math.max(2, Math.min(left - block.cell.x0, block.cell.x1 - right));
    return { left: block.cell.x0 + margin, right: block.cell.x1 - margin };
  }
  const start = side === "left" ? block.left : left;
  return { left: start, right: block.kind === "paragraph" ? start + width : right };
}

function isUntouched(block, line, row) {
  const old = block.lines[row]?.chars;
  if (old?.length !== line.length) return false;
  return line.every((c, i) => !c.changed && c.slot?.row === row && c.slot.index === i);
}

/** 양쪽 맞춤 문단은 남는 폭을 띄어쓰기에, 띄어쓰기가 없으면 글자 사이에 나눈다 */
function justify(line, steps, limit) {
  const slack = limit - steps.reduce((n, s) => n + s, 0);
  if (line.length < 2 || slack < 0 || slack > limit * 0.25) return;
  const spaces = line.flatMap((c, i) => (isSpace(c.char) ? [i] : []));
  const places = spaces.length ? spaces : line.slice(0, -1).map((_, i) => i);
  for (const i of places) steps[i] += slack / places.length;
}

/** 자리가 정해진 글자를 모양이 같은 것끼리 묶어 쪽 좌표의 항목으로 만든다 */
export function buildItems(chars, frame) {
  const items = [];
  let run = null;
  for (const c of chars) {
    const key = c.face ?? "";
    const continues =
      run && !run.marked && !c.marked && run.style === c.style && run.key === key && run.y === c.y;
    if (!continues) {
      run = null;
      if (c.blank) continue;
      run = { style: c.style, key, thin: false, marked: c.marked, x: c.x, y: c.y, glyphs: [] };
      items.push(run);
    }
    run.thin ||= c.thin ?? false;
    run.glyphs.push({
      char: c.char,
      code: c.code,
      length: c.length,
      width: c.width,
      at: (c.x - run.x) / stretchOf(c.style),
      blank: c.blank,
    });
  }
  return items.map(({ style, key, thin, marked, x, y, glyphs }) => {
    while (glyphs.at(-1).blank) glyphs.pop();
    const [pageX, pageY] = apply(frame, x, y);
    // 굵은 글꼴 파일이 없으면 글자 둘레에 선을 더해 굵게 보이게 한다
    const outline = thin ? { width: visibleSize(style) * 0.028, color: style.rgba } : style.outline;
    return {
      type: "text",
      after: style.after,
      source: style.source,
      inherit: style.inherit,
      font: key ? { face: key } : style.font,
      request: key ? style.request : undefined,
      size: style.size,
      linear: style.linear,
      x: pageX,
      y: pageY,
      color: style.color,
      mode: thin && !style.mode ? 2 : style.mode,
      outline,
      actual: marked ? glyphs[0].char : undefined,
      glyphs,
    };
  });
}
