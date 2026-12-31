// 코단스 — 창 단추(최소화·최대화·닫기): 편집기 제목 표시줄과 작업실 맨 위 줄이 함께 쓴다 (2026-12-07)
import "./windowdrag.js";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { el } from "./ui.js";

// 윈도우 11과 같은 얇은 선 모양
const GLYPHS = {
  minimize: '<path d="M0 5.5h10"/>',
  maximize: '<rect x="0.5" y="0.5" width="9" height="9"/>',
  restore: '<rect x="0.5" y="2.5" width="7" height="7"/><path d="M2.5 2.5v-2h7v7h-2"/>',
  close: '<path d="M0.5 0.5l9 9M9.5 0.5l-9 9"/>',
};

function glyph(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 10 10");
  svg.innerHTML = GLYPHS[name];
  return svg;
}

function windowButton(name, label, onclick) {
  return el(`button.win-btn.${name}`, { type: "button", title: label, onclick }, [glyph(name)]);
}

/** 최소화·최대화·닫기 단추 셋. 최대화 단추는 창 상태에 맞춰 모양을 바꾼다. */
export function windowButtons() {
  const appWindow = getCurrentWindow();
  const maximize = windowButton("maximize", "최대화", () => appWindow.toggleMaximize());

  const syncMaximized = async () => {
    const maximized = await appWindow.isMaximized();
    maximize.replaceChildren(glyph(maximized ? "restore" : "maximize"));
    maximize.title = maximized ? "이전 크기로 복원" : "최대화";
    document.body.classList.toggle("maximized", maximized);
  };
  appWindow.onResized(syncMaximized);
  syncMaximized();

  return [
    windowButton("minimize", "최소화", () => appWindow.minimize()),
    maximize,
    windowButton("close", "닫기", () => appWindow.close()),
  ];
}
