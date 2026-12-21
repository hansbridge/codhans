// 코단스 — 「에이전트」 화면의 「세션」 탭: 두 에이전트 세션을 한 목록(내 차례·일하는 중·최근)으로 보고,
// 맡긴 일은 부모 아래 접고, 고른 세션과 그 자리에서 대화·허락·멈춤·갈래·로그인 이어 가기 (2026-12-08)
import { invoke } from "@tauri-apps/api/core";
import { listen } from "./api.js";
import { open as pickFolder } from "@tauri-apps/plugin-dialog";
import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";
import { settings, setSetting } from "./store.js";
import { el, icon, iconButton, setChildren, toast, promptDialog, dialog, menuAt } from "./ui.js";
import { markOdd, openMyGuide, openOddities } from "./agentodd.js";
import {
  state,
  projectName,
  when,
  docsOfSession,
  openDoc,
  DAY_RANGES,
  DOC_SORTS,
  formatOf,
  formatCounts,
  withinDays,
  sortDocs,
  summaryBlock,
  showDemo,
} from "./agentdata.js";
import { actionName, agentName, timeAgo } from "./agentnames.js";
import * as chat from "./agentchat.js";
import { remotePageUrl } from "./agentremote.js";
import { savePhoneServer } from "./myserver.js";
import { isImage, thumb, showImages } from "./agentimages.js";
import { openRemoteDialog } from "./agentremoteui.js";
import { IS_ANDROID } from "./platform.js";

const md = new MarkdownIt({ linkify: true, breaks: true });
const RECENT_DAYS = 7;
const PAGE = 40;
/** 목록을 아직 못 받았을 때 보일 모델 */
const FALLBACK_MODELS = {
  claude: [
    { value: "default", label: "기본" },
    { value: "opus", label: "Opus" },
    { value: "sonnet", label: "Sonnet" },
    { value: "haiku", label: "Haiku" },
  ],
  codex: [],
};
const COMMAND_ROWS = 8;
const HOLDERS = {
  "claude-desktop": "Claude 앱",
  hanseditor: "다른 코단스 창",
  cli: "터미널",
  "sdk-cli": "다른 프로그램",
  "sdk-ts": "다른 프로그램",
  codex: "Codex",
  vscode: "VS Code",
};

let current = settings.agentChat || "";
/** 좁은 화면(휴대폰)에서는 목록과 대화를 번갈아 보인다 */
let listing = true;
let live = new Map();
let liveTimer = 0;
let older = PAGE;
/** 숨긴 세션 칸을 펼쳤는가 */
let showHidden = false;
/** 다른 PC의 대화를 보는 중(휴대폰은 이 기기에 에이전트가 없어 늘 원격) */
let remoteView = IS_ANDROID || Boolean(settings.agentRemoteView);
let remoteFrame = null;
/** 휴대폰: 서버 주소를 다시 묻는 중인가, 붙여 넣은 페어링 링크의 코드(#pair=…) */
let askServer = false;
let phonePair = "";
const unfolded = new Set();
const stepsOpen = new Set();
const drafts = new Map();
const attachments = new Map();
let hooks = { rerender: () => {}, showSession: () => {}, close: () => {} };
/** 문서 옆 칸(agentside.js)이 정한다 */
export const side = { key: "", doc: "", openFor: "", paint: () => {}, open: () => {}, toSessions: () => {} };

/** 세션 탭과 문서 옆 칸을 함께 다시 그린다 */
function rerender() {
  hooks.rerender();
  side.paint();
}

/* ── 자료 모으기 ── */

const hidden = () => new Set(settings.agentHidden || []);
const renames = () => settings.agentRenames || {};

function titleOf(key, session, open) {
  return renames()[key] || open?.title || session?.title || live.get(key)?.name || "제목 없는 세션";
}

/** 다시 열기만 한 지난 대화는 그 시각으로 올리지 않는다 — 실제로 말이 오간 때만 */
function lastOf(key, session, open) {
  const times = [
    open?.isNew ? open.lastActive : open?.activeAt,
    Date.parse(live.get(key)?.updated || "") || 0,
    Date.parse(session?.last || session?.started || "") || 0,
  ];
  return Math.max(...times.map((time) => time || 0));
}

/** 이 앱이 띄운 대화가 아닌 다른 프로그램이 지금 쥐고 있는 세션 */
function heldElsewhere(key) {
  const entry = live.get(key);
  const open = chat.chatOf(key);
  if (!entry || (open && open.status !== "closed")) return null;
  return entry;
}

/**
 * 이 앱에서 이어 쓰는 중이어도 Claude 앱 등 다른 프로그램이 함께 열어 둔 세션.
 * Codex와 다른 코단스 창은 이 앱이 연 것과 가를 수 없어, 이 앱이 닫혀 있을 때만 본다.
 */
function alsoOpenIn(key) {
  const entry = live.get(key);
  if (!entry) return null;
  if (entry.holder === "hanseditor" || entry.agent === "codex") return heldElsewhere(key);
  return entry;
}

const holderName = (entry) => HOLDERS[entry.holder] || entry.holder;

function rows() {
  const sessions = state.data?.sessions || {};
  const keys = new Set([...Object.keys(sessions), ...live.keys(), ...chat.chats.keys()]);
  const gone = hidden();
  // Codex 자동 승인 검토 세션은 사람이 이어 쓸 대화가 아니라 목록에 올리지 않는다.
  // 기록 파일이 지워진 세션도 이어 쓸 수 없어 뺀다(지금 이 앱에서 돌고 있으면 남긴다)
  const erased = (key) =>
    sessions[key]?.gone && !live.has(key) && (chat.chatOf(key)?.status || "closed") === "closed";
  return [...keys]
    .filter(
      (key) =>
        !gone.has(key) &&
        sessions[key]?.link !== "review" &&
        !erased(key) &&
        !phantom(key, sessions),
    )
    .map((key) => {
      const session = sessions[key] || live.get(key) || {};
      const open = chat.chatOf(key);
      return {
        key,
        session,
        open,
        agent: open?.agent || session.agent || (key.startsWith("codex:") ? "codex" : "claude"),
        title: titleOf(key, session, open),
        last: lastOf(key, session, open),
        parent: session.parent || "",
        link: session.link || "",
      };
    });
}

