// 코단스 — 「에이전트」 화면의 세 칸: 답을 기다리는 질문, 새로 생긴 것, 내가 한 말 (2026-12-05)
import {
  WAITING_DAYS,
  state,
  markAnswered,
  questionId,
  waitingQuestions,
  sessionOf,
  sessionTitle,
  sessionProject,
  plain,
  dayBucket,
  clock,
  shortDate,
  when,
  openDoc,
  docMenu,
  docsOfTurn,
} from "./agentdata.js";
import { cleanSaid, lastSaidBefore, relatedSaid } from "./agentmerge.js";
import { el, setChildren, toast } from "./ui.js";
import { chats } from "./agentchat.js";

const clip = (text, length) => (text.length > length ? `${text.slice(0, length)}…` : text);

const PAGE = 60;
const opened = new Set();
let showOld = false;
let saidLimit = PAGE;

/* ── 찾기 ── */

const termsOf = (query) => query.toLowerCase().split(/\s+/).filter(Boolean);
const matches = (text, terms) => terms.every((term) => text.toLowerCase().includes(term));

/** 찾은 낱말에 표시를 붙인다. 긴 글은 첫 낱말 둘레만 잘라 보여 준다. */
function highlighted(text, terms, around = 0) {
  let body = text;
  if (around && terms.length) {
    const at = body.toLowerCase().indexOf(terms[0]);
    if (at > around) body = "… " + body.slice(at - around);
  }
  if (!terms.length) return [body];
  const pattern = new RegExp(
    `(${terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`,
    "gi",
  );
  return body.split(pattern).map((part, index) => (index % 2 ? el("mark", {}, part) : part));
}

/* ── 답을 기다리는 질문 ── */

function age(time) {
  const bucket = dayBucket(time);
  if (bucket === "오늘" || bucket === "어제") {
    return el("div.ag-age", {}, [bucket, el("small", {}, clock(time))]);
  }
  const today = new Date().setHours(0, 0, 0, 0);
  const days = Math.round((today - new Date(time).setHours(0, 0, 0, 0)) / 86_400_000);
  return el("div.ag-age.old", {}, [
    `${days}일째`,
    el("small", {}, `${shortDate(time)} ${clock(time)}`),
  ]);
}

function docLinks(docs, onOpen) {
  return docs.slice(0, 6).flatMap((doc, index) => [
    index ? " · " : "",
    el(
      "button.ag-link",
      {
        type: "button",
        title: doc.path,
        onclick: () => openDoc(doc, onOpen),
        oncontextmenu: (event) => {
          event.preventDefault();
          docMenu(doc, event.clientX, event.clientY, onOpen);
        },
      },
      doc.name,
    ),
  ]);
}

function questionContext(question, actions) {
  const turn = state.data.turns[question.turn];
  const docs = docsOfTurn(question.turn);
  const last = lastSaidBefore(state.data, question);
  const related = relatedSaid(state.data, question).filter((said) => said !== last);
  const said = last
    ? [
        el("span.ag-from", {}, `${shortDate(last.time)} ${clock(last.time)}`),
        clip(cleanSaid(last.text), 400),
      ]
    : [el("span.ag-none", {}, "메시지 기록이 없어요")];

  return [
    el("dl.ag-ctx", {}, [
      el("dt", {}, "진행 중이던 작업"),
      el("dd", {}, plain(turn?.recap) || el("span.ag-none", {}, "요약이 없어요")),
      el("dt", {}, "직전 요청"),
      el("dd", {}, said),
      el("dt", {}, "수정한 문서"),
      el("dd", {}, docs.length ? docLinks(docs, actions.close) : el("span.ag-none", {}, "없음")),
      el("dt", {}, "이전 요청"),
      el(
        "dd",
        {},
        related.length
          ? related.map((item) =>
              el("span.ag-said", {}, [
                el("span", {}, shortDate(item.time)),
                clip(cleanSaid(item.text), 160),
              ]),
            )
          : el("span.ag-none", {}, "같은 주제의 이전 요청을 찾지 못했어요"),
      ),
    ]),
    el("div.ag-acts", {}, [
      el(
        "button.ag-act.primary",
        {
          type: "button",
          onclick: () => {
            markAnswered(question);
            toast("답한 것으로 표시했어요", {
              actionLabel: "실행 취소",
              action: () => markAnswered(question, false),
            });
          },
        },
        "답한 것으로 표시",
      ),
      el(
        "button.ag-act",
        { type: "button", onclick: () => actions.showSession(question.session) },
        "이 세션 문서 보기",
      ),
      el(
        "button.ag-act",
        {
          type: "button",
          onclick: () => {
            navigator.clipboard.writeText(question.ask);
            toast("질문 문장을 복사했어요");
          },
        },
        "질문 문장 복사",
      ),
    ]),
  ];
}

