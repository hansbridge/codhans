// 코단스 — 「에이전트」 화면의 「세션」 탭: 왼쪽 목록 · 가운데 대화(나눠 보기) · 오른쪽 만든 것을 잇고,
// 원격 기기와 다른 프로그램이 쓰는 세션 자료를 내준다 (2026-12-08, 12-30 다시 짬)
import { invoke } from "@tauri-apps/api/core";
import { open as pickFolder } from "@tauri-apps/plugin-dialog";
import * as chat from "./agentchat.js";
import { openDoc, state } from "./agentdata.js";
import { agentName } from "./agentnames.js";
import { markOdd } from "./agentodd.js";
import { listen } from "./api.js";
import { createBoard } from "./chatboard.js";
import { attachQuote, draftOf, importDraft, optionsFor, saveDrafts } from "./chatcomposer.js";
import { modesWithNow } from "./chatmodes.js";
import { handOver, lookAway, receiveChats } from "./chatmove.js";
import { quoteFile } from "./chatquote.js";
import {
  isElsewhere,
  openInWindow,
  refreshWindows,
  showElsewhere,
  startChatWindows,
  tellWindow,
} from "./chatrelay.js";
import { createChatView } from "./chatview.js";
import { itemsForRemote, queueForRemote } from "./remotechat.js";
import { createSessionList, listMark } from "./sessionlist.js";
import { createMade } from "./sessionmade.js";
import { isRemoteView, renderRemote, showRemote } from "./sessionremote.js";
import {
  alsoOpenIn,
  followKey,
  isLive,
  isPhantom,
  recentFolders,
  refreshLive,
  rows,
  sessionFor,
  setHidden,
  setSideLink,
  setTitle,
  sideLinkOf,
  stateOf,
  titleOf,
} from "./sessionrows.js";
import {
  askSide,
  clearSideDone,
  createSide,
  lastAnswer,
  noteSideDone,
  sideLines,
} from "./sidesession.js";
import { setSetting, settings } from "./store.js";
import { el, icon, iconButton, menu, menuAt, promptDialog, toast } from "./ui.js";
import { createWidthBar } from "./widthbar.js";

export { recentFolders, refreshLive };

let hooks = { rerender: () => {}, showSession: () => {}, close: () => {} };
/** 문서 옆 칸(agentside.js)이 정한다 */
export const side = {
  key: "",
  doc: "",
  openFor: "",
  paint: () => {},
  open: () => {},
  toSessions: () => {},
};

function rerender() {
  hooks.rerender();
  side.paint();
}

/* ── 대화 칸 만들기 ── */

/** 문서를 열어 대화 화면을 떠날 때, 그 문서 옆에 이 대화를 붙인다 */
function leaveWith(open) {
  side.openFor = open.key;
}

function aboutChat(open) {
  const title = titleOf(open.key);
  const folder = open.cwd || sessionFor(open.key).cwd || "";
  const link = sideLinkOf(open.key);
  const place = link ? `「${titleOf(link.parent)}」의 사이드세션` : folder.split("\\").pop();
  const sub = [place, agentName(open.agent), open.modelNow].filter(Boolean).join(" · ");
  const parts = [open.key, title, sub, open.status === "closed", board.keys().length > 1];
  return { title, sub, folder, key: parts.join("|") };
}

/* 사이드세션 */

const openOf = (key) => chat.chatFor(sessionFor(key), key);

/** 지금 대화 옆에 나란히 연다. 나눌 자리가 없으면 그 자리에서 연다 */
function openBeside(key, near) {
  if (showElsewhere(key) || !board.has(near) || board.has(key)) return select(key);
  const where = ["right", "bottom"].find((side) => board.canSplit(near, side));
  if (!where) return select(key);
  board.place(key, near, where);
  requestAnimationFrame(() => board.focus());
}

/** 고른 대로 사이드세션을 만들고 새 대화의 키와 붙여 둘 글을 돌려준다 */
function makeSide(parent, options) {
  const made = createSide(parent, titleOf(parent.key), options);
  setSideLink(made.key, { parent: parent.key, from: options.from });
  list.update();
  return made;
}

