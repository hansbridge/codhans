// 추출한 한 쪽을 문단·표로 판정하고 행 삽입 계획을 세운다. 설명과 시험은 기획/PDF편집·커서위치/판정모듈
const abs = Math.abs;
const unique = (values) => [...new Set(values)];
const sum = (values) => values.reduce((a, b) => a + b, 0);
const median = (values) => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
const inside = (x, a, b, tol = 0) => x >= a - tol && x <= b + tol;
const anchor = (c) => c.x ?? c.x0;
const advance = (c) => c.advance ?? c.x1 - anchor(c);
const near = (a, b) => abs(a - b) < 0.6;

// 명시한 줄바꿈은 유지하고 자동 줄 경계에서만 공백을 정리한다.
export function reflow(text, widths, { width, indent = 0, unit = "word" }) {
  if (!(width > 0 && width > indent) || !["word", "char"].includes(unit)) {
    throw new RangeError("문단 폭 또는 줄바꿈 단위 오류");
  }
  const chars = Array.from(text);
  const sizes = chars.map((c, i) => {
    if (/[\r\n]/.test(c)) return 0;
    const value = typeof widths === "function" ? widths(c, i) : widths[i];
    if (!Number.isFinite(value) || value < 0) throw new RangeError("글자 폭 오류");
    return value;
  });
  const output = [];
  let limit = width - indent;
  let start = 0;
  let used = 0;
  let space = -1;

  function emit(end, next) {
    output.push(chars.slice(start, end).join(""));
    start = next;
    used = 0;
    space = -1;
    limit = width;
  }

  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    if (c === "\n" || c === "\r") {
      const end = i;
      if (c === "\r" && chars[i + 1] === "\n") i++;
      emit(end, i + 1);
      limit = width - indent;
      continue;
    }
    if (/\s/.test(c)) space = i;
    if (i > start && used + sizes[i] > limit + 1e-6) {
      if (space > start && (unit === "word" || space >= i - 1)) {
        let end = space;
        while (end > start && /\s/.test(chars[end - 1])) end--;
        emit(end, space + 1);
        i = start - 1;
        continue;
      }
      emit(i, i);
    }
    used += sizes[i];
  }
  if (start < chars.length || !output.length || /[\r\n]$/.test(text)) {
    output.push(chars.slice(start).join(""));
  }
  return output;
}

// 기준선이 같아도 단 사이 여백과 칸 경계는 넘지 않는다.
export function readLines(chars, verticals = [], splitColumns = false) {
  const lines = [];
  const sorted = [...chars].sort((a, b) => a.baseline - b.baseline);
  function add(run) {
    while (run.length && !run.at(-1).char.trim()) run.pop();
    if (!run.length) return;
    const first = run[0];
    lines.push({
      chars: run,
      text: run.map((c) => c.char).join(""),
      ids: unique(run.map((c) => c.id)),
      x0: anchor(first),
      x1: run.at(-1).x1,
      y: first.baseline,
      size: Math.round(first.size * 10) / 10,
      font: first.font,
    });
  }
  for (let i = 0; i < sorted.length;) {
    const a = sorted[i];
    const band = [a];
    i++;
    while (i < sorted.length && sorted[i].baseline - a.baseline < 0.6) {
      band.push(sorted[i++]);
    }
    const cuts = verticals.filter((e) => inside(a.baseline, e.a, e.b));
    let run = [];
    for (const c of band.sort((a, b) => anchor(a) - anchor(b))) {
      const last = run.at(-1);
      if (last) {
        const gap = anchor(c) - last.x1;
        const em = Math.min(c.size, last.size);
        if (
          gap > (splitColumns && /^\d$/.test(c.char) ? 1.05 : 1.4) * em ||
          cuts.some((e) => inside(e.p, last.x1, anchor(c)))
        ) {
          add(run);
          run = [];
        } else if (gap > em * 0.21 && last.char.trim() && c.char.trim()) {
          run.push({ ...last, char: " ", x: last.x1, x0: last.x1, x1: anchor(c) });
        }
      }
      if (run.length || c.char.trim()) run.push(c);
    }
    add(run);
  }
  return lines.sort((a, b) => a.y - b.y || a.x0 - b.x0);
}

const marker =
  /^(?:[•※*·∙①-⑳㉠-㉻\u25a0-\u25ff]|[-–‣⁃➔➜➢➤❖✓✔☑☐☞★☆\ue000-\uf8ff]\s|\(?(?:\d{1,3}|[가-힣A-Za-z])[.)](?:\s|(?=[가-힣]))|제\s*\d+\s*[조항])/;
const address = /(?:시|군|구)\s+\S+(?:로|길|읍|면|동)\s*\d|@|https?:|(?:\d{2,4}-){2}\d+/;

function startsItem(line) {
  return /^[├└│]/.test(line.text) || marker.test(line.text) || /^[A-Z]-\d+\s/.test(line.text);
}

export function layout(lines) {
  const first = lines[0];
  const left = (lines[1] ?? first).x0;
  const right = Math.max(...lines.map((l) => l.x1));
  const indent = first.x0 - left;
  const gaps = lines.slice(1).map((l, i) => l.y - lines[i].y);
  const spacing = median(gaps) ?? 0;
  const centered = lines.every((l) => near(l.x0 + l.x1, first.x0 + first.x1));
  const flushRight = lines.every((l) => near(l.x1, right));
  const shift = lines.some((l) => !near(l.x0, left));
  const align =
    shift && centered
      ? "center"
      : shift && flushRight && !startsItem(first) && indent < 0
        ? "right"
        : "left";
  const ids = unique(lines.flatMap((l) => l.ids));
  const base = { lines, ids, width: right - left, spacing, align, indent, unit: "char" };
  if (lines.length < 2 || align !== "left" || right <= Math.max(left, first.x0)) return base;

  const spaces = [];
  const arrays = lines.map((l) =>
    l.chars.map((c, i, run) => {
      const next = run[i + 1];
      const w = next ? anchor(next) - anchor(c) : advance(c);
      if (!c.char.trim()) spaces.push(w);
      return w;
    }),
  );
  if (arrays.some((arr) => arr.some((w) => w < 0 || !Number.isFinite(w)))) return base;
  const space = Math.max(median([...spaces]) || 0, first.size * 0.25);
  // 원점 오차가 줄마다 다르면 실제로 가장 긴 줄의 폭을 기준으로 삼는다.
  base.width = Math.max(...arrays.map((arr, i) => sum(arr) + (i ? 0 : indent)));
  const expected = lines.map((l) => l.text);
  const hasSpaces = spaces.length > 0;
  const modes = hasSpaces
    ? [
        ["word", space],
        ["char", space],
      ]
    : [["char", 0]];
  if (hasSpaces && Math.max(...spaces) > space)
    modes.push(["word", Math.min(first.size * 0.6, Math.max(...spaces))]);
  for (const [unit, separator] of modes) {
    const widths = [];
    let text = "";
    for (const [i, line] of lines.entries()) {
      if (i) {
        const remaining = base.width - sum(arrays[i - 1]) - (i === 1 ? indent : 0);
        const join = unit === "word" || (hasSpaces && remaining >= arrays[i][0]);
        if (join) {
          text += " ";
          widths.push(separator);
        }
      }
      text += line.text;
      widths.push(...arrays[i]);
    }
    const options = { ...base, unit };
    const result = reflow(text, widths, options);
    if (result.length === lines.length && result.every((s, i) => s === expected[i])) {
      return { ...options, text, widths };
    }
  }
  return base;
}

