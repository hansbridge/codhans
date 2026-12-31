// 코단스 — 옆 칸 폭 조절: 경계를 끌어 폭을 바꾸고, 두 번 누르면 처음 폭, 끝까지 밀면 접힌다. 마지막 폭은 남는다 (2026-12-30)
import { setSetting, settings } from "./store.js";
import { el, icon } from "./ui.js";

/** 이보다 좁게 밀면 접는다 */
const FOLD_PX = 120;
const STEP_PX = 24;

/**
 * host에 --이름 값으로 폭을 준다. 접히면 host에 「이름-folded」가 붙는다.
 * side: 옆 칸이 경계의 어느 쪽인가, max(): 지금 허용되는 가장 넓은 폭
 */
export function createWidthBar({ host, name, side, label, fallback, min, max }) {
  const saved = () => settings.widths?.[name] || {};
  const save = (patch) =>
    setSetting("widths", { ...settings.widths, [name]: { ...saved(), ...patch } });
  const clamp = (width) => Math.round(Math.max(min, Math.min(Math.max(min, max()), width)));

  const toggle = el("button.wb-open", { type: "button", title: `${label} 펼치기` }, [
    icon(side === "left" ? "chevronRight" : "chevronLeft"),
  ]);
  const node = el(
    `div.wb.${side}.${name}`,
    {
      role: "separator",
      tabIndex: 0,
      "aria-orientation": "vertical",
      "aria-label": `${label} 폭`,
      title: `드래그해 ${label} 폭 조절 · 더블클릭하면 기본 폭`,
    },
    toggle,
  );

  function apply(width = clamp(saved().width || fallback), folded = Boolean(saved().folded)) {
    host.style.setProperty(`--${name}`, `${width}px`);
    host.classList.toggle(`${name}-folded`, folded);
    node.setAttribute("aria-valuenow", String(folded ? 0 : width));
  }

  function setFolded(folded) {
    save({ folded });
    apply();
  }

  node.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest(".wb-open")) return;
    event.preventDefault();
    const start = event.clientX;
    const from = saved().folded ? 0 : clamp(saved().width || fallback);
    const sign = side === "left" ? 1 : -1;
    let next = null;
    node.setPointerCapture(event.pointerId);
    document.body.classList.add("resizing-col");
    const move = ({ clientX }) => {
      const raw = from + sign * (clientX - start);
      if (next === null && Math.abs(clientX - start) < 3) return;
      next = raw < FOLD_PX ? { folded: true } : { folded: false, width: clamp(raw) };
      apply(next.width, next.folded);
    };
    const end = () => {
      node.removeEventListener("pointermove", move);
      node.removeEventListener("lostpointercapture", end);
      document.body.classList.remove("resizing-col");
      if (next) save(next);
      apply();
    };
    node.addEventListener("pointermove", move);
    node.addEventListener("lostpointercapture", end);
  });
  node.addEventListener("dblclick", () => {
    save({ width: fallback, folded: false });
    apply();
  });
  node.addEventListener("keydown", (event) => {
    const step = { ArrowLeft: -STEP_PX, ArrowRight: STEP_PX }[event.key];
    if (!step) return;
    event.preventDefault();
    const width = clamp(saved().width || fallback) + (side === "left" ? step : -step);
    save({ width: clamp(width), folded: false });
    apply();
  });
  toggle.addEventListener("click", () => setFolded(false));
  window.addEventListener("resize", () => apply());
  apply();

  return { node, setFolded, isFolded: () => Boolean(saved().folded) };
}
