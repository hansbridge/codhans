// 코단스 — PDF 편집 화면의 속성 막대: 고른 글·이미지·도형·주석 옆에 뜨는 도구와 글꼴·크기·색 고르기 (2026-12-24)
import { isPhone } from "../platform.js";
import { FACES } from "../pdfedit/index.js";
import { closeLayer, el, icon, iconButton, popover } from "../ui.js";
import { installedFamilies } from "./fonts.js";

const SIZES = [7, 8, 9, 10, 10.5, 11, 12, 13, 14, 16, 18, 20, 24, 28, 32, 40, 48, 60, 72];
const COLORS = [
  ["검정", [0, 0, 0, 255]],
  ["진회색", [64, 68, 74, 255]],
  ["회색", [138, 143, 150, 255]],
  ["흰색", [255, 255, 255, 255]],
  ["빨강", [214, 40, 40, 255]],
  ["주황", [232, 97, 10, 255]],
  ["노랑", [255, 214, 51, 255]],
  ["초록", [30, 132, 73, 255]],
  ["파랑", [26, 95, 180, 255]],
  ["남색", [13, 27, 42, 255]],
  ["보라", [122, 62, 157, 255]],
  ["분홍", [235, 110, 160, 255]],
];

export const cssColor = ([r, g, b, a = 255]) => `rgb(${r} ${g} ${b} / ${a / 255})`;
const toHex = ([r, g, b]) => `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const fromHex = (hex) => [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
const sizeText = (size) => String(Math.round(size * 10) / 10);

/** 상자 아래(자리가 없으면 위)에 붙는 막대. 휴대폰은 화면 아래에 고정한다 */
export function createBar(stage, sheet) {
  const node = el("div.pe-bar", { hidden: true, role: "toolbar" });
  // 막대를 눌러도 고치던 글의 초점과 선택이 풀리지 않게 한다
  node.addEventListener("pointerdown", (event) => {
    if (!event.target.closest("input")) event.preventDefault();
    event.stopPropagation();
  });
  /** 고치는 글에 대한 안내. 화면 위에 띠로 두면 치는 동안 쪽이 밀려 막대 바로 아래에 띄운다 */
  const tip = el("div.pe-tip", { hidden: true, role: "status" });
  tip.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  stage.append(node, tip);
  let spot = null;

  function placeTip(anchor = 0) {
    if (tip.hidden) return;
    const host = stage.getBoundingClientRect();
    const bar = node.getBoundingClientRect();
    if (isPhone()) {
      tip.style.top = `${bar.top - host.top - tip.offsetHeight - 8}px`;
      return;
    }
    const view = sheet.scroller.getBoundingClientRect();
    const below = bar.bottom + 8;
    const fits = below + tip.offsetHeight < view.bottom;
    const top = fits ? below : Math.min(bar.top, anchor || bar.top) - tip.offsetHeight - 8;
    const left = Math.min(bar.left, view.right - tip.offsetWidth - 14);
    tip.style.top = `${top - host.top}px`;
    tip.style.left = `${Math.max(view.left + 6, left) - host.left}px`;
    tip.style.visibility = node.style.visibility;
  }

  function follow() {
    if (!spot || node.hidden) return;
    if (isPhone()) return placeTip();
    if (!sheet.page(spot.page)) return hide();
    const view = sheet.scroller.getBoundingClientRect();
    const at = sheet.screenBox(spot.page, spot.box);
    const { offsetWidth: width, offsetHeight: height } = node;
    const below = at.bottom + 10;
    const above = at.top - height - 10;
    const top = below + height < view.bottom ? below : Math.max(view.top + 6, above);
    const left = Math.min(at.left, view.right - width - 14);
    const host = stage.getBoundingClientRect();
    node.style.left = `${Math.max(view.left + 6, left) - host.left}px`;
    node.style.top = `${top - host.top}px`;
    node.style.visibility = at.bottom < view.top || at.top > view.bottom ? "hidden" : "";
    placeTip(at.top);
  }

  function show(page, box, children) {
    spot = { page, box };
    node.replaceChildren(...children.filter(Boolean));
    node.hidden = false;
    follow();
  }

  function hide() {
    spot = null;
    node.hidden = true;
    tip.hidden = true;
  }

  /** children이 없으면 안내를 거둔다 */
  function tell(children) {
    tip.hidden = !children;
    if (!children) return;
    tip.replaceChildren(...children);
    follow();
  }

  return { node, tip, show, hide, follow, tell };
}

/* ── 막대에 들어가는 것들 ── */

export const gap = () => el("span.pe-gap");

export const barButton = (iconName, title, onclick, { on = false, danger = false, label } = {}) => {
  const button = iconButton(iconName, title, onclick);
  button.classList.toggle("on", on);
  button.classList.toggle("danger", danger);
  if (label) button.append(el("span", {}, label));
  return button;
};

const choiceRow = (label, picked, onclick, style) =>
  el(
    "button.pe-choice",
    {
      type: "button",
      onclick: () => {
        closeLayer();
        onclick();
      },
      style,
    },
    [el("span.check", {}, picked ? "✓" : ""), label],
  );

function openList(anchor, rows) {
  const list = el("div.pe-choices", {}, rows);
  popover(anchor, list);
  list.querySelector(".picked")?.scrollIntoView({ block: "center" });
  return list;
}

/** 문서 글꼴, 앱에 든 글꼴, PC에 설치된 글꼴 */
export function fontButton(current, onPick) {
  const button = el(
    "button.pe-pick.pe-font",
    {
      type: "button",
      title: "글꼴",
      onclick: async () => {
        const known = FACES.map(({ id, label }) =>
          choiceRow(label, label === current, () => onPick(id)),
        );
        const list = openList(button, known);
        const families = await installedFamilies();
        if (!families.length || !list.isConnected) return;
        const rows = families.map((name) =>
          choiceRow(name, name === current, () => onPick(name), `font-family:"${name}"`),
        );
        list.append(el("p.pe-choice-head", {}, "이 PC의 글꼴"), ...rows);
      },
    },
    [el("span", {}, current || "글꼴"), icon("chevronDown")],
  );
  return button;
}

export function sizeButton(size, onPick) {
  const button = el(
    "button.pe-pick",
    {
      type: "button",
      title: "글자 크기",
      onclick: () => {
        const field = el("input.field", { value: sizeText(size), inputMode: "decimal" });
        const accept = () => {
          const value = Number(field.value);
          closeLayer();
          if (value >= 1 && value <= 500) onPick(value);
        };
        field.addEventListener("keydown", (event) => event.key === "Enter" && accept());
        const rows = SIZES.map((step) =>
          choiceRow(sizeText(step), Math.abs(step - size) < 0.05, () => onPick(step)),
        );
        openList(button, [field, ...rows]).classList.add("narrow");
        if (!isPhone()) field.select();
      },
    },
    [sizeText(size), icon("chevronDown")],
  );
  return button;
}

/** none을 켜면 「없음」도 고를 수 있다(도형의 면·선) */
export function colorButton(title, color, onPick, { none = false } = {}) {
  const dot = el(`span.pe-dot${color ? "" : ".none"}`);
  if (color) dot.style.background = cssColor(color);
  const button = el(
    "button.tool",
    {
      type: "button",
      title,
      onclick: () => {
        const pick = (value) => {
          closeLayer();
          onPick(value);
        };
        const swatches = COLORS.map(([name, value]) => {
          const swatch = el("button.pe-swatch", { type: "button", title: name });
          swatch.style.background = cssColor(value);
          swatch.classList.toggle("on", Boolean(color) && toHex(value) === toHex(color));
          swatch.addEventListener("click", () => pick(value));
          return swatch;
        });
        const free = el("input", { type: "color", value: toHex(color || [0, 0, 0]) });
        free.addEventListener("change", () => pick([...fromHex(free.value), 255]));
        popover(
          button,
          el("div.pe-colors", {}, [
            el("div.pe-swatches", {}, swatches),
            el("label.pe-free", {}, [free, "직접 고르기"]),
            none ? choiceRow("없음", !color, () => onPick(null)) : null,
          ]),
        );
      },
    },
    [dot],
  );
  return button;
}

export function widthButton(width, onPick, steps = [0.5, 1, 1.5, 2, 3, 4, 6, 8, 12]) {
  const button = el(
    "button.pe-pick",
    {
      type: "button",
      title: "선 굵기",
      onclick: () =>
        openList(
          button,
          steps.map((step) =>
            choiceRow(`${step}pt`, Math.abs(step - width) < 0.05, () => onPick(step)),
          ),
        ).classList.add("narrow"),
    },
    [`${sizeText(width)}pt`, icon("chevronDown")],
  );
  return button;
}
