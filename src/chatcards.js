// 코단스 — 대화 속 확인 카드: 허용 요청·질문·로그인. 답을 받는 동안에도 고르던 답이 남도록 카드마다 한 번만 만든다 (2026-12-30)
import * as chat from "./agentchat.js";
import { timeAgo } from "./agentnames.js";
import { settings } from "./store.js";
import { el, icon } from "./ui.js";

const byName = () => settings.remoteDevice || "";

const headLine = (title, at) =>
  el("div.cv-card-head", {}, [
    el("strong", {}, title),
    el("time", { dataset: { at } }, timeAgo(at)),
  ]);

/* ── 허용 요청 ── */

function permissionCard(open, card) {
  const reply = (choice) => () => chat.answer(open, card, choice, byName());
  return el("section.cv-card", {}, [
    headLine(`허용할까요 — ${card.title}`, card.at),
    card.detail ? el("pre.cv-detail", {}, card.detail) : null,
    card.reason ? el("p", {}, card.reason) : null,
    el("div.cv-card-actions", {}, [
      el("button.btn.primary", { type: "button", onclick: reply("allow") }, "허용"),
      card.always
        ? el("button.btn", { type: "button", onclick: reply("always") }, "이 세션에서 항상 허용")
        : null,
      el("button.btn", { type: "button", onclick: reply("deny") }, "거부"),
    ]),
  ]);
}

/* ── 질문 ── */

function questionCard(open, card) {
  const picked = {};
  const others = {};

  const choice = (question, option) => {
    const onchange = ({ target }) => {
      const chosen = new Set(question.multi ? picked[question.id] : []);
      target.checked ? chosen.add(option.label) : chosen.delete(option.label);
      picked[question.id] = [...chosen];
    };
    const name = `${card.requestId || card.rpcId}-${question.id}`;
    return el("label.cv-option", { title: option.note }, [
      el("input", { type: question.multi ? "checkbox" : "radio", name, onchange }),
      el("span", {}, [option.label, option.note ? el("small", {}, option.note) : null]),
    ]);
  };

  const questions = card.questions.map((question) =>
    el("div.cv-question", {}, [
      question.header ? el("span.cv-q-head", {}, question.header) : null,
      el("p", {}, question.text),
      el("div.cv-options", {}, [
        ...question.options.map((option) => choice(question, option)),
        el("input.field.cv-other", {
          type: question.secret ? "password" : "text",
          placeholder: question.options.length ? "직접 쓰기" : "답",
          oninput: ({ target }) => (others[question.id] = target.value),
        }),
      ]),
    ]),
  );

  const submit = () => {
    const answers = {};
    for (const { id } of card.questions) {
      const own = others[id]?.trim();
      answers[id] = [...(picked[id] || []), ...(own ? [own] : [])].join(", ");
    }
    chat.answer(open, card, answers, byName());
  };

  return el("section.cv-card", {}, [
    headLine("에이전트가 묻고 있어요", card.at),
    ...questions,
    el(
      "div.cv-card-actions",
      {},
      el("button.btn.primary", { type: "button", onclick: submit }, "답변 보내기"),
    ),
  ]);
}

/* ── 로그인 ── */

function loginCard(open) {
  const { login } = open;
  const isCodex = open.agent === "codex";
  const site = isCodex ? "ChatGPT" : "claude.ai";
  if (login.state === "browser") {
    return el("section.cv-card", {}, [
      el("strong", {}, `${site} 로그인 창을 브라우저에 열었어요`),
      el("p", {}, "로그인을 마치면 자동으로 이어서 보내요."),
    ]);
  }
  if (login.state === "code") {
    return el("section.cv-card", {}, [
      el("strong", {}, `${login.url} 에서 아래 코드를 넣어 주세요`),
      el("p.cv-code-word", {}, login.code),
    ]);
  }
  const start = (options) => () => chat.login(open, options);
  return el("section.cv-card", {}, [
    el("strong", {}, login.message || `${site} 로그인이 만료됐어요`),
    el("p", {}, "브라우저에서 로그인하면 보내려던 메시지를 그대로 이어서 보내요."),
    el("div.cv-card-actions", {}, [
      el("button.btn.primary", { type: "button", onclick: start({}) }, [
        icon("external"),
        isCodex ? "브라우저에서 로그인" : "Claude 계정(구독)으로 로그인",
      ]),
      isCodex
        ? null
        : el(
            "button.btn",
            { type: "button", onclick: start({ console: true }) },
            "Claude Console(API)로 로그인",
          ),
    ]),
  ]);
}

/* ── 카드 칸 ── */

const made = new WeakMap();

/** 지금 보일 카드들. 이미 만든 카드는 그대로 돌려줘 고르던 답과 커서가 남는다 */
export function cardNodes(open) {
  const keep = (source, make) => {
    if (!made.has(source)) made.set(source, make());
    return made.get(source);
  };
  const cards = open.cards.map((card) =>
    keep(card, () =>
      card.kind === "question" ? questionCard(open, card) : permissionCard(open, card),
    ),
  );
  if (open.login) cards.unshift(keep(open.login, () => loginCard(open)));
  for (const node of cards) {
    const time = node.querySelector("time");
    if (time) time.textContent = timeAgo(Number(time.dataset.at));
  }
  return cards;
}