/** 기록이 없는 키로 연 빈 대화(지난번 보내지 않고 닫은 새 대화 등)는 목록에 올리지 않는다 */
function phantom(key, sessions) {
  const open = chat.chatOf(key);
  return Boolean(open?.missing && !sessions[key] && !live.has(key) && open.items.every((item) => item.old));
}

function stateOf(row) {
  if (row.open && chat.needsMe(row.open)) return "mine";
  if (row.open && (row.open.status === "working" || row.open.status === "starting")) return "working";
  // 이 앱이 띄운 대화는 그 상태가 맞다 — 기록 파일이 막 바뀌었다고 「일하는 중」으로 보지 않는다
  if (row.open && row.open.status !== "closed") return "rest";
  return live.get(row.key)?.status === "busy" ? "working" : "rest";
}

const termsOf = (query) => query.toLowerCase().split(/\s+/).filter(Boolean);

function matches(row, terms) {
  const text = [row.title, row.session.cwd || row.open?.cwd, row.agent].join(" ").toLowerCase();
  return terms.every((term) => text.includes(term));
}

/* ── 목록 ── */

function rowNode(row, children = []) {
  const kind = stateOf(row);
  const open = row.open;
  const held = alsoOpenIn(row.key);
  const folder = projectName(row.session.cwd || row.open?.cwd || "") || "";
  const childOpen = unfolded.has(row.key);
  const notes = [agentName(row.agent), folder, row.last ? when(new Date(row.last).toISOString()) : ""];
  let badge = null;
  if (open?.cards.length) badge = el("span.ss-badge", {}, open.cards[0].kind === "question" ? "질문" : "허용");
  else if (open?.login) badge = el("span.ss-badge", {}, "로그인");
  else if (kind === "working") badge = el("span.ss-busy", {}, "작업 중");
  else if (open?.unread) badge = el("span.ss-badge.soft", {}, "새 응답");

  return el("div.ss-item", {}, [
    el(
      `button.ss-row${row.key === current ? ".on" : ""}`,
      { type: "button", onclick: () => select(row.key) },
      [
        el("span.ss-title", {}, [row.title, badge]),
        el("span.ss-meta", {}, [
          notes.filter(Boolean).join(" · "),
          held ? el("span.ss-held", {}, ` · ${holderName(held)}에도 열림`) : null,
          row.link === "guess" ? el("span.ss-guess", { title: "폴더·시각·첫 요청으로 맞춰 찾은 연결" }, " · 추정 연결") : null,
        ]),
      ],
    ),
    children.length
      ? el(
          "button.ss-kids",
          {
            type: "button",
            onclick: () => {
              childOpen ? unfolded.delete(row.key) : unfolded.add(row.key);
              rerender();
            },
          },
          [icon(childOpen ? "chevronDown" : "chevronRight"), `서브에이전트 ${children.length}`],
        )
      : null,
    children.length && childOpen ? el("div.ss-children", {}, children.map((child) => rowNode(child))) : null,
  ]);
}

function listSection(title, items, byParent, extra = null) {
  if (!items.length) return null;
  return el("section.ss-group", {}, [
    el("h4", {}, [title, el("span", {}, String(items.length))]),
    ...items.map((row) => rowNode(row, byParent.get(row.key) || [])),
    extra,
  ]);
}

function sessionList(query) {
  const all = rows().sort((a, b) => b.last - a.last);
  const keys = new Set(all.map((row) => row.key));
  const terms = termsOf(query);
  const byParent = new Map();
  const top = [];
  for (const row of all) {
    // 찾을 때는 자식도 바로 보이게 펼쳐 둔다
    if (row.parent && keys.has(row.parent) && !terms.length) {
      if (!byParent.has(row.parent)) byParent.set(row.parent, []);
      byParent.get(row.parent).push(row);
    } else if (matches(row, terms)) {
      top.push(row);
    }
  }
  // 자식이 내 차례면 부모를 내 차례로 올린다
  const lifted = (row) => {
    const kinds = [row, ...(byParent.get(row.key) || [])].map(stateOf);
    return kinds.includes("mine") ? "mine" : kinds.includes("working") ? "working" : "rest";
  };
  const recentFrom = Date.now() - RECENT_DAYS * 86_400_000;
  const mine = top.filter((row) => lifted(row) === "mine");
  const working = top.filter((row) => lifted(row) === "working");
  const rest = top.filter((row) => lifted(row) === "rest");
  const recent = rest.filter((row) => row.last >= recentFrom);
  const old = rest.filter((row) => row.last < recentFrom);
  const more =
    old.length > older
      ? el("button.ad-show-more", { type: "button", onclick: () => ((older += PAGE * 2), rerender()) }, `${old.length - older}개 더 보기`)
      : null;

  return el("div.ss-list", {}, [
    el("div.ss-new", {}, [
      el("button.btn.primary", { type: "button", onclick: (event) => newChatMenu(event.currentTarget) }, [icon("plus"), "새 대화"]),
      el("span.cv-spacer"),
      iconButton("phone", "원격 제어 — 이 PC의 대화를 휴대폰·다른 PC에서 열기", () => openRemoteDialog()),
      iconButton("monitor", "다른 PC 원격 제어", () => showRemote(true)),
      iconButton("book", "에이전트 지침 — 코단스에서 여는 대화에 적용되는 지침·스킬", () => openMyGuide()),
      iconButton("alert", "문제 기록 — 문제로 표시한 응답과 자동 감지된 신호", () => openOddities()),
    ]),
    listSection("응답 대기", mine, byParent),
    listSection("작업 중", working, byParent),
    listSection(`최근 ${RECENT_DAYS}일`, recent, byParent),
    listSection("지난 세션", old.slice(0, older), byParent, more),
    top.length ? null : el("p.ad-empty", {}, terms.length ? "맞는 세션이 없어요" : "아직 세션이 없어요"),
    hiddenSection(terms),
  ]);
}

