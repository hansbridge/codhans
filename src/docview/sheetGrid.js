import { letter } from "./sheetBook.js";

export function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

const collator = new Intl.Collator("ko", { numeric: true });
const number = new Intl.NumberFormat("ko-KR", { maximumFractionDigits: 10 });

function axis(ids, size, header, freeze, zoom) {
  const start = new Float64Array(ids.length + 1);
  start[0] = header;
  let offset = header;
  let pinned = 0;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    offset += size(id) * zoom;
    start[i + 1] = Math.round(offset);
    if (id <= freeze) pinned = i + 1;
  }
  return { ids, start, pinned };
}

// 정렬·필터는 보기 좌표만 바꾼다. 원래 행 번호와 수식은 그대로 유지한다.
export function layout(s, zoom, base) {
  if (base) {
    const x = axis(base.x.ids, (c) => s.widths[c] ?? s.width, 44, s.freezeCol, zoom);
    const y = axis(base.y.ids, (r) => s.heights[r] ?? s.height, 24, s.freezeRow, zoom);
    return { ...base, x, y, zoom };
  }
  const columns = [],
    rows = [],
    data = [],
    tail = [];
  for (let c = 1; c <= s.lastCol; c++) if (s.widths[c] !== 0) columns.push(c);
  for (let r = 1; r <= s.lastRow; r++) {
    if (s.heights[r] === 0) continue;
    if (r <= s.header) rows.push(r);
    else if (r > s.end) tail.push(r);
    else {
      let pass = true;
      for (const [col, term] of s.filters) {
        if (!(s.rows[r]?.[col]?.text ?? "").toLowerCase().includes(term)) {
          pass = false;
          break;
        }
      }
      if (pass) data.push(r);
    }
  }
  if (s.sort) {
    const { col, dir } = s.sort;
    data.sort((a, b) => {
      const x = s.rows[a]?.[col],
        y = s.rows[b]?.[col];
      if (!x?.text || !y?.text) return Number(!x?.text) - Number(!y?.text);
      return (
        dir *
        (x.number != null && y.number != null
          ? x.number - y.number
          : collator.compare(x.text, y.text))
      );
    });
  }
  const order = rows.concat(data, tail);
  const x = axis(columns, (c) => s.widths[c] ?? s.width, 44, s.freezeCol, zoom);
  const y = axis(order, (r) => s.heights[r] ?? s.height, 24, s.freezeRow, zoom);
  const merged = new Map();
  if (s.merges.length) {
    const indices = new Map(order.map((r, i) => [r, i]));
    for (const m of s.merges) {
      const r = indices.get(m.r),
        c = columns.indexOf(m.c);
      if (r == null || c < 0) continue;
      let b = r,
        d = c;
      while (order[b + 1] === order[b] + 1 && order[b + 1] <= m.b) b++;
      while (columns[d + 1] <= m.d) d++;
      const rect = { r, c, b, d };
      for (let i = r; i <= b; i++) {
        if (!merged.has(i)) merged.set(i, []);
        merged.get(i).push(rect);
      }
    }
  }
  return {
    x,
    y,
    zoom,
    dataCount: data.length,
    merged,
    cell: (r, c) => s.rows[order[r]]?.[columns[c]],
    merge: (r, c) => merged.get(r)?.find((m) => c >= m.c && c <= m.d),
    full: { r: 0, c: 0, b: order.length - 1, d: columns.length - 1 },
  };
}

export function inside({ r, c, b, d }, i, j) {
  return i >= r && i <= b && j >= c && j <= d;
}

