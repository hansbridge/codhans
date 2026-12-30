// 코단스 — 문서 옆 대화 칸: 세션이 만든 문서를 열면 그 세션 대화가 오른쪽에 붙고, 보내는 말에 지금 보는 문서가 함께 붙는다.
// 탭 줄 오른쪽 단추로 언제든 열고 닫는다 (2026-12-08)
import { el, icon, setChildren } from "./ui.js";
import { docEvents, active } from "./docs.js";
import { state, sessionTitle } from "./agentdata.js";
import { side, sideView, attachFor, detachFor } from "./agentsessions.js";
import { showElsewhere } from "./chatrelay.js";
import { sessionFor } from "./sessionrows.js";
import { createWidthBar } from "./widthbar.js";
import { showSessionChat } from "./agentdocs.js";
import { IS_ANDROID } from "./platform.js";
import * as chat from "./agentchat.js";

const pane = document.getElementById("chatside");
const button = document.getElementById("chatbtn");
const sameFile = (a, b) =>
  a && b && a.replace(/\//g, "\\").toLowerCase() === b.replace(/\//g, "\\").toLowerCase();

/** 이 문서를 거쳐 간 세션들, 최근 것부터 */
function sessionsOf(path) {
  const doc = (state.data?.docs || []).find((item) => sameFile(item.path, path));
  if (!doc) return [];
  const seen = new Set();
  return [...doc.events]
    .sort((a, b) => String(b.time).localeCompare(String(a.time)))
    .map((event) => event.session)
    .filter((session) => session && !seen.has(session) && seen.add(session));
}

function paintButton() {
  const sessions = sessionsOf(active?.path);
  const on = Boolean(side.key);
  button.hidden = IS_ANDROID || (!sessions.length && !on);
  setChildren(
    button,
    el(
      `button.tool.labeled${on ? ".on" : ""}`,
      {
        type: "button",
        title: on
          ? "사이드 패널 닫기"
          : `이 문서를 만든 세션과 대화 — ${sessionTitle(sessions[0]) || ""}`,
        onclick: () => (on ? openSide("") : openSide(sessions[0], active?.path)),
      },
      [icon("comment"), "대화"],
    ),
  );
}

let view = null;

/** changed: 바뀐 대화들. 이 칸의 대화가 아니면 손대지 않는다 */
function paint(changed) {
  if (changed && view?.chat && !changed.has(view.chat)) return;
  pane.hidden = !side.key;
  document.body.classList.toggle("chatside-open", Boolean(side.key));
  if (side.key) {
    if (!view) {
      view = sideView();
      pane.replaceChildren(view.node);
    }
    view.show(chat.chatFor(sessionFor(side.key), side.key));
  }
  if (!changed) paintButton();
}

/** 다음 말에 붙여 둘 문서를 지금 보는 문서로 바꾼다 */
function follow(doc) {
  if (side.doc) detachFor(side.key, side.doc);
  side.doc = doc || "";
  if (side.doc) attachFor(side.key, side.doc);
}

/** key가 빈 값이면 닫는다. doc을 주면 그 문서를 다음 말에 붙여 둔다. */
function openSide(key, doc = "") {
  if (key && showElsewhere(key)) return;
  if (side.key && side.doc) detachFor(side.key, side.doc);
  side.key = key || "";
  side.doc = "";
  if (key) {
    const open = chat.chatFor(sessionFor(key), key);
    chat.markRead(open);
    chat.loadHistory(open);
    follow(doc);
  }
  paint();
  if (key) requestAnimationFrame(() => view.focus());
}

export function startSideChat() {
  if (!pane || !button) return;
  const bar = createWidthBar({
    host: document.body,
    name: "chatside",
    side: "right",
    label: "대화",
    fallback: 480,
    min: 320,
    max: () => innerWidth / 2,
  });
  pane.before(bar.node);
  side.paint = paint;
  side.open = openSide;
  side.toSessions = (key) => {
    openSide("");
    showSessionChat(key);
  };
  docEvents.addEventListener("active", ({ detail: doc }) => {
    // 「이 세션이 만든 것」에서 연 문서면 그 세션 대화를 붙인다
    if (side.openFor) {
      const key = side.openFor;
      side.openFor = "";
      openSide(key, doc?.path);
      return;
    }
    if (side.key) {
      follow(doc?.path);
      paint();
      return;
    }
    paintButton();
  });
  paintButton();
}
