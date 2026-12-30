// 코단스 — 전체보기: 도구 모음·탭·상태 표시줄을 모두 접고 문서만 남긴다(F11). 양쪽 가장자리 손잡이로 왼쪽은 탐색기·목차, 오른쪽은 보기 전환·검색·도구를 펼친다 (2026-12-23)
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, listen } from "./api.js";
import { IS_ANDROID, isPhone } from "./platform.js";
import { settings, setSetting } from "./store.js";
import { active, docEvents, modeOf } from "./docs.js";
import { panes } from "./panes.js";
import { isViewOnly } from "./kinds.js";
import * as preview from "./preview.js";
import { focusGoto } from "./goto.js";
import { showSideTab } from "./sidebar.js";
import { closeCheatsheet, toggleCheatsheet } from "./toolbar.js";
import { isTerminalOpen, toggleTerminal } from "./terminal.js";
import { hide as hideDocsView, isDocsViewOpen } from "./agentdocs.js";
import { initPageFloat, showPageFloat } from "./pagefloat.js";
import { printDoc } from "./print/entry.js";
import { el, icon, setChildren } from "./ui.js";
import { openZoomPanel } from "./zoom.js";

const body = document.body;
const sidebar = document.getElementById("sidebar");

/** 위쪽 가장자리에 마우스가 이만큼 머물면 검색창·도구 모음·탭이 나온다 */
const EDGE_WAIT_MS = 300;
const EDGE_LEAVE_MS = 450;
/** 글을 고치던 중에는 이 시간 안에 Esc를 두 번 눌러야 풀린다 */
const DOUBLE_ESC_MS = 1500;
const HINT_MS = 2000;
/** 손잡이를 이만큼 안쪽으로 당기면 펼치고, 위아래로 이만큼 움직이면 자리 옮기기로 본다 */
const PULL_PX = 14;
const SLIDE_PX = 8;

/** Esc·뒤로 가기가 먼저 닫는 것들 */
const OPEN_ON_TOP =
  ".backdrop, .print-window, .layer, .iv, .vault, .jump-box, .goto:focus-within, .goto.open, .cm-panel.cm-search, .pdf-find:not([hidden]), .page-shade:not([hidden])";

export const isFull = () => body.classList.contains("full");

/* ── 켜고 끄기 ── */

/** 켜기 전에 열려 있던 것. 끌 때 그대로 되돌린다 */
let before = { sheet: false, terminal: false };

export function toggleFull(on = !isFull()) {
  if (on === isFull()) return;
  if (on) {
    if (isDocsViewOpen()) hideDocsView();
    before = { sheet: settings.cheatsheetOpen, terminal: !IS_ANDROID && isTerminalOpen() };
    if (before.sheet) closeCheatsheet();
    if (before.terminal) toggleTerminal();
  }
  preview.keepPlace(() => {
    body.classList.toggle("full", on);
    if (!on)
      body.classList.remove("full-left", "full-right", "full-top", "full-tools", "full-both");
  });
  setWindow(on);
  if (on) {
    showHint(IS_ANDROID ? "전체보기 · 뒤로 가기로 해제" : "전체보기 · 해제 F11 또는 Esc");
  } else {
    hint.remove();
    if (before.sheet) toggleCheatsheet();
    if (before.terminal && !isTerminalOpen()) toggleTerminal();
  }
  layoutFull();
  document.dispatchEvent(new CustomEvent("full-toggled", { detail: on }));
}

function setWindow(on) {
  const change = IS_ANDROID ? api.android.fullscreen(on) : getCurrentWindow().setFullscreen(on);
  change.catch(() => {});
}

const hint = el("div.full-hint");
let hintTimer = 0;

function showHint(text) {
  hint.textContent = text;
  body.append(hint);
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => hint.remove(), HINT_MS);
}

/* ── 손잡이: 누르거나 안쪽으로 당기면 펼치고, 위아래로 끌면 자리를 옮긴다 ── */

const rail = el("nav.full-rail", { "aria-label": "전체보기 메뉴" });
const grips = {
  left: makeGrip("left", "탐색기·목차"),
  right: makeGrip("right", "보기 전환·검색·도구"),
};

const isOpen = (side) => body.classList.contains(`full-${side}`);

function setOpen(side, on) {
  body.classList.toggle(`full-${side}`, on);
  if (on) {
    body.classList.remove(side === "left" ? "full-right" : "full-left");
    if (side === "right") renderRail();
    else showSideTab(settings.sideTab || "files");
  }
  layoutFull();
}

