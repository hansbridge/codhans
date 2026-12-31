// 코단스 — 대화 배치: 세션 여러 개를 좌우·상하로 나눠 보고, 끌어 놓아 자리를 바꾼다. 배치와 크기는 다음에 열 때 남는다 (2026-12-30)
import { dragChat } from "./chatdrag.js";
import { el, syncChildren } from "./ui.js";

/** 나눈 뒤에도 이 크기는 되어야 나눌 수 있다 */
const MIN_WIDTH = 340;
const MIN_HEIGHT = 260;
/** 칸 가장자리의 이만큼 안쪽에 놓으면 그쪽으로 나눈다 */
const EDGE = 0.27;
const SIDES = { left: "col", right: "col", top: "row", bottom: "row" };

const zone = el("div.drop-zone.cb-zone");

/**
 * 배치는 왼쪽부터 세로 줄들, 줄마다 위에서부터 대화 칸들이다: [{ grow, cells: [{ key, grow }] }].
 * makeView(): 대화 칸 하나(chatview.js), empty: 대화를 고르지 않았을 때 보일 것,
 * layout: 배치를 읽고 적는 곳, opened(key): 칸에 대화가 처음 놓일 때, changed(): 배치가 바뀌었을 때,
 * away()·detach(key): 창 밖으로 끌고 있을 때와 놓았을 때
 */
