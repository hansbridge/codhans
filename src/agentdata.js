// 코단스 — 「에이전트」 화면이 함께 쓰는 자료: 읽은 기록, 답함·본 때 표시, 날짜 글자, 문서 열기 (2026-12-05)
import { openUrl } from "@tauri-apps/plugin-opener";
import { invoke } from "@tauri-apps/api/core";
import { homeDir } from "@tauri-apps/api/path";
import { api, dirname } from "./api.js";
import * as chat from "./agentchat.js";
import { settings, setSetting } from "./store.js";
import { openPath, docEvents } from "./docs.js";
import { el, menu, toast } from "./ui.js";
import { projectName } from "./agentmerge.js";
import { IS_ANDROID } from "./platform.js";
import { describeImages, showImages } from "./agentimages.js";
import { actionName } from "./agentnames.js";

export { projectName };

/** 이 기간 안의 질문만 「기다리는 질문」 숫자에 넣는다. 더 오래된 것은 목록 아래에 접어 둔다. */
export const WAITING_DAYS = 14;

/** 잠가 올리기 쪽이 채운다: 다른 PC에만 있는 문서를 사본으로 열기 */
export const hooks = { openRemote: null };

export const state = {
  data: null,
  /** 다른 기기(다른 PC·휴대폰)에서 내려받은 표시와 기록 */
  remote: { marks: [], devices: [] },
  /** 화면을 연 때 기준의 「새로」 시작 시각 */
  seenBase: 0,
  /** 예시로 둘러보기: PC·서버 없이 정해 둔 기록과 대화를 보인다 */
  demo: false,
};

export function showDemo(on) {
  state.demo = on;
  document.dispatchEvent(new CustomEvent("agent-demo"));
}

/* ── 표시(답함·본 때) ── */

const localMarks = () => settings.agentMarks || { answered: {}, seen: 0 };

export const questionId = (question) => `${question.session}@${question.time}`;

export function answeredAt(question) {
  if (question.answered) return question.answered;
  const id = questionId(question);
  return (
    localMarks().answered[id] ||
    state.remote.marks.map((marks) => marks.answered?.[id]).find(Boolean) ||
    ""
  );
}

export function markAnswered(question, answered = true) {
  if (state.demo) {
    question.answered = answered ? new Date().toISOString() : "";
    document.dispatchEvent(new CustomEvent("agent-marks-changed"));
    return;
  }
  const marks = localMarks();
  const next = { ...marks.answered };
  if (answered) next[questionId(question)] = new Date().toISOString();
  else delete next[questionId(question)];
  setSetting("agentMarks", { ...marks, answered: next });
  document.dispatchEvent(new CustomEvent("agent-marks-changed"));
}

export function lastSeen() {
  return Math.max(localMarks().seen || 0, ...state.remote.marks.map((marks) => marks.seen || 0));
}

export function setSeen(time) {
  setSetting("agentMarks", { ...localMarks(), seen: time });
  document.dispatchEvent(new CustomEvent("agent-marks-changed"));
}

/* ── 질문 ── */

const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();

export function waitingQuestions() {
  if (!state.data) return [];
  return state.data.questions.filter((question) => !answeredAt(question));
}

export function waitingCount() {
  if (!state.data) return settings.agentWaiting || 0;
  const since = daysAgo(WAITING_DAYS);
  return waitingQuestions().filter((question) => question.time >= since).length;
}

/* ── 세션 ── */

export function sessionOf(id) {
  return state.data?.sessions[id] || {};
}

export function sessionTitle(id) {
  return sessionOf(id).title || "제목 없는 세션";
}

export const sessionProject = (id) => projectName(sessionOf(id).cwd);

/* ── 글자 다듬기 ── */

export const plain = (text) => text?.replace(/\*\*|__|`/g, "") || "";

export function dayBucket(time) {
  const date = new Date(time);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const days = Math.floor((today - new Date(date).setHours(0, 0, 0, 0)) / 86_400_000);
  if (days <= 0) return "오늘";
  if (days === 1) return "어제";
  if (days < 7) return "최근 일주일";
  return `${date.getFullYear()}년 ${date.getMonth() + 1}월`;
}

export function clock(time) {
  return new Date(time).toLocaleTimeString("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function shortDate(time) {
  const date = new Date(time);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${sameYear ? "" : `${date.getFullYear()}-`}${month}-${day}`;
}

export function when(time) {
  const date = new Date(time);
  if (Number.isNaN(date.getTime())) return "";
  const bucket = dayBucket(time);
  if (bucket === "오늘" || bucket === "어제") return `${bucket} ${clock(time)}`;
  const sameYear = date.getFullYear() === new Date().getFullYear();
  const day = `${sameYear ? "" : `${date.getFullYear()}년 `}${date.getMonth() + 1}월 ${date.getDate()}일`;
  return `${day} ${clock(time)}`;
}

