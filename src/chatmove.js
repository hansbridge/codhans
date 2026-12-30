// 코단스 — 대화를 창 사이로 옮기기: 끌고 나갔을 때 커서 밑의 창 찾기, 쓰던 글과 첨부까지 함께 넘기기 (2026-12-30)
import { emitTo } from "@tauri-apps/api/event";
import { exportDraft, importDraft } from "./chatcomposer.js";
import { CHAT, FIRST, answer, ask, windowUnderCursor } from "./windowtalk.js";
import { listen } from "./api.js";

const HOVER_MS = 300;

/** 대화를 받을 수 있는 창: 첫 창과 대화 창. 탭을 떼어 낸 편집기 창에는 대화 화면이 없다 */
async function chatWindowUnder() {
  const under = await windowUnderCursor();
  return under && (under.label === FIRST || under.label.startsWith(CHAT)) ? under : null;
}

/** 창 밖으로 끌고 있는 동안: 놓일 창에 자리를 보이고, 무엇이 되는지 짧은 글로 돌려준다 */
export async function lookAway() {
  const under = await chatWindowUnder();
  if (!under) return "새 창";
  emitTo(under.label, "chat-hover", { point: under }).catch(() => {});
  return "다른 창으로 이동";
}

/** 커서 밑의 창에 넘긴다. 넘겼으면 true, 커서 밑에 받을 창이 없으면 false */
export async function handOver(open) {
  const under = await chatWindowUnder();
  if (!under) return false;
  return Boolean(await sendTo(under.label, open, under));
}

export const sendTo = (label, open, point = null) =>
  ask(label, "chat-drop", { key: open.key, draft: exportDraft(open), point });

/** 다른 창에서 끌어 온 대화를 받는다. 자리는 이 창의 화면 픽셀로 온다 */
export function receiveChats({ board, chatFor, place }) {
  const toCss = ({ x, y }) => [x / devicePixelRatio, y / devicePixelRatio];
  let timer = 0;
  listen("chat-hover", ({ payload }) => {
    board.hoverAt(...toCss(payload.point));
    clearTimeout(timer);
    timer = setTimeout(() => board.hoverAt(), HOVER_MS);
  });
  answer("chat-drop", ({ key, draft, point }) => {
    clearTimeout(timer);
    board.hoverAt();
    importDraft(chatFor(key), draft);
    place(key, point && toCss(point));
  });
}
