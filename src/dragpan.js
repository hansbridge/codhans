// 코단스 — 확대한 문서를 끌어서 옮기기: 빈 곳은 그냥 끌고, 넘치게 확대했거나 손 도구를 켜면 글자 위에서도 끈다 (2026-12-30)
import { IS_ANDROID } from "./platform.js";
import { iconButton } from "./ui.js";

/** 이만큼 움직여야 끌기로 본다. 그 전에 떼면 누른 것이다 */
const START_PX = 3;
/** 스페이스를 짧게 눌렀을 때 넘어가는 높이(화면 비율) */
const PAGE = 0.9;
const CONTROLS = "a, button, input, textarea, select, label, [contenteditable]";

const typing = (node) => node?.closest?.("input, textarea, select, button, [contenteditable]");
const inside = (rect, { clientX: x, clientY: y }) =>
  x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;

/** 마우스 바로 밑에 글자가 있는지. 문단의 빈 자리는 글자로 치지 않는다 */
function onText(event) {
  const [target] = event.composedPath();
  const range = new Range();
  return [...target.childNodes].some((node) => {
    if (node.nodeType !== Node.TEXT_NODE || !node.data.trim()) return false;
    range.selectNodeContents(node);
    return [...range.getClientRects()].some((rect) => inside(rect, event));
  });
}

/**
 * scroller 안을 마우스로 끌어 옮긴다. 휴대폰은 손가락 스크롤이 맡는다.
 * 가운데 단추와 스페이스를 누른 채 끌기는 늘 되고, 왼쪽 단추는 leftButton일 때만 옮긴다.
 * 돌려주는 것: update(배율이 바뀐 뒤), makeButton·dropButton(손 도구 단추), close
 */
export function dragPan(scroller, { leftButton = true } = {}) {
  if (IS_ANDROID) return { update() {}, makeButton: () => null, dropButton() {}, close() {} };
  const life = new AbortController();
  const { signal } = life;
  const buttons = new Set();
  /** 사용자가 단추로 고른 값. 고르지 않았으면 옆으로 넘칠 때만 켜진다 */
  let chosen = null;
  let space = false;
  let used = false;

  const overflows = () => scroller.scrollWidth > scroller.clientWidth + 1;
  const canMove = () => overflows() || scroller.scrollHeight > scroller.clientHeight + 1;
  const hand = () => leftButton && (chosen ?? overflows());

  function update() {
    const on = hand();
    scroller.classList.toggle("hand", on);
    scroller.classList.toggle("pannable", leftButton);
    for (const button of buttons) {
      button.classList.toggle("on", on);
      button.title = on ? "드래그 이동 중 — 해제하면 텍스트 선택" : "드래그 이동";
      button.setAttribute("aria-pressed", on);
    }
  }

  function makeButton() {
    const button = iconButton("hand", "드래그 이동", () => {
      chosen = !hand();
      update();
    });
    buttons.add(button);
    update();
    return button;
  }

  /** 스크롤 막대를 누른 것은 끌기가 아니다 */
  const onBar = ({ clientX, clientY }) => {
    const { left, top } = scroller.getBoundingClientRect();
    return clientX > left + scroller.clientWidth || clientY > top + scroller.clientHeight;
  };

  function wants(event) {
    if (onBar(event) || !canMove()) return false;
    if (event.button === 1) return !event.target.closest?.("a");
    if (event.button !== 0) return false;
    if (space) return true;
    if (!leftButton || event.shiftKey || event.ctrlKey || event.altKey) return false;
    // 두 번 눌러 낱말을 고르고, 이어서 끌어 넓히는 것은 그대로 둔다
    if (event.detail > 1 || event.composedPath()[0].closest?.(CONTROLS)) return false;
    return hand() || !onText(event);
  }

  function begin(event) {
    if (!wants(event)) return;
    event.preventDefault();
    if (event.button === 0) {
      getSelection()?.removeAllRanges();
      if (!space) scroller.focus({ preventScroll: true });
    }
    const start = { x: event.clientX, y: event.clientY };
    const { scrollLeft, scrollTop } = scroller;
    let moving = false;

    const move = (next) => {
      const x = next.clientX - start.x;
      const y = next.clientY - start.y;
      if (!moving && Math.hypot(x, y) < START_PX) return;
      moving = used = true;
      scroller.classList.add("panning");
      scroller.scrollTo({ left: scrollLeft - x, top: scrollTop - y, behavior: "instant" });
    };
    const drag = new AbortController();
    const stop = () => {
      drag.abort();
      scroller.classList.remove("panning");
      if (!moving) return;
      // 끌고 나서 손을 떼는 것은 링크나 문서를 누른 것이 아니다
      const skip = (click) => click.stopPropagation();
      window.addEventListener("click", skip, true);
      setTimeout(() => window.removeEventListener("click", skip, true));
    };
    window.addEventListener("mousemove", move, { signal: drag.signal });
    window.addEventListener("mouseup", stop, { signal: drag.signal });
    window.addEventListener("blur", stop, { signal: drag.signal });
    signal.addEventListener("abort", stop, { signal: drag.signal });
  }

  function setSpace(on) {
    space = on;
    scroller.classList.toggle("space", on);
  }

  scroller.addEventListener("mousedown", begin, { signal });
  // 편집 화면이 누름을 받아 개체를 고르기 전에 가로챈다
  scroller.addEventListener(
    "pointerdown",
    (event) => {
      if (space || event.button === 1) event.stopImmediatePropagation();
    },
    { signal, capture: true },
  );
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== " " || event.ctrlKey || event.altKey || typing(event.target)) return;
      if (!space && !scroller.matches(":hover") && !scroller.contains(event.target)) return;
      if (!scroller.clientWidth) return;
      event.preventDefault();
      if (event.repeat) return;
      used = false;
      setSpace(true);
    },
    { signal },
  );
  window.addEventListener(
    "keyup",
    (event) => {
      if (event.key !== " " || !space) return;
      setSpace(false);
      const step = scroller.clientHeight * PAGE * (event.shiftKey ? -1 : 1);
      if (!used) scroller.scrollBy({ top: step, behavior: "smooth" });
    },
    { signal },
  );
  window.addEventListener("blur", () => setSpace(false), { signal });
  new ResizeObserver((_, observer) => (signal.aborted ? observer.disconnect() : update())).observe(
    scroller,
  );
  update();

  return {
    update,
    makeButton,
    dropButton: (button) => buttons.delete(button),
    close: () => life.abort(),
  };
}