/** PDFium의 개체 종류 */
const FORM = 5;

const inForm = (id) => typeof id === "string" && id.includes("/");
const overlaps = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

function cutByClip(obj, offset = 0, stretch = false) {
  if (!obj?.clipped) return false;
  const box = obj.clip;
  return (
    !box ||
    obj.x0 < box.x0 ||
    obj.x1 > box.x1 ||
    obj.y0 + (stretch ? 0 : offset) < box.y0 ||
    obj.y1 + offset > box.y1
  );
}

function paragraphs(lines, page, tables, h, inventory) {
  const frames = (page.rects ?? [])
    .filter((r) => (r.stroke ?? !r.fill) && r.x1 - r.x0 > 4 && r.y1 - r.y0 > 4)
    .sort((a, b) => (a.x1 - a.x0) * (a.y1 - a.y0) - (b.x1 - b.x0) * (b.y1 - b.y0));
  const cells = new Map();
  const regions = new Map();
  const counts = new Map();
  const reason = new Map();
  for (const line of lines) {
    for (const id of line.ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    const run = line.chars;
    const area = {
      x0: line.x0,
      x1: line.x1,
      y0: Math.min(...run.map((c) => c.y0 ?? line.y - line.size)),
      y1: Math.max(...run.map((c) => c.y1 ?? line.y)),
    };
    regions.set(line, area);
    for (const t of tables) {
      if (!inside(line.y, t.ys[0], t.ys.at(-1)) || line.x1 <= t.xs[0] || line.x0 >= t.xs.at(-1))
        continue;
      if (t.unruled) reason.set(line, "선 없는 정렬 후보");
      if (!t.valid) continue;
      const cell = t.cells.find(
        (c) =>
          area.x0 >= c.x0 - 0.5 &&
          area.x1 <= c.x1 + 0.5 &&
          area.y0 >= c.y0 - 0.5 &&
          area.y1 <= c.y1 + 0.5,
      );
      if (cell && !cell.crossing) cells.set(line, cell);
      else reason.set(line, "칸 경계 횡단 문자");
    }
    if (!cells.has(line)) {
      const frame = frames.find(
        (r) => area.x0 >= r.x0 && area.x1 <= r.x1 && area.y0 >= r.y0 && area.y1 <= r.y1,
      );
      if (frame) cells.set(line, frame);
    }
    if (run.some((c) => inForm(c.id))) reason.set(line, "폼 내부 문자");
    else if (
      page.unsafe ||
      run.some((c) => c.id == null || c.char === "\ufffd" || (page.objects && !inventory.has(c.id)))
    ) {
      reason.set(line, "개체 또는 문자 정보 불완전");
    } else if (run.some((c) => cutByClip(inventory.get(c.id)))) {
      reason.set(line, "글자 클리핑");
    } else if (run.some((c) => abs(c.rotation ?? 0) > 0.5)) {
      reason.set(line, "회전 글자");
    } else if (/^[├└│]/.test(line.text)) {
      reason.set(line, "트리 항목");
    } else if (address.test(line.text) && line.text.length < 45) {
      reason.set(line, "목록·주소·항목 형식");
    } else if (run.some((c) => abs(c.size - line.size) > line.size * 0.25)) {
      reason.set(line, "크기 혼합");
    }
  }
  const result = [];
  const used = new Set();
  for (const [i, a] of lines.entries()) {
    if (used.has(a)) continue;
    const block = [a];
    let gap = 0;
    let right = a.x1;
    for (let j = i + 1; j < lines.length; j++) {
      const b = lines[j];
      const last = block.at(-1);
      const dy = b.y - last.y;
      if (dy > a.size * 2.3) break;
      if (b.x0 >= last.x1 || b.x1 <= last.x0) continue;
      if (b.size < a.size * 0.8 && b.chars.length <= 2 && b.x1 - b.x0 < a.size) continue;
      if (used.has(b) || cells.get(a) !== cells.get(b) || dy < a.size * 0.9) break;
      if (b.size !== a.size || (gap && abs(dy - gap) > 1.2)) break;
      const limit = startsItem(a) && b.x0 > a.x0 ? 6 : 2.5;
      if (abs(b.x0 - last.x0) > (gap ? 1.5 : a.size * limit)) break;
      if (startsItem(b) || (startsItem(a) && /^\S+\s*[:：]/.test(b.text))) break;
      if (
        h.some(
          (e) =>
            e.p > last.y + last.size * 0.22 &&
            e.p < b.y - b.size * 0.75 &&
            Math.min(e.b, b.x1) - Math.max(e.a, b.x0) > b.size * 2,
        )
      )
        break;
      if (last.x1 < right - a.size * 7) break;
      right = Math.max(right, b.x1);
      gap = dy;
      block.push(b);
      used.add(b);
    }
    const p = layout(block);
    if (
      block.length > 1 &&
      (block.every((l) => /^[\d.,$%\s+-]+$/.test(l.text)) ||
        block.filter((l) => /[:：]$/.test(l.text)).length >= 2 ||
        (block.filter((l) => /[-,]\s*\d{3,}$/.test(l.text)).length >= 2 &&
          block.every((l) => l.text.length < 32)) ||
        (block.every((l) => l.text.length < 16) &&
          !startsItem(a) &&
          block.some((l) => /^[A-Za-z0-9]/.test(l.text))))
    ) {
      reason.set(a, "독립 필드");
    }
    if (block.length > 1 && block.every((l) => l.text === a.text || /^[-\s]+$/.test(l.text))) {
      reason.set(a, "반복 행");
    }
    let why = block.map((l) => reason.get(l)).find(Boolean);
    const area = {
      x0: Math.min(...block.map((l) => l.x0)),
      x1: Math.max(...block.map((l) => l.x1)),
      y0: regions.get(a).y0,
      y1: regions.get(block.at(-1)).y1,
    };
    if ((page.annotations ?? []).some((o) => o.unknown || overlaps(area, o))) why ||= "주석 겹침";
    if (block.length === 2 && !startsItem(a) && a.font && block[1].font && a.font !== block[1].font)
      why ||= "글꼴 불일치";
    if (cells.has(a)) {
      p.cell = cells.get(a);
      if (a.x0 - p.indent + p.width > p.cell.x1 + 0.5) why ||= "칸 너비 초과";
    }
    if (
      !why &&
      (block.length < 2 || (block.length === 2 && !startsItem(a) && a.text.length < 16))
    ) {
      why = "연속 본문 근거 부족";
    }
    if (!why && p.ids.some((id) => counts.get(id) > 1)) {
      why = "공유 개체";
    }
    if (
      !why &&
      (!p.text || block.slice(0, -1).some((l) => a.x0 - p.indent + p.width - l.x1 > a.size * 5))
    ) {
      why = "줄 끝 또는 재계산 불일치";
    }
    if (
      !why &&
      (block.every((l) => /[.!?。]$/.test(l.text)) ||
        (block.length === 2 && /[.!?。]$/.test(a.text)))
    )
      why = "독립 문장 가능성";
    if (why) {
      for (const l of block) {
        const cell = cells.get(l) ?? null;
        result.push({ ...layout([l]), auto: false, reason: why, cell });
      }
    } else {
      // 본문보다 작고 기준선이 다른 각주 번호를 편집 후에도 해당 글자에 붙인다.
      const notes = [];
      for (const l of lines) {
        if (l.size >= a.size * 0.8 || l.chars.length > 2 || l.x0 < area.x0 || l.x1 > area.x1)
          continue;
        const row = block.findIndex((b) => inside(b.y - l.y, a.size * 0.2, a.size * 0.7));
        if (row < 0) continue;
        const pos = block[row].chars.filter((c) => anchor(c) < l.x0).length;
        notes.push({ line: l, row, pos, dy: l.y - block[row].y });
      }
      if (notes.length) p.attachments = notes;
      result.push({ ...p, auto: true, reason: "기준선·문체·줄 나눔 일치" });
    }
  }
  return result;
}

// 가로·세로 선분을 같은 형식으로 투영한다. p는 고정축 좌표다.
export function borders(page, strict = false) {
  const edges = [];
  function add(s, x, y, u, v) {
    const vertical = near(x, u);
    if (!vertical && !near(y, v)) return;
    const ends = vertical ? [y, v] : [x, u];
    const a = Math.min(...ends);
    const b = Math.max(...ends);
    if (b - a >= (strict ? 3 : 0.6))
      edges.push({ ...s, vertical, a, b, p: vertical ? (x + u) / 2 : (y + v) / 2 });
  }
  for (const s of page.lines ?? []) add(s, s.x0, s.y0, s.x1, s.y1);
  for (const s of page.rects ?? []) {
    const { x0, x1, y0, y1 } = s;
    if (s.stroke ?? !s.fill) {
      for (const x of [x0, x1]) add(s, x, y0, x, y1);
      for (const y of [y0, y1]) add(s, x0, y, x1, y);
    } else if (!strict && Math.min(x1 - x0, y1 - y0) <= 2) {
      const thin = { ...s, weight: Math.min(x1 - x0, y1 - y0) };
      if (x1 - x0 <= 2) add(thin, (x0 + x1) / 2, y0, (x0 + x1) / 2, y1);
      else add(thin, x0, (y0 + y1) / 2, x1, (y0 + y1) / 2);
    }
  }
  return edges;
}

function axis(edges) {
  const groups = [];
  for (const e of edges.sort((a, b) => a.p - b.p)) {
    if (!groups.length || !near(groups.at(-1)[0].p, e.p)) groups.push([]);
    groups.at(-1).push(e);
  }
  return groups.map((g) => ({
    pos: median(g.map((e) => e.p)),
    parts: g.sort((a, b) => a.a - b.a),
  }));
}

// 4pt 미만 간격이라도 칸 자체를 그린 사각형이나 칸 안의 글자가 있으면 유지한다.
function normalizeAxis(groups, chars, vertical) {
  const result = [];
  for (const item of groups) {
    const prev = result.at(-1);
    if (!prev || item.pos - prev.start >= 4) {
      result.push({ ...item, start: item.pos });
      continue;
    }
    const lo = prev.start;
    const hi = item.pos;
    const parts = [...prev.parts, ...item.parts];
    const narrow =
      parts.some(
        (e) => e.stroke && near(vertical ? e.x0 : e.y0, lo) && near(vertical ? e.x1 : e.y1, hi),
      ) ||
      chars.some(
        (c) =>
          c.char.trim() &&
          inside(vertical ? (c.x0 + c.x1) / 2 : c.baseline, lo, hi) &&
          parts.some((e) => inside(vertical ? c.baseline : anchor(c), e.a, e.b)),
      );
    const paired = prev.parts.some((a) =>
      item.parts.some((b) => abs(a.a - b.a) < 2 && abs(a.b - b.b) < 2),
    );
    const thickness = Math.max(...parts.map((e) => e.weight ?? 1));
    const boxes = parts.every((e) => e.stroke && !e.fill);
    const repeated = groups.some(
      (g, i) =>
        i > 0 &&
        g !== item &&
        abs(g.pos - groups[i - 1].pos - (hi - lo)) < 0.15 &&
        abs(g.pos - hi) > 4,
    );
    if (
      !narrow &&
      ((paired && (hi - lo <= 2.1 || boxes || repeated)) || hi - lo <= thickness + 0.15)
    ) {
      prev.pos = (hi + lo) / 2;
      prev.parts = parts.sort((a, b) => a.a - b.a);
    } else result.push({ ...item, start: item.pos });
  }
  return result;
}

function openSides(v, h) {
  if (!v.length || h.length < 3) return;
  for (const left of [true, false]) {
    const ends = h.map(({ parts }) => (left ? parts[0].a : Math.max(...parts.map((e) => e.b))));
    const pos = left ? Math.min(...ends) : Math.max(...ends);
    if (!ends.every((x) => abs(x - pos) <= 1 || v.some((g) => abs(g.pos - x) <= 1))) continue;
    if (![ends[0], ends.at(-1)].every((x) => abs(x - pos) <= 1)) continue;
    if (left && pos < v[0].pos - 4) v.unshift({ pos, parts: [], open: true });
    if (!left && pos > v.at(-1).pos + 4) v.push({ pos, parts: [], open: true });
  }
}

function coverage(parts, start, end, tol) {
  let stop = start;
  for (const edge of parts) {
    if (edge.b <= start + tol || edge.a >= end - tol || edge.b <= stop) continue;
    if (edge.a > stop + tol) return -1;
    stop = Math.max(stop, edge.b);
    if (stop >= end - tol) return 1;
  }
  return stop === start ? 0 : -1;
}

/** 서로 닿은 선끼리 묶는다 */
function connected(edges, tol, page) {
  const roots = edges.map((_, i) => i);
  function root(i) {
    while (roots[i] !== i) {
      roots[i] = roots[roots[i]];
      i = roots[i];
    }
    return i;
  }
  const horizontal = [];
  const vertical = [];
  edges.forEach((edge, i) => (edge.vertical ? vertical : horizontal).push(i));
  // 도면의 짧은 선분은 해당 가로 범위에 있는 세로선과만 대조한다.
  vertical.sort((a, b) => edges[a].p - edges[b].p);
  for (const i of horizontal) {
    const h = edges[i];
    let low = 0;
    let high = vertical.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (edges[vertical[mid]].p < h.a - tol) low = mid + 1;
      else high = mid;
    }
    for (let k = low; k < vertical.length; k++) {
      const j = vertical[k];
      const v = edges[j];
      if (v.p > h.b + tol) break;
      if (inside(h.p, v.a, v.b, tol)) roots[root(j)] = root(i);
    }
  }
  if (page) {
    for (const indices of [horizontal, vertical]) {
      for (const group of axis(indices.map((i) => ({ ...edges[i], i })))) {
        let last;
        for (const part of group.parts) {
          if (last && part.a <= last.b + tol) roots[root(part.i)] = root(last.i);
          if (!last || part.b > last.b) last = part;
        }
      }
    }
  }
  const groups = new Map();
  edges.forEach((e, i) => {
    const key = root(i);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  });
  return [...groups.values()];
}