/** 숨긴 세션: 목록 맨 아래에 접어 두고, 펼치면 하나씩 다시 보이게 한다 */
function hiddenSection(terms) {
  const sessions = state.data?.sessions || {};
  const gone = [...hidden()]
    .filter((key) => sessions[key] || live.has(key))
    .map((key) => {
      const session = sessions[key] || live.get(key) || {};
      const agent = session.agent || (key.startsWith("codex:") ? "codex" : "claude");
      return { key, session, agent, title: titleOf(key, session, chat.chatOf(key)), last: lastOf(key, session, null) };
    })
    .filter((row) => matches(row, terms))
    .sort((a, b) => b.last - a.last);
  if (!gone.length) return null;
  const toggle = el(
    "button.ss-kids.ss-hidden-toggle",
    { type: "button", onclick: () => ((showHidden = !showHidden), rerender()) },
    [icon(showHidden ? "chevronDown" : "chevronRight"), `숨긴 세션 ${gone.length}`],
  );
  return el("section.ss-group.ss-hidden", {}, [
    toggle,
    ...(showHidden
      ? gone.map((row) =>
          el("div.ss-hidden-row", {}, [
            el("span.ss-title", {}, row.title),
            el("span.ss-meta", {}, [agentName(row.agent), projectName(row.session.cwd || "") || ""].filter(Boolean).join(" · ")),
            el("button.btn.small", { type: "button", onclick: () => unhide(row.key) }, "다시 보이기"),
          ]),
        )
      : []),
  ]);
}

function unhide(key) {
  setSetting("agentHidden", [...hidden()].filter((item) => item !== key));
  rerender();
}

/* ── 새 대화 ── */

function newChatMenu(anchor) {
  menuAt(anchor, [
    { label: "Claude Code와 새 대화", icon: "plus", action: () => newChat("claude") },
    { label: "Codex와 새 대화", icon: "plus", action: () => newChat("codex") },
  ]);
}

async function newChat(agent) {
  const tools = await invoke("agentchat_tools").catch(() => ({}));
  if (!tools[agent]) {
    return toast(
      agent === "claude"
        ? "Claude Code를 찾지 못했어요 — Claude 앱을 설치하고 Code 탭을 한 번 열면 돼요"
        : "Codex를 찾지 못했어요 — Codex 앱을 설치하면 돼요",
      { tone: "danger" },
    );
  }
  const folder = tools.testFolder || await pickFolder({
    directory: true,
    title: "대화할 폴더 고르기 — 에이전트가 이 폴더에서 일해요",
    defaultPath: settings.agentLastCwd || undefined,
  });
  if (!folder) return;
  setSetting("agentLastCwd", folder);
  const opened = chat.startChat(agent, folder);
  select(opened.key);
}

/* ── 대화 칸 ── */

export const selectChat = (key) => select(key);

/** 문서 옆 칸: 지금 보는 문서를 다음 말에 붙이고 뗀다 */
export function attachFor(key, path) {
  const files = attachments.get(key) || [];
  if (!files.includes(path)) attachments.set(key, [...files, path]);
}

export function detachFor(key, path) {
  attachments.set(key, (attachments.get(key) || []).filter((file) => file !== path));
}

function select(key) {
  if (current && current !== key) chat.discardIfEmpty(current);
  current = key;
  listing = false;
  setSetting("agentChat", key);
  const session = state.data?.sessions?.[key] || live.get(key);
  const opened = chat.chatFor(session, key);
  chat.markRead(opened);
  chat.loadHistory(opened);
  rerender();
  requestAnimationFrame(() => document.querySelector(".cv-input")?.focus());
}

function renderMarkdown(text) {
  const node = el("div.cv-md");
  node.innerHTML = DOMPurify.sanitize(md.render(text || ""));
  for (const link of node.querySelectorAll("a")) link.target = "_blank";
  return node;
}

function messageNode(item, open) {
  if (item.role === "me") {
    return el(`div.cv-me${item.old ? ".old" : ""}`, {}, [
      el("span.cv-who", {}, item.by ? `나 · ${item.by}에서` : "나"),
      el("div.cv-text", {}, item.text),
      item.files?.length ? el("div.cv-files", {}, item.files.map((file) => el("span", {}, file.split("\\").pop()))) : null,
    ]);
  }
  if (item.role === "note") return el("p.cv-note", {}, item.text);
  return el(`div.cv-agent${item.streaming ? ".streaming" : ""}`, {}, [
    renderMarkdown(item.text),
    item.streaming || item.old
      ? null
      : el(
          "button.cv-odd",
          { type: "button", title: "이 응답에 문제가 있으면 표시해 두세요 — 내 지침에 반영하거나 개발자에게 보낼 수 있어요", onclick: () => markOdd(open, item) },
          "문제 표시",
        ),
  ]);
}

/** 이어진 단계(도구 쓰기)는 「한 일 N단계」 한 줄로 접는다 */
function logNodes(open) {
  const nodes = [];
  let steps = [];
  const flush = (index) => {
    if (!steps.length) return;
    const id = `${open.key}#${index}`;
    const isOpen = stepsOpen.has(id) || (open.status === "working" && index === open.items.length);
    const failed = steps.filter((step) => step.failed).length;
    nodes.push(
      el("div.cv-steps", {}, [
        el(
          "button.cv-steps-head",
          {
            type: "button",
            onclick: () => {
              stepsOpen.has(id) ? stepsOpen.delete(id) : stepsOpen.add(id);
              rerender();
            },
          },
          [
            icon(isOpen ? "chevronDown" : "chevronRight"),
            el("span.cv-steps-count", {}, `작업 내역 ${steps.length}단계`),
            failed ? el("span.cv-fail", {}, ` · 실패 ${failed}`) : null,
            isOpen ? null : el("span.cv-last", {}, steps[steps.length - 1].text),
          ],
        ),
        isOpen
          ? el("ol", {}, steps.map((step) => el(`li${step.failed ? ".failed" : ""}`, {}, step.text)))
          : null,
      ]),
    );
    steps = [];
  };
  open.items.forEach((item, index) => {
    if (item.role === "step") {
      steps.push(item);
      return;
    }
    flush(index);
    nodes.push(messageNode(item, open));
  });
  flush(open.items.length);
  return nodes;
}

