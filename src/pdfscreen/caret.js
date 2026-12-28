// 코단스 — PDF 본문 글자를 그 자리에서 고치기: 커서·선택 영역·한글 조합. 글 모양은 엔진이 그린 쪽을 그대로 보인다 (2026-12-24)
import { el } from "../ui.js";
import { canWiden, dragWidth, setWidth, widthHandles, wrapBox } from "./textwidth.js";

/** 이만큼 쉬었다 치면 실행 취소가 새로 나뉜다 */
const TYPING_BREAK_MS = 1200;
const LINE_KEYS = { ArrowUp: -1, ArrowDown: 1 };

/* 엔진은 글자를 유니코드 문자 단위로, 입력 칸은 UTF-16 단위로 센다 */
const toPoints = (text, units) => Array.from(text.slice(0, units)).length;
const toUnits = (text, points) => Array.from(text).slice(0, points).join("").length;

const center = ({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 });
const inside = ({ x, y, width, height }, point, pad = 0) =>
  point.x >= x - pad &&
  point.x <= x + width + pad &&
  point.y >= y - pad &&
  point.y <= y + height + pad;

/** 기울거나 세운 줄도 글줄 방향의 좌표(along, across)로 다룬다 */
function lineFrame(line, angle) {
  const turn = (angle * Math.PI) / 180;
  const [c, s] = [Math.cos(turn), Math.sin(turn)];
  const length = line.edges.at(-1);
  const thick =
    Math.abs(s) < 0.02
      ? line.height
      : Math.max(4, (line.width - Math.abs(c) * length) / Math.abs(s));
  const middle = center(line);
  const start = {
    x: middle.x - (c * length) / 2 + (s * thick) / 2,
    y: middle.y - (s * length) / 2 - (c * thick) / 2,
  };
  const toLine = ({ x, y }) => ({
    along: (x - start.x) * c + (y - start.y) * s,
    across: -(x - start.x) * s + (y - start.y) * c,
  });
  return { start, thick, length, toLine };
}

const nearestEdge = (edges, along) =>
  edges.reduce(
    (best, edge, index) => (Math.abs(edge - along) < Math.abs(edges[best] - along) ? index : best),
    0,
  );

function offsetAt(block, point) {
  let best = null;
  for (const line of block.lines) {
    const { thick, length, toLine } = lineFrame(line, block.angle);
    const { along, across } = toLine(point);
    const off = Math.max(0, -across, across - thick) * 4 + Math.max(0, -along, along - length);
    if (!best || off < best.off) best = { off, line, along };
  }
  return best.line.start + nearestEdge(best.line.edges, best.along);
}

const lineAt = (block, offset) =>
  Math.max(
    0,
    block.lines.findLastIndex((line) => line.start <= offset),
  );

const edgeAt = (line, offset) =>
  line.edges[Math.max(0, Math.min(line.edges.length - 1, offset - line.start))];

/** 글자 순번 from~to를 줄마다 감싼 상자. angle은 글줄이 기운 각도 */
export function rangeBoxes(block, from, to) {
  const turn = (block.angle * Math.PI) / 180;
  return block.lines
    .filter((line) => line.start < to && line.start + line.edges.length - 1 > from)
    .map((line) => {
      const { start, thick } = lineFrame(line, block.angle);
      const left = edgeAt(line, from);
      return {
        x: start.x + Math.cos(turn) * left,
        y: start.y + Math.sin(turn) * left,
        width: Math.max(1, edgeAt(line, to) - left),
        height: thick,
        angle: block.angle,
      };
    });
}

/** 줄 상자를 칠한 조각들 */
export const shadeNodes = (sheet, boxes, look = "") =>
  boxes.map((box) =>
    sheet.place(el(`div.pe-shade${look}`, { style: `rotate:${box.angle || 0}deg` }), box),
  );

/**
 * onState는 커서나 글의 모양이 바뀔 때, onSubstitute(글꼴 이름과 문서에 없던 글자)와 onOverlap(겹침)은 고친 결과를 알릴 때 부른다.
 * attempt(일)는 실패를 사용자에게 알리고 undefined를 돌려주는 함수다
 */