export function grids(edges, tol = 0.6, page, groups = connected(edges, tol, page)) {
  const result = [];
  for (const group of groups) {
    if (group.length < (page ? 4 : 6)) continue;
    let v = axis(group.filter((e) => e.vertical));
    let h = axis(group.filter((e) => !e.vertical));
    if (page) {
      v = normalizeAxis(v, page.chars, true);
      h = normalizeAxis(h, page.chars, false);
      openSides(v, h);
    }
    const xs = v.map((x) => x.pos);
    const ys = h.map((y) => y.pos);
    const cols = xs.length - 1;
    const rows = ys.length - 1;
    if (rows < 2 || cols < 2) continue;
    if (rows * cols > 100000) throw new RangeError("격자 크기 초과");
    const walls = (axis, points) =>
      axis.map(({ parts, open }) =>
        points
          .slice(1)
          .map((end, i) =>
            open
              ? 1
              : coverage(parts, points[i], end, page ? Math.min(1.1, (end - points[i]) / 3) : tol),
          ),
      );
    const across = walls(h, xs);
    const down = walls(v, ys);
    const spacers = [];
    if (page)
      for (let r = 0; r < rows; r++) {
        if (
          ys[r + 1] - ys[r] >= 4 ||
          !across[r].every((x) => x === 1) ||
          !across[r + 1].every((x) => x === 1)
        )
          continue;
        if (
          down.some((x) => x[r] === 0) &&
          !page.chars.some(
            (c) => inside(c.baseline, ys[r], ys[r + 1]) && inside(c.x, xs[0], xs.at(-1)),
          )
        ) {
          spacers.push(r);
          for (const wall of down) wall[r] = 1;
        }
      }
    const full = ys
      .slice(1)
      .map(
        (_, i) =>
          down.every((x) => x[i] === 1) &&
          across[i].every((b) => b === 1) &&
          across[i + 1].every((b) => b === 1),
      );
    const seen = new Set();
    const cells = [];
    let valid = true;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        if (seen.has(row * cols + col)) continue;
        let r = row + 1;
        let c = col + 1;
        while (r < rows && !across[r][col]) r++;
        while (c < cols && !down[c][row]) c++;
        for (let i = row; i < r; i++) {
          for (let j = col; j < c; j++) {
            if (
              across[i][j] !== Number(i === row) ||
              down[j][i] !== Number(j === col) ||
              across[r][j] !== 1 ||
              down[c][i] !== 1 ||
              seen.has(i * cols + j)
            )
              valid = false;
            seen.add(i * cols + j);
          }
        }
        cells.push({
          row,
          col,
          rowSpan: r - row,
          colSpan: c - col,
          x0: xs[col],
          x1: xs[c],
          y0: ys[row],
          y1: ys[r],
        });
      }
    }
    const open = [!!v[0].open, !!v.at(-1).open];
    const sides = Number(down[0].every((x) => x === 1)) + Number(down.at(-1).every((x) => x === 1));
    const narrow = [xs, ys].some((arr) => arr.slice(1).some((p, i) => p - arr[i] < 4));
    result.push({ xs, ys, cells, valid, full, edges: group, spacers, open, sides, narrow, h, v });
  }
  return result;
}

