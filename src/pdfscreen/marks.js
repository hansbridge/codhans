// 코단스 — PDF에 덧쓰기: 형광펜·밑줄·취소선, 메모, 글상자, 그리기, 도형, 서명. 본문은 바꾸지 않고 표준 주석으로 얹는다(도형은 본문) (2026-12-24)
import { settings, setSetting } from "../store.js";
import { el, iconButton } from "../ui.js";
import { inside, offsetAt, rangeBoxes, shadeNodes } from "./caret.js";
import { cssColor } from "./bar.js";
import { signImage } from "./sign.js";

/** 이 안에 다시 그으면 앞 획과 한 그림으로 묶는다 */
const STROKE_JOIN_MS = 1000;
const TEXTBOX_WIDTH = 160;
const SIGN_WIDTH = 130;

const PENS = {
  highlight: { type: "highlight", color: [255, 214, 51, 255] },
  ink: { color: [214, 40, 40, 255], width: 2 },
  textbox: { color: [0, 0, 0, 255], size: 12 },
  shape: { shape: "rect", stroke: [214, 40, 40, 255], fill: null, strokeWidth: 1.5 },
};

/** 마지막에 쓴 색·굵기를 다음에도 쓴다 */
export const pen = (name) => ({ ...PENS[name], ...settings.pdfPens?.[name] });
export const setPen = (name, patch) =>
  setSetting("pdfPens", { ...settings.pdfPens, [name]: { ...pen(name), ...patch } });

const boxOf = (a, b) => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.abs(a.x - b.x),
  height: Math.abs(a.y - b.y),
});

