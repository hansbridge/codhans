// 코단스 — 보기 화면 배율: 숫자 입력, 자주 쓰는 배율, 끌어서 조절. PDF·문서·HTML·이미지·마크다운이 함께 쓴다 (2026-12-24)
import { closeLayer, el, iconButton, popover } from "./ui.js";

/**
 * 배율을 바꿀 수 있는 화면은 이런 묶음(zoomer)을 내놓는다.
 * { min, max, value, set(배율, 기준점), fits: [{ label, run }] }. 1이 100%, 기준점은 { clientX, clientY }
 */
const QUICK = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4];
const STEPS = [
  ...[0.1, 0.15, 0.2, 0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75],
  ...[2, 2.5, 3, 4, 5, 6, 8],
];
/** 마우스 휠 한 칸. 이보다 잘게 오는 값은 터치패드라 온 만큼만 바꾼다 */
const NOTCH = 50;
const NOTCH_RATIO = 1.1;
/** 손잡이가 100% 가까이 오면 붙는 폭(손잡이 전체 길이는 100) */
const SNAP = 2;
const TYPE_DELAY_MS = 700;

const clamp = (value, { min, max }) => Math.max(min, Math.min(max, value));
const percentOf = (value) => Math.round(value * 100);

/** 배율이 바뀌었거나 다른 화면으로 옮겼을 때 알린다 */
export const tellZoom = () => document.dispatchEvent(new CustomEvent("zoom-changed"));

export function stepZoom(zoomer, direction) {
  const { value } = zoomer;
  const next =
    direction > 0
      ? STEPS.find((step) => step > value + 0.005)
      : STEPS.findLast((step) => step < value - 0.005);
  if (next) zoomer.set(clamp(next, zoomer));
}

/** Ctrl+휠. 모든 보기 화면에서 한 칸에 바뀌는 크기가 같다 */
export function wheelZoom(zoomer, deltaY, origin) {
  const { value } = zoomer;
  let next = value * Math.exp(-deltaY / 500);
  if (Math.abs(deltaY) >= NOTCH) {
    next = value * NOTCH_RATIO ** -Math.sign(deltaY);
    // 1% 단위로 떨어지게 하되, 작은 배율에서도 한 칸은 움직인다
    const rounded = Math.round(next * 100) / 100;
    next = rounded === value ? value - Math.sign(deltaY) * 0.01 : rounded;
    if ((value - 1) * (next - 1) < 0) next = 1;
  }
  zoomer.set(clamp(next, zoomer), origin);
}

/** 두 손가락 확대. 지금 벌리는 중인지 알려 주는 함수를 돌려준다 */
export function pinchZoom(node, find) {
  let pinch = null;
  const gap = ([a, b]) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  node.addEventListener("touchstart", ({ touches }) => {
    const zoomer = touches.length === 2 && find();
    pinch = zoomer ? { zoomer, value: zoomer.value, gap: gap(touches) } : null;
  });
  node.addEventListener(
    "touchmove",
    (event) => {
      if (!pinch || event.touches.length !== 2) return;
      event.preventDefault();
      const [a, b] = event.touches;
      const middle = { clientX: (a.clientX + b.clientX) / 2, clientY: (a.clientY + b.clientY) / 2 };
      const next = (pinch.value * gap(event.touches)) / pinch.gap;
      pinch.zoomer.set(clamp(next, pinch.zoomer), middle);
    },
    { passive: false },
  );
  node.addEventListener("touchend", () => (pinch = null));
  return () => Boolean(pinch);
}

/* ── 손잡이: 가운데가 100%, 왼쪽은 최소까지, 오른쪽은 최대까지 ── */

const toHandle = (value, { min, max }) =>
  value <= 1
    ? 50 * (1 - Math.log(value) / Math.log(min))
    : 50 + (50 * Math.log(value)) / Math.log(max);

function fromHandle(place, { min, max }) {
  if (Math.abs(place - 50) <= SNAP) return 1;
  return place < 50 ? min ** (1 - place / 50) : max ** ((place - 50) / 50);
}

function makeSlider(find) {
  const slider = el("input.zoom-slider", {
    type: "range",
    min: 0,
    max: 100,
    step: 0.5,
    title: "배율 조절",
    "aria-label": "배율 조절",
  });
  slider.addEventListener("input", () => {
    const zoomer = find();
    zoomer?.set(Math.round(fromHandle(Number(slider.value), zoomer) * 100) / 100);
  });
  return slider;
}

/* ── 숫자 칸 ── */

function makeField(find, { onDone = () => {} } = {}) {
  const field = el("input.zoom-field", {
    type: "text",
    inputMode: "decimal",
    title: "배율 직접 입력",
    "aria-label": "배율(%)",
    spellcheck: false,
    autocomplete: "off",
  });
  const show = () => (field.value = `${percentOf(find()?.value ?? 1)}%`);

  const typedValue = () => parseFloat(field.value.replace(/[^\d.]/g, "")) / 100;
  let timer = 0;

  function apply() {
    const zoomer = find();
    const typed = typedValue();
    clearTimeout(timer);
    if (zoomer && typed > 0) zoomer.set(clamp(typed, zoomer));
    show();
  }

  field.addEventListener("keydown", (event) => {
    const step = { ArrowUp: 1, ArrowDown: -1 }[event.key];
    if (!["Enter", "Escape"].includes(event.key) && !step) return;
    event.preventDefault();
    event.stopPropagation();
    if (step) {
      apply();
      const zoomer = find();
      zoomer.set(clamp((percentOf(zoomer.value) + step) / 100, zoomer));
      show();
      field.select();
      return;
    }
    if (event.key === "Enter") apply();
    else show();
    closeLayer();
    field.blur();
    onDone();
  });
  // 휴대폰은 키보드를 닫아도 칸을 벗어난 것이 아니어서 끝을 알 수 없다. 입력을 멈추면 반영한다
  field.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const zoomer = find();
      const typed = typedValue();
      if (zoomer && typed >= zoomer.min) zoomer.set(clamp(typed, zoomer));
    }, TYPE_DELAY_MS);
  });
  field.addEventListener("change", apply);
  field.addEventListener("focus", () => field.select());
  return { field, show };
}