export function rectangle(g, anchor, end) {
  let r = Math.min(anchor.r, end.r),
    b = Math.max(anchor.r, end.r);
  let c = Math.min(anchor.c, end.c),
    d = Math.max(anchor.c, end.c);
  if (anchor.r < 0) {
    r = 0;
    b = g.full.b;
  }
  if (anchor.c < 0) {
    c = 0;
    d = g.full.d;
  }
  if (r < 0) r = 0;
  if (c < 0) c = 0;
  // 열·행 전체 선택은 제목의 병합 범위 때문에 옆 열이나 위 행으로 확장되지 않는다.
  if (anchor.r < 0 || anchor.c < 0 || !g.merged.size) return { r, c, b, d };
  let changed;
  do {
    changed = false;
    for (let i = r; i <= b; i++) {
      const list = g.merged.get(i);
      if (!list) continue;
      for (const m of list) {
        if (m.d < c || m.c > d || (m.r >= r && m.b <= b && m.c >= c && m.d <= d)) continue;
        r = Math.min(r, m.r);
        c = Math.min(c, m.c);
        b = Math.max(b, m.b);
        d = Math.max(d, m.d);
        changed = true;
      }
    }
  } while (changed);
  return { r, c, b, d };
}

export function summary(g, ranges) {
  let count = 0,
    sum = 0,
    n = 0;
  for (let k = 0; k < ranges.length; k++) {
    const { r, c, b, d } = ranges[k];
    const previous = ranges.slice(0, k);
    for (let i = r; i <= b; i++) {
      for (let j = c; j <= d; j++) {
        if (k && previous.some((rect) => inside(rect, i, j))) continue;
        count++;
        const value = g.cell(i, j)?.number;
        if (value == null) continue;
        sum += value;
        n++;
      }
    }
  }
  const label = "선택 " + number.format(count) + "셀";
  return n ? label + "　평균 " + number.format(sum / n) + "　합계 " + number.format(sum) : label;
}

function groups(ranges) {
  const blocks = [];
  for (const rect of ranges) {
    let block = blocks.find((group) => group.r === rect.r && group.b === rect.b);
    if (!block) {
      block = { r: rect.r, b: rect.b, cols: new Set() };
      blocks.push(block);
    }
    for (let j = rect.c; j <= rect.d; j++) block.cols.add(j);
  }
  return blocks;
}

export function tsv(g, ranges, formula) {
  const lines = [];
  for (const { r, b, cols } of groups(ranges)) {
    for (let i = r; i <= b; i++) {
      const values = [];
      for (const j of cols) {
        const cell = g.cell(i, j);
        const value = (formula && cell?.formula) || cell?.text || "";
        values.push(/[\t\r\n"]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value);
      }
      lines.push(values.join("\t"));
    }
  }
  return lines.join("\n");
}

export async function copyImage(s, g, ranges, writeImage) {
  const blocks = groups(ranges);
  const width = (j) => g.x.start[j + 1] - g.x.start[j],
    height = (i) => g.y.start[i + 1] - g.y.start[i];
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(...blocks.map((b) => [...b.cols].reduce((n, j) => n + width(j), 0)));
  canvas.height = blocks.reduce((n, { r, b }) => n + g.y.start[b + 1] - g.y.start[r], 0);
  const ctx = canvas.getContext("2d");
  ctx.textBaseline = "middle";
  let y = 0;
  for (const { r, b, cols } of blocks) {
    for (let i = r; i <= b; i++) {
      let x = 0;
      for (const j of cols) {
        const cell = g.cell(i, j),
          look = s.looks[cell?.style] ?? {};
        const w = width(j),
          h = height(i);
        ctx.fillStyle = look.backgroundColor || "#fff";
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = "#d8dce1";
        ctx.strokeRect(x, y, w, h);
        ctx.fillStyle = look.color || "#1d2430";
        ctx.font =
          (look.fontWeight || "normal") +
          " " +
          (look.fontSize || 13) * g.zoom +
          'px "' +
          (look.fontFamily || "맑은 고딕") +
          '",sans-serif';
        ctx.textAlign = look.textAlign || (cell?.number != null ? "right" : "left");
        const offset = ctx.textAlign === "right" ? w - 5 : ctx.textAlign === "center" ? w / 2 : 5;
        ctx.fillText(cell?.text ?? "", x + offset, y + h / 2, Math.max(w - 8, 1));
        x += w;
      }
      y += height(i);
    }
  }
  const png = new Promise((resolve, reject) =>
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("이미지 크기 초과")))),
  );
  if (writeImage) await writeImage(await png);
  else await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