/** 누른 채 움직이는 동안 onMove, 떼면 onEnd(마지막 자리, 취소됐는지) */
function track(event, sheet, page, { onMove, onEnd }) {
  let last = sheet.pointAt(event, page);
  const move = (next) => {
    if (next.pointerId !== event.pointerId) return;
    last = sheet.pointAt(next, page);
    onMove(last, next);
  };
  const stop = (next) => {
    if (next.pointerId !== event.pointerId) return;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
    onEnd(last, next.type === "pointercancel" || sheet.pinching());
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", stop);
  window.addEventListener("pointercancel", stop);
}

/** onMade(쪽, 주석 id)는 새로 얹은 것을 고르게 할 때, done은 한 번 쓰고 선택 도구로 돌아갈 때 부른다 */
export function createMarks({ stage, pdf, sheet, attempt, onMade, done }) {
  /* ── 형광펜 ── */

  async function highlight(event, start) {
    const { page } = start;
    const layer = el("div.pe-shades");
    sheet.over(page).append(layer);
    const { type, color } = pen("highlight");
    layer.style.setProperty("--pen", cssColor([...color.slice(0, 3), 110]));
    const blocks = await sheet.load(page, "blocks");
    const from = blocks.findIndex((block) => inside(block, start, 3));
    const first = from < 0 ? 0 : offsetAt(blocks[from], start);
    let boxes = [];

    /** 끈 두 자리 사이의 글. 여러 문단에 걸치면 읽는 차례대로 이어 칠한다 */
    function cover(point) {
      if (from < 0) return [boxOf(start, point)];
      let to = blocks.findIndex((block) => inside(block, point, 3));
      if (to < 0) {
        const far = ({ y, height }) => Math.max(0, y - point.y, point.y - y - height);
        const near = blocks.filter((block) => block.x < point.x + 40 && !block.angle);
        const closest = near.sort((a, b) => far(a) - far(b))[0] || blocks[from];
        to = blocks.indexOf(closest);
      }
      const end = offsetAt(blocks[to], point);
      if (from === to) return rangeBoxes(blocks[from], Math.min(first, end), Math.max(first, end));
      const [low, high] = from < to ? [from, to] : [to, from];
      return blocks.slice(low, high + 1).flatMap((block, index, list) => {
        const length = Array.from(block.text).length;
        const begin = index === 0 ? (from < to ? first : end) : 0;
        const stop = index === list.length - 1 ? (from < to ? end : first) : length;
        return rangeBoxes(block, begin, stop);
      });
    }

    track(event, sheet, page, {
      onMove(point) {
        boxes = cover(point).filter(({ width }) => width > 1);
        layer.replaceChildren(...shadeNodes(sheet, boxes, ".pen"));
      },
      async onEnd(_, cancelled) {
        if (!cancelled && boxes.length) {
          await attempt(() => pdf.addAnnotation(page, { type, boxes, color }));
        }
        layer.remove();
      },
    });
  }

  /* ── 메모 ── */

  let note = null;
  /** 닫은 메모와 글상자의 내용이 쪽에 들어가는 중 */
  let adding = Promise.resolve();
  const add = (work) => (adding = Promise.all([adding, work]));

  function closeNote() {
    note?.finish();
    note = null;
  }

  /** 쪽 자리 옆에 여는 메모 창. 바깥을 누르거나 Esc로 닫으면 쓴 것이 남는다 */
  function openNote({ page, box, contents, save, remove }) {
    closeNote();
    const field = el("textarea", { value: contents, placeholder: "메모", rows: 4 });
    const node = el("div.pe-note", {}, [
      field,
      el("div.pe-note-foot", {}, [
        remove ? iconButton("trash", "메모 삭제", () => finish(remove)) : null,
        el("span.spacer"),
        el("button.btn.small.primary", { type: "button", onclick: () => finish() }, "완료"),
      ]),
    ]);
    node.addEventListener("pointerdown", (event) => event.stopPropagation());
    node.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") finish();
    });
    let open = true;
    function finish(instead) {
      if (!open) return adding;
      open = false;
      node.remove();
      if (note?.node === node) note = null;
      if (instead) add(instead());
      else if (field.value !== contents) add(save(field.value));
      return adding;
    }
    stage.append(node);
    const host = stage.getBoundingClientRect();
    const at = sheet.screenBox(page, box);
    const left = Math.min(at.right + 8 - host.left, host.width - node.offsetWidth - 14);
    const top = Math.min(at.top - host.top, host.height - node.offsetHeight - 14);
    node.style.left = `${Math.max(8, left)}px`;
    node.style.top = `${Math.max(8, top)}px`;
    field.focus();
    note = { node, finish };
  }

  const memo = ({ page, x, y }) =>
    openNote({
      page,
      box: { x, y, width: 20, height: 20 },
      contents: "",
      save: (contents) => attempt(() => pdf.addAnnotation(page, { type: "text", x, y, contents })),
    });

  const editNote = (page, data) =>
    openNote({
      page,
      box: data,
      contents: data.contents,
      save: (contents) => attempt(() => pdf.updateAnnotation(page, data.id, { contents })),
      remove: () => attempt(() => pdf.remove(page, [data.id])),
    });

  /* ── 글상자 ── */

  let writing = null;

  /** 쪽 위에 바로 쓰는 칸. 다른 곳을 누르면 쓴 것이 남는다 */
  function writeBox(page, box, { text = "", size, color, save }) {
    closeBox();
    const field = el("textarea.pe-textbox", { value: text, spellcheck: false });
    field.style.fontSize = `calc(var(--k) * ${size}px)`;
    field.style.color = cssColor(color);
    const fitHeight = () => {
      field.style.height = "0";
      field.style.height = `${field.scrollHeight}px`;
    };
    let open = true;
    function finish(keep = true) {
      if (!open) return adding;
      open = false;
      writing = null;
      const height = field.offsetHeight / sheet.scale;
      const next = field.value;
      const area = { ...box, height: Math.max(height, size * 1.4) };
      if (keep && next !== text) add(save(next, area));
      return adding.finally(() => field.remove());
    }
    field.addEventListener("input", fitHeight);
    field.addEventListener("pointerdown", (event) => event.stopPropagation());
    field.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") finish();
    });
    sheet.over(page).append(sheet.place(field, box));
    fitHeight();
    field.focus({ preventScroll: true });
    writing = { finish };
  }

  const closeBox = () => writing?.finish();

  function textbox(event, start) {
    const { page } = start;
    const { size, color } = pen("textbox");
    const preview = el("div.pe-marquee");
    sheet.over(page).append(preview);
    track(event, sheet, page, {
      onMove: (point) => sheet.place(preview, boxOf(start, point)),
      onEnd(point, cancelled) {
        preview.remove();
        if (cancelled) return;
        const drawn = boxOf(start, point);
        const room = sheet.page(page).width - start.x - 6;
        const box =
          drawn.width > 20
            ? { ...drawn, height: Math.max(drawn.height, size * 1.4) }
            : { x: start.x, y: start.y, width: Math.min(TEXTBOX_WIDTH, room), height: size * 1.4 };
        writeBox(page, box, {
          size,
          color,
          async save(text, area) {
            if (!text.trim()) return;
            const look = { type: "freetext", box: area, text, size, color };
            const made = await attempt(() => pdf.addAnnotation(page, look));
            if (made) onMade(page, made.id);
            done();
          },
        });
      },
    });
  }

  function editBox(page, data) {
    const { size = 12, color = [0, 0, 0, 255], text = data.contents } = data;
    const { x, y, width, height } = data;
    writeBox(
      page,
      { x, y, width, height },
      {
        text,
        size,
        color,
        async save(next, box) {
          if (!next.trim()) return attempt(() => pdf.remove(page, [data.id]));
          const made = await attempt(() =>
            pdf.updateAnnotation(page, data.id, { text: next, box }),
          );
          if (made) onMade(page, made.id);
        },
      },
    );
  }

  /* ── 그리기 ── */

  let drawing = null;

  function ink(event, start) {
    const { page } = start;
    const { color, width } = pen("ink");
    const points = [[start.x, start.y]];
    const line = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const { width: w, height: h } = sheet.page(page);
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.classList.add("pe-ink");
    line.setAttribute("stroke", cssColor(color));
    line.setAttribute("stroke-width", width);
    svg.append(line);
    sheet.over(page).append(svg);
    const paint = () =>
      line.setAttribute("points", points.map((point) => point.join(",")).join(" "));
    track(event, sheet, page, {
      onMove(_, next) {
        for (const step of next.getCoalescedEvents?.() || [next]) {
          const point = sheet.pointAt(step, page);
          points.push([point.x, point.y]);
        }
        paint();
      },
      async onEnd(point, cancelled) {
        if (cancelled) return svg.remove();
        if (points.length < 2) points.push([point.x + 0.1, point.y]);
        const joined =
          drawing?.page === page && performance.now() - drawing.at < STROKE_JOIN_MS && drawing;
        if (joined) {
          joined.strokes.push(points);
          joined.at = performance.now();
          await joined.ready;
          const { merge, strokes } = joined;
          joined.ready = attempt(() => pdf.updateAnnotation(page, joined.id, { strokes, merge }));
        } else {
          const merge = `ink-${Date.now()}`;
          const work = { page, merge, strokes: [points], at: performance.now(), id: null };
          drawing = work;
          work.ready = attempt(() =>
            pdf.addAnnotation(page, { type: "ink", strokes: work.strokes, color, width, merge }),
          ).then((made) => (work.id = made?.id));
        }
        await drawing.ready;
        svg.remove();
      },
    });
  }

  /* ── 도형 ── */

  function shape(event, start) {
    const { page } = start;
    const look = pen("shape");
    const node = el(`div.pe-shape.${look.shape}`);
    node.style.setProperty("--line", cssColor(look.stroke || look.fill || [0, 0, 0, 255]));
    let end = null;
    const onMove = (point, next) => {
      end = { ...point };
      const [dx, dy] = [point.x - start.x, point.y - start.y];
      if (next.shiftKey && look.shape === "line") {
        if (Math.abs(dx) > Math.abs(dy)) end.y = start.y;
        else end.x = start.x;
      } else if (next.shiftKey) {
        const side = Math.max(Math.abs(dx), Math.abs(dy));
        end.x = start.x + Math.sign(dx) * side;
        end.y = start.y + Math.sign(dy) * side;
      }
      if (!node.isConnected) sheet.over(page).append(node);
      if (look.shape === "line") {
        const turn = Math.atan2(end.y - start.y, end.x - start.x);
        sheet.place(node, {
          ...start,
          width: Math.hypot(end.x - start.x, end.y - start.y),
          height: 0,
        });
        node.style.rotate = `${turn}rad`;
      } else sheet.place(node, boxOf(start, end));
    };
    track(event, sheet, page, {
      onMove,
      async onEnd(_, cancelled) {
        const big = end && Math.hypot(end.x - start.x, end.y - start.y) > 3;
        if (big && !cancelled) {
          const points = [start.x, start.y, end.x, end.y];
          const fill = look.shape === "line" ? null : look.fill;
          const made = await attempt(() => pdf.addShape(page, { ...look, fill, points }));
          if (made) onMade(page, made.id, "object");
          done();
        }
        node.remove();
      },
    });
  }

  /* ── 서명 ── */

  let chosen = null;

  async function sign({ page, x, y }) {
    if (!chosen) return done();
    const image = await signImage(chosen);
    const height = (SIGN_WIDTH * chosen.height) / chosen.width;
    const box = { x: x - SIGN_WIDTH / 2, y: y - height / 2, width: SIGN_WIDTH, height };
    const made = await attempt(() => pdf.addAnnotation(page, { type: "stamp", image, box }));
    if (made) onMade(page, made.id);
    done();
  }

  return {
    press: {
      highlight,
      textbox,
      ink,
      shape,
      memo: (_, point) => memo(point),
      sign: (_, p) => sign(p),
    },
    editNote,
    editBox,
    setSign: (sign_) => (chosen = sign_),
    async close() {
      closeNote();
      closeBox();
      await adding;
    },
    get busy() {
      return Boolean(note || writing);
    },
  };
}