/* ── 한 번에 폭에 맞추기. 이미 맞춰져 있으면 쪽에 맞춘다 ── */

export function makeFitButton(find) {
  const fitted = () => Boolean(find()?.fitsWidth);
  const button = iconButton("fitWidth", "폭에 맞춤", () => {
    const [toWidth, toPage] = find().fits;
    (fitted() ? toPage : toWidth).run();
    update();
  });
  const update = () => (button.title = fitted() ? "쪽에 맞춤" : "폭에 맞춤");
  return { button, update };
}

/* ── 자주 쓰는 배율과 맞춤 ── */

function quickButtons(find, after) {
  const zoomer = find();
  const choose = (label, on, run) =>
    el(
      `button${on ? ".on" : ""}`,
      {
        type: "button",
        // 숫자 칸의 초점을 뺏지 않아야 입력하던 값이 먼저 적용되지 않는다
        onmousedown: (event) => event.preventDefault(),
        onclick: () => {
          run();
          after();
        },
      },
      label,
    );
  const quick = QUICK.filter((value) => value >= zoomer.min && value <= zoomer.max);
  return [
    el(
      "div.zoom-quick",
      {},
      quick.map((value) =>
        choose(`${percentOf(value)}%`, percentOf(zoomer.value) === percentOf(value), () =>
          zoomer.set(value),
        ),
      ),
    ),
    zoomer.fits.length
      ? el(
          "div.zoom-fits",
          {},
          zoomer.fits.map(({ label, run }) => choose(label, false, run)),
        )
      : null,
  ];
}

/* ── PC 상태 표시줄 오른쪽 끝 ── */

export function makeZoomStrip(find) {
  const { field, show } = makeField(find);
  const slider = makeSlider(find);
  const strip = el("span.zoom-strip", { hidden: true }, [
    iconButton("minus", "축소 (Ctrl+-)", () => stepZoom(find(), -1)),
    slider,
    iconButton("plus", "확대 (Ctrl+=)", () => stepZoom(find(), 1)),
    field,
  ]);

  field.addEventListener("click", () => {
    const done = () => {
      closeLayer();
      show();
      field.blur();
    };
    popover(field, el("div.zoom-panel", {}, quickButtons(find, done)), { align: "right" });
  });

  function update() {
    const zoomer = find();
    strip.hidden = !zoomer;
    if (!zoomer) return;
    if (document.activeElement !== field) show();
    slider.value = toHandle(zoomer.value, zoomer);
  }
  document.addEventListener("zoom-changed", update);
  return { strip, update };
}

/* ── 상태 표시줄이 없는 곳(휴대폰, 전체보기, 작업실의 실시간 보기): 누르면 펼쳐지는 창 ── */

export function openZoomPanel(anchor, zoomer) {
  const find = () => zoomer;
  const { field, show } = makeField(find, { onDone: closeLayer });
  const slider = makeSlider(find);
  const quick = el("div.zoom-choices");
  const panel = el("div.zoom-panel.full", {}, [
    el("div.zoom-row", {}, [
      iconButton("minus", "축소", () => stepZoom(zoomer, -1)),
      slider,
      iconButton("plus", "확대", () => stepZoom(zoomer, 1)),
      field,
    ]),
    quick,
  ]);

  function update() {
    if (panel.isConnected === false && panel.dataset.shown) {
      document.removeEventListener("zoom-changed", update);
      return;
    }
    if (document.activeElement !== field) show();
    slider.value = toHandle(zoomer.value, zoomer);
    quick.replaceChildren(...quickButtons(find, closeLayer).filter(Boolean));
  }
  update();
  document.addEventListener("zoom-changed", update);
  const layer = popover(anchor, panel, { align: "center" });
  panel.dataset.shown = "1";

  // 숫자 칸을 누르면 올라오는 키보드 위로 비킨다
  const clear = () => {
    if (!layer.isConnected) return window.removeEventListener("resize", clear);
    const style = getComputedStyle(document.documentElement);
    const covered = parseFloat(style.getPropertyValue("--inset-bottom")) || 0;
    const lowest = window.innerHeight - covered - layer.offsetHeight - 8;
    if (layer.offsetTop > lowest) layer.style.top = `${Math.max(8, lowest)}px`;
  };
  field.addEventListener("focus", () => setTimeout(clear, 400));
  window.addEventListener("resize", clear);
}

/** 보기 화면 윗줄에 두는 배율 단추 */
export function makeZoomButton(find) {
  const button = el("button.zoom-button", {
    type: "button",
    title: "배율",
    onclick: () => find() && openZoomPanel(button, find()),
  });
  const update = () => {
    const zoomer = find();
    button.hidden = !zoomer;
    if (zoomer) button.textContent = `${percentOf(zoomer.value)}%`;
  };
  return { button, update };
}