function permissionCard(open, card) {
  const by = settings.remoteDevice || "";
  return el("div.cv-card", {}, [
    el("div.cv-card-head", {}, [el("strong", {}, `허용할까요 — ${card.title}`), el("span", {}, timeAgo(card.at))]),
    card.detail ? el("pre.cv-detail", {}, card.detail) : null,
    card.reason ? el("p", {}, card.reason) : null,
    el("div.cv-card-actions", {}, [
      el("button.btn.primary", { type: "button", onclick: () => chat.answer(open, card, "allow", by) }, "허용"),
      card.always
        ? el("button.btn", { type: "button", onclick: () => chat.answer(open, card, "always", by) }, "이 세션에서 항상 허용")
        : null,
      el("button.btn", { type: "button", onclick: () => chat.answer(open, card, "deny", by) }, "거부"),
    ]),
  ]);
}

function questionCard(open, card) {
  const picked = {};
  const others = {};
  const body = card.questions.map((question) => {
    const choices = el("div.cv-options", {}, [
      ...question.options.map((option) =>
        el("label.cv-option", { title: option.note }, [
          el("input", {
            type: question.multi ? "checkbox" : "radio",
            name: `${card.requestId || card.rpcId}-${question.id}`,
            onchange: (event) => {
              const set = new Set(picked[question.id] || []);
              if (!question.multi) set.clear();
              event.target.checked ? set.add(option.label) : set.delete(option.label);
              picked[question.id] = [...set];
            },
          }),
          el("span", {}, [option.label, option.note ? el("small", {}, option.note) : null]),
        ]),
      ),
      el("input.field.cv-other", {
        type: question.secret ? "password" : "text",
        placeholder: question.options.length ? "직접 쓰기" : "답",
        oninput: (event) => (others[question.id] = event.target.value),
      }),
    ]);
    return el("div.cv-question", {}, [
      question.header ? el("span.cv-q-head", {}, question.header) : null,
      el("p", {}, question.text),
      choices,
    ]);
  });
  const submit = () => {
    const answers = {};
    for (const question of card.questions) {
      const chosen = [...(picked[question.id] || [])];
      if (others[question.id]?.trim()) chosen.push(others[question.id].trim());
      answers[question.id] = chosen.join(", ");
    }
    chat.answer(open, card, answers, settings.remoteDevice || "");
  };
  return el("div.cv-card", {}, [
    el("div.cv-card-head", {}, [el("strong", {}, "에이전트가 묻고 있어요"), el("span", {}, timeAgo(card.at))]),
    ...body,
    el("div.cv-card-actions", {}, [el("button.btn.primary", { type: "button", onclick: submit }, "답변 보내기")]),
  ]);
}

function loginBar(open) {
  const login = open.login;
  const site = open.agent === "codex" ? "ChatGPT" : "claude.ai";
  if (login.state === "browser") {
    return el("div.cv-login", {}, [
      el("strong", {}, `${site} 로그인 창을 브라우저에 열었어요`),
      el("p", {}, "로그인을 마치면 자동으로 이어서 보내요."),
    ]);
  }
  if (login.state === "code") {
    return el("div.cv-login", {}, [
      el("strong", {}, `${login.url} 에서 아래 코드를 넣어 주세요`),
      el("p.cv-code", {}, login.code),
    ]);
  }
  return el("div.cv-login", {}, [
    el("strong", {}, login.message || `${site} 로그인이 만료됐어요`),
    el("p", {}, "브라우저에서 로그인하면 보내려던 메시지를 그대로 이어서 보내요."),
    el("div.cv-card-actions", {}, [
      el("button.btn.primary", { type: "button", onclick: () => chat.login(open) }, [
        icon("external"),
        open.agent === "codex" ? "브라우저에서 로그인" : "Claude 계정(구독)으로 로그인",
      ]),
      open.agent === "claude"
        ? el("button.btn", { type: "button", onclick: () => chat.login(open, { console: true }) }, "Claude Console(API)로 로그인")
        : null,
    ]),
  ]);
}

/** 다른 앱에도 열린 세션: 막지 않고 한 줄로만 알린다. 보내기 전에 그쪽 말은 다시 읽어 온다(agentchat catchUp) */
function heldNote(open, held, inSide = false) {
  const fork = () => (inSide ? side.open(chat.forkChat(open).key) : select(chat.forkChat(open).key));
  return el("p.cv-held", {}, [
    `${holderName(held)}에도 열려 있어요. 여기서 보낸 메시지는 그 앱에서 세션을 다시 열어야 보여요. `,
    el("button.cv-held-fork", { type: "button", onclick: fork }, "포크해서 쓰기"),
  ]);
}

/* ── 입력칸: 모델·effort·권한 모드 고르기와 「/」 명령 ── */

/** 대화에서 고를 수 있는 것: 모델·effort·권한 모드(Claude만) */
export function optionsFor(open) {
  const catalog = chat.catalogs[open.agent];
  if (!catalog) chat.fetchCatalog(open.agent, open.cwd);
  const models = catalog?.models?.length ? catalog.models : FALLBACK_MODELS[open.agent];
  const modelList = open.agent === "codex" ? [{ value: "", label: "기본 모델" }, ...models] : models;
  const model = open.agent === "codex" ? open.model : open.model || "default";
  const picked = models.find((entry) => entry.value === model) || models[0];
  return {
    models: modelList,
    model,
    efforts: picked?.efforts || [],
    effort: open.effort || "",
    modes: open.agent === "claude" ? chat.CLAUDE_MODES : [],
    mode: open.mode || "default",
    commands: catalog?.commands || [],
  };
}

function optionSelect(className, title, list, value, onchange) {
  return el(
    `select.${className}`,
    { title, onchange: (event) => onchange(event.target.value) },
    list.map((entry) => el("option", { value: entry.value, selected: entry.value === value, title: entry.note || "" }, entry.label)),
  );
}

/** 입력 맨 앞의 「/이름」·「$이름」에 맞는 명령. Codex 스킬은 $로 부른다 */
function commandMatches(open, text) {
  const head = text.match(/^([/$])([^\s]*)$/);
  if (!head) return [];
  const [, mark, typed] = head;
  const lower = typed.toLowerCase();
  return optionsFor(open)
    .commands.filter((command) => (mark === "$" ? command.skill : true))
    .filter((command) => command.name.toLowerCase().includes(lower))
    .sort((a, b) => a.name.toLowerCase().indexOf(lower) - b.name.toLowerCase().indexOf(lower));
}

