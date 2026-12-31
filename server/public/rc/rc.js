// 코단스 원격 이어 하기 웹 화면 — 짝짓기·중계 연결·세션 목록·대화. 이 화면을 내준 서버(현재 origin)에 붙는다 (2026-12-10)
// 중계는 잠긴 덩어리만 건넨다. 잠그고 푸는 일은 이 화면이 기기 열쇠로 한다.
import * as rc from "/rccrypto.js";

/* ── 테마: 코단스 앱 안에 끼워지면 기기 설정 대신 앱 테마를 따른다 ── */

const darkRules = [...document.styleSheets]
  .flatMap((sheet) => [...sheet.cssRules])
  .filter((rule) => rule.media?.mediaText.includes("prefers-color-scheme: dark"));

function applyTheme(theme) {
  if (theme !== "dark" && theme !== "light") return;
  for (const rule of darkRules) rule.media.mediaText = theme === "dark" ? "all" : "not all";
  document.documentElement.style.colorScheme = theme;
}

const params = new URLSearchParams(location.search);
applyTheme(params.get("theme"));
window.addEventListener("message", (event) => applyTheme(event.data?.theme));

/* ── 코단스 앱 안에 끼워진 때: 제목과 서버 주소 줄이 앱과 겹치지 않게 맞춘다 ── */

const embedded = window.parent !== window;
const inPhoneApp = embedded && params.get("app") === "phone";

/** 앱에 지금 화면을 알린다. "list"면 앱이 서버 주소 줄을 접고, "server"면 주소 입력을 연다 */
const tellApp = (rc) => inPhoneApp && window.parent.postMessage({ rc }, "*");

/* ── 상수 ── */

const STORE_KEY = "hans-rc";
// 페어링 직후 한 번 띄우는 알림 켜기 안내, 이 기기에서 알림을 켰는지
const HINT_KEY = "hans-rc-push-hint";
const PUSH_KEY = "hans-rc-push";
const RETRY_SECONDS = [3, 6, 12, 30];
const LOCK_WAIT_SECONDS = 60;
const PAIR_POLL_MS = 1500;
const PAIR_LIMIT_MS = 5 * 60_000;
const NEAR_BOTTOM_PX = 80;
const AGENT_NAMES = { claude: "Claude", codex: "Codex" };
const LOGIN_SITES = { claude: "claude.ai", codex: "ChatGPT" };
const STATUS_TEXT = {
  closed: "중지됨",
  starting: "여는 중",
  idle: "대기 중",
  working: "작업 중",
};
const GROUPS = [
  { state: "mine", title: "응답 대기" },
  { state: "working", title: "작업 중" },
  { state: "rest", title: "그 밖의 세션" },
];
// PC가 없을 때 중계에 쌓아 둘 만한 말. hello·open·close는 붙을 때마다 새로 보낸다
const QUEUEABLE = new Set(["send", "answer", "stop", "new", "login", "queue"]);
const PAIR_ERRORS = {
  offer404: "페어링 코드가 없거나 유효 시간(5분)이 지났습니다. PC에서 새 페어링 코드를 발급해야 합니다.",
  offer429: "페어링 코드 입력 횟수를 초과했습니다. PC에서 새 페어링 코드를 발급해야 합니다.",
  answer409: "다른 기기에서 이미 사용한 페어링 코드입니다. PC에서 새 페어링 코드를 발급해야 합니다.",
  denied: "PC에서 연결을 거부했거나 유효 시간이 지났습니다. PC에서 새 페어링 코드를 발급해야 합니다.",
  timeout: "5분 안에 PC에서 연결을 승인하지 않았습니다. PC에서 새 페어링 코드를 발급해야 합니다.",
  network: "내 서버에 연결할 수 없습니다. 인터넷 연결을 확인한 뒤 다시 시도해야 합니다.",
  box: "받은 키를 복호화할 수 없어 처음부터 다시 연결해야 합니다.",
};

/* ── 상태 ── */

const state = {
  saved: loadSaved(),
  deviceKey: null,
  socket: null,
  frames: Promise.resolve(),
  uploads: Promise.resolve(),
  authed: false,
  // off · connecting · open · waiting · replaced · locked
  link: "off",
  retryCount: 0,
  retryTimer: null,
  retryAt: 0,
  // 짝짓기 직후 첫 접속은 PC의 기기 등록보다 먼저 닿을 수 있어 한 번 더 붙어 본다
  freshRetries: 0,
  pcOn: null,
  stale: false,
  list: null,
  chats: new Map(),
  openKey: null,
  pending: new Map(),
  outbox: [],
  expanded: new Set(),
  stepsOpen: new Set(),
  drafts: new Map(),
  newMenu: false,
  listNote: "",
  pairRun: null,
  errors: [],
};

const view = { root: document.getElementById("app"), chat: null };

/* ── 유틸리티 ── */

function h(tag, props = {}, children = []) {
  const [name, ...classes] = tag.split(".");
  const node = document.createElement(name);
  if (classes.length) node.className = classes.join(" ");
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key === "html") node.innerHTML = value;
    else if (key === "value") node.value = value;
    else node.setAttribute(key, value === true ? "" : value);
  }
  node.append(...[children].flat(Infinity).filter((child) => child != null && child !== false));
  return node;
}

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => ESCAPES[char]);

const LINK_ATTRS = 'target="_blank" rel="noopener noreferrer"';