async function newSide(open) {
  const options = await askSide(open, titleOf(open.key));
  if (!options) return;
  const { key, draft } = makeSide(open, options);
  if (draft) importDraft(openOf(key), draft);
  openBeside(key, open.key);
}

/** 메시지를 다른 세션의 입력창에 붙인다. 그 세션이 다른 창에 있으면 그 창에 붙인다 */
function passTo(key, quote) {
  if (isElsewhere(key)) return tellWindow(key, "chat-quote", { key, quote });
  const open = openOf(key);
  attachQuote(open, quote);
  board.refresh(new Set([open]));
  side.paint();
}

function passToParent(open, text) {
  const link = sideLinkOf(open.key);
  if (!link) return;
  passTo(link.parent, quoteFile(`사이드세션 「${titleOf(open.key)}」의 답변`, text));
  toast("본세션 입력창에 붙였어요", {
    actionLabel: "본세션 열기",
    action: () => select(link.parent),
  });
}

function attachSideResult(parent, key) {
  const text = lastAnswer(openOf(key));
  if (text) passTo(parent.key, quoteFile(`사이드세션 「${titleOf(key)}」의 답변`, text));
  dismissSide(parent, key);
}

function dismissSide(parent, key) {
  clearSideDone(parent, key);
  chat.changed(parent);
}

chat.onTurnEnd((open, failed) => {
  const link = sideLinkOf(open.key);
  if (!link) return;
  const parent = openOf(link.parent);
  noteSideDone(parent, { key: open.key, title: titleOf(open.key), failed, at: Date.now() });
  chat.changed(parent);
});

/** 입력창 위 안내: 다른 앱에도 열린 세션, 응답이 끝난 사이드세션 */
function notices(open) {
  const held = alsoOpenIn(open.key);
  const done = open.sideDone || [];
  if (!held && !done.length) return null;
  const heldLine = el("p.cv-held", {}, [
    `${held}에도 열려 있어요. 여기서 보낸 메시지는 그 앱에서 세션을 다시 열어야 보여요. `,
    el("button.cv-held-fork", { type: "button", onclick: () => fork(open) }, "포크해서 쓰기"),
  ]);
  const lines = sideLines(open, {
    show: (key) => {
      dismissSide(open, key);
      openBeside(key, open.key);
    },
    attach: (key) => attachSideResult(open, key),
    dismiss: (key) => dismissSide(open, key),
  });
  return {
    key: [open.key, held, ...done.map(({ key, at }) => `${key}${at}`)].join("|"),
    node: el("div.cv-notices", {}, [...lines, held ? heldLine : null]),
  };
}

const passButton = (open, item) =>
  el(
    "button.cv-tool",
    {
      type: "button",
      title: "이 답변을 본세션 입력창에 붙입니다",
      onclick: () => passToParent(open, item.text),
    },
    [icon("send"), "본세션에 전달"],
  );

const oddButton = (open, item) =>
  el(
    "button.cv-tool.cv-odd",
    {
      type: "button",
      title:
        "이 응답에 문제가 있으면 표시해 두세요 — 내 지침에 반영하거나 개발자에게 보낼 수 있어요",
      onclick: () => markOdd(open, item),
    },
    [icon("alert"), "문제 표시"],
  );

const tools = {
  actions: (open, item) => [
    sideLinkOf(open.key) ? passButton(open, item) : null,
    item.old ? null : oddButton(open, item),
  ],
};

function boardHead(open) {
  const { key } = open;
  return [
    iconButton("fileText", "이 세션이 만든 문서 보기", () => hooks.showSession(key)),
    iconButton("branch", "사이드세션 만들기", () => newSide(open)),
    iconButton("pencil", "이름 바꾸기", () => rename(key)),
    iconButton("hide", "목록에서 숨기기 — 기록은 남아요", () => hide(key)),
    open.status === "closed"
      ? null
      : iconButton("power", "세션 종료 — 기록은 남아 다시 열면 이어져요", () => chat.close(open)),
    iconButton("window", "새 창으로 이동", () => toWindow(key)),
    board.keys().length > 1
      ? iconButton("close", "이 칸 닫기 — 대화는 그대로예요", () => board.close(key))
      : null,
  ];
}

