// 코단스 — 대화를 떼어 낸 창. 에이전트와의 연결은 첫 창이 쥐고, 이 창은 받은 변화를 그리고 조작을 첫 창에 맡긴다 (2026-12-30)
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getCurrentWindow } from "@tauri-apps/api/window";
import * as chat from "./agentchat.js";
import { markOdd } from "./agentodd.js";
import { api, listen } from "./api.js";
import { dropOnChat, hoverChat } from "./chatattach.js";
import { createBoard } from "./chatboard.js";
import { attachQuote, exportDraft, importDraft, saveDrafts } from "./chatcomposer.js";
import { handOver, lookAway, receiveChats, sendTo } from "./chatmove.js";
import { createChatView } from "./chatview.js";
import { askSide, sideLines } from "./sidesession.js";
import { setSetting, settings } from "./store.js";
import { el, icon, iconButton, promptDialog, toast } from "./ui.js";
import { dressWindow, setWindowTitle, showFirst } from "./viewerwindow.js";
import { FIRST, LABEL, answer, ask } from "./windowtalk.js";

const LAYOUT = `chatBoard:${LABEL}`;
const appWindow = getCurrentWindow();

/* ── 첫 창에 맡기기 ── */

async function act(open, name, args) {
  const reply = await ask(FIRST, "chat-do", { key: open.key, name, args });
  if (reply) return reply.result;
  toast("코단스 첫 창이 응답하지 않아 처리하지 못했어요", { tone: "danger" });
  return false;
}

/** 카드는 첫 창의 번호로 바꿔 보낸다 */
const cardIds = new WeakMap();

chat.relayTo((name, open, args) =>
  act(
    open,
    name,
    args.map((value) => cardIds.get(Object(value)) ?? value),
  ),
);

/* ── 대화 칸 ── */

const chatFor = (key) => chat.chatFor(null, key);

function about(open) {
  const info = open.about || { title: open.title || "불러오는 중", sub: "", folder: "" };
  const parts = [open.key, info.title, info.sub, open.status === "closed", board.keys().length > 1];
  return { ...info, key: parts.join("|") };
}

async function fork(open) {
  const key = await act(open, "fork", []);
  if (key) board.open(key);
}

/** 이 창의 대화 옆에 나란히 연다. 나눌 자리가 없으면 그 자리에서 연다 */
function openBeside(key, near) {
  const where = ["right", "bottom"].find((side) => board.canSplit(near, side));
  board.has(key) || !where ? board.open(key) : board.place(key, near, where);
  board.focus();
}

async function newSide(open) {
  const options = await askSide(open, about(open).title);
  const made = options && (await act(open, "side", [options]));
  if (!made) return;
  if (made.draft) importDraft(chatFor(made.key), made.draft);
  openBeside(made.key, open.key);
}

function notices(open) {
  const held = open.about?.held;
  const done = open.sideDone || [];
  if (!held && !done.length) return null;
  const heldLine = el("p.cv-held", {}, [
    `${held}에도 열려 있어요. 여기서 보낸 메시지는 그 앱에서 세션을 다시 열어야 보여요. `,
    el("button.cv-held-fork", { type: "button", onclick: () => fork(open) }, "포크해서 쓰기"),
  ]);
  const lines = sideLines(open, {
    show: (key) => {
      act(open, "dismissSide", [key]);
      openBeside(key, open.key);
    },
    attach: (key) => act(open, "attachSideResult", [key]),
    dismiss: (key) => act(open, "dismissSide", [key]),
  });
  return {
    key: [open.key, held, ...done.map(({ key, at }) => `${key}${at}`)].join("|"),
    node: el("div.cv-notices", {}, [...lines, held ? heldLine : null]),
  };
}

async function rename(open) {
  const next = await promptDialog("세션 이름 바꾸기", about(open).title, "새 이름", "바꾸기");
  if (next !== null && next !== undefined) act(open, "rename", [next]);
}

/** 첫 창으로 되돌린다 */
async function giveBack(open) {
  if (!(await sendTo(FIRST, open))) return;
  await showFirst();
  letGo(open.key);
}

/** 넘긴 대화의 칸을 닫는다. 마지막이면 창도 닫는다 */
function letGo(key) {
  if (board.keys().length === 1) return closeForGood([]);
  board.close(key);
}

const head = (open) => [
  iconButton("window", "첫 창으로 이동", () => giveBack(open)),
  iconButton("branch", "사이드세션 만들기", () => newSide(open)),
  iconButton("pencil", "이름 바꾸기", () => rename(open)),
  open.status === "closed"
    ? null
    : iconButton("power", "세션 종료 — 기록은 남아 다시 열면 이어져요", () => chat.close(open)),
  board.keys().length > 1
    ? iconButton("close", "이 칸 닫기 — 대화는 그대로예요", () => board.close(open.key))
    : null,
];

const oddButton = (open, item) =>
  el(
    "button.cv-tool.cv-odd",
    { type: "button", title: "이 응답의 문제를 표시", onclick: () => markOdd(open, item) },
    [icon("alert"), "문제 표시"],
  );

