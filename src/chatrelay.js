// 코단스 — 대화를 떼어 낸 창 돌보기(첫 창): 그 창이 보는 대화의 바뀐 부분만 보내고, 그 창의 조작을 대신 처리한다 (2026-12-30)
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getAllWindows } from "@tauri-apps/api/window";
import * as chat from "./agentchat.js";
import { listen } from "./api.js";
import { importDraft } from "./chatcomposer.js";
import { setSetting, settings } from "./store.js";
import { CHAT, answer } from "./windowtalk.js";

const SEND_EVERY = 40;
const LAYOUT = "chatBoard:";
/** 대화에서 그대로 옮겨 보내는 값들 */
const FIELDS = [
  "id",
  "agent",
  "cwd",
  "title",
  "status",
  "model",
  "effort",
  "mode",
  "modeNow",
  "modeNote",
  "modelNow",
  "queue",
  "queueHeld",
  "stopping",
  "historyMore",
  "loading",
  "login",
  "sideDone",
];

/** 창 이름 → { keys, focused, told: 대화 → 보낸 것, pending, … } */
const windows = new Map();
let hooks = {
  about: () => ({}),
  sessionFor: () => ({}),
  isPhantom: () => false,
  leave: () => {},
  actions: {},
};

/** 대화가 있는 창에 알린다 */
export const tellWindow = (key, event, payload) => post(labelOf(key), event, payload);

/* ── 어느 창에 있는가 ── */

const labelOf = (key) => [...windows].find(([, { keys }]) => keys.includes(key))?.[0] || "";

export const isElsewhere = (key) => Boolean(labelOf(key));
export const keysElsewhere = () => [...windows.values()].flatMap(({ keys }) => keys);
/** 사용자가 지금 보고 있는 대화 창의 대화들 */
export const watchedElsewhere = () =>
  [...windows.values()].filter(({ focused }) => focused).flatMap(({ keys }) => keys);

/** 이미 다른 창에 있는 대화면 그 창을 앞으로 가져오고 true */
export function showElsewhere(key) {
  const label = labelOf(key);
  if (!label) return false;
  invoke("editor_window_show", { label }).catch(() => {});
  emitTo(label, "chat-show", { key }).catch(() => {});
  return true;
}

/* ── 바뀐 부분 보내기 ── */

const ids = new WeakMap();
let lastId = 0;

function idOf(thing) {
  if (!ids.has(thing)) ids.set(thing, ++lastId);
  return ids.get(thing);
}

/** 메시지 한 건이 달라졌는지 보는 짧은 표시. 긴 글을 매번 통째로 견주지 않는다 */
const itemMark = (item) =>
  [
    item.text?.length,
    item.text?.slice(-12),
    item.phase,
    item.streaming,
    item.failed,
    item.images?.length,
    item.files?.length,
  ].join("|");

const freshList = () => ({ order: "", marks: new Map() });

/** 지난번에 보낸 것과 견준 차이: { order: 순서가 바뀌었으면 번호들, changed: 바뀐 것 } */
function delta(list, told, markOf) {
  const order = list.map(idOf);
  const changed = [];
  list.forEach((item, index) => {
    const mark = markOf(item);
    if (told.marks.get(order[index]) === mark) return;
    told.marks.set(order[index], mark);
    changed.push({ id: order[index], item });
  });
  const packed = order.join();
  const moved = packed !== told.order;
  told.order = packed;
  return moved || changed.length ? { order: moved ? order : null, changed } : null;
}

function changesOf(open, told) {
  const head = { about: hooks.about(open) };
  for (const field of FIELDS) head[field] = open[field] ?? null;
  const packed = JSON.stringify(head);
  const isSame = packed === told.head;
  told.head = packed;
  return {
    key: open.key,
    head: isSame ? null : head,
    items: delta(open.items, told.items, itemMark),
    cards: delta(open.cards, told.cards, () => ""),
  };
}

/** 앞서 보낸 것이 도착한 뒤에 보낸다 — 순서가 뒤바뀌면 글이 옛것으로 돌아간다 */
function post(label, event, payload) {
  const entry = windows.get(label);
  if (!entry) return;
  entry.line = entry.line.then(() => emitTo(label, event, payload)).catch(() => {});
}

function flush(label) {
  const entry = windows.get(label);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.timer = 0;
  entry.sentAt = Date.now();
  if (entry.catalogs !== chat.catalogs.claude || entry.codex !== chat.catalogs.codex) {
    entry.catalogs = chat.catalogs.claude;
    entry.codex = chat.catalogs.codex;
    post(label, "chat-catalogs", { ...chat.catalogs });
  }
  const pending = entry.pending;
  entry.pending = new Set();
  for (const open of pending) {
    if (!entry.keys.includes(open.key)) continue;
    if (hooks.isPhantom(open.key)) {
      post(label, "chat-gone", { key: open.key });
      continue;
    }
    if (!entry.told.has(open)) {
      entry.told.set(open, { head: "", items: freshList(), cards: freshList() });
    }
    const changes = changesOf(open, entry.told.get(open));
    if (changes.head || changes.items || changes.cards) post(label, "chat-changes", changes);
  }
}

