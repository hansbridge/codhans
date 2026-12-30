// 코단스 — 「에이전트」 화면: 기다리는 질문·새로 생긴 것·내가 한 말·에이전트 문서 (2026-12-04, B 2026-12-05)
import { invoke } from "@tauri-apps/api/core";
import { listen, dirname, errorText } from "./api.js";
import { settings, setSetting } from "./store.js";
import { el, icon, iconButton, setChildren, syncChildren } from "./ui.js";
import { IS_ANDROID } from "./platform.js";
import { bundleOn, bundleDialog, bundleFailure, writeBundle, openBundle } from "./agentbundle.js";
import {
  state,
  plain,
  dayBucket,
  when,
  openDoc,
  docMenu,
  waitingCount,
  lastSeen,
  setSeen,
  sessionTitle,
  projectName,
  sessionFamily,
  DAY_RANGES,
  DOC_SORTS,
  formatOf,
  formatCounts,
  withinDays,
  sortDocs,
  summaryBlock,
  showDemo,
} from "./agentdata.js";
import { renderQuestions, renderNew, renderSaid, newCount, resetSaidPaging } from "./agentviews.js";
import { refreshSessions, renderSessions, sessionsCount, selectChat, side } from "./agentsessions.js";
import { watchLive } from "./sessionrows.js";
import { isImage, isShot, thumb, showImages } from "./agentimages.js";
import { actionName } from "./agentnames.js";
import { sampleData } from "./agentsample.js";
import {
  cloudStatus,
  mergeRemote,
  syncAfterLoad,
  isConnected,
  connectDialog,
  cloudSettingsDialog,
} from "./agentsync.js";

const main = document.getElementById("main");
const host = document.getElementById("agentdocs");

const TABS = {
  sessions: "세션",
  questions: "답을 기다리는 질문",
  new: "최근 활동",
  said: "내가 한 말",
  docs: "문서",
};
const SEARCH_HINT = {
  sessions: "찾기 — 세션 제목, 폴더",
  questions: "찾기 — 질문, 세션 제목",
  new: "찾기 — 세션 제목, 작업 내역, 문서 이름",
  said: "찾기 — 내가 한 말 (예: AI티)",
  docs: "찾기 — 문서 이름, 요청, 세션 제목, 작업 내역",
};
const GROUPS = { project: "프로젝트", kind: "종류", session: "세션", date: "날짜" };
const AGENTS = { all: "전체", claude: "Claude", codex: "Codex" };
const PAGE = 30;
/** 처음 켠 뒤 이만큼 지나서, 그 뒤로는 이 간격으로 낮은 순서로 기록을 읽어 숫자를 맞춘다 */
const FIRST_REFRESH = 90_000;
const REFRESH_EVERY = 15 * 60_000;

let localData = null;
/** 예시로 둘러보는 동안 치워 둔 실제 기록 */
let keptData = null;
let loading = false;
let progress = null;
let failure = "";
let tab = settings.agentTab || "sessions";
const queries = { sessions: "", questions: "", new: "", said: "", docs: "" };
let sessionFilter = "";
let openedAt = 0;
const opened = new Set();
const shown = new Map();
/** 지금 목록에 보이는 그림 — 크게 보기에서 앞뒤로 넘긴다 */
let listedImages = [];

const prefs = () => ({
  group: settings.docsGroup || "project",
  agent: settings.docsAgent || "all",
  missing: Boolean(settings.docsShowMissing),
  days: settings.docsDays || "all",
  format: settings.docsFormat || "",
  sort: settings.docsSort || "new",
});

/** 세션 고르기에 둘 만큼만 — 문서를 만진 세션을 최근 것부터 */
const SESSION_CHOICES = 200;

/* ── 불러오기 ── */

