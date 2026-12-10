// 코단스 — 포인트 색: 고르기 판(테마 색·표준 색·다른 색·스포이트)과 화면 적용 (2026-12-04)
import { settings, setSetting } from "./store.js";
import { el, icon, popover, closeLayer } from "./ui.js";

/* ── 색 계산 ── */

const hexToRgb = (hex) => [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16));

const rgbToHex = (rgb) =>
  "#" +
  rgb
    .map((value) =>
      Math.round(Math.max(0, Math.min(255, value)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("");

const mix = (hex, target, amount) =>
  rgbToHex(hexToRgb(hex).map((value, index) => value + (target[index] - value) * amount));

function luminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((value) => {
    const channel = value / 255;
    return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

export function hslToHex(h, s, l) {
  const k = (n) => (n + h / 30) % 12;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, 9 - k(n), 1));
  return rgbToHex([f(0), f(8), f(4)].map((value) => value * 255));
}

export function hexToHsl(hex) {
  const [r, g, b] = hexToRgb(hex).map((value) => value / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h =
    max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}

export const isHex = (value) => /^#[0-9a-f]{6}$/i.test(value);

/* ── 화면 적용: 고른 색이 바탕에서 잘 안 보이면 밝기만 조금 옮겨 글자·아이콘으로 읽히게 한다 ── */

const BACKGROUNDS = { dark: "#121417", light: "#ffffff" };

export function applyAccent() {
  const root = document.documentElement.style;
  if (!settings.accent) {
    ["--accent", "--accent-soft", "--accent-ink"].forEach((name) => root.removeProperty(name));
    root.setProperty("--accent-ink", "#ffffff");
    return;
  }

  const background = BACKGROUNDS[settings.theme];
  const toward = settings.theme === "dark" ? [255, 255, 255] : [0, 0, 0];
  let color = settings.accent;
  for (let step = 1; contrast(color, background) < 3 && step <= 10; step++) {
    color = mix(settings.accent, toward, step * 0.08);
  }

  const [r, g, b] = hexToRgb(color);
  root.setProperty("--accent", color);
  root.setProperty(
    "--accent-soft",
    `rgba(${r}, ${g}, ${b}, ${settings.theme === "dark" ? 0.18 : 0.12})`,
  );
  root.setProperty("--accent-ink", luminance(color) > 0.45 ? "#111111" : "#ffffff");
}

function chooseAccent(hex) {
  setSetting("accent", hex);
  applyAccent();
  document.dispatchEvent(new CustomEvent("accent-changed"));
}

/* ── 고르기 판: 테마 색 10개와 그 밝기 단계, 표준 색 10개 ── */

const THEME_COLORS = [
  ["흰색", "#ffffff"],
  ["검정", "#000000"],
  ["회색", "#e8e8e8"],
  ["한스 남색", "#0d1b2a"],
  ["청록", "#156082"],
  ["한스 오렌지", "#e8610a"],
  ["초록", "#196b24"],
  ["하늘", "#0f9ed5"],
  ["보라", "#a02b93"],
  ["연두", "#4ea72e"],
];

const STANDARD_COLORS = [
  ["진한 빨강", "#c00000"],
  ["빨강", "#ff0000"],
  ["주황", "#ffc000"],
  ["노랑", "#ffff00"],
  ["연한 초록", "#92d050"],
  ["초록", "#00b050"],
  ["연한 파랑", "#00b0f0"],
  ["파랑", "#0070c0"],
  ["진한 파랑", "#002060"],
  ["보라", "#7030a0"],
];

const WHITE = [255, 255, 255];
const BLACK = [0, 0, 0];

/** 오피스와 같은 방식: 밝은 색은 어둡게, 어두운 색은 밝게, 나머지는 위로 밝게 셋·아래로 어둡게 둘. */
function shadesOf(hex) {
  const lightness = hexToHsl(hex)[2];
  if (lightness > 0.85) return [0.05, 0.15, 0.25, 0.35, 0.5].map((p) => mix(hex, BLACK, p));
  if (lightness < 0.05) return [0.5, 0.35, 0.25, 0.15, 0.05].map((p) => mix(hex, WHITE, p));
  const tints = lightness < 0.25 ? [0.9, 0.75, 0.5] : [0.8, 0.6, 0.4];
  return [...tints.map((p) => mix(hex, WHITE, p)), ...[0.25, 0.5].map((p) => mix(hex, BLACK, p))];
}

function swatch(hex, title) {
  const current = (settings.accent || "#e8610a").toLowerCase() === hex.toLowerCase();
  return el(`button.swatch${current ? ".current" : ""}`, {
    type: "button",
    title: `${title} ${hex.toUpperCase()}`,
    style: `background:${hex}`,
    onclick: () => {
      chooseAccent(hex);
      closeLayer();
    },
  });
}

export function openAccentPicker(anchor) {
  const themeGrid = el("div.swatch-grid.theme", {}, [
    ...THEME_COLORS.map(([name, hex]) => swatch(hex, name)),
    ...THEME_COLORS.map(([name, hex]) =>
      el(
        "div.swatch-column",
        {},
        shadesOf(hex).map((shade, index) => swatch(shade, `${name} ${index + 1}단계`)),
      ),
    ),
  ]);
  const standardGrid = el(
    "div.swatch-grid",
    {},
    STANDARD_COLORS.map(([name, hex]) => swatch(hex, name)),
  );

  const row = (iconName, label, action) =>
    el("button.menu-item", { type: "button", onclick: action }, [
      icon(iconName),
      el("span.menu-label", {}, label),
    ]);

  popover(
    anchor,
    el("div.accent-picker", {}, [
      el("p.picker-title", {}, "테마 색"),
      themeGrid,
      el("p.picker-title", {}, "표준 색"),
      standardGrid,
      el("div.menu-sep"),
      row("palette", "다른 색…", () => {
        closeLayer();
        openColorDialog();
      }),
      "EyeDropper" in window
        ? row("pipette", "스포이트 — 화면에서 색 집기", async () => {
            closeLayer();
            try {
              const { sRGBHex } = await new window.EyeDropper().open();
              chooseAccent(sRGBHex);
            } catch {
              /* Esc로 취소 */
            }
          })
        : null,
      row("reset", "기본 색(한스 오렌지)으로", () => {
        setSetting("accent", null);
        applyAccent();
        document.dispatchEvent(new CustomEvent("accent-changed"));
        closeLayer();
      }),
    ]),
    { align: "right" },
  );
}

/* ── 다른 색: 기본(벌집) · 사용자 지정(스펙트럼·RGB·HSL·16진수) ── */

const HEX_SIZE = 11;

function honeycomb(onPick, isSelected) {
  const radius = 6;
  const width = Math.sqrt(3) * HEX_SIZE;
  const cells = [];

  for (let q = -radius; q <= radius; q++) {
    for (let r = Math.max(-radius, -q - radius); r <= Math.min(radius, -q + radius); r++) {
      const x = width * (q + r / 2);
      const y = 1.5 * HEX_SIZE * r;
      const distance = (Math.abs(q) + Math.abs(r) + Math.abs(q + r)) / 2;
      const hue = (300 + (Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
      cells.push({ x, y, hex: hslToHex(hue, 1, 1 - distance * 0.125) });
    }
  }

  const grays = [...Array(13)].map((_, index) => mix("#ffffff", BLACK, (index + 1) / 14));
  const grayRow = [
    { x: -6.6 * width, y: 0, hex: "#ffffff", big: true },
    ...grays.map((hex, index) => ({ x: (index - 6) * width * 0.92, y: 0, hex })),
    { x: 6.6 * width, y: 0, hex: "#000000", big: true },
  ];

  const hexagon = ({ x, y, hex, big }, offsetY) => {
    const size = big ? HEX_SIZE * 1.45 : HEX_SIZE;
    const points = [...Array(6)]
      .map((_, index) => {
        const angle = (Math.PI / 3) * index - Math.PI / 2;
        return `${(x + size * Math.cos(angle)).toFixed(1)},${(y + offsetY + size * Math.sin(angle)).toFixed(1)}`;
      })
      .join(" ");
    const polygon = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
    polygon.setAttribute("points", points);
    polygon.setAttribute("fill", hex);
    polygon.dataset.hex = hex;
    if (isSelected(hex)) polygon.classList.add("picked");
    return polygon;
  };

  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  const height = 13 * 1.5 * HEX_SIZE;
  svg.setAttribute("viewBox", `${-7.8 * width} ${-height / 2 - 4} ${15.6 * width} ${height + 56}`);
  svg.classList.add("honeycomb");
  cells.forEach((cell) => svg.append(hexagon(cell, 0)));
  grayRow.forEach((cell) => svg.append(hexagon(cell, height / 2 + 30)));
  svg.addEventListener("click", (event) => {
    if (event.target.dataset.hex) onPick(event.target.dataset.hex);
  });
  return svg;
}

function openColorDialog() {
  const original = (settings.accent || "#e8610a").toLowerCase();
  let picked = original;

  const newSwatch = el("div.color-sample", {});
  const oldSwatch = el("div.color-sample", { style: `background:${original}` });
  const basicPane = el("div.color-pane");
  const customPane = el("div.color-pane", { hidden: true });

  // 사용자 지정: 가로 = 색상, 세로 = 채도(위가 진함), 오른쪽 막대 = 밝기
  const spectrum = el("canvas.spectrum", { width: 240, height: 160 });
  const lightBar = el("canvas.light-bar", { width: 16, height: 160 });
  const marker = el("div.spectrum-marker");
  const lightMarker = el("div.light-marker");
  const model = el("select.field.model", {}, [
    el("option", { value: "rgb" }, "RGB"),
    el("option", { value: "hsl" }, "HSL"),
  ]);
  const numberFields = [0, 1, 2].map(() =>
    el("input.field.mono", { type: "number", min: 0, max: 255 }),
  );
  const numberLabels = [0, 1, 2].map(() => el("span"));
  const hexField = el("input.field.mono", { maxLength: 7, spellcheck: false });

  let hsl = hexToHsl(picked);

  const drawSpectrum = () => {
    const context = spectrum.getContext("2d");
    for (let x = 0; x < spectrum.width; x++) {
      const gradient = context.createLinearGradient(0, 0, 0, spectrum.height);
      const hue = (x / spectrum.width) * 360;
      gradient.addColorStop(0, hslToHex(hue, 1, 0.5));
      gradient.addColorStop(1, hslToHex(hue, 0, 0.5));
      context.fillStyle = gradient;
      context.fillRect(x, 0, 1, spectrum.height);
    }
  };

  const drawLightBar = () => {
    const context = lightBar.getContext("2d");
    const gradient = context.createLinearGradient(0, 0, 0, lightBar.height);
    gradient.addColorStop(0, "#ffffff");
    gradient.addColorStop(0.5, hslToHex(hsl[0], hsl[1], 0.5));
    gradient.addColorStop(1, "#000000");
    context.fillStyle = gradient;
    context.fillRect(0, 0, lightBar.width, lightBar.height);
  };

  const sync = (source) => {
    newSwatch.style.background = picked;
    if (source !== "hsl") hsl = hexToHsl(picked);
    if (source !== "hex") hexField.value = picked.toUpperCase();

    const isRgb = model.value === "rgb";
    const values = isRgb
      ? hexToRgb(picked)
      : [Math.round(hsl[0]), Math.round(hsl[1] * 100), Math.round(hsl[2] * 100)];
    const labels = isRgb ? ["빨강(R)", "녹색(G)", "파랑(B)"] : ["색상(H)", "채도(S)", "밝기(L)"];
    const maxima = isRgb ? [255, 255, 255] : [359, 100, 100];
    numberFields.forEach((field, index) => {
      if (source !== "numbers") field.value = values[index];
      field.max = maxima[index];
      numberLabels[index].textContent = labels[index];
    });

    marker.style.left = `${(hsl[0] / 360) * 100}%`;
    marker.style.top = `${(1 - hsl[1]) * 100}%`;
    lightMarker.style.top = `${(1 - hsl[2]) * 100}%`;
    drawLightBar();
    basicPane
      .querySelectorAll("polygon")
      .forEach((node) => node.classList.toggle("picked", node.dataset.hex === picked));
  };

  const setPicked = (hex, source) => {
    picked = hex.toLowerCase();
    sync(source);
  };

  const dragOn = (canvas, onPoint) => {
    const handle = (event) => {
      const rect = canvas.getBoundingClientRect();
      const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
      const y = Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height));
      onPoint(x, y);
    };
    canvas.addEventListener("pointerdown", (event) => {
      canvas.setPointerCapture(event.pointerId);
      handle(event);
      canvas.onpointermove = handle;
    });
    canvas.addEventListener("pointerup", () => (canvas.onpointermove = null));
  };

  dragOn(spectrum, (x, y) => {
    hsl = [x * 359, 1 - y, hsl[2] === 0 || hsl[2] === 1 ? 0.5 : hsl[2]];
    setPicked(hslToHex(...hsl), "hsl");
  });
  dragOn(lightBar, (_x, y) => {
    hsl = [hsl[0], hsl[1], 1 - y];
    setPicked(hslToHex(...hsl), "hsl");
  });

  numberFields.forEach((field) =>
    field.addEventListener("input", () => {
      const values = numberFields.map((item) => Number(item.value) || 0);
      if (model.value === "rgb") {
        setPicked(rgbToHex(values), "numbers");
      } else {
        hsl = [values[0] % 360, values[1] / 100, values[2] / 100];
        setPicked(hslToHex(...hsl), "numbers");
      }
    }),
  );
  hexField.addEventListener("input", () => {
    const value = hexField.value.startsWith("#") ? hexField.value : `#${hexField.value}`;
    if (isHex(value)) setPicked(value, "hex");
  });
  model.addEventListener("change", () => sync());

  basicPane.append(
    el("p.muted", {}, "색(C):"),
    honeycomb(
      (hex) => setPicked(hex),
      (hex) => hex === picked,
    ),
  );
  customPane.append(
    el("p.muted", {}, "색(C):"),
    el("div.spectrum-row", {}, [
      el("div.spectrum-wrap", {}, [spectrum, marker]),
      el("div.light-wrap", {}, [lightBar, lightMarker]),
    ]),
    el("label.color-row", {}, [el("span", {}, "색 모델(D):"), model]),
    ...numberFields.map((field, index) => el("label.color-row", {}, [numberLabels[index], field])),
    el("label.color-row", {}, [el("span", {}, "16진수(H):"), hexField]),
  );

  const tabs = [
    ["기본", basicPane],
    ["사용자 지정", customPane],
  ].map(([label, pane], index) =>
    el(
      `button.color-tab${index === 0 ? ".on" : ""}`,
      {
        type: "button",
        onclick: (event) => {
          tabs.forEach((tab) => tab.classList.remove("on"));
          event.currentTarget.classList.add("on");
          basicPane.hidden = pane !== basicPane;
          customPane.hidden = pane !== customPane;
          if (pane === customPane) drawSpectrum();
        },
      },
      label,
    ),
  );

  const close = () => {
    backdrop.remove();
    document.removeEventListener("keydown", onKey, true);
  };
  const onKey = (event) => {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
    }
  };

  const box = el("div.dialog.color-dialog", { role: "dialog" }, [
    el("h2", {}, "색"),
    el("div.color-body", {}, [
      el("div", {}, [el("div.color-tabs", {}, tabs), basicPane, customPane]),
      el("div.color-side", {}, [
        el(
          "button.btn.primary",
          {
            type: "button",
            onclick: () => {
              chooseAccent(picked);
              close();
            },
          },
          "확인",
        ),
        el("button.btn", { type: "button", onclick: close }, "취소"),
        el("div.color-compare", {}, [
          el("span.muted", {}, "새 색"),
          newSwatch,
          oldSwatch,
          el("span.muted", {}, "현재 색"),
        ]),
      ]),
    ]),
  ]);
  const backdrop = el("div.backdrop", {}, [box]);
  document.body.append(backdrop);
  document.addEventListener("keydown", onKey, true);
  sync();
}
