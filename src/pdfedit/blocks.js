// 판정 결과를 편집 단위(문단·줄)로 바꾼다. 글자마다 원본 개체와 글꼴 코드를 붙여 둔다
import { layout, orient, readLines } from "./judge.js";
import { IDENTITY, apply, boxOf, invert, multiply } from "./matrix.js";

const TEXT = 1;
/** 기준선이 이보다 가까우면 같은 줄이다 */
const SAME_ROW = 0.6;
const isInk = (c) => c.char.trim() !== "";
const anchor = (c) => c.x ?? c.x0;

/** 판정 좌표(위가 0, 아래로 증가)를 PDF 쪽 좌표로 바꾸는 행렬 */
export function judgeMatrix(input, analysis, origin) {
  const { width: w, height: h } = input;
  const back = {
    0: IDENTITY,
    90: [0, -1, 1, 0, 0, h],
    180: [-1, 0, 0, -1, w, h],
    270: [0, 1, -1, 0, w, 0],
  }[analysis.rotation];
  return multiply(back, [1, 0, 0, -1, origin.left, origin.top]);
}

/** 화면에 보이는 쪽(회전 적용, 위가 0)을 PDF 쪽 좌표로 바꾸는 행렬 */
export function viewMatrix(input, origin) {
  return judgeMatrix(input, { rotation: input.rotation }, origin);
}

function lineBox(lines) {
  const chars = lines.flatMap((l) => l.chars);
  return {
    x0: Math.min(...chars.map((c) => c.x0)),
    y0: Math.min(...chars.map((c) => c.y0)),
    x1: Math.max(...chars.map((c) => c.x1)),
    y1: Math.max(...chars.map((c) => c.y1)),
  };
}

/**
 * 문단 글(target)과 글자 자료의 자리를 맞춘다. 줄을 이으며 넣은 공백과 줄바꿈은 원본 글자가
 * 없다. 공백 말고 다른 글자가 어긋나면 null을 준다
 */
function matchSlots(lines, target) {
  const slots = [];
  let at = 0;
  const skipBlanks = (stop) => {
    while (at < target.length && !target[at].trim() && target[at] !== stop) {
      slots.push({ char: target[at++], row: -1 });
    }
  };
  for (const [row, line] of lines.entries()) {
    for (const [index, source] of line.chars.entries()) {
      skipBlanks(source.char);
      if (target[at] === source.char) {
        slots.push({ char: source.char, source, row, index });
        at++;
      } else if (source.char.trim()) return null;
    }
  }
  skipBlanks();
  return at === target.length ? slots : null;
}

function joinLines({ lines, text }) {
  const joined = lines.map((l) => l.text).join(" ");
  const read = lines.flatMap((l) => l.chars.map((c) => c.char)).join("");
  for (const target of [text ?? joined, joined, read]) {
    const slots = matchSlots(lines, Array.from(target));
    if (slots) return slots;
  }
}

function isJustified({ lines, align }) {
  if (align !== "left" || lines.length < 3) return false;
  const right = Math.max(...lines.map((l) => l.x1));
  return lines.slice(0, -1).every((l) => right - l.x1 < l.size * 0.12);
}

/** 줄의 왼쪽과 오른쪽에 비어 있는 폭. 같은 높이의 글·선·그림이나 쪽(칸)의 끝까지 잰다 */
function roomBeside(line, cell, { lines = [], shapesAt = () => [], pageWidth = Infinity }) {
  const beside = lines.filter((l) => l !== line && Math.abs(l.y - line.y) < line.size * 0.8);
  let left = cell ? cell.x0 : 0;
  let right = cell ? cell.x1 : pageWidth;
  for (const { x0, x1 } of [...beside, ...shapesAt(line.y - line.size * 0.3)]) {
    if (x1 <= line.x0 + 1) left = Math.max(left, x1);
    if (x0 >= line.x1 - 1) right = Math.min(right, x0);
  }
  return { before: line.x0 - left, after: right - line.x1 };
}

/** 그 높이에 걸친 선과 그림을 준다. 쪽마다 처음 물을 때 한 번만 높이별로 나눠 둔다 */
function shapeFinder(input) {
  const band = 20;
  let bands;
  return (y) => {
    if (!bands) {
      bands = new Map();
      for (const o of orient(input).objects) {
        if (o.kind === TEXT) continue;
        const last = Math.min(o.y1, input.width + input.height);
        for (let i = Math.floor(Math.max(0, o.y0) / band); i * band <= last; i++) {
          if (!bands.has(i)) bands.set(i, []);
          bands.get(i).push(o);
        }
      }
    }
    return (bands.get(Math.floor(y / band)) ?? []).filter((o) => o.y0 <= y && o.y1 >= y);
  };
}

