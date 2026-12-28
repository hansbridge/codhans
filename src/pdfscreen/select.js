// 코단스 — PDF 편집 화면의 선택: 고른 글·이미지·도형·주석의 테두리와 손잡이, 옮기기, 크기 바꾸기, 문단 너비 (2026-12-24)
import { el } from "../ui.js";
import { inside } from "./caret.js";
import { canWiden, dragWidth, setWidth, wrapBox } from "./textwidth.js";

const HANDLES = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
const MIN_SIZE = 6;
/** 이보다 적게 움직이면 누른 것으로 친다(px) */
const DRAG_START = 4;
/** 폭·높이를 바꿀 수 있는 주석. 형광펜과 메모는 옮기거나 지우기만 한다 */
const SIZABLE_NOTES = new Set(["freetext", "stamp", "square", "circle", "line", "ink"]);

export const union = (boxes) => {
  const x = Math.min(...boxes.map((box) => box.x));
  const y = Math.min(...boxes.map((box) => box.y));
  return {
    x,
    y,
    width: Math.max(...boxes.map((box) => box.x + box.width)) - x,
    height: Math.max(...boxes.map((box) => box.y + box.height)) - y,
  };
};

const overlaps = (a, b) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

const same = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

/** 고른 것은 { page, items: [{ type: "block" | "object" | "annotation", id, data }] } */
export function createSelection({ pdf, sheet, attempt, onChange }) {
  let now = null;
  const frame = el("div.pe-select");
  const handles = HANDLES.map((side) => el(`i.pe-handle.${side}`, { dataset: { side } }));
  frame.append(...handles);

  const only = (type) =>
    now?.items.length === 1 && now.items[0].type === type ? now.items[0] : null;
  /** 너비를 바꿀 수 있는 문단 하나만 골랐으면 그 문단 */
  const paragraph = () => {
    const block = only("block")?.data;
    return canWiden(block) ? block : null;
  };
  const box = () => (paragraph() ? wrapBox(paragraph()) : union(now.items.map(({ data }) => data)));

  function handleSet() {
    if (only("block")) return paragraph() ? ["e", "w"] : [];
    const note = only("annotation");
    if (note && !SIZABLE_NOTES.has(note.data.type)) return [];
    return now.items.some(({ type }) => type === "block") ? [] : HANDLES;
  }

  function draw() {
    if (!now) return frame.remove();
    const over = sheet.over(now.page);
    if (!over) return clear();
    if (frame.parentNode !== over) over.append(frame);
    sheet.place(frame, box());
    const shown = handleSet();
    for (const handle of handles) handle.hidden = !shown.includes(handle.dataset.side);
  }

  function set(page, items) {
    now = items.length ? { page, items } : null;
    draw();
    onChange();
  }

  function clear() {
    if (!now) return;
    now = null;
    frame.remove();
    onChange();
  }

  const KINDS = { block: "blocks", object: "objects", annotation: "annotations" };

  /** 명령 뒤에 같은 것을 다시 찾는다. 글은 id가 바뀌므로 있어야 할 자리로 찾는다 */
  async function follow(expected = (data) => data) {
    if (!now) return;
    const { page, items } = now;
    const found = [];
    for (const item of items) {
      const list = await sheet.load(page, KINDS[item.type]);
      const spot = expected(item.data);
      const kept =
        list.find(({ id }) => id === item.id) ||
        (item.type === "block" &&
          list
            .filter(({ text }) => text === item.data.text)
            .sort((a, b) => same(a, spot) - same(b, spot))[0]);
      if (kept) found.push({ type: item.type, id: kept.id, data: kept });
    }
    if (now?.items === items) set(page, found);
  }

  const ids = () => now.items.map(({ id }) => id);

  async function move(dx, dy, merge) {
    if (!now || (!dx && !dy)) return;
    const { page } = now;
    await attempt(() => pdf.move(page, ids(), dx, dy, merge ? { merge } : undefined));
    await follow((data) => ({ ...data, x: data.x + dx, y: data.y + dy }));
  }

  async function resize(to) {
    const { page } = now;
    await attempt(() => pdf.resize(page, ids(), box(), to));
    await follow();
  }

  async function widen(event) {
    const { page, items } = now;
    const block = paragraph();
    const onMove = (to) => sheet.place(frame, to);
    const to = await dragWidth(event, { sheet, page, block, onMove });
    if (now?.items !== items) return;
    if (to) {
      await attempt(() => setWidth(pdf, page, block, to));
      await follow((data) => ({ ...data, x: to.x }));
    }
    draw();
  }

  async function remove() {
    if (!now) return;
    const { page } = now;
    const gone = ids();
    clear();
    await attempt(() => pdf.remove(page, gone));
  }

  async function rotate(degrees) {
    const { page } = now;
    const { x, y, width, height } = box();
    await attempt(() => pdf.rotate(page, ids(), degrees, { x: x + width / 2, y: y + height / 2 }));
    await follow();
  }

  /* ── 끌기 ── */

  /** 옮기는 동안 보일 그림. 쪽을 다시 그리지 않고 지금 화면에서 오려 쓴다 */
  function ghostOf(page, area) {
    const canvas = sheet.canvas(page);
    const width = Math.max(1, Math.round((area.width * canvas.width) / sheet.page(page).width));
    const height = Math.max(1, Math.round((area.height * canvas.height) / sheet.page(page).height));
    const ghost = el("canvas.pe-ghost", { width, height });
    const k = canvas.width / sheet.page(page).width;
    ghost
      .getContext("2d")
      .drawImage(canvas, area.x * k, area.y * k, width, height, 0, 0, width, height);
    return ghost;
  }

  function resized(from, side, dx, dy, keepRatio) {
    let { x, y, width, height } = from;
    if (side.includes("e")) width += dx;
    if (side.includes("s")) height += dy;
    if (side.includes("w")) [x, width] = [x + dx, width - dx];
    if (side.includes("n")) [y, height] = [y + dy, height - dy];
    if (keepRatio && side.length === 2 && from.width && from.height) {
      const ratio = Math.max(width / from.width, height / from.height, 0.02);
      width = from.width * ratio;
      height = from.height * ratio;
      if (side.includes("w")) x = from.x + from.width - width;
      if (side.includes("n")) y = from.y + from.height - height;
    }
    width = Math.max(MIN_SIZE, width);
    height = Math.max(from.height < MIN_SIZE ? from.height : MIN_SIZE, height);
    return { x, y, width, height };
  }

  /** 고른 것 위에서 누르면 끌기를 시작하고, 움직이지 않고 떼면 onClick을 부른다 */
  function drag(event, { onClick = () => {} } = {}) {
    const side = event.target.dataset?.side || null;
    if (side && paragraph()) return widen(event);
    const { page } = now;
    const from = box();
    const origin = sheet.pointAt(event, page);
    const image =
      only("object")?.data.kind === "image" || only("annotation")?.data.type === "stamp";
    let to = null;
    let ghost = null;

    const onMove = (next) => {
      const far = Math.hypot(next.clientX - event.clientX, next.clientY - event.clientY);
      if (!to && far < DRAG_START) return;
      const point = sheet.pointAt(next, page);
      let dx = point.x - origin.x;
      let dy = point.y - origin.y;
      if (side) {
        to = resized(from, side, dx, dy, image !== next.shiftKey);
      } else {
        // Shift를 누르면 가로나 세로로만 움직인다
        if (next.shiftKey) Math.abs(dx) > Math.abs(dy) ? (dy = 0) : (dx = 0);
        to = { ...from, x: from.x + dx, y: from.y + dy };
      }
      if (!ghost) {
        ghost = ghostOf(page, from);
        sheet.over(page).append(ghost);
        document.body.classList.add("pe-dragging");
      }
      sheet.place(ghost, to);
      sheet.place(frame, to);
    };
    const finish = async (last) => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      document.body.classList.remove("pe-dragging");
      if (!to || last.type === "pointercancel") {
        ghost?.remove();
        draw();
        if (last.type !== "pointercancel") onClick(last);
        return;
      }
      if (side) await resize(to);
      else await move(to.x - from.x, to.y - from.y);
      ghost.remove();
      draw();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  }

  /** 빈 곳에서 끌어 상자에 닿은 것을 모두 고른다 */
  function marquee(event, start) {
    const node = el("div.pe-marquee");
    let area = null;
    const onMove = (next) => {
      const point = sheet.pointAt(next, start.page);
      area = {
        x: Math.min(start.x, point.x),
        y: Math.min(start.y, point.y),
        width: Math.abs(point.x - start.x),
        height: Math.abs(point.y - start.y),
      };
      if (!node.isConnected) sheet.over(start.page).append(node);
      sheet.place(node, area);
    };
    const finish = async () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      node.remove();
      if (!area || area.width + area.height < 3) return;
      const picked = [];
      for (const [type, kind] of Object.entries(KINDS)) {
        for (const data of await sheet.load(start.page, kind)) {
          // 종이 전체에 깔린 바탕은 상자로 고르지 않는다
          const { width, height } = sheet.page(start.page);
          const backdrop = data.width > width * 0.9 && data.height > height * 0.9;
          if (!backdrop && overlaps(data, area)) picked.push({ type, id: data.id, data });
        }
      }
      set(start.page, picked);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
  }

  return {
    set,
    clear,
    draw,
    box,
    only,
    follow,
    move,
    remove,
    rotate,
    drag,
    marquee,
    ids,
    has: (point) => Boolean(now) && point.page === now.page && inside(box(), point, 2),
    onHandle: (event) => Boolean(now) && event.target.classList?.contains("pe-handle"),
    toggle(page, item) {
      const items = now?.page === page ? now.items : [];
      const kept = items.filter(({ id }) => id !== item.id);
      set(page, kept.length < items.length ? kept : [...items, item]);
    },
    get current() {
      return now;
    },
  };
}