/** 굵게·코드·링크만. 이스케이프한 뒤에 태그를 붙이므로 원문 HTML은 글자로만 보인다 */
function inlineMarkdown(line) {
  return line
    .split(/(`[^`]+`)/)
    .map((part, index) => {
      if (index % 2) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      return escapeHtml(part)
        .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, `<a href="$2" ${LINK_ATTRS}>$1</a>`)
        .replace(/(^|[\s(])(https?:\/\/[^\s<]*[^\s<.,)])/g, `$1<a href="$2" ${LINK_ATTRS}>$2</a>`);
    })
    .join("");
}

function markdownLine(line) {
  const heading = line.match(/^#{1,6}\s+(.*)$/);
  if (heading) return `<strong class="md-head">${inlineMarkdown(heading[1])}</strong>`;
  const bullet = line.match(/^(\s*)[-*]\s+(.*)$/);
  if (bullet) return `${bullet[1]}• ${inlineMarkdown(bullet[2])}`;
  return inlineMarkdown(line);
}

/** 여는 줄과 같은 길이 이상의 울타리에서 닫힌다. 답이 오는 중이라 닫히지 않은 묶음도 끝까지 코드로 본다 */
function splitCode(source) {
  const parts = [];
  let words = [];
  let code = null;
  const flush = () => {
    const text = words.join("\n").replace(/^\n+|\n+$/g, "");
    if (text) parts.push({ text });
    words = [];
  };
  for (const line of String(source).split("\n")) {
    const [, fence, info] = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/) || [];
    if (code) {
      const closes = fence?.[0] === code.fence[0] && fence.length >= code.fence.length;
      if (!closes || info.trim()) {
        code.lines.push(line);
        continue;
      }
      parts.push({ code: code.lines.join("\n"), info: code.info });
      code = null;
    } else if (fence) {
      flush();
      code = { fence, info: info.trim().split(/\s+/)[0], lines: [] };
    } else {
      words.push(line);
    }
  }
  if (code) parts.push({ code: code.lines.join("\n"), info: code.info });
  flush();
  return parts;
}

function copyButton(label, read) {
  const button = h("button.copy", { type: "button" }, label);
  button.addEventListener("click", async () => {
    let done = "복사됨";
    try {
      await navigator.clipboard.writeText(await read());
    } catch (error) {
      done = error.why || "복사 실패";
    }
    button.textContent = done;
    setTimeout(() => (button.textContent = label), 2000);
  });
  return button;
}

const markdownNodes = (source) =>
  splitCode(source).map(({ text, code, info }) =>
    code === undefined
      ? h("div.words", { html: text.split("\n").map(markdownLine).join("\n") })
      : h("figure.code", {}, [
          h("figcaption", {}, [h("span", {}, info || "코드"), copyButton("코드 복사", () => code)]),
          h("pre", {}, h("code", {}, code)),
        ]),
  );

function toMs(value) {
  return typeof value === "string" ? Date.parse(value) : Number(value) || 0;
}

function timeAgo(value) {
  const ms = toMs(value);
  if (!ms) return "";
  const minutes = Math.floor((Date.now() - ms) / 60_000);
  if (minutes < 1) return "방금";
  if (minutes < 60) return `${minutes}분 전`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}시간 전`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}일 전`;
  return new Date(ms).toLocaleDateString("ko-KR", { month: "long", day: "numeric" });
}

function clockTime(value) {
  const ms = toMs(value);
  if (!ms) return "";
  return new Date(ms).toLocaleTimeString("ko-KR", { hour: "numeric", minute: "2-digit" });
}

const folderName = (path) =>
  String(path || "")
    .split(/[\\/]/)
    .filter(Boolean)
    .pop() || "";

function safeUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function guessDeviceName() {
  const agent = navigator.userAgent;
  const touchMac = /Macintosh/.test(agent) && navigator.maxTouchPoints > 1;
  let device = "브라우저";
  if (/iPhone/.test(agent)) device = "아이폰";
  else if (/iPad/.test(agent) || touchMac) device = "아이패드";
  else if (/Android/.test(agent))
    device = /Mobile/.test(agent) ? "안드로이드 휴대폰" : "안드로이드 태블릿";
  else if (/Macintosh/.test(agent)) device = "맥";
  else if (/Windows/.test(agent)) device = "윈도우 PC";

  let browser = "브라우저";
  if (/SamsungBrowser/.test(agent)) browser = "삼성 인터넷";
  else if (/Edg\//.test(agent)) browser = "엣지";
  else if (/Firefox|FxiOS/.test(agent)) browser = "파이어폭스";
  else if (/Chrome|CriOS/.test(agent)) browser = "크롬";
  else if (/Safari/.test(agent)) browser = "사파리";
  return device === "브라우저" ? browser : `${device} ${browser}`;
}

function loadSaved() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || "null");
    return saved?.room && saved.dev && saved.key && saved.token ? saved : null;
  } catch {
    return null;
  }
}

function remember(why) {
  state.errors.push({ why: String(why), at: Date.now() });
  state.errors.splice(0, state.errors.length - 20);
}

/* ── 짝짓기 ── */

function showPairScreen(message = "", code = "") {
  tellApp("pair");
  stopConnection();
  view.chat = null;
  const codeInput = h("input.pair-code", {
    name: "code",
    inputmode: "numeric",
    autocomplete: "one-time-code",
    maxlength: "6",
    placeholder: "000000",
    "aria-label": "PC 화면의 6자리 페어링 코드",
    value: code,
    oninput: () => (codeInput.value = codeInput.value.replace(/\D/g, "").slice(0, 6)),
  });
  const nameInput = h("input.pair-name", {
    name: "name",
    maxlength: "40",
    autocomplete: "off",
    "aria-label": "이 기기 이름",
    value: state.saved?.name || guessDeviceName(),
  });
  const note = h("p.pair-message", { role: "status" }, message);
  const button = h("button.primary.wide", { type: "submit" }, "연결");
  const form = h(
    "form.pair-form",
    {
      onsubmit: (event) => {
        event.preventDefault();
        startPair(codeInput.value, nameInput.value.trim() || guessDeviceName(), {
          note,
          button,
        });
      },
    },
    [codeInput, h("label.field-label", {}, ["이 기기 이름", nameInput]), button, note],
  );

  view.root.replaceChildren(
    h("main.pair", {}, [
      h("p.brand", {}, "코단스 · 원격 제어"),
      h("h1", {}, "PC 연결"),
      h(
        "p.lead",
        {},
        code.length === 6
          ? "PC 화면의 페어링 코드가 입력되었습니다. PC에 표시될 이 기기의 이름을 확인하고 「연결」을 선택합니다."
          : "이 기기에서 PC의 에이전트 대화를 이어 가기 위한 첫 연결입니다. PC 코단스의 「원격 제어」 → 「기기 페어링」에 표시된 6자리 코드를 입력합니다.",
      ),
      form,
      h(
        "p.pair-own",
        {},
        "연결한 기기에서 PC의 에이전트 대화를 보고 메시지를 보낼 수 있으므로 본인 기기만 연결해야 합니다.",
      ),
      state.saved
        ? h(
            "button.plain",
            { type: "button", onclick: start },
            `「${state.saved.pc}」 연결로 돌아가기`,
          )
        : null,
      h("p.pair-legal", {}, "코단스는 Anthropic·OpenAI와 관계없는 독립 도구입니다"),
    ]),
  );
  (code.length === 6 ? button : codeInput).focus();
}

function showCheck(pcName, check, run) {
  const timer = h("p.pair-message", { role: "status" }, "PC의 연결 승인 대기 중…");
  view.root.replaceChildren(
    h("main.pair", {}, [
      h("p.brand", {}, `「${pcName || "PC"}」 연결 중`),
      h("p.check-number", { "aria-label": `확인 코드 ${check.split("").join(" ")}` }, check),
      h(
        "p.lead.strong",
        {},
        "PC 화면에도 같은 번호가 표시됩니다. 번호가 같으면 PC에서 「연결」을 선택합니다.",
      ),
      timer,
      h(
        "button.plain",
        {
          type: "button",
          onclick: () => {
            run.cancelled = true;
            showPairScreen();
          },
        },
        "취소",
      ),
      h(
        "p.pair-legal",
        {},
        "확인 코드가 다르면 제3자가 연결을 가로챘을 수 있으므로 취소해야 합니다.",
      ),
    ]),
  );
  return (left) => {
    const seconds = Math.max(0, Math.ceil(left / 1000));
    const clock = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    timer.textContent = `PC의 연결 승인 대기 중… ${clock} 남음`;
  };
}

async function requestJson(path, options) {
  try {
    return await fetch(path, { cache: "no-store", ...options });
  } catch {
    throw new Error(PAIR_ERRORS.network);
  }
}

async function startPair(code, name, form) {
  if (!/^\d{6}$/.test(code)) {
    form.note.textContent = "6자리 페어링 코드 입력 필요";
    return;
  }
  const run = { cancelled: false };
  state.pairRun = run;
  form.button.disabled = true;
  form.note.textContent = "PC 검색 중…";
  try {
    const offerResponse = await requestJson(`/rc/pair/${code}`);
    if (offerResponse.status === 429) throw new Error(PAIR_ERRORS.offer429);
    if (offerResponse.status !== 200) throw new Error(PAIR_ERRORS.offer404);
    const offer = await offerResponse.json();

    const keys = await rc.makePairKeys();
    const answer = await requestJson(`/rc/pair/${code}/answer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ devPub: keys.publicKey, devName: name }),
    });
    if (answer.status === 409) throw new Error(PAIR_ERRORS.answer409);
    if (answer.status !== 201) throw new Error(PAIR_ERRORS.offer404);
    const { left = PAIR_LIMIT_MS } = await answer.json().catch(() => ({}));

    const check = await rc.pairCheck(offer.pcPub, keys.publicKey);
    const tick = showCheck(offer.name, check, run);
    const done = await waitForPc(code, run, tick, Date.now() + left);
    if (!done) return;

    let info;
    try {
      info = await rc.open(await rc.pairKey(keys.privateKey, offer.pcPub, code), done.box);
    } catch {
      throw new Error(PAIR_ERRORS.box);
    }
    finishPair({
      room: info.room || done.room,
      dev: info.dev,
      key: info.key,
      token: info.token,
      pc: info.pc || offer.name || "PC",
      name,
    });
  } catch (error) {
    if (run.cancelled) return;
    showPairScreen(error.message, code);
  }
}

/** deadline: 중계가 이 번호를 지우는 때. 기기 화면의 남은 시간도 이것으로 센다 */
async function waitForPc(code, run, tick, deadline) {
  tick(deadline - Date.now());
  while (Date.now() < deadline) {
    await wait(PAIR_POLL_MS);
    if (run.cancelled) return null;
    tick(deadline - Date.now());
    let response;
    try {
      response = await fetch(`/rc/pair/${code}/done`, { cache: "no-store" });
    } catch {
      // 잠깐 끊긴 망은 다음 차례에 다시 본다
      continue;
    }
    if (response.status === 200) return response.json();
    if (response.status !== 204) throw new Error(PAIR_ERRORS.denied);
  }
  throw new Error(PAIR_ERRORS.timeout);
}

