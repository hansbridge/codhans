// 코단스 — PDF 보기(안드로이드): 휴대폰 웹뷰에는 PDF 보기가 없어 pdf.js로 그린다. 두 손가락 확대, 글자 찾기, 쪽 이동, 암호 문서 (2026-12-14)
// PC는 웹뷰에 든 PDF 보기를 쓴다(preview.js renderPdf). 이 파일은 PDF를 처음 열 때만 불러온다
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.min.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import "./pdfview.css";
import { openLink } from "./platform.js";
import { el, iconButton, promptDialog, setChildren } from "./ui.js";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
// pdf_viewer는 전역 pdfjsLib에서 엔진을 찾는다
globalThis.pdfjsLib = pdfjs;
const viewerParts = import("pdfjs-dist/legacy/web/pdf_viewer.mjs");

const MIN_SCALE = 0.25;
const MAX_SCALE = 8;
const DOUBLE_TAP_MS = 300;

/** 한글 글꼴을 넣지 않은 PDF의 글자 표와 기본 글꼴, 스캔 이미지 풀기(vite.config.js가 dist/pdfjs에 넣는다) */
const asset = (folder) => new URL(`pdfjs/${folder}/`, document.baseURI).href;

const OPEN_ERRORS = {
  InvalidPDFException: "파일이 손상되어 PDF로 읽을 수 없어요",
  PasswordException: "암호를 넣지 않아 열지 않았어요",
};

const distance = ([a, b]) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
const middle = ([a, b]) => [(a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2];

/**
 * stage 안에 PDF를 그린다. place는 앞서 보던 쪽, onPlace는 쪽이 바뀔 때마다 부른다.
 * 닫을 때 부를 정리 함수(close)와 바깥에서 쓰는 조작(controls: 찾기·쪽 이동)을 돌려준다
 */
export async function openPdf(stage, { url, name, place, onPlace, openOutside }) {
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
    annotationMode: pdfjs.AnnotationMode.ENABLE,
    annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
    removePageBorders: true,
  });
  linkService.setViewer(viewer);

  /* ── 윗줄: 이름, 쪽, 찾기, 다른 앱으로 열기 ── */

  async function jump() {
    const wanted = Number(await promptDialog("쪽 이동", viewer.currentPageNumber, "", "이동"));
    if (wanted) viewer.currentPageNumber = Math.max(1, Math.min(viewer.pagesCount, wanted));
  }

  const pageButton = el("button.pdf-page", { type: "button", title: "쪽 이동", onclick: jump });
  const findBar = el("div.preview-bar.pdf-find", { hidden: true });
  const bar = el("div.preview-bar", {}, [
    el("span.preview-address", {}, name),
    pageButton,
    iconButton("search", "PDF에서 찾기", () => toggleFind()),
    iconButton("external", "다른 앱으로 열기", openOutside),
  ]);
  const loading = el("p.preview-empty", {}, "PDF를 여는 중…");
  stage.replaceChildren(bar, findBar, loading);

  const showPage = () => (pageButton.textContent = `${viewer.currentPageNumber} / ${viewer.pagesCount}`);

  /* ── 찾기 ── */

  const query = el("input.field", { type: "search", placeholder: "PDF에서 찾기", spellcheck: false });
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

  function toggleFind() {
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
    iconButton("close", "찾기 닫기", toggleFind),
  );

  /* ── 폭 맞춤과 두 손가락 확대 ── */

  let fitted = true;
  let pinch = null;
  let lastTap = 0;

  const fit = () => {
    fitted = true;
    viewer.currentScaleValue = "page-width";
  };

  function zoom(scaleFactor, origin) {
    const next = viewer.currentScale * scaleFactor;
    if (next < MIN_SCALE || next > MAX_SCALE) return;
    fitted = false;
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
    if (fitted) fit();
    viewer.update();
  });

  /* ── 열기 ── */

  const task = pdfjs.getDocument({
    url,
    cMapUrl: asset("cmaps"),
    standardFontDataUrl: asset("standard_fonts"),
    wasmUrl: asset("wasm"),
  });
  task.onPassword = async (answer, reason) => {
    const wrong = reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD;
    const password = await promptDialog(wrong ? "암호가 맞지 않습니다" : "PDF 암호", "", "암호", "열기");
    if (password === null) task.destroy();
    else answer(password);
  };

  const close = () => {
    resized.disconnect();
    viewer.setDocument(null);
    task.destroy();
  };

  let pdf;
  try {
    pdf = await task.promise;
  } catch (error) {
    close();
    throw new Error(OPEN_ERRORS[error.name] || error.message);
  }

  stage.replaceChildren(bar, findBar, container);
  eventBus.on("pagesinit", () => {
    width = container.clientWidth;
    fit();
    if (place > 1 && place <= pdf.numPages) viewer.currentPageNumber = place;
    showPage();
  });
  eventBus.on("pagechanging", ({ pageNumber }) => {
    showPage();
    onPlace(pageNumber);
  });
  viewer.setDocument(pdf);
  linkService.setDocument(pdf);
  resized.observe(container);
  return { close, controls: { find: toggleFind, jump } };
}