export function createBoard({
  makeView,
  chatFor,
  layout,
  empty,
  opened,
  focusChanged,
  changed = () => {},
  away,
  detach,
}) {
  let columns = (layout.load() || []).filter(({ cells }) => cells?.length);
  let focusKey = "";
  const views = new Map();
  /** 쓰지 않게 된 칸. 새 칸이 필요할 때 다시 쓴다 */
  const spare = [];
  const nodes = new WeakMap();
  const node = el("div.cb");

  const cells = () => columns.flatMap((column) => column.cells);
  const keys = () => cells().map(({ key }) => key);
  const cellOf = (key) => cells().find((cell) => cell.key === key);
  const save = () => {
    layout.save(columns);
    changed();
  };

  /* ── 그리기 ── */

  function newView() {
    const view = makeView();
    view.node.addEventListener("focusin", () => setFocus(view.chat.key));
    view.node.addEventListener("pointerdown", () => setFocus(view.chat.key), true);
    return view;
  }

  function viewOf(key) {
    if (!views.has(key)) {
      const view = spare.pop() || newView();
      views.set(key, view);
      opened(key);
      view.show(chatFor(key));
    }
    return views.get(key);
  }

  function setFocus(key) {
    if (key === focusKey) return;
    focusKey = key;
    paintFocus();
    focusChanged(key);
  }

  function paintFocus() {
    const many = views.size > 1;
    for (const [key, view] of views) {
      view.node.classList.toggle("focus", many && key === focusKey);
      view.node.classList.toggle("shown", key === focusKey);
    }
  }

  /** 앞뒤 칸의 크기를 나누는 막대 */
  function bar(before, after, direction) {
    const made = nodes.get(after)?.bar;
    if (made?.before === before) return made.node;
    const line = el(`div.cb-bar.${direction}`, {
      role: "separator",
      title: "드래그해 크기 조절 · 더블클릭하면 같은 크기로 정렬",
    });
    line.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      const [first, second] = [line.previousElementSibling, line.nextElementSibling];
      const isCol = direction === "col";
      const size = (item) => (isCol ? item.offsetWidth : item.offsetHeight);
      const min = isCol ? MIN_WIDTH : MIN_HEIGHT;
      const start = isCol ? event.clientX : event.clientY;
      const from = size(first);
      const total = from + size(second);
      const grow = before.grow + after.grow;
      line.setPointerCapture(event.pointerId);
      const move = (now) => {
        const wanted = from + (isCol ? now.clientX : now.clientY) - start;
        const next = Math.max(min, Math.min(total - min, wanted)) / total;
        before.grow = grow * next;
        after.grow = grow - before.grow;
        first.style.flexGrow = before.grow;
        second.style.flexGrow = after.grow;
      };
      line.addEventListener("pointermove", move);
      line.addEventListener(
        "lostpointercapture",
        () => {
          line.removeEventListener("pointermove", move);
          save();
        },
        { once: true },
      );
    });
    line.addEventListener("dblclick", () => {
      before.grow = after.grow = (before.grow + after.grow) / 2;
      update();
      save();
    });
    nodes.set(after, { ...nodes.get(after), bar: { node: line, before } });
    return line;
  }

  const withBars = (list, direction, draw) =>
    list.flatMap((item, index) => {
      const drawn = draw(item);
      drawn.style.flexGrow = item.grow;
      return index ? [bar(list[index - 1], item, direction), drawn] : [drawn];
    });

  function columnNode(column) {
    if (!nodes.get(column)?.box) nodes.set(column, { ...nodes.get(column), box: el("div.cb-col") });
    const { box } = nodes.get(column);
    syncChildren(
      box,
      withBars(column.cells, "row", (cell) => viewOf(cell.key).node),
    );
    return box;
  }

  /** 놓인 대화만 남기고 배치를 다시 맞춘다. 그대로인 칸은 건드리지 않는다 */
  function update() {
    const used = new Set(keys());
    for (const [key, view] of [...views]) {
      if (used.has(key)) continue;
      views.delete(key);
      spare.push(view);
    }
    if (!used.has(focusKey)) focusKey = keys()[0] || "";
    syncChildren(node, used.size ? withBars(columns, "col", columnNode) : [empty]);
    node.classList.toggle("many", used.size > 1);
    paintFocus();
  }

  /* ── 배치 바꾸기 ── */

  function take(key) {
    for (const column of columns) column.cells = column.cells.filter((cell) => cell.key !== key);
    columns = columns.filter((column) => column.cells.length);
  }

  /** 이미 놓여 있으면 그 칸으로 가고, 아니면 지금 보던 칸에서 연다 */
  function open(key) {
    if (!cellOf(key)) {
      const cell = cellOf(focusKey);
      if (cell) cell.key = key;
      else columns = [{ grow: 1, cells: [{ key, grow: 1 }] }];
    }
    focusKey = key;
    update();
    save();
    focusChanged(key);
  }

  /** target 칸의 side 쪽을 나눠 key를 놓는다 */
  function place(key, target, side) {
    if (key === target) return;
    if (!cellOf(target)) return open(key);
    if (side === "center") {
      take(key);
      cellOf(target).key = key;
    } else {
      take(key);
      const column = columns.find((item) => item.cells.some((cell) => cell.key === target));
      const list = SIDES[side] === "col" ? columns : column.cells;
      const near = SIDES[side] === "col" ? column : cellOf(target);
      const grow = (near.grow /= 2);
      const cell = { key, grow };
      const made = SIDES[side] === "col" ? { grow, cells: [{ key, grow: 1 }] } : cell;
      list.splice(list.indexOf(near) + (side === "right" || side === "bottom" ? 1 : 0), 0, made);
    }
    focusKey = key;
    update();
    save();
    focusChanged(key);
  }

  function close(key) {
    take(key);
    update();
    save();
    focusChanged(focusKey);
  }

  /** 새 Codex 대화처럼 첫 메시지 뒤에 키가 바뀐 대화 */
  function rekey(from, to) {
    const cell = cellOf(from);
    if (!cell) return;
    cell.key = to;
    if (views.has(from)) {
      views.set(to, views.get(from));
      views.delete(from);
    }
    if (focusKey === from) focusKey = to;
    save();
  }

  /* ── 끌어 놓기 ── */

  const fits = (rect, side) =>
    SIDES[side] === "col" ? rect.width / 2 >= MIN_WIDTH : rect.height / 2 >= MIN_HEIGHT;

  /** 커서 아래 칸과 놓일 쪽. 나눌 만큼 넓지 않으면 그 칸에서 연다 */
  function spotAt(key, x, y) {
    for (const [target, view] of views) {
      const rect = view.node.getBoundingClientRect();
      const inside = x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
      if (!inside) continue;
      if (target === key) return null;
      const near = {
        left: (x - rect.left) / rect.width,
        right: (rect.right - x) / rect.width,
        top: (y - rect.top) / rect.height,
        bottom: (rect.bottom - y) / rect.height,
      };
      const [side, share] = Object.entries(near)
        .filter(([name]) => fits(rect, name))
        .sort((a, b) => a[1] - b[1])[0] || ["center", 1];
      return { target, side: share < EDGE ? side : "center", rect };
    }
    const rect = node.getBoundingClientRect();
    const inside = x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;
    return inside && !views.size ? { target: "", side: "center", rect } : null;
  }

  function paintSpot(spot) {
    if (!spot) return zone.remove();
    const { side, rect } = spot;
    const half = { width: rect.width / 2, height: rect.height / 2 };
    const box = {
      left: side === "right" ? rect.left + half.width : rect.left,
      top: side === "bottom" ? rect.top + half.height : rect.top,
      width: SIDES[side] === "col" ? half.width : rect.width,
      height: SIDES[side] === "row" ? half.height : rect.height,
    };
    for (const [name, value] of Object.entries(box)) zone.style[name] = `${value}px`;
    document.body.append(zone);
  }

  /** key가 놓일 자리를 보인다. 좌표 없이 부르면 지운다 */
  const hoverAt = (x, y, key = "") => paintSpot(x === undefined ? null : spotAt(key, x, y));

  /** 다른 창에서 온 대화를 놓는다. 칸 밖이면 지금 보던 칸에서 연다 */
  function dropAt(key, x, y) {
    const spot = spotAt(key, x, y);
    spot ? place(key, spot.target, spot.side) : open(key);
  }

  const drag = (event, key, title) =>
    dragChat(event, title, {
      over: (x, y) => hoverAt(x, y, key),
      leave: () => hoverAt(),
      drop: (x, y) => spotAt(key, x, y) && dropAt(key, x, y),
      away,
      outside: () => detach(key),
    });

  return {
    node,
    open,
    place,
    close,
    rekey,
    drag,
    hoverAt,
    dropAt,
    update,
    keys,
    has: (key) => Boolean(cellOf(key)),
    get focusKey() {
      return focusKey;
    },
    focus: () => views.get(focusKey)?.focus(),
    /** 이 대화들을 보이는 칸만, 인자가 없으면 모두 갱신한다 */
    refresh(changed) {
      for (const view of views.values()) if (!changed || changed.has(view.chat)) view.update();
    },
    viewOf: (key) => views.get(key),
    /** 지금 칸의 오른쪽·아래로 나눌 자리가 있는가 */
    canSplit: (key, side) => {
      const rect = views.get(key)?.node.getBoundingClientRect();
      return Boolean(rect && fits(rect, side));
    },
  };
}
