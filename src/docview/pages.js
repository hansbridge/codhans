import { el } from "../ui.js";

const content = (page) => page.root.querySelector(".textLayer") || page.root;

// 서식이나 줄 경계에서 나뉜 단어도 한 번에 찾는다.
function matches(page, query) {
  const tree = document.createTreeWalker(content(page), NodeFilter.SHOW_TEXT);
  const runs = [];
  let text = "";
  while (tree.nextNode()) {
    const node = tree.currentNode;
    if (node.parentElement?.closest("style,defs,title,desc")) continue;
    runs.push({ node, start: text.length });
    text += node.data;
  }
  const hits = [];
  const literal = query.replace(/[.*+?^$()|[\]\\]/g, "\\$&"),
    pattern = page.el.classList.contains("dv-pdf")
      ? literal.replace(/([가-힣])(?=[가-힣])/gu, "$1\\s*")
      : literal;
  const re = new RegExp(pattern, "igu");
  let i = 0;
  for (const match of text.matchAll(re)) {
    const start = match.index,
      end = start + match[0].length;
    while (runs[i + 1]?.start <= start) i++;
    const first = runs[i];
    while (runs[i + 1]?.start < end) i++;
    const last = runs[i];
    hits.push(() => {
      const range = new Range();
      range.setStart(first.node, start - first.start);
      range.setEnd(last.node, end - last.start);
      return range;
    });
  }
  return hits;
}

