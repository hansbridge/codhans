// 코단스 — PDF 열람: 배율, 글자 찾기, 목차, 쪽 이동, 회전, 두 쪽 보기, 양식 입력, 암호 문서 (2026-12-14, PC도 같은 화면으로 2026-12-24)
// PDF를 처음 열 때만 불러온다
import "./pdfview.css";
import { openPdfTask, pdfErrorText, pdfjs } from "./pdfengine.js";
import { IS_ANDROID, openLink } from "./platform.js";
import { el, iconButton, promptDialog, setChildren } from "./ui.js";
import { makeZoomButton, tellZoom, wheelZoom } from "./zoom.js";

const viewerParts = import("pdfjs-dist/legacy/web/pdf_viewer.mjs");

const MIN_SCALE = 0.1;
const MAX_SCALE = 8;
const DOUBLE_TAP_MS = 300;
/** 양식 칸을 이만큼 멈추면 채운 내용을 보관한다 */
const FORM_DELAY_MS = 1000;

const distance = ([a, b]) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
const middle = ([a, b]) => [(a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2];

/**
 * stage 안에 PDF를 그린다. source는 { url } 또는 { data }, place는 앞서 보던 쪽, zoom은 앞서 보던 배율(없으면 폭에 맞춘다).
 * onPlace는 쪽이 바뀔 때마다, onForm은 양식 칸을 채우기 시작할 때 부르고, keepForm(바이트)에 채운 PDF를 넘긴다.
 * onForm·keepForm이 없으면 양식 칸을 채울 수 없다. print·reload·openOutside는 있는 것만 단추로 놓는다.
 * 돌려주는 것: close, controls(찾기·쪽 이동), zoomer(zoom.js), flush(채우던 양식을 바로 보관)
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

  const tellOutline = () => document.dispatchEvent(new CustomEvent("outline-changed"));

  async function jump() {
    const wanted = Number(await promptDialog("쪽 이동", viewer.currentPageNumber, "", "이동"));
    if (wanted) viewer.currentPageNumber = Math.max(1, Math.min(viewer.pagesCount, wanted));
  }

  const pageButton = el("button.pdf-page", { type: "button", title: "쪽 이동", onclick: jump });
  const findBar = el("div.preview-bar.pdf-find", { hidden: true });
  const outline = el("nav.pdf-outline", { hidden: true });
  const outlineButton = iconButton("outline", "목차", () => {
    outline.hidden = !outline.hidden;
    outlineButton.classList.toggle("on", !outline.hidden);
    tellOutline();
    stage.classList.toggle("with-outline", !outline.hidden);
  });
  outlineButton.dataset.outline = "";
  outlineButton.hidden = true;
  const spreadButton = iconButton("book", "두 쪽 보기", () => {
    viewer.spreadMode = viewer.spreadMode ? 0 : 1;
    spreadButton.classList.toggle("on", Boolean(viewer.spreadMode));
    if (fitted) viewer.currentScaleValue = fitted;
  });
  const turnButton = iconButton("turn", "시계 방향 회전", () => {
    viewer.pagesRotation = (viewer.pagesRotation + 90) % 360;
  });
  for (const button of [turnButton, spreadButton]) button.classList.add("pdf-wide");
  const zoomButton = makeZoomButton(() => zoomer);
  const bar = el("div.preview-bar", {}, [
    outlineButton,
    el("span.preview-address.file-name", {}, name),
    pageButton,
    zoomButton.button,
    turnButton,
    spreadButton,
    iconButton("search", "PDF에서 찾기 (Ctrl+F)", () => toggleFind()),
    print && iconButton("printer", "인쇄", print),
    reload && iconButton("refresh", "새로고침", reload),
    openOutside && iconButton("external", "다른 앱으로 열기", openOutside),
  ]);
  const loading = el("p.preview-empty", {}, "PDF를 여는 중…");
  stage.replaceChildren(bar, findBar, loading);

  const showPage = () =>
    (pageButton.textContent = `${viewer.currentPageNumber} / ${viewer.pagesCount}`);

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
    iconButton("chevronUp", "앞 결과", () => find(true, true)),
    iconButton("chevronDown", "다음 결과", () => find(true)),
    iconButton("close", "찾기 닫기", () => toggleFind()),
  );

  /* ── 배율 ── */

  /** 폭이나 쪽에 맞춰 둔 상태면 그 이름. 창 크기가 바뀌면 다시 맞춘다 */
  let fitted = "page-width";
  let pinch = null;
  let lastTap = 0;

  const fit = (how = "page-width") => {
    fitted = how;
    viewer.currentScaleValue = how;
  };

  const zoomer = {
    min: MIN_SCALE,
    max: MAX_SCALE,
    get value() {
      return viewer.currentScale || 1;
    },
    set(value, at) {
      fitted = null;
      const box = container.getBoundingClientRect();
      const origin = at
        ? [at.clientX, at.clientY]
        : [box.left + box.width / 2, box.top + box.height / 3];
      viewer.updateScale({ scaleFactor: value / viewer.currentScale, origin, drawingDelay: 300 });
    },
    fits: [
      { label: "폭에 맞춤", run: () => fit() },
      { label: "쪽에 맞춤", run: () => fit("page-fit") },
    ],
    /** 다시 열 때 이어 갈 배율 */
    get kept() {
      return fitted || viewer.currentScale;
    },
  };
  eventBus.on("scalechanging", () => {
    zoomButton.update();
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
    viewer.updateScale({ scaleFactor, origin, drawingDelay: 300 });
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
  const resized = new ResizeObserver(() => {
    if (!viewer.pagesCount || !container.clientWidth || container.clientWidth === width) return;
    width = container.clientWidth;
    // 폭을 맞추면 pdf.js가 보던 자리(쪽 안의 높이까지)를 지킨다
    if (fitted) fit(fitted);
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
    const items = await pdf.getOutline();
    if (!items?.length) return;
    const rows = [];
    const add = (list, depth) => {
      for (const item of list) {
        const row = el("button", { type: "button", title: item.title }, item.title);
        row.style.paddingLeft = `${26 + depth * 14}px`;
        row.addEventListener("click", () => {
          if (item.dest) linkService.goToDestination(item.dest);
          else if (item.url) openLink(item.url);
        });
        rows.push(row);
        add(item.items, depth + 1);
      }
    };
    add(items, 0);
    outline.replaceChildren(...rows);
    outlineButton.hidden = false;
    tellOutline();
  }

  /* ── 열기 ── */

  const task = openPdfTask(source);
  const close = () => {
    clearTimeout(formTimer);
    resized.disconnect();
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

  stage.replaceChildren(bar, findBar, outline, container);
  eventBus.on("pagesinit", () => {
    width = container.clientWidth;
    if (typeof firstZoom === "number") {
      fitted = null;
      viewer.currentScale = firstZoom;
    } else {
      fit(firstZoom);
      // 넓은 화면에서는 100%보다 크게 벌리지 않는다
      if (!firstZoom && !IS_ANDROID && viewer.currentScale > 1) {
        fitted = null;
        viewer.currentScale = 1;
      }
    }
    if (place > 1 && place <= pdf.numPages) viewer.currentPageNumber = place;
    // pdf.js는 첫 쪽의 윗변에 맞춰 두어 그 위 여백이 가려진다
    else requestAnimationFrame(() => (container.scrollTop = 0));
    showPage();
  });
  eventBus.on("pagechanging", ({ pageNumber }) => {
    showPage();
    onPlace(pageNumber);
  });
  viewer.setDocument(pdf);
  linkService.setDocument(pdf);
  resized.observe(container);
  watchForm();
  fillOutline().catch(() => {});
  return { close, flush, zoomer, controls: { find: toggleFind, jump } };
}
