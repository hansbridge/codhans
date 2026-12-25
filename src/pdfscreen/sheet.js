// 코단스 — PDF 편집 화면의 바탕: 쪽을 늘어놓고 보이는 쪽만 그리며, 배율·스크롤·좌표를 맡는다 (2026-12-24)
import { el } from "../ui.js";
import { pinchZoom, wheelZoom } from "../zoom.js";

/** 100%에서 1pt가 차지하는 화면 px */
const PX_PER_PT = 96 / 72;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 8;
/** 쪽 하나를 통째로 그리는 최대 화소 수. 넘으면 보이는 부분만 따로 또렷하게 그린다 */
const MAX_PIXELS = 12_000_000;
/** 보이는 쪽에서 이만큼 떨어지면 그림을 버린다 */
const KEEP_PAGES = 4;

const ignored = new Set(["aborted", "closed"]);

/**
 * pdf는 pdfedit의 문서, onPage는 보고 있는 쪽이 바뀔 때, onZoom은 배율이 바뀔 때 부른다.
 * 쪽 위에 얹는 것은 over(쪽)에 넣고 place(node, 상자)로 자리를 정한다. 배율이 바뀌어도 따라 움직인다
 */
export function createSheet(
  pdf,
  { onPage = () => {}, onZoom = () => {}, onDrawn = () => {} } = {},
) {
  const list = el("div.pe-pages");
  const scroller = el("div.pe-scroll", { tabIndex: 0 }, [list]);
  const byId = new Map();
  let pages = [];
  let zoom = 1;
  /** 맞춰 둔 상태(page-width, auto). auto는 손대지 않은 처음 배율로, 100%를 넘기지 않는다 */
  let fitted = null;
  let current = 0;
  /** 골라서 간 쪽. 한 화면에 여러 쪽이 보여도 이 쪽을 보고 있는 쪽으로 친다 */
  let chosen = null;
  let settleTimer = 0;

  /* ── 쪽 늘어놓기 ── */

  function makePage({ id }) {
    const over = el("div.pe-over");
    const node = el("div.pe-page", {}, [over]);
    return { id, node, over, stamp: null, canvas: null, detail: null, drawn: "", loads: new Map() };
  }

  function layout(info) {
    const kept = new Set(info.pages.map(({ id }) => id));
    for (const [id, page] of byId) {
      if (kept.has(id)) continue;
      page.task?.abort();
      byId.delete(id);
    }
    pages = info.pages.map((next, index) => {
      if (!byId.has(next.id)) byId.set(next.id, makePage(next));
      const page = byId.get(next.id);
      if (page.stamp !== next.stamp) page.loads.clear();
      Object.assign(page, next, { index });
      page.node.dataset.page = index;
      page.node.style.setProperty("--w", next.width);
      page.node.style.setProperty("--h", next.height);
      return page;
    });
    // 순서가 같으면 다시 붙이지 않는다. 다시 붙이면 입력 중이던 칸이 초점을 잃는다
    const same =
      list.childElementCount === pages.length &&
      pages.every((page, index) => list.children[index] === page.node);
    if (!same) list.replaceChildren(...pages.map(({ node }) => node));
    draw();
  }

  /* ── 쪽 내용: 한 번 읽은 것은 쪽이 바뀔 때까지 다시 쓴다 ── */

  function load(index, kind) {
    const page = pages[index];
    if (!page) return Promise.resolve([]);
    if (!page.loads.has(kind)) {
      const work = pdf[kind](index).catch((error) => {
        if (page.loads.get(kind) === work) page.loads.delete(kind);
        if (ignored.has(error.code)) return [];
        throw error;
      });
      page.loads.set(kind, work);
    }
    return page.loads.get(kind);
  }

  /* ── 그리기 ── */

  const scaleNow = () => zoom * PX_PER_PT;
  const density = () => window.devicePixelRatio || 1;

  function visibleRange() {
    const top = scroller.scrollTop;
    const bottom = top + scroller.clientHeight;
    let first = pages.findIndex(({ node }) => node.offsetTop + node.offsetHeight > top);
    if (first < 0) first = Math.max(0, pages.length - 1);
    let last = first;
    while (last + 1 < pages.length && pages[last + 1].node.offsetTop < bottom) last++;
    return [first, last];
  }

  async function paint(page, options) {
    const { width, height, rgba } = await pdf.render(page.index, options);
    const canvas = el("canvas", { width, height });
    canvas.getContext("2d").putImageData(new ImageData(rgba, width, height), 0, 0);
    return canvas;
  }

  /** 쪽 목록의 작은 그림 */
  function thumb(index, width) {
    const page = pages[index];
    return paint(page, { scale: width / page.width });
  }

  async function drawPage(page) {
    const wanted = scaleNow() * density();
    const limit = Math.sqrt(MAX_PIXELS / (page.width * page.height));
    const scale = Math.min(wanted, limit);
    const key = `${page.stamp}:${scale.toFixed(3)}`;
    if (page.drawn === key || page.drawing === key) return;
    page.task?.abort();
    page.task = new AbortController();
    page.drawing = key;
    try {
      const canvas = await paint(page, { scale, signal: page.task.signal });
      if (page.drawing !== key) return;
      canvas.className = "pe-canvas";
      page.canvas?.remove();
      page.canvas = canvas;
      page.node.prepend(canvas);
      page.drawn = key;
      if (page.detail && page.detail.stamp !== page.stamp) dropDetail(page);
      onDrawn(page.index);
    } catch (error) {
      if (!ignored.has(error.code)) page.node.dataset.error = error.message;
    } finally {
      if (page.drawing === key) page.drawing = null;
    }
  }

  function dropDetail(page) {
    page.detail?.canvas.remove();
    page.detail = null;
  }

  /** 크게 확대했을 때 보이는 부분만 화면 화소에 맞춰 다시 그린다 */
  async function drawDetail(page) {
    const k = scaleNow();
    if (k * density() * Math.sqrt(page.width * page.height) <= Math.sqrt(MAX_PIXELS)) {
      return dropDetail(page);
    }
    const view = scroller.getBoundingClientRect();
    const box = page.node.getBoundingClientRect();
    const x = Math.max(0, (view.left - box.left) / k);
    const y = Math.max(0, (view.top - box.top) / k);
    const width = Math.min(page.width, (view.right - box.left) / k) - x;
    const height = Math.min(page.height, (view.bottom - box.top) / k) - y;
    if (width <= 0 || height <= 0) return dropDetail(page);
    const { stamp } = page;
    const region = { x, y, width, height };
    const canvas = await paint(page, { scale: k * density(), region }).catch(() => null);
    if (!canvas || stamp !== page.stamp || k !== scaleNow()) return;
    dropDetail(page);
    canvas.className = "pe-detail";
    place(canvas, region);
    page.canvas?.after(canvas);
    page.detail = { canvas, stamp };
  }

  function draw() {
    if (!pages.length || !scroller.clientHeight) return;
    const [first, last] = visibleRange();
    for (const page of pages) {
      const near = page.index >= first - 1 && page.index <= last + 1;
      if (near) drawPage(page);
      else if (page.index < first - KEEP_PAGES || page.index > last + KEEP_PAGES) {
        page.task?.abort();
        page.canvas?.remove();
        dropDetail(page);
        Object.assign(page, { canvas: null, drawn: "", drawing: null });
      }
    }
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      for (let index = first; index <= last; index++) if (pages[index]) drawDetail(pages[index]);
    }, 140);
    const seen = seenPage();
    if (seen !== current && seen >= 0) {
      current = seen;
      onPage(seen);
    }
  }

  function seenPage() {
    const top = scroller.scrollTop;
    const bottom = top + scroller.clientHeight;
    const middle = pages.findLastIndex(({ node }) => node.offsetTop <= (top + bottom) / 2);
    const node = pages[chosen]?.node;
    const whole = node && node.offsetTop >= top && node.offsetTop + node.offsetHeight <= bottom;
    if (whole || middle === chosen) return chosen;
    chosen = null;
    return middle;
  }

  /* ── 자리와 좌표 ── */

  /** 쪽 위에 얹은 node를 pt 좌표의 상자에 놓는다 */
  function place(node, { x, y, width, height }) {
    node.style.left = `calc(var(--k) * ${x}px)`;
    node.style.top = `calc(var(--k) * ${y}px)`;
    if (width !== undefined) node.style.width = `calc(var(--k) * ${width}px)`;
    if (height !== undefined) node.style.height = `calc(var(--k) * ${height}px)`;
    return node;
  }

  /** 화면 자리 → { page, x, y }. inside가 아니면 쪽 밖도 가까운 쪽의 좌표로 준다 */
  function pointAt(event, index = null) {
    const k = scaleNow();
    const node =
      index === null
        ? document.elementFromPoint(event.clientX, event.clientY)?.closest(".pe-page")
        : pages[index]?.node;
    if (!node || !list.contains(node)) return null;
    const box = node.getBoundingClientRect();
    const page = Number(node.dataset.page);
    return { page, x: (event.clientX - box.left) / k, y: (event.clientY - box.top) / k };
  }

  /** 쪽 좌표의 상자 → 화면 자리 */
  function screenBox(index, { x, y, width = 0, height = 0 }) {
    const k = scaleNow();
    const box = pages[index].node.getBoundingClientRect();
    return new DOMRect(box.left + x * k, box.top + y * k, width * k, height * k);
  }

  function goTo(index) {
    const page = pages[Math.max(0, Math.min(pages.length - 1, index))];
    if (!page) return;
    scroller.scrollTop = page.node.offsetTop - 12;
    chosen = page.index;
    draw();
  }

  /** 그 자리가 보이지 않으면 보이게 한다 */
  function reveal(index, box, margin = 60) {
    if (!pages[index]) return;
    const view = scroller.getBoundingClientRect();
    const at = screenBox(index, box);
    if (at.top < view.top + margin) scroller.scrollTop += at.top - view.top - margin;
    else if (at.bottom > view.bottom - margin)
      scroller.scrollTop += at.bottom - view.bottom + margin;
    if (at.left < view.left + 16) scroller.scrollLeft += at.left - view.left - 16;
    else if (at.left > view.right - 40) scroller.scrollLeft += at.left - view.right + 80;
  }

  /* ── 배율 ── */

  function applyZoom(next, origin) {
    const view = scroller.getBoundingClientRect();
    const at = origin || {
      clientX: view.left + view.width / 2,
      clientY: view.top + view.height / 3,
    };
    const anchor = pages[current]?.node;
    const before = anchor?.getBoundingClientRect();
    const old = zoom;
    zoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
    list.style.setProperty("--k", scaleNow());
    if (before) {
      const after = anchor.getBoundingClientRect();
      const ratio = zoom / old;
      scroller.scrollLeft += after.left - (at.clientX - (at.clientX - before.left) * ratio);
      scroller.scrollTop += after.top - (at.clientY - (at.clientY - before.top) * ratio);
    }
    onZoom(zoom);
    draw();
  }

  function setZoom(next, origin) {
    fitted = null;
    applyZoom(next, origin);
  }

  function fitWidth(how = "page-width") {
    const widest = Math.max(...pages.map(({ width }) => width));
    if (!scroller.clientWidth || !Number.isFinite(widest)) return;
    const room = scroller.clientWidth - (scroller.clientWidth < 700 ? 16 : 64);
    fitted = how;
    applyZoom(room / (widest * PX_PER_PT));
  }

  function fitPage() {
    const page = pages[current];
    if (!page || !scroller.clientHeight) return;
    const wide = (scroller.clientWidth - 16) / (page.width * PX_PER_PT);
    const high = (scroller.clientHeight - 24) / (page.height * PX_PER_PT);
    setZoom(Math.min(wide, high));
    goTo(current);
  }

  const zoomer = {
    min: MIN_ZOOM,
    max: MAX_ZOOM,
    get value() {
      return zoom;
    },
    set: setZoom,
    fits: [
      { label: "폭에 맞춤", run: () => fitWidth() },
      { label: "쪽에 맞춤", run: fitPage },
    ],
    get kept() {
      return fitted || zoom;
    },
    get fitsWidth() {
      return fitted === "page-width" || (fitted === "auto" && zoom !== 1);
    },
  };

  /** 처음 열 때: 열람하던 배율을 잇는다. 없으면 폭에 맞추되 100%를 넘기지 않는다 */
  function startZoom(kept) {
    if (typeof kept === "number") return applyZoom(kept);
    if (kept === "page-width") return fitWidth();
    fitAuto();
  }

  function fitAuto() {
    const widest = Math.max(...pages.map(({ width }) => width)) * PX_PER_PT;
    if (widest + 40 > scroller.clientWidth) return fitWidth("auto");
    fitted = "auto";
    applyZoom(1);
  }

  /* ── 두 손가락 확대와 Ctrl+휠 ── */

  const pinching = pinchZoom(scroller, () => zoomer);
  scroller.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      wheelZoom(zoomer, event.deltaY, event);
    },
    { passive: false },
  );
  scroller.addEventListener("scroll", draw, { passive: true });

  let width = 0;
  const resized = new ResizeObserver(() => {
    if (!scroller.clientWidth) return;
    if (fitted && scroller.clientWidth !== width) startZoom(fitted);
    width = scroller.clientWidth;
    draw();
  });
  resized.observe(scroller);

  function close() {
    resized.disconnect();
    clearTimeout(settleTimer);
    for (const page of pages) page.task?.abort();
  }

  return {
    scroller,
    layout,
    draw,
    load,
    place,
    pointAt,
    screenBox,
    goTo,
    reveal,
    setZoom,
    zoomer,
    fitWidth,
    startZoom,
    close,
    over: (index) => pages[index]?.over,
    page: (index) => pages[index],
    canvas: (index) => pages[index]?.canvas,
    pinching,
    thumb,
    get scale() {
      return scaleNow();
    },
    get zoom() {
      return zoom;
    },
    get current() {
      return current;
    },
    get count() {
      return pages.length;
    },
  };
}
