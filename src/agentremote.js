// 코단스 — 원격 이어 하기(일하는 PC 쪽): 이 PC의 에이전트 대화를 짝지은 기기와 잠가 잇는다.
// 짝짓기(6자리·QR·4자리 확인)·기기 목록·해제, 목록·대화 보내기, 기기가 보낸 말 처리. 중계는 잠긴 덩어리만 본다 (2026-12-08)
import { invoke } from "@tauri-apps/api/core";
import * as rc from "./rccrypto.js";
import * as chat from "./agentchat.js";
import { settings, setSetting } from "./store.js";
import { listForRemote, chatForRemote, remoteReady, recentFolders, commandsForRemote } from "./agentsessions.js";
import { fullTextFor } from "./remotechat.js";
import { state } from "./agentdata.js";
import {
  serverUrl,
  serverKey,
  hasServer,
  hasServerKey,
  setTestBase,
  connectServerDialog,
} from "./myserver.js";
import { toast } from "./ui.js";

const RETRY = [3_000, 6_000, 12_000, 30_000];
const CHAT_DELAY = 500;
const LIST_DELAY = 1_500;
// PC가 꺼졌을 때 보일 마지막 목록은 서버에 저장되므로 1분에 한 번만 남긴다
const SNAP_DELAY = 60_000;
const FRAME_LIMIT = 480_000;

let socket = null;
let retries = 0;
let retryTimer = 0;
let connected = false;
let online = new Set();
let registered = new Set();
let seen = new Map();
let pushing = new Set();
let waitingCount = 0;
const keys = new Map();
const watching = new Map();
const chatTimers = new Map();
let listTimer = 0;
let snapTimer = 0;
let lastSnapAt = 0;
let pruned = false;
let lastList = "";
const listeners = new Set();

/* ── 보관(방 비밀·기기 열쇠는 이 PC 계정으로 잠가 둔다) ── */

const encoder = new TextEncoder();
const toB64 = (bytes) => btoa(String.fromCharCode(...bytes));
const fromB64 = (text) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));

async function protect(text) {
  return toB64(await invoke("protect_secret", { bytes: [...encoder.encode(text)] }));
}

async function unprotect(sealed) {
  const bytes = await invoke("unprotect_secret", { bytes: [...fromB64(sealed)] });
  return new TextDecoder().decode(new Uint8Array(bytes));
}

const config = () => settings.remote || null;
const saveConfig = (next) => setSetting("remote", next);

function tell() {
  for (const listener of listeners) listener(remoteState());
}

/** 명령 허용을 끈 기기가 고를 수 있는 권한 모드. 그 밖의 모드는 확인 없이 명령이 실행된다 */
const STRICT_MODES = new Set(["manual", "plan"]);

/** 이 기기에서 명령 허용을 눌러도 되는가. C.08까지 쓰던 PC 전체 설정은 기기마다의 처음 값으로 이어받는다 */
const deviceAllows = (dev) => {
  const saved = config();
  return saved?.devices?.[dev]?.allow ?? Boolean(saved?.approve);
};

/** 설정 화면이 보는 모습 */
export function remoteState() {
  const saved = config();
  return {
    on: Boolean(saved?.on),
    server: hasServerKey() ? serverUrl() : "",
    connected,
    devices: Object.entries(saved?.devices || {}).map(([dev, item]) => ({
      dev,
      name: item.name,
      at: Math.max(item.at || 0, seen.get(dev) || 0),
      online: online.has(dev),
      push: pushing.has(dev),
      allow: deviceAllows(dev),
    })),
  };
}