// 도면 외곽선에 닿은 표를 같은 폭의 가로선과 그 안의 세로선으로 분리한다.
function nestedGrids(grid, page) {
  const spans = new Map();
  for (const e of grid.edges) {
    if (e.vertical || e.b - e.a < 16) continue;
    const key = Math.round(e.a) + "," + Math.round(e.b);
    if (!spans.has(key)) spans.set(key, []);
    spans.get(key).push(e);
  }
  const found = [];
  for (const parts of spans.values()) {
    if (parts.length < 3) continue;
    const { a, b } = parts[0];
    const top = Math.min(...parts.map((e) => e.p)),
      bottom = Math.max(...parts.map((e) => e.p));
    if (bottom - top < 8) continue;
    const vertical = grid.edges.filter(
      (e) => e.vertical && inside(e.p, a, b, 1) && e.a >= top - 1 && e.b <= bottom + 1,
    );
    if (
      vertical.length < 2 ||
      grid.edges.some(
        (e) =>
          !e.vertical &&
          !parts.includes(e) &&
          inside(e.p, top + 1, bottom - 1) &&
          e.a >= a - 1 &&
          e.b <= b + 1 &&
          e.b - e.a > 8,
      )
    )
      continue;
    const set = [...parts, ...vertical];
    for (const g of grids(set, 1.2, page)) {
      if (g.valid && g.xs.length >= 3 && !g.open.includes(true)) found.push(g);
    }
  }
  return found;
}

