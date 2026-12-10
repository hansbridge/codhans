// 코단스 휴대폰 보관함 화면 — 잠긴 자료를 내려받아 이 휴대폰에서 풀고 보여 준다. 「답한 것으로 표시」만 올린다 (2026-12-10)
// 입장(서버 열쇠 → 400일 쿠키)은 Worker의 /_in 화면이 맡고, 이 화면은 같은 서버(현재 origin)의 /api만 부른다.
import * as vault from "/cloudcrypto.js";
import { mergeDevices, emptyData, cleanSaid, lastSaidBefore, relatedSaid } from "/agentmerge.js";

const app = document.getElementById("app");
const WAITING_DAYS = 14;
const TABS = { questions: "질문", new: "최근 활동", said: "내 말", docs: "문서" };
const TEXT_TYPES = new Set(["md", "markdown", "txt", "csv"]);

let keys = null;
let data = null;
let marks = [];
let tab = "questions";
let query = "";
let limit = 60;
let seenBase = 0;
const openedAt = Date.now();
const opened = new Set();
const deviceId = localStorage.getItem("agents:device") || crypto.randomUUID().slice(0, 8);
localStorage.setItem("agents:device", deviceId);
let ownMarks = JSON.parse(localStorage.getItem("agents:marks") || '{"answered":{},"seen":0}');

/* ── 요소 만들기 ── */

function el(tag, props = {}, children = []) {
  const [name, ...classes] = tag.split(".");
  const node = document.createElement(name);
  if (classes.length) node.className = classes.join(" ");
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value !== undefined && value !== null) node.setAttribute(key, value);
  }
  for (const child of [children].flat(3)) {
    if (child !== null && child !== undefined && child !== false) {
      node.append(child instanceof Node ? child : String(child));
    }
  }
  return node;
}

