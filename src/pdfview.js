// 코단스 — PDF 열람: 배율, 글자 찾기, 쪽 목록·목차, 쪽 이동, 회전, 두 쪽 보기, 양식 입력, 암호 문서 (2026-12-14, PC도 같은 화면으로 2026-12-24)
// PDF를 처음 열 때만 불러온다
import "./pdfview.css";
import { openPdfTask, pdfErrorText, pdfjs } from "./pdfengine.js";
import { IS_ANDROID, openLink } from "./platform.js";
import { dragPan } from "./dragpan.js";
import { createPageNav } from "./pagenav.js";
import { el, iconButton, setChildren } from "./ui.js";
import { makeFitButton, makeZoomButton, tellZoom, wheelZoom } from "./zoom.js";

const viewerParts = import("pdfjs-dist/legacy/web/pdf_viewer.mjs");

const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
const DOUBLE_TAP_MS = 300;
/** 첫 쪽 위 여백(pdfview.css의 padding-top) */
const TOP_GAP = 14;
/** 양식 칸을 이만큼 멈추면 채운 내용을 보관한다 */
const FORM_DELAY_MS = 1000;

const distance = ([a, b]) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
const middle = ([a, b]) => [(a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2];

/**
 * stage 안에 PDF를 그린다. source는 { url } 또는 { data }, place는 앞서 보던 쪽, zoom은 앞서 보던 배율(없으면 폭에 맞춘다).
 * onPlace는 쪽이 바뀔 때마다, onForm은 양식 칸을 채우기 시작할 때 부르고, keepForm(바이트)에 채운 PDF를 넘긴다.
 * onForm·keepForm이 없으면 양식 칸을 채울 수 없다. print·reload·openOutside는 있는 것만 단추로 놓는다.
 * 돌려주는 것: close, controls(찾기·쪽 이동·키), zoomer(zoom.js), flush(채우던 양식을 바로 보관)
 */
export async function openPdf(stage, options) {
  const { source, name, place, zoom: firstZoom, onPlace, print, reload, openOutside } = options;
  const { onForm, keepForm } = options;
  const { EventBus, PDFViewer, PDFLinkService, PDFFindController } = await viewerParts;
  const container = el("div.pdf-scroll", { tabIndex: 0 }, [el("div.pdfViewer")]);
  const eventBus = new EventBus();
  const linkService = new PDFLinkService({ eventBus, externalLinkTarget: 2 });
  const findController = new PDFFindController({ eventBus, linkService });
  const viewer = new PDFViewer({
    container,
    viewer: container.firstChild,
    eventBus,
    linkService,
    findController,
    annotationMode: keepForm ? pdfjs.AnnotationMode.ENABLE_FORMS : pdfjs.AnnotationMode.ENABLE,
    annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
    removePageBorders: true,
  });
  linkService.setViewer(viewer);

  /* ── 윗줄 ── */

  const nav = createPageNav(stage, {
    scroller: container,
    get count() {
      return viewer.pagesCount;
    },
    get current() {
      return viewer.currentPageNumber;
    },
    // 두 쪽 보기에서는 두 쪽씩 넘어간다
    step: (direction) => (direction > 0 ? viewer.nextPage() : viewer.previousPage()),
    goTo: (page) => (viewer.currentPageNumber = page),
    size: (page) => viewer.getPageView(page - 1).viewport,
    stamp: () => `${viewer.pagesRotation}`,
    paint: paintPage,
  });
  const listButton = nav.makeToggle();
  listButton.dataset.outline = "";
  const pager = nav.makePager();
  const findBar = el("div.preview-bar.pdf-find", { hidden: true });
  const spreadButton = iconButton("book", "두 쪽 보기", () => {
    viewer.spreadMode = viewer.spreadMode ? 0 : 1;
    spreadButton.classList.toggle("on", Boolean(viewer.spreadMode));
    if (fitted) fit(fitted);
  });
  const turnButton = iconButton("turn", "시계 방향 회전", () => {
    viewer.pagesRotation = (viewer.pagesRotation + 90) % 360;
    if (fitted) fit(fitted);
    nav.refresh();
  });
  const zoomButton = makeZoomButton(() => zoomer);
  const fitButton = makeFitButton(() => zoomer);
  const pan = dragPan(container);
  const handButton = pan.makeButton();
  for (const button of [fitButton.button, handButton, turnButton, spreadButton]) {
    button?.classList.add("pdf-wide");
  }
  const bar = el("div.preview-bar.pdf-bar", {}, [
    listButton,
    el("span.preview-address.file-name", {}, name),
    pager.node,
    zoomButton.button,
    el("i.bar-line"),
    handButton,
    fitButton.button,
    turnButton,
    spreadButton,
    el("i.bar-line"),
    iconButton("search", "PDF에서 찾기 (Ctrl+F)", () => toggleFind()),
    print && iconButton("printer", "인쇄", print),
    reload && iconButton("refresh", "새로고침", reload),
    openOutside && iconButton("external", "다른 앱으로 열기", openOutside),
  ]);
  const loading = el("p.preview-empty", {}, "PDF를 여는 중…");
  stage.replaceChildren(bar, findBar, loading);

  /** 쪽 목록의 작은 그림 */
  async function paintPage(number, width) {
    const page = await pdf.getPage(number);
    const rotation = (page.rotate + viewer.pagesRotation) % 360;
    const scale = width / page.getViewport({ scale: 1, rotation }).width;
    const viewport = page.getViewport({ scale, rotation });
    const canvas = el("canvas", { width, height: Math.round(viewport.height) });
    await page.render({ canvas, viewport }).promise;
    return canvas;
  }

  /* ── 찾기 ── */

  const query = el("input.field", {
    type: "search",
    placeholder: "PDF에서 찾기",
    spellcheck: false,
  });
  const matches = el("span.pdf-matches");

  function find(again = false, backwards = false) {
    eventBus.dispatch("find", {
      source: query,
      type: again ? "again" : "",
      query: query.value,
      highlightAll: true,
      findPrevious: backwards,
    });
  }

  /** open을 주면 닫지 않고 찾을 말만 고르게 한다(Ctrl+F) */
  function toggleFind(open = false) {
    if (open === true && !findBar.hidden) return query.select();
    findBar.hidden = !findBar.hidden;
    if (findBar.hidden) eventBus.dispatch("findbarclose", { source: query });
    else query.focus();
  }

  query.addEventListener("input", () => find());
  query.addEventListener("keydown", (event) => {
    if (event.key === "Enter") find(true, event.shiftKey);
    if (event.key === "Escape") toggleFind();
  });
  const showMatches = ({ matchesCount }) => {
    const { current, total } = matchesCount;
    matches.textContent = query.value ? (total ? `${current} / ${total}` : "없음") : "";
  };
  eventBus.on("updatefindmatchescount", showMatches);
  eventBus.on("updatefindcontrolstate", showMatches);
  setChildren(
    findBar,
    query,
    matches,
    iconButton("chevronUp", "이전 결과", () => find(true, true)),
    iconButton("chevronDown", "다음 결과", () => find(true)),
    iconButton("close", "찾기 닫기", () => toggleFind()),
  );

  /* ── 배율 ── */

  /**
   * 맞춰 둔 상태의 이름. 창이나 목록 때문에 폭이 바뀌면 다시 맞춘다.
   * auto는 손대지 않은 처음 배율로, 폭에 맞추되 PC에서는 100%를 넘기지 않는다
   */
  let fitted = "auto";
  let pinch = null;
  let lastTap = 0;

  const fit = (how = "page-width") => {
    fitted = how;
    viewer.currentScaleValue = how === "auto" ? "page-width" : how;
    if (how === "auto" && !IS_ANDROID && viewer.currentScale > 1) viewer.currentScale = 1;
  };

  /** pdf.js는 기준점을 감싼 칸(offsetParent) 안의 자리로 받는다. 화면 자리를 주면 옆 칸에서 엉뚱한 곳이 커진다 */
  function rescale(scaleFactor, x, y) {
    const { left, top } = container.getBoundingClientRect();
    const [innerTop, innerLeft] = viewer.containerTopLeft;
    viewer.updateScale({
      scaleFactor,
      origin: [x - left + innerLeft, y - top + innerTop],
      drawingDelay: 300,
    });
  }

  const zoomer = {
    min: MIN_SCALE,
    max: MAX_SCALE,
    get value() {
      return viewer.currentScale || 1;
    },
    set(value, at) {
      fitted = null;
      const box = container.getBoundingClientRect();
      const x = at ? at.clientX : box.left + box.width / 2;
      const y = at ? at.clientY : box.top + box.height / 3;
      rescale(value / viewer.currentScale, x, y);
    },
    fits: [
      { label: "폭에 맞춤", run: () => fit() },
      { label: "쪽에 맞춤", run: () => fit("page-fit") },
    ],
    get fitsWidth() {
      return fitted === "page-width" || (fitted === "auto" && zoomer.value !== 1);
    },
    /** 다시 열 때 이어 갈 배율 */
    get kept() {
      return fitted || viewer.currentScale;
    },
  };
  eventBus.on("scalechanging", () => {
    zoomButton.update();
    fitButton.update();
    requestAnimationFrame(pan.update);
    tellZoom();
  });
  container.addEventListener(
    "wheel",
    (event) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      event.stopPropagation();
      wheelZoom(zoomer, event.deltaY, event);
    },
    { passive: false },
  );

  function zoom(scaleFactor, origin) {
    const next = viewer.currentScale * scaleFactor;
    if (next < MIN_SCALE || next > MAX_SCALE) return;
    fitted = null;
    rescale(scaleFactor, ...origin);
  }

  const onTouchMove = (event) => {
    if (!pinch || event.touches.length !== 2) return;
    event.preventDefault();
    const now = distance(event.touches);
    const factor = now / pinch;
    if (Math.abs(factor - 1) < 0.02) return;
    pinch = now;
    zoom(factor, middle(event.touches));
  };
  container.addEventListener("touchstart", (event) => {
    pinch = event.touches.length === 2 ? distance(event.touches) : null;
  });
  container.addEventListener("touchmove", onTouchMove, { passive: false });
  container.addEventListener("touchend", () => (pinch = null));

  // 웹 주소는 기본 브라우저로(문서 안 이동은 pdf.js가 한다). 두 번 두드리기는 폭 맞춤 ↔ 두 배
  container.addEventListener("click", (event) => {
    const link = event.target.closest("a");
    if (/^(https?|mailto):/i.test(link?.getAttribute("href") || "")) {
      event.preventDefault();
      openLink(link.href);
      return;
    }
    if (!IS_ANDROID) return;
    const quick = event.timeStamp - lastTap < DOUBLE_TAP_MS;
    lastTap = quick ? 0 : event.timeStamp;
    if (!quick || link) return;
    if (fitted) zoom(2, [event.clientX, event.clientY]);
    else fit();
  });

  // 화면을 돌리거나 폴더블을 펴면 폭을 다시 맞추고 보던 쪽을 지킨다
  let width = 0;
  let begun = false;
  const resized = new ResizeObserver(() => {
    if (!viewer.pagesCount || !container.clientWidth || container.clientWidth === width) return;
    if (!begun) {
      begin();
      return;
    }
    width = container.clientWidth;
    const atTop = container.scrollTop < TOP_GAP;
    // 폭을 맞추면 pdf.js가 보던 자리(쪽 안의 높이까지)를 지킨다
    if (fitted) fit(fitted);
    // 맨 위를 보던 중이면 첫 쪽 위 여백까지 그대로 보이게 한다
    if (atTop) container.scrollTop = 0;
    viewer.update();
  });

  /* ── 양식 입력: 채운 내용은 저장하지 않은 수정으로 넘긴다 ── */

  let formTimer = 0;
  let filling = false;
  let keeping = Promise.resolve();

  function keep() {
    if (!filling) return keeping;
    filling = false;
    keeping = pdf.saveDocument().then(keepForm);
    return keeping;
  }

  async function flush() {
    clearTimeout(formTimer);
    // 입력 칸은 초점을 잃을 때 값을 넘긴다
    if (container.contains(document.activeElement)) document.activeElement.blur();
    await keep();
  }

  function watchForm() {
    if (!keepForm) return;
    pdf.annotationStorage.onSetModified = () => {
      filling = true;
      onForm();
      clearTimeout(formTimer);
      // 치는 중인 칸의 초점은 뺏지 않는다
      formTimer = setTimeout(keep, FORM_DELAY_MS);
    };
  }

  /* ── 목차 ── */

  async function fillOutline() {
    const flat = (list, depth) =>
      list.flatMap(({ title, dest, url, items }) => [
        {
          title,
          depth,
          go: () => (dest ? linkService.goToDestination(dest) : url && openLink(url)),
        },
        ...flat(items, depth + 1),
      ]);
    nav.setOutline(flat((await pdf.getOutline()) ?? [], 0));
  }

  /* ── 열기 ── */

  const task = openPdfTask(source);
  const close = () => {
    clearTimeout(formTimer);
    resized.disconnect();
    pan.close();
    nav.close();
    viewer.setDocument(null);
    task.destroy();
  };

  let pdf;
  try {
    pdf = await task.promise;
  } catch (error) {
    close();
    throw new Error(pdfErrorText(error));
  }

  /** 처음 배율과 자리. 읽는 동안 다른 탭으로 갔으면 폭을 알 수 없어, 돌아와 보일 때 정한다 */
  function begin() {
    if (!container.clientWidth) return;
    begun = true;
    nav.start();
    width = container.clientWidth;
    if (typeof firstZoom === "number") {
      fitted = null;
      viewer.currentScale = firstZoom;
    } else {
      fit(firstZoom || "auto");
    }
    if (place > 1 && place <= pdf.numPages) viewer.currentPageNumber = place;
    // pdf.js는 첫 쪽의 윗변에 맞춰 두어 그 위 여백이 가려진다
    else requestAnimationFrame(() => (container.scrollTop = 0));
    nav.refresh();
  }

  stage.replaceChildren(bar, findBar, ...nav.parts, container);
  eventBus.on("pagesinit", begin);
  // 쪽마다 크기가 다른 문서는 다 읽은 뒤에야 비율을 안다
  eventBus.on("pagesloaded", nav.refresh);
  eventBus.on("pagechanging", ({ pageNumber }) => {
    nav.update();
    onPlace(pageNumber);
  });
  viewer.setDocument(pdf);
  linkService.setDocument(pdf);
  resized.observe(container);
  watchForm();
  fillOutline().catch(() => {});
  return { close, flush, zoomer, controls: { find: toggleFind, nav, pager, pan, keys: nav.keys } };
}
