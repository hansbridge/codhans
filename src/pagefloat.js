// 코단스 — 전체보기의 PDF 쪽 이동 막대: 마우스를 움직이거나 화면을 누르면 아래에 잠시 나타난다 (2026-12-25)
import { active, docEvents, modeOf } from "./docs.js";
import { isPhone } from "./platform.js";
import * as preview from "./preview.js";
import { el, iconButton } from "./ui.js";
import { makeFitButton } from "./zoom.js";

const STAY_MS = 2000;
/** 막대를 부르지 않는 곳: 눌러서 할 일이 따로 있는 것들 */
const BUSY = "a, button, input, textarea, select, .page-list, .page-shade, .dv-view";

const isFull = () => document.body.classList.contains("full");
const node = el("div.page-float", { hidden: true, role: "toolbar", "aria-label": "쪽 이동" });
let timer = 0;
/** 지금 막대가 다루는 문서의 것들. 막대를 거두면 놓아 준다 */
let held = null;
let leave = () => {};

const controlsNow = () => {
  const controls = preview.pdfControls(active);
  return controls?.nav ? controls : null;
};

function build(controls) {
  release();
  const { nav, find, pan } = controls;
  const pager = nav.makePager();
  const list = nav.makeToggle();
  const line = () => el("i.bar-line");
  const fit = isPhone() ? null : makeFitButton(() => preview.zoomer(active));
  fit?.update();
  const hand = pan?.makeButton();
  node.replaceChildren(
    pager.node,
    line(),
    list,
    ...(hand ? [hand] : []),
    ...(fit
      ? [
          fit.button,
          iconButton("search", "PDF에서 찾기 (Ctrl+F)", () => find(true)),
          iconButton("exitFullscreen", "전체보기 해제 (F11)", leave),
        ]
      : []),
  );
  held = { controls, nav, pager, list, hand };
}

function release() {
  if (!held) return;
  held.pager.drop();
  held.nav.dropToggle(held.list);
  held.controls.pan?.dropButton(held.hand);
  held = null;
}

export function hidePageFloat() {
  clearTimeout(timer);
  node.hidden = true;
  release();
}

function hideSoon() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    // 막대 위에 있거나 쪽 번호를 치는 동안은 둔다
    if (node.matches(":hover") || node.querySelector("input:focus")) hideSoon();
    else hidePageFloat();
  }, STAY_MS);
}

/** 편집 중인 휴대폰에서는 아래 도구 줄 위에 놓는다 */
function place() {
  const strip = [...document.querySelectorAll(".pe-strip")].find((item) => item.offsetHeight);
  node.style.setProperty("--above", `${strip?.offsetHeight || 0}px`);
}

/** focus를 주면 쪽 번호를 바로 칠 수 있게 한다. PDF가 아니면 false */
export function showPageFloat({ focus = false } = {}) {
  const controls = isFull() && controlsNow();
  if (!controls) return false;
  if (node.hidden || held?.controls !== controls) build(controls);
  place();
  node.hidden = false;
  if (focus) held.pager.field.focus();
  hideSoon();
  return true;
}

/** 쪽 번호를 칠 자리로 간다(Ctrl+Alt+G) */
export function focusPageNumber() {
  const controls = controlsNow();
  if (!controls) return false;
  if (!isFull()) controls.pager.field.focus();
  else showPageFloat({ focus: true });
  return true;
}

export function initPageFloat(exit) {
  leave = exit;
  document.body.append(node);

  let last = "";
  document.addEventListener("pointermove", (event) => {
    if (!isFull() || event.pointerType !== "mouse" || event.buttons) return;
    // 화면이 바뀌기만 해도 오는 신호는 거른다
    const at = `${event.screenX},${event.screenY}`;
    if (at === last) return;
    last = at;
    if (document.querySelector(".backdrop, .print-window")) return;
    if (event.target.closest?.(".docarea, .page-float")) showPageFloat();
  });
  document.addEventListener("click", (event) => {
    if (!isFull() || event.pointerType !== "touch" || modeOf(active) === "edit") return;
    if (!event.target.closest(".docarea") || event.target.closest(BUSY)) return;
    if (node.hidden) showPageFloat();
    else hidePageFloat();
  });
  // 고른 쪽으로 넘기는 동안은 사라지지 않게 한다
  node.addEventListener("click", hideSoon);
  // 휴대폰의 쪽 목록에는 쪽 번호와 닫기가 따로 있다. 페이지 정리에는 쪽 이동이 없다
  document.addEventListener("outline-changed", () => {
    if (held && (!held.controls.nav || (isPhone() && held.nav.open))) hidePageFloat();
  });
  document.addEventListener("full-toggled", hidePageFloat);
  document.addEventListener("mode-changed", hidePageFloat);
  docEvents.addEventListener("active", hidePageFloat);
}