/** 그림 크게 보기에 함께 보일 것: 한 일·때·세션 이름과 그때의 요청 */
describeImages((entry) => {
  const events = entry.events || entry.doc.events || [];
  const last = events.reduce(
    (latest, event) => (event.time > (latest?.time || "") ? event : latest),
    events[0],
  );
  const turn = (last && state.data?.turns[last.turn]) || {};
  const session = (last && state.data?.sessions[last.session]) || {};
  const actions = [...new Set(events.map((event) => actionName(event.action)))];
  return {
    meta: [actions.join(" · "), last?.time ? when(last.time) : "방금", session.title]
      .filter(Boolean)
      .join(" · "),
    reason: turn.reason || last?.reason || "",
  };
});

/** 거르는 세션과 그 세션이 맡긴 일(자식·손자 세션) */
export function sessionFamily(root) {
  const sessions = state.data?.sessions || {};
  const family = new Set([root]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [key, session] of Object.entries(sessions)) {
      if (!family.has(key) && family.has(session.parent)) {
        family.add(key);
        grew = true;
      }
    }
  }
  return family;
}

/** 세션(과 맡긴 일)이 만들거나 고친 문서, 최근 것부터 */
export function docsOfSession(root) {
  const family = sessionFamily(root);
  const touched = (doc) => doc.events.filter((event) => family.has(event.session));
  return (state.data?.docs || [])
    .map((doc) => {
      const events = touched(doc);
      const last = events.reduce((latest, event) => (event.time > latest ? event.time : latest), "");
      return { doc, events, last };
    })
    .filter((entry) => entry.events.length)
    .sort((a, b) => String(b.last).localeCompare(String(a.last)));
}

/* ── 문서 열기 ── */

export function openDoc(doc, beforeOpen) {
  if (doc.link) return openUrl(doc.path);
  if (doc.device) return hooks.openRemote?.(doc);
  if (IS_ANDROID)
    return toast("PC에 있는 문서라 휴대폰에서는 열지 못해요. 경로는 길게 눌러 복사해요");
  if (!doc.exists) return toast("찾을 수 없는 문서예요. 삭제됐거나 옮겨졌어요");
  if (doc.kind === "이미지") return showImages([doc]);
  beforeOpen?.();
  openPath(doc.path);
}

export function docMenu(doc, x, y, beforeOpen) {
  const items = doc.link
    ? [{ label: "브라우저로 열기", icon: "external", action: () => openUrl(doc.path) }]
    : [
        { label: "열기", icon: "fileText", action: () => openDoc(doc, beforeOpen) },
        {
          label: "기본 프로그램으로 열기",
          icon: "external",
          desktop: true,
          action: () => api.openDefault(doc.path),
        },
        {
          label: "파일 탐색기에서 보기",
          icon: "folder",
          desktop: true,
          action: () => api.revealPath(doc.path),
        },
        {
          label: "이 폴더를 루트로 열기",
          desktop: true,
          icon: "folderInput",
          action: () => {
            beforeOpen?.();
            docEvents.dispatchEvent(new CustomEvent("open-folder", { detail: dirname(doc.path) }));
          },
        },
      ];
  menu(
    [
      ...items,
      "-",
      {
        label: doc.link ? "주소 복사" : "경로 복사",
        icon: "copy",
        action: () => navigator.clipboard.writeText(doc.path),
      },
    ],
    x,
    y,
  );
}

/** 한 턴에서 만진 문서들 */
export function docsOfTurn(turnKey) {
  return state.data?.docs.filter((doc) => doc.events.some((event) => event.turn === turnKey)) || [];
}

/* ── 문서 거르기·정렬: 「이 세션이 만든 것」 칸과 「문서」 탭이 함께 쓴다 (C.05) ── */

export const DAY_RANGES = { all: "전체", today: "오늘", week: "7일", month: "30일" };
export const DOC_SORTS = {
  new: "최신순",
  old: "오래된순",
  name: "이름 가나다순",
  nameDesc: "이름 역순",
};

/** 파일 형식(확장자). 아티팩트 주소처럼 확장자가 없으면 「링크」·「형식 없음」 */
export function formatOf(doc) {
  if (doc.link) return "링크";
  if (doc.kind === "이미지") return "이미지";
  const dot = doc.name.lastIndexOf(".");
  return dot > 0 ? doc.name.slice(dot + 1).toLowerCase() : "형식 없음";
}

