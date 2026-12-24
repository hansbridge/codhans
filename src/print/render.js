// 코단스 — 인쇄 쪽 그리기: PDF를 열어 미리보기 캔버스에 그리고, 프린터로 보낼 300dpi 쪽 이미지를 만든다 (2026-12-24)
import { openPdfTask, pdfjs } from "../pdfengine.js";
import { placePage, uprightSheet } from "./pages.js";
import { URF_DPI, urfPage, urfStart } from "./urf.js";

const HUNDREDTHS_PER_INCH = 2540;
/** 화면 표시가 아니라 인쇄 기준으로 그린다. 인쇄 제외로 지정된 주석이 빠진다 */
const INTENT = "print";

function paint(page, canvas, sheet, pixelsPerUnit) {
  const size = page.getViewport({ scale: 1 });
  const place = placePage(size, sheet);
  canvas.width = Math.round(sheet.width * pixelsPerUnit);
  canvas.height = Math.round(sheet.height * pixelsPerUnit);
  const viewport = page.getViewport({
    scale: place.scale * pixelsPerUnit,
    rotation: (page.rotate + (place.turned ? 90 : 0)) % 360,
    offsetX: place.x * pixelsPerUnit,
    offsetY: place.y * pixelsPerUnit,
  });
  return page.render({ canvas, viewport, intent: INTENT });
}

/** PDF 바이트를 연다. sizes는 쪽마다의 크기(회전 반영) */
export async function openPages(bytes) {
  const task = openPdfTask({ data: bytes.slice() });
  const pdf = await task.promise;
  const pages = await Promise.all(
    Array.from({ length: pdf.numPages }, (_, index) => pdf.getPage(index + 1)),
  );
  const sizes = pages.map((page) => {
    const { width, height } = page.getViewport({ scale: 1 });
    return { width, height };
  });
  const { info } = await pdf.getMetadata();

  return {
    bytes,
    sizes,
    count: pages.length,
    locked: Boolean(info.EncryptFilterName),
    /** 미리보기 한 쪽. 그리는 일을 돌려주어 화면 밖으로 나가면 멈출 수 있게 한다 */
    preview(index, canvas, sheet, width) {
      const upright = uprightSheet(sizes[index], sheet);
      return paint(pages[index], canvas, upright, width / upright.width);
    },
    draw: (index, canvas, sheet) =>
      paint(pages[index], canvas, sheet, URF_DPI / HUNDREDTHS_PER_INCH).promise,
    /** 글꼴이 들어 있지 않은 쪽이 있는가. 프린터에 그 글꼴이 없으면 한글이 깨진다 */
    async lacksFont(indexes) {
      for (const index of indexes) {
        const page = pages[index];
        const { fnArray, argsArray } = await page.getOperatorList({ intent: INTENT });
        const missing = fnArray.some((code, at) => {
          if (code !== pdfjs.OPS.setFont) return false;
          const name = argsArray[at][0];
          return page.commonObjs.has(name) && page.commonObjs.get(name).missingFile;
        });
        if (missing) return true;
      }
      return false;
    },
    close: () => task.destroy(),
  };
}

/**
 * 쪽 이미지(URF)를 차례로 만들어 add에 넘긴다. order는 담을 쪽 번호(null은 빈 쪽).
 * onPage는 만든 쪽 수를 알리고, stopped가 참이면 멈춘다
 */
export async function buildUrf(paper, { order, sheet, color, sides, turnBack }, add, progress) {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  await add(urfStart(order.length));
  for (const [at, index] of order.entries()) {
    if (progress.stopped()) return;
    if (index === null) {
      context.fillStyle = "#fff";
      context.fillRect(0, 0, canvas.width, canvas.height);
    } else {
      await paper.draw(index, canvas, sheet);
    }
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    const back = sides !== "one" && at % 2 === 1;
    await add(urfPage(image, { color, sides, rotate: back && turnBack }));
    progress.onPage(at + 1);
  }
}