function boardView() {
  const view = createChatView({
    about: aboutChat,
    head: boardHead,
    notice: notices,
    leaving: leaveWith,
    tools,
  });
  const back = el(
    "button.tool.cv-back",
    { type: "button", title: "세션 목록", onclick: () => root.classList.add("listing") },
    icon("chevronLeft"),
  );
  view.head.prepend(back);
  view.head.addEventListener("pointerdown", (event) =>
    board.drag(event, view.chat.key, titleOf(view.chat.key)),
  );
  return view;
}

/** 문서 옆 대화 칸(agentside.js)이 쓰는 대화 칸 */
export const sideView = () =>
  createChatView({
    about: aboutChat,
    head: ({ key }) => [
      iconButton("external", "「세션」 화면에서 보기", () => side.toSessions(key)),
      iconButton("close", "사이드 패널 닫기 — 대화는 그대로예요", () => side.open("")),
    ],
    notice: notices,
    leaving: leaveWith,
    tools,
  });

/* ── 화면 틀: 한 번 만들어 계속 쓴다 ── */

const root = el("div.ss-root");

const board = createBoard({
  makeView: boardView,
  chatFor: openOf,
  layout: {
    load: () => settings.chatBoard,
    save: (columns) => setSetting("chatBoard", columns),
  },
  empty: el(
    "div.cv-empty",
    {},
    el("p", {}, "왼쪽에서 세션을 고르면 여기서 바로 대화를 이어 가요."),
  ),
  opened(key) {
    const open = openOf(key);
    chat.markRead(open);
    chat.loadHistory(open);
    // 같은 대화를 두 곳에서 쓰지 않게, 문서 옆에 열려 있었으면 이리로 옮겨 온다
    if (side.key === key) side.open("");
  },
  focusChanged(key) {
    setSetting("agentChat", key);
    list.update();
    made.update(key);
  },
  away: lookAway,
  async detach(key) {
    if (showElsewhere(key)) return;
    if (!(await handOver(openOf(key)))) await toWindow(key, true);
  },
});

const list = createSessionList(
  {
    select,
    newChat: newChatMenu,
    showRemote: () => {
      showRemote(true);
      rerender();
    },
    dragRow: (event, key) => board.drag(event, key, titleOf(key)),
    menu: sessionMenu,
    changed: rerender,
  },
  (key) => {
    if (key === board.focusKey) return "on";
    return board.has(key) || isElsewhere(key) ? "seen" : "";
  },
);

const made = createMade({
  open(doc) {
    openDoc(doc, () => {
      side.openFor = board.focusKey;
      hooks.close();
    });
  },
  showAll: (key) => hooks.showSession(key),
});

const leftBar = createWidthBar({
  host: root,
  name: "ss-left",
  side: "left",
  label: "세션 목록",
  fallback: 320,
  min: 220,
  max: () => 560,
});
const rightBar = createWidthBar({
  host: root,
  name: "ss-right",
  side: "right",
  label: "만든 것",
  fallback: 280,
  min: 220,
  max: () => root.clientWidth / 2 || 560,
});
root.append(list.node, leftBar.node, board.node, rightBar.node, made.node);

/* ── 고르기·새 대화·포크 ── */

export const currentChat = () => board.focusKey;
export const shownChats = () => board.keys();
export const selectChat = (key) => select(key);

function select(key) {
  if (showElsewhere(key)) return;
  const before = board.focusKey;
  root.classList.remove("listing");
  board.open(key);
  chat.markRead(openOf(key));
  const left = before && before !== key && !board.has(before) && !isElsewhere(before);
  if (left) chat.discardIfEmpty(before);
  list.update();
  requestAnimationFrame(() => board.focus());
}

async function toWindow(key, atCursor = false) {
  if (showElsewhere(key)) return;
  saveDrafts();
  await openInWindow(key, atCursor).catch((error) =>
    toast(`새 창을 열지 못했어요 — ${error}`, { tone: "danger" }),
  );
}