const plain = (text) => text?.replace(/\*\*|__|`/g, "") || "";
const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
const extOf = (name) => name.split(".").pop().toLowerCase();

function dayDiff(time) {
  const today = new Date().setHours(0, 0, 0, 0);
  return Math.round((today - new Date(time).setHours(0, 0, 0, 0)) / 86_400_000);
}

function clock(time) {
  return new Date(time).toLocaleTimeString("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function shortDate(time) {
  const date = new Date(time);
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function ago(time) {
  const days = dayDiff(time);
  if (days <= 0) return `오늘 ${clock(time)}`;
  if (days === 1) return `어제 ${clock(time)}`;
  return `${days}일째`;
}

function stamp(time) {
  const days = dayDiff(time);
  if (days <= 1) return ago(time);
  const date = new Date(time);
  return `${date.getMonth() + 1}월 ${date.getDate()}일 ${clock(time)}`;
}

/* ── 열쇠 보관(이 휴대폰 안, 꺼낼 수 없는 형태로) ── */

function keyStore(mode, value) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("agents", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("keys");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const store = request.result.transaction("keys", mode).objectStore("keys");
      const action = mode === "readonly" ? store.get("base") : store.put(value, "base");
      action.onsuccess = () => resolve(action.result);
      action.onerror = () => reject(action.error);
    };
  });
}

/* ── 저장소 창구 ── */

async function call(path, { method = "GET", body, raw = false } = {}) {
  const response = await fetch(path, {
    method,
    body,
    headers: keys ? { "x-key": keys.auth } : {},
    credentials: "same-origin",
  });
  if (!response.ok)
    throw Object.assign(new Error(`응답 ${response.status}`), { status: response.status });
  return raw ? new Uint8Array(await response.arrayBuffer()) : response.json();
}

/* ── 잠금 풀기 ── */

function unlockScreen(meta, message = "") {
  const password = el("input", {
    type: "password",
    placeholder: "암호화 비밀번호",
    autocomplete: "current-password",
  });
  const form = el(
    "form",
    { onsubmit: (event) => (event.preventDefault(), tryPassword(meta, password.value)) },
    [password, el("button", {}, "잠금 해제")],
  );
  app.replaceChildren(
    el("section.unlock", {}, [
      el("h1", {}, "에이전트"),
      el("p", {}, "PC에서 정한 암호화 비밀번호를 입력해 주세요. 이 휴대폰은 한 번 잠금 해제하면 기억해요."),
      message ? el("p.warn", {}, message) : null,
      form,
      el(
        "button.textbutton",
        { type: "button", onclick: () => recoverScreen(meta) },
        "비밀번호를 잊었어요 — 복구 키로 잠금 해제",
      ),
    ]),
  );
  password.focus();
}

function recoverScreen(meta, message = "") {
  const recovery = el("input", {
    placeholder: "복구 키 XXXX-XXXX-…",
    autocapitalize: "characters",
  });
  const first = el("input", {
    type: "password",
    placeholder: "새 비밀번호(8자 이상)",
    autocomplete: "new-password",
  });
  const second = el("input", {
    type: "password",
    placeholder: "새 비밀번호 확인",
    autocomplete: "new-password",
  });
  const submit = async (event) => {
    event.preventDefault();
    if (first.value.length < 8 || first.value !== second.value) {
      return recoverScreen(meta, "새 비밀번호는 8자 이상, 두 칸이 같아야 해요");
    }
    try {
      const dk = await vault.unlockWithRecovery(meta, recovery.value);
      await keep(dk);
      await call("/api/meta", {
        method: "PUT",
        body: JSON.stringify(await vault.rewrapPassword(meta, dk, first.value)),
      });
      start();
    } catch {
      recoverScreen(meta, "복구 키가 맞지 않아요");
    }
  };
  app.replaceChildren(
    el("section.unlock", {}, [
      el("h1", {}, "복구 키로 잠금 해제"),
      el(
        "p",
        {},
        "처음 설정할 때 받은 복구 키와 새 비밀번호를 입력해 주세요. 다른 기기도 새 비밀번호로 잠금 해제해요.",
      ),
      message ? el("p.warn", {}, message) : null,
      el("form", { onsubmit: submit }, [recovery, first, second, el("button", {}, "잠금 해제")]),
      el("button.textbutton", { type: "button", onclick: () => unlockScreen(meta) }, "돌아가기"),
    ]),
  );
}

async function keep(dk) {
  const base = await vault.importBase(dk);
  await keyStore("readwrite", base);
  keys = await vault.keysFromBase(base);
}

async function tryPassword(meta, password) {
  app.replaceChildren(el("p.empty", {}, "잠금 해제하는 중…"));
  try {
    await keep(await vault.unlockWithPassword(meta, password));
    load();
  } catch {
    unlockScreen(meta, "비밀번호가 맞지 않아요");
  }
}

/* ── 자료 ── */

async function load() {
  app.replaceChildren(el("p.empty", {}, "내려받는 중…"));
  try {
    const { items } = await call("/api/list");
    const devices = [];
    marks = [];
    for (const item of items) {
      const [, folder, id] = item.key.match(/^(devices|marks)\/(.+)\.bin$/) || [];
      if (!folder) continue;
      const value = await vault
        .openJson(keys, await call(`/api/o/${item.key}`, { raw: true }))
        .catch(() => null);
      if (!value) continue;
      if (folder === "devices") devices.push(value);
      else if (id !== `phone-${deviceId}`) marks.push(value);
    }
    data = mergeDevices(emptyData(), devices);
    data.devices = devices.map((device) => device.device);
    seenBase = Math.max(ownMarks.seen || 0, ...marks.map((item) => item.seen || 0));
    render();
  } catch (error) {
    if (error.status === 401) {
      keys = null;
      return start();
    }
    app.replaceChildren(el("p.empty", {}, "내려받지 못했어요. 잠시 뒤 다시 열어 주세요."));
  }
}

const questionId = (question) => `${question.session}@${question.time}`;

function answeredAt(question) {
  const id = questionId(question);
  return (
    question.answered ||
    ownMarks.answered[id] ||
    marks.map((item) => item.answered?.[id]).find(Boolean) ||
    ""
  );
}

async function saveMarks() {
  localStorage.setItem("agents:marks", JSON.stringify(ownMarks));
  const sealed = await vault.sealJson(keys, ownMarks);
  await call(`/api/o/marks/phone-${deviceId}.bin`, { method: "PUT", body: sealed }).catch(() => {});
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && keys && data) {
    ownMarks.seen = openedAt;
    saveMarks();
  }
});

/* ── 문서 보기 ── */

async function openDoc(doc) {
  if (doc.link) return window.open(doc.path, "_blank");
  if (!doc.file) return alert(`${doc.device}에만 있는 문서이고, 사본이 업로드되지 않았어요.`);
  const bytes = await vault.openBytes(
    keys,
    await call(`/api/o/files/${doc.file}.bin`, { raw: true }),
  );
  const ext = extOf(doc.name);
  const close = el("button", { type: "button", onclick: () => viewer.remove() }, "닫기");
  let body;
  if (TEXT_TYPES.has(ext)) {
    body = el("pre", {}, new TextDecoder().decode(bytes));
  } else if (ext === "html" || ext === "htm") {
    body = el("iframe", { sandbox: "" });
    body.srcdoc = new TextDecoder().decode(bytes);
  } else {
    const url = URL.createObjectURL(
      new Blob([bytes], { type: ext === "pdf" ? "application/pdf" : "application/octet-stream" }),
    );
    body = el("p.empty", {}, [el("a", { href: url, download: doc.name }, `${doc.name} 열기·받기`)]);
  }
  const viewer = el("section.viewer", {}, [
    el("header", {}, [el("strong", {}, doc.name), close]),
    body,
  ]);
  document.body.append(viewer);
}

function docLinks(docs) {
  return docs
    .slice(0, 6)
    .flatMap((doc, index) => [
      index ? " · " : "",
      el("button.link", { type: "button", onclick: () => openDoc(doc) }, doc.name),
    ]);
}

/* ── 질문 ── */

const clip = (text, length) => (text.length > length ? text.slice(0, length) + "…" : text);

function questionItem(question) {
  const id = questionId(question);
  const session = data.sessions[question.session] || {};
  const isOpen = opened.has(id);
  const days = dayDiff(question.time);
  const toggle = () => {
    isOpen ? opened.delete(id) : opened.add(id);
    renderList();
  };
  const item = el("div.it", {}, [
    el("button.head", { type: "button", onclick: toggle }, [
      plain(question.ask),
      el("small", {}, [
        el("span", { class: days >= 2 ? "acc" : "" }, ago(question.time)),
        ` · ${session.title || "제목 없는 세션"}`,
      ]),
    ]),
  ]);
  if (!isOpen) return item;

  const turn = data.turns[question.turn];
  const docs = data.docs.filter((doc) => doc.events.some((event) => event.turn === question.turn));
  const last = lastSaidBefore(data, question);
  const related = relatedSaid(data, question).filter((said) => said !== last);
  item.append(
    el("div.ctx", {}, [
      el("b", {}, "진행 중이던 작업"),
      plain(turn?.recap) || "남은 요약이 없어요",
      el("b", {}, "직전 요청"),
      last ? clip(cleanSaid(last.text), 300) : "메시지 기록이 없어요",
      docs.length ? [el("b", {}, "수정한 문서"), ...docLinks(docs)] : null,
      related.length
        ? [
            el("b", {}, "이전 요청"),
            ...related.map((said) =>
              el("div.said", {}, [
                el("span", {}, shortDate(said.time)),
                clip(cleanSaid(said.text), 140),
              ]),
            ),
          ]
        : null,
    ]),
    el("div.acts", {}, [
      el(
        "button.mark",
        {
          type: "button",
          onclick: () => {
            ownMarks.answered[id] = new Date().toISOString();
            saveMarks();
            render();
          },
        },
        "답한 것으로 표시",
      ),
      el(
        "button",
        { type: "button", onclick: () => navigator.clipboard?.writeText(question.ask) },
        "질문 복사",
      ),
    ]),
  );
  return item;
}

function waiting() {
  const since = daysAgo(WAITING_DAYS);
  return data.questions.filter((question) => question.time >= since && !answeredAt(question));
}

/* ── 새로 생긴 것 ── */

function activity() {
  const base = new Date(seenBase || Date.now() - 86_400_000).toISOString();
  const bySession = new Map();
  for (const turn of Object.values(data.turns)) {
    const time = turn.ended || turn.time;
    if (!turn.session || time <= base) continue;
    const list = bySession.get(turn.session) || [];
    list.push({ ...turn, last: time });
    bySession.set(turn.session, list);
  }
  return [...bySession.entries()]
    .map(([session, turns]) => {
      turns.sort((a, b) => a.last.localeCompare(b.last));
      const official = [...turns].reverse().find((turn) => turn.official && turn.recap);
      const docs = data.docs.filter((doc) =>
        doc.events.some((event) => event.session === session && event.time > base),
      );
      return {
        session,
        last: turns[turns.length - 1].last,
        did: plain(official?.recap || turns[turns.length - 1].recap),
        docs,
      };
    })
    .sort((a, b) => b.last.localeCompare(a.last));
}

/* ── 그리기 ── */

const terms = () => query.toLowerCase().split(/\s+/).filter(Boolean);
const matches = (text) => terms().every((term) => text.toLowerCase().includes(term));

function renderList() {
  const list = document.getElementById("list");
  if (!list) return;
  let rows = [];

  if (tab === "questions") {
    const items = waiting()
      .filter((question) => matches(question.ask))
      .sort((a, b) => a.time.localeCompare(b.time));
    rows = items.length ? items.map(questionItem) : [el("p.empty", {}, "기다리는 질문이 없어요")];
  } else if (tab === "new") {
    const items = activity().filter((item) =>
      matches(`${data.sessions[item.session]?.title} ${item.did}`),
    );
    rows = [
      el("p.lead", {}, [
        seenBase ? `마지막 확인 이후(${shortDate(seenBase)} ${clock(seenBase)}) ` : "지난 하루 ",
        el("b", {}, `세션 ${items.length}곳`),
      ]),
      ...items.map((item) =>
        el("div.it", {}, [
          el("div.head", {}, [el("b", {}, data.sessions[item.session]?.title || "제목 없는 세션")]),
          el(
            "small",
            {},
            `${dayDiff(item.last) ? shortDate(item.last) + " " : ""}${clock(item.last)}`,
          ),
          el("p.text", {}, item.did || "아직 마무리 요약이 없어요"),
          item.docs.length
            ? el("small", {}, [`문서 ${item.docs.length}개 — `, ...docLinks(item.docs)])
            : null,
        ]),
      ),
    ];
  } else if (tab === "said") {
    const found = data.said.filter((said) => matches(said.text));
    rows = [
      el(
        "p.lead",
        {},
        query
          ? [el("b", {}, `${found.length}번`), " 검색됨"]
          : `내가 한 말 ${found.length.toLocaleString()}건 · 최신순`,
      ),
      ...found
        .slice(0, limit)
        .map((said) =>
          el("div.it", {}, [
            el(
              "small",
              {},
              `${shortDate(said.time)} ${clock(said.time)} · ${data.sessions[said.session]?.title || ""}`,
            ),
            el("p.text", {}, highlight(said.text)),
          ]),
        ),
      found.length > limit
        ? el(
            "button.more",
            { type: "button", onclick: () => ((limit += 120), renderList()) },
            "더 보기",
          )
        : null,
    ];
  } else {
    const found = data.docs.filter((doc) => matches(`${doc.name} ${doc.project}`));
    rows = found
      .slice(0, limit)
      .map((doc) =>
        el("div.it", {}, [
          el("button.head", { type: "button", onclick: () => openDoc(doc) }, [
            doc.name,
            el(
              "small",
              {},
              `${doc.project} · ${doc.device} · ${shortDate(doc.events[doc.events.length - 1].time)}${doc.file || doc.link ? "" : " · 사본 없음"}`,
            ),
          ]),
        ]),
      );
    if (found.length > limit)
      rows.push(
        el(
          "button.more",
          { type: "button", onclick: () => ((limit += 120), renderList()) },
          "더 보기",
        ),
      );
  }
  list.replaceChildren(...rows.filter(Boolean));
}

function highlight(text) {
  const words = terms();
  if (!words.length) return text;
  const pattern = new RegExp(
    `(${words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
    "gi",
  );
  return text.split(pattern).map((part, index) => (index % 2 ? el("mark", {}, part) : part));
}

function render() {
  const counts = { questions: waiting().length, new: activity().length };
  const find = el("input.find", { type: "search", placeholder: "찾기", value: query });
  find.addEventListener("input", () => {
    query = find.value;
    limit = 60;
    renderList();
  });
  app.replaceChildren(
    el("h1", {}, "에이전트"),
    el("div.fresh", {}, [
      el("span", {}, "PC 마지막 동기화 시각"),
      data.devices.length
        ? data.devices.map((device) =>
            el(
              `strong${dayDiff(device.updated) > 0 ? ".old" : ""}`,
              {},
              `${device.name} ${stamp(device.updated)}`,
            ),
          )
        : el("strong", {}, "동기화된 PC 없음"),
    ]),
    el(
      "nav.seg",
      {},
      Object.entries(TABS).map(([key, label]) =>
        el(
          `button${key === tab ? ".on" : ""}`,
          { type: "button", onclick: () => ((tab = key), (query = ""), (limit = 60), render()) },
          [label, counts[key] ? el("em", {}, counts[key]) : null],
        ),
      ),
    ),
    find,
    el("div", { id: "list" }),
  );
  renderList();
}

/* ── 시작 ── */

async function start() {
  const base = await keyStore("readonly").catch(() => null);
  if (base) {
    keys = await vault.keysFromBase(base);
    return load();
  }
  const { meta } = await call("/api/meta");
  if (!meta) {
    app.replaceChildren(
      el(
        "p.empty",
        {},
        "아직 동기화된 기록이 없어요. 동기화를 켠 PC에서 코단스를 한 번 열면 기록이 여기에 표시돼요.",
      ),
    );
    return;
  }
  unlockScreen(meta);
}

start();
