// 코단스 — 스캔한 쪽의 글자 인식: 이 기기 안에서 읽어 본문에 글자층을 얹고, 숫자는 원본 조각과 나란히 놓고 확인한다 (2026-12-24)
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "../api.js";
import { cropOriginal } from "../ocr/index.js";
import { recognizeScan } from "../ocr/tauri.js";
import { IS_ANDROID } from "../platform.js";
import { el, iconButton, toast } from "../ui.js";
import { inside } from "./caret.js";

/** 인식에 넘길 그림의 긴 변. 더 크게 그려도 스캔 원본보다 선명해지지 않는다 */
const LONG_SIDE = 2600;
const MISSING_LANGUAGE =
  "윈도우에 한국어 글자 인식이 설치되지 않음. 설정 › 시간 및 언어 › 언어 및 지역 › 한국어 옵션에서 「광학 문자 인식」 설치";

const lettersOf = ({ text }) => text.match(/[가-힣A-Za-z0-9]/g)?.length || 0;
const chars = (text) => Array.from(text);

/** 두 상자가 겹친 넓이 */
const shared = (a, b) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) *
  Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));

/** 여러 쪽을 인식해도 확인할 숫자는 한 목록에서 본다. page는 엔진의 쪽 id라 순서를 바꿔도 따라간다 */
export function createScan({ stage, pdf, sheet, attempt, tell, checks }) {
  let numbers = [];
  let current = null;
  let working = false;
  const marks = new Map();

  const progress = el("span.pe-scan-count");
  const list = el("div.pe-scan-list");
  const panel = el("aside.pe-scan", { hidden: true }, [
    el("div.pe-scan-head", {}, [
      el("strong", {}, "숫자와 기호 확인"),
      el("span.spacer"),
      iconButton("close", "닫기", () => close()),
      progress,
    ]),
    list,
    el("div.pe-scan-foot", {}, [
      el("button.btn.small.primary", { type: "button", onclick: confirm }, "확인 후 다음"),
      el("button.btn.small", { type: "button", onclick: () => close() }, "나중에 확인"),
    ]),
  ]);
  stage.append(panel);

  const pageOf = (item) => {
    for (let index = 0; index < sheet.count; index++) {
      if (sheet.page(index).id === item.page) return index;
    }
    return -1;
  };

  /* ── 확인하지 않은 숫자를 파일마다 기억 ── */

  function remember() {
    const left = numbers.filter((item) => !item.done && pageOf(item) >= 0);
    const list = left.map(({ box, crop, text, reason, candidates, ...item }) => {
      return { page: pageOf(item), box, crop, text, reason, candidates };
    });
    checks.save(list).catch(() => {});
  }

  /** 지난번에 미룬 것. 그사이 지우거나 고쳐 그 자리에 같은 값이 없으면 뺀다 */
  async function recall() {
    const list = await checks.load().catch(() => []);
    for (const item of list) {
      if (item.page >= sheet.count) continue;
      const { x, y, width, height } = item.box;
      const middle = { x: x + width / 2, y: y + height / 2 };
      const blocks = await sheet.load(item.page, "blocks");
      if (!blocks.some((one) => inside(one, middle, 2) && one.text.includes(item.text))) continue;
      numbers.push({ ...item, page: sheet.page(item.page).id, value: item.text, done: false });
    }
    remind();
  }

  function remind() {
    const left = numbers.filter((item) => !item.done).length;
    if (!left) return;
    tell(`확인하지 않은 숫자 ${left}곳`, [["이어서 확인", open]], { stay: true, kind: "scan" });
  }

  /* ── 인식 ── */

  async function read(index) {
    const { width, height } = sheet.page(index);
    const scale = LONG_SIDE / Math.max(width, height);
    const drawn = await pdf.render(index, { scale, annotations: false });
    const image = { ...drawn, rgba: new Uint8ClampedArray(drawn.rgba) };
    const recognize = (rotation) => recognizeScan(image, { invoke, android: IS_ANDROID, rotation });
    let result = await recognize(0);
    // 거의 읽히지 않으면 옆으로 누운 종이일 수 있다. 바로 선 방향을 찾으면 쪽부터 돌린다
    if (lettersOf(result) < 12) {
      const turned = await recognize("auto");
      if (turned.rotation && lettersOf(turned) > lettersOf(result) * 2) {
        await pdf.rotatePages([index], turned.rotation);
        return read(index);
      }
      result = turned.rotation ? result : turned;
    }
    return { image, scale: image.width / width, result };
  }

  async function recognizePage(index) {
    const { image, scale, result } = await read(index);
    const box = ([x, y, width, height]) => ({
      x: x / scale,
      y: y / scale,
      width: width / scale,
      height: height / scale,
    });
    // 이미 글자가 있는 자리에는 겹쳐 넣지 않는다
    const blocks = await sheet.load(index, "blocks");
    const isNew = ({ rect }) => {
      const area = box(rect);
      return !blocks.some((block) => shared(block, area) > area.width * area.height * 0.5);
    };
    const lines = result.lines.filter(isNew);
    if (!lines.length) return 0;
    const words = lines.map(({ text, rect }) => ({ text, ...box(rect) }));
    await pdf.addTextLayer(index, words, { visible: false });

    const page = sheet.page(index).id;
    numbers = numbers.filter((item) => item.page !== page);
    for (const item of result.numbers.filter(isNew)) {
      numbers.push({
        page,
        box: box(item.rect),
        crop: cropOriginal(image, item.cropRect),
        text: item.text,
        value: item.text,
        reason: item.reasons[0]?.message || "",
        candidates: item.candidates,
        done: false,
      });
    }
    remember();
    return lines.length;
  }

  /** 쪽 순번들을 차례로 인식하고, 확인할 숫자가 있으면 목록을 연다 */
  async function recognize(pages) {
    if (working) return;
    working = true;
    let found = 0;
    try {
      for (const [turn, index] of pages.entries()) {
        const place = pages.length > 1 ? ` · ${turn + 1}/${pages.length}쪽` : "";
        tell(`글자 인식 중${place}`, [], { stay: true, kind: "scan" });
        found += await recognizePage(index);
      }
      const checks = numbers.filter((item) => !item.done).length;
      const rest = checks ? ` · 확인할 숫자 ${checks}곳` : "";
      tell(found ? `글자 인식 완료${rest}` : "새로 인식한 글자 없음", [], { kind: "scan" });
      if (checks) open();
    } catch (error) {
      if (error.code === "closed") return;
      const missing = error.code === "korean_language_missing";
      tell(missing ? MISSING_LANGUAGE : `글자 인식 실패 — ${errorText(error)}`, [], {
        stay: true,
        kind: "scan",
      });
    } finally {
      working = false;
    }
  }

  /* ── 숫자 확인 ── */

  function picture({ width, height, rgba }) {
    const canvas = el("canvas", { width, height });
    canvas.getContext("2d").putImageData(new ImageData(rgba, width, height), 0, 0);
    return canvas;
  }

  function rowOf(item) {
    const field = el("input", { value: item.value, spellcheck: false, ariaLabel: "인식한 값" });
    field.addEventListener("focus", () => select(item));
    field.addEventListener("input", () => (item.value = field.value));
    field.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" || event.isComposing) return;
      event.preventDefault();
      confirm();
    });
    const choose = (value) =>
      el(
        "button.link",
        {
          type: "button",
          onclick: () => {
            field.value = item.value = value;
            field.focus();
          },
        },
        value,
      );
    item.field = field;
    item.row = el(`div.pe-scan-row${item.done ? ".done" : ""}${item.reason ? ".doubt" : ""}`, {}, [
      el("div.pe-scan-crop", { onclick: () => field.focus() }, [picture(item.crop)]),
      field,
      item.reason
        ? el("p", {}, [item.reason, " ", ...item.candidates.slice(0, 3).map(choose)])
        : null,
    ]);
    return item.row;
  }

  function open() {
    // 틀렸을 까닭이 보이는 것부터, 나머지는 읽는 차례대로
    numbers.sort((a, b) => Boolean(b.reason) - Boolean(a.reason));
    list.replaceChildren(...numbers.map(rowOf));
    panel.hidden = false;
    stage.classList.add("scanning");
    count();
    (numbers.find((item) => !item.done) || numbers[0])?.field.focus();
  }

  function count() {
    const done = numbers.filter((item) => item.done).length;
    progress.textContent = `${numbers.length}곳 중 ${done}곳 확인 · 스캔 이미지와 대조`;
    drawMarks();
  }

  function drawMarks() {
    for (const node of marks.values()) node.remove();
    marks.clear();
    if (panel.hidden) return;
    for (const item of numbers) {
      const index = pageOf(item);
      if (index < 0) continue;
      const tone = item === current ? ".on" : item.done ? ".done" : "";
      const node = sheet.place(el(`div.pe-scan-mark${tone}`), item.box);
      sheet.over(index).append(node);
      marks.set(item, node);
    }
  }

  function select(item) {
    if (current === item) return;
    current?.row?.classList.remove("on");
    current = item;
    item.row.classList.add("on");
    item.row.scrollIntoView({ block: "nearest" });
    const index = pageOf(item);
    if (index >= 0) sheet.reveal(index, item.box, 80);
    drawMarks();
  }

  /** 고친 값을 글자층에 넣는다. 스캔 그림은 그대로 둔다 */
  async function correct(item) {
    const index = pageOf(item);
    const value = item.value.trim();
    if (index < 0 || !value || value === item.text) return true;
    const { x, y, width, height } = item.box;
    const middle = { x: x + width / 2, y: y + height / 2 };
    const block = (await sheet.load(index, "blocks")).find(
      (one) => inside(one, middle, 2) && one.text.includes(item.text),
    );
    if (!block) {
      toast("수정한 값을 적용할 텍스트를 찾을 수 없음", { tone: "danger" });
      return false;
    }
    // 한 줄에 같은 값이 여럿이면 자리가 가장 가까운 것을 바꾼다
    const whole = chars(block.text);
    const wanted = chars(item.text);
    const guess = ((x - block.x) / block.width) * whole.length;
    const starts = whole.flatMap((_, at) =>
      wanted.every((char, step) => whole[at + step] === char) ? [at] : [],
    );
    const [at] = starts.sort((a, b) => Math.abs(a - guess) - Math.abs(b - guess));
    whole.splice(at, wanted.length, ...chars(value));
    const made = await attempt(() => pdf.editText(index, block.id, { text: whole.join("") }));
    if (made) item.text = value;
    return Boolean(made);
  }

  async function confirm() {
    const item = current;
    if (!item || !(await correct(item))) return;
    item.done = true;
    remember();
    item.row.classList.add("done");
    const at = numbers.indexOf(item);
    const next = [...numbers.slice(at + 1), ...numbers.slice(0, at)].find((one) => !one.done);
    count();
    if (next) return next.field.focus();
    close();
    toast(`숫자 ${numbers.length}곳 확인 완료`);
  }

  function close() {
    if (panel.hidden) return;
    panel.hidden = true;
    stage.classList.remove("scanning");
    current?.row?.classList.remove("on");
    current = null;
    drawMarks();
    remind();
  }

  return {
    recognize,
    recall,
    close,
    draw: drawMarks,
    get isOpen() {
      return !panel.hidden;
    },
    /** 아직 확인하지 않은 숫자 */
    get left() {
      return numbers.filter((item) => !item.done && pageOf(item) >= 0).length;
    },
  };
}