export async function load({ quiet = false, pick = false } = {}) {
  if (loading || (state.demo && !pick)) return;
  if (pick && state.demo) showDemo(false);
  loading = true;
  failure = "";
  if (!quiet) render();
  try {
    if (IS_ANDROID) {
      localData = (await openBundle({ pick })) || localData;
      applyData();
    } else {
      localData = await invoke("agent_docs");
      applyData();
      writeBundle(localData).catch(() => {});
      syncAfterLoad(localData).then(applyData);
    }
  } catch (error) {
    failure = errorText(error);
  }
  loading = false;
  progress = null;
  if (isDocsViewOpen()) render();
  announceCount();
}

/** 이 PC 기록과 다른 기기에서 내려받은 기록을 합쳐 화면 자료로 만든다. */
function applyData() {
  if (!localData) return;
  state.data = prepare(state.demo ? localData : mergeRemote(localData));
  if (isDocsViewOpen()) render();
  announceCount();
  document.dispatchEvent(new CustomEvent("agent-data-ready"));
}

document.addEventListener("agent-demo", () => {
  if (state.demo) {
    keptData = localData;
    localData = sampleData();
    state.seenBase = 0;
  } else {
    localData = keptData;
    keptData = null;
    state.seenBase = lastSeen();
    state.data = null;
  }
  opened.clear();
  sessionFilter = "";
  applyData();
  render();
});

function announceCount() {
  if (state.demo) return;
  const count = waitingCount();
  if (count !== settings.agentWaiting) setSetting("agentWaiting", count);
  document.dispatchEvent(new CustomEvent("docs-view-toggled"));
}

/** 세션·턴 정보를 문서마다 붙이고 찾기용 글자를 미리 만든다. */
function prepare(raw) {
  for (const turn of Object.values(raw.turns)) turn.recap = plain(turn.recap);
  for (const doc of raw.docs) {
    for (const event of doc.events) event.note = plain(event.note);
    doc.last = doc.events[doc.events.length - 1];
    doc.agents = new Set(doc.events.map((event) => raw.sessions[event.session]?.agent || "claude"));
    const words = doc.events.flatMap((event) => {
      const turn = raw.turns[event.turn] || {};
      return [raw.sessions[event.session]?.title, turn.reason, turn.recap, event.note];
    });
    doc.haystack = [doc.name, doc.path, doc.project, doc.kind, ...words].join(" ").toLowerCase();
  }
  return raw;
}

listen("agent-docs-progress", ({ payload }) => {
  progress = payload;
  if (loading && isDocsViewOpen()) renderStatus();
});

document.addEventListener("cloud-connected", () => load());

function openCloud() {
  if (!isConnected()) return connectDialog();
  const projects = new Set(
    Object.values(localData?.sessions || {}).map((session) => projectName(session.cwd)),
  );
  localData?.docs.forEach((doc) => projects.add(doc.project));
  projects.delete("");
  return cloudSettingsDialog([...projects].sort((a, b) => a.localeCompare(b, "ko")));
}

document.addEventListener("agent-marks-changed", () => {
  if (isDocsViewOpen()) render();
  announceCount();
});

/* ── 문서 칸: 고르기·묶기 ── */

/** 「그림 빼고」는 그림이 수천 장이라 문서가 묻힐 때 쓴다 */
const NO_IMAGES = "!이미지";

function matchFormat(doc, format) {
  if (!format) return true;
  if (format === NO_IMAGES) return formatOf(doc) !== "이미지";
  return formatOf(doc) === format;
}

function visibleDocs() {
  const { agent, missing, days, format } = prefs();
  const terms = queries.docs.toLowerCase().split(/\s+/).filter(Boolean);
  const family = sessionFilter ? sessionFamily(sessionFilter) : null;
  return state.data.docs.filter(
    (doc) =>
      (missing || doc.exists) &&
      (agent === "all" || doc.agents.has(agent)) &&
      matchFormat(doc, format) &&
      withinDays(doc.last.time, days) &&
      (!family || doc.events.some((event) => family.has(event.session))) &&
      terms.every((term) => doc.haystack.includes(term)),
  );
}