export function onRemote(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/* ── 방 만들기·켜고 끄기 ── */

async function ensureRoom() {
  const saved = config();
  if (saved?.room) return saved;
  const next = {
    room: rc.randomId(16),
    secret: await protect(rc.randomId(24)),
    devices: {},
    approve: false,
    on: true,
  };
  saveConfig(next);
  return next;
}

/** 켜면 PC 창을 닫아도 휴대폰과 이어지도록 「윈도우 시작할 때 켜기」도 함께 켠다(끄면 함께 끈다) */
export async function setRemoteOn(on) {
  if (on && !hasServerKey() && !(await connectServerDialog())) return tell();
  const saved = on ? await ensureRoom() : config();
  if (!saved) return;
  saveConfig({ ...saved, on });
  on ? connect() : disconnect();
  if (on) document.dispatchEvent(new CustomEvent("agent-data-wanted"));
  invoke("autostart_set", { on }).catch(() => {});
  tell();
}

export function setDeviceAllow(dev, allow) {
  const saved = config();
  if (!saved?.devices?.[dev]) return;
  saveConfig({ ...saved, devices: { ...saved.devices, [dev]: { ...saved.devices[dev], allow } } });
  if (watching.has(dev)) scheduleChat(dev, watching.get(dev));
  tell();
}

/* ── 중계에 붙기 ── */

const wsUrl = (room) => `${serverUrl().replace(/^http/, "ws")}/rc/ws?room=${encodeURIComponent(room)}`;

async function connect() {
  const saved = config();
  if (!saved?.on || socket || !hasServerKey()) return;
  clearTimeout(retryTimer);
  const secret = await unprotect(saved.secret);
  for (const [dev, item] of Object.entries(saved.devices || {})) {
    if (!keys.has(dev)) keys.set(dev, await rc.importDeviceKey(await unprotect(item.key)));
  }
  const serverKeyNow = await serverKey();
  // 키를 푸는 사이 다른 호출이 먼저 붙었으면 둘째 연결을 만들지 않는다(서버가 하나를 끊는다)
  if (socket) return;
  pruned = false;
  const ws = new WebSocket(wsUrl(saved.room));
  socket = ws;
  ws.onopen = () => ws.send(JSON.stringify({ t: "hello", role: "pc", secret, serverKey: serverKeyNow }));
  ws.onmessage = (event) => receive(JSON.parse(event.data)).catch(() => {});
  ws.onclose = (event) => {
    if (socket !== ws) return;
    socket = null;
    connected = false;
    online = new Set();
    tell();
    // 다른 곳에서 같은 방에 붙었거나(4000) 인증이 틀리면 다시 붙지 않는다
    if (event.code === 4000 || event.code === 4003 || !config()?.on) return;
    retryTimer = setTimeout(connect, RETRY[Math.min(retries++, RETRY.length - 1)]);
  };
}

function disconnect() {
  clearTimeout(retryTimer);
  const ws = socket;
  socket = null;
  connected = false;
  online = new Set();
  ws?.close(1000, "off");
}

function frame(object) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(object));
}

async function toDevice(dev, object, snap = false) {
  const key = keys.get(dev);
  if (!key) return;
  const d = await rc.seal(key, object);
  if (d.length > FRAME_LIMIT) return;
  frame({ t: snap ? "snap" : "to", dev, d });
}

async function receive(message) {
  switch (message.t) {
    case "ok":
      connected = true;
      retries = 0;
      tell();
      sendList(true);
      return;
    case "devs":
      online = new Set((message.list || []).filter((item) => item.online).map((item) => item.dev));
      registered = new Set((message.list || []).map((item) => item.dev));
      seen = new Map((message.list || []).map((item) => [item.dev, item.seen || 0]));
      pushing = new Set((message.list || []).filter((item) => item.push).map((item) => item.dev));
      pruneMissing();
      tell();
      return;
    case "msg":
      return fromDevice(message.dev, message.d);
    default:
  }
}

/** 서버를 옮겼거나 서버에서 지워진 기기는 다시 이어질 수 없으니, 붙은 뒤 처음 받은 기기 목록에 없으면 뺀다 */
function pruneMissing() {
  if (pruned) return;
  pruned = true;
  const gone = Object.keys(config()?.devices || {}).filter((dev) => !registered.has(dev));
  if (!gone.length) return;
  for (const dev of gone) removeDevice(dev);
  toast(`이 서버에 등록되지 않은 기기 ${gone.length}개를 목록에서 제거했습니다 — 다시 페어링 필요`);
}

/* ── 기기가 보낸 말 ── */

const deviceName = (dev) => config()?.devices?.[dev]?.name || "원격 기기";

function chatOfKey(key) {
  return chat.chatFor(state.data?.sessions?.[key], key);
}

