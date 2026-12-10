// 코단스 — 탐색기에서 연 파일의 형식이 코단스 기본 앱이 아니면 그 자리에 한 줄로 알린다.
// 형식마다 한 번만 묻고, 버튼은 윈도우 기본 앱 화면을 연다(앱이 스스로 기본 앱을 바꾸지 못하게 윈도우가 막아 둔다) (2026-12-09)
import { invoke } from "@tauri-apps/api/core";
import { extname } from "./api.js";
import { openDefaultApps } from "./appmenu.js";
import { settings, setSetting } from "./store.js";
import { el } from "./ui.js";

let pending = null;

/** 바깥(탐색기·다른 앱)에서 파일을 열었을 때 부른다. 알릴 것이 생기면 true */
export async function checkOpenedFromShell(path) {
  const ext = extname(path).replace(/^\./, "").toLowerCase();
  if (!ext || settings.defaultAppAsked?.[ext]) return false;
  const found = await invoke("default_app_for", { ext }).catch(() => null);
  if (!found || found.mine) return false;
  pending = { ext, app: found.app };
  return true;
}

function done() {
  setSetting("defaultAppAsked", { ...settings.defaultAppAsked, [pending.ext]: true });
  pending = null;
}

/** 안내 띠에 넣을 내용. 알릴 것이 없으면 null */
export function defaultAppNotice(redraw) {
  if (!pending) return null;
  const opener = pending.app ? `${pending.app}이(가) 열려요` : "윈도우가 앱을 고르라고 물어요";
  return [
    el("span", {}, `.${pending.ext} 파일을 두 번 누르면 ${opener}`),
    el("span.notice-actions", {}, [
      el(
        "button.link",
        {
          type: "button",
          onclick: () => {
            openDefaultApps();
            done();
            redraw();
          },
        },
        "항상 코단스로 열기",
      ),
      el(
        "button.link",
        {
          type: "button",
          onclick: () => {
            done();
            redraw();
          },
        },
        "닫기",
      ),
    ]),
  ];
}
