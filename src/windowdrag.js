// 코단스 — 제목 표시줄을 잡아 창 옮기기, 두 번 눌러 최대화. data-window-drag를 단 자리에서만 (2026-12-30)
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

document.addEventListener("mousedown", (event) => {
  if (event.button !== 0 || !event.target.hasAttribute?.("data-window-drag")) return;
  event.preventDefault();
  if (event.detail === 1) invoke("window_drag");
  if (event.detail === 2) getCurrentWindow().toggleMaximize();
});