export function pageView(
  { book, stage, side, signal, onPlace, place = 1, slide, mobile, show, updateZoom },
  { pages, outline = [] },
) {
  if (!pages.length) throw Error("빈 문서");
  const container = book.shadowRoot || book;
  const count = pages.length;
  let index = Math.max(0, Math.min(count - 1, place - 1));
  let scale = 1,
    fit = true,
    single = slide && !mobile;
  let lastQuery = "",
    hits = [],
    current = -1;
  const wrappers = pages.map(({ el: node, width, height }) => {
    const wrap = el("div.dv-page");
    node.replaceWith(wrap);
    wrap.append(node);
    Object.assign(node.style, {
      transformOrigin: "0 0",
      width: width + "px",
      height: height + "px",
      margin: "0",
      position: "relative",
    });
    return wrap;
  });
  const css = el(
    "style",
    {},
    ".dv-page{position:relative;margin:0 auto 14px;background:#fff;box-shadow:0 1px 6px #0003;overflow:clip;color:#000;user-select:text;-webkit-user-select:text}.dv-page[hidden]{display:none}.dv-hit{position:absolute;background:#ffc40066;outline:1px solid #ce6c06;pointer-events:none;z-index:5}",
  );
  container.prepend(css);
  const buttons = [];
  function changed(next) {
    index = next;
    show(index + 1, count, single);
    onPlace?.(index + 1);
    buttons.forEach((b, i) => b.setAttribute("aria-current", String(i === index)));
    if (slide && buttons[index] && !side.hidden) {
      const btn = buttons[index];
      const y = btn.offsetTop;
      if (y < side.scrollTop || y + btn.offsetHeight > side.scrollTop + side.clientHeight)
        side.scrollTop = y;
    }
  }
  function mark() {
    container.querySelectorAll(".dv-hit").forEach((n) => n.remove());
    const hit = hits[current];
    if (!hit) return;
    const wrap = wrappers[hit.page];
    const rect = wrap.getBoundingClientRect();
    for (const r of hit.range().getClientRects()) {
      const m = el("div.dv-hit");
      Object.assign(m.style, {
        left: r.left - rect.left + "px",
        top: r.top - rect.top + "px",
        width: r.width + "px",
        height: r.height + "px",
      });
      wrap.append(m);
    }
  }
  function layout() {
    const w = Math.max(1, stage.clientWidth - (stage.clientWidth < 600 ? 8 : 40));
    const h = Math.max(1, stage.clientHeight - 32);
    const page = pages[index];
    if (fit)
      scale = single
        ? Math.min(w / page.width, h / page.height)
        : Math.min(slide ? Infinity : 1, w / Math.max(...pages.map((p) => p.width)));
    scale = Math.max(0.05, Math.min(8, scale));
    pages.forEach(({ el, width, height }, i) => {
      const wrap = wrappers[i];
      wrap.hidden = single && i !== index;
      wrap.style.width = width * scale + "px";
      wrap.style.height = height * scale + "px";
      el.style.transform = "scale(" + scale + ")";
    });
    book.style.paddingTop = single ? Math.max(0, (h - page.height * scale) / 2) + "px" : "";
    updateZoom(scale);
    mark();
  }
  const top = (i) => wrappers[i].getBoundingClientRect().top - stage.getBoundingClientRect().top;
  function jump(n) {
    const next = Math.max(0, Math.min(count - 1, Math.trunc(+n) - 1));
    if (!Number.isFinite(next)) return;
    changed(next);
    if (single) layout();
    stage.scrollTop = single ? 0 : stage.scrollTop + top(index) - 8;
  }
  function zoom(value, x = stage.clientWidth / 2, y = stage.clientHeight / 2) {
    const old = scale;
    const before = wrappers[index].getBoundingClientRect();
    const box = stage.getBoundingClientRect();
    fit = !value;
    if (value) scale = value;
    layout();
    const after = wrappers[index].getBoundingClientRect();
    stage.scrollLeft += after.left - before.left + (x + box.left - before.left) * (scale / old - 1);
    stage.scrollTop += after.top - before.top + (y + box.top - before.top) * (scale / old - 1);
  }
  function find(query, step = 0) {
    if (lastQuery !== query) {
      lastQuery = query;
      hits = query
        ? pages.flatMap((page, i) => matches(page, query).map((range) => ({ page: i, range })))
        : [];
      current = Math.max(
        0,
        hits.findIndex((h) => h.page >= index),
      );
    } else if (hits.length) current = (current + step + hits.length) % hits.length;
    if (hits.length) jump(hits[current].page + 1);
    mark();
    container.querySelector(".dv-hit")?.scrollIntoView({ block: "center", inline: "center" });
    return { index: hits.length ? current + 1 : 0, total: hits.length };
  }
  function selection(page) {
    const root = content(page).getRootNode();
    return root.getSelection?.() || window.getSelection();
  }
  function selected() {
    for (const page of pages) {
      const sel = selection(page);
      if (!sel?.rangeCount || sel.isCollapsed) continue;
      const range = sel.getRangeAt(0);
      if (!range.intersectsNode(content(page))) continue;
      if (page.copy) return page.copy(range);
      if (page.root.localName === "svg" && range.toString() === page.root.textContent)
        return page.text;
      if (page.el.localName === "section") {
        const fragment = range.cloneContents();
        if (fragment.querySelector("tr")) {
          for (const tr of fragment.querySelectorAll("tr")) {
            const row = [...tr.cells]
              .map((cell) => cell.textContent.trim() + "\t".repeat(cell.colSpan - 1))
              .join("\t");
            tr.replaceWith(row + "\n");
          }
          for (const p of fragment.querySelectorAll("p")) p.append("\n");
          return fragment.textContent.trim();
        }
      }
      return sel.toString();
    }
    return "";
  }
  function selectAll() {
    const page = pages[index];
    const sel = selection(page);
    const range = new Range();
    if (slide || page.copy) range.selectNodeContents(content(page));
    else {
      range.setStartBefore(content(pages[0]));
      range.setEndAfter(content(pages.at(-1)));
    }
    sel.removeAllRanges();
    sel.addRange(range);
  }
  function mode() {
    single = !single;
    fit = true;
    layout();
    jump(index + 1);
  }
  function visit(n) {
    if (mobile) side.hidden = true;
    jump(n);
    stage.focus({ preventScroll: true });
  }
  if (slide) {
    side.hidden = mobile;
    pages.forEach((page, i) => {
      const btn = el("button", { type: "button", onclick: () => visit(i + 1) }, [
        el("span", {}, String(i + 1)),
      ]);
      const preview = el("div.dv-thumb");
      preview.style.aspectRatio = page.width + "/" + page.height;
      const root = preview.attachShadow({ mode: "open" });
      btn.append(preview);
      buttons.push(btn);
      side.append(btn);
      Promise.resolve(page.thumbnail())
        .then((node) => {
          if (signal.aborted) return;
          node.style.cssText = "display:block;width:100%;height:100%;pointer-events:none";
          root.append(node);
        })
        .catch(() => {
          preview.textContent = "미리보기 없음";
        });
    });
  } else {
    for (const item of outline)
      side.append(
        el("button", { type: "button", onclick: () => visit(item.page + 1) }, item.title),
      );
  }
  const resize = new ResizeObserver(() => {
    if (stage.clientWidth && fit) zoom();
  });
  resize.observe(stage);
  signal.addEventListener("abort", () => resize.disconnect(), { once: true });
  let scheduled = false;
  stage.addEventListener(
    "scroll",
    () => {
      if (single || scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        if (signal.aborted || single || !stage.clientHeight) return;
        let lo = 0,
          hi = count;
        while (lo + 1 < hi) {
          const mid = (lo + hi) >> 1;
          if (top(mid) <= stage.clientHeight * 0.35) lo = mid;
          else hi = mid;
        }
        if (lo !== index) changed(lo);
      });
    },
    { signal },
  );
  layout();
  jump(index + 1);
  return {
    jump,
    mode,
    zoom,
    find,
    selectAll,
    selected,
    pages,
    image: () => pages[index].image(),
    hasList: side.childElementCount > 0,
  };
}
