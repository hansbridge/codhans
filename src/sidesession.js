// 코단스 — 사이드세션: 이어받을 내용과 에이전트·모델·권한을 골라 만들고, 끝나면 본세션에 알리며, 답변을 본세션으로 넘긴다 (2026-12-30)
import * as chat from "./agentchat.js";
import { agentName } from "./agentnames.js";
import { joinMessages, quoteFile, splitQuotes } from "./chatquote.js";
import { MODES, isKnownMode, newChatMode } from "./chatmodes.js";
import { dialog, el, icon, iconButton } from "./ui.js";

/** 고를 수 있게 보이는 최근 메시지 수, 글로 넘길 때의 가장 긴 길이 */
const PICK_ROWS = 40;
const TEXT_LIMIT = 60_000;
const REVIEW_MODE = "plan";

const isSaid = (item) =>
  item.role === "me" || (item.role === "agent" && item.phase !== "commentary" && item.text);

export const lastAnswer = (open) =>
  open.items.findLast((item) => item.role === "agent" && isSaid(item))?.text || "";

/* ── 만들기 ── */

/** 하나만 고르는 줄. { node, value } */
function choices(name, list, value, onchange = () => {}) {
  const state = { value };
  const node = el(
    "div.sm-choices",
    { role: "radiogroup" },
    list.map((item) =>
      el("label.sm-choice", {}, [
        el("input", {
          type: "radio",
          name,
          checked: item.value === value,
          onchange: () => {
            state.value = item.value;
            onchange(item.value);
          },
        }),
        el("span", {}, [item.label, item.note ? el("small", {}, item.note) : null]),
      ]),
    ),
  );
  state.node = node;
  state.pick = (next) => {
    const at = list.findIndex((item) => item.value === next);
    node.querySelectorAll("input")[at]?.click();
  };
  return state;
}

function messagePicker(open) {
  const said = open.items.filter(isSaid).slice(-PICK_ROWS);
  const picked = new Set(said.slice(-1));
  const node = el(
    "div.sm-messages",
    {},
    said.map((item) =>
      el("label.sm-message", {}, [
        el("input", {
          type: "checkbox",
          checked: picked.has(item),
          onchange: ({ target }) => (target.checked ? picked.add(item) : picked.delete(item)),
        }),
        el("b", {}, item.role === "me" ? "사용자" : agentName(open.agent)),
        el("span", {}, splitQuotes(item.text).text.replace(/\s+/g, " ").slice(0, 160)),
      ]),
    ),
  );
  setTimeout(() => (node.scrollTop = node.scrollHeight));
  return { node, list: () => said.filter((item) => picked.has(item)), all: () => said };
}

const field = (label, node) => el("div.sm-field", {}, [el("span", {}, label), node]);