function finishPair(saved) {
  localStorage.setItem(STORE_KEY, JSON.stringify(saved));
  if (!pushOn()) localStorage.setItem(HINT_KEY, "show");
  state.saved = saved;
  state.freshRetries = 1;
  start();
}

function forgetDevice(message) {
  localStorage.removeItem(STORE_KEY);
  localStorage.removeItem(HINT_KEY);
  localStorage.removeItem(PUSH_KEY);
  pushRegistration()
    .then((registration) => registration?.pushManager.getSubscription())
    .then((subscription) => subscription?.unsubscribe())
    .catch(() => {});
  state.saved = null;
  state.list = null;
  state.chats.clear();
  state.pending.clear();
  state.outbox = [];
  state.openKey = null;
  state.pcOn = null;
  showPairScreen(message);
}

/* ── 중계 연결 ── */

async function start() {
  try {
    state.deviceKey = await rc.importDeviceKey(state.saved.key);
  } catch {
    forgetDevice("저장된 연결 정보가 손상되어 다시 연결해야 합니다.");
    return;
  }
  buildShell();
  renderList();
  renderChatPane();
  connect();
}

function connect() {
  clearTimeout(state.retryTimer);
  closeSocket();
  const { room, dev, token } = state.saved;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  const socket = new WebSocket(
    `${scheme}://${location.host}/rc/ws?room=${encodeURIComponent(room)}`,
  );
  state.socket = socket;
  setLink("connecting");

  socket.addEventListener("open", () => {
    socket.send(JSON.stringify({ t: "hello", role: "dev", dev, token }));
  });
  socket.addEventListener("message", (event) => {
    if (socket !== state.socket) return;
    state.frames = state.frames
      .then(() => onFrame(event.data))
      .catch((error) => remember(`frame: ${error.message}`));
  });
  socket.addEventListener("close", (event) => {
    if (socket === state.socket) onClosed(event.code);
  });
}

function closeSocket() {
  const socket = state.socket;
  state.socket = null;
  state.authed = false;
  if (socket && socket.readyState <= WebSocket.OPEN) socket.close(1000);
}

function stopConnection() {
  clearTimeout(state.retryTimer);
  closeSocket();
  state.link = "off";
}

function onClosed(code) {
  state.socket = null;
  state.authed = false;
  if (code === 4003 && state.freshRetries > 0) {
    state.freshRetries -= 1;
    retryIn(2);
    return;
  }
  if (code === 4003) {
    forgetDevice(
      "이 기기의 연결 정보가 PC와 일치하지 않습니다. PC에서 새 페어링 코드를 발급해 다시 연결해야 합니다.",
    );
    return;
  }
  if (code === 4004) {
    forgetDevice("PC에서 이 기기의 연결을 해제했습니다. 계속 사용하려면 다시 연결해야 합니다.");
    return;
  }
  if (code === 4000) {
    setLink("replaced");
    return;
  }
  if (code === 4029) {
    retryIn(LOCK_WAIT_SECONDS, "locked");
    return;
  }
  const seconds = RETRY_SECONDS[Math.min(state.retryCount, RETRY_SECONDS.length - 1)];
  state.retryCount += 1;
  retryIn(seconds);
}

function retryIn(seconds, link = "waiting") {
  state.retryAt = Date.now() + seconds * 1000;
  state.retryTimer = setTimeout(connect, seconds * 1000);
  setLink(link);
}

function reconnectNow() {
  if (!state.saved || !["waiting", "replaced"].includes(state.link)) return;
  state.retryCount = 0;
  connect();
}

function setLink(link) {
  state.link = link;
  if (!view.band) return;
  renderBand();
  updateChat();
}

async function onFrame(raw) {
  const frame = JSON.parse(raw);
  switch (frame.t) {
    case "ok":
      state.authed = true;
      state.retryCount = 0;
      state.freshRetries = 0;
      setLink("open");
      sendVisibility();
      syncPush().catch((error) => remember(`push: ${error.message}`));
      greetPc();
      flushOutbox();
      return;
    case "pc": {
      const cameBack = frame.on && state.pcOn === false;
      state.pcOn = frame.on;
      // 닫힌 PC에서는 아무 세션도 일하지 않는다
      if (!frame.on) {
        for (const chat of state.chats.values()) if (chat.status === "working") chat.status = "idle";
      }
      // 다시 켜진 PC는 이 기기가 무엇을 열어 두었는지 모른다
      if (cameBack) greetPc();
      renderAll();
      return;
    }
    case "snap": {
      const message = await rc.open(state.deviceKey, frame.d);
      if (message?.t === "list") applyList(message, true);
      return;
    }
    case "msg":
      onMessage(await rc.open(state.deviceKey, frame.d));
      return;
    case "err":
      remember(frame.why);
  }
}

function greetPc() {
  upload({ t: "hello", name: state.saved.name });
  if (state.openKey) upload({ t: "open", key: state.openKey });
}

function upload(message) {
  state.uploads = state.uploads
    .then(async () => {
      if (!state.authed) {
        if (QUEUEABLE.has(message.t)) state.outbox.push(message);
        return;
      }
      const sealed = await rc.seal(state.deviceKey, message);
      const socket = state.socket;
      if (state.authed && socket?.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ t: "up", d: sealed }));
      } else if (QUEUEABLE.has(message.t)) {
        state.outbox.push(message);
      }
    })
    .catch((error) => remember(`upload: ${error.message}`));
}

function flushOutbox() {
  const waiting = state.outbox;
  state.outbox = [];
  for (const message of waiting) upload(message);
}

/* ── PC가 보낸 말 ── */

function onMessage(message) {
  switch (message?.t) {
    case "list":
      applyList(message, false);
      return;
    case "chat":
      applyChat(message);
      return;
    case "ok":
      settle(message.ref, null, message);
      return;
    case "fail":
      settle(message.ref, message.why || "원인 확인 불가", message);
  }
}

function applyList(list, stale) {
  // 중계 서버에 남은 지난 모습: PC가 닫혔으니 「작업 중」은 이미 끝난 일이다
  if (stale) {
    list = {
      ...list,
      sessions: list.sessions.map((session) =>
        session.state === "working" ? { ...session, state: "idle" } : session,
      ),
    };
  }
  // PC가 막 켜져 기록을 다 읽기 전이면 앞 목록을 지우지 않고, 지금 열린 세션만 덧붙인다
  const previous = state.list?.sessions || [];
  state.reading = list.ready === false;
  if (state.reading && previous.length) {
    const fresh = new Map(list.sessions.map((session) => [session.key, session]));
    const kept = previous.filter((session) => !fresh.has(session.key));
    list = { ...list, sessions: [...list.sessions, ...kept] };
  }
  state.list = list;
  state.stale = stale;
  renderList();
  updateChat();
  if (state.wantWaiting) openFirstWaiting();
}

/** 알림을 눌러 들어오면 응답 대기 세션 하나를 바로 연다 */
function openFirstWaiting() {
  const waiting = (state.list?.sessions || []).find((session) => session.state === "mine");
  state.wantWaiting = !state.list;
  if (waiting) openChat(waiting.key);
}

function applyChat(chat) {
  state.chats.set(chat.key, chat);
  for (const [ref, job] of state.pending) {
    if (job.key === chat.key && job.status === "sent") state.pending.delete(ref);
  }
  if (chat.key === state.openKey) updateChat();
}

function settle(ref, why, message) {
  const job = state.pending.get(ref);
  if (!job) return;
  if (job.kind === "set") {
    state.pending.delete(ref);
    state.optionNote = why ? `변경 실패 — ${why}` : "";
    updateChat();
    return;
  }
  if (job.kind === "new") {
    state.pending.delete(ref);
    state.listNote = why ? `새 대화 열기 실패 — ${why}` : "";
    renderList();
    if (!why && message.key) openChat(message.key);
    return;
  }
  if (job.kind === "queue") {
    state.pending.delete(ref);
    state.optionNote = why ? `대기 메시지 처리 실패 — ${why}` : "";
    updateChat();
    return;
  }
  if (job.kind === "text") {
    state.pending.delete(ref);
    why ? job.fail(Object.assign(new Error(why), { why })) : job.done(message.text);
    return;
  }
  job.status = why ? "failed" : "sent";
  job.why = why;
  updateChat();
}