function composer(open) {
  const files = attachments.get(open.key) || [];
  const menu = el("div.cv-cmds", { hidden: true, role: "listbox" });
  let matches = [];
  let active = 0;
  const choose = (command) => {
    const mark = open.agent === "codex" && command.skill ? "$" : "/";
    input.value = `${mark}${command.name} `;
    drafts.set(open.key, input.value);
    menu.hidden = true;
    input.focus();
  };
  const paintMenu = () => {
    matches = commandMatches(open, input.value);
    menu.hidden = !matches.length;
    if (!matches.length) return;
    active = Math.min(active, matches.length - 1);
    const shown = matches.slice(Math.max(0, active - COMMAND_ROWS + 1)).slice(0, COMMAND_ROWS);
    menu.replaceChildren(
      ...shown.map((command) =>
        el(
          `button.cv-cmd${command === matches[active] ? ".on" : ""}`,
          { type: "button", role: "option", onmousedown: (event) => (event.preventDefault(), choose(command)) },
          [el("strong", {}, `/${command.name}`), command.hint ? el("em", {}, command.hint) : null, el("span", {}, command.note)],
        ),
      ),
      matches.length > COMMAND_ROWS ? el("p.cv-cmd-more", {}, `${matches.length}개 중 ${COMMAND_ROWS}개 — 더 입력해 좁히세요`) : null,
    );
  };
  const input = el("textarea.cv-input", {
    rows: 3,
    placeholder: open.status === "working" ? "작업 중이에요 — 다음 메시지를 미리 써 둘 수 있어요" : "메시지 입력 (Enter 보내기 · Shift+Enter 줄바꿈 · / 명령)",
    value: drafts.get(open.key) || "",
    oninput: (event) => {
      drafts.set(open.key, event.target.value);
      active = 0;
      paintMenu();
    },
    onblur: () => (menu.hidden = true),
    onkeydown: (event) => {
      if (!menu.hidden && matches.length) {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          active = (active + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
          return paintMenu();
        }
        if ((event.key === "Enter" || event.key === "Tab") && !event.isComposing) {
          event.preventDefault();
          return choose(matches[active]);
        }
        if (event.key === "Escape") {
          event.stopPropagation();
          menu.hidden = true;
          return;
        }
      }
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        submit();
      }
    },
  });
  const submit = () => {
    if (open.status === "working") return toast("응답이 끝나면 보낼 수 있어요. 바로 멈추려면 멈추기를 누르세요.");
    const text = input.value;
    if (!text.trim() && !files.length) return;
    drafts.delete(open.key);
    attachments.delete(open.key);
    chat.send(open, text, files);
  };
  const attach = async () => {
    const picked = await pickFolder({ multiple: true, title: "첨부할 파일 고르기", defaultPath: open.cwd });
    if (!picked) return;
    attachments.set(open.key, [...files, ...[].concat(picked)]);
    rerender();
  };
  const options = optionsFor(open);
  const set = (name) => (value) => chat.setOption(open, name, value === "default" && name !== "model" ? "" : value);
  const pickers = [
    optionSelect("cv-model", "모델", options.models, options.model, set("model")),
    options.efforts.length
      ? optionSelect(
          "cv-model",
          "effort(추론 강도)",
          [{ value: "", label: "effort 기본" }, ...options.efforts.map((value) => ({ value, label: `effort ${value}` }))],
          options.effort,
          set("effort"),
        )
      : null,
    options.modes.length ? optionSelect("cv-model", "권한 모드", options.modes, options.mode, set("mode")) : null,
  ];
  const slash = () => {
    input.value = "/";
    drafts.set(open.key, "/");
    input.focus();
    paintMenu();
  };

  return el("div.cv-compose", {}, [
    files.length
      ? el(
          "div.cv-files",
          {},
          files.map((file) =>
            el("button", { type: "button", title: "제거", onclick: () => (attachments.set(open.key, files.filter((f) => f !== file)), rerender()) }, [
              file.split("\\").pop(),
              icon("close"),
            ]),
          ),
        )
      : null,
    menu,
    input,
    el("div.cv-compose-bar", {}, [
      iconButton("attach", "파일 첨부 — 이미지는 이미지로, 나머지는 경로로 알려요", attach),
      el("button.cv-slash", { type: "button", title: "명령 — 스킬·/compact 등", onclick: slash }, "/"),
      ...pickers,
      el("span.cv-spacer"),
      open.status === "working"
        ? el("button.btn.cv-stop", { type: "button", onclick: () => chat.interrupt(open) }, [icon("stop"), "멈추기"])
        : el("button.btn.primary", { type: "button", onclick: submit }, [icon("send"), "보내기"]),
    ]),
  ]);
}

export function conversation(key = current, inSide = false) {
  if (!key) {
    return el("div.cv-empty", {}, [el("p", {}, "왼쪽에서 세션을 고르면 여기서 바로 대화를 이어 가요.")]);
  }
  const session = state.data?.sessions?.[key] || live.get(key) || {};
  const open = chat.chatFor(session, key);
  // 지난번에 보던 세션이 다시 열릴 때도 기록을 읽는다(한 번만 읽는다)
  chat.loadHistory(open);
  const held = alsoOpenIn(key);
  const title = titleOf(key, session, open);
  const folder = open.cwd || session.cwd || "";

  const log = el("div.cv-log", {}, [
    ...logNodes(open),
    open.status === "working" ? el("p.cv-working", {}, "작업 중…") : null,
  ]);
  return el("div.cv", {}, [
    el("header.cv-head", {}, [
      inSide
        ? null
        : el("button.tool.cv-back", { type: "button", title: "세션 목록", onclick: () => ((listing = true), rerender()) }, [
            icon("chevronRight"),
          ]),
      el("div.cv-title", {}, [
        el("h3", { title }, title),
        el("span", { title: folder }, [agentName(open.agent), " · ", folder.split("\\").pop(), open.modelNow ? ` · ${open.modelNow}` : ""].join("")),
      ]),
      inSide
        ? el("div.ad-actions", {}, [
            iconButton("external", "「세션」 화면에서 보기", () => side.toSessions(key)),
            iconButton("close", "사이드 패널 닫기 — 대화는 그대로예요", () => side.open("")),
          ])
        : el("div.ad-actions", {}, [
            iconButton("fileText", "이 세션이 만든 문서 보기", () => hooks.showSession(key)),
            iconButton("branch", "포크로 새 세션 — 지금까지의 대화를 이어받은 새 세션", () => select(chat.forkChat(open).key)),
            iconButton("pencil", "이름 바꾸기", () => rename(key, title)),
            iconButton("hide", "목록에서 숨기기 — 기록은 남아요", () => hide(key)),
            open.status !== "closed"
              ? iconButton("close", "세션 종료 — 기록은 남아 다시 열면 이어져요", () => chat.close(open))
              : null,
          ]),
    ]),
    log,
    open.login ? loginBar(open) : null,
    ...open.cards.map((card) => (card.kind === "question" ? questionCard(open, card) : permissionCard(open, card))),
    held ? heldNote(open, held, inSide) : null,
    composer(open),
  ]);
}