/** 고른 것: { from: "all"|"picked"|"none", agent, model, mode, messages: [{role, text}] }, 그만두면 null */
export function askSide(open, title) {
  const messages = messagePicker(open);
  const pickField = field("전달할 메시지", messages.node);
  const across = el(
    "p.sm-note",
    { hidden: true },
    "본세션과 에이전트가 달라 대화 내용을 텍스트로 전달하며 작업 내역은 제외됩니다.",
  );
  const model = el("select.field");
  const paintModels = () => {
    const isCodex = agent.value === "codex";
    if (!chat.catalogs[agent.value]) chat.fetchCatalog(agent.value, open.cwd);
    const list = chat.catalogs[agent.value]?.models || [];
    const first = isCodex || !list.length ? [{ value: "", label: "기본 모델" }] : [];
    const same = agent.value === open.agent ? open.model : "";
    model.replaceChildren(
      ...[...first, ...list].map((item) =>
        el("option", { value: item.value, selected: item.value === same }, item.label),
      ),
    );
  };
  const paint = () => {
    pickField.hidden = from.value !== "picked";
    across.hidden = from.value !== "all" || agent.value === open.agent;
  };
  const from = choices(
    "sm-from",
    [
      { value: "all", label: "대화 전체", note: "지금까지의 대화 맥락 전체 전달" },
      { value: "picked", label: "선택한 메시지", note: "필요한 메시지만 전달" },
      { value: "none", label: "새로 시작", note: "같은 폴더에서 새 대화 시작" },
    ],
    "all",
    paint,
  );
  const agent = choices(
    "sm-agent",
    ["claude", "codex"].map((value) => ({ value, label: agentName(value) })),
    open.agent,
    () => {
      paintModels();
      paint();
    },
  );
  const parentMode = isKnownMode(open.modeNow || open.mode) ? open.modeNow || open.mode : "";
  const mode = el(
    "select.field",
    {},
    MODES.map((item) => el("option", { value: item.value }, `${item.label} — ${item.note}`)),
  );
  mode.value = parentMode || newChatMode();
  const use = choices(
    "sm-use",
    [
      { value: "work", label: "작업", note: "본세션과 같은 권한" },
      { value: "review", label: "검토", note: "읽기와 조사만, 파일 변경 없음" },
    ],
    "work",
    (value) => (mode.value = value === "review" ? REVIEW_MODE : parentMode || newChatMode()),
  );
  paintModels();
  paint();

  const result = () => ({
    from: from.value,
    agent: agent.value,
    model: model.value,
    mode: mode.value,
    messages: { all: messages.all(), picked: messages.list(), none: [] }[from.value].map(
      ({ role, text }) => ({ role, text: splitQuotes(text).text }),
    ),
  });
  return dialog({
    title: "사이드세션 만들기",
    subject: title,
    body: el("div.sm-form", {}, [
      field("용도", use.node),
      field("대화 전달 범위", from.node),
      pickField,
      field("에이전트", agent.node),
      across,
      field("모델", model),
      field("권한 모드", mode),
    ]),
    buttons: [
      { label: "사이드세션 만들기", value: result, primary: true },
      { label: "취소", value: null },
    ],
  });
}

/** 고른 대로 새 대화를 만든다: { key, draft }. draft는 새 대화 입력창에 붙여 둘 것 */
export function createSide(parent, title, { from, agent, model, mode, messages }) {
  if (from === "all" && agent === parent.agent) {
    const made = chat.forkChat(parent);
    Object.assign(made, { title: `${title} (사이드세션)`, model, mode });
    return { key: made.key, draft: null };
  }
  const made = chat.startChat(agent, parent.cwd, { model, mode });
  if (!messages.length) return { key: made.key, draft: null };
  // 너무 길면 뒤쪽(최근)을 남긴다
  const text = joinMessages(messages, agentName(parent.agent)).slice(-TEXT_LIMIT);
  return {
    key: made.key,
    draft: { text: "", files: [quoteFile(`본세션 「${title}」의 메시지`, text)] },
  };
}

/* ── 끝난 사이드세션 알림 ── */

/** 사이드세션의 답이 끝나면 본세션에 적어 둔다. 같은 사이드세션은 마지막 것 하나만 */
export function noteSideDone(parent, side) {
  parent.sideDone = [...(parent.sideDone || []).filter(({ key }) => key !== side.key), side];
}

export function clearSideDone(parent, key) {
  parent.sideDone = (parent.sideDone || []).filter((item) => item.key !== key);
}

/** 입력창 위에 보일 줄들. act: show(key) · attach(key, title) · dismiss(key) */
export const sideLines = (open, act) =>
  (open.sideDone || []).map(({ key, title, failed }) =>
    el("p.cv-side-done", {}, [
      icon(failed ? "alert" : "check"),
      el("b", {}, title),
      el("span", {}, failed ? "사이드세션 응답 중단" : "사이드세션 응답 완료"),
      el("button.cv-tool", { type: "button", onclick: () => act.show(key) }, "결과 보기"),
      el(
        "button.cv-tool",
        { type: "button", onclick: () => act.attach(key, title) },
        "이 대화에 추가",
      ),
      iconButton("close", "알림 닫기", () => act.dismiss(key)),
    ]),
  );