function groupOf(doc) {
  const { group } = prefs();
  if (group === "kind") return doc.kind;
  if (group === "date") return dayBucket(doc.last.time);
  if (group === "session") return doc.last.session;
  return doc.project || "기타";
}

function groupTitle(key) {
  return prefs().group === "session" ? sessionTitle(key) : key;
}

function groupNote(key, docs) {
  if (prefs().group !== "session") return `${docs.length}개`;
  const session = state.data.sessions[key] || {};
  const agent = session.agent === "codex" ? "Codex" : "Claude";
  const folder = session.cwd ? session.cwd.split("\\").pop() : "";
  return [agent, folder, `${docs.length}개`].filter(Boolean).join(" · ");
}

const nameAndTime = (doc) => ({ name: doc.name, time: doc.last.time });

/** 묶음은 날짜 차례로 늘어놓고, 묶음 안은 고른 정렬대로 */
function grouped(docs) {
  const { sort } = prefs();
  const order = sort === "old" ? "old" : "new";
  const groups = new Map();
  for (const doc of sortDocs(docs, order, nameAndTime)) {
    const key = groupOf(doc);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(doc);
  }
  return [...groups.entries()].map(([key, list]) => [
    key,
    sort === order ? list : sortDocs(list, sort, nameAndTime),
  ]);
}

/** 맡긴 일(자식 세션)은 맡긴 세션으로 올려 센다 */
function rootOf(session) {
  const sessions = state.data.sessions;
  let key = session;
  for (let step = 0; step < 20 && sessions[key]?.parent && sessions[sessions[key].parent]; step++) {
    key = sessions[key].parent;
  }
  return key;
}

function sessionChoices() {
  const latest = new Map();
  for (const doc of state.data.docs) {
    for (const event of doc.events) {
      const root = rootOf(event.session);
      if (String(event.time) > (latest.get(root) || "")) latest.set(root, String(event.time));
    }
  }
  const keys = [...latest.keys()]
    .sort((a, b) => latest.get(b).localeCompare(latest.get(a)))
    .slice(0, SESSION_CHOICES);
  if (sessionFilter && !keys.includes(sessionFilter)) keys.unshift(sessionFilter);
  return keys.map((key) => [key, `${sessionTitle(key)} · ${when(latest.get(key) || "")}`]);
}

function folderOf(doc) {
  if (doc.link) return "claude.ai";
  if (isShot(doc)) return "작업 기록 안의 스크린샷(파일 없음)";
  const folder = dirname(doc.path);
  const at = folder.toLowerCase().indexOf(`\\${doc.project.toLowerCase()}`);
  return at >= 0 ? folder.slice(at + 1) : folder;
}

function actionSummary(doc) {
  const counts = {};
  for (const event of doc.events) counts[event.action] = (counts[event.action] || 0) + 1;
  return Object.entries(counts)
    .map(([action, count]) => `${actionName(action)}${count > 1 ? ` ${count}번` : ""}`)
    .join(" · ");
}

/* ── 문서 칸: 그리기 ── */

// 대화를 이어 붙인 세션은 요청 글이 남지 않아 세션 제목으로 맥락을 대신한다
function reasonLine(turn, session) {
  if (turn?.reason) {
    return el("p.ad-why", {}, [el("span.ad-from", {}, turn.from || "요청"), turn.reason]);
  }
  if (session?.title) return el("p.ad-why", {}, [el("span.ad-from", {}, "세션"), session.title]);
  return el("p.ad-why.empty", {}, "요청 기록이 없어요");
}

// 마무리 요약이 있으면 「한 일」, 없으면 이 문서를 쓰기 직전 에이전트가 남긴 「작업 메모」
function outcomeLine(event, turn) {
  if (turn?.recap && (turn.official || !event.note)) {
    return el("p.ad-recap", {}, ["작업 내역 ", el("span", {}, turn.recap)]);
  }
  if (event.note) return el("p.ad-recap", {}, ["작업 메모 ", el("span", {}, event.note)]);
  return null;
}

