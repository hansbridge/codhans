// 코단스 — 탭 끌기: 탭 줄 안에서 순서 바꾸기, 문서 칸 절반에 놓아 나란히 보기, 창 밖에 놓아 새 창, 다른 코단스 창에 합치기 (2026-12-23)
import { dropBeside, moveTab, receiveTab, setTabDrag } from "./docs.js";
import { focused, panes } from "./panes.js";
import { hoverOther, moveToNewWindow, moveToWindow, windowUnderCursor } from "./windows.js";
import { el, toast } from "./ui.js";

const START_PX = 6;
/** 창 밖에서 어느 창 위인지 물어보는 간격 */
const LOOK_MS = 90;
const HOVER_MS = 300;

const ghost = el("div.tab-ghost");
const zone = el("div.drop-zone");
const mark = el("div.drop-mark");

const inside = (rect, x, y) => x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom;

/* ── 놓을 자리 ── */

/** 이 자리에 놓으면 무엇이 되는지: { pane, index } 탭 줄 · { pane, side } 문서 칸 · null */
function placeAt(x, y) {
  for (const pane of panes) {
    if (inside(pane.bar.getBoundingClientRect(), x, y)) {
      const tabs = [...pane.tabsHost.querySelectorAll(".tab")];
      const before = tabs.findIndex((tab) => {
        const rect = tab.getBoundingClientRect();
        return x < rect.left + rect.width / 2;
      });
      return { pane, index: before < 0 ? tabs.length : before };
    }
    const rect = pane.docArea.getBoundingClientRect();
    if (inside(rect, x, y)) {
      return { pane, side: x < rect.left + rect.width / 2 ? "left" : "right" };
    }
  }
  return null;
}

function paint(place, from = null) {
  zone.remove();
  mark.remove();
  if (!place) return;
  if (place.index !== undefined) {
    const tabs = place.pane.tabsHost.querySelectorAll(".tab");
    const next = tabs[place.index]?.getBoundingClientRect();
    const last = tabs[tabs.length - 1]?.getBoundingClientRect();
    const bar = place.pane.bar.getBoundingClientRect();
    mark.style.cssText = `left:${(next?.left ?? last?.right ?? bar.left) - 1}px;top:${bar.top}px;height:${bar.height}px`;
    document.body.append(mark);
    return;
  }
  // 칸이 둘이면 옆 칸 전체로, 하나면 놓은 쪽 절반에 새 칸이 생긴다
  if (panes.length > 1 && place.pane === from) return;
  const { left, top, width, height } = place.pane.docArea.getBoundingClientRect();
  const half = panes.length > 1 ? width : width / 2;
  const start = panes.length > 1 || place.side === "left" ? left : left + half;
  zone.style.cssText = `left:${start}px;top:${top}px;width:${half}px;height:${height}px`;
  document.body.append(zone);
}

/* ── 이 창에서 끌기 ── */

function startTabDrag(event, doc, from) {
  if (event.pointerType !== "mouse" || event.button !== 0) return;
  if (event.target.closest(".tab-close")) return;
  const tab = event.currentTarget;
  const start = { x: event.clientX, y: event.clientY };
  let dragging = false;
  let place = null;
  let lookTimer = 0;

  // 다른 창 위에서 손을 멈추고 있어도 놓일 자리가 계속 보이게 되풀이해 묻는다
  const look = async () => {
    const other = await windowUnderCursor();
    if (!lookTimer) return;
    ghost.textContent = `${doc.name} — ${other ? "다른 창으로 이동" : "새 창"}`;
    if (other) hoverOther(other.label, other);
  };

  const lookOutside = (out) => {
    if (out === Boolean(lookTimer)) return;
    clearInterval(lookTimer);
    lookTimer = out ? setInterval(look, LOOK_MS) : 0;
    ghost.textContent = out ? `${doc.name} — 새 창` : doc.name;
  };

  const onMove = ({ clientX: x, clientY: y }) => {
    if (!dragging) {
      if (Math.hypot(x - start.x, y - start.y) < START_PX) return;
      dragging = true;
      tab.classList.add("dragging");
      document.body.classList.add("dragging-tab");
      ghost.textContent = doc.name;
      document.body.append(ghost);
      window.addEventListener("keydown", onKey, true);
    }
    const out = !inside({ left: 0, top: 0, right: innerWidth, bottom: innerHeight }, x, y);
    place = out ? null : placeAt(x, y);
    lookOutside(out);
    ghost.style.left = `${Math.max(8, Math.min(innerWidth - ghost.offsetWidth - 8, x + 12))}px`;
    ghost.style.top = `${Math.max(8, Math.min(innerHeight - ghost.offsetHeight - 8, y + 14))}px`;
    paint(place, from);
  };

  const stop = () => {
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", stop);
    window.removeEventListener("keydown", onKey, true);
    tab.classList.remove("dragging");
    document.body.classList.remove("dragging-tab");
    lookOutside(false);
    ghost.remove();
    paint(null);
    dragging = false;
  };

  const onKey = (keyEvent) => {
    if (keyEvent.key !== "Escape") return;
    keyEvent.stopPropagation();
    stop();
  };

  const onUp = async ({ clientX: x, clientY: y }) => {
    const moved = dragging;
    const target = place;
    stop();
    if (!moved) return;
    // 끌고 나서 손을 떼는 것은 탭을 누른 것이 아니다
    const skipClick = (click) => click.stopPropagation();
    window.addEventListener("click", skipClick, true);
    setTimeout(() => window.removeEventListener("click", skipClick, true));

    try {
      if (target) await drop(doc, from, target);
      else if (!inside({ left: 0, top: 0, right: innerWidth, bottom: innerHeight }, x, y)) {
        const under = await windowUnderCursor();
        if (under) await moveToWindow(under.label, doc, from, under);
        else await moveToNewWindow(doc, from, true);
      }
    } catch (error) {
      toast(`탭을 옮기지 못했어요 — ${error}`, { tone: "danger" });
    }
  };

  // 누르는 순간 붙잡아야 창 밖으로 끌어도, 첫 움직임이 빨라도 놓치지 않는다
  tab.setPointerCapture(event.pointerId);
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", stop);
}

async function drop(doc, from, { pane, index, side }) {
  if (index !== undefined) return moveTab(doc, from, pane, index);
  if (panes.length === 1) return dropBeside(doc, from, side);
  if (pane !== from) return moveTab(doc, from, pane);
}

/* ── 다른 창에서 끌어 온 탭. 자리는 이 창의 화면 픽셀로 온다 ── */

const toCss = ({ x, y }) => [x / devicePixelRatio, y / devicePixelRatio];
let hoverTimer = 0;

export function hoverFromOther(point) {
  paint(placeAt(...toCss(point)));
  clearTimeout(hoverTimer);
  hoverTimer = setTimeout(() => paint(null), HOVER_MS);
}

export async function dropFromOther(tab, point) {
  clearTimeout(hoverTimer);
  paint(null);
  const place = placeAt(...toCss(point));
  await receiveTab(tab, place?.pane || focused, place?.index);
}

export function initTabDrag() {
  setTabDrag(startTabDrag);
}