function jobText(job) {
  if (job.status === "failed") return `전송 실패 — ${job.why}`;
  if (job.status === "sent") return "전송됨";
  if (!state.authed) return "연결 후 전송";
  if (state.pcOn === false) return "PC가 켜지면 전송";
  return "전송 중…";
}

const findJob = (test) => [...state.pending.values()].reverse().find(test);

/* ── 기기가 보내는 일 ── */

function startJob(job, message) {
  const ref = rc.randomId(8);
  state.pending.set(ref, { ...job, status: "sending" });
  upload({ ...message, ref });
  return ref;
}

function setOption(key, name, value) {
  startJob({ kind: "set", key }, { t: "set", key, name, value });
}

/* ── 「/」 명령 목록과 모델·effort·권한 모드 고르기 ── */

const COMMAND_ROWS = 8;

function commandMatches(agent, text) {
  const head = text.match(/^([/$])([^\s]*)$/);
  if (!head) return [];
  const [, mark, typed] = head;
  const lower = typed.toLowerCase();
  return (state.list?.commands?.[agent] || [])
    .filter((command) => (mark === "$" ? command.skill : true))
    .filter((command) => command.name.toLowerCase().includes(lower))
    .sort((a, b) => a.name.toLowerCase().indexOf(lower) - b.name.toLowerCase().indexOf(lower));
}

function paintCommands(chatView) {
  const agent = state.chats.get(chatView.key)?.agent;
  const matches = commandMatches(agent, chatView.textarea.value);
  chatView.commands.hidden = !matches.length;
  chatView.commands.replaceChildren(
    ...matches.slice(0, COMMAND_ROWS).map((command) =>
      h(
        "button.cmd",
        {
          type: "button",
          onclick: () => {
            const mark = agent === "codex" && command.skill ? "$" : "/";
            chatView.textarea.value = `${mark}${command.name} `;
            state.drafts.set(chatView.key, chatView.textarea.value);
            chatView.commands.hidden = true;
            chatView.textarea.focus();
          },
        },
        [h("strong", {}, `/${command.name}`), h("span", {}, command.note)],
      ),
    ),
    matches.length > COMMAND_ROWS ? h("p.cmd-more", {}, `${matches.length}개 중 ${COMMAND_ROWS}개 표시 — 추가 입력으로 검색 범위 축소`) : null,
  );
}

/** 옛 PC(C.07 이전)는 고를 거리를 보내지 않는다 — 그때는 줄을 비운다 */
function paintOptions(chatView, chat) {
  const options = chat?.options;
  const signature = JSON.stringify(options || null);
  if (signature === chatView.optionSignature) return;
  chatView.optionSignature = signature;
  if (!options) return chatView.options.replaceChildren();
  const select = (name, title, list, value) =>
    h(
      "select.option",
      { "aria-label": title, title, onchange: (event) => setOption(chatView.key, name, event.target.value) },
      list.map((entry) => h("option", { value: entry.value, selected: entry.value === value }, entry.label)),
    );
  chatView.options.replaceChildren(
    ...[
      select("model", "모델", options.models, options.model),
      options.efforts.length
        ? select(
            "effort",
            "effort(추론 강도)",
            [{ value: "", label: "effort 기본" }, ...options.efforts.map((value) => ({ value, label: `effort ${value}` }))],
            options.effort,
          )
        : null,
      options.modes.length ? select("mode", "권한 모드", options.modes, options.mode) : null,
    ].filter(Boolean),
  );
}

function sendText(key, text) {
  startJob({ kind: "send", key, text }, { t: "send", key, text });
  updateChat();
  const scroller = view.chat?.scroller;
  if (scroller) scroller.scrollTop = scroller.scrollHeight;
}

function answerCard(key, card, choice) {
  startJob(
    { kind: "answer", key, card: String(card.id) },
    { t: "answer", key, card: card.id, choice },
  );
  updateChat();
}

/** 대기 메시지를 바로 보내거나(now) 지운다(drop) */
function queueAct(key, id, act) {
  startJob({ kind: "queue", key, id }, { t: "queue", key, id, act });
  updateChat();
}

/** 길어서 잘라 받은 메시지는 복사할 때 PC에서 전체를 받는다 */
const wholeText = (key, item) =>
  item.cut
    ? new Promise((done, fail) => {
        if (!state.authed || state.pcOn === false) {
          fail(Object.assign(new Error("offline"), { why: "PC와 연결되면 복사 가능" }));
          return;
        }
        startJob({ kind: "text", key, done, fail }, { t: "text", key, id: item.id });
      })
    : item.text;

function stopChat(key) {
  startJob({ kind: "stop", key }, { t: "stop", key });
  updateChat();
}

function sendLogin(key, code) {
  const message = code ? { t: "login", key, code } : { t: "login", key };
  startJob({ kind: "login", key }, message);
  updateChat();
}

/** 새 대화: 에이전트를 고르면 폴더를 고른다(PC가 보낸 최근 폴더). 폴더 목록을 모르는 옛 PC는 PC가 정한다 */
function pickAgent(agent) {
  const folders = state.list?.folders || [];
  if (folders.length > 1) {
    state.newMenu = { agent };
    renderList();
    return;
  }
  newChat(agent, folders[0]);
}

function newChat(agent, cwd) {
  const message = cwd ? { t: "new", agent, cwd } : { t: "new", agent };
  startJob({ kind: "new", agent }, message);
  state.newMenu = false;
  state.listNote =
    state.pcOn === false
      ? `PC가 켜지면 ${AGENT_NAMES[agent]} 새 대화 시작`
      : `${AGENT_NAMES[agent]} 새 대화를 여는 중…`;
  renderList();
}

/* ── 화면 뼈대 ── */

function buildShell() {
  view.band = h("div.band", { role: "status" });
  view.listPane = h("section.list-pane", { "aria-label": "세션 목록" });
  view.chatPane = h("section.chat-pane", { "aria-label": "대화" });
  view.sheet = h("div.sheet-layer", { hidden: true });
  view.app = h("div.app", {}, [
    view.band,
    h("div.panes", {}, [view.listPane, view.chatPane]),
    view.sheet,
  ]);
  view.root.replaceChildren(view.app);
  renderBand();
}

function renderAll() {
  renderBand();
  renderList();
  updateChat();
}

function bandContent() {
  if (state.link === "replaced") {
    return [
      h("strong", {}, "다른 창에서 연결되어 이 창의 연결 중지됨"),
      h("button.band-button", { type: "button", onclick: reconnectNow }, "여기서 다시 연결"),
    ];
  }
  const seconds = Math.max(0, Math.ceil((state.retryAt - Date.now()) / 1000));
  if (state.link === "locked") {
    return [
      h("strong", {}, "연결 시도 횟수 초과로 일시 제한됨"),
      h("span", {}, `${seconds}초 뒤 다시 연결`),
    ];
  }
  if (state.link === "waiting") {
    return [
      h("strong", {}, "연결 끊김"),
      h("span", {}, seconds ? `${seconds}초 뒤 다시 연결` : "다시 연결 중…"),
      h("button.band-button", { type: "button", onclick: reconnectNow }, "지금 다시 연결"),
    ];
  }
  if (state.authed && state.pcOn === false) {
    const at = state.list?.at;
    return [
      h("strong", {}, "PC의 코단스 종료됨"),
      h("span", {}, at ? `마지막 동기화 ${timeAgo(at)} · 보낸 메시지는 코단스가 실행되면 전송됩니다` : "보낸 메시지는 코단스가 실행되면 전송됩니다"),
    ];
  }
  if (localStorage.getItem(HINT_KEY) === "show" && !pushOn()) {
    const hideHint = () => {
      localStorage.removeItem(HINT_KEY);
      renderBand();
    };
    return [
      h("strong", {}, "응답 대기 알림 사용"),
      h("span", {}, installHint()),
      h(
        "button.band-button",
        {
          type: "button",
          onclick: async () => {
            const why = await enablePush().catch((error) => error.message);
            if (why) alert(why);
            hideHint();
          },
        },
        "알림 켜기",
      ),
      h("button.band-button", { type: "button", onclick: hideHint }, "닫기"),
    ];
  }
  return null;
}

/* ── 응답 대기 알림(웹 푸시) ── */

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
const standalone = () =>
  matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const pushSupported = () =>
  "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
