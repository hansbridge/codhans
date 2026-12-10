// 코단스 — 에이전트가 만들거나 열어 본 그림·촬영본: 작은 그림과 크게 보기 (2026-12-09)
import { invoke } from "@tauri-apps/api/core";
import { el, icon, iconButton } from "./ui.js";
import { openPath } from "./docs.js";
import { IS_ANDROID } from "./platform.js";
import { state, when } from "./agentdata.js";
import { actionName } from "./agentnames.js";

const urls = new Map();

export const isImage = (doc) => doc.kind === "이미지";
export const isShot = (doc) => doc.path.startsWith("shot:");

/** 그림을 한 번만 읽어 화면 주소로 바꿔 둔다 */
export function imageUrl(doc) {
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

/* ── 크게 보기: 앞뒤로 넘기며 언제·무슨 요청에서 생긴 그림인지 함께 ── */

let viewer = null;

function describe(entry) {
  const events = entry.events || entry.doc.events || [];
  const last = events.reduce((latest, event) => (event.time > (latest?.time || "") ? event : latest), events[0]);
  const turn = (last && state.data?.turns[last.turn]) || {};
  const session = (last && state.data?.sessions[last.session]) || {};
  const actions = [...new Set(events.map((event) => actionName(event.action)))];
  return {
    meta: [actions.join(" · "), last?.time ? when(last.time) : "방금", session.title].filter(Boolean).join(" · "),
    reason: turn.reason || last?.reason || "",
  };
}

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
    if (event.key === "Escape") close();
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
      openPath(doc.path);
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
        openButton,
        iconButton("close", "닫기 (Esc)", close),
      ]),
      el("div.iv-stage", { onclick: (event) => event.target.classList.contains("iv-stage") && close() }, [
        picture,
        note,
      ]),
      ...arrows,
    ],
  );
  document.body.append(viewer);
  document.addEventListener("keydown", onKey, true);
  paint();
}
