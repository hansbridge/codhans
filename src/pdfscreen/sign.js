// 코단스 — 서명: 손으로 그리거나 이미지에서 가져와 저장해 두고 다시 쓴다. 공인 전자서명과는 다르다 (2026-12-24)
import { settings, setSetting } from "../store.js";
import { closeLayer, dialog, el, iconButton, popover, toast } from "../ui.js";
import { pickFile } from "./files.js";

const INK = "#16308c";
const PAD = { width: 560, height: 200 };
/** 저장해 둘 이미지의 긴 변. 설정에 함께 담기므로 크게 두지 않는다 */
const MAX_SIDE = 700;
/** 이보다 밝은 바탕은 투명하게 뺀다 */
const PAPER_LIGHT = 200;

const saved = () => settings.pdfSigns || [];

/** 저장한 서명 → 엔진에 넣을 그림 */
export async function signImage({ url }) {
  return (await fetch(url)).blob();
}

/** 그린 것·가져온 것의 빈 둘레를 잘라 낸 PNG */
function trimmed(canvas) {
  const context = canvas.getContext("2d", { willReadFrequently: true });
  const { data, width, height } = context.getImageData(0, 0, canvas.width, canvas.height);
  let [left, top, right, bottom] = [width, height, 0, 0];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] < 24) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (right <= left) return null;
  const cut = el("canvas", { width: right - left + 5, height: bottom - top + 5 });
  cut.getContext("2d").drawImage(canvas, 2 - left, 2 - top);
  return { url: cut.toDataURL("image/png"), width: cut.width, height: cut.height };
}

function drawPad() {
  const ratio = 2;
  const canvas = el("canvas.pe-pad", { width: PAD.width * ratio, height: PAD.height * ratio });
  const context = canvas.getContext("2d");
  const clear = () => context.clearRect(0, 0, canvas.width, canvas.height);
  Object.assign(context, { strokeStyle: INK, lineCap: "round", lineJoin: "round", lineWidth: 5 });
  let last = null;
  const spot = (event) => {
    const box = canvas.getBoundingClientRect();
    return [
      ((event.clientX - box.left) * canvas.width) / box.width,
      ((event.clientY - box.top) * canvas.height) / box.height,
    ];
  };
  canvas.addEventListener("pointerdown", (event) => {
    canvas.setPointerCapture(event.pointerId);
    last = spot(event);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!last) return;
    for (const step of event.getCoalescedEvents?.() || [event]) {
      const next = spot(step);
      context.beginPath();
      context.moveTo(...last);
      context.lineTo(...next);
      context.stroke();
      last = next;
    }
  });
  canvas.addEventListener("pointerup", () => (last = null));
  return { canvas, clear };
}

async function askDrawing() {
  const { canvas, clear } = drawPad();
  const body = el("div.pe-pad-box", {}, [canvas, iconButton("eraser", "다시 그리기", clear)]);
  const kept = await dialog({
    title: "새 서명",
    body,
    wide: true,
    buttons: [
      { label: "저장", value: true, primary: true },
      { label: "취소", value: null },
    ],
  });
  return kept ? trimmed(canvas) : null;
}

/** 종이에 쓴 서명 사진이면 바탕을 투명하게 뺀다 */
async function askImage() {
  const file = await pickFile("image/*");
  if (!file) return null;
  const picture = await createImageBitmap(file).catch(() => null);
  if (!picture) {
    toast("이미지를 읽을 수 없음", { tone: "danger" });
    return null;
  }
  const scale = Math.min(1, MAX_SIDE / Math.max(picture.width, picture.height));
  const canvas = el("canvas", {
    width: Math.round(picture.width * scale),
    height: Math.round(picture.height * scale),
  });
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(picture, 0, 0, canvas.width, canvas.height);
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  for (let at = 0; at < image.data.length; at += 4) {
    const light = Math.min(image.data[at], image.data[at + 1], image.data[at + 2]);
    if (light > PAPER_LIGHT) {
      image.data[at + 3] *= Math.max(0, 1 - (light - PAPER_LIGHT) / (245 - PAPER_LIGHT));
    }
  }
  context.putImageData(image, 0, 0);
  return trimmed(canvas);
}

/** 서명 단추를 눌렀을 때의 창. 고르거나 새로 만들면 onPick(서명) */
export function openSigns(anchor, onPick) {
  const keep = async (make) => {
    closeLayer();
    const made = await make();
    if (!made) return;
    setSetting("pdfSigns", [made, ...saved()].slice(0, 8));
    onPick(made);
  };
  const cards = saved().map((sign) =>
    el("div.pe-sign", {}, [
      el(
        "button",
        {
          type: "button",
          title: "이 서명 넣기",
          onclick: () => {
            closeLayer();
            onPick(sign);
          },
        },
        [el("img", { src: sign.url, alt: "저장한 서명" })],
      ),
      iconButton("trash", "저장한 서명 삭제", () => {
        setSetting(
          "pdfSigns",
          saved().filter((item) => item !== sign),
        );
        openSigns(anchor, onPick);
      }),
    ]),
  );
  popover(
    anchor,
    el("div.pe-signs", {}, [
      ...cards,
      el("button.menu-item", { type: "button", onclick: () => keep(askDrawing) }, "새로 그리기"),
      el(
        "button.menu-item",
        { type: "button", onclick: () => keep(askImage) },
        "이미지에서 가져오기",
      ),
    ]),
  );
}