const pushOn = () =>
  localStorage.getItem(PUSH_KEY) === "on" && pushSupported() && Notification.permission === "granted";

/** 아이폰은 홈 화면에 추가한 원격 화면에서만 알림을 받는다 */
function installHint() {
  if (isIos() && !standalone()) return "아이폰은 공유 → 「홈 화면에 추가」로 만든 아이콘에서 설정 가능";
  if (!standalone()) return "홈 화면에 추가하면 앱처럼 사용 가능";
  return "";
}

/** 중계 서버 설정 프레임(암호화하지 않는 연결 정보): 보는 중인지·알림 주소 */
function sendRaw(frame) {
  const socket = state.socket;
  if (state.authed && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
}

function sendVisibility() {
  sendRaw({ t: "vis", hidden: document.visibilityState === "hidden" });
}

async function pushRegistration() {
  if (!pushSupported()) return null;
  return navigator.serviceWorker.register("/rc/sw.js", { scope: "/rc/" });
}

function keyBytes(base64url) {
  const text = atob(base64url.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(text, (char) => char.charCodeAt(0));
}

/** 다시 붙을 때마다 알림 주소를 중계 서버에 다시 알린다(브라우저가 주소를 바꿀 수 있다) */
async function syncPush() {
  if (!pushOn()) return;
  const registration = await pushRegistration();
  const subscription = await registration.pushManager.getSubscription();
  if (subscription) sendRaw({ t: "push-sub", sub: subscription.toJSON() });
}

/** 알림을 켠다. 못 켜면 그 까닭을 돌려준다 */
async function enablePush() {
  if (!pushSupported()) {
    return isIos() && !standalone()
      ? "아이폰은 공유 → 「홈 화면에 추가」로 만든 아이콘에서 열어야 알림을 켤 수 있습니다"
      : "알림을 지원하지 않는 브라우저";
  }
  const response = await requestJson("/rc/push-key");
  const { key } = await response.json();
  if (!key) return "서버가 PC 코단스와 연결되지 않아 알림 키 없음";
  if ((await Notification.requestPermission()) !== "granted") {
    return "알림 허용 안 됨 — 브라우저의 사이트 설정에서 변경 가능";
  }
  const registration = await pushRegistration();
  await navigator.serviceWorker.ready;
  const subscription = await registration.pushManager
    .subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) })
    .catch(() => null);
  if (!subscription) {
    return "브라우저에서 알림 등록 차단됨 — 크롬·삼성 인터넷 또는 홈 화면에 추가한 아이콘에서 다시 시도 필요";
  }
  localStorage.setItem(PUSH_KEY, "on");
  sendRaw({ t: "push-sub", sub: subscription.toJSON() });
  return "";
}

async function disablePush() {
  const registration = await pushRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  await subscription?.unsubscribe();
  localStorage.removeItem(PUSH_KEY);
  sendRaw({ t: "push-sub", sub: null });
}

function renderBand() {
  const content = bandContent();
  view.band.hidden = !content;
  view.band.replaceChildren(...(content || []));
}

/* ── 세션 목록 ── */

function arrange(sessions) {
  const byKey = new Map(sessions.map((session) => [session.key, session]));
  const children = new Map();
  const top = [];
  for (const session of sessions) {
    const parent = session.parent && byKey.get(session.parent);
    // 내 차례인 맡긴 일은 접어 두면 놓치므로 위로 올린다
    if (parent && parent !== session && session.state !== "mine") {
      if (!children.has(parent.key)) children.set(parent.key, []);
      children.get(parent.key).push(session);
    } else {
      top.push(session);
    }
  }
  const newestFirst = (a, b) => toMs(b.last) - toMs(a.last);
  top.sort(newestFirst);
  for (const list of children.values()) list.sort(newestFirst);
  return { byKey, children, top };
}

function sessionRow(session, tree, depth = 0) {
  const kids = tree.children.get(session.key) || [];
  const expanded = state.expanded.has(session.key);
  const parent = depth === 0 && session.parent ? tree.byKey.get(session.parent) : null;
  const meta = [
    AGENT_NAMES[session.agent] || session.agent,
    depth > 0 && session.state === "working" ? "작업 중" : null,
    timeAgo(session.last),
    parent ? `「${parent.title || "대화"}」의 서브에이전트` : folderName(session.cwd),
    session.held ? `${session.held}에도 열림` : null,
  ].filter(Boolean);
  const classes = [
    "row",
    session.key === state.openKey ? "selected" : "",
    session.state === "mine" ? "mine" : "",
  ].filter(Boolean);

  return h("li", {}, [
    h(`button.${classes.join(".")}`, { type: "button", onclick: () => openChat(session.key) }, [
      h("span.row-title", {}, session.title || "제목 없는 대화"),
      h("span.row-meta", {}, meta.join(" · ")),
    ]),
    kids.length
      ? h(
          "button.kids-toggle",
          {
            type: "button",
            "aria-expanded": String(expanded),
            onclick: () => {
              expanded ? state.expanded.delete(session.key) : state.expanded.add(session.key);
              renderList();
            },
          },
          `${expanded ? "▾" : "▸"} 서브에이전트 ${kids.length}`,
        )
      : null,
    kids.length && expanded
      ? h(
          "ul.kids",
          {},
          kids.map((kid) => sessionRow(kid, tree, depth + 1)),
        )
      : null,
  ]);
}

function listBody() {
  if (!state.list) {
    let text = "PC 연결 중…";
    if (state.authed && state.pcOn) text = "PC에서 목록 불러오는 중…";
    if (state.authed && state.pcOn === false) {
      text = "PC가 꺼져 있고 저장된 마지막 상태가 없습니다. PC에서 코단스 실행이 필요합니다.";
    }
    return [h("p.empty", {}, text)];
  }
  const sessions = state.list.sessions || [];
  const reading = state.reading ? h("p.empty.reading", {}, "PC에서 기록을 읽는 중이며, 완료되면 목록이 자동으로 갱신됩니다.") : null;
  if (!sessions.length) return [reading || h("p.empty", {}, "PC에 세션이 없습니다.")];

  const tree = arrange(sessions);
  const groups = GROUPS.map((group) => {
    const rows = tree.top.filter((session) => (session.state || "rest") === group.state);
    if (!rows.length) return null;
    return h(`div.group.group-${group.state}`, {}, [
      h("h2.group-title", {}, [group.title, h("span.count", {}, String(rows.length))]),
      h(
        "ul.rows",
        {},
        rows.map((session) => sessionRow(session, tree)),
      ),
    ]);
  });
  return [reading, ...groups];
}

function renderList() {
  if (!view.listPane) return;
  const pcName = state.list?.pc || state.saved?.pc || "PC";
  const folderName = (path) => path.split(/[\\/]/).filter(Boolean).pop() || path;
  let newMenu = null;
  if (state.newMenu?.agent) {
    const { agent } = state.newMenu;
    newMenu = h("div.new-menu.folders", {}, [
      h("span", {}, `${AGENT_NAMES[agent]} — 작업 폴더 선택`),
      ...(state.list?.folders || []).map((path) =>
        h("button.plain.folder", { type: "button", title: path, onclick: () => newChat(agent, path) }, [
          h("strong", {}, folderName(path)),
          h("small", {}, path),
        ]),
      ),
    ]);
  } else if (state.newMenu) {
    newMenu = h("div.new-menu", {}, [
      h("span", {}, "에이전트 선택"),
      ...Object.entries(AGENT_NAMES).map(([agent, label]) =>
        h("button.plain", { type: "button", onclick: () => pickAgent(agent) }, label),
      ),
    ]);
  }

  const parts = [
    h(`header.list-head${embedded ? ".compact" : ""}`, {}, [
      h("div.list-title", {}, embedded ? h("h1", {}, pcName) : [h("h1", {}, "세션"), h("p", {}, pcName)]),
      h("div.head-actions", {}, [
        h(
          "button.plain",
          {
            type: "button",
            "aria-expanded": String(Boolean(state.newMenu)),
            onclick: () => {
              state.newMenu = !state.newMenu;
              renderList();
            },
          },
          "새 대화",
        ),
        h("button.plain", { type: "button", onclick: openSettings }, "설정"),
      ]),
    ]),
    newMenu,
    state.listNote ? h("p.list-note", { role: "status" }, state.listNote) : null,
    h("div.list-body", {}, listBody()),
  ];
  view.listPane.replaceChildren(...parts.filter(Boolean));
  tellApp("list");
}