/** 같은 요청 아래 묶인 문서 줄: 그 문서를 쓴 이유(작업 메모)를 앞에 둔다 */
function memoLine(event, turn) {
  const memo = event.note || turn?.recap;
  return memo
    ? el("p.ad-why", {}, [el("span.ad-from", {}, event.note ? "작업 메모" : "작업 내역"), memo])
    : el("p.ad-why.empty", {}, "작업 메모가 없어요");
}

function history(doc) {
  return el("ol.ad-history", {}, [
    ...[...doc.events].reverse().map((event) => {
      const session = state.data.sessions[event.session] || {};
      const turn = state.data.turns[event.turn] || {};
      return el("li", {}, [
        el("div.ad-h-head", {}, [
          el("span.ad-h-time", {}, when(event.time)),
          el("strong", {}, actionName(event.action)),
          el(
            "span",
            {},
            `${session.agent === "codex" ? "Codex" : "Claude"} · ${session.title || "제목 없는 세션"}`,
          ),
        ]),
        reasonLine(turn, session),
        event.note ? el("p.ad-recap", {}, ["작업 메모 ", el("span", {}, event.note)]) : null,
        turn.official || (!event.note && turn.recap)
          ? el("p.ad-recap", {}, ["작업 내역 ", el("span", {}, turn.recap)])
          : null,
      ]);
    }),
    el("li.ad-summary", {}, summaryBlock(doc, doc.events, doc.last.time, renderBody)),
  ]);
}

function docRow(doc, underRequest) {
  const turn = state.data.turns[doc.last.turn];
  const session = state.data.sessions[doc.last.session] || {};
  const isOpen = opened.has(doc.path);

  return el(
    `article.ad-doc${doc.exists ? "" : ".gone"}${isOpen ? ".open" : ""}`,
    {
      onclick: (event) => {
        if (event.target.closest("button")) return;
        if (isImage(doc) && doc.exists) showImages(listedImages, listedImages.indexOf(doc));
        else openDoc(doc, hide);
      },
      oncontextmenu: (event) => {
        event.preventDefault();
        docMenu(doc, event.clientX, event.clientY, hide);
      },
    },
    [
      el("div.ad-file", {}, [
        isImage(doc) ? thumb(doc) : null,
        el("strong.ad-name", { title: isShot(doc) ? "" : doc.path }, doc.name),
        el("span.ad-meta", {}, [
          el("span.ad-kind", {}, doc.kind),
          doc.exists ? null : el("span.ad-gone", {}, "삭제됨"),
          el("span", { title: doc.path }, folderOf(doc)),
        ]),
      ]),
      el(
        "div.ad-context",
        {},
        underRequest
          ? [memoLine(doc.last, turn)]
          : [reasonLine(turn, session), outcomeLine(doc.last, turn)],
      ),
      el("div.ad-when", {}, [
        el("span.ad-time", {}, when(doc.last.time)),
        el(
          "button.ad-more",
          {
            type: "button",
            title: "이 문서를 다룬 세션 모두 보기",
            onclick: () => {
              isOpen ? opened.delete(doc.path) : opened.add(doc.path);
              renderBody();
            },
          },
          [actionSummary(doc), icon(isOpen ? "chevronDown" : "chevronRight")],
        ),
        prefs().group === "session"
          ? null
          : el("span.ad-session", { title: session.title || "" }, session.title || ""),
      ]),
      isOpen ? history(doc) : null,
    ],
  );
}

