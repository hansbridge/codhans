// 코단스 — PDF 편집 화면: 쪽 위에서 글·이미지·도형·주석을 고르고 고치는 흐름을 한데 묶는다. 엔진은 pdfedit, 문서 상태는 desk.js (2026-12-24)
import "./pdfscreen.css";
import { errorText } from "../api.js";
import { toBlob } from "./picture.js";
import { isPhone } from "../platform.js";
import { dragPan } from "../dragpan.js";
import { createPageNav } from "../pagenav.js";
import { closeLayer, el, icon, iconButton, menu, menuAt, toast } from "../ui.js";
import {
  barButton,
  colorButton,
  createBar,
  fontButton,
  gap,
  sizeButton,
  widthButton,
} from "./bar.js";
import { createCaret, inside } from "./caret.js";
import { createCrop } from "./crop.js";
import { exportFile, pickFile } from "./files.js";
import { createFind } from "./find.js";
import { createMarks, pen, setPen } from "./marks.js";
import { createOrganizer } from "./organize.js";
import { createRows } from "./rows.js";
import { createScan } from "./scan.js";
import { createSelection } from "./select.js";
import { createSheet } from "./sheet.js";
import { openSigns } from "./sign.js";
import { makeFitButton, makeZoomButton, openZoomPanel, stepZoom, tellZoom } from "../zoom.js";

const TOOLS = {
  select: { label: "선택", icon: "pointer" },
  text: { label: "텍스트", icon: "text" },
  image: { label: "이미지", icon: "image" },
  shape: { label: "도형", icon: "shapes", draws: true },
  highlight: { label: "형광펜", icon: "mark", draws: true },
  memo: { label: "메모", icon: "memo" },
  textbox: { label: "글상자", icon: "textbox", draws: true },
  ink: { label: "그리기", icon: "pencil", draws: true },
  sign: { label: "서명", icon: "signature" },
  organize: { label: "페이지 정리", icon: "pages" },
};
const MARK_TYPES = { highlight: "형광펜", underline: "밑줄", strikeout: "취소선" };
const SHAPES = { rect: "사각형", ellipse: "원", line: "선" };
const ALIGNS = { left: "왼쪽 정렬", center: "가운데 정렬", right: "오른쪽 정렬" };
const TEXT_MARKS = new Set(Object.keys(MARK_TYPES).concat("squiggly"));
/** 쪽의 이만큼을 덮는 이미지는 스캔한 종이로, 도형은 바탕으로 본다 */
const PAGE_COVER = 0.85;
/** 이보다 글자가 많으면 이미 글자가 있는 쪽으로 본다 */
const SCAN_LETTERS = 40;
const IMAGE_SHARE = 0.45;

/**
 * desk는 desk.js의 문서 상태. host는 바깥 연결:
 * { page: 처음 보일 쪽, onPage, onTools(도구 줄을 다시 그릴 때), save, saveAs, originals(메뉴 항목), folder, print }
 */