// 복합 경로가 빠진 양식은 양쪽 세로선과 빈틈없이 맞물린 칸 배경으로 복원한다.
function filledGrids(page, edges) {
  const fills = (page.rects ?? []).filter(
    (r) => r.fill && !r.stroke && r.x1 - r.x0 > 4 && r.y1 - r.y0 > 4,
  );
  if (fills.length < 6) return [];
  const output = [];
  const rails = edges.filter((e) => e.vertical && e.b - e.a > page.height * 0.1);
  for (const top of edges.filter((e) => !e.vertical && e.b - e.a > page.width * 0.6)) {
    const ends = [top.a, top.b].map((x) => {
      let y = top.p;
      for (const e of rails.filter((e) => abs(e.p - x) < 2).sort((a, b) => a.a - b.a)) {
        if (abs(e.a - y) < 4) y = e.b;
      }
      return y;
    });
    if (abs(ends[0] - ends[1]) > 2 || ends[0] - top.p < page.height * 0.4) continue;
    const boxes = fills.filter(
      (r) => r.y0 >= top.p - 1 && r.y1 <= ends[0] + 1 && r.x0 >= top.a - 2 && r.x1 <= top.b + 2,
    );
    if (
      boxes.length < 6 ||
      !boxes.some((r) => abs(r.y0 - top.p) < 1) ||
      !boxes.some((r) => abs(r.y1 - ends[0]) < 2)
    )
      continue;
    const parts = [];
    for (const box of boxes) {
      const cuts = rails
        .filter(
          (e) => inside(e.p, box.x0 + 3, box.x1 - 3) && abs(e.b - box.y1) < 2 && e.a <= box.y0 + 2,
        )
        .map((e) => e.p);
      const xs = [box.x0, ...unique(cuts).sort((a, b) => a - b), box.x1];
      for (let i = 1; i < xs.length; i++)
        parts.push({ ...box, x0: xs[i - 1], x1: xs[i], stroke: true });
    }
    const gridsFound = grids(borders({ rects: parts }), 1.2, page);
    for (const g of gridsFound)
      if (g.valid && abs(g.ys[0] - top.p) < 1 && abs(g.ys.at(-1) - ends[0]) < 2) {
        output.push({ ...g, inferred: true });
      }
  }
  return output;
}

// 독립된 단과 고정 꼬리말이 있으면 다음 여백까지만 이동한다.
function movement(page, grid, delta, shapes) {
  const { xs, ys } = grid;
  const left = xs[0],
    right = xs.at(-1),
    bottom = ys.at(-1);
  const side = right - left < page.width * 0.63;
  const pad = side ? Math.min(12, (right - left) * 0.04) : 0;
  const layer = (o) =>
    o.x0 <= left + 1 && o.x1 >= right - 1 && o.y0 <= ys[0] + 1 && o.y1 > bottom + delta;
  const background = new Set(),
    frames = new Set();
  const below = [];
  for (const o of page.objects ?? []) {
    if (o.y1 <= bottom + 1) continue;
    const edge = shapes.get(o.id);
    if (
      edge &&
      near(edge.x0, edge.x1) &&
      o.y0 <= ys[0] + 1 &&
      o.y1 > bottom + delta &&
      (edge.x0 <= left + 1 || edge.x0 >= right - 1)
    ) {
      frames.add(o.id);
      continue;
    }
    if (
      o.kind === 3 &&
      o.y0 <= ys[0] &&
      o.y1 >= bottom &&
      o.x0 <= left + 0.08 * (right - left) &&
      o.x1 >= right - 0.08 * (right - left) &&
      o.id < grid.edges[0].id
    ) {
      background.add(o.id);
    } else if (
      layer(o) &&
      o.kind === 2 &&
      (edge?.fill || edge?.stroke || o.x0 <= 1 || o.x1 - o.x0 > page.width * 0.85)
    ) {
      if (o.x0 <= 1 && o.y0 <= 1 && o.x1 >= page.width - 1 && o.y1 >= page.height - 1)
        background.add(o.id);
      else frames.add(o.id);
    } else if (!side || (o.x1 > left - pad && o.x0 < right + pad)) below.push(o);
  }
  let end = Infinity;
  let low = bottom;
  const footer = below.some((o) => o.y1 + delta > page.height);
  // 쪽 아래에 떨어져 있는 꼬리말은 자리가 있으면 밀지 않는다
  const tail = side || footer || frames.size ? 0 : page.height * 0.9;
  if (below.length) {
    for (const o of below.sort((a, b) => a.y0 - b.y0)) {
      if (o.y0 - low > delta + 3 && o.y0 >= tail) {
        end = o.y0 - 1;
        break;
      }
      low = Math.max(low, o.y1);
    }
  }
  // 2단을 가로지르는 도형은 한쪽만 밀면 끊어진다. 양쪽을 함께 옮길 여백을 찾는다.
  if (
    side &&
    below.some(
      (o) => o.y0 < end && (o.x0 < left - pad || o.x1 > right + pad) && o.x1 - o.x0 > right - left,
    )
  ) {
    const all = (page.objects ?? [])
      .filter(
        (o) => o.y1 > bottom + 1 && !background.has(o.id) && !frames.has(o.id) && o.y0 >= ys[0] - 1,
      )
      .sort((a, b) => a.y0 - b.y0);
    let stop = bottom;
    for (const o of all) {
      if (o.y0 - stop > delta + 4)
        return {
          left: left - pad,
          right: right + pad,
          side,
          wideBelow: true,
          end: o.y0 - 1,
          background,
          frames,
          low: stop,
        };
      stop = Math.max(stop, o.y1);
    }
  }
  return { left: left - pad, right: right + pad, side, end, background, frames, low };
}