/* ── 이 세션이 만든 것 ── */

const MADE_DAYS = { all: DAY_RANGES.all, today: DAY_RANGES.today, week: DAY_RANGES.week };
const MADE_PAGE = 60;
/** 펼쳐 둔 문서(경로)와 고른 형식 — 세션을 오가도 남는다 */
const madeOpen = new Set();
let madeFormat = "";

const actionNames = (events) =>
  [...new Set(events.map((event) => actionName(event.action)))].join(" · ");

/** 색인에 아직 안 올라온, 지금 대화에서 만든 파일을 앞에 붙인다.
 *  그 바로 앞에 내가 한 말을 만든 까닭으로 둔다 */
function madeNow(key, indexed) {
  const known = new Set(indexed.map(({ doc }) => doc.path.toLowerCase()));
  const open = chat.chatOf(key);
  const fresh = new Map();
  let said = "";
  for (const item of open?.items || []) {
    if (item.role === "me") said = item.text || said;
    for (const path of item.files || []) {
      const lower = path.toLowerCase();
      if (item.role !== "step" || known.has(lower) || fresh.has(lower)) continue;
      const name = path.split(/[\\/]/).pop();
      fresh.set(lower, {
        doc: { path, name, exists: true },
        events: [{ action: "고침", time: item.time || "", reason: said }],
        last: item.time || "",
      });
    }
  }
  return [...fresh.values()].reverse();
}

/** 펼친 줄: 이 파일을 만지게 한 요청·작업 메모·한 일을 최근 차례부터 */
function madeContext(entry, redraw) {
  const turns = new Map();
  for (const event of sortDocs(entry.events, "new", (item) => ({ time: item.time }))) {
    const id = event.turn || event.time;
    if (!turns.has(id)) turns.set(id, []);
    turns.get(id).push(event);
  }
  const line = (label, text) => el("p", {}, [el("b", {}, label), text]);
  const blocks = [...turns.values()].slice(0, 4).map((events) => {
    const turn = state.data?.turns[events[0].turn] || {};
    const reason = turn.reason || events[0].reason;
    const notes = [...new Set(events.map((event) => event.note).filter(Boolean))];
    const recap = turn.recap && !notes.includes(turn.recap) ? turn.recap : "";
    return el("div.cv-ctx-turn", {}, [
      el("span.cv-ctx-when", {}, `${when(events[0].time) || "방금"} · ${actionNames([...events].reverse())}`),
      reason ? line("요청", reason) : null,
      ...notes.map((note) => line("작업 메모", note)),
      recap ? line("작업 내역", recap) : null,
      reason || notes.length || recap ? null : el("p.empty", {}, "남은 기록이 없어요"),
    ]);
  });
  return el("div.cv-ctx", {}, [
    ...blocks,
    turns.size > 4 ? el("p.cv-ctx-more", {}, `앞선 ${turns.size - 4}번은 문서 탭에서`) : null,
    summaryBlock(entry.doc, entry.events, entry.last, redraw),
  ]);
}

function madeFilters(all, redraw) {
  const formats = formatCounts(all.map(({ doc }) => doc));
  const days = settings.madeDays || "all";
  const pickDays = (value) => {
    setSetting("madeDays", value);
    redraw();
  };
  const chip = (value, label, count) =>
    el(
      `button${madeFormat === value ? ".on" : ""}`,
      {
        type: "button",
        onclick: () => {
          madeFormat = value;
          redraw();
        },
      },
      [label, count ? el("i", {}, String(count)) : null],
    );
  return el("div.cv-made-filters", {}, [
    formats.length > 1
      ? el("div.cv-made-formats", {}, [
          chip("", "전체"),
          ...formats.map(([format, count]) => chip(format, format, count)),
        ])
      : null,
    el("div.cv-made-order", {}, [
      el(
        "div.ad-seg",
        { role: "group" },
        Object.entries(MADE_DAYS).map(([value, label]) =>
          el(
            `button${value === days ? ".on" : ""}`,
            { type: "button", onclick: () => pickDays(value) },
            label,
          ),
        ),
      ),
      el(
        "select.cv-made-sort",
        {
          title: "정렬",
          onchange: (event) => {
            setSetting("madeSort", event.target.value);
            redraw();
          },
        },
        Object.entries(DOC_SORTS).map(([value, label]) =>
          el("option", { value, selected: value === (settings.madeSort || "new") }, label),
        ),
      ),
    ]),
  ]);
}

