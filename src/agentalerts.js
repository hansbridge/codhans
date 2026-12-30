// 코단스 — 에이전트 대화 알림: 내 차례인 대화 수를 작업 표시줄 아이콘 숫자로, 새로 생기면 단추 깜빡임과
// 윈도우 알림으로 알리고, 쉬는 대화의 프로그램을 내린다. 시험 창에서는 윈도우 알림을 띄우지 않는다 (2026-12-08)
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import * as chat from "./agentchat.js";
import { shownChats, side } from "./agentsessions.js";
import { isDocsViewOpen } from "./agentdocs.js";
import { keysElsewhere, watchedElsewhere } from "./chatrelay.js";
import { api } from "./api.js";
import { settings, setSetting } from "./store.js";
import { toast } from "./ui.js";

const SWEEP_EVERY = 60_000;

let lastCount = 0;
/** 아직 화면에 반영하지 않은, 바뀐 대화들 */
let pending = new Set();
const announced = new Set();
let notifier = null;
let refresh = () => {};

/** 윈도우 알림이 꺼져 있으면 보낸 알림이 안 보인다. 처음 알림을 보낼 때 한 번만 앱 안에서 알린다 */
let blockChecked = false;
async function warnIfBlocked() {
  if (blockChecked || settings.notifyOffSaid) return;
  blockChecked = true;
  const blocked = await invoke("notifications_blocked").catch(() => null);
  if (!blocked) return;
  const show = () => {
    setSetting("notifyOffSaid", true);
    toast(
      blocked === "all"
        ? "윈도우 알림이 꺼져 있어 응답 대기 알림이 오지 않아요"
        : "윈도우 설정에서 이 앱의 알림이 꺼져 있어 응답 대기 알림이 오지 않아요",
      {
        action: () => api.openDefault("ms-settings:notifications"),
        actionLabel: "알림 설정 열기",
        duration: 20_000,
      },
    );
  };
  document.hasFocus() ? show() : window.addEventListener("focus", show, { once: true });
}

/** 알림 부품은 진짜 앱에만 붙어 있다. 없으면(시험 창) 조용히 넘어간다. */
async function notify(title, body) {
  try {
    notifier ||= await import("@tauri-apps/plugin-notification");
    if (!(await notifier.isPermissionGranted())) {
      if ((await notifier.requestPermission()) !== "granted") return;
    }
    notifier.sendNotification({ title, body });
    warnIfBlocked();
  } catch {
    notifier = null;
  }
}

function badgePng(count) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const context = canvas.getContext("2d");
  context.fillStyle = "#e8610a";
  context.beginPath();
  context.arc(16, 16, 16, 0, Math.PI * 2);
  context.fill();
  context.fillStyle = "#fff";
  context.font = `bold ${count > 9 ? 17 : 21}px "Segoe UI", sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(count > 99 ? "99" : String(count), 16, 17);
  return new Promise((resolve) =>
    canvas.toBlob(async (blob) => resolve([...new Uint8Array(await blob.arrayBuffer())]), "image/png"),
  );
}

async function updateBadge(count) {
  if (count === lastCount) return;
  const grew = count > lastCount;
  lastCount = count;
  const png = count ? await badgePng(count) : null;
  invoke("agentchat_badge", { png, flash: grew }).catch(() => {});
}

function whatItWants(open) {
  const card = open.cards[0];
  if (card?.kind === "question") return "에이전트가 묻고 있어요";
  if (card) return `허용을 기다려요 — ${card.title}`;
  if (open.login) return "로그인이 만료됐어요";
  return "답이 왔어요";
}

/** 이번에 새로 내 차례가 된 대화만 한 번씩 알린다(지금 보고 있는 대화는 빼고) */
async function announce(waiting) {
  const focused = await getCurrentWindow().isFocused().catch(() => true);
  const watched = [...(focused ? watchedKeys() : []), ...watchedElsewhere()];
  for (const open of waiting) {
    const mark = `${open.key}:${open.cards.length}:${open.login?.state || ""}:${open.unread}`;
    if (announced.has(mark) || watched.includes(open.key)) continue;
    announced.add(mark);
    notify(open.title || "에이전트", whatItWants(open));
  }
}

/** 지금 이 창에 보이는 대화들 */
const watchedKeys = () => [...(isDocsViewOpen() ? shownChats() : []), side.key].filter(Boolean);

function settle() {
  const changed = pending;
  pending = new Set();
  // 보고 있는 대화에 온 답은 바로 읽은 것으로 친다
  for (const key of [...(document.hasFocus() ? watchedKeys() : []), ...watchedElsewhere()]) {
    const open = chat.chatOf(key);
    if (open?.unread) open.unread = false;
  }
  const waiting = [...chat.chats.values()].filter(chat.needsMe);
  updateBadge(waiting.length);
  announce(waiting);
  refresh(changed);
}

/** refreshView(바뀐 대화들): 화면을 갱신하는 일. 잇달아 바뀌면 한 번으로 묶는다 */
export function startAlerts(refreshView) {
  refresh = refreshView;
  chat.onChat((open) => {
    if (!pending.size) setTimeout(settle, 60);
    pending.add(open);
  });
  setInterval(() => chat.sweep([...shownChats(), ...keysElsewhere(), side.key]), SWEEP_EVERY);
  invoke("chat_attach_sweep").catch(() => {});
  invoke("agentchat_tools")
    .then((tools) => chat.setHome(tools.home))
    .catch(() => {});
}