function rowPlan(page, grid, index, reason, shapes, missing, options = {}) {
  const { clips, merged, model = index } = options;
  let { height } = options;
  const { xs, ys, edges, full, h, v } = grid;
  const at = ys[index + 1];
  height ??= at - ys[index];
  const move = [],
    stretch = [],
    draw = [],
    moveAnnotations = [];
  const seam = h[index + 1].parts;
  const seamIds = new Set(seam.map((e) => e.id));
  const borders = new Set(edges.map((e) => e.id));
  let overflow = seam.some((e) => e.p + height + (e.weight ?? 1) / 2 > page.height);
  let why = reason;
  if (!index && !merged) why ||= "머리행";
  if (!full[index] && !merged) why ||= "병합 또는 불완전한 행";
  if (at - ys[index] < 4) why ||= "행 높이 부족";
  if (!page.objects || missing.some((y) => y >= at)) why ||= "이동 개체 정보 불완전";
  const scope = movement(page, grid, height, shapes);
  for (const a of page.annotations ?? []) {
    if (a.unknown) why ||= "주석 위치 불명";
    else if (
      a.y1 <= at ||
      a.y0 >= scope.end ||
      (scope.side && (a.x1 < scope.left || a.x0 > scope.right))
    )
      continue;
    else if (a.y0 < at) why ||= "삽입 경계 횡단 주석";
    else {
      if (!a.movable) why ||= "주석 이동 불가";
      moveAnnotations.push(a.id);
      overflow ||= a.y1 + height > page.height;
    }
  }
  const frameSides = new Set();
  for (const e of page.lines ?? []) {
    if (borders.has(e.id) || !near(e.y0, ys.at(-1)) || !near(e.y0, e.y1)) continue;
    const l = Math.min(e.x0, e.x1),
      r = Math.max(e.x0, e.x1);
    if (l > xs[0] || r < xs.at(-1) || r - l <= xs.at(-1) - xs[0] + 2) continue;
    for (const v of page.lines) {
      if (near(v.x0, v.x1) && (near(v.x0, l) || near(v.x0, r)) && near(Math.max(v.y0, v.y1), e.y0))
        frameSides.add(v.id);
    }
  }
  const moveClips = [];
  const extended = new Set();
  for (const o of page.objects ?? []) {
    if (merged?.has(o.id)) continue;
    const source = shapes.get(o.id);
    const shape = source?.complex ? null : source;
    const y0 = shape ? Math.min(shape.y0, shape.y1) : o.y0;
    const y1 = shape ? Math.max(shape.y0, shape.y1) : o.y1;
    const border = borders.has(o.id);
    if (!border && !frameSides.has(o.id)) {
      if (scope.background.has(o.id) || y0 >= scope.end) continue;

      if (scope.frames.has(o.id) && scope.low + height < o.y1 - 2 && Number.isFinite(scope.end))
        continue;
      if (scope.frames.has(o.id) && y1 >= scope.end) continue;
      if (scope.side && (o.x1 <= scope.left || o.x0 >= scope.right)) {
        if (!scope.wideBelow || y0 <= ys[0] + 1) continue;
        if (y0 <= ys.at(-1) && y1 < ys.at(-1) && y0 < ys.at(-1) - 2 * height) continue;
      }
    }
    if (seamIds.has(o.id) && shape && y1 - y0 <= 2 && !shape.stroke) continue;
    const snap = shape && (border || shape.fill) ? 1.1 : 0;
    const adjacent =
      scope.wideBelow && (o.x1 <= scope.left || o.x0 >= scope.right) && y0 > ys[0] + 1;
    if (!adjacent && y1 <= at + snap && y0 < at - snap && !frameSides.has(o.id)) continue;
    if ((adjacent || y0 >= at - snap) && !frameSides.has(o.id)) {
      move.push(o.id);
    } else if (
      shape &&
      (scope.frames.has(o.id) ||
        (merged && border) ||
        near(shape.x0, shape.x1) ||
        (abs(shape.x1 - shape.x0) <= 2 && shape.fill && !shape.stroke))
    ) {
      stretch.push({ id: o.id, top: y0, bottom: y1 });
      extended.add(o.id);
    } else if (merged && o.kind === 2 && shapes.has(o.id)) {
      // 여러 선을 묶은 도형은 경계 아래의 점만 옮긴다. 잘려 보이던 도형이면 가려진 선이 드러난다
      if (!shape && cutByClip(o)) why ||= "이동 범위 클리핑";
      stretch.push({ id: o.id, top: y0, bottom: y1 });
      extended.add(o.id);
      if (!shape) {
        overflow ||= o.y1 < scope.end && o.y1 + height > page.height;
        continue;
      }
    } else if (merged && o.kind !== FORM) {
      // 글자·이미지·그림은 나눌 수 없으므로 더 많이 걸친 쪽의 행을 따라간다
      if ((y0 + y1) / 2 < at) continue;
      move.push(o.id);
    } else {
      why ||= "삽입 경계 횡단 개체";
      continue;
    }
    if (cutByClip(o) || cutByClip(o, height, extended.has(o.id))) {
      if (o.clip && o.clip.y0 >= at && o.clip.y1 + height <= page.height && !extended.has(o.id))
        moveClips.push(o.id);
      else if (clips) moveClips.push(o.id);
      else why ||= "이동 범위 클리핑";
    }
    overflow ||= o.y1 + height > page.height;
  }
  const moved = new Set(move);
  // 칸 사각형은 한 개체로 이동하므로 경계 양쪽의 선을 각각 보완한다.
  for (const e of seam) {
    const next = moved.has(e.id);

    if (
      next &&
      seam.some((b) => !moved.has(b.id) && near(b.p, e.p) && near(b.a, e.a) && near(b.b, e.b))
    )
      continue;
    const pos = next ? e.p : e.p + height;
    const x0 = xs.find((x) => x < e.a && e.a - x <= 1.1) ?? e.a;
    const x1 = xs.find((x) => x > e.b && x - e.b <= 1.1) ?? e.b;
    draw.push({ x0, x1, y0: pos, y1: pos, source: e.id });
  }
  // 새 행의 칸은 본뜰 행(model)을 따른다. 가로로 합친 칸을 지나는 자리에는 세로선이 없다
  const bounds = grid.cells.filter((c) => c.row <= model && c.row + c.rowSpan > model);
  const isBound = (x) => bounds.some((c) => near(c.x0, x) || near(c.x1, x));
  for (const axis of v) {
    if (axis.open || (merged && !isBound(axis.pos))) continue;
    const passes = (e) => extended.has(e.id) && e.a < at + 1.6 && e.b > at + 1.6;
    if (merged && axis.parts.some(passes)) continue;
    const sources = axis.parts.filter((e) => e.a < at && e.b >= at - 1.1 && !moved.has(e.id));
    if (!sources.length && model !== index) {
      const lower = axis.parts.find((e) => near(e.a, at) && e.b > at + 1.6);
      if (lower) {
        draw.push({ x0: lower.p, x1: lower.p, y0: at, y1: at + height, source: lower.id });
        continue;
      }
    }
    if (!sources.length) why ||= "연장할 세로선 없음";
    const drawn = new Set();
    for (const e of sources) {
      const longer = extended.has(e.id) && !(merged && e.b <= at + 1.6);
      if (longer || drawn.has(e.p)) continue;
      drawn.add(e.p);
      draw.push({ x0: e.p, x1: e.p, y0: e.b, y1: Math.max(e.b, at) + height, source: e.id });
    }
  }
  if (overflow) why ||= "쪽 넘침";
  return {
    index,
    at,
    height,
    overflow,
    canAdd: !why,
    reason: why || "온전한 행과 이동 공간 확보",
    move,
    moveAnnotations,
    moveClips,
    stretch,
    draw,
    region: {
      left: scope.side ? scope.left : -Infinity,
      right: scope.side ? scope.right : Infinity,
      end: scope.end,
    },
  };
}