async function fromDevice(dev, sealed) {
  const key = keys.get(dev);
  if (!key || !sealed) return;
  const message = await rc.open(key, sealed).catch(() => null);
  if (!message) return;
  const reply = (ok, why = "") =>
    toDevice(dev, ok ? { t: "ok", ref: message.ref } : { t: "fail", ref: message.ref, why });
  const by = deviceName(dev);

  try {
    switch (message.t) {
      case "hello":
        return sendList(true, dev);
      case "open": {
        const open = chatOfKey(message.key);
        watching.set(dev, message.key);
        chat.loadHistory(open);
        return scheduleChat(dev, message.key, 0);
      }
      case "close":
        watching.delete(dev);
        return;
      case "set": {
        if (!["model", "effort", "mode"].includes(message.name)) return reply(false, "알 수 없는 설정");
        const value = String(message.value || "");
        if (message.name === "mode" && !deviceAllows(dev) && !STRICT_MODES.has(value)) {
          return reply(false, "이 기기는 명령 허용이 꺼져 있어 「수동」과 「기획」만 선택할 수 있습니다");
        }
        await chat.setOption(chatOfKey(message.key), message.name, value === "default" && message.name !== "model" ? "" : value);
        return reply(true);
      }
      case "send": {
        chat.queueSend(chatOfKey(message.key), String(message.text || ""), by, "phone");
        return reply(true);
      }
      case "answer": {
        const open = chatOfKey(message.key);
        const card = open.cards.find((item) => cardId(item) === message.card);
        if (!card) return reply(false, "이미 처리된 카드입니다");
        if (card.kind === "permission" && !deviceAllows(dev)) {
          return reply(false, "이 기기의 명령 허용 꺼짐 — PC의 원격 제어 창에서 변경 가능");
        }
        await chat.answer(open, card, message.choice, by);
        return reply(true);
      }
      case "queue": {
        const open = chatOfKey(message.key);
        if (!open.queue.some((item) => item.id === message.id)) return reply(false, "이미 보낸 메시지입니다");
        if (message.act === "now") await chat.sendQueuedNow(open, message.id);
        else chat.takeQueued(open, message.id);
        return reply(true);
      }
      case "text": {
        const text = fullTextFor(chatOfKey(message.key), message.id);
        if (text === null) return reply(false, "메시지 길이 초과 — PC에서 복사 필요");
        return toDevice(dev, { t: "ok", ref: message.ref, text });
      }
      case "stop":
        chat.interrupt(chatOfKey(message.key));
        return reply(true);
      case "new": {
        // 기기는 목록에 실어 보낸 최근 폴더 중에서만 고른다(아무 경로나 열지 않게)
        const tools = await invoke("agentchat_tools").catch(() => ({}));
        const folders = recentFolders();
        const folder = folders.includes(message.cwd) ? message.cwd : tools.testFolder || settings.agentLastCwd || folders[0];
        if (!folder) return reply(false, "이 PC에 사용할 폴더 기록이 없습니다. PC에서 대화를 한 번 시작하면 이용할 수 있습니다");
        const opened = chat.startChat(
          message.agent === "codex" ? "codex" : "claude",
          folder,
          deviceAllows(dev) ? {} : { mode: "manual" },
        );
        watching.set(dev, opened.key);
        await toDevice(dev, { t: "ok", ref: message.ref, key: opened.key });
        return scheduleChat(dev, opened.key, 0);
      }
      case "login": {
        const open = chatOfKey(message.key);
        message.code ? await chat.loginCode(open, message.code) : await chat.login(open, { device: true });
        return reply(true);
      }
      default:
        return reply(false, "알 수 없는 요청");
    }
  } catch (error) {
    return reply(false, String(error?.message || error));
  }
}

/* ── 목록·대화 보내기 ── */

const cardId = (card) => String(card.requestId ?? card.at);

/** ready: PC가 기록을 다 읽었는가. 다 읽기 전 목록은 기기가 앞 목록을 지우지 않게 알린다 */
async function listBody() {
  return {
    t: "list",
    pc: await pcName(),
    at: Date.now(),
    ready: remoteReady(),
    sessions: listForRemote(),
    folders: recentFolders(),
    commands: commandsForRemote(),
  };
}

