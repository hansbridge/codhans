// 코단스 — 제목 표시줄: 로고(앱 정보), 문서 이름(휴대폰은 누르면 통합검색), 빠른 열기, 보기 단추, 창 단추 (2026-12-04)
import { IS_ANDROID } from "./platform.js";
import { el, icon } from "./ui.js";
import { focusGoto, mountGoto } from "./goto.js";
import { brandSymbol, showAbout } from "./about.js";
import { APP_NAME } from "./app.js";
import { windowButtons } from "./winbuttons.js";

const host = document.getElementById("titlebar");
const title = el("span.tb-title", { "data-tauri-drag-region": "" });
const viewSlot = el("div.tb-view");

export function initTitlebar() {
  if (IS_ANDROID) {
    host.replaceChildren(
      el("div.tb-left", {}, [
        el("button.tb-logo", { type: "button", title: APP_NAME, onclick: showAbout }, [
          brandSymbol("tb-sym"),
        ]),
        el("button.tb-find", { type: "button", title: "빠른 열기", onclick: focusGoto }, [
          icon("search"),
          title,
        ]),
      ]),
      mountGoto(),
      el("div.tb-right", {}, [viewSlot]),
    );
    return;
  }
  host.replaceChildren(
    el("div.tb-left", { "data-tauri-drag-region": "" }, [
      el("button.tb-logo", { type: "button", title: APP_NAME, onclick: showAbout }, [
        brandSymbol("tb-sym"),
      ]),
      title,
    ]),
    mountGoto(),
    el("div.tb-right", { "data-tauri-drag-region": "" }, [viewSlot, ...windowButtons()]),
  );
  host.setAttribute("data-tauri-drag-region", "");
}

export function setTitleText(text) {
  title.textContent = text;
}

/** 보기 단추(탐색기·터미널·색)는 도구 모음이 다시 그릴 때마다 여기로 넣는다. */
export function setViewButtons(buttons) {
  viewSlot.replaceChildren(...buttons.filter(Boolean));
}
