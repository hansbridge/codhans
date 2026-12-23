// 코단스 — 왼쪽 칸: 탐색기·목차 탭, 칸을 접었을 때 다시 여는 책갈피 손잡이(끌어서 높이 옮기기) (2026-12-05)
import { settings, setSetting } from "./store.js";
import { el, icon, setChildren } from "./ui.js";
import { renderOutline } from "./outline.js";

const workspace = document.getElementById("workspace");
const tabsHost = document.getElementById("side-tabs");
const panes = {
  files: document.getElementById("explorer"),
  outline: document.getElementById("outline"),
};
const TABS = [
  ["files", "탐색기"],
  ["outline", "목차"],
];

let openSidebar = () => {};

/* ── 탐색기·목차 탭 ── */

export function showSideTab(name) {
  if (settings.sideTab !== name) setSetting("sideTab", name);
  renderSideTabs();
}

export function renderSideTabs() {
  const current = settings.sideTab || "files";
  for (const [name, pane] of Object.entries(panes)) pane.hidden = name !== current;
  setChildren(
    tabsHost,
    ...TABS.map(([name, label]) =>
      el(
        `button.side-tab${name === current ? ".on" : ""}`,
        { type: "button", onclick: () => showSideTab(name) },
        label,
      ),
    ),
  );
  if (current === "outline") renderOutline();
}

/* ── 책갈피 손잡이: 누르면 왼쪽 칸이 열리고, 끌면 위아래로 옮겨 글을 가리지 않게 둔다 ── */

const handle = el(
  "button.side-handle",
  { type: "button", title: "사이드바 열기 — 위아래로 드래그해 위치를 옮길 수 있어요" },
  [icon("chevronRight")],
);

function placeHandle(top = settings.sideHandleTop ?? 140) {
  const max = workspace.clientHeight - handle.offsetHeight - 8;
  handle.style.top = `${Math.max(8, Math.min(max, top))}px`;
}

handle.addEventListener("pointerdown", (event) => {
  const startY = event.clientY;
  const startTop = handle.offsetTop;
  let moved = false;
  handle.setPointerCapture(event.pointerId);

  const onMove = (moveEvent) => {
    if (Math.abs(moveEvent.clientY - startY) > 3) moved = true;
    if (moved) placeHandle(startTop + moveEvent.clientY - startY);
  };
  const onUp = () => {
    handle.removeEventListener("pointermove", onMove);
    handle.removeEventListener("pointerup", onUp);
    handle.classList.remove("dragging");
    if (moved) setSetting("sideHandleTop", handle.offsetTop);
    else openSidebar();
  };
  handle.classList.add("dragging");
  handle.addEventListener("pointermove", onMove);
  handle.addEventListener("pointerup", onUp);
});

window.addEventListener("resize", () => placeHandle());

export function initSidebar(open) {
  openSidebar = open;
  workspace.append(handle);
  renderSideTabs();
}

/** 왼쪽 칸을 열고 닫을 때 손잡이를 감추거나 보인다 */
export function syncHandle() {
  handle.hidden = settings.explorerOpen;
  if (!handle.hidden) placeHandle();
}