/* ── 대화 ── */

function openChat(key) {
  if (state.openKey === key) return;
  if (state.openKey) upload({ t: "close", key: state.openKey });
  state.openKey = key;
  upload({ t: "open", key });
  if (!history.state?.chat) history.pushState({ chat: true }, "");
  view.app.classList.add("chat-open");
  renderChatPane();
  renderList();
}

function closeChat() {
  if (!state.openKey) return;
  upload({ t: "close", key: state.openKey });
  state.openKey = null;
  view.app.classList.remove("chat-open");
  renderChatPane();
  renderList();
}

function fitTextarea(textarea) {
  textarea.style.height = "auto";
  textarea.style.height = `${Math.min(textarea.scrollHeight, window.innerHeight * 0.4)}px`;
}

function renderChatPane() {
  if (!view.chatPane) return;
  const key = state.openKey;
  if (!key) {
    view.chat = null;
    view.chatPane.replaceChildren(h("p.empty.chat-empty", {}, "왼쪽 목록에서 대화를 선택하면 내용이 표시됩니다."));
    return;
  }

  const textarea = h("textarea.composer-input", {
    rows: "1",
    placeholder: "메시지 입력",
    enterkeyhint: "enter",
    "aria-label": "메시지 입력",
    value: state.drafts.get(key) || "",
    oninput: () => {
      state.drafts.set(key, textarea.value);
      fitTextarea(textarea);
      paintCommands(chatView);
    },
  });
  const submit = () => {
    const text = textarea.value.trim();
    if (!text) return;
    textarea.value = "";
    state.drafts.delete(key);
    fitTextarea(textarea);
    sendText(key, text);
  };

  const chatView = {
    key,
    title: h("h2.chat-title"),
    status: h("p.chat-status"),
    scroller: h("div.chat-scroll"),
    log: h("div.log"),
    pending: h("div.pending"),
    queue: h("div.queue", { hidden: true }),
    messages: new Map(),
    login: h("div.login-slot"),
    cards: h("div.cards"),
    working: h("div.working-line"),
    held: h("p.held-note"),
    commands: h("div.cmd-menu", { hidden: true }),
    options: h("div.options"),
    optionNote: h("p.held-note"),
    optionSignature: "",
    textarea,
    loginSignature: "",
    loginNote: null,
    cardNodes: new Map(),
    firstPaint: true,
  };
  chatView.scroller.append(
    h("div.chat-column", {}, [chatView.log, chatView.pending, chatView.login, chatView.cards]),
  );
  view.chat = chatView;

  view.chatPane.replaceChildren(
    h("header.chat-head", {}, [
      h(
        "button.back",
        { type: "button", "aria-label": "목록으로", onclick: () => history.back() },
        "‹",
      ),
      h("div.chat-heading", {}, [chatView.title, chatView.status]),
    ]),
    chatView.scroller,
    h("footer.composer", {}, [
      chatView.working,
      chatView.queue,
      chatView.held,
      chatView.optionNote,
      chatView.commands,
      h("div.composer-row", {}, [
        textarea,
        h("button.primary.send", { type: "button", onclick: submit }, "보내기"),
      ]),
      h("div.composer-tools", {}, [
        h(
          "button.plain.slash",
          {
            type: "button",
            "aria-label": "명령",
            title: "명령 — 스킬·/compact 등",
            onclick: () => {
              textarea.value = "/";
              state.drafts.set(key, "/");
              textarea.focus();
              paintCommands(chatView);
            },
          },
          "/",
        ),
        chatView.options,
      ]),
    ]),
  );
  fitTextarea(textarea);
  updateChat();
}

function statusLine(chat, session) {
  const parts = [AGENT_NAMES[chat?.agent || session?.agent]];
  if (chat) parts.push(STATUS_TEXT[chat.status] || chat.status);
  if (chat?.model) parts.push(chat.model);
  return parts.filter(Boolean).join(" · ");
}

function emptyChatText() {
  if (!state.authed) return "연결되면 대화를 불러옵니다.";
  if (state.pcOn === false)
    return "PC가 꺼져 있어 대화를 불러올 수 없습니다. 보낸 메시지는 PC가 켜지면 전송됩니다.";
  return "대화를 불러오는 중…";
}

function updateChat() {
  const chatView = view.chat;
  if (!chatView) return;
  const key = chatView.key;
  const chat = state.chats.get(key);
  const session = state.list?.sessions?.find((entry) => entry.key === key);
  chatView.title.textContent = chat?.title || session?.title || "대화";
  chatView.status.textContent = statusLine(chat, session);

  const scroller = chatView.scroller;
  const nearBottom =
    scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < NEAR_BOTTOM_PX;
  placeNodes(chatView.log, chat ? logNodes(chatView, chat) : [h("p.empty", {}, emptyChatText())]);
  renderQueue(chatView, chat);
  chatView.pending.replaceChildren(...pendingNodes(key));
  renderLogin(chatView, chat);
  renderCards(chatView, chat);
  renderWorking(chatView, chat);
  // 다른 앱에도 열린 세션은 막지 않는다 — PC가 보내기 전에 그쪽 말을 다시 읽어 온다
  const holder = chat?.held || "";
  chatView.held.textContent = holder ? `이 세션은 ${holder}에도 열려 있습니다. 여기서 보낸 메시지는 해당 앱에서 세션을 다시 열어야 표시됩니다.` : "";
  chatView.held.hidden = !holder;
  chatView.optionNote.textContent = state.optionNote || "";
  chatView.optionNote.hidden = !state.optionNote;
  paintOptions(chatView, chat);
  if (nearBottom || chatView.firstPaint) scroller.scrollTop = scroller.scrollHeight;
  if (chat) chatView.firstPaint = false;
}

/** 그대로인 노드는 건드리지 않는다. 새 내용이 와도 글자 선택이 풀리지 않는다 */
function placeNodes(host, nodes) {
  nodes.forEach((node, index) => {
    if (host.children[index] !== node) host.insertBefore(node, host.children[index] || null);
  });
  while (host.children.length > nodes.length) host.lastElementChild.remove();
}

/** 내용이 같은 메시지는 앞서 만든 노드를 다시 쓴다 */
function keptMessage(chatView, item, index, used) {
  const id = item.id ?? `#${index}`;
  const mark = JSON.stringify(item);
  let kept = chatView.messages.get(id);
  if (kept?.mark !== mark) {
    kept = { mark, node: messageNode(chatView.key, item) };
    chatView.messages.set(id, kept);
  }
  used.add(id);
  return kept.node;
}

function renderQueue(chatView, chat) {
  const queue = chat?.queue || [];
  const busy = new Set(
    [...state.pending.values()].filter((job) => job.kind === "queue").map((job) => job.id),
  );
  const mark = JSON.stringify([queue, [...busy]]);
  if (mark === chatView.queueMark) return;
  chatView.queueMark = mark;
  chatView.queue.hidden = !queue.length;
  chatView.queue.replaceChildren(
    h("p.queue-head", {}, `대기 메시지 ${queue.length} · 작업이 끝나면 순서대로 전송`),
    ...queue.map((item) =>
      h("div.queue-row", {}, [
        h("span.queue-text", {}, item.text),
        h(
          "button.plain.small",
          {
            type: "button",
            disabled: busy.has(item.id),
            onclick: () => queueAct(chatView.key, item.id, "now"),
          },
          "바로 보내기",
        ),
        h(
          "button.plain.small",
          {
            type: "button",
            disabled: busy.has(item.id),
            onclick: () => queueAct(chatView.key, item.id, "drop"),
          },
          "삭제",
        ),
      ]),
    ),
  );
}