/** images: 지금 칸에 보이는 그림들 — 크게 보기에서 앞뒤로 넘긴다 */
function madeRow(entry, key, redraw, images) {
  const { doc, events, last } = entry;
  const isOpen = madeOpen.has(doc.path);
  const picture = isImage(doc);
  const open = () =>
    picture && doc.exists
      ? showImages(images, images.indexOf(entry))
      : openDoc(doc, () => {
          side.openFor = key;
          hooks.close();
        });
  const toggle = () => {
    isOpen ? madeOpen.delete(doc.path) : madeOpen.add(doc.path);
    redraw();
  };
  return el(`div.cv-made-row${doc.exists ? "" : ".gone"}${isOpen ? ".open" : ""}`, {}, [
    el("button.cv-made-open", { type: "button", title: picture ? "크게 보기" : `열기 — ${doc.path}`, onclick: open }, [
      picture ? thumb(doc) : null,
      el("span.cv-made-text", {}, [
        el("strong", {}, doc.name),
        el(
          "span",
          {},
          [
            actionNames(events),
            last ? ` · ${when(last)}` : " · 방금",
            doc.exists ? "" : " · 삭제됨",
          ].join(""),
        ),
      ]),
    ]),
    iconButton(
      isOpen ? "chevronDown" : "chevronRight",
      isOpen ? "접기" : "왜 만들었는지 보기",
      toggle,
    ),
    isOpen ? madeContext(entry, redraw) : null,
  ]);
}

function madeColumn(key) {
  if (!key) return null;
  const indexed = docsOfSession(key);
  const all = [...madeNow(key, indexed), ...indexed];
  if (!all.some(({ doc }) => formatOf(doc) === madeFormat)) madeFormat = "";
  const days = settings.madeDays || "all";
  const shownEntries = sortDocs(
    all.filter(
      ({ doc, last }) => (!madeFormat || formatOf(doc) === madeFormat) && withinDays(last, days),
    ),
    settings.madeSort || "new",
    ({ doc, last }) => ({ name: doc.name, time: last }),
  );
  let aside = null;
  const redraw = () => aside?.isConnected && aside.replaceWith(madeColumn(key));
  const filtered = shownEntries.length !== all.length;
  aside = el("aside.cv-made", {}, [
    el("h4", {}, [
      "이 세션이 만든 것",
      el("span", {}, filtered ? `${shownEntries.length} / ${all.length}` : String(all.length)),
    ]),
    all.length ? madeFilters(all, redraw) : null,
    shownEntries.length
      ? el(
          "div.cv-made-list",
          {},
          shownEntries
            .slice(0, MADE_PAGE)
            .map((entry) => madeRow(entry, key, redraw, shownEntries.filter(({ doc }) => isImage(doc)))),
        )
      : el(
          "p.cv-made-empty",
          {},
          all.length ? "고른 조건에 맞는 문서가 없어요" : "아직 만든 문서가 없어요",
        ),
    shownEntries.length > MADE_PAGE
      ? el(
          "button.ad-show-more",
          { type: "button", onclick: () => hooks.showSession(key) },
          `전부 보기 (${shownEntries.length})`,
        )
      : null,
  ]);
  return aside;
}

async function rename(key, title) {
  const next = await promptDialog("세션 이름 바꾸기", title, "새 이름", "바꾸기");
  if (next === null || next === undefined) return;
  const names = { ...renames() };
  next.trim() ? (names[key] = next.trim()) : delete names[key];
  setSetting("agentRenames", names);
  rerender();
}

function hide(key) {
  setSetting("agentHidden", [...hidden(), key]);
  if (current === key) current = "";
  rerender();
  toast("목록에서 숨겼어요", {
    actionLabel: "실행 취소",
    action: () => unhide(key),
  });
}

/* ── 다른 PC의 대화(원격 웹 화면을 그대로 띄운다) ── */

function showRemote(on) {
  remoteView = IS_ANDROID || on;
  setSetting("agentRemoteView", remoteView);
  rerender();
}

const needsServer = () => IS_ANDROID && (askServer || !remotePageUrl());