export function createScreen(stage, desk, host) {
  const { pdf, doc } = desk;
  let tool = "text";
  let info = desk.info;
  let cropping = null;
  let barKey = "";
  let started = false;
  const outlines = new Map();

  /* ── 실패 알리기 ── */

  /** quiet에 적은 종류의 실패는 알리지 않고 오류를 돌려준다 */
  async function attempt(work, { quiet } = {}) {
    try {
      const result = (await work()) ?? true;
      tellOutside(result);
      return result;
    } catch (error) {
      if (error.code === "aborted" || error.code === "closed") return undefined;
      if (quiet && error.code === quiet) return error;
      const lasting = error.code === "engine" || error.code === "memory";
      toast(errorText(error), { tone: "danger", duration: lasting ? 15_000 : 5000 });
      return undefined;
    }
  }

  /* ── 화면 ── */

  const counts = el("span.pe-counts");
  const options = el("div.pe-options");
  /** 페이지 정리는 쪽을 작은 그림으로 늘어놓은 화면이라 배율이 없다 */
  const zoomerNow = () => (tool === "organize" ? null : sheet.zoomer);
  const zoomButton = makeZoomButton(zoomerNow);
  const fitButton = makeFitButton(() => sheet.zoomer);
  fitButton.button.classList.add("pdf-wide", "page-tool");
  const phoneTools = el("div.pe-phone-tools", {}, [
    iconButton("undo", "실행 취소", undo),
    iconButton("redo", "다시 실행", redo),
    iconButton("save", "저장", () => host.save()),
    iconButton("more", "더 보기", (event) => menuAt(event.currentTarget, moreItems())),
  ]);
  const status = el("div.preview-bar.pdf-bar.pe-status", {}, [
    el("span.preview-address.file-name", {}, doc.name),
    counts,
    options,
    el("span.spacer"),
    zoomButton.button,
    fitButton.button,
    phoneTools,
  ]);
  const notice = el("div.notice.pe-notice", { hidden: true });
  const strip = el("div.pe-strip");

  const sheet = createSheet(pdf, {
    onPage(index) {
      nav.update();
      host.onPage(index + 1);
      showCounts();
    },
    onZoom: () => {
      zoomButton.update();
      fitButton.update();
      tellZoom();
      bar.follow();
    },
    onDrawn: (index) => outline(index),
  });
  const nav = createPageNav(stage, {
    scroller: sheet.scroller,
    get count() {
      return sheet.count;
    },
    get current() {
      return sheet.current + 1;
    },
    step: (direction) => sheet.goTo(sheet.current + direction),
    goTo: (page) => sheet.goTo(page - 1),
    size: (page) => sheet.page(page - 1),
    stamp: (page) => `${sheet.page(page - 1)?.id}:${sheet.page(page - 1)?.stamp}`,
    paint: (page, width) => sheet.thumb(page - 1, width),
  });
  const listButton = nav.makeToggle();
  listButton.classList.add("page-tool");
  listButton.dataset.outline = "";
  const pager = nav.makePager();
  status.prepend(listButton);
  status.insertBefore(pager.node, zoomButton.button);
  const bar = createBar(stage, sheet);
  sheet.scroller.addEventListener("scroll", bar.follow, { passive: true });

  const caret = createCaret({
    pdf,
    sheet,
    attempt,
    onState: showBar,
    onSubstitute: tellSubstitute,
    onOverlap: tellOverlap,
  });
  const selection = createSelection({ pdf, sheet, attempt, onChange: showBar });
  const rows = createRows({ pdf, sheet, attempt, onAdded: editNewRow });
  const find = createFind({ sheet, onClose: () => sheet.scroller.focus({ preventScroll: true }) });
  const marks = createMarks({
    stage,
    pdf,
    sheet,
    attempt,
    onMade: (page, id, type = "annotation") => selectById(page, type, id),
    done: () => setTool("select"),
  });
  const organizer = createOrganizer({
    doc,
    pdf,
    attempt,
    folder: host.folder,
    onOpen(index) {
      setTool("text");
      sheet.goTo(index);
    },
    onCount: showCounts,
  });

  const scan = createScan({ stage, pdf, sheet, attempt, tell, checks: host.checks });

  stage.prepend(status, notice, find.node, ...nav.parts, sheet.scroller, organizer.node, strip);

  /* ── 상태 줄 ── */

  async function showCounts(total, picked) {
    if (tool === "organize") {
      if (total) counts.textContent = `${total}쪽${picked ? ` · ${picked}쪽 선택` : ""}`;
      return;
    }
    const index = sheet.current;
    const [blocks, objects] = await Promise.all([
      sheet.load(index, "blocks"),
      sheet.load(index, "objects"),
    ]).catch(() => [[], []]);
    if (index !== sheet.current || tool === "organize") return;
    const of = (kind) => objects.filter((object) => object.kind === kind).length;
    const parts = { 텍스트: blocks.length, 이미지: of("image"), 도형: of("path") };
    counts.textContent = Object.entries(parts)
      .filter(([, count]) => count)
      .map((part) => part.join(" "))
      .join(" · ");
    offerRecognition(index, blocks, objects);
  }

  let noticeTimer = 0;
  /** 고치는 글에 대한 안내(near)는 글자 막대 아래에, 문서 전체에 대한 안내는 쪽 위 띠에 보인다 */
  function tell(text, actions = [], { stay = false, kind = "info", about, near = false } = {}) {
    clearTimeout(noticeTimer);
    const place = near && !bar.node.hidden ? bar.tip : notice;
    clearNotice();
    place.dataset.kind = kind;
    const children = [
      place === notice || kind !== "info" ? icon(kind === "info" ? "info" : "alert") : null,
      el("span", {}, about ? [el("b", {}, text), el("small", {}, about)] : text),
      el("span.notice-actions", {}, [
        ...actions.map(([label, run]) =>
          el("button.link", { type: "button", onclick: run }, label),
        ),
        iconButton("close", "닫기", () => clearNotice()),
      ]),
    ].filter(Boolean);
    if (place === notice) {
      notice.replaceChildren(...children);
      notice.hidden = false;
    } else bar.tell(children);
    if (!stay) noticeTimer = setTimeout(clearNotice, 7000);
  }

  /** kind를 주면 그 종류의 안내만 거둔다 */
  function clearNotice(kind) {
    for (const place of [notice, bar.tip]) {
      if (!kind || place.dataset.kind === kind) place.hidden = true;
    }
  }

  function tellSubstitute({ substitutes, missing }) {
    const chars = Array.from(missing);
    const rest = chars.length > 6 ? ` 외 ${chars.length - 6}자` : "";
    const shown = chars
      .slice(0, 6)
      .map((char) => `「${char}」`)
      .join("");
    tell(`문서 글꼴에 없는 글자 ${shown}${rest}`, [], {
      about: `${substitutes.join(", ")}로 표시하고 파일에 포함`,
      near: true,
    });
  }

  notice.addEventListener("pointerdown", (event) => event.preventDefault());

  function tellOverlap(overlap) {
    if (!overlap) {
      clearNotice("overlap");
      showOverlap(null);
      return;
    }
    showOverlap(overlap);
    const text = overlap.outOfPage
      ? "늘어난 텍스트가 쪽을 벗어남"
      : overlap.outOfCell
        ? "늘어난 텍스트가 칸을 벗어남"
        : "늘어난 텍스트가 아래 내용과 겹침";
    const fix = (how) => () => {
      clearNotice();
      caret.resolveOverlap(how).then(() => caret.refocus());
    };
    const actions = [
      [overlap.outOfCell ? "행 높이 늘리기" : "아래 내용 이동", fix("push")],
      ["글자 축소", fix("shrink")],
    ];
    tell(text, actions, { stay: true, kind: "overlap", near: true });
  }

  /** 편집 결과에 쪽 밖으로 나간 글자가 있으면 알리고, 다시 들어오면 거둔다 */
  function tellOutside({ outside, overlap }) {
    if (outside && !overlap) {
      const text = `쪽 밖으로 나간 글자 ${outside.count}자 — 인쇄물과 저장한 파일에 표시되지 않음`;
      const back = () => {
        clearNotice();
        undo();
      };
      tell(text, [["실행 취소", back]], { stay: true, kind: "outside", near: true });
    } else if (outside === null) {
      clearNotice("outside");
    }
  }

  const clash = el("div.pe-clashes");
  function showOverlap(overlap) {
    clash.remove();
    const page = caret.active?.page;
    if (!overlap?.objects?.length || page === undefined) return;
    clash.replaceChildren(
      ...overlap.objects.map((object) => sheet.place(el("div.pe-clash"), object)),
    );
    sheet.over(page).append(clash);
  }

  /* ── 고칠 수 있는 자리의 옅은 테두리 ── */

  async function outline(index) {
    const page = sheet.page(index);
    const [blocks, objects] = await Promise.all([
      sheet.load(index, "blocks"),
      sheet.load(index, "objects"),
    ]).catch(() => [[], []]);
    if (sheet.page(index) !== page || !page.canvas) return;
    if (!outlines.has(page.id)) outlines.set(page.id, el("div.pe-outlines"));
    const layer = outlines.get(page.id);
    if (layer.dataset.stamp !== String(page.stamp)) {
      layer.dataset.stamp = page.stamp;
      const boxes = [...blocks, ...objects.filter((object) => object.kind === "image")];
      layer.replaceChildren(
        ...boxes.map((box) => {
          const node = sheet.place(el("div.pe-outline"), box);
          node.box = box;
          return node;
        }),
      );
    }
    if (layer.parentNode !== page.over) page.over.prepend(layer);
    if (index === sheet.current) showCounts();
  }

  let hot = null;
  function hover(point) {
    const layer = point && sheet.over(point.page)?.querySelector(".pe-outlines");
    const next = layer && [...layer.children].find((node) => inside(node.box, point, 2));
    if (next === hot) return;
    hot?.classList.remove("hot");
    hot = next || null;
    hot?.classList.add("hot");
  }

  /* ── 스캔한 쪽 ── */

  const offered = new Set();
  /** 쪽을 덮은 이미지가 있고 글자는 쪽 번호·도장 정도뿐인가 */
  function isScan(index, blocks, objects) {
    const { width, height } = sheet.page(index);
    const covers = ({ kind, ...box }) =>
      kind === "image" && box.width * box.height > width * height * PAGE_COVER;
    const letters = blocks.reduce((sum, { text }) => sum + text.length, 0);
    return letters < SCAN_LETTERS && objects.some(covers);
  }

  function offerRecognition(index, blocks, objects) {
    const { id } = sheet.page(index) || {};
    if (tool !== "text" || offered.has(id)) return;
    if (!isScan(index, blocks, objects)) return;
    offered.add(id);
    askRecognition(index);
  }

  async function recognizeAll() {
    const pages = [];
    for (let index = 0; index < sheet.count; index++) {
      const found = [await sheet.load(index, "blocks"), await sheet.load(index, "objects")];
      if (isScan(index, ...found)) pages.push(index);
    }
    scan.recognize(pages);
  }

  /** 글자가 도형으로 된 쪽이나 일부만 이미지인 쪽도 직접 인식할 수 있다 */
  const recognizeItem = (index) => ({
    label: "이 쪽 글자 인식",
    icon: "scanText",
    disabled: !isAllowed("text"),
    action: () => scan.recognize([index]),
  });

  const askRecognition = (index) =>
    tell(
      "이미지로 된 쪽 · 글자 인식 후 본문 편집 가능",
      sheet.count > 1
        ? [
            ["이 쪽 인식", () => scan.recognize([index])],
            ["모든 쪽 인식", recognizeAll],
          ]
        : [["글자 인식", () => scan.recognize([index])]],
      { stay: true, kind: "scan" },
    );

  /* ── 도구 ── */

  async function setTool(next, anchor) {
    if (next === "image") return addImage();
    if (next === "sign") {
      openSigns(anchor || stage, (sign) => {
        marks.setSign(sign);
        useTool("sign");
        tell("서명 위치 선택", [], { kind: "sign" });
      });
      return;
    }
    await useTool(next);
  }

  async function useTool(next) {
    await settle();
    endCrop();
    caret.close();
    if (next !== "select" || tool === "organize") selection.clear();
    rows.hide();
    const organizing = next === "organize";
    if (organizing !== (tool === "organize")) {
      scan.close();
      if (organizing) find.close();
      listButton.hidden = organizing;
      organizer.show(organizing, info, sheet.current);
      sheet.scroller.hidden = organizing;
    }
    tool = next;
    zoomButton.update();
    tellZoom();
    stage.dataset.tool = next;
    sheet.scroller.classList.toggle("drawing", Boolean(TOOLS[next].draws));
    if (!organizing) sheet.draw();
    showTools();
    showCounts(info.pages.length, 1);
    document.dispatchEvent(new CustomEvent("outline-changed"));
  }

  const toolButton = (name) => {
    const { label, icon: iconName } = TOOLS[name];
    const allowed = isAllowed(name);
    return el(
      `button.tool.labeled${tool === name ? ".on" : ""}`,
      {
        type: "button",
        title: allowed ? label : `${label} — 이 PDF에서 제한된 편집`,
        disabled: !allowed,
        onclick: (event) => setTool(name, event.currentTarget),
      },
      [icon(iconName), el("span", {}, label)],
    );
  };

  function isAllowed(name) {
    const { content, annotate, assemble } = info.allows;
    if (name === "organize") return assemble;
    if (["highlight", "memo", "textbox", "ink", "sign"].includes(name)) return annotate;
    return name === "select" || content;
  }

  const group = (...children) => el("div.group", {}, children);
  const quiet = (iconName, title, run, disabled = false) => {
    const button = iconButton(iconName, title, run);
    button.disabled = disabled;
    return button;
  };

  /** PC 도구 모음에 들어갈 것 */
  const toolRow = () => [
    group(
      quiet("save", "저장 (Ctrl+S)", () => host.save()),
      quiet("saveAs", "다른 이름으로 저장 (Ctrl+Shift+S)", () => host.saveAs()),
      quiet("history", "보관한 원본", (event) => showOriginals(event.currentTarget)),
    ),
    group(
      quiet("undo", "실행 취소 (Ctrl+Z)", undo, !info.canUndo),
      quiet("redo", "다시 실행 (Ctrl+Y)", redo, !info.canRedo),
      quiet("search", "찾기 (Ctrl+F)", openFind),
    ),
    group(...["select", "text", "image", "shape"].map(toolButton)),
    group(...["highlight", "memo", "textbox", "ink", "sign"].map(toolButton)),
    group(toolButton("organize")),
  ];

  const showOriginals = async (anchor) => menuAt(anchor, await host.originals());

  const phoneButton = (name) =>
    el(
      `button${tool === name ? ".on" : ""}`,
      {
        type: "button",
        disabled: !isAllowed(name),
        onclick: (event) => setTool(name, event.currentTarget),
      },
      [icon(TOOLS[name].icon), el("span", {}, name === "organize" ? "페이지" : TOOLS[name].label)],
    );

  function moreItems() {
    const choose = (name) => ({
      label: TOOLS[name].label,
      icon: TOOLS[name].icon,
      disabled: !isAllowed(name),
      action: () => setTool(name),
    });
    return [
      choose("select"),
      choose("shape"),
      choose("textbox"),
      choose("ink"),
      "-",
      zoomerNow() && {
        label: "배율",
        icon: "zoom",
        action: () => openZoomPanel(phoneTools, sheet.zoomer),
      },
      { label: "찾기", icon: "findInFile", action: openFind },
      recognizeItem(sheet.current),
      { label: "다른 이름으로 저장", icon: "saveAs", action: () => host.saveAs() },
      { label: "보관한 원본", icon: "history", action: () => showOriginals(phoneTools) },
      { label: "인쇄", icon: "printer", action: () => host.print() },
    ];
  }

  /** 고른 도구의 색·굵기·종류 */
  function drawOptions() {
    const again = (name) => (patch) => {
      setPen(name, patch);
      drawOptions();
    };
    const kinds = (list, picked, onPick) =>
      Object.entries(list).map(([key, label]) =>
        el(
          `button.mode${picked === key ? ".on" : ""}`,
          { type: "button", onclick: () => onPick(key) },
          label,
        ),
      );
    const make = {
      highlight() {
        const { type, color } = pen("highlight");
        const set = again("highlight");
        return [
          ...kinds(MARK_TYPES, type, (next) => set({ type: next })),
          colorButton("색", color, (next) => set({ color: next })),
        ];
      },
      ink() {
        const { color, width } = pen("ink");
        const set = again("ink");
        return [
          colorButton("색", color, (next) => set({ color: next })),
          widthButton(width, (next) => set({ width: next })),
        ];
      },
      textbox() {
        const { color, size } = pen("textbox");
        const set = again("textbox");
        return [
          sizeButton(size, (next) => set({ size: next })),
          colorButton("글자 색", color, (next) => set({ color: next })),
        ];
      },
      shape() {
        const { shape, stroke, fill, strokeWidth } = pen("shape");
        const set = again("shape");
        const line = [
          ...kinds(SHAPES, shape, (next) => set({ shape: next })),
          colorButton("선 색", stroke, (next) => set({ stroke: next }), { none: shape !== "line" }),
        ];
        if (shape !== "line") {
          line.push(colorButton("면 색", fill, (next) => set({ fill: next }), { none: true }));
        }
        return [...line, widthButton(strokeWidth, (next) => set({ strokeWidth: next }))];
      },
    }[tool];
    options.replaceChildren(...(make ? make() : []));
    options.hidden = !make;
    if (isPhone()) strip.before(options);
    else counts.after(options);
  }

  function showTools() {
    drawOptions();
    strip.replaceChildren(
      ...["text", "image", "highlight", "memo", "sign", "organize"].map(phoneButton),
    );
    phoneTools.children[0].disabled = !info.canUndo;
    phoneTools.children[1].disabled = !info.canRedo;
    host.onTools();
  }

  /* ── 이미지 ── */

  async function addImage(file = null) {
    await settle();
    const picked = file || (await pickFile("image/*"));
    if (!picked) return;
    const picture = await createImageBitmap(picked).catch(() => null);
    if (!picture) return toast("이미지를 읽을 수 없음", { tone: "danger" });
    if (tool === "organize") await useTool("select");
    const page = sheet.current;
    const { width: pageWidth, height: pageHeight } = sheet.page(page);
    const scale = Math.min(
      (pageWidth * IMAGE_SHARE) / picture.width,
      (pageHeight * IMAGE_SHARE) / picture.height,
    );
    const width = picture.width * scale;
    const height = picture.height * scale;
    // 지금 보고 있는 부분의 가운데에 넣는다
    const view = sheet.scroller.getBoundingClientRect();
    const middle = sheet.pointAt(
      { clientX: view.left + view.width / 2, clientY: view.top + view.height / 2 },
      page,
    );
    const hold = (value, size, whole) => Math.max(0, Math.min(whole - size, value - size / 2));
    const x = hold(pageWidth / 2, width, pageWidth);
    const y = hold(middle.y, height, pageHeight);
    const made = await attempt(() => pdf.addImage(page, { image: picked, x, y, width, height }));
    if (!made) return;
    await useTool("select");
    await selectById(page, "object", made.id);
  }

  async function replaceImage({ page, id }) {
    const file = await pickFile("image/*");
    const made = file && (await attempt(() => pdf.replaceImage(page, id, file)));
    if (made) await selectById(page, "object", made.id ?? id);
  }

  async function exportImage({ page, id }) {
    const image = await attempt(() => pdf.exportImage(page, id));
    if (!image) return;
    const { blob, extension } = await toBlob(image);
    const name = doc.name.replace(/(\.pdf)?$/i, `_이미지.${extension}`);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    if (await attempt(() => exportFile(name, host.folder(), bytes).then(Boolean))) return;
  }

  function startCrop({ page, id, data }) {
    selection.clear();
    cropping = createCrop({
      sheet,
      page,
      data,
      async onEnd(area) {
        cropping = null;
        if (area) await attempt(() => pdf.cropImage(page, id, area));
        await selectById(page, "object", id);
      },
    });
    showBar();
  }

  const endCrop = () => cropping?.cancel();

  /* ── 고르기 ── */

  async function selectById(page, type, id) {
    const kind = { block: "blocks", object: "objects", annotation: "annotations" }[type];
    const data = (await sheet.load(page, kind)).find((item) => item.id === id);
    if (data) selection.set(page, [{ type, id, data }]);
  }

  /** 누른 자리에서 고를 것. 종이 전체를 덮은 바탕은 고르지 않는다 */
  function itemOf(hit, page, { backdrop: whole = false } = {}) {
    if (!hit) return null;
    const { annotation, block, object } = hit;
    if (annotation) return { type: "annotation", id: annotation.id, data: annotation };
    if (block) return { type: "block", id: block.id, data: block };
    const { width, height } = sheet.page(page);
    const backdrop = object && object.width * object.height > width * height * PAGE_COVER;
    if (!object || (backdrop && !whole)) return null;
    return { type: "object", id: object.id, data: object };
  }

  const hitAt = ({ page, x, y }) =>
    pdf.hit(page, x, y, 3 / Math.min(1, sheet.zoom)).catch(() => null);

  async function editText(page, picked, where) {
    selection.clear();
    let block = picked;
    // 스캔 위에 얹힌 보이지 않는 글은, 고칠 때 그 자리만 보이는 글자로 바꾼다
    if (block.invisible) {
      if (!(await attempt(() => pdf.showTextLayer(page, [block.id])))) return;
      const middle = { x: block.x + block.width / 2, y: block.y + block.height / 2 };
      const shown = await sheet.load(page, "blocks");
      block = shown.find((one) => !one.invisible && inside(one, middle, 2));
      if (!block) return;
    }
    await caret.open(page, block, where);
    if (isPhone() && sheet.zoom < 1.2) {
      const at = sheet.screenBox(page, block);
      sheet.setZoom(1.2, { clientX: at.left, clientY: at.top });
      sheet.reveal(page, block);
    }
  }

  /** 새 글은 가장 가까운 글의 모양을 따른다 */
  async function startText({ page, x, y }, cell) {
    const blocks = await sheet.load(page, "blocks");
    const far = (block) =>
      Math.hypot(
        Math.max(0, block.x - x, x - block.x - block.width),
        Math.max(0, block.y - y, y - block.y - block.height),
      );
    const near = blocks.filter(({ angle }) => !angle).sort((a, b) => far(a) - far(b))[0];
    const { size = 11, color = [0, 0, 0, 255], font, bold = false } = near || {};
    const look = { size, color, font, bold };
    if (cell) {
      const { table, row, col } = cell;
      const top = cell.y + (cell.height - size * 1.25) / 2;
      return caret.start(page, { x: cell.x + 4, y: top, cell: { table, row, col }, ...look });
    }
    return caret.start(page, { x, y: y - size * 0.6, ...look });
  }

  /** 눌러서 뗐을 때 */
  async function click(point, event, hit) {
    const { page } = point;
    const item = itemOf(hit, page, { backdrop: tool === "select" });
    const twice = event.detail >= 2;
    if (item?.type === "annotation") {
      const { data } = item;
      if (data.type === "text") return marks.editNote(page, data);
      if (data.type === "freetext" && twice) return marks.editBox(page, data);
      caret.close();
      return selection.set(page, [item]);
    }
    if (event.shiftKey && item) {
      caret.close();
      return selection.toggle(page, item);
    }
    if (tool === "text" || twice) {
      if (item?.type === "block") return editText(page, item.data, point);
      if (tool === "text" && hit?.cell) {
        selection.clear();
        return startText(point, hit.cell);
      }
      const isImage = item?.data.kind === "image";
      if (tool === "text" && !isImage) {
        selection.clear();
        const [blocks, objects] = await Promise.all([
          sheet.load(page, "blocks"),
          sheet.load(page, "objects"),
        ]);
        if (isScan(page, blocks, objects)) {
          return askRecognition(page);
        }
        return startText(point);
      }
    }
    caret.close();
    selection.set(page, item ? [item] : []);
  }

  /* ── 누르기 ── */

  async function onPointerDown(event) {
    if (event.button !== 0 || event.target.closest(".pe-grip, .pe-crop, .pe-textbox")) return;
    closeLayer();
    const point = sheet.pointAt(event);
    if (marks.busy) return marks.close();
    if (cropping) return cropping.accept();
    if (selection.onHandle(event)) {
      event.preventDefault();
      return selection.drag(event);
    }
    if (caret.onHandle(event)) {
      event.preventDefault();
      return caret.widen(event);
    }
    if (!point) {
      caret.close();
      return selection.clear();
    }
    if (caret.press(event, point)) return;
    const draw = marks.press[tool];
    if (draw) {
      event.preventDefault();
      caret.close();
      selection.clear();
      return draw(event, point);
    }
    // 손가락으로는 화면을 넘기는 중일 수 있어 뗀 뒤에 판단한다. 고른 것 위에서는 바로 끌 수 있다
    if (event.pointerType === "touch") {
      if (selection.has(point) && event.target.closest(".pe-select")) {
        return selection.drag(event, { onClick: () => tapAt(point, event) });
      }
      return;
    }
    event.preventDefault();
    sheet.scroller.focus({ preventScroll: true });
    if (selection.has(point) && !event.shiftKey && event.detail < 2) {
      return selection.drag(event, { onClick: () => tapAt(point, event) });
    }
    press(event, point);
  }

  const tapAt = async (point, event) => {
    await caret.flush();
    return click(point, event, await hitAt(point));
  };

  /** 누른 채 끌면 옮기거나 상자로 고르고, 그대로 떼면 누른 것으로 친다 */
  function press(event, point) {
    const hitting = caret.flush().then(() => hitAt(point));
    let dragged = false;
    let last = null;
    const follow = (next) => {
      if (next.pointerId === event.pointerId) last = next;
    };
    const stop = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
    const onMove = async (next) => {
      follow(next);
      if (dragged) return;
      if (Math.hypot(next.clientX - event.clientX, next.clientY - event.clientY) < 4) return;
      dragged = true;
      await grab(await hitting);
      stop();
      // 누른 곳에 무엇이 있는지 알아내는 동안 움직이거나 뗀 것을 끌기에 이어 준다
      window.dispatchEvent(new PointerEvent("pointermove", last));
      if (last.type !== "pointermove") window.dispatchEvent(new PointerEvent(last.type, last));
    };
    const onUp = async (next) => {
      follow(next);
      if (dragged || next.pointerId !== event.pointerId) return;
      stop();
      if (next.type === "pointerup") click(point, event, await hitting);
    };
    const grab = async (hit) => {
      const item = itemOf(hit, point.page);
      if (tool === "text" && item?.type === "block") {
        await editText(point.page, item.data, point);
        caret.press(event, point);
        return;
      }
      caret.close();
      if (!item || event.shiftKey) return selection.marquee(event, point);
      selection.set(point.page, [item]);
      selection.drag(event);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  /** 손가락: 화면을 넘기지 않고 뗐을 때만 click이 온다 */
  function onClick(event) {
    if (event.pointerType !== "touch" || marks.press[tool] || cropping) return;
    if (event.target.closest(".pe-grip, .pe-select, .pe-handle, .pe-textbox")) return;
    const point = sheet.pointAt(event);
    if (!point) return;
    if (
      caret.active?.block &&
      point.page === caret.active.page &&
      inside(caret.active.block, point, 3)
    ) {
      if (event.detail === 2) caret.selectWord(point);
      return;
    }
    tapAt(point, event);
  }

  let hoverFrame = 0;
  function onHover(event) {
    if (event.pointerType === "touch" || event.buttons) return;
    cancelAnimationFrame(hoverFrame);
    hoverFrame = requestAnimationFrame(() => {
      const point = sheet.pointAt(event);
      const editing = tool === "text" || tool === "select";
      hover(editing ? point : null);
      if (!event.target.closest(".pe-grip"))
        rows.hover(editing && isAllowed("text") ? point : null);
    });
  }

  async function onContext(event) {
    event.preventDefault();
    const point = sheet.pointAt(event);
    if (!point || tool === "organize") return;
    const { clientX, clientY } = event;
    if (caret.active) return menu(textItems(), clientX, clientY);
    if (!selection.has(point)) {
      const item = itemOf(await hitAt(point), point.page);
      selection.set(point.page, item ? [item] : []);
    }
    const row = await rows.rowAt(point).catch(() => null);
    menu(
      [
        ...selectionItems(),
        "-",
        row && {
          label: "표의 행 추가·복제·삭제",
          icon: "table",
          action: () =>
            rows.openAt({ getBoundingClientRect: () => new DOMRect(clientX, clientY) }, row),
        },
        { label: "이미지 붙여넣기", icon: "image", action: pasteImage },
        recognizeItem(point.page),
      ],
      clientX,
      clientY,
    );
  }

  /* ── 복사와 붙여넣기 ── */

  const copyText = (text) =>
    navigator.clipboard.writeText(text).then(() => toast("텍스트 복사 완료"));

  const textItems = () => [
    {
      label: "모두 선택",
      icon: "multiEdit",
      hint: "Ctrl+A",
      action: () => (caret.selectAll(), caret.refocus()),
    },
    { label: "복사", icon: "copy", hint: "Ctrl+C", action: copyCaret },
    { label: "텍스트 삭제", icon: "trash", danger: true, action: removeText },
  ];

  function copyCaret() {
    const [from, to] = caret.range();
    const chars = Array.from(caret.active.block?.text || "");
    copyText((from < to ? chars.slice(from, to) : chars).join(""));
    caret.refocus();
  }

  function selectionItems() {
    const { items = [], page } = selection.current || {};
    if (!items.length) return [];
    const blocks = items.filter(({ type }) => type === "block");
    const [only] = items.length === 1 ? items : [];
    return [
      only?.type === "block" && {
        label: "텍스트 편집",
        icon: "text",
        action: () => editText(page, only.data),
      },
      blocks.length > 0 && {
        label: "텍스트 복사",
        icon: "copy",
        action: () => copyText(blocks.map(({ data }) => data.text).join("\n")),
      },
      blocks.length > 1 && { label: "문단으로 합치기", icon: "alignLeft", action: mergeBlocks },
      {
        label: "삭제",
        icon: "trash",
        danger: true,
        hint: "Delete",
        action: () => selection.remove(),
      },
    ].filter(Boolean);
  }

  async function pasteImage() {
    const list = await navigator.clipboard.read().catch(() => []);
    for (const item of list) {
      const type = item.types.find((name) => name.startsWith("image/"));
      if (type) return addImage(await item.getType(type));
    }
    toast("클립보드에 이미지 없음");
  }

  function onPaste(event) {
    if (event.target.closest?.("input, textarea")) {
      if (event.target !== document.activeElement || !caret.active) return;
    }
    const file = [...event.clipboardData.files].find(({ type }) => type.startsWith("image/"));
    if (!file) return;
    event.preventDefault();
    addImage(file);
  }

  /* ── 속성 막대 ── */

  async function mergeBlocks() {
    const { page } = selection.current;
    const made = await attempt(() => pdf.mergeText(page, selection.ids()));
    if (made?.block) await selectById(page, "block", made.block);
  }

  async function splitBlock(page, id) {
    caret.close();
    await attempt(() => pdf.splitText(page, id));
    selection.clear();
  }

  async function removeText() {
    const { page, block } = caret.active;
    await caret.flush();
    caret.close();
    if (block) await attempt(() => pdf.deleteText(page, block.id));
  }

  /** 글 하나 또는 고른 글 여럿의 모양을 바꾼다 */
  async function styleText(patch) {
    if (caret.active) {
      await caret.change(patch);
      return caret.refocus();
    }
    const { page, items } = selection.current;
    const merge = `style-${Date.now()}`;
    const made = [];
    for (const { id } of items) {
      const result = await attempt(() => pdf.editText(page, id, { ...patch, merge }));
      if (result?.block) made.push(result.block);
    }
    const blocks = await sheet.load(page, "blocks");
    const found = blocks.filter(({ id }) => made.includes(id));
    selection.set(
      page,
      found.map((data) => ({ type: "block", id: data.id, data })),
    );
  }

  function textBar(page, block, { several = false } = {}) {
    const style = (patch) => styleText({ style: patch });
    const isParagraph = block.kind === "paragraph";
    const unit =
      block.id && !several
        ? el("span.pe-unit", {}, [
            el(
              `button.mode${isParagraph ? ".on" : ""}`,
              {
                type: "button",
                title: isParagraph ? "문단으로 편집 중" : "여러 줄을 선택해 문단으로 합치기",
                onclick: () =>
                  isParagraph ||
                  toast("선택 도구에서 여러 줄을 드래그로 선택한 뒤 「문단으로 합치기」"),
              },
              "문단",
            ),
            el(
              `button.mode${isParagraph ? "" : ".on"}`,
              {
                type: "button",
                title: "줄 단위로 나누기",
                onclick: () => isParagraph && splitBlock(page, block.id),
              },
              "줄",
            ),
          ])
        : null;
    return [
      several
        ? el("button.tool.labeled", { type: "button", onclick: mergeBlocks }, [
            icon("alignLeft"),
            el("span", {}, "문단으로 합치기"),
          ])
        : unit,
      several || unit ? gap() : null,
      fontButton(block.font, (font) => style({ font })),
      gap(),
      sizeButton(block.size, (size) => style({ size })),
      gap(),
      barButton("bold", "굵게 (Ctrl+B)", () => style({ bold: !block.bold }), { on: block.bold }),
      ...Object.entries(ALIGNS).map(([align, label]) =>
        barButton(
          `align${align[0].toUpperCase()}${align.slice(1)}`,
          label,
          () => styleText({ align }),
          {
            on: (block.align || "left") === align,
          },
        ),
      ),
      colorButton("글자 색", block.color, (color) => style({ color })),
      gap(),
      isPhone() && block.id ? rowButton(page, block) : null,
      barButton(
        "trash",
        "삭제 (Delete)",
        () => (caret.active ? removeText() : selection.remove()),
        {
          danger: true,
        },
      ),
      isPhone() && caret.active
        ? el("button.btn.small.primary", { type: "button", onclick: () => caret.close() }, "완료")
        : null,
    ];
  }

  /** 휴대폰에는 행 손잡이를 띄울 자리가 없어, 표 안의 글을 고르면 막대에 단추를 둔다 */
  function rowButton(page, block) {
    const button = barButton("table", "표의 행", async () => {
      const found = await rows.rowAt({
        page,
        x: block.x + block.width / 2,
        y: block.y + block.height / 2,
      });
      if (found) rows.openAt(button, found);
      else toast("표의 행이 아님");
    });
    return button;
  }

  function imageBar(page, item) {
    const target = { page, id: item.id, data: item.data };
    return [
      barButton("swap", "이미지 교체", () => replaceImage(target), { label: "이미지 교체" }),
      gap(),
      barButton("crop", "자르기", () => startCrop(target)),
      barButton("refresh", "시계 방향으로 90도 회전", () => selection.rotate(90)),
      barButton("download", "이미지 내보내기", () => exportImage(target)),
      gap(),
      barButton("trash", "삭제 (Delete)", () => selection.remove(), { danger: true }),
    ];
  }

  function shapeBar(page, items) {
    const [{ data }] = items;
    const change = async (patch) => {
      const merge = `shape-${Date.now()}`;
      for (const { id } of items)
        await attempt(() => pdf.styleShape(page, id, { ...patch, merge }));
      await selection.follow();
    };
    return [
      colorButton("선 색", data.stroke, (stroke) => change({ stroke }), { none: true }),
      widthButton(data.strokeWidth || 1, (strokeWidth) => change({ strokeWidth })),
      colorButton("면 색", data.fill, (fill) => change({ fill }), { none: true }),
      gap(),
      barButton("trash", "삭제 (Delete)", () => selection.remove(), { danger: true }),
    ];
  }

  function noteBar(page, item) {
    const { data } = item;
    const change = async (patch) => {
      const made = await attempt(() => pdf.updateAnnotation(page, item.id, patch));
      if (made?.id) await selectById(page, "annotation", made.id);
    };
    const isBox = data.type === "freetext";
    return [
      isBox
        ? barButton("text", "텍스트 편집", () => marks.editBox(page, data), { label: "편집" })
        : null,
      isBox && data.size ? sizeButton(data.size, (size) => change({ size })) : null,
      data.type !== "stamp" && data.color
        ? colorButton("색", data.color, (color) => change({ color }))
        : null,
      ["ink", "line", "square", "circle"].includes(data.type)
        ? widthButton(data.strokeWidth || 1, (width) => change({ width }))
        : null,
      TEXT_MARKS.has(data.type)
        ? barButton("memo", "메모 추가", () => marks.editNote(page, data), {
            on: Boolean(data.contents),
          })
        : null,
      gap(),
      barButton("trash", "삭제 (Delete)", () => selection.remove(), { danger: true }),
    ];
  }

  function cropBar() {
    return [
      el("span.pe-bar-note", {}, "남길 영역 선택"),
      gap(),
      el(
        "button.btn.small.primary",
        { type: "button", onclick: () => cropping.accept() },
        "자르기",
      ),
      el("button.btn.small", { type: "button", onclick: endCrop }, "취소"),
    ];
  }

  function multiBar(page, items) {
    const kinds = new Set(items.map(({ type, data }) => (type === "object" ? data.kind : type)));
    const [kind] = kinds;
    if (kinds.size === 1 && kind === "block")
      return textBar(page, items[0].data, { several: true });
    if (kinds.size === 1 && kind === "path") return shapeBar(page, items);
    return [
      el("span.pe-bar-note", {}, `${items.length}개 선택`),
      gap(),
      barButton("trash", "삭제 (Delete)", () => selection.remove(), { danger: true }),
    ];
  }

  /** 같은 것을 다시 그리지 않도록 보일 내용이 바뀐 때만 막대를 새로 만든다 */
  function showBar() {
    if (!started) return;
    const { active } = caret;
    const picked = selection.current;
    if (cropping) {
      barKey = "";
      return bar.show(cropping.page, cropping.box, cropBar());
    }
    if (!active && !picked) {
      barKey = "";
      return bar.hide();
    }
    const page = active ? active.page : picked.page;
    const target = active ? active.block || active.blank : picked.items.map(({ data }) => data);
    const box = active ? { height: 16, width: 1, ...target } : selection.box();
    const { x, y, width, height } = box;
    const spot = { x, y, width, height };
    const look = ({ id, font, size, bold, align, color, kind }) =>
      [id, font, size, bold, align, color, kind].join();
    const key =
      [Boolean(active), page, ...[target].flat().map(look)].join("|") + JSON.stringify(spot);
    if (key === barKey) return bar.follow();
    barKey = key;
    if (active) return bar.show(page, spot, textBar(page, target));
    const { items } = picked;
    const [item] = items;
    let nodes;
    if (items.length > 1) nodes = multiBar(page, items);
    else if (item.type === "block") nodes = textBar(page, item.data);
    else if (item.type === "annotation") nodes = noteBar(page, item);
    else if (item.data.kind === "image") nodes = imageBar(page, item);
    else nodes = item.data.kind === "path" ? shapeBar(page, items) : multiBar(page, items);
    bar.show(page, spot, nodes);
  }

  async function editNewRow(page, table, row) {
    const tables = await sheet.load(page, "tables");
    const cell = tables[table]?.cells.find((item) => item.row === row);
    if (!cell) return;
    sheet.reveal(page, cell);
    toast(`행 추가 완료 — ${page + 1}쪽`);
    const blocks = await sheet.load(page, "blocks");
    const middle = { x: cell.x + cell.width / 2, y: cell.y + cell.height / 2 };
    const filled = blocks.find((block) => inside(cell, { x: block.x + 1, y: block.y + 1 }));
    await useTool("text");
    if (filled) await editText(page, filled, [0, Array.from(filled.text).length]);
    else await startText({ page, ...middle }, { table, ...cell });
  }

  /* ── 실행 취소와 단축키 ── */

  const settle = async () => {
    await marks.close();
    await caret.flush();
  };

  async function travel(run) {
    await settle();
    await attempt(run);
    await caret.relocate();
    await selection.follow();
  }
  function undo() {
    return travel(() => pdf.undo());
  }
  function redo() {
    return travel(() => pdf.redo());
  }

  async function openFind() {
    if (tool === "organize") await useTool("text");
    find.open();
  }

  function escape() {
    if (cropping) return endCrop();
    if (caret.active) {
      const { page, block } = caret.active;
      caret.flush().then(() => {
        const now = caret.active?.block || block;
        caret.close();
        sheet.scroller.focus({ preventScroll: true });
        if (now) selectById(page, "block", now.id);
      });
      return;
    }
    if (selection.current) return selection.clear();
    if (scan.isOpen) return scan.close();
    if (tool !== "text" && tool !== "select") return setTool("select");
    return false;
  }

  const nudge = (dx, dy) => () => selection.current && selection.move(dx, dy, "nudge");
  const SELECTION_KEYS = {
    delete: () => selection.remove(),
    backspace: () => selection.remove(),
    arrowleft: nudge(-1, 0),
    arrowright: nudge(1, 0),
    arrowup: nudge(0, -1),
    arrowdown: nudge(0, 1),
    "shift+arrowleft": nudge(-10, 0),
    "shift+arrowright": nudge(10, 0),
    "shift+arrowup": nudge(0, -10),
    "shift+arrowdown": nudge(0, 10),
    enter: () => {
      const block = selection.only("block");
      if (block) editText(selection.current.page, block.data);
    },
    "ctrl+c": () => {
      const texts = selection.current.items.map(({ data }) => data.text).filter(Boolean);
      if (texts.length) copyText(texts.join("\n"));
    },
  };
  const KEYS = {
    "ctrl+z": undo,
    "ctrl+y": redo,
    "ctrl+shift+z": redo,
    "ctrl+f": openFind,
    "ctrl+=": () => zoomerNow() && stepZoom(sheet.zoomer, 1),
    "ctrl++": () => zoomerNow() && stepZoom(sheet.zoomer, 1),
    "ctrl+-": () => zoomerNow() && stepZoom(sheet.zoomer, -1),
    "ctrl+0": () => sheet.setZoom(1),
    "ctrl+b": () => {
      const block = caret.active?.block || selection.only("block")?.data;
      if (block) styleText({ style: { bold: !block.bold } });
    },
  };

  /** 이 화면이 처리한 키면 true. 메모·글상자·찾기 칸에서는 그 칸에 맡긴다 */
  function shortcut(combo, event) {
    const { target } = event;
    const typing = target.closest?.("input, textarea");
    const atCaret = typing?.classList.contains("pe-input");
    const zooming = ["ctrl+=", "ctrl++", "ctrl+-", "ctrl+0", "ctrl+f"].includes(combo);
    if (typing && !atCaret && !(zooming && stage.contains(target))) return false;
    if (!stage.contains(target) && target !== document.body) return false;
    if (event.isComposing) return false;
    if (combo === "escape") return escape() !== false;
    if (KEYS[combo]) {
      KEYS[combo]();
      return true;
    }
    if (!caret.active && selection.current && SELECTION_KEYS[combo]) {
      SELECTION_KEYS[combo]();
      return true;
    }
    if (typing || selection.current || tool === "organize") return false;
    return nav.keys(combo, event);
  }

  /* ── 연결 ── */

  const { scroller } = sheet;
  // 왼쪽 단추는 고르고 고치는 데 쓰므로 가운데 단추와 스페이스로만 옮긴다
  const pan = dragPan(scroller, { leftButton: false });
  scroller.addEventListener("pointerdown", onPointerDown);
  scroller.addEventListener("click", onClick);
  scroller.addEventListener("pointermove", onHover);
  scroller.addEventListener("pointerleave", (event) => {
    hover(null);
    if (!event.relatedTarget?.closest?.(".pe-grip")) rows.hide();
  });
  scroller.addEventListener("contextmenu", onContext);
  stage.addEventListener("paste", onPaste);
  const onPhone = () => started && showTools();
  window.addEventListener("resize", onPhone);
  // 자판이 올라와 화면이 줄면 고치던 줄을 다시 보이는 자리로 옮긴다
  const watchSize = new ResizeObserver(() => caret.active && caret.follow());
  watchSize.observe(scroller);

  const stopListening = pdf.on("change", (next) => {
    info = next;
    sheet.layout(next);
    organizer.layout(next);
    nav.refresh();
    showOutline();
    find.refresh();
    scan.draw();
    showTools();
    for (const id of outlines.keys()) {
      if (!next.pages.some((page) => page.id === id)) outlines.delete(id);
    }
  });

  let bookmarks = [];
  /** 목차 줄을 지금의 쪽 순서에 잇는다. 삭제한 쪽을 가리키는 줄은 누르지 못한다 */
  function showOutline() {
    const places = new Map(info.pages.map(({ id }, index) => [id, index]));
    nav.setOutline(
      bookmarks.map(({ title, depth, page }) => ({
        title,
        depth,
        go: places.has(page) ? () => sheet.goTo(places.get(page)) : null,
      })),
    );
  }

  async function readOutline() {
    bookmarks = await pdf.outline();
    showOutline();
  }

  function start() {
    if (started) return sheet.draw();
    started = true;
    nav.start();
    sheet.layout(info);
    sheet.startZoom(host.zoom);
    sheet.goTo((host.page || 1) - 1);
    nav.refresh();
    useTool(isAllowed("text") ? "text" : "select");
    scan.recall();
    // 목차를 못 읽어도 쪽 목록은 쓸 수 있다
    readOutline().catch(() => {});
  }

  const api = {
    doc,
    sheet,
    pdf,
    start,
    settle,
    shortcut,
    toolRow,
    attempt,
    tell,
    selectById,
    refreshOutlines: () => showCounts(),
    get zoomer() {
      return zoomerNow();
    },
    controls: {
      find: openFind,
      pager,
      // 페이지 정리는 쪽을 모두 펼친 화면이라 쪽 이동을 쉰다
      get nav() {
        return tool === "organize" ? null : nav;
      },
    },
    get page() {
      return sheet.current + 1;
    },
    goTo: (page) => sheet.goTo(page - 1),
    async showProblem({ page = 0, ...box }) {
      if (tool === "organize") await useTool("select");
      if (box.width === undefined) return sheet.goTo(page);
      sheet.reveal(page, box, 120);
      const mark = sheet.place(el("div.pe-clash.flash"), box);
      sheet.over(page).append(mark);
      setTimeout(() => mark.remove(), 5000);
    },
    close() {
      pan.close();
      stopListening();
      window.removeEventListener("resize", onPhone);
      watchSize.disconnect();
      desk.screens.delete(api);
      caret.close();
      find.close();
      scan.close();
      organizer.close();
      nav.close();
      sheet.close();
    },
  };
  desk.screens.add(api);
  return api;
}