/** 긴 자율 작업은 같은 요청 하나로 문서 수십 개를 쓴다. 이어진 같은 요청은 머리에 한 번만 쓴다. */
function rowsOf(docs) {
  const rows = [];
  let index = 0;
  while (index < docs.length) {
    const reason = state.data.turns[docs[index].last.turn]?.reason || "";
    let end = index + 1;
    while (
      reason &&
      end < docs.length &&
      state.data.turns[docs[end].last.turn]?.reason === reason
    ) {
      end++;
    }
    if (end - index > 1) {
      const turn = state.data.turns[docs[index].last.turn];
      rows.push(
        el("div.ad-req", {}, [
          el("span.ad-from", {}, turn.from || "요청"),
          el("span.ad-req-text", {}, reason),
          el("span.ad-req-count", {}, `문서 ${end - index}개`),
        ]),
        ...docs.slice(index, end).map((doc) => docRow(doc, true)),
      );
    } else {
      rows.push(docRow(docs[index], false));
    }
    index = end;
  }
  return rows;
}

function groupBlock([key, docs]) {
  const limit = shown.get(key) || PAGE;
  return el("section.ad-group", {}, [
    el("header.ad-group-head", {}, [
      el("h3", {}, groupTitle(key)),
      el("span", {}, groupNote(key, docs)),
    ]),
    ...rowsOf(docs.slice(0, limit)),
    docs.length > limit
      ? el(
          "button.ad-show-more",
          {
            type: "button",
            onclick: () => {
              shown.set(key, limit + PAGE * 3);
              renderBody();
            },
          },
          `${docs.length - limit}개 더 보기`,
        )
      : null,
  ]);
}

function segmented(options, value, onPick) {
  return el(
    "div.ad-seg",
    { role: "group" },
    Object.entries(options).map(([key, label]) =>
      el(
        `button${key === value ? ".on" : ""}`,
        { type: "button", onclick: () => onPick(key) },
        label,
      ),
    ),
  );
}

function choiceBox(label, value, options, onPick) {
  return el("label.ad-label", {}, [
    label,
    el(
      "select.ad-select",
      { onchange: (event) => onPick(event.target.value) },
      options.map(([key, text]) => el("option", { value: key, selected: key === value }, text)),
    ),
  ]);
}

function docControls() {
  const { group, agent, missing, days, format, sort } = prefs();
  const pick = (key) => (value) => {
    setSetting(key, value);
    shown.clear();
    render();
  };
  const formats = formatCounts(state.data.docs.filter((doc) => missing || doc.exists));
  if (format && format !== NO_IMAGES && !formats.some(([key]) => key === format)) {
    formats.push([format, 0]);
  }
  const imageCount = formats.find(([key]) => key === "이미지")?.[1] || 0;
  const total = formats.reduce((sum, [, count]) => sum + count, 0);
  return el("div.ad-controls", {}, [
    choiceBox("세션", sessionFilter, [["", "전체"], ...sessionChoices()], (value) =>
      showSession(value),
    ),
    choiceBox(
      "형식",
      format,
      [
        ["", "전체"],
        ...(imageCount ? [[NO_IMAGES, `이미지 제외 (${(total - imageCount).toLocaleString()})`]] : []),
        ...formats.map(([key, count]) => [key, `${key} (${count.toLocaleString()})`]),
      ],
      pick("docsFormat"),
    ),
    el("div.ad-label", {}, ["기간", segmented(DAY_RANGES, days, pick("docsDays"))]),
    choiceBox("정렬", sort, Object.entries(DOC_SORTS), pick("docsSort")),
    el("div.ad-label", {}, ["그룹 기준", segmented(GROUPS, group, pick("docsGroup"))]),
    el("div.ad-label", {}, ["에이전트", segmented(AGENTS, agent, pick("docsAgent"))]),
    el("label.ad-check", {}, [
      el("input", {
        type: "checkbox",
        checked: missing,
        onchange: (event) => pick("docsShowMissing")(event.target.checked),
      }),
      "삭제된 문서 포함",
    ]),
  ]);
}

function renderDocs(list) {
  const docs = visibleDocs();
  const groups = grouped(docs);
  listedImages = groups.flatMap(([, items]) => items).filter((doc) => isImage(doc) && doc.exists);
  setChildren(
    list,
    ...(docs.length ? groups.map(groupBlock) : [el("p.ad-empty", {}, "맞는 문서가 없어요")]),
  );
}

/* ── 화면 틀 ── */