function sessionMenu(key, x, y) {
  const near = board.focusKey;
  const beside = (label, where) => ({
    label,
    icon: "split",
    disabled: !near || near === key || isElsewhere(key) || !board.canSplit(near, where),
    action: () => board.place(key, near, where),
  });
  menu(
    [
      { label: "열기", icon: "comment", action: () => select(key) },
      beside("오른쪽에 나란히 열기", "right"),
      beside("아래에 나란히 열기", "bottom"),
      { label: "새 창에서 열기", icon: "window", action: () => toWindow(key) },
      "-",
      { label: "사이드세션 만들기", icon: "branch", action: () => newSide(openOf(key)) },
      { label: "연결 없이 포크", icon: "copy", action: () => fork(openOf(key)) },
      { label: "이름 바꾸기", icon: "pencil", action: () => rename(key) },
      { label: "목록에서 숨기기", icon: "hide", action: () => hide(key) },
    ],
    x,
    y,
  );
}

function newChatMenu(anchor) {
  menuAt(anchor, [
    { label: "Claude Code와 새 대화", icon: "plus", action: () => newChat("claude") },
    { label: "Codex와 새 대화", icon: "plus", action: () => newChat("codex") },
  ]);
}

const NO_TOOL = {
  claude: "Claude Code를 찾지 못했어요 — Claude 앱을 설치하고 Code 탭을 한 번 열면 돼요",
  codex: "Codex를 찾지 못했어요 — Codex 앱을 설치하면 돼요",
};

async function newChat(agent) {
  const found = await invoke("agentchat_tools").catch(() => ({}));
  if (!found[agent]) return toast(NO_TOOL[agent], { tone: "danger" });
  const folder =
    found.testFolder ||
    (await pickFolder({
      directory: true,
      title: "대화할 폴더 고르기 — 에이전트가 이 폴더에서 일해요",
      defaultPath: settings.agentLastCwd || undefined,
    }));
  if (!folder) return;
  setSetting("agentLastCwd", folder);
  select(chat.startChat(agent, folder).key);
}

const fork = (open) => select(chat.forkChat(open).key);

async function rename(key) {
  const title = titleOf(key);
  const next = await promptDialog("세션 이름 바꾸기", title, "새 이름", "바꾸기");
  if (next === null || next === undefined) return;
  setTitle(key, next);
  rerender();
}

function hide(key) {
  setHidden(key, true);
  if (board.has(key)) board.close(key);
  rerender();
  toast("목록에서 숨겼어요", {
    actionLabel: "실행 취소",
    action: () => {
      setHidden(key, false);
      rerender();
    },
  });
}

/* ── 문서 옆 칸: 지금 보는 문서를 다음 메시지에 붙이고 뗀다 ── */

export function attachFor(key, path) {
  const draft = draftOf(openOf(key));
  if (draft.files.some((file) => file.path === path)) return;
  draft.files.push({ path, name: path.split(/[\\/]/).pop(), state: "ready", auto: true });
}

export function detachFor(key, path) {
  const draft = draftOf(openOf(key));
  draft.files = draft.files.filter((file) => file.path !== path);
}

/* ── 「세션」 탭 그리기 ── */

/** 지난번에 보던 세션이 지워졌으면 빈 대화 대신 목록만 보인다 */
function dropVanished() {
  if (!state.data) return;
  for (const key of board.keys()) {
    const session = state.data.sessions?.[key];
    const open = chat.chatOf(key);
    const unused = !open || (open.status === "closed" && !open.isNew && !open.items.length);
    const gone = unused && !isLive(key) && (!session || session.gone);
    if (gone || isPhantom(key)) board.close(key);
  }
}

let restored = false;

export function renderSessions(host, query, actions) {
  hooks = actions;
  host.classList.toggle("remote", isRemoteView());
  if (isRemoteView()) {
    renderRemote(host, rerender);
    return;
  }
  if (root.parentElement !== host) host.replaceChildren(root);
  if (!restored) {
    restored = true;
    if (settings.agentChat && !board.has(settings.agentChat)) board.open(settings.agentChat);
    root.classList.toggle("listing", !board.keys().length);
  }
  dropVanished();
  board.update();
  board.refresh();
  list.update(query);
  made.update(board.focusKey);
}

const marks = new WeakMap();

/** 대화가 바뀌었을 때: 그 대화의 칸만, 목록은 목록에 보이는 것이 달라졌을 때만 갱신한다 */
export function refreshSessions(changed) {
  board.refresh(changed);
  let listed = false;
  for (const open of changed) {
    const mark = listMark(open);
    if (marks.get(open) !== mark) listed = true;
    marks.set(open, mark);
  }
  if (listed) list.update();
  made.update(board.focusKey);
}

