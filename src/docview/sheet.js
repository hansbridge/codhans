import { readBook, letter, point } from "./sheetBook.js";
import {
  element,
  layout,
  inside,
  rectangle,
  summary,
  tsv,
  copyImage,
  painter,
} from "./sheetGrid.js";
import "./sheet.css";
import { prepareFonts } from "./fonts.js";

function button(label, action) {
  const node = element("button", "", label);
  node.type = "button";
  node.onclick = action;
  return node;
}

export async function openSheet(
  host,
  { bytes, signal, copy, notice, printLayout, writeImage, place, onPlace },
) {
  const { sheets, active, fontNames } = await readBook(bytes, signal);
  await prepareFonts(fontNames)?.catch(() => notice("나눔고딕 굵게 대체 표시"));
  signal?.throwIfAborted();
  const root = element("div", "dv-sheet");
  const bar = element("div", "dv-bar");
  const address = element("input", "dv-address");
  address.setAttribute("aria-label", "셀 주소");
  const formula = element("output", "dv-formula");
  const tools = button("표 도구 ▾", () => options(tools));
  const grid = element("div", "dv-grid");
  grid.tabIndex = 0;
  grid.setAttribute("role", "grid");
  grid.setAttribute("aria-readonly", "true");
  grid.setAttribute("aria-multiselectable", "true");
  const plane = element("div", "dv-plane");
  const bottom = element("div", "dv-sheet-bottom");
  const tabs = element("div", "dv-tabs"),
    stats = element("span", "dv-stats");
  const menu = element("div", "dv-sheet-menu");
  menu.hidden = true;
  bar.append(address, element("i", "", "fx"), formula, tools);
  if (printLayout) bar.append(button("인쇄 모양", printLayout));
  grid.append(plane);
  bottom.append(tabs, stats);
  root.append(bar, grid, bottom, menu);
  host.replaceChildren(root);

  let s,
    g,
    ranges,
    anchor,
    drag,
    timer,
    frame,
    request = 0;
  let zoom = 1,
    touch = false,
    add = false;
  const view = painter(grid, plane, filter);
  const paint = () => view.paint(s, g, ranges, touch);
  const locate = (r, c) => ({ r: g.y.ids.indexOf(r), c: g.x.ids.indexOf(c) });
  const current = () => ranges.at(-1);
  const send = (formulas = false) => copy(tsv(g, ranges, formulas));

  function update() {
    const { r, c, b, d } = current();
    const value = g.cell(r, c);
    address.value = letter(g.x.ids[c]) + g.y.ids[r];
    formula.textContent = value?.formula || value?.text || "";
    formula.title = formula.textContent;
    const merge = g.merge(r, c);
    stats.textContent =
      ranges.length === 1 && ((r === b && c === d) || (merge?.b === b && merge?.d === d))
        ? g.dataCount.toLocaleString("ko-KR") +
          "행　" +
          (s.filters.size ? "필터 " + s.filters.size + "개" : "필터 없음")
        : summary(g, ranges);
    stats.title = stats.textContent;
    paint();
  }
  function selectAll() {
    ranges = [g.full];
    anchor = { r: 0, c: 0 };
    update();
  }
  function focusCell(target, extend = false) {
    if (target.r < 0 || target.c < 0 || target.r > g.full.b || target.c > g.full.d) return;
    if (!extend) {
      ranges = [];
      anchor = target;
    } else ranges.pop();
    ranges.push(rectangle(g, anchor, target));
    function scroll(axis, index, size, offset) {
      const { start, pinned } = axis;
      const fixed = start[pinned] + 40 < size ? pinned : 0;
      if (index < fixed) return offset;
      const leading = start[index] - start[fixed],
        trailing = start[index + 1] - size;
      return Math.min(leading, Math.max(offset, trailing));
    }
    grid.scrollLeft = scroll(g.x, target.c, grid.clientWidth, grid.scrollLeft);
    grid.scrollTop = scroll(g.y, target.r, grid.clientHeight, grid.scrollTop);
    update();
  }
  function reset() {
    g = layout(s, zoom);
    if (!g.x.ids.length || !g.y.ids.length) throw new Error("표시할 셀 없음");
    view.reset(g);
    grid.scrollTo(0, 0);
    focusCell({ r: 0, c: 0 });
  }

  async function loadTab(index) {
    const tab = sheets[index];
    if (!tab.sheet) {
      tab.sheet = { ...(await tab.load()), filters: new Map() };
    }
    return tab.sheet;
  }

  async function activate(index) {
    const serial = ++request;
    const tab = sheets[index];
    await loadTab(index);
    if (serial !== request || signal?.aborted) return;
    if (s) s.position = { ranges, anchor, left: grid.scrollLeft, top: grid.scrollTop };
    s = tab.sheet;
    reset();
    if (s.position) {
      ({ ranges, anchor } = s.position);
      grid.scrollTo(s.position.left, s.position.top);
      update();
    }
    grid.setAttribute("aria-label", tab.name);
    onPlace?.(index + 1);
    for (const [i, node] of [...tabs.children].entries()) {
      node.setAttribute("aria-pressed", String(i === index));
      if (i === index) node.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function matches(cell, key) {
    return (
      cell && (cell.text.toLowerCase().includes(key) || cell.formula.toLowerCase().includes(key))
    );
  }

  // 전체 문서 찾기는 시트를 처음 검색할 때만 나머지 표를 읽는다.
  let search = 0,
    last = "",
    found = [],
    cursor = 0;
  async function findAll(term, step) {
    const key = term.toLowerCase();
    const id = ++search;
    if (!key) {
      last = "";
      found = [];
      return { index: 0, total: 0 };
    }
    if (last !== key) {
      const result = [];
      const first = sheets.findIndex((tab) => tab.sheet === s);
      for (let k = 0; k < sheets.length; k++) {
        const i = (first + k) % sheets.length;
        const tab = await loadTab(i);
        if (id !== search || signal.aborted) return;
        const model = tab === s ? g : layout(tab, zoom);
        model.y.ids.forEach((row, r) => {
          const cells = tab.rows[row];
          if (!cells) return;
          cells.forEach((cell, col) => {
            if (matches(cell, key)) {
              const c = model.x.ids.indexOf(col);
              if (c >= 0) result.push({ i, r, c });
            }
          });
        });
      }
      last = key;
      found = result;
      cursor = step < 0 ? found.length - 1 : 0;
    } else if (found.length) cursor = (cursor + step + found.length) % found.length;
    if (found.length) {
      const hit = found[cursor];
      if (sheets[hit.i].sheet !== s) await activate(hit.i);
      if (id === search && !signal.aborted) focusCell(hit);
    }
    return { index: found.length ? cursor + 1 : 0, total: found.length };
  }

  // 표 도구와 열별 보기 설정
  function dismiss() {
    menu.hidden = true;
    menu.replaceChildren();
  }
  function popup(target, ...items) {
    menu.replaceChildren(...items);
    menu.hidden = false;
    const area = root.getBoundingClientRect(),
      box = target.getBoundingClientRect?.() ?? target;
    const left = Math.max(0, Math.min(box.left - area.left, area.width - menu.offsetWidth));
    const top = Math.max(0, Math.min(box.bottom - area.top, area.height - menu.offsetHeight));
    menu.style.left = left + "px";
    menu.style.top = top + "px";
  }
  function item(name, handler) {
    return button(name, () => {
      dismiss();
      grid.focus({ preventScroll: true });
      handler();
    });
  }
  function filter(col, target) {
    const value = element("input", "");
    value.type = "search";
    value.placeholder = "포함할 값";
    value.setAttribute("aria-label", letter(col) + "열 필터");
    value.value = s.filters.get(col) || "";
    const setting = (dir) => {
      if (value.value) s.filters.set(col, value.value.toLowerCase());
      else s.filters.delete(col);
      if (dir !== undefined) s.sort = dir ? { dir, col } : null;
      last = "";
      reset();
    };
    value.onkeydown = (e) => {
      if (e.key === "Enter") {
        dismiss();
        setting();
        grid.focus();
      }
      if (e.key === "Escape") dismiss();
      e.stopPropagation();
    };
    popup(
      target,
      element(
        "strong",
        "",
        letter(col) + "열 · " + (s.rows[s.header]?.[col]?.text || "필터 및 정렬"),
      ),
      value,
      item("필터 적용", () => setting()),
      item("오름차순", () => setting(1)),
      item("내림차순", () => setting(-1)),
      item("필터와 정렬 해제", () => {
        last = "";
        s.filters.clear();
        s.sort = null;
        reset();
      }),
    );
    value.focus();
  }
  function options(target) {
    const { r, c } = current(),
      row = g.y.ids[r],
      col = g.x.ids[c];
    function freeze(y, x) {
      s.freezeRow = y;
      s.freezeCol = x;
      g = layout(s, zoom, g);
      grid.scrollTo(0, 0);
      update();
    }
    popup(
      target,
      item("복사", () => send()),
      item("수식으로 복사", () => send(true)),
      item("그림으로 복사", () =>
        copyImage(s, g, ranges, writeImage)
          .then(() => notice("그림 복사 완료"))
          .catch(() => notice("그림 복사 실패 · 선택 범위와 클립보드 권한 확인")),
      ),
      item("모두 선택", selectAll),
      item(add ? "다중 선택 해제" : "다중 선택", () => {
        add = !add;
        tools.textContent = add ? "다중 선택 ▾" : "표 도구 ▾";
      }),
      item("필터 및 정렬", () => filter(col, tools)),
      item("첫 행 고정", () => freeze(1, 0)),
      item("첫 열 고정", () => freeze(0, 1)),
      item("선택한 셀 위·왼쪽 고정", () => freeze(row - 1, col - 1)),
      item("틀 고정 해제", () => freeze(0, 0)),
    );
  }

  // 마우스 끌기·터치 선택 손잡이
  function cellAt(node) {
    const cell = node?.closest(".dv-cell");
    if (!cell || !plane.contains(cell)) return null;
    return { r: +cell.dataset.i, c: +cell.dataset.j };
  }
  function begin(e, cell) {
    if (!cell) return;
    grid.focus({ preventScroll: true });
    if (e.shiftKey) ranges.pop();
    else {
      anchor = cell;
      if (!e.ctrlKey && !e.metaKey && !add) ranges = [];
    }
    ranges.push(rectangle(g, anchor, cell));
    update();
  }
  function stop() {
    clearTimeout(timer);
    cancelAnimationFrame(drag?.scroll);
    if (drag?.active) update();
    drag = null;
  }
  grid.onpointerdown = (e) => {
    if (!e.isPrimary) {
      stop();
      return;
    }
    if (e.button !== 0 || e.target.closest("button")) return;
    dismiss();
    touch = e.pointerType === "touch";
    const cell = cellAt(e.target);
    const grip = e.target.closest(".dv-grip");
    if (!cell && !grip) return;
    drag = { id: e.pointerId, x: e.clientX, y: e.clientY, cell, active: !touch || !!grip };
    grid.setPointerCapture(e.pointerId);
    if (grip) {
      const { r, c, b, d } = current();
      anchor = grip.classList.contains("start") ? { r: b, c: d } : { r, c };
    } else if (!touch) begin(e, cell);
    else
      timer = setTimeout(() => {
        if (!drag) return;
        drag.active = true;
        begin(e, cell);
      }, 430);
  };
  grid.onpointermove = (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    if (!drag.active) {
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 8) stop();
      return;
    }
    cancelAnimationFrame(drag.scroll);
    extendTo(e.clientX, e.clientY);
  };
  function extendTo(clientX, clientY) {
    const bounds = grid.getBoundingClientRect();
    const x = Math.max(bounds.left + 2, Math.min(clientX, bounds.right - 18));
    const y = Math.max(bounds.top + 2, Math.min(clientY, bounds.bottom - 18));
    const cell = cellAt(root.getRootNode().elementFromPoint(x, y));
    if (cell) {
      ranges[ranges.length - 1] = rectangle(g, anchor, cell);
      paint();
    }
    const speed = (delta) => Math.sign(delta) * Math.min(40, Math.abs(delta));
    const oldX = grid.scrollLeft,
      oldY = grid.scrollTop;
    grid.scrollBy(speed(clientX - x), speed(clientY - y));
    if (oldX !== grid.scrollLeft || oldY !== grid.scrollTop)
      drag.scroll = requestAnimationFrame(() => extendTo(clientX, clientY));
  }
  grid.onpointerup = (e) => {
    if (drag?.id !== e.pointerId) return;
    if (!drag.active) begin(e, drag.cell);
    stop();
  };
  grid.onpointercancel = stop;
  grid.onlostpointercapture = stop;
  grid.oncontextmenu = (e) => {
    e.preventDefault();
    const cell = cellAt(e.target);
    if (cell && !ranges.some((a) => inside(a, cell.r, cell.c))) begin(e, cell);
    if (!touch) options({ left: e.clientX, bottom: e.clientY });
  };
  grid.onkeydown = (e) => {
    const direction = {
      ArrowLeft: [0, -1],
      ArrowRight: [0, 1],
      ArrowUp: [-1, 0],
      ArrowDown: [1, 0],
    }[e.key];
    if (e.key === "Escape") {
      dismiss();
      return;
    }
    if (!direction) return;
    e.preventDefault();
    e.stopPropagation();
    const [dy, dx] = direction;
    let rect = current();
    if (e.shiftKey) {
      const r = rect.r === anchor.r ? rect.b : rect.r;
      const c = rect.c === anchor.c ? rect.d : rect.c;
      rect = g.merge(r, c) ?? { r, c, b: r, d: c };
    }
    const r = dy > 0 ? rect.b + 1 : dy < 0 ? rect.r - 1 : rect.r;
    const c = dx > 0 ? rect.d + 1 : dx < 0 ? rect.c - 1 : rect.c;
    focusCell({ r, c }, e.shiftKey);
  };
  address.onfocus = () => address.select();
  address.onkeydown = (e) => {
    if (e.key === "Enter") {
      const dest = point(address.value.trim().toUpperCase());
      const target = dest && locate(dest.r, dest.c);
      if (target && target.r >= 0 && target.c >= 0) focusCell(target);
      else notice("현재 표에 없는 셀 주소");
      grid.focus();
    } else if (e.key === "Escape") grid.focus();
    e.stopPropagation();
  };
  address.onblur = update;
  document.addEventListener(
    "pointerdown",
    (e) => {
      if (!menu.hidden && !e.composedPath().includes(menu)) dismiss();
    },
    { signal, capture: true },
  );

  for (const [i, tab] of sheets.entries()) {
    tabs.append(button(tab.name, () => activate(i).catch(() => notice("시트를 열 수 없습니다."))));
  }
  await activate(sheets[place - 1] ? place - 1 : active);
  signal?.throwIfAborted();
  const refresh = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      paint();
    });
  };
  const resize = new ResizeObserver(refresh);
  resize.observe(grid);
  grid.addEventListener("scroll", refresh, { passive: true, signal });
  signal?.addEventListener(
    "abort",
    () => {
      resize.disconnect();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(drag?.scroll);
      clearTimeout(timer);
    },
    { once: true },
  );
  return {
    selectAll,
    findAll,
    copy: send,
    text: () => tsv(g, [g.full], false),
    zoom(value, x = grid.clientWidth / 2, y = grid.clientHeight / 2) {
      const ratio = value / zoom;
      const left = grid.scrollLeft * ratio + (x - g.x.start[0]) * (ratio - 1);
      const top = grid.scrollTop * ratio + (y - bar.offsetHeight - g.y.start[0]) * (ratio - 1);
      zoom = value;
      g = layout(s, zoom, g);
      view.reset(g);
      grid.scrollTo(left, top);
      paint();
    },
  };
}