function coordinate(axis, position) {
  let lo = 0,
    hi = axis.ids.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (axis.start[mid + 1] <= position) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(lo, axis.ids.length - 1);
}

function visible(axis, scroll, size) {
  const { pinned, start, ids } = axis;
  const fixed = start[pinned] + 40 < size ? pinned : 0;
  const first = coordinate(axis, scroll + start[fixed]),
    last = coordinate(axis, scroll + size);
  const indices = [-1];
  for (let i = 0; i < fixed; i++) indices.push(i);
  for (let i = Math.max(first - 1, fixed); i <= Math.min(last + 1, ids.length - 1); i++)
    indices.push(i);
  const offset = (i) => (i < 0 ? scroll : start[i] + (i < fixed ? scroll : 0));
  const span = (i, j) => (i < 0 ? start[0] : start[j + 1] - start[i]);
  return { fixed, indices, offset, span };
}

function styleCell(cell, look, zoom, numeric) {
  const { fontFamily, fontSize, textAlign, vertical, wrap, rotation, format, ...style } = look;
  Object.assign(cell.style, style);
  if (fontFamily) cell.style.fontFamily = '"' + fontFamily + '", var(--font-ui, sans-serif)';
  cell.style.fontSize = (fontSize ?? 13) * zoom + "px";
  cell.style.textAlign = textAlign || (numeric ? "right" : "left");
  if (wrap) cell.style.whiteSpace = "pre-wrap";
  if (vertical === "top") cell.style.alignItems = "flex-start";
  if (vertical === "bottom") cell.style.alignItems = "flex-end";
  if (rotation === 255) {
    cell.firstChild.style.writingMode = "vertical-rl";
    cell.firstChild.style.textOrientation = "upright";
  } else if (rotation) {
    cell.firstChild.style.transform =
      "rotate(" + (rotation <= 90 ? -rotation : rotation - 90) + "deg)";
  }
}