/** 펼친 것을 접는다. 접은 것이 있으면 true */
function closePanels() {
  const open = isOpen("left") || isOpen("right");
  if (open) {
    body.classList.remove("full-left", "full-right");
    layoutFull();
  }
  return open;
}

function makeGrip(side, name) {
  const grip = el(`button.full-grip.${side}`, {
    type: "button",
    title: `${name} — 위아래로 끌어 자리를 옮길 수 있어요`,
    "aria-label": name,
  });
  const inward = side === "left" ? 1 : -1;
  let dragged = false;

  grip.addEventListener("pointerdown", (event) => {
    const start = { x: event.clientX, y: event.clientY, top: grip.offsetTop };
    let sliding = false;
    let pulled = false;
    dragged = false;
    grip.setPointerCapture(event.pointerId);

    const onMove = ({ clientX, clientY }) => {
      if (pulled) return;
      const slide = clientY - start.y;
      const pull = (clientX - start.x) * inward;
      if (!sliding && Math.abs(pull) > PULL_PX && Math.abs(pull) > Math.abs(slide)) {
        pulled = dragged = true;
        return setOpen(side, pull > 0);
      }
      sliding ||= Math.abs(slide) > SLIDE_PX;
      dragged ||= sliding;
      if (sliding) placeGrip(side, start.top + slide);
    };
    const onEnd = () => {
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onEnd);
      grip.removeEventListener("pointercancel", onEnd);
      if (sliding) rememberGrip(side);
    };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onEnd);
    grip.addEventListener("pointercancel", onEnd);
  });
  // 손을 떼는 순간(pointerup)에 펼치면 손잡이가 비켜난 뒤 click이 그 밑의 파일·메뉴를 누른다
  grip.addEventListener("click", ({ detail }) => {
    if (!dragged || !detail) setOpen(side, !isOpen(side));
    dragged = false;
  });
  return grip;
}

/** 손잡이가 다닐 수 있는 높이. 키보드가 올라오면 그 위까지만 */
function gripRange(grip) {
  const bottom = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--inset-bottom")) || 0;
  const tools = body.classList.contains("full-tools") && isPhone() ? 48 : 0;
  return Math.max(0, window.innerHeight - bottom - tools - grip.offsetHeight);
}

function placeGrip(side, top) {
  const grip = grips[side];
  const range = gripRange(grip);
  const wanted = top ?? (settings.gripPlace?.[side] ?? 0.42) * range;
  grip.style.top = `${Math.max(0, Math.min(range, wanted))}px`;
  if (side === "right") placeRail();
}

function rememberGrip(side) {
  const range = gripRange(grips[side]) || 1;
  setSetting("gripPlace", { ...settings.gripPlace, [side]: grips[side].offsetTop / range });
  tellGestures();
}

/** 메뉴는 손잡이 높이에 맞추되 화면 밖으로 나가지 않게 */
function placeRail() {
  const middle = grips.right.offsetTop + grips.right.offsetHeight / 2;
  const range = gripRange(rail);
  rail.style.top = `${Math.max(8, Math.min(range - 8, middle - rail.offsetHeight / 2))}px`;
}

/** 손잡이 자리에서는 안드로이드 「뒤로 가기」 쓸기보다 손잡이가 먼저다 */
function tellGestures() {
  if (!IS_ANDROID) return;
  const spots = isFull()
    ? Object.values(grips).map((grip) => {
        const { left, top, right, bottom } = grip.getBoundingClientRect();
        return { left, top, right, bottom };
      })
    : [];
  api.android.edgeHandles(spots).catch(() => {});
}

/** 화면 크기·키보드·펼침 상태가 바뀔 때마다 손잡이와 메뉴 자리를 다시 잡는다 */
export function layoutFull() {
  updateTools();
  if (isFull()) {
    const drawer = isOpen("left") ? sidebar.getBoundingClientRect().width : 0;
    body.style.setProperty("--drawer", `${drawer}px`);
    body.style.setProperty("--rail", `${isOpen("right") ? rail.offsetWidth + 6 : 0}px`);
    placeGrip("left");
    placeGrip("right");
  }
  tellGestures();
}

/* ── 오른쪽 메뉴: 문서 종류에 맞는 것만 ── */

let toolsPinned = false;