function questionRow(question, actions) {
  const id = questionId(question);
  const isOpen = opened.has(id);
  const session = sessionOf(question.session);
  return el(`article.ag-q${isOpen ? ".open" : ""}`, {}, [
    age(question.time),
    el(
      "button.ag-q-main",
      {
        type: "button",
        onclick: () => {
          isOpen ? opened.delete(id) : opened.add(id);
          actions.rerender();
        },
      },
      [
        el("span.ag-ask", {}, plain(question.ask)),
        el("span.ag-meta", {}, [
          session.agent === "codex" ? "Codex · " : "",
          sessionTitle(question.session),
          question.device ? ` · ${question.device}` : "",
        ]),
      ],
    ),
    el("div.ag-proj", {}, sessionProject(question.session)),
    ...(isOpen ? questionContext(question, actions) : []),
  ]);
}

export function questionsCount() {
  const since = new Date(Date.now() - WAITING_DAYS * 86_400_000).toISOString();
  return waitingQuestions().filter((question) => question.time >= since).length;
}

export function renderQuestions(host, query, actions) {
  const terms = termsOf(query);
  const since = new Date(Date.now() - WAITING_DAYS * 86_400_000).toISOString();
  const waiting = waitingQuestions()
    .filter((question) => matches(`${question.ask} ${sessionTitle(question.session)}`, terms))
    .sort((a, b) => a.time.localeCompare(b.time));
  const recent = waiting.filter((question) => question.time >= since);
  const old = waiting.filter((question) => question.time < since).reverse();

  setChildren(
    host,
    el(
      "p.ag-sub",
      {},
      "오래 기다린 순서예요. 질문 뒤에 그 세션에 메시지를 보내면 목록에서 빠져요.",
    ),
    ...(recent.length
      ? recent.map((question) => questionRow(question, actions))
      : [el("p.ad-empty", {}, terms.length ? "맞는 질문이 없어요" : "기다리는 질문이 없어요")]),
    old.length
      ? el(
          "button.ad-show-more",
          {
            type: "button",
            onclick: () => {
              showOld = !showOld;
              actions.rerender();
            },
          },
          showOld
            ? `${WAITING_DAYS}일보다 오래된 질문 접기`
            : `${WAITING_DAYS}일보다 오래된 질문 ${old.length}개`,
        )
      : null,
    ...(showOld ? old.map((question) => questionRow(question, actions)) : []),
  );
}

/* ── 새로 생긴 것 ── */

function activitySince(base) {
  const bySession = new Map();
  for (const [key, turn] of Object.entries(state.data.turns)) {
    const time = turn.ended || turn.time;
    if (!turn.session || time <= base) continue;
    if (!bySession.has(turn.session)) bySession.set(turn.session, []);
    bySession.get(turn.session).push({ key, ...turn, last: time });
  }

  const touched = new Map();
  for (const doc of state.data.docs) {
    for (const event of doc.events) {
      if (event.time <= base) continue;
      if (!touched.has(event.session)) touched.set(event.session, new Map());
      touched.get(event.session).set(doc.path, doc);
    }
  }

  return [...bySession.entries()]
    .map(([session, turns]) => {
      turns.sort((a, b) => a.last.localeCompare(b.last));
      const latest = turns[turns.length - 1];
      const official = [...turns].reverse().find((turn) => turn.official && turn.recap);
      const asks = waitingQuestions().filter(
        (question) => question.session === session && question.time > base,
      );
      return {
        session,
        last: latest.last,
        did: plain(official?.recap || latest.recap),
        docs: [...(touched.get(session)?.values() || [])],
        asks,
      };
    })
    .sort((a, b) => b.last.localeCompare(a.last));
}

export function newCount(base) {
  return state.data ? activitySince(baseTime(base)).length : 0;
}

const baseTime = (base) => new Date(base || Date.now() - 86_400_000).toISOString();

