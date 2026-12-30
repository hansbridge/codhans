// 코단스 — 이미지 크게 보기의 확대·축소와 끌어 옮기기: 휠은 가리킨 곳을 기준으로, 두 번 누르면 맞춤과 원본 크기 (2026-12-30)
const STEP = 1.2;
const MAX = 16;

/** stage 안의 image를 다룬다. changed(비율)은 원본 대비 화면 크기 */
export function createZoom(stage, image, changed) {
  let scale = 1;
  let left = 0;
  let top = 0;

  /** 창에 맞춘 크기가 원본의 몇 배인지 */
  const fit = () => image.offsetWidth / image.naturalWidth || 1;

  function paint() {
    image.style.transform = scale === 1 ? "" : `translate(${left}px, ${top}px) scale(${scale})`;
    stage.classList.toggle("zoomed", scale !== 1);
    changed(Math.round(fit() * scale * 100));
  }

  /** 화면의 (x, y)에 있던 곳이 그대로 있게 배율을 바꾼다 */
  function zoomTo(next, x, y) {
    const box = image.getBoundingClientRect();
    const before = scale;
    scale = Math.min(MAX, Math.max(Math.min(1, 1 / fit()), next));
    if (Math.abs(scale - 1) < 0.01) scale = 1;
    const ratio = scale / before;
    left += (x - (box.left + box.width / 2)) * (1 - ratio);
    top += (y - (box.top + box.height / 2)) * (1 - ratio);
    if (scale === 1) left = top = 0;
    paint();
  }

  const zoomBy = (ratio) => {
    const box = stage.getBoundingClientRect();
    zoomTo(scale * ratio, box.left + box.width / 2, box.top + box.height / 2);
  };

  stage.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      zoomTo(scale * (event.deltaY < 0 ? STEP : 1 / STEP), event.clientX, event.clientY);
    },
    { passive: false },
  );
  image.addEventListener("dblclick", (event) =>
    zoomTo(scale === 1 ? 1 / fit() : 1, event.clientX, event.clientY),
  );
  image.addEventListener("pointerdown", (event) => {
    if (scale === 1 || event.button) return;
    event.preventDefault();
    image.setPointerCapture(event.pointerId);
    const from = { x: event.clientX - left, y: event.clientY - top };
    const move = (moved) => {
      left = moved.clientX - from.x;
      top = moved.clientY - from.y;
      paint();
    };
    image.addEventListener("pointermove", move);
    image.addEventListener(
      "lostpointercapture",
      () => image.removeEventListener("pointermove", move),
      { once: true },
    );
  });

  return {
    closer: () => zoomBy(STEP),
    farther: () => zoomBy(1 / STEP),
    reset() {
      scale = 1;
      left = top = 0;
      paint();
    },
  };
}