function sendList(now = false, onlyDev = "") {
  // 답이 흘러나오는 동안에도 1.5초에 한 번은 가도록 미루지 않고 묶는다
  if (!now && listTimer) return;
  const run = async () => {
    listTimer = 0;
    const body = await listBody();
    const text = JSON.stringify([body.ready, body.sessions, body.folders, body.commands]);
    if (!onlyDev && text === lastList) return;
    if (!onlyDev) lastList = text;
    for (const dev of keys.keys()) {
      if (onlyDev && dev !== onlyDev) continue;
      if (online.has(dev)) await toDevice(dev, body);
    }
    if (onlyDev) await toDevice(onlyDev, body, true);
    else scheduleSnap(now);
  };
  now ? run() : (listTimer = setTimeout(run, LIST_DELAY));
}

/** 모든 기기에 PC가 꺼졌을 때 보일 마지막 목록을 남긴다. 서버 저장이 늘지 않게 1분에 한 번으로 묶는다 */
function scheduleSnap(now = false) {
  if (snapTimer) return;
  const wait = now ? 0 : Math.max(0, lastSnapAt + SNAP_DELAY - Date.now());
  snapTimer = setTimeout(async () => {
    snapTimer = 0;
    lastSnapAt = Date.now();
    const body = await listBody();
    for (const dev of keys.keys()) await toDevice(dev, body, true);
  }, wait);
}

function scheduleChat(dev, key, delay = CHAT_DELAY) {
  const id = `${dev}|${key}`;
  if (chatTimers.has(id)) return;
  chatTimers.set(
    id,
    setTimeout(() => {
      chatTimers.delete(id);
      if (watching.get(dev) !== key) return;
      const body = { t: "chat", ...chatForRemote(key), remoteApprove: deviceAllows(dev) };
      body.cards = body.cards.map(({ input, ...card }) => ({ ...card, id: cardId(card) }));
      toDevice(dev, body);
    }, delay),
  );
}

let cachedName = "";
async function pcName() {
  cachedName ||= await invoke("computer_name").catch(() => "PC");
  return cachedName;
}

/* ── 짝짓기 ── */

const pairUrl = (code, step = "") => `${serverUrl()}/rc/pair/${code}${step ? `/${step}` : ""}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 원격 웹 화면 주소(다른 PC·휴대폰의 코단스도 이 화면을 세션 탭 안에 띄운다) */
export const remotePageUrl = () => (hasServer() ? `${serverUrl()}/rc/` : "");

/** 기기가 열 주소(QR에 담는다) */
export const pairLink = (code) => `${serverUrl()}/rc/#pair=${code}`;

/**
 * 짝짓기 한 번. update로 단계를 알린다
 * ({step:"code", code} → {step:"confirm", name, check} → {step:"done"} / {step:"fail", why}).
 * confirm 단계에서 allow(true|false)를 불러 허락·거절한다. cancel()로 그만둔다.
 */