function table(page, grid, lines, shapes, inventory, missing) {
  const { xs, ys, cells, edges, valid, open } = grid;
  let why = "";
  let edit = "";
  if (
    ys.length === 3 &&
    ys[1] - ys[0] > page.height * 0.75 &&
    xs.at(-1) - xs[0] > page.width * 0.85 &&
    cells[0]?.colSpan === xs.length - 1
  )
    why = "쪽 외곽선과 꼬리말";
  if (!valid) why = "불완전한 경계";
  if (edges.some((e) => e.dashed || e.color?.[3] === 0)) why ||= "점선 또는 투명 경계";
  if (grid.inferred) edit = "배경으로 추정한 칸 경계";
  if (grid.spacers.length) edit = "행 사이 여백";
  if (page.unsafe) edit = "개체 정보 불완전";
  if (edges.some((e) => inForm(e.id))) edit ||= "폼 내부 경계";
  if (edges.some((e) => e.complex || !shapes.get(e.id))) edit ||= "복합 경로";
  if (edges.some((e) => !inventory.has(e.id))) edit ||= "경계 개체 정보 불완전";
  if (edges.some((e) => cutByClip(inventory.get(e.id)))) edit ||= "경계 클리핑";
  if (edges.some((e) => e.vertical && (e.a < ys[0] - 2 || e.b > ys.at(-1) + 2)))
    edit ||= "표 밖 세로선";
  const occupied = new Set();
  let filled = 0;
  let crossing = 0;
  for (const cell of cells) cell.ids = [];
  for (const line of lines) {
    if (!inside(line.y, ys[0], ys.at(-1)) || line.x1 <= xs[0] || line.x0 >= xs.at(-1)) continue;
    const touched = new Set();
    for (const c of line.chars) {
      if (!c.char.trim()) continue;
      const x = (anchor(c) + c.x1) / 2;
      const cell = cells.find((b) => inside(line.y, b.y0, b.y1) && inside(x, b.x0, b.x1));
      if (!cell) continue;
      touched.add(cell);
      if (!cell.ids.includes(c.id)) cell.ids.push(c.id);
      occupied.add(cell.row);
    }
    if (touched.size) filled++;
    if (touched.size > 1) {
      crossing++;
      for (const c of touched) c.crossing = true;
    }
  }
  // 모눈 바탕 위에 쓴 글이다. 칸마다 글이 나뉘지 않으므로 행으로 다루면 다른 글이 섞인다
  if (crossing > filled / 2) why ||= "칸을 가로지르는 글";
  if (occupied.size < 2 || unique(cells.filter((c) => c.ids.length).map((c) => c.col)).length < 2)
    why ||= "내용 배치 근거 부족";
  const rows = ys.slice(1).map((at, index) =>
    why
      ? {
          index,
          at,
          height: at - ys[index],
          overflow: null,
          canAdd: false,
          reason: why,
          move: [],
          stretch: [],
          draw: [],
          moveAnnotations: [],
          moveClips: [],
        }
      : rowPlan(page, grid, index, edit, shapes, missing),
  );
  const merged = cells.filter((c) => c.rowSpan > 1 || c.colSpan > 1);
  const result = {
    xs,
    ys,
    cells,
    merged,
    rows,
    valid,
    open,
    auto: !why,
    reason: why || edit || "격자와 칸 내용 일치",
  };
  sources.set(result, { page, grid, shapes, missing, reason: why || edit });
  return result;
}

// 판정에 쓴 자료. 높이를 달리한 계획을 다시 세울 때 쓰고 결과에는 드러내지 않는다
const sources = new WeakMap();

/**
 * 행의 아래 경계에서 height만큼 벌리는 계획. rows[index]는 행 높이만큼 벌린 계획이다.
 * clips이면 잘리는 개체를 막지 않고 자르기 영역까지 함께 옮기는 것으로 계획한다.
 * merged를 주면 세로로 합친 칸이 지나는 행도 벌린다. 합친 칸은 그만큼 길어지고, merged에 든
 * 개체(합친 칸의 내용)는 부른 쪽이 따로 옮긴다
 */
export function planGap(table, index, height, { merged, model } = {}) {
  const { page, grid, shapes, missing, reason } = sources.get(table);
  const known = new Set(page.objects?.map((o) => o.id));
  const movable = GAP_CAN_MOVE.has(reason) && grid.edges.every((e) => known.has(e.id));
  const why = movable ? "" : reason;
  const options = { height, clips: true, merged, model };
  return rowPlan(page, grid, index, why, shapes, missing, options);
}

/** 행을 벌릴 때는 도형의 점을 옮기므로 문제가 되지 않는 사유 */
const GAP_CAN_MOVE = new Set(["경계 클리핑", "복합 경로"]);

/** 표가 늘 때 함께 움직이는 범위와 개체의 모양 */
export function tableScope(table, height) {
  const { page, grid, shapes } = sources.get(table);
  return { page, shapes, borders: grid.edges, ...movement(page, grid, height, shapes) };
}

