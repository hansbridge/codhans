// 코단스 — 편집기가 없는 창(대화 창·시각 자료 창)의 공통 차림: 테마, 제목 줄, 문서는 첫 창에서 열기 (2026-12-30)
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { applyAccent } from "./accent.js";
import { brandSymbol } from "./about.js";
import { opener } from "./opener.js";
import { onOtherWindow, settings } from "./store.js";
import { el } from "./ui.js";
import { windowButtons } from "./winbuttons.js";
import { FIRST, startTalk } from "./windowtalk.js";

const title = el("span.tb-title", { "data-window-drag": "" });

export const showFirst = () => invoke("editor_window_show", { label: FIRST }).catch(() => {});

opener.files = async (paths, line) => {
  await showFirst();
  await emitTo(FIRST, "chat-open-files", { paths, line });
};
opener.draft = async (tab) => {
  await showFirst();
  await emitTo(FIRST, "chat-open-draft", tab);
};

export function setWindowTitle(text) {
  title.textContent = text;
  getCurrentWindow()
    .setTitle(text ? `${text} — 코단스` : "코단스")
    .catch(() => {});
}

/** node를 창에 채운다. themed: 다른 창에서 테마를 바꿨을 때 */
export function dressWindow(node, themed = () => {}) {
  const dress = () => {
    document.documentElement.dataset.theme = settings.theme;
    applyAccent();
  };
  dress();
  document
    .getElementById("titlebar")
    .replaceChildren(
      el("div.tb-left", { "data-window-drag": "" }, [brandSymbol("tb-sym"), title]),
      el("div.tb-right", { "data-window-drag": "" }, windowButtons()),
    );
  document.getElementById("chat-host").append(node);
  startTalk();
  onOtherWindow((keys) => {
    if (!keys.includes("theme") && !keys.includes("accent")) return;
    dress();
    themed();
  });
}
