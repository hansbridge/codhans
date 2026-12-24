// 코단스 — PDF 페이지 정리: 순서 바꾸기, 회전·복제·삭제, 다른 PDF·이미지 끼워 넣기, 고른 쪽 내보내기 (2026-12-24)
import { errorText } from "../api.js";
import { el, iconButton, toast } from "../ui.js";
import { exportFile, pickFile } from "./files.js";

const THUMB = 150;
const A4 = { width: 595, height: 842 };
const PT_PER_PX = 72 / 96;

/** onOpen(쪽)은 쪽을 두 번 눌러 편집으로 돌아갈 때 부른다 */
export function createOrganizer({ doc, pdf, attempt, folder, onOpen, onCount }) {
  const grid = el("div.pe-grid");
  const strip = el("div.pe-org-bar");
  const node = el("div.pe-organize", { hidden: true, tabIndex: 0 }, [strip, grid]);
  const marker = el("div.pe-drop");
  const thumbs = new Map();
  let pages = [];
  let picked = new Set();
  let anchor = 0;

  const chosen = () =>
    pages.map(({ id }, index) => (picked.has(id) ? index : -1)).filter((i) => i >= 0);
  /** 새로 넣는 자리: 고른 쪽 다음, 없으면 맨 끝 */
  const insertAt = () => (chosen().length ? chosen().at(-1) + 1 : pages.length);

  /* ── 작은 그림 ── */

  const watcher = new IntersectionObserver(
    (entries) => {
      for (const { target, isIntersecting } of entries) if (isIntersecting) paint(target.thumb);
    },
    { root: node, rootMargin: "300px" },
  );

  async function paint(thumb) {
    const { page } = thumb;
    if (thumb.drawn === page.stamp) return;
    const { stamp } = page;
    thumb.drawn = stamp;
    const scale =
      (THUMB * (window.devicePixelRatio || 1)) / Math.max(page.width, page.height * 0.75);
    try {
      const { width, height, rgba } = await pdf.render(thumb.index, { scale });
      if (thumb.drawn !== stamp) return;
      Object.assign(thumb.canvas, { width, height });
      thumb.canvas.getContext("2d").putImageData(new ImageData(rgba, width, height), 0, 0);
    } catch {
      thumb.drawn = null;
    }
  }

  function makeThumb(id) {
    const canvas = el("canvas");
    const number = el("span");
    const card = el("div.pe-thumb", {}, [
      canvas,
      el("div.pe-thumb-foot", {}, [
        number,
        el("span.spacer"),
        iconButton("refresh", "시계 방향으로 회전", () => rotate([thumb.index])),
        iconButton("copy", "복제", () => attempt(() => pdf.duplicatePages([thumb.index]))),
        iconButton("trash", "삭제", () => remove([thumb.index])),
      ]),
    ]);
    const thumb = { id, canvas, number, card, drawn: null };
    card.thumb = thumb;
    card.addEventListener("pointerdown", (event) => press(event, thumb));
    card.addEventListener("dblclick", () => onOpen(thumb.index));
    watcher.observe(card);
    return thumb;
  }

  function layout(info) {
    pages = info.pages;
    picked = new Set(pages.filter(({ id }) => picked.has(id)).map(({ id }) => id));
    const kept = new Set(pages.map(({ id }) => id));
    for (const [id, thumb] of thumbs) {
      if (kept.has(id)) continue;
      watcher.unobserve(thumb.card);
      thumbs.delete(id);
    }
    if (node.hidden) return;
    const cards = pages.map((page, index) => {
      if (!thumbs.has(page.id)) thumbs.set(page.id, makeThumb(page.id));
      const thumb = thumbs.get(page.id);
      Object.assign(thumb, { page, index });
      thumb.number.textContent = `${index + 1}쪽`;
      thumb.canvas.style.aspectRatio = `${page.width} / ${page.height}`;
      return thumb.card;
    });
    grid.replaceChildren(...cards);
    const edge = node.getBoundingClientRect();
    for (const { card } of thumbs.values()) {
      const box = card.getBoundingClientRect();
      if (box.bottom > edge.top - 300 && box.top < edge.bottom + 300) paint(card.thumb);
    }
    drawPicked();
  }

  function drawPicked() {
    for (const { id, card } of thumbs.values()) card.classList.toggle("on", picked.has(id));
    drawStrip();
    onCount(pages.length, picked.size);
  }

  /* ── 고르기와 끌어서 옮기기 ── */

  function pick(event, { id, index }) {
    if (event.shiftKey) {
      const [low, high] = [Math.min(anchor, index), Math.max(anchor, index)];
      picked = new Set(pages.slice(low, high + 1).map((page) => page.id));
    } else if (event.ctrlKey || event.pointerType === "touch") {
      if (!picked.delete(id)) picked.add(id);
      anchor = index;
    } else {
      picked = new Set([id]);
      anchor = index;
    }
    drawPicked();
  }

  /** 마우스 자리에서 가장 가까운 쪽 사이 */
  function gapAt({ clientX, clientY }) {
    let best = null;
    for (const { card, index } of thumbs.values()) {
      const box = card.getBoundingClientRect();
      const dy = Math.max(0, box.top - clientY, clientY - box.bottom);
      for (const [to, x] of [
        [index, box.left],
        [index + 1, box.right],
      ]) {
        const off = Math.abs(clientX - x) + dy * 3;
        if (!best || off < best.off)
          best = { off, to, card, side: to === index ? "before" : "after" };
      }
    }
    return best;
  }

  function press(event, thumb) {
    if (event.button || event.target.closest("button")) return;
    node.focus({ preventScroll: true });
    if (event.pointerType === "touch") {
      tap(event, thumb);
      return;
    }
    let drop = null;
    const onMove = (next) => {
      if (Math.hypot(next.clientX - event.clientX, next.clientY - event.clientY) < 6 && !drop)
        return;
      if (!picked.has(thumb.id)) pick(event, thumb);
      drop = gapAt(next);
      drop.card.append(marker);
      marker.dataset.side = drop.side;
      grid.classList.add("moving");
    };
    const finish = async () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      marker.remove();
      grid.classList.remove("moving");
      if (!drop) return pick(event, thumb);
      await moveTo(drop.to);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
  }

  /** 손가락은 목록을 넘기는 데도 쓰므로 움직이지 않고 뗀 때만 고른다 */
  function tap(event, thumb) {
    thumb.card.addEventListener(
      "click",
      (click) => {
        if (!click.target.closest("button")) pick(event, thumb);
      },
      { once: true },
    );
  }

  /* ── 명령 ── */

  async function moveTo(to) {
    const list = chosen();
    const still = list.every((index, at) => index === list[0] + at);
    if (!list.length || (still && to >= list[0] && to <= list.at(-1) + 1)) return;
    await attempt(() => pdf.movePages(list, to));
  }

  const rotate = (list, degrees = 90) => attempt(() => pdf.rotatePages(list, degrees));

  async function remove(list) {
    if (list.length >= pages.length) return toast("모든 쪽을 삭제할 수 없음");
    await attempt(() => pdf.deletePages(list));
    toast(`${list.length}쪽 삭제`, { action: () => pdf.undo(), actionLabel: "실행 취소" });
  }

  async function importPdf() {
    const file = await pickFile("application/pdf,.pdf");
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const made = await attempt(() => pdf.importPages(bytes, { at: insertAt() }));
    if (made) toast(`${made.count}쪽 추가 — ${file.name}`);
  }

  async function importImage() {
    const file = await pickFile("image/*");
    const picture = file && (await createImageBitmap(file).catch(() => null));
    if (!file) return;
    if (!picture) return toast("이미지를 읽을 수 없음", { tone: "danger" });
    const wide = picture.width > picture.height;
    const paper = wide ? { width: A4.height, height: A4.width } : A4;
    const scale = Math.min(
      paper.width / picture.width,
      paper.height / picture.height,
      // 작은 이미지는 종이에 맞춰 키우지 않는다
      Math.max(PT_PER_PX, (paper.width * 0.6) / picture.width),
    );
    const width = picture.width * scale;
    const height = picture.height * scale;
    const at = insertAt();
    await attempt(async () => {
      await pdf.insertBlankPage(at, paper);
      const x = (paper.width - width) / 2;
      const y = (paper.height - height) / 2;
      await pdf.addImage(at, { image: file, x, y, width, height });
    });
  }

  async function exportPicked() {
    const list = chosen();
    const made = await attempt(() => pdf.exportPages(list, { check: true }));
    if (!made) return;
    if (made.problems.some(({ kind }) => kind !== "outside")) {
      return toast("내보내지 않음 — 만든 파일이 화면의 내용과 다름", { tone: "danger" });
    }
    const range = list.length === 1 ? `${list[0] + 1}쪽` : `${list[0] + 1}-${list.at(-1) + 1}쪽`;
    const name = doc.name.replace(/(\.pdf)?$/i, `_${range}.pdf`);
    try {
      const path = await exportFile(name, folder(), made.bytes);
      if (path) toast(`${list.length}쪽 내보내기 완료`);
    } catch (error) {
      toast(`내보내지 못함 — ${errorText(error)}`, { tone: "danger" });
    }
  }

  function drawStrip() {
    const list = chosen();
    const action = (iconName, label, run, { needs = true, danger = false } = {}) =>
      el(
        `button.pe-act${danger ? ".danger" : ""}`,
        { type: "button", disabled: needs && !list.length, onclick: run },
        [iconEl(iconName), label],
      );
    strip.replaceChildren(
      action("filePlus", "PDF 끼워 넣기", importPdf, { needs: false }),
      action("image", "이미지를 페이지로", importImage, { needs: false }),
      action("newFile", "빈 페이지", () => attempt(() => pdf.insertBlankPage(insertAt())), {
        needs: false,
      }),
      el("span.pe-gap"),
      action("exportFile", "선택 페이지 내보내기", exportPicked),
      action("refresh", "회전", () => rotate(list)),
      action("copy", "복제", () => attempt(() => pdf.duplicatePages(list))),
      action("trash", "삭제", () => remove(list), { danger: true }),
      el("span.pe-gap"),
      action("chevronLeft", "앞으로", () => moveTo(Math.max(0, list[0] - 1))),
      action("chevronRight", "뒤로", () => moveTo(Math.min(pages.length, list.at(-1) + 2))),
    );
  }

  const iconEl = (name) => iconButton(name, "").firstChild;

  node.addEventListener("keydown", (event) => {
    const list = chosen();
    if (event.key === "Delete" && list.length) remove(list);
    else if (event.ctrlKey && event.code === "KeyA") {
      picked = new Set(pages.map(({ id }) => id));
      drawPicked();
    } else if (event.key === "Enter" && list.length) onOpen(list[0]);
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  grid.addEventListener("pointerdown", (event) => {
    if (event.target !== grid || !picked.size) return;
    picked = new Set();
    drawPicked();
  });

  return {
    node,
    layout,
    show(on, info, current) {
      node.hidden = !on;
      if (!on) return;
      if (!picked.size) picked = new Set([info.pages[current]?.id]);
      layout(info);
      thumbs.get(info.pages[current]?.id)?.card.scrollIntoView({ block: "center" });
      node.focus({ preventScroll: true });
    },
    close: () => watcher.disconnect(),
  };
}
