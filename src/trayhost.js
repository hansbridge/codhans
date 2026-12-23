// 코단스 — 원격 제어가 켜져 있으면 창을 닫아도 알림 영역에 남아 휴대폰과 이어진다.
// 처음 한 번 알리기, 알림 영역 「완전히 종료」, 휴대폰에서 시킨 일이 돌고 있으면 묻기, 윈도우 시작 시 켜기 (2026-12-09)
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import * as chat from "./agentchat.js";
import { onRemote, remoteState } from "./agentremote.js";
import { settings, setSetting } from "./store.js";
import { confirmDialog, dialog, el } from "./ui.js";

let hooks = { flushSession: async () => {}, installOnClose: async () => {} };

/** 다른 곳(휴대폰·보고함)에서 보낸 말로 지금 일하는 대화 */
function remoteWork() {
  return [...chat.chats.values()].filter((item) => {
    if (item.status !== "working" && item.status !== "starting") return false;
    return Boolean(item.items.findLast((entry) => entry.role === "me")?.by);
  });
}

async function quit() {
  const busy = remoteWork();
  if (busy.length) {
    const ok = await confirmDialog(
      "휴대폰에서 요청한 작업이 아직 실행 중이에요",
      `${busy.length}개 대화가 작업 중이에요. 종료하면 작업이 중지되고, 휴대폰에서도 이어서 볼 수 없어요.`,
      "그래도 종료",
      { danger: true },
    );
    if (!ok) return;
  }
  await hooks.flushSession();
  await hooks.installOnClose();
  await invoke("app_quit");
}

/** 창 닫기를 눌렀을 때. 알림 영역으로 보냈으면 true */
export async function closeToTray() {
  if (!remoteState().on) return false;
  if (!settings.trayNoticeSeen) {
    const choice = await dialog({
      title: "창을 닫아도 알림 영역에서 계속 실행돼요",
      body: el("p", {}, [
        "원격 제어가 켜져 있어서, 휴대폰에서 이 PC의 대화를 이어 갈 수 있게 남아 있어요. ",
        "완전히 종료하려면 화면 오른쪽 아래 알림 영역의 코단스 아이콘에서 「완전히 종료」를 누르세요.",
      ]),
      buttons: [
        { label: "완전히 종료", value: "quit" },
        { label: "알림 영역으로", value: "tray", primary: true },
      ],
    });
    if (choice === null) return true;
    setSetting("trayNoticeSeen", true);
    if (choice === "quit") {
      await quit();
      return true;
    }
  }
  await invoke("window_to_tray");
  return true;
}

/** 원격 제어를 켤 때 함께 켜는 「윈도우 시작할 때 코단스 켜기」 */
export const autostartOn = () => invoke("autostart_get");
export const setAutostart = (on) => invoke("autostart_set", { on });

export function initTray(options) {
  hooks = { ...hooks, ...options };
  let shown = null;
  const sync = (state) => {
    if (shown === state.on) return;
    shown = state.on;
    invoke("tray_visible", { visible: state.on }).catch(() => {});
  };
  sync(remoteState());
  onRemote(sync);
  listen("quit-request", () => quit());
}