const actions = {
  rerender: () => renderBody(),
  close: () => hide(),
  showSession: (session) => showSession(session),
};

function showSession(session) {
  sessionFilter = session;
  queries.docs = "";
  if (session) setSetting("docsGroup", "date");
  switchTab("docs");
}

function switchTab(next) {
  tab = next;
  setSetting("agentTab", next);
  render();
}

function statusText() {
  if (loading && !state.data) {
    if (IS_ANDROID) return "암호화 파일 여는 중…";
    if (!progress?.total) return "새 기록을 찾는 중…";
    const percent = Math.min(99, Math.floor((progress.done / progress.total) * 100));
    const gb = (bytes) => (bytes / 1024 ** 3).toFixed(1);
    return `작업 기록 읽는 중 ${percent}% (${gb(progress.done)} / ${gb(progress.total)}GB) — 다른 프로그램을 방해하지 않게 낮은 우선순위로 읽어요`;
  }
  if (failure) return `읽지 못했어요 — ${failure}`;
  if (!state.data) return "";
  if (IS_ANDROID) return localData.pc;
  const time = new Date(localData.scanned_at).toLocaleTimeString("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return [cloudStatus(), `${time} 기준`, loading ? "새 기록 읽는 중" : ""]
    .filter(Boolean)
    .join(" · ");
}

/** PC는 처음 읽는 중이거나 읽지 못했을 때만 글로 보이고, 평소에는 「다시 읽기」 단추 설명에 둔다 */
const statusLine = () => (IS_ANDROID || failure || (loading && !state.data) ? statusText() : "");

function renderStatus() {
  const node = host.querySelector(".ad-status");
  if (node) node.textContent = statusLine();
  const button = host.querySelector(".ad-reload");
  if (button) button.title = reloadTitle();
  host.classList.toggle("busy", loading);
}

function tabCount(key) {
  if (key === "sessions") return sessionsCount();
  if (!state.data) return null;
  if (key === "questions") return waitingCount() || null;
  if (key === "new") return newCount(state.seenBase) || null;
  if (key === "docs") return state.data.docs.filter((doc) => doc.exists).length;
  return null;
}

/** 숫자가 할 일을 뜻하는 칸. 「문서」 숫자는 가진 개수라 강조하지 않는다 */
const isHot = (key) => key === "sessions" || key === "questions" || key === "new";

/** 휴대폰 아래 메뉴가 그리는 칸들 */
export const agentTabs = () =>
  Object.keys(TABS).map((key) => ({
    key,
    title: TABS[key],
    on: key === tab,
    count: (isHot(key) && tabCount(key)) || 0,
    open: () => switchTab(key),
  }));

function tabBar() {
  const search = el("input.field.ag-find", {
    placeholder: SEARCH_HINT[tab],
    value: queries[tab],
    spellcheck: false,
  });
  let timer = 0;
  search.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      queries[tab] = search.value;
      shown.clear();
      resetSaidPaging();
      renderBody();
    }, 160);
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && search.value) {
      event.stopPropagation();
      search.value = queries[tab] = "";
      renderBody();
    }
  });

  const tabs = Object.entries(TABS).map(([key, label]) => {
    const count = tabCount(key);
    const hot = isHot(key) && count;
    return el(
      `button.ag-tab${key === tab ? ".on" : ""}${hot ? ".hot" : ""}`,
      { type: "button", onclick: () => switchTab(key) },
      [label, count ? el("b", {}, count.toLocaleString()) : null],
    );
  });
  // 휴대폰에서 찾을 자료가 없는 칸은 이 줄을 통째로 접는다(칸 이름은 아래 메뉴에 있다)
  const bare = tab === "sessions" || !state.data;
  return el(`nav.ag-tabs${bare ? ".bare" : ""}`, {}, [
    el("div.ag-tablist", {}, tabs),
    IS_ANDROID ? null : el("span.ad-status", {}, statusLine()),
    search,
    el("div.ad-actions", {}, headActions()),
  ]);
}