/** 한 줄짜리 글이 어느 쪽 끝을 지키며 늘어나야 하는지 칸과 이웃 줄에서 찾는다 */
function lineAlign(line, cell, around) {
  const middle = (line.x0 + line.x1) / 2;
  const others = (around.lines ?? []).filter(
    (l) => l !== line && Math.abs(l.y - line.y) < line.size * 12,
  );
  const near = (a, b) => Math.abs(a - b) < 0.8;
  const both = others.filter((l) => near(l.x0, line.x0) && near(l.x1, line.x1)).length;
  const left = others.filter((l) => near(l.x0, line.x0)).length;
  const right = others.filter((l) => near(l.x1, line.x1) && !near(l.x0, line.x0)).length;
  const numeric = /\d/.test(line.text) && /^[\d.,\s()%₩\\$원+-]+$/.test(line.text);
  const before = cell ? line.x0 - cell.x0 : 0;
  const after = cell ? cell.x1 - line.x1 : 0;
  const mates = others.filter((l) => near((l.x0 + l.x1) / 2, middle));
  const same = mates.length;
  // 가운데가 우연히 맞는 줄 하나는 근거가 되지 않는다. 바로 이웃한 줄이거나 쪽의 가운데여야 한다
  const sure =
    same > 1 ||
    near(middle, (around.pageWidth ?? 0) / 2) ||
    mates.some((l) => Math.abs(l.y - line.y) < line.size * 2.2);
  const centered = cell
    ? Math.abs(before - after) < 2 && before > 2 && right <= left
    : sure && same > left && same > right;
  if (centered) return "center";
  // 자릿수가 같은 숫자는 양 끝이 모두 맞아 근거가 되지 않는다. 한쪽만 맞는 줄로 정하고, 그런
  // 줄이 없으면 빈 쪽으로 늘어나게 한다
  if (numeric && both) {
    if (right > left - both) return "right";
    const room = roomBeside(line, cell, around);
    if (left === both && room.before > room.after + 2) return "right";
  }
  if (cell) {
    if (right > left) return "right";
    if (left || before <= after) return "left";
    return before > after * 2 ? "right" : "left";
  }
  // 문장의 끝이 가까운 표의 숫자 칸과 맞을 수 있어, 왼쪽이 맞는 줄이 하나라도 있으면 왼쪽을 지킨다
  if (right > left && (numeric || (right > 1 && !left))) return "right";
  return "left";
}

export function makeBlock(paragraph, frame, around = {}) {
  const slots = joinLines(paragraph);
  const text = slots.map((s) => s.char).join("");
  const first = paragraph.lines[0];
  const single = paragraph.lines.length === 1;
  return {
    kind: paragraph.kind ?? (paragraph.auto || !single ? "paragraph" : "line"),
    auto: paragraph.auto ?? false,
    reason: paragraph.reason ?? "",
    frame,
    text,
    slots,
    lines: paragraph.lines,
    widths: paragraph.widths ?? null,
    left: first.x0 - paragraph.indent,
    indent: paragraph.indent,
    width: paragraph.width,
    spacing: paragraph.spacing,
    align: paragraph.fixed || !single ? paragraph.align : lineAlign(first, paragraph.cell, around),
    justified: paragraph.justified ?? isJustified(paragraph),
    unit: paragraph.unit,
    cell: paragraph.cell ?? null,
    attachments: paragraph.attachments ?? [],
    box: lineBox(paragraph.lines),
  };
}

const byPlace = (a, b) => a.y - b.y || a.x0 - b.x0;

/** 공백이 넓어 둘로 읽힌 한 줄을 잇는다. 나뉜 채로 두면 다음 줄이 같은 높이에 놓인다 */
function joinRows(lines) {
  const rows = [];
  for (const line of lines) {
    const row = rows.at(-1);
    if (!row || line.y - row.y >= SAME_ROW) {
      rows.push(line);
      continue;
    }
    const last = row.chars.at(-1);
    const next = anchor(line.chars[0]);
    const space = { ...last, char: " ", x: last.x1, x0: last.x1, x1: next };
    const between = next > last.x1 ? [space] : [];
    const chars = [...row.chars, ...between, ...line.chars];
    rows[rows.length - 1] = {
      ...row,
      chars,
      text: chars.map((c) => c.char).join(""),
      ids: [...new Set([...row.ids, ...line.ids])],
      x1: Math.max(row.x1, line.x1),
    };
  }
  return rows;
}

