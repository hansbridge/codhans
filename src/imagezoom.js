// 코단스 — 이미지 보기의 배율과 끌어서 옮기기 (2026-12-24)

/** 이미지 둘레 여백(양쪽 합) */
const MARGIN = 48;

/** 처음에는 칸에 맞춘다. 배율을 고르면 그 문서는 다시 볼 때도 그 배율이다. 바뀔 때마다 onChange를 부른다 */
export function imageZoom(doc, stage, image, onChange) {
  const { naturalWidth, naturalHeight } = image;
  const fitted = () =>
    Math.max(
      0.01,
      Math.min(
        1,
        (stage.clientWidth - MARGIN) / naturalWidth,
        (stage.clientHeight - MARGIN) / naturalHeight,
      ),
    );

  function draw() {
    image.style.width = `${naturalWidth * zoomer.value}px`;
    onChange();
  }

  function set(value, at) {
    const view = stage.getBoundingClientRect();
    const x = at ? at.clientX : view.left + view.width / 2;
    const y = at ? at.clientY : view.top + view.height / 2;
    const before = image.getBoundingClientRect();
    const ratio = value / zoomer.value;
    doc.previewZoom = value;
    draw();
    const after = image.getBoundingClientRect();
    stage.scrollLeft += after.left - (x - (x - before.left) * ratio);
    stage.scrollTop += after.top - (y - (y - before.top) * ratio);
  }

  function fit() {
    doc.previewZoom = null;
    draw();
  }

  const zoomer = {
    min: 0.1,
    max: 8,
    get value() {
      return doc.previewZoom || fitted();
    },
    set,
    fits: [{ label: "화면에 맞춤", run: fit }],
    draw,
  };
  return zoomer;
}

/** 칸보다 크게 확대했을 때 마우스로 끌어 옮긴다. 휴대폰은 손가락 스크롤이 맡는다 */
export function dragToScroll(event) {
  const stage = event.currentTarget;
  if (event.pointerType !== "mouse" || event.button !== 0) return;
  if (stage.scrollWidth <= stage.clientWidth && stage.scrollHeight <= stage.clientHeight) return;
  event.preventDefault();
  stage.setPointerCapture(event.pointerId);
  stage.classList.add("dragging");

  const move = ({ movementX, movementY }) => stage.scrollBy(-movementX, -movementY);
  const stop = () => {
    stage.classList.remove("dragging");
    stage.removeEventListener("pointermove", move);
  };
  stage.addEventListener("pointermove", move);
  stage.addEventListener("lostpointercapture", stop, { once: true });
}