export function createCaret({ pdf, sheet, attempt, onState, onSubstitute, onOverlap }) {
  let now = null;
  let wanted = null;
  let working = null;
  let serial = 0;
  let typedAt = 0;
  let composing = false;

  const input = el("textarea.pe-input", {
    spellcheck: false,
    autocomplete: "off",
    autocapitalize: "off",
    "aria-label": "본문 글자",
  });
  const mark = el("div.pe-caret");
  const handles = widthHandles();
  const frame = el("div.pe-editing", {}, handles);
  const shades = el("div.pe-shades");

  /* ── 선택 범위 ── */

  const text = () => input.value;
  const range = () => [
    toPoints(text(), input.selectionStart),
    toPoints(text(), input.selectionEnd),
  ];
  const isBackward = () => input.selectionDirection === "backward";
  const head = () => range()[isBackward() ? 0 : 1];
  const anchor = () => range()[isBackward() ? 1 : 0];

  function select(from, to = from) {
    const [start, end] = [Math.min(from, to), Math.max(from, to)];
    const direction = to < from ? "backward" : "forward";
    input.setSelectionRange(toUnits(text(), start), toUnits(text(), end), direction);
    draw();
  }

  /* ── 그리기 ── */

  function caretBox() {
    const { block, blank } = now;
    if (!block) return { x: blank.x, y: blank.y, height: blank.size * 1.25, angle: 0 };
    const at = Math.min(head(), Array.from(block.text).length);
    const line = block.lines[lineAt(block, at)];
    const { start, thick } = lineFrame(line, block.angle);
    const turn = (block.angle * Math.PI) / 180;
    const along = edgeAt(line, at);
    return {
      x: start.x + Math.cos(turn) * along,
      y: start.y + Math.sin(turn) * along,
      height: thick,
      angle: block.angle,
    };
  }

  function draw() {
    if (!now) return;
    const { block, page } = now;
    const over = sheet.over(page);
    if (!over) return close();
    if (!over.contains(input)) over.append(frame, shades, mark, input);
    const box = caretBox();
    sheet.place(mark, { x: box.x, y: box.y, height: box.height });
    mark.style.rotate = `${box.angle}deg`;
    sheet.place(input, { x: box.x, y: box.y, height: box.height });
    frame.hidden = !block;
    if (block) sheet.place(frame, padded(canWiden(block) ? wrapBox(block) : block));
    for (const handle of handles) handle.hidden = !canWiden(block);
    const [from, to] = range();
    const boxes = block && from < to ? rangeBoxes(block, from, to) : [];
    shades.replaceChildren(...shadeNodes(sheet, boxes));
    // 커서를 옮긴 직후에는 깜빡이지 않고 보이게 처음부터 다시 돈다
    mark.style.animation = "none";
    void mark.offsetWidth;
    mark.style.animation = "";
    onState();
  }

  const padded = ({ x, y, width, height }) => ({
    x: x - 2,
    y: y - 2,
    width: width + 4,
    height: height + 4,
  });

  function follow() {
    if (now) sheet.reveal(now.page, { ...caretBox(), width: 1 });
  }

  /* ── 고치기: 엔진이 바쁜 동안 친 글자는 마지막 것만 보낸다 ── */

  const groupKey = () => {
    const idle = performance.now() - typedAt > TYPING_BREAK_MS;
    typedAt = performance.now();
    if (idle || !now.group) {
      const { page, block } = now;
      now.group = { key: `type-${++serial}`, id: block?.id ?? null };
      now.redo = block && ((fit) => pdf.editText(page, block.id, { text: text(), fit }));
    }
    return now.group.key;
  };

  async function settle(result) {
    if (!now || !result) return;
    const blocks = await sheet.load(now.page, "blocks");
    now.block = blocks.find(({ id }) => id === result.block) || null;
    if (result.substitutes?.length) onSubstitute(result);
    now.overlap = now.block && result.overlap;
    onOverlap(now.overlap);
    draw();
    follow();
  }

  async function send(next) {
    const { page, block, blank, fit } = now;
    if (blank) {
      if (!next) return;
      const merge = groupKey();
      const made = blank.cell
        ? await attempt(() => pdf.setCell(page, { ...blank.cell, text: next, merge }))
        : await attempt(() => pdf.addText(page, { ...blank, text: next, merge }));
      if (!made?.block) return;
      now.blank = null;
      return settle(made);
    }
    if (!block || next === block.text) return draw();
    const merge = groupKey();
    const result = await attempt(() => pdf.editText(page, block.id, { text: next, merge, fit }));
    if (!now) return;
    if (!result) {
      // 넣을 수 없는 글자였다. 쪽에 있는 글로 되돌린다. 한글 조합 중에 되돌리면 자판의 조합이 깨진다
      if (composing) return;
      input.value = now.block?.text || "";
      return draw();
    }
    // 모두 지웠다. 같은 자리·모양으로 이어 쓸 수 있게 둔다
    if (!result.block) {
      const { x, y, size, color, font, bold, align, wrap, kind } = block;
      now.blank = { x, y, size, color, font, bold, align };
      if (kind === "paragraph") now.blank.width = wrap;
    }
    await settle(result);
  }

  function push() {
    wanted = text();
    working ||= (async () => {
      while (wanted !== null && now) {
        const next = wanted;
        wanted = null;
        await send(next);
      }
    })().finally(() => (working = null));
    return working;
  }

  /** 치던 것이 쪽에 모두 반영될 때까지 기다린다 */
  async function flush() {
    while (working) await working;
  }

  /** 글 모양·정렬·폭. 고른 글자가 있으면 그 부분만 바꾼다 */
  async function change(patch, { merge } = {}) {
    await flush();
    if (!now) return;
    if (now.blank) {
      Object.assign(now.blank, patch.style, patch.align && { align: patch.align });
      return draw();
    }
    const [from, to] = range();
    const part = patch.style && from < to ? { range: [from, to] } : {};
    const { page, block, fit } = now;
    now.group = null;
    now.redo = (how) => pdf.editText(page, block.id, { ...patch, ...part, fit: how });
    const result = await attempt(() =>
      pdf.editText(page, block.id, { ...patch, ...part, merge, fit }),
    );
    await settle(result);
    select(from, to);
  }

  /** 양옆 손잡이를 끌어 줄이 나뉘는 너비를 바꾼다 */
  async function widen(event) {
    const { page, block: shown } = now;
    const onMove = (to) => sheet.place(frame, padded(to));
    const to = await dragWidth(event, { sheet, page, block: shown, onMove });
    await flush();
    if (!now?.block || !to) return draw();
    const { block } = now;
    const run = (fit) => setWidth(pdf, page, block, to, { fit });
    const keep = range();
    now.group = null;
    now.redo = run;
    await settle(await attempt(() => run()));
    if (now) select(...keep);
  }

  /** 겹친 글을 정리한다. how는 push(아래 내용 이동)나 shrink(글자 축소) */
  async function resolveOverlap(how) {
    await flush();
    if (!now?.overlap || !now.redo) return;
    const keep = range();
    const { redo } = now;
    await attempt(() => pdf.undo());
    const result = await attempt(() => redo(how));
    if (!now) return;
    if (!result) {
      // 옮길 자리가 없다. 겹친 채로 되돌리고 다른 방법을 고르게 둔다
      await attempt(() => pdf.redo());
      return onOverlap(now?.overlap);
    }
    now.fit = how;
    now.group = null;
    await settle(result);
    select(...keep);
  }

  /** 실행 취소·다시 실행 뒤, 고치던 글을 다시 찾아 이어 고친다 */
  async function relocate() {
    if (!now) return;
    const { page, block, group } = now;
    const blocks = await sheet.load(page, "blocks").catch(() => []);
    if (!now) return;
    const spot = block && { x: block.lines[0].x + 1, y: center(block.lines[0]).y };
    const found =
      blocks.find(({ id }) => id === block?.id) ||
      blocks.find(({ id }) => id === group?.id) ||
      (spot && blocks.find((item) => inside(item, spot, 1)));
    if (!found) return close();
    const at = head();
    Object.assign(now, { block: found, blank: null, group: null, redo: null, overlap: null });
    input.value = found.text;
    select(Math.min(at, Array.from(found.text).length));
    onOverlap(null);
  }

  /* ── 열고 닫기 ── */

  async function begin(state) {
    await flush();
    close();
    now = { group: null, redo: null, fit: undefined, overlap: null, ...state };
    typedAt = 0;
    input.value = now.block?.text || "";
    draw();
    input.focus({ preventScroll: true });
  }

  /** where는 누른 자리 { x, y }, 글자 범위 [시작, 끝], 없으면 글 끝 */
  async function open(page, block, where) {
    await begin({ page, block, blank: null });
    const length = Array.from(block.text).length;
    if (Array.isArray(where)) select(...where);
    else select(where ? offsetAt(block, where) : length);
    follow();
  }

  /** 빈 자리나 빈 칸(cell)에 새로 쓴다. 한 글자라도 쳐야 쪽에 들어간다 */
  const start = (page, blank) =>
    begin({ page, block: null, blank: { size: 11, color: [0, 0, 0, 255], ...blank } });

  function close() {
    if (!now) return;
    now = null;
    wanted = null;
    composing = false;
    for (const node of [frame, shades, mark, input]) node.remove();
    onOverlap(null);
    onState();
  }

  /* ── 키와 마우스 ── */

  function moveLine(step, extend) {
    const { block } = now;
    if (!block) return;
    const index = lineAt(block, head());
    const target = block.lines[index + step];
    const along = edgeAt(block.lines[index], head());
    const next = target
      ? target.start + nearestEdge(target.edges, along)
      : step < 0
        ? 0
        : Array.from(text()).length;
    select(extend ? anchor() : next, next);
    follow();
  }

  function moveEdge(toEnd, extend) {
    const { block } = now;
    if (!block) return;
    const index = lineAt(block, head());
    const line = block.lines[index];
    const last = index === block.lines.length - 1;
    const end = line.start + line.edges.length - 1;
    // 이어지는 줄의 끝 자리는 다음 줄 처음과 같은 순번이라 한 글자 앞에 둔다
    const next = !toEnd ? line.start : last ? end : Math.min(end, block.lines[index + 1].start - 1);
    select(extend ? anchor() : next, next);
  }

  input.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const { key, shiftKey, ctrlKey } = event;
    if (key in LINE_KEYS) moveLine(LINE_KEYS[key], shiftKey);
    else if ((key === "Home" || key === "End") && !ctrlKey) moveEdge(key === "End", shiftKey);
    else {
      requestAnimationFrame(() => now && draw());
      return;
    }
    event.preventDefault();
  });
  input.addEventListener("input", () => now && push());
  input.addEventListener("compositionstart", () => (composing = true));
  input.addEventListener("compositionend", () => {
    composing = false;
    if (now) push();
  });
  input.addEventListener("focus", () => mark.classList.remove("off"));
  input.addEventListener("blur", () => mark.classList.add("off"));

  function word(offset) {
    const chars = Array.from(text());
    const isWord = (char) => /[\p{L}\p{N}_]/u.test(char || "");
    if (!isWord(chars[offset]) && !isWord(chars[offset - 1])) return [offset, offset];
    let [from, to] = [offset, offset];
    while (isWord(chars[from - 1])) from--;
    while (isWord(chars[to])) to++;
    return [from, to];
  }

  /** 고치는 글 안을 누르면 true. 끌면 글자를 고른다 */
  function press(event, point) {
    if (!now?.block || point.page !== now.page || !inside(now.block, point, 3)) return false;
    event.preventDefault();
    input.focus({ preventScroll: true });
    const from = offsetAt(now.block, point);
    if (event.detail === 2) select(...word(from));
    else if (event.detail > 2) select(0, Array.from(text()).length);
    else select(event.shiftKey ? anchor() : from, from);
    if (event.pointerType === "touch") return true;
    const base = anchor();
    const move = (next) => {
      const at = now?.block && sheet.pointAt(next, now.page);
      if (at) select(base, offsetAt(now.block, at));
    };
    const stop = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", stop);
    };
    if (event.detail < 2) {
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", stop);
    }
    return true;
  }

  return {
    open,
    start,
    close,
    press,
    follow,
    change,
    flush,
    draw,
    relocate,
    resolveOverlap,
    widen,
    onHandle: (event) => Boolean(now?.block) && handles.includes(event.target),
    range,
    select,
    refocus: () => now && input.focus({ preventScroll: true }),
    selectWord: (point) => now?.block && select(...word(offsetAt(now.block, point))),
    selectAll: () => now && select(0, Array.from(text()).length),
    get active() {
      return now;
    },
  };
}

export { inside, offsetAt };