const canEdit = (doc) =>
  Boolean(doc) &&
  (modeOf(doc) === "edit" ||
    (!isViewOnly(doc) && (!preview.isPreviewable(doc) || modeOf(doc) !== "preview")));

function railItems(doc) {
  const items = [];
  if (doc && preview.isPreviewable(doc) && !isViewOnly(doc)) {
    const mode = (id, label, iconName) => ({
      label,
      icon: iconName,
      on: modeOf(doc) === id,
      run: () => preview.setMode(id),
    });
    items.push(mode("source", "원문", "code"), mode("split", "나란히", "split"), mode("preview", "보기", "book"));
  }
  const pdf = preview.pdfControls(doc);
  if (pdf) {
    items.push(
      { label: "찾기", icon: "findInFile", close: true, run: pdf.find },
      {
        label: "쪽 이동",
        icon: "jumpPage",
        close: true,
        run: () => showPageFloat({ focus: true }) || pdf.jump(),
      },
    );
  }
  const zoomer = preview.zoomer(doc);
  if (zoomer) {
    items.push({ label: "배율", icon: "zoom", run: (button) => openZoomPanel(button, zoomer) });
  }
  if (panes.length > 1) {
    items.push({ label: "두 칸", icon: "split", on: isBoth(), run: () => showBoth(!isBoth()) });
  }
  if (canEdit(doc)) items.push({ label: "도구", icon: "tools", on: toolsPinned, run: toggleTools });
  items.push(
    { label: "파일", icon: "folder", run: () => openFiles() },
    { label: "검색", icon: "search", close: true, run: () => focusGoto() },
  );
  if (doc) items.push({ label: "인쇄", icon: "printer", close: true, run: () => printDoc() });
  if (body.classList.contains("turnable")) {
    items.push({ label: "회전", icon: "turn", run: () => api.android.turn() });
  }
  items.push({ label: "해제", icon: "exitFullscreen", run: () => toggleFull(false) });
  return items;
}

/* 화면을 나눠 두었어도 보던 칸만 크게 보인다. 견주어 볼 때만 두 칸을 켠다 */
const isBoth = () => body.classList.contains("full-both");

function showBoth(on) {
  preview.keepPlace(() => body.classList.toggle("full-both", on));
  if (isOpen("right")) renderRail();
  layoutFull();
}

function openFiles() {
  showSideTab("files");
  setOpen("left", true);
}

function renderRail() {
  setChildren(
    rail,
    ...railItems(active).map((item) =>
      el(
        `button${item.on ? ".on" : ""}`,
        {
          type: "button",
          onclick: ({ currentTarget }) => {
            if (item.close) closePanels();
            item.run(currentTarget);
          },
        },
        [icon(item.icon), item.label],
      ),
    ),
  );
}

/* ── 도구 모음: 「도구」로 켜 두거나, 휴대폰에서 글을 쓰는 동안 키보드 바로 위에 ── */

function toggleTools() {
  toolsPinned = !toolsPinned;
  renderRail();
  layoutFull();
}

function updateTools() {
  const typing =
    isPhone() && body.classList.contains("typing") && Boolean(document.activeElement?.closest(".cm-content"));
  body.classList.toggle("full-tools", isFull() && canEdit(active) && (toolsPinned || typing));
}

/* ── PC: 위쪽 가장자리에 마우스를 대면 검색창·도구 모음·탭이 문서 위로 나온다 ── */

const edge = el("div.full-edge");
/** 위에서부터. 탭 줄은 칸마다 하나씩이라 나란히 놓인다 */
const topRows = () => [
  [document.getElementById("titlebar")],
  [document.getElementById("toolbar")],
  panes.map((pane) => pane.bar),
];
let topTimer = 0;

function showTop() {
  clearTimeout(topTimer);
  if (!isFull() || isPhone()) return;
  body.classList.add("full-top");
  let bottom = 0;
  for (const row of topRows()) {
    for (const part of row) part.style.setProperty("--from-top", `${bottom}px`);
    bottom += Math.max(...row.map((part) => part.offsetHeight));
  }
}

function hideTopSoon() {
  clearTimeout(topTimer);
  topTimer = setTimeout(() => {
    const busy =
      document.querySelector(".layer, .goto:focus-within") || topRows().flat().some((part) => part.matches(":hover"));
    if (busy) hideTopSoon();
    else body.classList.remove("full-top");
  }, EDGE_LEAVE_MS);
}