/** 휴대폰 첫 화면: PC에서 켠 「원격 제어」의 서버 주소를 받아 그 페이지를 연다 */
function phoneServerForm() {
  const input = el("input.field", {
    type: "url",
    placeholder: "https://codhans-server.내계정.workers.dev",
    value: settings.server?.url || "",
    spellcheck: false,
  });
  const note = el("small", { role: "alert" });
  const open = (event) => {
    event.preventDefault();
    const text = input.value;
    if (!savePhoneServer(text)) {
      note.textContent = "서버 주소를 확인해 주세요";
      return;
    }
    phonePair = text.match(/#pair=\w+/)?.[0] || "";
    askServer = false;
    remoteFrame = null;
    rerender();
  };
  return el("form.rm-address", { onsubmit: open }, [
    el("h3", {}, "PC 에이전트 세션 원격 제어"),
    el("p", {}, "PC 코단스 「원격 제어」의 페어링 창에 보이는 서버 주소를 입력해요. PC가 켜져 있어야 해요."),
    el("label.cl-field", {}, [el("span", {}, "서버 주소"), input, note]),
    el("button.btn.primary", { type: "submit" }, "연결"),
    el("p.rm-or", {}, "아직 연결할 PC가 없다면"),
    el("button.btn.rm-try", { type: "button", onclick: () => showDemo(true) }, "예시로 둘러보기"),
  ]);
}

document.addEventListener("theme-changed", () => {
  const frame = document.querySelector(".rm-frame");
  frame?.contentWindow.postMessage({ theme: settings.theme }, "*");
});

const demoPane = () =>
  el("div.rm-pane.rm-demo", {}, [
    el("iframe.rm-frame", { title: "예시로 둘러보기", src: `/rcdemo.html?theme=${settings.theme}` }),
  ]);

const phoneBar = () =>
  el("header.rm-pane-head", {}, [
    el("span", {}, new URL(remotePageUrl()).host),
    el(
      "button.btn",
      {
        type: "button",
        onclick: () => {
          askServer = true;
          remoteFrame = null;
          rerender();
        },
      },
      "서버 주소 변경",
    ),
  ]);

function remotePane() {
  if (state.demo) return demoPane();
  if (needsServer()) return phoneServerForm();
  remoteFrame ||= el("iframe.rm-frame", {
    title: "다른 PC 원격 제어",
    src: `${remotePageUrl()}?theme=${settings.theme}${phonePair}`,
    allow: "clipboard-write",
  });
  return el("div.rm-pane", {}, [
    IS_ANDROID
      ? phoneBar()
      : el("header.rm-pane-head", {}, [
          el("button.btn", { type: "button", onclick: () => showRemote(false) }, [icon("chevronLeft"), "이 PC의 세션"]),
          el("span", {}, "다른 PC에서 「원격 제어」를 켜고 이 기기를 페어링해요"),
        ]),
    remoteFrame,
  ]);
}

/* ── 「세션」 탭 그리기 ── */

export function renderSessions(host, query, actions) {
  hooks = { rerender: actions.rerender, showSession: actions.showSession, close: actions.close };
  // 새 Codex 대화는 첫 말 뒤 키가 바뀐다 — 고른 대화·옆 칸·붙인 문서를 새 키로 옮긴다
  const real = chat.realKey(current);
  if (real !== current) {
    if (attachments.has(current)) attachments.set(real, attachments.get(current));
    current = real;
    setSetting("agentChat", real);
  }
  side.key = chat.realKey(side.key);
  // 지난번에 보던 세션의 기록이 지워졌으면 빈 「제목 없는 세션」 대신 목록으로 돌아간다
  const sessions = state.data?.sessions || {};
  const vanished =
    state.data && !chat.chatOf(current) && !live.has(current) && (!sessions[current] || sessions[current].gone);
  if (current && (vanished || phantom(current, sessions))) {
    current = "";
    setSetting("agentChat", "");
  }
  host.classList.toggle("remote", remoteView);
  if (remoteView) {
    let shown = remoteFrame && host.contains(remoteFrame);
    if (state.demo) shown = host.querySelector(".rm-demo");
    else if (needsServer()) shown = host.querySelector(".rm-address");
    if (!shown) setChildren(host, remotePane());
    return;
  }
  const oldLog = host.querySelector(".cv-log");
  const atBottom = !oldLog || oldLog.scrollHeight - oldLog.scrollTop - oldLog.clientHeight < 40;
  const keepScroll = oldLog?.scrollTop || 0;
  const keepListScroll = host.querySelector(".ss-list")?.scrollTop || 0;
  const focused = document.activeElement?.classList.contains("cv-input");
  const caret = focused ? document.activeElement.selectionStart : 0;

  host.classList.toggle("listing", listing || !current);
  setChildren(host, sessionList(query), conversation(), madeColumn(current));

  const log = host.querySelector(".cv-log");
  if (log) log.scrollTop = atBottom ? log.scrollHeight : keepScroll;
  const list = host.querySelector(".ss-list");
  if (list) list.scrollTop = keepListScroll;
  if (focused) {
    const input = host.querySelector(".cv-input");
    input?.focus();
    input?.setSelectionRange(caret, caret);
  }
}

/* ── 원격 기기에 보낼 모습(agentremote.js) ── */

const REMOTE_ROWS = 150;
const REMOTE_ITEMS = 80;
const REMOTE_TEXT = 20_000;

/** 내 차례·일하는 중을 먼저, 나머지는 최근 것부터 */
export const remoteReady = () => Boolean(state.data);

export function listForRemote() {
  const order = { mine: 0, working: 1, rest: 2 };
  return rows()
    .map((row) => {
      const kind = stateOf(row);
      return {
        key: row.key,
        agent: row.agent,
        title: row.title,
        state: kind === "mine" || kind === "working" ? kind : "rest",
        last: row.last,
        parent: row.parent,
        link: row.link,
        cwd: row.open?.cwd || row.session.cwd || "",
        held: alsoOpenIn(row.key) ? holderName(alsoOpenIn(row.key)) : "",
      };
    })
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

/** 원격 새 대화에서 고를 폴더: 최근에 쓴 세션의 폴더를 겹치지 않게 */
export function recentFolders(limit = 8) {
  const folders = [];
  for (const row of rows().sort((a, b) => b.last - a.last)) {
    const cwd = row.open?.cwd || row.session.cwd || "";
    if (cwd && !/[\\/]\.claude[\\/]worktrees[\\/]/.test(cwd) && !folders.includes(cwd)) {
      folders.push(cwd);
    }
    if (folders.length === limit) break;
  }
  return folders;
}

export function chatForRemote(key) {
  const session = state.data?.sessions?.[key] || live.get(key) || {};
  const open = chat.chatFor(session, key);
  const clip = (text) => (text && text.length > REMOTE_TEXT ? `${text.slice(0, REMOTE_TEXT)}…` : text);
  return {
    key,
    title: titleOf(key, session, open),
    agent: open.agent,
    status: open.status,
    login: open.login,
    model: open.modelNow || open.model || "",
    options: (({ models, model, efforts, effort, modes, mode }) => ({ models, model, efforts, effort, modes, mode }))(optionsFor(open)),
    held: alsoOpenIn(key) ? holderName(alsoOpenIn(key)) : "",
    items: open.items.slice(-REMOTE_ITEMS).map((item) => ({ ...item, text: clip(item.text) })),
    cards: open.cards,
  };
}

/** 「세션」 탭 숫자: 내 차례인 대화 수 */
export function sessionsCount() {
  return [...chat.chats.values()].filter(chat.needsMe).length || null;
}

/** 다른 프로그램이 쥐고 있는 세션을 다시 읽는다(화면이 열려 있을 때만 10초마다) */
export async function refreshLive() {
  try {
    const entries = await invoke("agent_sessions_live");
    // 같은 세션을 이 앱과 다른 앱이 함께 쥐었으면 다른 앱 쪽을 남긴다(「…에도 열림」 표시용)
    live = new Map();
    for (const entry of entries) {
      if (live.get(entry.session)?.holder !== "hanseditor" && live.has(entry.session)) continue;
      live.set(entry.session, entry);
    }
  } catch {
    live = new Map();
  }
}

export function watchLive(on, rerender) {
  clearInterval(liveTimer);
  if (!on) return;
  refreshLive().then(rerender);
  liveTimer = setInterval(() => refreshLive().then(rerender), 10_000);
}

export const currentChat = () => current;

/* ── 보고함 등 다른 프로그램이 보낸 말(D-10) ── */

listen("agentchat-inbox", async ({ payload }) => {
  const reply = (ok, message = "") =>
    invoke("agentchat_inbox_reply", { id: payload.id, ok, message }).catch(() => {});
  const key = payload.agent === "codex" ? `codex:${payload.session}` : payload.session;
  await refreshLive();
  const session = state.data?.sessions?.[key] || live.get(key);
  const open = chat.chatFor(session, key);
  chat.queueSend(open, payload.text, payload.by || "다른 프로그램");
  reply(true);
});
