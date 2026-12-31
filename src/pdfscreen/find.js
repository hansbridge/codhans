// 코단스 — PDF 편집 화면의 찾기: 쪽마다 글을 읽어 가며 찾고, 찾은 자리를 칠한다 (2026-12-24)
import { el, iconButton } from "../ui.js";
import { rangeBoxes, shadeNodes, inside } from "./caret.js";
import { union } from "./select.js";

const fold = (text) => text.normalize("NFC").toLowerCase();

export function createFind({ sheet, onClose }) {
  const field = el("input.field", {
    type: "search",
    placeholder: "PDF에서 찾기",
    spellcheck: false,
  });
  const count = el("span.pdf-matches");
  const node = el("div.preview-bar.pdf-find", { hidden: true }, [
    field,
    count,
    iconButton("chevronUp", "이전 결과", () => step(-1)),
    iconButton("chevronDown", "다음 결과", () => step(1)),
    iconButton("close", "찾기 닫기", () => close()),
  ]);
  const layers = new Map();
  let matches = [];
  let at = -1;
  let turn = 0;
  let timer = 0;

  function matchesIn(blocks, page, wanted) {
    const found = [];
    for (const block of blocks) {
      const text = fold(block.text);
      for (let from = text.indexOf(wanted); from >= 0; from = text.indexOf(wanted, from + 1)) {
        const start = Array.from(text.slice(0, from)).length;
        const end = start + Array.from(wanted).length;
        found.push({ page, boxes: rangeBoxes(block, start, end) });
      }
    }
    return found;
  }

  function clearLayers() {
    for (const layer of layers.values()) layer.remove();
    layers.clear();
  }

  function draw() {
    clearLayers();
    for (const [index, match] of matches.entries()) {
      if (!layers.has(match.page)) layers.set(match.page, el("div.pe-shades"));
      const look = index === at ? ".found.on" : ".found";
      layers.get(match.page).append(...shadeNodes(sheet, match.boxes, look));
    }
    for (const [page, layer] of layers) sheet.over(page)?.append(layer);
    count.textContent = !field.value
      ? ""
      : matches.length
        ? `${at + 1} / ${matches.length}`
        : "없음";
  }

  function show() {
    const match = matches[at];
    if (match) sheet.reveal(match.page, union(match.boxes), 120);
    draw();
  }

  function step(direction) {
    if (!matches.length) return;
    at = (at + direction + matches.length) % matches.length;
    show();
  }

  async function run({ keep = false } = {}) {
    const mine = ++turn;
    const wanted = fold(field.value.trim());
    const before = keep ? matches[at] : null;
    const from = sheet.current;
    const found = [];
    if (!wanted) {
      matches = [];
      return draw();
    }
    count.textContent = "검색 중";
    for (let page = 0; page < sheet.count; page++) {
      found.push(...matchesIn(await sheet.load(page, "blocks"), page, wanted));
      if (mine !== turn || node.hidden) return;
    }
    matches = found;
    const spot = before?.boxes[0];
    const again = matches.findIndex(
      (match) => spot && match.page === before.page && inside(match.boxes[0], spot, 2),
    );
    const next = matches.findIndex((match) => match.page >= from);
    at = again >= 0 ? again : Math.max(0, next);
    if (keep) draw();
    else show();
  }

  function close() {
    turn++;
    node.hidden = true;
    matches = [];
    clearLayers();
    onClose();
  }

  field.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(run, 180);
  });
  field.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter" && !event.isComposing) step(event.shiftKey ? -1 : 1);
    if (event.key === "Escape") close();
  });

  return {
    node,
    open() {
      node.hidden = false;
      field.select();
      field.focus();
      if (field.value) run();
    },
    close,
    /** 문서가 바뀌었다. 열려 있으면 찾은 자리를 다시 맞춘다 */
    refresh() {
      if (node.hidden || !field.value) return;
      clearTimeout(timer);
      timer = setTimeout(() => run({ keep: true }), 400);
    },
    get isOpen() {
      return !node.hidden;
    },
  };
}