function watchTopEdge() {
  edge.addEventListener("pointerenter", () => {
    clearTimeout(topTimer);
    topTimer = setTimeout(() => {
      showTop();
      hideTopSoon();
    }, EDGE_WAIT_MS);
  });
  edge.addEventListener("pointerleave", () => {
    if (!body.classList.contains("full-top")) clearTimeout(topTimer);
  });
  document.addEventListener("goto-opening", showTop);
  document.addEventListener("goto-toggled", () => isFull() && !isPhone() && hideTopSoon());
}

/* ── 키: F11, Esc. 미리보기 칸(iframe) 안에서 누른 키도 받는다 ── */

let escAt = 0;

/** 받아서 처리했으면 true */
function onEscape() {
  if (!isFull() || document.querySelector(OPEN_ON_TOP)) return false;
  if (closePanels()) return true;
  const twice = canEdit(active);
  if (!twice || Date.now() - escAt < DOUBLE_ESC_MS) {
    toggleFull(false);
    return true;
  }
  escAt = Date.now();
  showHint("Esc를 한 번 더 누르면 해제");
  return true;
}

/** 안드로이드 「뒤로 가기」. 받아서 처리했으면 true */
export function backFromFull() {
  if (!isFull()) return false;
  if (!closePanels()) toggleFull(false);
  return true;
}

function watchKeys() {
  let openOnTop = false;
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") openOnTop = Boolean(document.querySelector(OPEN_ON_TOP));
    },
    true,
  );
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing || openOnTop) return;
    if (event.target.closest?.("#terminal-panel")) return;
    if (onEscape()) event.preventDefault();
  });

  window.addEventListener("message", ({ data }) => {
    if (data?.hb === "key") fromFrame(data.key);
  });
  // PDF 보기는 페이지에 키를 넘기지 않아 창에서 받아 온다
  if (!IS_ANDROID) listen("frame-key", ({ payload }) => fromFrame(payload));
}

let frameKeyAt = 0;

function fromFrame(key) {
  if (document.activeElement?.tagName !== "IFRAME" || Date.now() - frameKeyAt < 80) return;
  frameKeyAt = Date.now();
  if (key === "F11") toggleFull();
  if (key === "Escape") onEscape();
  if (key === "Ctrl+Shift+F") focusGoto();
  if (key === "Ctrl+P") printDoc();
}

/* ── 문서를 누르면 펼친 것을 접는다 ── */

function watchOutside() {
  document.addEventListener("pointerdown", (event) => {
    if (!isFull()) return;
    if (event.target.closest(".full-grip, .full-rail, #sidebar, .layer, .backdrop, .toast-host")) return;
    if (isOpen("left") || event.target.closest(".docarea")) closePanels();
  });
  // 미리보기 칸 안을 누르면 누른 신호 대신 창이 초점을 잃는다
  window.addEventListener("blur", () =>
    setTimeout(() => {
      if (isFull() && document.activeElement?.tagName === "IFRAME") closePanels();
    }),
  );
  // 휴대폰에서 목차를 고르면 그 자리가 보이게 접는다
  document.getElementById("outline").addEventListener("click", (event) => {
    if (isPhone() && event.target.closest(".ol-item")) closePanels();
  });
}

export function initFullscreen() {
  body.append(edge, rail, grips.left, grips.right);
  initPageFloat(() => toggleFull(false));
  const print = el(
    "button.full-button.print-button",
    { type: "button", title: "인쇄 (Ctrl+P)", onclick: () => printDoc() },
    [icon("printer"), "인쇄"],
  );
  const button = el(
    "button.full-button",
    { type: "button", title: "전체보기 (F11)", onclick: () => toggleFull() },
    [icon("fullscreen"), "전체보기"],
  );
  document.getElementById("bartail").prepend(print, button);
  watchTopEdge();
  watchKeys();
  watchOutside();

  document.addEventListener("mode-changed", () => {
    if (isOpen("right")) renderRail();
    layoutFull();
  });
  docEvents.addEventListener("active", () => {
    if (isOpen("left")) closePanels();
    if (isOpen("right")) renderRail();
    layoutFull();
  });
  document.addEventListener("focusin", () => isFull() && layoutFull());
  window.addEventListener("resize", layoutFull);
  // 화면을 껐다 켜면 안드로이드가 막대를 다시 꺼내 놓는다
  document.addEventListener("visibilitychange", () => {
    if (IS_ANDROID && isFull() && !document.hidden) setWindow(true);
  });
}