/** 이어진 단계(도구 쓰기)는 「한 일 N단계」 한 줄로 접는다 */
function logNodes(chatView, chat) {
  const nodes = [];
  const used = new Set();
  let steps = [];
  const flush = (index) => {
    if (!steps.length) return;
    const id = `${chat.key}#${index}`;
    const isOpen = state.stepsOpen.has(id);
    const failed = steps.filter((step) => step.failed).length;
    nodes.push(
      h("div.steps", {}, [
        h(
          "button.steps-head",
          {
            type: "button",
            "aria-expanded": String(isOpen),
            onclick: () => {
              isOpen ? state.stepsOpen.delete(id) : state.stepsOpen.add(id);
              updateChat();
            },
          },
          [
            h("span.steps-count", {}, `${isOpen ? "▾" : "▸"} 작업 내역 ${steps.length}단계`),
            failed ? h("span.steps-fail", {}, ` · 실패 ${failed}`) : null,
            isOpen ? null : h("span.steps-last", {}, steps[steps.length - 1].text),
          ],
        ),
        isOpen
          ? h(
              "ol.steps-list",
              {},
              steps.map((step) => h(`li${step.failed ? ".failed" : ""}`, {}, step.text)),
            )
          : null,
      ]),
    );
    steps = [];
  };
  (chat.items || []).forEach((item, index) => {
    if (item.role === "step") {
      steps.push(item);
      return;
    }
    flush(index);
    nodes.push(keptMessage(chatView, item, index, used));
  });
  flush(chat.items?.length || 0);
  for (const id of chatView.messages.keys()) if (!used.has(id)) chatView.messages.delete(id);
  return nodes;
}

function messageNode(key, item) {
  if (item.role === "me") {
    const meta = [
      item.by ? `${item.by}에서 전송` : null,
      item.files?.length ? `첨부 ${item.files.length}개` : null,
      item.quotes ? `전달된 메시지 ${item.quotes}건` : null,
      clockTime(item.time),
    ].filter(Boolean);
    return h("div.me-row", {}, [
      h(`div.me${item.old ? ".old" : ""}`, {}, [
        h("p.me-text", {}, item.text),
        h("p.me-meta", {}, [meta.join(" · "), copyButton("메시지 복사", () => wholeText(key, item))]),
      ]),
    ]);
  }
  if (item.role === "note") return h("p.note", {}, item.text);
  if (item.role === "picture") {
    return h("p.note", {}, `이미지 ${item.pictures || 1}장 · PC에서 열람`);
  }
  const classes = [
    "agent",
    item.streaming ? "streaming" : "",
    item.old ? "old" : "",
    item.comment ? "comment" : "",
    item.last ? "last" : "",
  ];
  return h(`div.${classes.filter(Boolean).join(".")}`, {}, [
    ...markdownNodes(item.text || ""),
    item.streaming || item.comment
      ? null
      : h("p.agent-meta", {}, [
          copyButton("메시지 복사", () => wholeText(key, item)),
          clockTime(item.time),
        ]),
  ]);
}

function pendingNodes(key) {
  return [...state.pending.values()]
    .filter((job) => job.kind === "send" && job.key === key)
    .map((job) =>
      h("div.me-row", {}, [
        h(`div.me.pending${job.status === "failed" ? ".failed" : ""}`, {}, [
          h("p.me-text", {}, job.text),
          h("p.me-meta", {}, [
            jobText(job),
            job.status === "failed"
              ? h(
                  "button.inline-button",
                  {
                    type: "button",
                    onclick: () => {
                      for (const [ref, entry] of state.pending) {
                        if (entry === job) state.pending.delete(ref);
                      }
                      sendText(key, job.text);
                    },
                  },
                  "다시 보내기",
                )
              : null,
          ]),
        ]),
      ]),
    );
}

/* ── 허락·질문 카드 ── */

/** 카드는 id로 노드를 이어 써서, 답을 고르는 중에 대화가 새로 와도 고른 것이 지워지지 않게 한다 */
function renderCards(chatView, chat) {
  const cards = chat?.cards || [];
  const ids = new Set(cards.map((card) => String(card.id)));
  for (const [id, node] of chatView.cardNodes) {
    if (ids.has(id)) continue;
    node.remove();
    chatView.cardNodes.delete(id);
  }
  cards.forEach((card, index) => {
    const id = String(card.id);
    let node = chatView.cardNodes.get(id);
    if (!node) {
      node =
        card.kind === "question" ? questionCard(chat.key, card) : permissionCard(chat.key, card);
      chatView.cardNodes.set(id, node);
    }
    node.refresh(chat);
    const current = chatView.cards.children[index];
    if (current !== node) chatView.cards.insertBefore(node, current || null);
  });
}

const cardJob = (key, cardId) =>
  findJob((job) => job.kind === "answer" && job.key === key && job.card === String(cardId));

function permissionCard(key, card) {
  const note = h("p.card-note", { role: "status" });
  const buttons = [
    h("button.accent", { type: "button", onclick: () => answerCard(key, card, "allow") }, "허용"),
    card.always
      ? h(
          "button.plain",
          { type: "button", onclick: () => answerCard(key, card, "always") },
          "이 세션에서 항상 허용",
        )
      : null,
    h("button.plain", { type: "button", onclick: () => answerCard(key, card, "deny") }, "거부"),
  ].filter(Boolean);

  const node = h("section.card.permission", {}, [
    h("p.card-kicker", {}, "허용 요청"),
    h("h3.card-title", {}, card.title || "도구 사용"),
    card.detail ? h("pre.card-detail", {}, card.detail) : null,
    card.reason ? h("p.card-reason", {}, card.reason) : null,
    h("div.card-actions", {}, buttons),
    note,
  ]);
  node.refresh = (chat) => {
    const job = cardJob(key, card.id);
    const allowed = chat.remoteApprove !== false;
    const busy = Boolean(job) && job.status !== "failed";
    for (const button of buttons) button.disabled = !allowed || busy;
    if (!allowed) note.textContent = "이 기기의 명령 허용 꺼짐 — PC의 원격 제어 창에서 변경 가능";
    else note.textContent = job ? jobText(job) : "";
  };
  return node;
}

function questionCard(key, card) {
  const fields = (card.questions || []).map((question, index) => {
    const multi = Boolean(question.multi ?? question.multiSelect);
    const name = `${card.id}-${index}`;
    const inputs = [];
    const options = (question.options || []).map((option) => {
      const input = h("input", { type: multi ? "checkbox" : "radio", name, value: option.label });
      inputs.push(input);
      const detail = option.note ?? option.description;
      return h("label.option", {}, [
        input,
        h("span.option-text", {}, [
          h("span.option-label", {}, option.label),
          detail ? h("span.option-note", {}, detail) : null,
        ]),
      ]);
    });
    const other = h("input.text-field", {
      type: question.secret ? "password" : "text",
      placeholder: options.length ? "직접 입력" : "답변",
      autocomplete: "off",
      "aria-label": "직접 입력",
    });
    const node = h("fieldset.question", {}, [
      question.header ? h("legend.question-head", {}, question.header) : null,
      h("p.question-text", {}, question.text ?? question.question),
      options.length ? h("div.options", {}, options) : null,
      other,
    ]);
    return { id: question.id, inputs, other, node };
  });

  const note = h("p.card-note", { role: "status" });
  const submitButton = h("button.primary", { type: "button" }, "답변 보내기");
  submitButton.addEventListener("click", () => {
    const answers = {};
    for (const field of fields) {
      const chosen = field.inputs.filter((input) => input.checked).map((input) => input.value);
      if (field.other.value.trim()) chosen.push(field.other.value.trim());
      answers[field.id] = chosen.join(", ");
    }
    if (Object.values(answers).some((value) => !value)) {
      note.textContent = "답변하지 않은 질문이 있습니다";
      return;
    }
    answerCard(key, card, answers);
  });

  const node = h("section.card.question-card", {}, [
    h("p.card-kicker", {}, "에이전트 질문"),
    ...fields.map((field) => field.node),
    h("div.card-actions", {}, [submitButton]),
    note,
  ]);
  node.refresh = () => {
    const job = cardJob(key, card.id);
    submitButton.disabled = Boolean(job) && job.status !== "failed";
    if (job) note.textContent = jobText(job);
  };
  return node;
}

/* ── 로그인 ── */

function renderLogin(chatView, chat) {
  const login = chat?.login || null;
  const signature = JSON.stringify(login);
  if (signature !== chatView.loginSignature) {
    chatView.loginSignature = signature;
    const bar = login ? loginBar(chat, login) : null;
    chatView.loginNote = bar?.note || null;
    chatView.login.replaceChildren(...(bar ? [bar.node] : []));
  }
  if (!chatView.loginNote) return;
  const job = findJob((entry) => entry.kind === "login" && entry.key === chatView.key);
  if (job) chatView.loginNote.textContent = jobText(job);
}