/** 새 Codex 대화는 첫 메시지 뒤 키가 바뀐다 — 배치·옆 칸·사이드세션 관계를 새 키로 옮긴다 */
chat.onRekey((from, to) => {
  board.rekey(from, to);
  followKey(from, to);
  if (settings.agentChat === from) setSetting("agentChat", to);
  if (side.key === from) side.key = to;
});

/* ── 대화를 떼어 낸 창 ── */

/** 다른 창으로 간 대화는 이 창에서 내린다. 같은 대화를 두 곳에서 쓰지 않게 */
function leave(key) {
  if (board.has(key)) board.close(key);
  if (side.key === key) side.open("");
  list.update();
}

export function startWindows() {
  startChatWindows({
    sessionFor,
    isPhantom,
    leave,
    about: (open) => {
      const { title, sub, folder } = aboutChat(open);
      const isSide = Boolean(sideLinkOf(open.key));
      return { title, sub, folder, held: alsoOpenIn(open.key), isSide };
    },
    actions: {
      fork: (open) => chat.forkChat(open).key,
      side: makeSide,
      passToParent,
      attachSideResult,
      dismissSide,
      rename: (open, title) => {
        setTitle(open.key, title);
        rerender();
        refreshWindows();
      },
    },
  });
  receiveChats({
    board,
    chatFor: openOf,
    place(key, point) {
      // 문서를 보던 중이면 「세션」 화면을 먼저 연다
      if (root.isConnected && root.offsetParent && point) return board.dropAt(key, ...point);
      side.toSessions(key);
    },
  });
  document.addEventListener("agent-data-ready", refreshWindows);
}

/* ── 원격 기기에 보낼 모습(agentremote.js) ── */

const REMOTE_ROWS = 150;

export const remoteReady = () => Boolean(state.data);

/** 응답 대기·작업 중을 먼저, 나머지는 최근 것부터 */
export function listForRemote() {
  const order = { mine: 0, working: 1, rest: 2 };
  return rows()
    .map((row) => ({
      key: row.key,
      agent: row.agent,
      title: row.title,
      state: stateOf(row),
      last: row.last,
      parent: row.parent,
      link: row.link,
      cwd: row.cwd,
      held: alsoOpenIn(row.key),
    }))
    .sort((a, b) => order[a.state] - order[b.state] || b.last - a.last)
    .slice(0, REMOTE_ROWS);
}

/** 원격 기기의 「/」 명령 목록(에이전트마다) — 설명은 짧게 줄여 보낸다 */
export function commandsForRemote() {
  const pick = (agent) =>
    (chat.catalogs[agent]?.commands || []).map((command) => ({
      name: command.name,
      note: (command.note || "").slice(0, 80),
      skill: Boolean(command.skill),
    }));
  return { claude: pick("claude"), codex: pick("codex") };
}

export function chatForRemote(key) {
  const open = openOf(key);
  const { models, model, efforts, effort, modes, mode } = optionsFor(open);
  return {
    key,
    title: titleOf(key),
    agent: open.agent,
    status: open.status,
    login: open.login,
    model: open.modelNow || open.model || "",
    options: { models, model, efforts, effort, modes: modesWithNow(modes, mode), mode },
    held: alsoOpenIn(key),
    queue: queueForRemote(open),
    items: itemsForRemote(open),
    cards: open.cards,
  };
}

/** 「세션」 탭 숫자: 응답을 기다리는 대화 수 */
export const sessionsCount = () => [...chat.chats.values()].filter(chat.needsMe).length || null;

/* ── 보고함 등 다른 프로그램이 보낸 메시지(D-10) ── */

listen("agentchat-inbox", async ({ payload }) => {
  const key = payload.agent === "codex" ? `codex:${payload.session}` : payload.session;
  await refreshLive();
  const open = openOf(key);
  chat.queueSend(open, payload.text, payload.by || "다른 프로그램");
  invoke("agentchat_inbox_reply", { id: payload.id, ok: true, message: "" }).catch(() => {});
});