export function renderNew(host, query, base, actions) {
  const since = baseTime(base);
  const terms = termsOf(query);
  const items = activitySince(since).filter((item) =>
    matches(
      `${sessionTitle(item.session)} ${item.did} ${item.docs.map((doc) => doc.name).join(" ")}`,
      terms,
    ),
  );
  const changes = items.reduce((sum, item) => sum + item.docs.length, 0);
  const lead = base ? `마지막 확인 이후(${when(since)})` : "지난 하루";

  setChildren(
    host,
    el("p.ag-sum", {}, [
      `${lead} `,
      el("b", {}, `세션 ${items.length}개`),
      "에서 작업했고, 문서 ",
      el("b", {}, `${changes}개`),
      "를 생성·수정했어요.",
    ]),
    ...(items.length
      ? items.map((item) =>
          el("article.ag-s", {}, [
            el("div.ag-when", {}, [
              dayBucket(item.last) === "오늘" ? clock(item.last) : when(item.last),
              el("small", {}, sessionProject(item.session)),
            ]),
            el("div", {}, [
              el(
                "button.ag-title",
                { type: "button", onclick: () => actions.showSession(item.session) },
                sessionTitle(item.session),
              ),
              el("p.ag-did", {}, item.did || el("span.ag-none", {}, "아직 마무리 요약이 없어요")),
              item.docs.length || item.asks.length
                ? el(
                    "p.ag-out",
                    {},
                    [
                      item.docs.length
                        ? [
                            `문서 ${item.docs.length}개 — `,
                            ...docLinks(item.docs, actions.close),
                            item.docs.length > 6 ? ` 외 ${item.docs.length - 6}개` : "",
                          ]
                        : "",
                      ...item.asks.map((question) =>
                        el("span.ag-left", {}, `남긴 질문 「${plain(question.ask)}」`),
                      ),
                    ].flat(),
                  )
                : null,
            ]),
          ]),
        )
      : [el("p.ad-empty", {}, "그 뒤로 새 활동이 없어요")]),
  );
}

/* ── 내가 한 말 ── */

/**
 * 기록 색인에 이 앱에서 방금 보낸 말을 더한다. 색인은 몇 분마다 다시 읽어
 * 그 사이 코단스에서 보낸 말이 빠져 보였다(C.08)
 */
function allSaid() {
  // 색인에 이미 든 말: 같은 세션에서 몇 초 안에 남은 말(첨부 줄 때문에 글이 조금 다를 수 있다)
  const indexed = new Map();
  for (const said of state.data.said) {
    if (!indexed.has(said.session)) indexed.set(said.session, []);
    indexed.get(said.session).push(Date.parse(said.time));
  }
  const already = (session, time) => (indexed.get(session) || []).some((known) => Math.abs(known - time) < 15_000);
  // 지난 대화로 다시 깐 말(old)도 색인을 읽은 뒤의 것이면 넣는다 — 다른 앱 말을 다시 읽어 온 경우
  const scanned = Date.parse(state.data.scanned_at || "") || 0;
  const fresh = [];
  for (const chat of chats.values()) {
    for (const item of chat.items) {
      const time = Date.parse(item.time);
      if (item.role !== "me" || !item.text?.trim() || (item.old && time <= scanned)) continue;
      if (already(chat.key, time)) continue;
      fresh.push({ time: item.time, text: item.text, session: chat.key, title: chat.title });
    }
  }
  if (!fresh.length) return state.data.said;
  return [...fresh, ...state.data.said].sort((a, b) => b.time.localeCompare(a.time));
}

export function renderSaid(host, query) {
  const terms = termsOf(query);
  const everything = allSaid();
  const found = terms.length ? everything.filter((said) => matches(said.text, terms)) : everything;
  const sessions = new Set(found.map((said) => said.session));
  const first = found[found.length - 1];

  const summary = terms.length
    ? found.length
      ? [
          `${when(first.time).replace(/ \d+:\d+$/, "")}부터 `,
          el("b", {}, `${found.length.toLocaleString()}번`),
          ` · 세션 ${sessions.size}개`,
        ]
      : ["검색 결과가 없어요"]
    : [`내가 한 말 ${everything.length.toLocaleString()}건 · 최신순`];

  setChildren(
    host,
    el("p.ag-sum", {}, summary),
    ...found
      .slice(0, saidLimit)
      .map((said) =>
        el("article.ag-w", {}, [
          el("div.ag-d", {}, [shortDate(said.time), el("small", {}, clock(said.time))]),
          el("div", {}, [
            said.reply_to && said.text.length < 40
              ? el("p.ag-reply", {}, `「${plain(said.reply_to)}」에 답함`)
              : null,
            el("p.ag-text", {}, highlighted(said.text, terms, 60)),
          ]),
          el("div.ag-where", {}, said.title || sessionTitle(said.session)),
        ]),
      ),
    found.length > saidLimit
      ? el(
          "button.ad-show-more",
          {
            type: "button",
            onclick: (event) => {
              saidLimit += PAGE * 3;
              renderSaid(host, query);
              event.stopPropagation();
            },
          },
          `${(found.length - saidLimit).toLocaleString()}개 더 보기`,
        )
      : null,
  );
}

export function resetSaidPaging() {
  saidLimit = PAGE;
}