// 반복 정렬만 확인된 영역은 글과 칸의 자동 편집 대상에서 분리한다.
function unruled(lines, tables) {
  const bands = [];
  for (const line of lines) {
    if (
      tables.some(
        (t) => inside(line.y, t.ys[0], t.ys.at(-1)) && inside(line.x0, t.xs[0], t.xs.at(-1)),
      )
    )
      continue;
    if (!bands.length || !near(bands.at(-1)[0].y, line.y)) bands.push([]);
    bands.at(-1).push(line);
  }
  for (let i = 0; i < bands.length; i++) {
    const first = bands[i];
    if (first.length < 2) continue;
    let j = i + 1;
    while (
      j < bands.length &&
      bands[j].length === first.length &&
      bands[j][0].y - bands[j - 1][0].y < first[0].size * 5 &&
      bands[j].every((l, k) => abs(l.x0 - first[k].x0) < 2 && l.chars.length < 18)
    )
      j++;
    if (j - i < 3) continue;
    const group = bands.slice(i, j);
    const gap = (group[1][0].y - first[0].y) / 2;
    const ys = group.map((b) => b[0].y - gap);
    ys.push(group.at(-1)[0].y + gap);
    const xs = first.map((l) => l.x0);
    xs.push(Math.max(...group.map((b) => b.at(-1).x1)));
    const reason = "선 없는 정렬 후보";
    const cells = group.flatMap((band, row) =>
      band.map((l, col) => ({
        row,
        col,
        ids: l.ids,
        rowSpan: 1,
        colSpan: 1,
        x0: xs[col],
        x1: xs[col + 1],
        y0: ys[row],
        y1: ys[row + 1],
      })),
    );
    const rows = group.map((_, index) => ({
      index,
      canAdd: false,
      reason,
      at: ys[index + 1],
      height: ys[index + 1] - ys[index],
      overflow: null,
      move: [],
    }));
    tables.push({ xs, ys, cells, merged: [], rows, auto: false, unruled: true, reason });
    i = j - 1;
  }
}

// 쪽 회전과 글자 방향이 상쇄될 때 화면의 가로쓰기 좌표로 통일한다.
export function orient(page) {
  const r = page.rotation;
  if (![90, 180, 270].includes(r)) return page;
  const aligned = page.chars.filter((c) => abs(((c.rotation + r + 540) % 360) - 180) < 0.5);
  if (aligned.length <= page.chars.length / 2) return page;
  const { width: w, height: h } = page;
  const point = (x, y) => (r === 270 ? [y, w - x] : r === 90 ? [h - y, x] : [w - x, h - y]);
  function rotate(o) {
    if (o.unknown) return o;
    const [a, b] = point(o.x0, o.y0),
      [c, d] = point(o.x1, o.y1);
    const item = {
      ...o,
      x0: Math.min(a, c),
      y0: Math.min(b, d),
      x1: Math.max(a, c),
      y1: Math.max(b, d),
    };
    if (o.clip) item.clip = rotate(o.clip);
    return item;
  }
  const chars = page.chars.map((c) => {
    const [x, baseline] = point(anchor(c), c.baseline);
    return { ...rotate(c), x, baseline, rotation: ((c.rotation + r + 540) % 360) - 180 };
  });
  return {
    ...page,
    width: r === 180 ? w : h,
    height: r === 180 ? h : w,
    chars,
    objects: page.objects?.map(rotate),
    rects: page.rects?.map(rotate),
    lines: page.lines?.map(rotate),
    annotations: page.annotations?.map(rotate),
    rotation: 0,
  };
}

const sameItems = (a, b) => a?.length === b?.length && !!a?.every((item, i) => item === b[i]);

/** 선과 면의 짜임. 글만 바뀐 쪽을 다시 판정할 때는 앞서 찾은 것(memo)을 그대로 쓴다 */
function skeleton(input, page, memo) {
  const turned = page !== input;
  const same = memo.turned === turned && sameItems(memo.lines, input.lines);
  if (same && sameItems(memo.rects, input.rects)) return memo;
  const edges = borders(page);
  const shapes = new Map();
  for (const s of [...(page.lines ?? []), ...(page.rects ?? [])]) {
    shapes.set(s.id, shapes.has(s.id) ? null : s);
  }
  return Object.assign(memo, {
    turned,
    lines: input.lines,
    rects: input.rects,
    edges,
    shapes,
    uprights: edges.filter((e) => e.vertical),
    groups: connected(edges, 1.2, page),
  });
}

/** memo는 같은 쪽을 되풀이해 판정할 때 이어 쓰는 빈 객체다 */
export function analyze(input, memo = {}) {
  const page = orient(input);
  const { edges, shapes, uprights, groups } = skeleton(input, page, memo);
  const lines = readLines(page.chars, uprights, true);
  const inventory = new Map(page.objects?.map((o) => [o.id, o]));
  const missing = [];
  for (const c of page.chars) {
    if (!inventory.has(c.id) && !inForm(c.id) && c.char.trim()) missing.push(c.y1 ?? c.baseline);
  }
  for (const s of [...(page.lines ?? []), ...(page.rects ?? [])]) {
    if (!inventory.has(s.id) && !inForm(s.id)) missing.push(Math.max(s.y0, s.y1));
  }
  const tables = [];
  for (const g of grids(edges, 1.2, page, groups)) {
    const parts = g.valid ? [] : nestedGrids(g, page);
    const children = parts
      .map((child) => table(page, child, lines, shapes, inventory, missing))
      .filter((t) => t.auto);
    if (children.length) tables.push(...children);
    else tables.push(table(page, g, lines, shapes, inventory, missing));
  }
  for (const grid of filledGrids(page, edges)) {
    const t = table(page, grid, lines, shapes, inventory, missing);
    if (
      !t.auto ||
      tables.some(
        (old) =>
          old.auto &&
          inside(t.ys[0], old.ys[0], old.ys.at(-1)) &&
          inside(t.xs[0], old.xs[0], old.xs.at(-1)),
      )
    )
      continue;
    tables.push(t);
  }
  unruled(lines, tables);
  // 행을 넣거나 빼도 표의 번호가 바뀌지 않도록 위에 있는 것부터 센다
  const top = (t) => Math.round(t.ys[0]);
  tables.sort((a, b) => top(a) - top(b) || a.xs[0] - b.xs[0]);
  return {
    rotation: page === input ? 0 : input.rotation,
    width: page.width,
    height: page.height,
    lines,
    tables,
    paragraphs: paragraphs(
      lines,
      page,
      tables,
      edges.filter((e) => !e.vertical),
      inventory,
    ),
  };
}