/** 첫 창이 숨어 있으면 타이머가 늦게 돈다. 보낸 지 충분히 지났으면 기다리지 않고 보낸다 */
function plan(label) {
  const entry = windows.get(label);
  if (entry.timer) return;
  const wait = entry.sentAt + SEND_EVERY - Date.now();
  if (wait > 0) {
    entry.timer = setTimeout(flush, wait, label);
    return;
  }
  entry.sentAt = Date.now();
  queueMicrotask(() => flush(label));
}

function noteChange(open) {
  for (const [label, entry] of windows) {
    if (!entry.keys.includes(open.key)) continue;
    entry.pending.add(open);
    plan(label);
  }
}

/** 이름·폴더처럼 대화 밖에 있는 자료가 바뀌었을 때 */
export function refreshWindows() {
  for (const key of keysElsewhere()) {
    const open = chat.chatOf(key);
    if (open) noteChange(open);
  }
}

/* ── 대화 창의 조작 ── */

const cardOf = (open, id) => open.cards.find((card) => idOf(card) === id);

const ACTIONS = {
  setOption: (open, name, value) => chat.setOption(open, name, value),
  fetchCatalog: (open) => chat.fetchCatalog(open.agent, open.cwd),
  queueSend: (open, ...message) => chat.queueSend(open, ...message),
  sendQueuedNow: (open, id) => chat.sendQueuedNow(open, id),
  interrupt: (open) => chat.interrupt(open),
  close: (open) => chat.close(open),
  login: (open, options) => chat.login(open, options),
  loadEarlier: (open) => chat.loadEarlier(open),
  answer(open, id, choice, by) {
    const card = cardOf(open, id);
    if (card) chat.answer(open, card, choice, by);
  },
};
/** 결과를 돌려줘야 하는 것. 나머지는 맡았다는 것만 답하고 결과는 대화의 변화로 보인다 */
const ANSWERED = {
  takeQueued: (open, id) => chat.takeQueued(open, id),
};

function act({ key, name, args }) {
  const open = chat.chatFor(hooks.sessionFor(key), key);
  const answered = ANSWERED[name] || hooks.actions[name];
  if (answered) return Promise.resolve(answered(open, ...args)).then((result) => ({ result }));
  Promise.resolve(ACTIONS[name](open, ...args)).catch(() => {});
  return true;
}

/* ── 창 열고 닫기 ── */

async function freeLabel() {
  const taken = new Set((await getAllWindows()).map(({ label }) => label));
  let number = 1;
  while (taken.has(CHAT + number)) number++;
  return CHAT + number;
}

/** 대화 하나를 새 창으로. 쓰던 글은 저장된 것을 새 창이 읽는다 */
export async function openInWindow(key, atCursor = false) {
  const label = await freeLabel();
  setSetting(LAYOUT + label, [{ grow: 1, cells: [{ key, grow: 1 }] }]);
  try {
    await invoke("chat_window_open", { label, atCursor });
  } catch (error) {
    setSetting(LAYOUT + label, null);
    throw error;
  }
}

/** 대화 창이 지금 보이는 대화들을 알려 왔다 */
function watch({ from, keys, focused }) {
  if (!windows.has(from)) {
    windows.set(from, {
      keys: [],
      told: new Map(),
      pending: new Set(),
      line: Promise.resolve(),
      timer: 0,
      sentAt: 0,
    });
  }
  const entry = windows.get(from);
  const added = keys.filter((key) => !entry.keys.includes(key));
  Object.assign(entry, { keys, focused });
  for (const open of entry.told.keys()) if (!keys.includes(open.key)) entry.told.delete(open);
  for (const key of added) {
    hooks.leave(key);
    const open = chat.chatFor(hooks.sessionFor(key), key);
    chat.loadHistory(open);
    noteChange(open);
  }
  if (focused) for (const key of keys) chat.markRead(chat.chatFor(hooks.sessionFor(key), key));
}

function closed(label, drafts = {}) {
  const entry = windows.get(label);
  if (!entry) return;
  clearTimeout(entry.timer);
  windows.delete(label);
  for (const [key, draft] of Object.entries(drafts)) {
    importDraft(chat.chatFor(hooks.sessionFor(key), key), draft);
  }
}

/**
 * hook: about(대화) 제목 줄에 보일 것, sessionFor(키), isPhantom(키),
 * leave(키) 대화가 다른 창으로 갔을 때, actions 창이 부를 수 있는 그 밖의 일
 */
export async function startChatWindows(hook) {
  hooks = { ...hooks, ...hook };
  chat.onChat(noteChange);
  chat.onRekey((from, to) => {
    for (const [label, entry] of windows) {
      if (!entry.keys.includes(from)) continue;
      entry.keys = entry.keys.map((key) => (key === from ? to : key));
      post(label, "chat-rekey", { from, to });
    }
  });
  answer("chat-watch", watch);
  answer("chat-do", act);
  answer("chat-leave", ({ from, drafts }) => closed(from, drafts));
  answer("chat-detach", ({ key }) => openInWindow(key, true));
  listen("window-closed", ({ payload: label }) => closed(label));
  for (const name of Object.keys(settings)) {
    if (!name.startsWith(LAYOUT) || !settings[name]?.length) continue;
    const label = name.slice(LAYOUT.length);
    await invoke("chat_window_open", { label, atCursor: false }).catch(() => {});
  }
}
