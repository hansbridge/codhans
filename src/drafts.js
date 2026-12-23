// 코단스 — 메모장처럼 닫기: 열린 탭과 저장 안 한 글을 앱 안 보관함(IndexedDB)에 남겼다가 다음에 그대로 연다. 창마다 따로 보관한다 (2026-12-05, 창 여러 개 12-23)

import { getCurrentWindow } from "@tauri-apps/api/window";
import { inStore } from "./appdb.js";
import { IS_ANDROID } from "./platform.js";

export const MAIN_SESSION = "main";

const run = (mode, work) => inStore("drafts", mode, work);
const here = IS_ANDROID ? MAIN_SESSION : getCurrentWindow().label;
/** 첫 창은 창이 하나뿐이던 때와 같은 자리를 쓴다 */
const keyOf = (label) => (label === MAIN_SESSION ? "session" : `session:${label}`);

/**
 * 보관한 작업: { tabs: [{ path, name, text?, savedText?, mtime, encoding, eol, mode }], active,
 * panes?: [{ tabs: [순번], modes, active, focused }] } — panes는 화면을 나눴을 때만
 */
export async function loadDrafts(label = here) {
  try {
    return (await run("readonly", (store) => store.get(keyOf(label)))) || null;
  } catch {
    return null;
  }
}

export function storeDrafts(session, label = here) {
  return run("readwrite", (store) => store.put(session, keyOf(label))).catch(() => {});
}

export function dropDrafts(label) {
  return run("readwrite", (store) => store.delete(keyOf(label))).catch(() => {});
}

/** 지난번에 떼어 둔 창들의 이름 */
export async function savedWindows() {
  const keys = await run("readonly", (store) => store.getAllKeys()).catch(() => []);
  return keys.filter((key) => String(key).startsWith("session:")).map((key) => key.slice(8));
}