export function painter(grid, plane, openFilter) {
  const cache = new Map();
  function reset(g) {
    plane.style.width = g.x.start.at(-1) + "px";
    plane.style.height = g.y.start.at(-1) + "px";
    plane.replaceChildren();
    cache.clear();
  }

  function paint(s, g, ranges, touch) {
    const { scrollLeft, scrollTop, clientWidth, clientHeight } = grid;
    const x = visible(g.x, scrollLeft, clientWidth);
    const y = visible(g.y, scrollTop, clientHeight);
    const seen = new Set();
    const last = ranges.at(-1);
    for (const row of y.indices)
      for (const col of x.indices) {
        const merged = g.merge(row, col);
        const r = merged?.r ?? row,
          c = merged?.c ?? col;
        const b = merged?.b ?? r,
          d = merged?.d ?? c;
        const key = r + ":" + c;
        if (seen.has(key)) continue;
        seen.add(key);
        const sourceRow = g.y.ids[r],
          sourceCol = g.x.ids[c];
        const head = r < 0 || c < 0;
        let cell = cache.get(key);
        if (!cell) {
          cell = element("div", head ? "dv-cell dv-label" : "dv-cell");
          cell.dataset.row = sourceRow ?? 0;
          cell.dataset.col = sourceCol ?? 0;
          cell.dataset.i = r;
          cell.dataset.j = c;
          cell.setAttribute("role", head ? (r < 0 ? "columnheader" : "rowheader") : "gridcell");
          cell.style.width = x.span(c, d) + "px";
          cell.style.height = y.span(r, b) + "px";
          if (head) {
            // 작게 줄이면 머리글끼리 겹친다. 들어가는 만큼만 띄엄띄엄 적는다
            const every = r < 0 ? 24 / x.span(c, d) : 14 / y.span(r, b);
            const number = r < 0 ? sourceCol : sourceRow;
            const shown = every <= 1 || number % [2, 5, 10, 20, 50].find((n) => n >= every) === 0;
            if (shown) cell.textContent = r < 0 ? letter(sourceCol) : sourceRow;
            else cell.title = r < 0 ? letter(sourceCol) : sourceRow;
            if (every > 1) cell.classList.add("tight");
          } else {
            const value = g.cell(r, c);
            cell.append(element("span", "", value?.text ?? ""));
            if (value?.text) cell.title = value.text;
            const look = s.looks[value?.style ?? 0] ?? {};
            styleCell(cell, look, g.zoom, value?.number != null);
            if (merged && c !== d && look.textAlign === "center") cell.classList.add("wide-title");
            if (
              c > 0 &&
              look.borderLeft === s.looks[g.cell(r, c - 1)?.style]?.borderRight &&
              look.borderLeft
            )
              cell.style.borderLeft = "none";
            if (
              r > 0 &&
              look.borderTop === s.looks[g.cell(r - 1, c)?.style]?.borderBottom &&
              look.borderTop
            )
              cell.style.borderTop = "none";
            if (sourceRow === s.header && s.end > s.header) {
              const active = s.filters.has(sourceCol),
                dir = s.sort?.col === sourceCol ? s.sort.dir : 0;
              const icon = element("button", "dv-arrow", dir > 0 ? "↑" : dir < 0 ? "↓" : "▾");
              icon.title = letter(sourceCol) + "열 필터 및 정렬";
              icon.setAttribute("aria-pressed", String(active || !!dir));
              icon.onclick = () => openFilter(sourceCol, icon);
              cell.append(icon);
            }
          }
          plane.append(cell);
          cache.set(key, cell);
        }
        const left = x.offset(c) + "px",
          top = y.offset(r) + "px";
        if (cell.style.left !== left) cell.style.left = left;
        if (cell.style.top !== top) cell.style.top = top;
        const level = String((r < y.fixed ? 3 : 0) + (c < x.fixed ? 2 : 0) + (head ? 6 : 0));
        if (cell.style.zIndex !== level) cell.style.zIndex = level;
        const selected = ranges.find((rect) => inside(rect, r, c));
        if (cell.ariaSelected !== String(!!selected)) cell.ariaSelected = String(!!selected);
        cell.classList.toggle(
          "marked",
          head && ranges.some((a) => (r < 0 ? c >= a.c && c <= a.d : r >= a.r && r <= a.b)),
        );
        cell.classList.toggle(
          "tinted",
          !!selected &&
            (ranges.length > 1 ||
              r !== selected.r ||
              b !== selected.b ||
              c !== selected.c ||
              d !== selected.d),
        );
        const lines = [];
        if (b === y.fixed - 1 && b >= 0) lines.push("inset 0 -2px #99a2ae");
        if (d === x.fixed - 1 && d >= 0) lines.push("inset -2px 0 #99a2ae");
        if (selected) {
          if (r === selected.r) lines.push("inset 0 2px var(--dv-mark)");
          if (c === selected.c) lines.push("inset 2px 0 var(--dv-mark)");
          if (b === selected.b) lines.push("inset 0 -2px var(--dv-mark)");
          if (d === selected.d) lines.push("inset -2px 0 var(--dv-mark)");
        }
        const shadow = lines.join(", ");
        if (cell.dataset.shadow !== shadow) {
          cell.style.boxShadow = shadow;
          cell.dataset.shadow = shadow;
        }
      }
    for (const [key, cell] of cache)
      if (!seen.has(key)) {
        cell.remove();
        cache.delete(key);
      }
    for (const [name, i, j, delta] of [
      ["start", last.r, last.c, 0],
      ["end", last.b, last.d, 1],
    ]) {
      let handle = plane.querySelector(".dv-grip." + name);
      const left = x.offset(j) + delta * x.span(j, j),
        top = y.offset(i) + delta * y.span(i, i);
      if (
        !touch ||
        left < scrollLeft ||
        top < scrollTop ||
        left > scrollLeft + clientWidth ||
        top > scrollTop + clientHeight
      ) {
        handle?.remove();
        continue;
      }
      if (!handle) {
        handle = element("i", "dv-grip " + name);
        plane.append(handle);
      }
      handle.style.left = left + "px";
      handle.style.top = top + "px";
    }
  }
  return { reset, paint };
}
