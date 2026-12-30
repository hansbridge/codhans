// 코단스 — 세션 자료: 두 에이전트의 세션을 한 목록으로 모으고, 이름·상태·소속·다른 앱에 열린 곳을 정한다 (2026-12-30)
import { invoke } from "@tauri-apps/api/core";
import * as chat from "./agentchat.js";
import { state } from "./agentdata.js";
import { agentName } from "./agentnames.js";
import { projectName } from "./agentmerge.js";
import { setSetting, settings } from "./store.js";

const LIVE_EVERY = 10_000;
const HOLDERS = {
  "claude-desktop": "Claude 앱",
  hanseditor: "다른 코단스 창",
  cli: "터미널",
  "sdk-cli": "다른 프로그램",
  "sdk-ts": "다른 프로그램",
  codex: "Codex",
  vscode: "VS Code",
};

/** 다른 프로그램이 지금 쥐고 있는 세션: 키 → { holder, status, … } */
let live = new Map();
let liveTimer = 0;

export const isLive = (key) => live.has(key);

/** 기록에서 읽은 세션. 기록에 아직 없으면 지금 켜져 있는 프로그램이 알려 준 것 */
export const sessionFor = (key) => state.data?.sessions?.[key] || live.get(key) || {};

/** 다른 프로그램이 쥐고 있는 세션을 다시 읽는다 */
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

/** 화면이 열려 있는 동안만 되풀이해 읽는다 */
export function watchLive(on, rerender) {
  clearInterval(liveTimer);
  if (!on) return;
  refreshLive().then(rerender);
  liveTimer = setInterval(() => refreshLive().then(rerender), LIVE_EVERY);
}

/**
 * 이 앱에서 이어 쓰는 중이어도 Claude 앱 등 다른 프로그램이 함께 열어 둔 세션.
 * Codex와 다른 코단스 창은 이 앱이 연 것과 가를 수 없어, 이 앱이 닫혀 있을 때만 본다.
 */
export function alsoOpenIn(key) {
  const entry = live.get(key);
  if (!entry) return "";
  const own = entry.holder === "hanseditor" || entry.agent === "codex";
  const open = chat.chatOf(key);
  if (own && open && open.status !== "closed") return "";
  return HOLDERS[entry.holder] || entry.holder;
}

/* ── 이름·숨김 ── */

export const hiddenKeys = () => new Set(settings.agentHidden || []);

export function setHidden(key, on) {
  const others = [...hiddenKeys()].filter((item) => item !== key);
  setSetting("agentHidden", on ? [...others, key] : others);
}

export function titleOf(key) {
  const open = chat.chatOf(key);
  return (
    settings.agentRenames?.[key] ||
    open?.title ||
    sessionFor(key).title ||
    live.get(key)?.name ||
    "제목 없는 세션"
  );
}

export function setTitle(key, title) {
  const { [key]: _, ...others } = settings.agentRenames || {};
  setSetting("agentRenames", title.trim() ? { ...others, [key]: title.trim() } : others);
}

/* ── 사이드세션: 본세션과의 관계 ── */

/** 사이드세션이면 { parent, from: 이어받은 방식 } */
export const sideLinkOf = (key) => settings.sideLinks?.[key] || null;

export function setSideLink(key, link) {
  const { [key]: _, ...others } = settings.sideLinks || {};
  setSetting("sideLinks", link ? { ...others, [key]: link } : others);
}

/** 새 대화는 첫 메시지 뒤에 키가 정해진다. 임시 키로 적어 둔 관계를 새 키로 옮긴다 */
export function followKey(from, to) {
  const links = settings.sideLinks || {};
  const stale = links[from] || Object.values(links).some((link) => link.parent === from);
  if (!stale) return;
  const moved = Object.entries(links).map(([key, link]) => [
    key === from ? to : key,
    link.parent === from ? { ...link, parent: to } : link,
  ]);
  setSetting("sideLinks", Object.fromEntries(moved));
}

/* ── 한 줄마다의 자료 ── */

/** 다시 열기만 한 지난 대화는 그 시각으로 올리지 않는다 — 실제로 말이 오간 때만 */
function lastOf(key, session, open) {
  const times = [
    open?.isNew ? open.lastActive : open?.activeAt,
    Date.parse(live.get(key)?.updated || "") || 0,
    Date.parse(session.last || session.started || "") || 0,
  ];
  return Math.max(...times.map((time) => time || 0));
}

/** 기록이 없는 키로 연 빈 대화(지난번 보내지 않고 닫은 새 대화 등) */
export function isPhantom(key) {
  const open = chat.chatOf(key);
  if (!open?.missing || state.data?.sessions?.[key] || live.has(key)) return false;
  return open.items.every((item) => item.old);
}

const agentOf = (key) => (key.startsWith("codex:") ? "codex" : "claude");

export function rowOf(key) {
  const session = sessionFor(key);
  const open = chat.chatOf(key);
  const side = sideLinkOf(key);
  return {
    key,
    session,
    open,
    agent: open?.agent || session.agent || agentOf(key),
    title: titleOf(key),
    cwd: open?.cwd || session.cwd || "",
    last: lastOf(key, session, open),
    parent: side?.parent || session.parent || "",
    link: side ? "side" : session.link || "",
  };
}

/** 목록에 올릴 세션들. 자동 승인 검토 세션과 기록이 지워져 이어 쓸 수 없는 세션은 뺀다 */
export function rows() {
  const sessions = state.data?.sessions || {};
  const gone = hiddenKeys();
  const erased = (key) =>
    sessions[key]?.gone && !live.has(key) && (chat.chatOf(key)?.status || "closed") === "closed";
  const keys = new Set([...Object.keys(sessions), ...live.keys(), ...chat.chats.keys()]);
  return [...keys]
    .filter((key) => !gone.has(key) && sessions[key]?.link !== "review")
    .filter((key) => !erased(key) && !isPhantom(key))
    .map(rowOf);
}

export const hiddenRows = () =>
  [...hiddenKeys()].filter((key) => state.data?.sessions?.[key] || live.has(key)).map(rowOf);

/** 「mine」 사용자를 기다림 · 「working」 작업 중 · 「rest」 */
export function stateOf({ key, open }) {
  if (open && chat.needsMe(open)) return "mine";
  if (open && (open.status === "working" || open.status === "starting")) return "working";
  // 이 앱이 띄운 대화는 그 상태가 맞다 — 기록 파일이 막 바뀌었다고 「작업 중」으로 보지 않는다
  if (open && open.status !== "closed") return "rest";
  return live.get(key)?.status === "busy" ? "working" : "rest";
}

export function matches(row, terms) {
  const text = [row.title, row.cwd, row.agent].join(" ").toLowerCase();
  return terms.every((term) => text.includes(term));
}

export const placeName = (row) => [agentName(row.agent), projectName(row.cwd) || ""];

/** 최근에 쓴 세션의 폴더를 겹치지 않게 */
export function recentFolders(limit = 8) {
  const folders = [];
  for (const { cwd } of rows().sort((a, b) => b.last - a.last)) {
    if (cwd && !/[\\/]\.claude[\\/]worktrees[\\/]/.test(cwd) && !folders.includes(cwd)) {
      folders.push(cwd);
    }
    if (folders.length === limit) break;
  }
  return folders;
}
