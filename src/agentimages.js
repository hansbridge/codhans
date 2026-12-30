// 코단스 — 에이전트가 만들거나 열어 본 그림·촬영본: 작은 그림과 크게 보기 (2026-12-09)
import { invoke } from "@tauri-apps/api/core";
import { save as pickSave } from "@tauri-apps/plugin-dialog";
import { errorText } from "./api.js";
import { writeBytes } from "./filebytes.js";
import { createZoom } from "./viewerzoom.js";
import { opener } from "./opener.js";
import { el, icon, iconButton, toast } from "./ui.js";
import { IS_ANDROID } from "./platform.js";

const urls = new Map();

export const isImage = (doc) => doc.kind === "이미지";
export const isShot = (doc) => doc.path.startsWith("shot:");

/** 그림을 한 번만 읽어 화면 주소로 바꿔 둔다 */
export function imageUrl(doc) {
  if (!urls.has(doc.path)) {
    // 대화로 받은 그림은 파일이 없어 받은 그대로 쓴다
    if (doc.url) urls.set(doc.path, Promise.resolve(doc.url));
  }
  if (!urls.has(doc.path)) {
    const loading = invoke("agent_image", { path: doc.path }).then((bytes) => {
      const type = doc.name.toLowerCase().endsWith(".svg") ? "image/svg+xml" : "";
      return URL.createObjectURL(new Blob([bytes], type ? { type } : {}));
    });
    loading.catch(() => urls.delete(doc.path));
    urls.set(doc.path, loading);
  }
  return urls.get(doc.path);
}

/* ── 작은 그림: 화면에 보일 때만 읽는다 ── */

const watcher = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      watcher.unobserve(entry.target);
      const doc = entry.target.doc;
      imageUrl(doc)
        .then((url) => (entry.target.src = url))
        .catch(() => entry.target.classList.add("broken"));
    }
  },
  { rootMargin: "200px" },
);

export function thumb(doc, onclick) {
  if (IS_ANDROID || !doc.exists) return el("span.doc-thumb.broken", {}, icon("image"));
  const image = el("img.doc-thumb", { alt: doc.name, onclick });
  image.doc = doc;
  watcher.observe(image);
  return image;
}

/* ── 복사·저장 ── */

const EXTENSIONS = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
};

const blobOf = async (doc) => (await fetch(await imageUrl(doc))).blob();

/** 클립보드는 PNG만 받는다 */
async function pngOf(image) {
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  canvas.getContext("2d").drawImage(image, 0, 0);
  return new Promise((done) => canvas.toBlob(done, "image/png"));
}

async function copyImage(image) {
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": pngOf(image) })]);
    toast("이미지 복사 완료");
  } catch (error) {
    toast(`이미지를 복사하지 못했어요 — ${errorText(error)}`, { tone: "danger" });
  }
}

async function saveImage(doc) {
  try {
    const blob = await blobOf(doc);
    const extension = EXTENSIONS[blob.type] || "png";
    const named = /\.[a-z0-9]{2,5}$/i.test(doc.name);
    const path = await pickSave({
      title: "이미지를 파일로 저장",
      defaultPath: named ? doc.name : `${doc.name || "이미지"}.${extension}`,
    });
    if (!path) return;
    await writeBytes(path, new Uint8Array(await blob.arrayBuffer()));
    toast("저장 완료", { actionLabel: "열기", action: () => opener.files([path]) });
  } catch (error) {
    toast(`저장하지 못했어요 — ${errorText(error)}`, { tone: "danger" });
  }
}

/* ── 크게 보기: 앞뒤로 넘기며 언제·무슨 요청에서 생긴 그림인지 함께 ── */

let viewer = null;

/** 그림이 언제·무슨 요청에서 생겼는지. 기록을 읽는 창에서 agentdata.js가 채운다 */
let describe = () => ({ meta: "", reason: "" });
export const describeImages = (work) => (describe = work);

/** entries: [{ doc, events }] 또는 문서 목록. start번째부터 보인다 */
export function showImages(entries, start = 0) {
  const list = entries.map((entry) => (entry.doc ? entry : { doc: entry, events: entry.events }));
  let index = Math.max(0, Math.min(start, list.length - 1));
  viewer?.remove();

  const picture = el("img.iv-image", { alt: "" });
  const title = el("strong");
  const meta = el("span.iv-meta");
  const reason = el("p.iv-reason");
  const count = el("span.iv-count");
  const openButton = el("button.iv-open", { type: "button" }, "에디터에서 열기");
  const note = el("p.iv-note");
  const percent = el("button.iv-percent", {
    type: "button",
    title: "창에 맞춤 (0)",
    onclick: () => zoom.reset(),
  });
  const tools = el("div.iv-tools", {}, [
    iconButton("minus", "축소 (-)", () => zoom.farther()),
    percent,
    iconButton("plus", "확대 (+)", () => zoom.closer()),
    iconButton("copy", "이미지 복사 (Ctrl+C)", () => copyImage(picture)),
    iconButton("download", "파일로 저장 (Ctrl+S)", () => saveImage(list[index].doc)),
  ]);
  const stage = el("div.iv-stage", { onclick: (event) => event.target === stage && close() }, [
    picture,
    note,
  ]);
  const zoom = createZoom(stage, picture, (value) => (percent.textContent = `${value}%`));
  picture.onload = () => zoom.reset();

  const close = () => {
    viewer?.remove();
    viewer = null;
    document.removeEventListener("keydown", onKey, true);
  };
  const move = (step) => {
    index = (index + step + list.length) % list.length;
    paint();
  };
  function onKey(event) {
    const mark = event.ctrlKey || event.metaKey;
    if (event.key === "Escape") close();
    else if (mark && event.code === "KeyC") copyImage(picture);
    else if (mark && event.code === "KeyS") saveImage(list[index].doc);
    else if (mark) return;
    else if (event.key === "+" || event.key === "=") zoom.closer();
    else if (event.key === "-") zoom.farther();
    else if (event.key === "0") zoom.reset();
    else if (event.key === "ArrowLeft") move(-1);
    else if (event.key === "ArrowRight") move(1);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function paint() {
    const { doc } = list[index];
    const info = describe(list[index]);
    title.textContent = doc.name;
    title.title = isShot(doc) ? "" : doc.path;
    meta.textContent = info.meta;
    reason.textContent = info.reason ? `요청 — ${info.reason}` : "";
    count.textContent = list.length > 1 ? `${index + 1} / ${list.length}` : "";
    openButton.hidden = isShot(doc) || !doc.exists;
    openButton.onclick = () => {
      close();
      opener.files([doc.path]);
    };
    note.textContent = "";
    picture.removeAttribute("src");
    imageUrl(doc)
      .then((url) => list[index].doc === doc && (picture.src = url))
      .catch((error) => (note.textContent = String(error)));
  }

  const arrows =
    list.length > 1
      ? [
          el("button.iv-prev", { type: "button", title: "이전 이미지 (←)", onclick: () => move(-1) }, icon("chevronLeft")),
          el("button.iv-next", { type: "button", title: "다음 이미지 (→)", onclick: () => move(1) }, icon("chevronRight")),
        ]
      : [];
  viewer = el(
    "div.iv",
    { onclick: (event) => event.target === viewer && close() },
    [
      el("header.iv-head", {}, [
        el("div.iv-text", {}, [el("div.iv-title", {}, [title, count]), meta, reason]),
        tools,
        openButton,
        iconButton("close", "닫기 (Esc)", close),
      ]),
      stage,
      ...arrows,
    ],
  );
  document.body.append(viewer);
  document.addEventListener("keydown", onKey, true);
  paint();
}
