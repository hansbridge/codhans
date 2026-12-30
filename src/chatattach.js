// 코단스 — 대화 첨부: 붙여넣기·끌어 놓기·파일 고르기로 받은 그림과 파일, 작은 미리보기, 실패했을 때 다시 시도 (2026-12-30)
import { invoke } from "@tauri-apps/api/core";
import { errorText } from "./api.js";
import { imageUrl, showImages } from "./agentimages.js";
import { draftOf } from "./chatcomposer.js";
import { showQuote } from "./chatquote.js";
import { el, icon } from "./ui.js";

const IMAGE = /\.(?:png|jpe?g|gif|webp)$/i;
/** 에이전트가 그림으로 받는 형식. 그 밖의 그림은 PNG로 바꿔 보관한다 */
const SENT_TYPES = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};
const IMAGE_LIMIT = 20 * 1024 * 1024;

/* ── 첨부 한 건: { path, name, image, state: "saving"|"ready"|"failed", error, own, blob } ── */
/* own: 붙여넣어 코단스 자료 폴더에 둔 것. 빼면 지우고, 보내면 오래 두는 폴더로 옮긴다 */

export const isReady = (file) => file.state === "ready";

const fromPath = (path) => ({
  path,
  name: path.split(/[\\/]/).pop(),
  image: IMAGE.test(path),
  state: "ready",
});

export function addFiles(open, paths, changed) {
  const { files } = draftOf(open);
  const known = new Set(files.map((file) => file.path?.toLowerCase()));
  files.push(...paths.filter((path) => !known.has(path.toLowerCase())).map(fromPath));
  changed();
}

function remove(open, file, changed) {
  const draft = draftOf(open);
  draft.files = draft.files.filter((item) => item !== file);
  if (file.own && file.path) invoke("chat_attach_drop", { path: file.path }).catch(() => {});
  changed();
}

/** 보내는 첨부들의 경로. 붙여넣은 이미지는 오래 두는 폴더로 옮긴다 */
export async function sentPaths(files) {
  const paths = files.map((file) => file.path);
  if (!files.some((file) => file.own)) return paths;
  return invoke("chat_attach_sent", { paths }).catch(() => paths);
}

async function toPng(blob) {
  const bitmap = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext("2d").drawImage(bitmap, 0, 0);
  return canvas.convertToBlob({ type: "image/png" });
}

/** 붙여넣은 그림을 코단스 자료 폴더에 넣는다 */
async function store(file, changed) {
  file.state = "saving";
  changed();
  try {
    const blob = SENT_TYPES[file.blob.type] ? file.blob : await toPng(file.blob);
    if (blob.size > IMAGE_LIMIT) throw new Error("20MB가 넘는 그림은 첨부할 수 없어요");
    const name = `${file.name}.${SENT_TYPES[blob.type]}`;
    file.path = await invoke("chat_attach_save", new Uint8Array(await blob.arrayBuffer()), {
      headers: { "x-name": encodeURIComponent(name) },
    });
    file.state = "ready";
    file.error = "";
  } catch (error) {
    file.state = "failed";
    file.error = errorText(error);
  }
  changed();
}

function addPicture(open, blob, changed) {
  const { files } = draftOf(open);
  const count = files.filter((file) => file.own).length + 1;
  const file = { path: "", name: `붙여넣은 이미지 ${count}`, image: true, own: true, blob };
  files.push(file);
  store(file, changed);
}

/* ── 작은 미리보기 ── */

const nodes = new WeakMap();

const asDoc = (file) => ({
  path: file.path || `paste:${file.url}`,
  name: file.name,
  kind: "이미지",
  exists: true,
  url: file.url,
});

function makeNode(open, file, changed) {
  const face = el("button.cv-attach-face", { type: "button" });
  const close = el(
    "button.cv-attach-close",
    { type: "button", title: `${file.name} 빼기`, onclick: () => remove(open, file, changed) },
    icon("close"),
  );
  const node = el("div.cv-attach", {}, [face, close]);
  if (file.image) {
    const image = el("img", { alt: file.name });
    if (file.blob) file.url = URL.createObjectURL(file.blob);
    imageUrl(asDoc(file))
      .then((url) => (image.src = url))
      .catch(() => node.classList.add("plain"));
    face.append(image);
    face.title = `크게 보기 — ${file.name}`;
  } else {
    node.classList.add("plain");
    node.classList.toggle("quote", file.kind === "quote");
    face.title = file.kind === "quote" ? "전달할 메시지 보기" : file.path;
  }
  const label = el("span.cv-attach-name", {}, file.name);
  const state = el("span.cv-attach-state");
  face.append(label, state);
  face.onclick = () => {
    if (file.state === "failed") return store(file, changed);
    if (file.kind === "quote") return showQuote(file);
    if (!file.image) return;
    const pictures = draftOf(open).files.filter((item) => item.image);
    showImages(pictures.map(asDoc), pictures.indexOf(file));
  };
  const paint = () => {
    node.dataset.state = file.state;
    state.textContent = { saving: "넣는 중", failed: "실패 — 다시 시도" }[file.state] || "";
    if (file.state === "failed") face.title = file.error;
  };
  return { node, paint };
}

/** 지금 첨부들의 미리보기. 이미 만든 것은 그대로 쓴다 */
export function attachmentNodes(open, changed) {
  return draftOf(open).files.map((file) => {
    if (!nodes.has(file)) nodes.set(file, makeNode(open, file, changed));
    const made = nodes.get(file);
    made.paint();
    return made.node;
  });
}

/* ── 붙여넣기와 끌어 놓기 ── */

/** 놓을 수 있는 대화 칸들. 창이 받은 파일을 어느 대화에 줄지 자리로 찾는다 */
const zones = new Set();

/** host: 놓을 때 표시할 대화 칸, input: 글 칸, current(): 지금 대화, changed: 첨부가 바뀌었을 때 */
export function watchDrops(host, input, { current, changed }) {
  const add = (paths) => {
    addFiles(current(), paths, changed);
    input.focus();
  };
  zones.add({ host, add });

  input.addEventListener("paste", (event) => {
    const data = event.clipboardData;
    const pasted = [...data.files];
    // 엑셀·워드에서 복사하면 글과 그림이 함께 온다. 그때는 글로 붙여넣는다
    if (!pasted.length || data.types.includes("text/plain")) return;
    event.preventDefault();
    const open = current();
    invoke("clipboard_files")
      .catch(() => [])
      .then((paths) => {
        if (paths.length) return addFiles(open, paths, changed);
        pasted
          .filter((file) => file.type.startsWith("image/"))
          .forEach((file) => addPicture(open, file, changed));
      });
  });
}

const zoneAt = (x, y) => {
  const target = document.elementFromPoint(x, y);
  return [...zones].find(({ host }) => host.isConnected && host.closest(".cv")?.contains(target));
};

let marked = null;

function mark(zone) {
  const next = zone?.host.closest(".cv") || null;
  if (next === marked) return;
  marked?.classList.remove("dropping");
  next?.classList.add("dropping");
  marked = next;
}

/** 창 위로 파일을 끌고 있을 때 놓일 대화 칸을 표시한다. 벗어나면 좌표 없이 부른다 */
export const hoverChat = (x, y) => mark(x === undefined ? null : zoneAt(x, y));

/** 대화 칸 위에 놓았으면 첨부로 받고 true. 아니면 창이 문서로 연다 */
export function dropOnChat(paths, x, y) {
  mark(null);
  const zone = zoneAt(x, y);
  zone?.add(paths);
  return Boolean(zone);
}