export function startPairing(update) {
  let cancelled = false;
  let decide = null;
  const control = {
    cancel: () => {
      cancelled = true;
      decide?.(false);
    },
    allow: (yes, commands = true) => decide?.(yes && { commands }),
  };

  (async () => {
    const saved = await ensureRoom();
    if (!saved.on) await setRemoteOn(true);
    else connect();
    for (let waited = 0; !connected && waited < 10_000; waited += 200) await sleep(200);
    if (!connected) throw new Error("내 서버 연결 실패 — 인터넷 연결 확인 필요");
    const keysOnce = await rc.makePairKeys();
    const name = await pcName();
    let code = "";
    for (let tries = 0; tries < 5 && !code; tries++) {
      const candidate = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
      const response = await fetch(pairUrl(candidate), {
        method: "PUT",
        headers: { "content-type": "application/json", "x-server-key": await serverKey() },
        body: JSON.stringify({ pcPub: keysOnce.publicKey, name }),
      });
      if (response.status === 201) code = candidate;
      else if (response.status !== 409) throw new Error(`페어링 시작 실패 (${response.status})`);
    }
    if (!code) throw new Error("페어링 코드 생성 실패");
    update({ step: "code", code, link: pairLink(code) });

    // 기기가 번호를 넣고 답할 때까지(5분)
    let answer = null;
    const until = Date.now() + 5 * 60_000;
    while (!cancelled && !answer && Date.now() < until) {
      await sleep(1_500);
      const response = await fetch(pairUrl(code, "answer")).catch(() => null);
      if (response?.status === 200) answer = await response.json();
      else if (response?.status === 404) break;
    }
    if (cancelled) return;
    if (!answer) return update({ step: "fail", why: "5분 안에 연결된 기기 없음" });

    const check = await rc.pairCheck(keysOnce.publicKey, answer.devPub);
    update({ step: "confirm", name: answer.devName || "기기", check });
    const yes = await new Promise((resolve) => (decide = resolve));
    if (!yes || cancelled) return update({ step: "fail", why: "연결 거부됨" });
    const devName = answer.devName || "기기";

    const dev = rc.randomId(12);
    const deviceKey = rc.newDeviceKey();
    const token = rc.randomId(24);
    frame({ t: "allow-dev", dev, tokenHash: await rc.hashToken(token), name: answer.devName || "기기" });
    // 중계가 기기 자리를 만든 뒤에 열쇠를 건네야 기기의 첫 접속이 인증에 걸리지 않는다
    for (let waited = 0; !registered.has(dev) && waited < 8_000; waited += 200) await sleep(200);
    if (!registered.has(dev)) return update({ step: "fail", why: "내 서버 기기 등록 실패 — 인터넷 연결 확인 필요" });
    const box = await rc.seal(await rc.pairKey(keysOnce.privateKey, answer.devPub, code), {
      room: saved.room,
      dev,
      key: deviceKey,
      token,
      pc: name,
    });
    const done = await fetch(pairUrl(code, "done"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ room: saved.room, box }),
    });
    if (done.status === 404) return update({ step: "fail", why: "확인 코드 유효 시간(5분) 초과 — 새 페어링 코드 필요" });
    if (done.status !== 201) return update({ step: "fail", why: `기기 키 전달 실패 (${done.status})` });

    // 같은 이름 기기를 다시 페어링하면 옛 자리를 지워 목록에 한 줄만 남긴다
    for (const [old, item] of Object.entries(config().devices || {})) {
      if (item.name === devName) removeDevice(old);
    }
    const current = config();
    saveConfig({
      ...current,
      devices: {
        ...current.devices,
        [dev]: { name: devName, key: await protect(deviceKey), at: Date.now(), allow: yes.commands },
      },
    });
    keys.set(dev, await rc.importDeviceKey(deviceKey));
    tell();
    sendList(true, dev);
    update({ step: "done", name: answer.devName || "기기" });
  })().catch((error) => update({ step: "fail", why: String(error?.message || error) }));

  return control;
}

/** 기기 해제: 중계의 그 기기 자리와 이 PC의 열쇠를 지운다 */
export function removeDevice(dev) {
  frame({ t: "remove-dev", dev });
  keys.delete(dev);
  watching.delete(dev);
  const current = config();
  const devices = { ...current.devices };
  delete devices[dev];
  saveConfig({ ...current, devices });
  tell();
}

/* ── 시작 ── */

export async function startRemoteHost() {
  const tools = await invoke("agentchat_tools").catch(() => ({}));
  setTestBase(tools.rcBase);
  document.addEventListener("server-changed", () => {
    disconnect();
    keys.clear();
    connect();
    tell();
  });
  chat.onChat((changedChat) => {
    if (!socket) return;
    sendList();
    // 응답 대기가 새로 생기면 화면을 보고 있지 않은 기기에 내용 없는 알림을 보낸다(중계 서버가 1분에 한 번으로 묶음)
    const count = [...chat.chats.values()].filter(chat.needsMe).length;
    if (count > waitingCount) frame({ t: "push" });
    waitingCount = count;
    for (const [dev, key] of watching) if (key === changedChat?.key) scheduleChat(dev, key);
  });
  document.addEventListener("agent-data-ready", () => socket && sendList());
  if (config()?.on) {
    connect();
    document.dispatchEvent(new CustomEvent("agent-data-wanted"));
  }
}