/** 여러 덩이의 줄을 한 문단으로 묶는다 */
export function mergeBlocks(blocks, shape = {}) {
  const lines = joinRows(blocks.flatMap((b) => b.lines).sort(byPlace));
  const paragraph = { ...layout(lines), auto: false, reason: "직접 묶은 문단", ...shape };
  if (blocks.every((b) => b.cell === blocks[0].cell)) paragraph.cell = blocks[0].cell;
  if (shape.text) paragraph.widths = null;
  return makeBlock(paragraph, blocks[0].frame);
}

/** 한 줄로 읽혔지만 묶음이 다른 글자를 가른다. 고친 글이 옆 글과 겹쳐도 섞이지 않게 한다 */
function partLine(line, groupOf) {
  const groups = line.chars.map((c) => (isInk(c) ? groupOf(c) : undefined));
  const found = new Set(groups.filter((g) => g !== undefined));
  if (found.size < 2) return [[[...found][0] ?? null, [line]]];
  return [...found].map((group) => {
    const chars = line.chars.filter((c, i) => (groups[i] ?? groupOf(c)) === group);
    return [group, readLines(chars)];
  });
}

/** 앞서 고치거나 묶은 문단을 판정 결과에 되살린다 */
export function groupBlocks(blocks, groups, ownerOf) {
  if (!groups.length) return blocks;
  const members = new Map();
  for (const group of groups) for (const id of group.members) members.set(id, group);
  const groupOf = (c) => members.get(ownerOf(c)) ?? null;
  const result = [];
  const gathered = new Map();
  for (const block of blocks) {
    const parts = block.lines.flatMap((line) => partLine(line, groupOf));
    if (parts.every(([group]) => !group)) {
      result.push(block);
      continue;
    }
    for (const [group, lines] of parts) {
      for (const line of lines) {
        const single = { ...layout([line]), auto: false, reason: block.reason, cell: block.cell };
        const part = makeBlock(single, block.frame, { lines: block.lines });
        if (!group || group.split) {
          result.push(part);
          continue;
        }
        if (!gathered.has(group)) gathered.set(group, []);
        gathered.get(group).push(part);
      }
    }
  }
  for (const [group, parts] of gathered) {
    const { members: _, ...shape } = group;
    result.push(mergeBlocks(parts, { ...shape, fixed: true }));
  }
  return result.sort((a, b) => byPlace(a.lines[0], b.lines[0]));
}

/** 기울거나 세워 쓴 글은 그 방향을 가로로 보는 좌표에서 줄을 읽는다 */
function turnedBlocks(chars, toPage) {
  const groups = new Map();
  for (const c of chars) {
    const angle = Math.round(c.rotation * 2) / 2;
    if (!groups.has(angle)) groups.set(angle, []);
    groups.get(angle).push(c);
  }
  const blocks = [];
  for (const [angle, group] of groups) {
    const radian = (angle * Math.PI) / 180;
    const turn = [Math.cos(radian), Math.sin(radian), -Math.sin(radian), Math.cos(radian), 0, 0];
    const back = invert(turn);
    const local = group.map((c) => {
      const [x, baseline] = apply(back, anchor(c), c.baseline);
      const box = boxOf(back, c);
      const across = Math.abs(box.x1 - box.x0);
      const width = c.naturalWidth ?? across;
      return {
        ...c,
        x,
        baseline,
        x0: x,
        x1: x + width,
        y0: baseline - c.size * 0.88,
        y1: baseline + c.size * 0.2,
        rotation: 0,
      };
    });
    const lines = readLines(local);
    for (const line of lines) {
      const paragraph = { ...layout([line]), auto: false, reason: "회전 글자" };
      blocks.push(makeBlock(paragraph, multiply(turn, toPage), { lines }));
    }
  }
  return blocks;
}

export function readBlocks(input, analysis, origin) {
  const frame = judgeMatrix(input, analysis, origin);
  const turned = new Set();
  const blocks = [];
  const { lines, width: pageWidth } = analysis;
  const around = { lines, pageWidth, shapesAt: shapeFinder(input) };
  for (const paragraph of analysis.paragraphs) {
    const chars = paragraph.lines.flatMap((l) => l.chars);
    if (chars.some((c) => Math.abs(c.rotation ?? 0) > 0.5)) {
      for (const c of chars) if (isInk(c)) turned.add(c);
      continue;
    }
    blocks.push(makeBlock(paragraph, frame, around));
  }
  return { frame, blocks: [...blocks, ...turnedBlocks(turned, frame)] };
}