function renderBody() {
  const list = lists[tab];
  if (!list?.isConnected) return;
  const scroll = list.scrollTop;
  if (tab === "sessions") {
    renderSessions(list, queries.sessions, actions);
    return;
  }
  if (!state.data) {
    setChildren(list, IS_ANDROID && !loading ? phoneEmpty() : el("p.ad-empty", {}, emptyText()));
    return;
  }
  if (tab === "questions") renderQuestions(list, queries.questions, actions);
  else if (tab === "new") renderNew(list, queries.new, state.seenBase, actions);
  else if (tab === "said") renderSaid(list, queries.said);
  else renderDocs(list);
  list.scrollTop = scroll;
}

const emptyText = () =>
  loading && !IS_ANDROID ? "처음 한 번은 모든 작업 기록을 읽느라 몇 분 걸려요. 다음부터는 새 기록만 읽어요." : "";

function phoneEmpty() {
  return el("div.ad-empty", {}, [
    el(
      "p",
      {},
      "PC 코단스 「AI」의 「휴대폰용 암호화 파일」 버튼으로 파일을 켜 두면, 그 파일을 여기서 열 수 있어요.",
    ),
    el(
      "button.btn.primary",
      { type: "button", onclick: () => load({ pick: true }) },
      "암호화 파일 열기",
    ),
    el("button.btn", { type: "button", onclick: () => showDemo(true) }, "예시로 둘러보기"),
  ]);
}

const reloadTitle = () => ["새 기록 다시 읽기", statusText()].filter(Boolean).join(" — ");

function headActions() {
  if (IS_ANDROID) {
    return [
      iconButton("folder", "다른 암호화 파일 열기", () => load({ pick: true })),
      iconButton("refresh", "다시 읽기", () => load()),
    ];
  }
  const bundleTitle = bundleFailure()
    ? `휴대폰용 암호화 파일 — 쓰지 못했어요: ${bundleFailure()}`
    : bundleOn()
      ? "휴대폰용 암호화 파일 — 켜짐"
      : "휴대폰용 암호화 파일 만들기";
  return [
    iconButton(
      "phone",
      bundleTitle,
      () => bundleDialog(localData).then(render),
      [bundleOn() && "on", bundleFailure() && "fail"].filter(Boolean).join("."),
    ),
    isConnected()
      ? iconButton("cloud", "다른 기기와 동기화 설정", openCloud, "on")
      : iconButton("cloud", "다른 기기와 동기화 — 내 서버를 거쳐 회사·집 PC 자료를 함께 봐요", openCloud),
    iconButton("refresh", reloadTitle(), () => load(), "ad-reload"),
    iconButton("close", "닫기 (Esc)", hide),
  ];
}

/** 휴대폰: 보고 있는 내용이 어느 PC의 언제 것인지. 오늘 것이 아니면 주황으로. 세션 칸은 PC와 바로 이어져 두지 않는다 */
function freshLine() {
  if (!IS_ANDROID || tab === "sessions") return null;
  if (failure || (loading && !state.data)) return el("p.ad-fresh.ad-status", {}, statusText());
  if (!state.data || !localData?.made) return null;
  const old = dayBucket(localData.made) !== "오늘";
  return el(`p.ad-fresh${old ? ".old" : ""}`, {}, [
    `${localData.pc} 마지막 동기화`,
    el("strong", {}, when(localData.made)),
  ]);
}

const demoLine = () =>
  el("p.ad-demo", {}, [
    el("span", {}, "예시 화면이에요"),
    el("button.btn", { type: "button", onclick: () => showDemo(false) }, "나가기"),
  ]);

/** 탭마다의 본문 칸. 한 번 만들어 계속 써서, 새 기록을 읽어도 쓰던 글과 읽던 자리가 남는다 */
const lists = {};