function loginBar(chat, login) {
  const key = chat.key;
  const site = LOGIN_SITES[chat.agent] || "에이전트";
  const note = h("p.card-note", { role: "status" });
  let body;

  if (login.state === "code") {
    const url = safeUrl(login.url);
    body = [
      h("h3.card-title", {}, `${site} 로그인 코드`),
      h(
        "p",
        {},
        url ? "아래 주소를 열어 이 코드를 입력합니다." : "로그인 화면에 이 코드를 입력합니다.",
      ),
      h("p.login-code", {}, login.code),
      h("div.card-actions", {}, [
        url
          ? h(
              "a.button.primary",
              { href: url, target: "_blank", rel: "noopener noreferrer" },
              "주소 열기",
            )
          : null,
        h(
          "button.plain",
          {
            type: "button",
            onclick: () =>
              navigator.clipboard
                ?.writeText(login.code)
                .then(() => (note.textContent = "코드 복사 완료"))
                .catch(
                  () => (note.textContent = "복사 실패 · 코드를 길게 눌러 복사"),
                ),
          },
          "코드 복사",
        ),
      ]),
    ];
  } else if (login.state === "browser" && safeUrl(login.manualUrl)) {
    const input = h("input.text-field", {
      placeholder: "받은 코드 붙여넣기",
      autocomplete: "off",
      autocapitalize: "off",
      spellcheck: "false",
      "aria-label": "받은 로그인 코드",
    });
    body = [
      h("h3.card-title", {}, `${site} 로그인 필요`),
      h("p", {}, "주소를 열어 로그인한 뒤 발급된 코드를 여기에 붙여넣습니다."),
      h("div.card-actions", {}, [
        h(
          "a.button.plain",
          { href: safeUrl(login.manualUrl), target: "_blank", rel: "noopener noreferrer" },
          "로그인 주소 열기",
        ),
      ]),
      h("div.code-row", {}, [
        input,
        h(
          "button.primary",
          {
            type: "button",
            onclick: () => input.value.trim() && sendLogin(key, input.value.trim()),
          },
          "코드 입력",
        ),
      ]),
    ];
  } else if (login.state === "browser") {
    body = [
      h("h3.card-title", {}, `PC 브라우저에 ${site} 로그인 창 열림`),
      h("p", {}, "PC에서 로그인을 마치면 메시지가 자동으로 전송됩니다."),
      h("div.card-actions", {}, [
        h("button.plain", { type: "button", onclick: () => sendLogin(key) }, "이 기기에서 로그인"),
      ]),
    ];
  } else {
    body = [
      h("h3.card-title", {}, login.message || `${site} 로그인 만료`),
      h(
        "p",
        {},
        chat.agent === "codex"
          ? "이 기기에서 입력할 로그인 코드를 발급합니다."
          : "로그인 주소를 이 기기에서 열고 발급된 코드를 붙여넣습니다.",
      ),
      h("div.card-actions", {}, [
        h("button.primary", { type: "button", onclick: () => sendLogin(key) }, "로그인 시작"),
      ]),
    ];
  }
  return {
    node: h("section.card.login", {}, [h("p.card-kicker", {}, "로그인 필요"), ...body, note]),
    note,
  };
}

/* ── 입력 칸 ── */

function renderWorking(chatView, chat) {
  const key = chatView.key;
  const working = chat?.status === "working" || chat?.status === "starting";
  const stopJob = findJob((job) => job.kind === "stop" && job.key === key);
  let stopText = "중지";
  if (stopJob?.status === "sending" || stopJob?.status === "sent") stopText = "중지하는 중…";
  chatView.working.hidden = !working;
  chatView.working.replaceChildren(
    ...(working
      ? [
          h("span", {}, chat.status === "starting" ? "여는 중" : "작업 중"),
          stopJob?.status === "failed"
            ? h("span.muted", {}, `중지 실패 — ${stopJob.why}`)
            : null,
          h(
            "button.plain.small",
            {
              type: "button",
              disabled: stopText !== "중지",
              onclick: () => stopChat(key),
            },
            stopText,
          ),
        ].filter(Boolean)
      : []),
  );
}

/* ── 설정 ── */

function linkText() {
  if (state.link === "open") {
    return state.pcOn === false ? "내 서버에 연결됨 · PC의 코단스 종료됨" : "PC와 연결됨";
  }
  if (state.link === "connecting") return "연결 중";
  if (state.link === "replaced") return "다른 창에서 연결 중";
  return "다시 연결 중";
}

function openSettings() {
  const close = () => {
    view.sheet.hidden = true;
    view.sheet.replaceChildren();
  };
  view.sheet.replaceChildren(
    h("div.sheet-backdrop", { onclick: close }),
    h("div.sheet", { role: "dialog", "aria-modal": "true", "aria-label": "설정" }, [
      h("h2", {}, "설정"),
      h("dl.facts", {}, [
        h("dt", {}, "연결한 PC"),
        h("dd", {}, state.list?.pc || state.saved.pc),
        h("dt", {}, "이 기기"),
        h("dd", {}, state.saved.name),
        h("dt", {}, "상태"),
        h("dd", {}, linkText()),
        h("dt", {}, "응답 대기 알림"),
        h("dd", {}, [
          pushOn() ? "켜짐 " : "꺼짐 ",
          h(
            "button.plain",
            {
              type: "button",
              onclick: async () => {
                const why = pushOn()
                  ? await disablePush().then(() => "")
                  : await enablePush().catch((error) => error.message);
                if (why) alert(why);
                localStorage.removeItem(HINT_KEY);
                openSettings();
                renderBand();
              },
            },
            pushOn() ? "끄기" : "켜기",
          ),
        ]),
        ...(inPhoneApp
          ? [
              h("dt", {}, "서버 주소"),
              h("dd", {}, [
                `${location.host} `,
                h("button.plain", { type: "button", onclick: () => tellApp("server") }, "변경"),
              ]),
            ]
          : []),
      ]),
      installHint() ? h("p.sheet-note", {}, installHint()) : null,
      h(
        "button.danger",
        {
          type: "button",
          onclick: () => {
            const sure = confirm(
              "이 기기의 페어링을 해제합니다. 다시 사용하려면 PC에서 새 페어링 코드를 발급해야 합니다.",
            );
            if (!sure) return;
            close();
            forgetDevice("이 기기의 페어링 해제 완료");
          },
        },
        "이 기기 페어링 해제",
      ),
      h(
        "p.sheet-note",
        {},
        "이 기기에 저장된 연결 정보를 삭제합니다. PC의 기기 목록에서도 제거하려면 PC에서 해제해야 합니다.",
      ),
      h("button.plain.sheet-close", { type: "button", onclick: close }, "닫기"),
    ]),
  );
  view.sheet.hidden = false;
}

/* ── 초기화 ── */

window.addEventListener("popstate", () => {
  if (!history.state?.chat && state.openKey) closeChat();
});
window.addEventListener("online", reconnectNow);
document.addEventListener("visibilitychange", () => {
  sendVisibility();
  if (document.visibilityState === "visible") reconnectNow();
});
navigator.serviceWorker?.addEventListener("message", (event) => {
  if (event.data?.t === "open-waiting") openFirstWaiting();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && view.sheet && !view.sheet.hidden) {
    view.sheet.hidden = true;
    view.sheet.replaceChildren();
  }
});
setInterval(() => {
  if (view.band && ["waiting", "locked"].includes(state.link)) renderBand();
}, 1000);
setInterval(() => {
  if (view.listPane && state.saved) renderList();
}, 60_000);

const hashCode = location.hash.match(/pair=(\d{6})/)?.[1];
if (location.hash === "#waiting") {
  state.wantWaiting = true;
  history.replaceState(null, "", location.pathname + location.search);
}
if (hashCode) history.replaceState(null, "", location.pathname + location.search);
if (history.state?.chat) history.replaceState(null, "");

if (hashCode || !state.saved) {
  const notice =
    hashCode && state.saved
      ? `현재 「${state.saved.pc}」에 연결되어 있으며, 새로 연결하면 연결 대상이 바뀝니다.`
      : "";
  showPairScreen(notice, hashCode || "");
} else {
  start();
}