const passButton = (open, item) =>
  el(
    "button.cv-tool",
    {
      type: "button",
      title: "이 답변을 본세션 입력창에 붙입니다",
      onclick: async () => {
        await act(open, "passToParent", [item.text]);
        toast("본세션 입력창에 붙였어요");
      },
    },
    [icon("send"), "본세션에 전달"],
  );

function makeView() {
  const view = createChatView({
    about,
    head,
    notice: notices,
    tools: {
      actions: (open, item) => [
        open.about?.isSide ? passButton(open, item) : null,
        item.old ? null : oddButton(open, item),
      ],
    },
  });
  view.head.addEventListener("pointerdown", (event) =>
    board.drag(event, view.chat.key, about(view.chat).title),
  );
  return view;
}

const board = createBoard({
  makeView,
  chatFor,
  layout: { load: () => settings[LAYOUT], save: (columns) => setSetting(LAYOUT, columns) },
  empty: el("div.cv-empty"),
  opened: () => {},
  focusChanged: paintTitle,
  changed: tellWatched,
  away: lookAway,
  async detach(key) {
    const open = chatFor(key);
    if (await handOver(open)) return letGo(key);
    // 하나뿐인 대화를 빈 곳에 놓으면 지금 창 그대로다
    if (board.keys().length === 1) return;
    saveDrafts();
    if (await ask(FIRST, "chat-detach", { key })) board.close(key);
  },
});

function paintTitle() {
  const open = board.focusKey && chatFor(board.focusKey);
  setWindowTitle(open ? about(open).title : "");
}

/* ── 첫 창에서 오는 변화 ── */

/** 대화 → 첫 창의 번호로 찾는 메시지·카드 */
const things = new WeakMap();

function applyList(open, name, { order, changed }) {
  const known = things.get(open)[name];
  for (const { id, item } of changed) {
    if (known.has(id)) Object.assign(known.get(id), item);
    else known.set(id, item);
    if (name === "cards") cardIds.set(known.get(id), id);
  }
  if (order) open[name] = order.map((id) => known.get(id)).filter(Boolean);
}

function applyChanges({ key, head: values, items, cards }) {
  const open = chatFor(key);
  if (!things.has(open)) things.set(open, { items: new Map(), cards: new Map() });
  if (values) {
    // 로그인 카드는 같은 내용이면 그대로 두어 누르던 단추가 바뀌지 않게 한다
    if (JSON.stringify(values.login) === JSON.stringify(open.login)) values.login = open.login;
    Object.assign(open, values);
  }
  if (items) applyList(open, "items", items);
  if (cards) applyList(open, "cards", cards);
  board.refresh(new Set([open]));
  if (key === board.focusKey) paintTitle();
}

let told = "";

/** 보고 있는 대화를 첫 창에 알린다. 첫 창은 이 대화들의 변화만 보내고 알림을 가린다 */
function tellWatched() {
  const watched = { keys: board.keys(), focused: document.hasFocus() };
  const packed = JSON.stringify(watched);
  if (packed === told) return;
  told = packed;
  ask(FIRST, "chat-watch", watched);
}

/* ── 닫기 ── */

async function closeForGood(keys = board.keys()) {
  saveDrafts();
  const drafts = Object.fromEntries(keys.map((key) => [key, exportDraft(chatFor(key))]));
  await ask(FIRST, "chat-leave", { drafts });
  setSetting(LAYOUT, null);
  await emitTo(FIRST, "window-closed", LABEL).catch(() => {});
  await appWindow.destroy();
}

/* ── 시작 ── */

async function start() {
  dressWindow(board.node);
  listen("chat-changes", ({ payload }) => applyChanges(payload));
  listen("chat-catalogs", ({ payload }) => {
    Object.assign(chat.catalogs, payload);
    board.refresh();
  });
  listen("chat-rekey", ({ payload: { from, to } }) => chat.rekey(chatFor(from), to));
  listen("chat-show", ({ payload }) => {
    board.open(payload.key);
    board.focus();
  });
  listen("chat-quote", ({ payload: { key, quote } }) => {
    attachQuote(chatFor(key), quote);
    board.refresh();
  });
  listen("chat-gone", ({ payload }) => letGo(payload.key));
  answer("flush-window", saveDrafts);
  chat.onRekey((from, to) => board.rekey(from, to));
  receiveChats({
    board,
    chatFor,
    place: (key, point) => (point ? board.dropAt(key, ...point) : board.open(key)),
  });

  board.update();
  tellWatched();
  paintTitle();
  window.addEventListener("focus", tellWatched);
  window.addEventListener("blur", tellWatched);
  window.addEventListener("keydown", (event) => {
    if (!event.ctrlKey || event.code !== "KeyW") return;
    event.preventDefault();
    board.keys().length > 1 ? board.close(board.focusKey) : closeForGood();
  });

  getCurrentWebview().onDragDropEvent(({ payload }) => {
    const ratio = window.devicePixelRatio || 1;
    const at = payload.position && [payload.position.x / ratio, payload.position.y / ratio];
    if (payload.type === "leave") hoverChat();
    else if (payload.type !== "drop") hoverChat(...at);
    else dropOnChat(payload.paths, ...at);
  });
  appWindow.onCloseRequested((event) => {
    event.preventDefault();
    closeForGood();
  });
  await api.showMain();
  board.focus();
}

start();
