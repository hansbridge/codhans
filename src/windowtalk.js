// 코단스 — 창끼리 묻고 답하기. 에이전트·알림·원격 제어는 첫 창 하나만 맡고 나머지 창은 여기로 일을 맡긴다 (2026-12-30)
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "./api.js";
import { IS_ANDROID } from "./platform.js";

export const FIRST = "main";
/** 탭을 떼어 낸 편집기 창과, 대화를 떼어 낸 창의 이름 앞머리 */
export const EDITOR = "win-";
export const CHAT = "chat-";
/** 시각 자료를 따로 연 창 */
export const ART = "art-";
const ANSWER_MS = 6000;

export const LABEL = IS_ANDROID ? FIRST : getCurrentWindow().label;
export const IS_FIRST = LABEL === FIRST;

const waiting = new Map();

/** 다른 창에 일을 맡기고 답을 기다린다. 제때 답이 없으면 null */
export function ask(label, event, payload = {}) {
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    const finish = (value) => {
      clearTimeout(timer);
      waiting.delete(id);
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), ANSWER_MS);
    waiting.set(id, finish);
    emitTo(label, event, { ...payload, id, from: LABEL }).catch(() => finish(null));
  });
}

export function answer(event, work) {
  listen(event, async ({ payload }) => {
    const value = await work(payload);
    emitTo(payload.from, "window-answer", { id: payload.id, value: value ?? true });
  });
}

export function startTalk() {
  listen("window-answer", ({ payload }) => waiting.get(payload.id)?.(payload.value));
}

/** 끌고 있는 커서 밑의 다른 코단스 창: { label, x, y }. 없으면 null */
export const windowUnderCursor = () => invoke("editor_window_at").catch(() => null);