function render() {
  const focused = document.activeElement?.classList.contains("ag-find");
  lists[tab] ||= el(`div.ad-list.tab-${tab}`);
  syncChildren(
    host,
    [
      state.demo ? demoLine() : freshLine(),
      tabBar(),
      tab === "docs" && state.data ? docControls() : null,
      lists[tab],
    ].filter(Boolean),
  );
  // 좁은 화면에서는 칸 이름 줄이 옆으로 밀린다 — 고른 칸의 이름이 늘 보이게
  host.querySelector(".ag-tab.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  host.classList.toggle("busy", loading);
  renderBody();
  if (focused) host.querySelector(".ag-find")?.focus();
  document.dispatchEvent(new CustomEvent("agent-tabs-changed"));
}

/* ── 보이기·숨기기 ── */

export const isDocsViewOpen = () => main.classList.contains("docs-view");

export function showDocsView() {
  openedAt = Date.now();
  state.seenBase = lastSeen();
  main.classList.add("docs-view");
  host.hidden = false;
  render();
  // 휴대폰은 찾기 칸에 바로 들어가면 자판이 올라와 목록을 가린다
  if (!IS_ANDROID) host.querySelector(".ag-find")?.focus();
  load();
  watchLive(true, () => tab === "sessions" && renderBody());
  document.dispatchEvent(new CustomEvent("docs-view-toggled"));
}

export function hide() {
  if (!isDocsViewOpen()) return;
  // 예시는 이 화면을 닫으면 끝난다. 예시 숫자가 AI 버튼에 남지 않게 한다
  const wasDemo = state.demo;
  main.classList.remove("docs-view");
  host.hidden = true;
  // 「새로」는 이 화면을 마지막으로 보신 때부터 센다
  if (wasDemo) showDemo(false);
  else if (openedAt) setSeen(openedAt);
  sessionFilter = "";
  watchLive(false);
  document.dispatchEvent(new CustomEvent("docs-view-toggled"));
}

/** 「세션」 탭을 열고 그 대화를 고른다(문서 옆 칸의 「세션 화면에서 보기」) */
export function showSessionChat(key) {
  tab = "sessions";
  setSetting("agentTab", "sessions");
  selectChat(key);
  isDocsViewOpen() ? render() : showDocsView();
}

export function toggleDocsView() {
  isDocsViewOpen() ? hide() : showDocsView();
}

/** 대화가 바뀌었을 때: 세션 탭이면 목록·대화를, 늘 탭 숫자와 AI 버튼 숫자를 고친다 */
let lastChatCount = 0;
export function refreshChats(changed) {
  side.paint(changed);
  if (isDocsViewOpen()) {
    if (tab === "sessions") refreshSessions(changed);
    const tabs = host.querySelector(".ag-tablist");
    const count = sessionsCount();
    const button = tabs?.firstElementChild;
    if (button) {
      button.classList.toggle("hot", Boolean(count));
      button.querySelector("b")?.remove();
      if (count) button.append(el("b", {}, String(count)));
    }
  }
  const count = sessionsCount() || 0;
  if (count !== lastChatCount) {
    lastChatCount = count;
    document.dispatchEvent(new CustomEvent("docs-view-toggled"));
  }
}

/** 화면을 열지 않아도 AI 버튼 숫자가 맞게, 낮은 순서로 기록을 읽는다. */
export function startBackgroundRefresh() {
  const quietLoad = () => (isDocsViewOpen() || loading ? null : load({ quiet: true }));
  setTimeout(() => state.data || quietLoad(), FIRST_REFRESH);
  setInterval(quietLoad, REFRESH_EVERY);
  // 원격 이어 하기가 켜져 있으면 기기에 보낼 목록이 있어야 해서 기다리지 않고 읽는다
  document.addEventListener("agent-data-wanted", () => state.data || quietLoad());
}

host.addEventListener("keydown", (event) => {
  if (event.key === "Escape") hide();
});

document.addEventListener("agent-bundle-state", () => {
  host.querySelectorAll(".ad-actions").forEach((node) => setChildren(node, ...headActions()));
});