/** 형식별 개수, 많은 것부터 */
export function formatCounts(docs) {
  const counts = new Map();
  for (const doc of docs) counts.set(formatOf(doc), (counts.get(formatOf(doc)) || 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}

/** 시각이 비어 있으면 방금 생긴 것으로 본다 */
export function withinDays(time, range) {
  if (!range || range === "all" || !time) return true;
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - ({ today: 0, week: 6, month: 29 }[range] ?? 0));
  return Date.parse(time) >= start.getTime();
}

/** of(항목) → { name, time } 으로 꺼내 정렬한다. 시각 없는 것은 가장 최신 */
export function sortDocs(entries, sort, of) {
  const name = (entry) => of(entry).name;
  const time = (entry) => String(of(entry).time || "\uffff");
  const byName = (a, b) => name(a).localeCompare(name(b), "ko", { numeric: true });
  const compares = {
    old: (a, b) => time(a).localeCompare(time(b)),
    name: byName,
    nameDesc: (a, b) => byName(b, a),
  };
  const compare = compares[sort] || ((a, b) => time(b).localeCompare(time(a)));
  return [...entries].sort(compare);
}

/* ── 문서를 만든 까닭 요약: 단추를 누를 때만 가장 작은 모델로 (C.05) ── */

const SUMMARY_KEY = "hanseditor.docSummaries";
const SUMMARY_LIMIT = 400;
const summaries = JSON.parse(localStorage.getItem(SUMMARY_KEY) || "{}");
const summarizing = new Map();

/** 요약에 넘길 기록: 세션 제목, 요청한 말, 작업 메모, 한 일 */
function contextText(doc, events) {
  const lines = [`파일: ${doc.name}`, `경로: ${doc.path}`];
  const seen = new Set();
  for (const event of events) {
    const turn = state.data?.turns[event.turn] || {};
    const session = state.data?.sessions[event.session] || {};
    const parts = [
      ["세션", session.title],
      ["요청", turn.reason || event.reason],
      ["작업 메모", event.note],
      ["작업 내역", turn.recap],
    ];
    for (const [label, text] of parts) {
      if (!text || seen.has(text)) continue;
      seen.add(text);
      lines.push(`${label}: ${String(text).slice(0, 1500)}`);
    }
  }
  return lines.join("\n").slice(0, 9000);
}

function saveSummary(key, text) {
  summaries[key] = text;
  const keys = Object.keys(summaries);
  for (const old of keys.slice(0, Math.max(0, keys.length - SUMMARY_LIMIT))) delete summaries[old];
  localStorage.setItem(SUMMARY_KEY, JSON.stringify(summaries));
}

/** claude -p가 로그인이 풀렸을 때 내는 말(Not logged in · Please run /login, OAuth token expired 등) */
const LOGIN_LOST = /\/login|not logged in|invalid api key|oauth token|authentication_error/i;
/** 로그인이 풀려 요약하지 못한 문서 */
let loginFor = "";
let loggingIn = false;

function loginLine(retry, redraw) {
  if (loggingIn) return el("p.doc-summary.busy", {}, "브라우저에서 Claude 로그인을 마쳐 주세요");
  const login = async () => {
    loggingIn = true;
    redraw();
    const failed = await chat.loginOnce(await homeDir()).catch((error) => String(error?.message || error));
    loggingIn = false;
    if (failed) {
      toast(failed, { tone: "danger" });
      redraw();
      return;
    }
    loginFor = "";
    retry();
  };
  return el("p.doc-summary.login", {}, [
    "Claude 로그인이 만료됐어요",
    el("button.doc-summary-btn", { type: "button", onclick: login }, "로그인"),
  ]);
}

/** 「AI 한 줄 요약」 단추와 그 결과. 한 번 만든 요약은 문서가 다시 바뀔 때까지 남는다 */
export function summaryBlock(doc, events, last, redraw) {
  if (IS_ANDROID) return null;
  const key = `${doc.path}|${last}`;
  if (summaries[key]) {
    return el("p.doc-summary", {}, [el("b", {}, "AI 요약"), summaries[key]]);
  }
  if (summarizing.has(key)) return el("p.doc-summary.busy", {}, "요약하는 중…");
  const start = () => {
    summarizing.set(key, true);
    redraw();
    invoke("agentchat_summary", { text: contextText(doc, events) })
      .then((text) => saveSummary(key, text))
      .catch((error) => {
        if (LOGIN_LOST.test(String(error))) loginFor = key;
        else toast(`요약하지 못했어요 — ${error}`);
      })
      .finally(() => {
        summarizing.delete(key);
        redraw();
      });
  };
  if (loginFor === key) return loginLine(start, redraw);
  return el(
    "button.doc-summary-btn",
    {
      type: "button",
      title: "가장 작은 모델(Haiku)로 짧게 요약해요. 사용량이 조금 들어요",
      onclick: start,
    },
    "AI로 한 줄 요약",
  );
}
