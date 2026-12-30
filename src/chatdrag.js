// 코단스 — 대화 끌기: 목록 줄이나 대화 제목을 끌어 칸에 놓거나 창 밖에 놓는다. 탭 끌기(tabdrag.js)와 같은 손맛 (2026-12-30)
import { el } from "./ui.js";

const START_PX = 6;
/** 창 밖에서 어느 창 위인지 물어보는 간격 */
const LOOK_MS = 90;
const ghost = el("div.tab-ghost");

/**
 * on: over(x, y) · leave() · drop(x, y) 창 안에 놓음 · outside() 창 밖에 놓음,
 * away() 창 밖을 지나는 동안 거듭 불러, 놓으면 무엇이 되는지 짧은 글로 받는다
 */
export function dragChat(event, title, on) {
  if (event.pointerType !== "mouse" || event.button !== 0) return;
  if (event.target.closest("button:not(.ss-row), select, input, textarea, a")) return;
  const source = event.currentTarget;
  const start = { x: event.clientX, y: event.clientY };
  let dragging = false;
  let lookTimer = 0;

  const look = async () => {
    const text = await on.away();
    if (lookTimer) ghost.textContent = `${title} — ${text}`;
  };

  /** 다른 창 위에서 손을 멈추고 있어도 놓일 자리가 보이게 되풀이해 묻는다 */
  const lookOutside = (out) => {
    if (out === Boolean(lookTimer)) return;
    clearInterval(lookTimer);
    lookTimer = out ? setInterval(look, LOOK_MS) : 0;
    ghost.textContent = title;
  };

  const isOut = (x, y) => x < 0 || y < 0 || x >= innerWidth || y >= innerHeight;

  const move = ({ clientX: x, clientY: y }) => {
    if (!dragging) {
      if (Math.hypot(x - start.x, y - start.y) < START_PX) return;
      dragging = true;
      // 붙잡아야 창 밖으로 끌고 나가도 놓치지 않는다
      source.setPointerCapture(event.pointerId);
      document.body.classList.add("dragging-tab");
      ghost.textContent = title;
      document.body.append(ghost);
      window.addEventListener("keydown", cancel, true);
    }
    const out = isOut(x, y);
    lookOutside(out);
    ghost.style.left = `${Math.max(8, Math.min(innerWidth - ghost.offsetWidth - 8, x + 12))}px`;
    ghost.style.top = `${Math.max(8, Math.min(innerHeight - ghost.offsetHeight - 8, y + 14))}px`;
    out ? on.leave() : on.over(x, y);
  };

  const stop = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", stop);
    window.removeEventListener("keydown", cancel, true);
    document.body.classList.remove("dragging-tab");
    lookOutside(false);
    ghost.remove();
    on.leave();
    dragging = false;
  };

  const cancel = (keyEvent) => {
    if (keyEvent.key !== "Escape") return;
    keyEvent.stopPropagation();
    stop();
  };

  const up = ({ clientX: x, clientY: y }) => {
    const moved = dragging;
    stop();
    if (!moved) return;
    // 끌고 나서 손을 떼는 것은 목록 줄을 누른 것이 아니다
    const skipClick = (click) => click.stopPropagation();
    window.addEventListener("click", skipClick, true);
    setTimeout(() => window.removeEventListener("click", skipClick, true));
    isOut(x, y) ? on.outside() : on.drop(x, y);
  };

  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", stop);
}
