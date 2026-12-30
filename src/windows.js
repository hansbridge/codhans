// 코단스 — 창 여러 개: 탭을 새 창으로 떼어 내거나 다른 창에 합치기, 창마다 작업 보관, 닫을 때 저장 안 한 글 첫 창으로 넘기기.
// 에이전트·원격 제어·알림·업데이트는 첫 창("main") 하나만 맡는다 (2026-12-23)
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getAllWindows, getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "./api.js";
import { IS_ANDROID } from "./platform.js";
import { dropDrafts, savedWindows, storeDrafts } from "./drafts.js";
import {
  docEvents,
  docs,
  flushSession,
  hooks,
  openPath,
  packTab,
  packUnsaved,
  receiveTab,
  releaseTab,
  setTabMenu,
} from "./docs.js";
import { closeTerminals } from "./terminal.js";
import { toast } from "./ui.js";
import {
  ART,
  CHAT,
  EDITOR,
  FIRST,
  IS_FIRST,
  LABEL,
  answer,
  ask,
  startTalk,
  windowUnderCursor as underCursor,
} from "./windowtalk.js";

export { IS_FIRST };

/** 첫 창 말고 떠 있는 창들: 탭을 떼어 낸 편집기 창과 대화를 떼어 낸 창 */
async function extraWindows() {
  return (await getAllWindows()).filter(
    ({ label }) => label.startsWith(EDITOR) || label.startsWith(CHAT),
  );
}

/* ── 탭 옮기기 ── */

/** 비어 있는 가장 앞 번호. 번호가 같으면 지난번 창 자리에 뜬다 */
async function freeLabel() {
  const taken = new Set([
    ...(await extraWindows()).map(({ label }) => label),
    ...(await savedWindows()),
  ]);
  let number = 1;
  while (taken.has(EDITOR + number)) number++;
  return EDITOR + number;
}

/** 새 창을 띄운다. 탭은 먼저 보관함에 넣고 새 창이 거기서 꺼낸다. atCursor: 끌어서 떼어 냈을 때 */
export async function moveToNewWindow(doc, pane, atCursor = false) {
  const label = await freeLabel();
  await hooks.keepPdfs(doc);
  await storeDrafts({ active: 0, tabs: [packTab(doc, pane)] }, label);
  try {
    await invoke("editor_window_open", { label, atCursor });
  } catch (error) {
    await dropDrafts(label);
    throw error;
  }
  await giveAway(doc, pane);
}

/** 다른 코단스 창에 탭을 놓는다. 받은 것을 확인한 뒤에만 이 창에서 뺀다 */
export async function moveToWindow(label, doc, pane, point) {
  await hooks.keepPdfs(doc);
  const taken = await ask(label, "tab-drop", { tab: packTab(doc, pane), point });
  if (!taken) throw "그 창이 응답하지 않아요";
  await giveAway(doc, pane);
}

/** 넘긴 탭을 뺀다. 떼어 낸 창에서 마지막 탭까지 나갔으면 창을 닫는다 */
async function giveAway(doc, pane) {
  if (!IS_FIRST && docs.length === 1) return closeForGood();
  await releaseTab(doc, pane);
}

/** 탭을 놓을 수 있는 커서 밑의 편집기 창 */
export async function windowUnderCursor() {
  const under = await underCursor();
  return under && (under.label === FIRST || under.label.startsWith(EDITOR)) ? under : null;
}

export const hoverOther = (label, point) => emitTo(label, "tab-hover", { point }).catch(() => {});

/* ── 닫기와 끝내기 ── */

/** 떼어 낸 창을 닫는다. 저장하지 않은 글은 첫 창으로 돌려보낸다 */
export async function closeExtraWindow() {
  await hooks.keepPdfs();
  const tabs = packUnsaved();
  if (tabs.length && !(await ask(FIRST, "take-tabs", { tabs }))) {
    toast("저장하지 않은 글을 옮기지 못해 창을 닫지 않았어요", { tone: "danger" });
    return;
  }
  await closeForGood();
}

async function closeForGood() {
  await dropDrafts(LABEL);
  closeTerminals();
  await emitTo(FIRST, "window-closed", LABEL).catch(() => {});
  await getCurrentWindow().destroy();
}

/** 앱을 끝내기 전에: 모든 창이 작업을 보관하게 한다 */
export async function flushAllWindows() {
  const extra = IS_ANDROID ? [] : await extraWindows();
  await Promise.all([flushSession(), ...extra.map(({ label }) => ask(label, "flush-window"))]);
  if (!IS_ANDROID) await invoke("editor_windows_remember").catch(() => {});
}

/** 앱이 끝날 때: 시각 자료 창은 다음에 다시 열지 않으므로 함께 닫는다 */
export async function closeViewers() {
  for (const item of await getAllWindows()) if (item.label.startsWith(ART)) await item.destroy();
}

/** 첫 창의 닫기: 떼어 낸 창이 남아 있으면 첫 창만 감추고, 마지막 창이 닫힐 때 앱이 끝난다 */
export async function hideBehindOthers() {
  if (!(await extraWindows()).length) return false;
  await invoke("window_to_tray");
  return true;
}

/* ── 시작 ── */

/** 모든 창이 하는 준비. dropTab(tab, point)은 다른 창에서 온 탭을 놓고, hover(point)는 놓을 자리를 보인다 */
export function initWindows({ dropTab, hover }) {
  startTalk();
  listen("tab-hover", ({ payload }) => hover(payload.point));
  answer("tab-drop", ({ tab, point }) => dropTab(tab, point));
  answer("flush-window", flushSession);
  listen("show-doc", ({ payload }) => openPath(payload));

  setTabMenu((doc, pane) => [
    {
      label: "새 창으로 이동",
      icon: "external",
      disabled: !IS_FIRST && docs.length === 1,
      action: () => moveToNewWindow(doc, pane),
    },
  ]);

  // 같은 파일이 다른 창에 열려 있으면 두 벌로 열지 않고 그 창을 앞으로 가져온다
  let told = "";
  const tell = () => {
    const paths = docs.map((doc) => doc.path).filter(Boolean);
    if (told === (told = paths.join("\n"))) return;
    invoke("editor_docs_set", { paths }).catch(() => {});
  };
  docEvents.addEventListener("active", tell);
  docEvents.addEventListener("saved", tell);
  docEvents.addEventListener("kept", tell);
  hooks.shownElsewhere = (path) => invoke("editor_docs_show", { path }).catch(() => false);
}

/** 첫 창만 하는 준비. whenAlone: 첫 창이 감춰진 채 마지막 창까지 닫혔을 때 */
export async function initFirstWindow({ whenAlone }) {
  answer("take-tabs", async ({ tabs }) => {
    for (const tab of tabs) await receiveTab(tab);
    await flushSession();
  });
  listen("window-closed", async ({ payload: label }) => {
    const others = (await extraWindows()).filter((item) => item.label !== label);
    if (!others.length && !(await getCurrentWindow().isVisible())) whenAlone();
  });
  for (const label of await savedWindows()) {
    await invoke("editor_window_open", { label, atCursor: false }).catch(() => {});
  }
}
