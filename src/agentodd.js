// 코단스 — 에이전트 특이점 모으기와 안내: 답 옆 「이상함」 표시, 앱이 알아채는 신호 넷(이 PC에만 기록),
// 미리 보고 누를 때만 개발자에게 보내기(본문 기본 가림), 「내 지침으로」 한 줄 초안 → 사용자가 고쳐 저장 (2026-12-09)
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { openLink } from "./platform.js";
import { dialog, el, toast } from "./ui.js";
import "./agentodd.css";

const STORE_KEY = "hanseditor.oddities";
const LIMIT = 200;
const REPEAT_MS = 10 * 60_000;
const ISSUE_REPO = "hansbridge/codhans";
// 이슈 쓰기 주소에 실을 수 있는 본문 길이. 넘으면 전체를 클립보드에 두고 붙여 넣게 한다
const ISSUE_BODY_LIMIT = 6_000;
const EXCERPT_LINES = 6;

export const SIGNALS = {
  mark: "사용자가 표시함",
  deny: "같은 명령의 권한 거부 3회 이상",
  elsewhere: "코단스에 없는 기능 안내",
  diverge: "다른 앱과 대화 기록이 달라 다시 불러옴",
  phoneWide: "휴대폰 메시지에 넓은 표·긴 코드로 응답",
};

/* ── 이 PC 기록 ── */

const load = () => {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) || "[]");
  } catch {
    return [];
  }
};

const save = (list) => localStorage.setItem(STORE_KEY, JSON.stringify(list.slice(-LIMIT)));

export const oddities = () => load().reverse();

function record(entry) {
  const list = load();
  const same = list.findLast((item) => item.kind === entry.kind && item.chat === entry.chat);
  if (entry.kind !== "mark" && same && Date.now() - same.at < REPEAT_MS) return null;
  const item = { id: crypto.randomUUID().slice(0, 8), at: Date.now(), ...entry };
  list.push(item);
  save(list);
  return item;
}

export function forget(id) {
  save(load().filter((item) => item.id !== id));
}

/** 대화의 마지막 몇 줄(보낼 때 사용자가 켜야만 함께 간다) */
function excerptOf(chat, upto) {
  const items = upto ? chat.items.slice(0, chat.items.indexOf(upto) + 1) : chat.items;
  return items
    .filter((item) => item.role === "me" || item.role === "agent")
    .slice(-EXCERPT_LINES)
    .map((item) => `${item.role === "me" ? "나" : "에이전트"}: ${String(item.text || "").slice(0, 400)}`)
    .join("\n");
}

function base(chat, kind, upto) {
  return {
    kind,
    chat: chat.key,
    agent: chat.agent,
    model: chat.model || "",
    excerpt: excerptOf(chat, upto),
  };
}

/* ── 앱이 알아채는 신호 ── */

const ELSEWHERE = [/\/permissions\b/, /\/config\b/, /터미널을\s*(보|확인)/, /터미널\s*창에서/];
const WIDE_TABLE = /^\|(.*\|){6,}/m;
const LONG_CODE = /```[\s\S]{1500,}?```/;

/** 에이전트 답이 끝났을 때: 없는 것 안내, 휴대폰에 넓은 답 */
export function checkAnswer(chat, item) {
  const text = String(item?.text || "");
  if (ELSEWHERE.some((pattern) => pattern.test(text))) record(base(chat, "elsewhere", item));
  const asked = chat.items.findLast((entry) => entry.role === "me");
  if (asked?.by && (WIDE_TABLE.test(text) || LONG_CODE.test(text))) {
    record(base(chat, "phoneWide", item));
  }
}

/** 허용 카드에서 거부를 눌렀을 때: 같은 명령이 세 번째 막히면 */
export function noteDeny(chat, command) {
  chat.denied ||= new Map();
  const count = (chat.denied.get(command) || 0) + 1;
  chat.denied.set(command, count);
  if (count > 2) record({ ...base(chat, "deny"), detail: String(command).slice(0, 200) });
}

/** 다른 앱에서 이어진 말까지 다시 읽었을 때 */
export const noteDiverge = (chat) => record(base(chat, "diverge"));

/* ── 「이상함」 표시 ── */

export async function markOdd(chat, item) {
  const input = el("input.field", { placeholder: "문제 내용 한 줄(선택)", maxLength: 200 });
  const note = await dialog({
    title: "이 응답에 문제 표시",
    body: el("div.odd-mark", {}, [
      el("p", {}, "이 PC에만 기록되며, 개발자에게 보내거나 내 지침에 반영하는 작업은 나중에 선택할 수 있습니다."),
      input,
    ]),
    buttons: [
      { label: "취소", value: null },
      { label: "표시", value: () => input.value.trim(), primary: true },
    ],
  });
  if (note === null) return;
  const saved = record({ ...base(chat, "mark", item), note });
  toast("문제 기록 완료", { action: () => openOdd(saved), actionLabel: "열기" });
}

/* ── 보내기 ── */

async function payload(item, withExcerpt) {
  return {
    app: await getVersion(),
    agent: item.agent,
    model: item.model,
    signal: SIGNALS[item.kind] || item.kind,
    summary: item.note || SIGNALS[item.kind],
    detail: item.kind === "deny" ? "(명령은 가림)" : undefined,
    excerpt: withExcerpt ? item.excerpt : undefined,
  };
}

/** 경로·사람 이름처럼 보이는 것을 가린다(사용자가 함께 보내기로 켠 몇 줄에도 적용) */
function mask(text) {
  return String(text || "")
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, "[경로]")
    .replace(/\/(Users|home)\/[^\s"'`]+/g, "[경로]")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "[메일]");
}

async function send(item, withExcerpt) {
  const body = await payload(item, withExcerpt);
  if (body.excerpt) body.excerpt = mask(body.excerpt);
  const text = Object.entries(body)
    .filter(([, value]) => value)
    .map(([key, value]) => `**${key}**\n${value}`)
    .join("\n\n");
  const long = text.length > ISSUE_BODY_LIMIT;
  if (long) await navigator.clipboard.writeText(text);
  const shown = long ? `${text.slice(0, ISSUE_BODY_LIMIT)}\n\n(나머지 내용은 클립보드에 복사됨 — 이 자리에 붙여넣기)` : text;
  const title = encodeURIComponent(`[문제] ${body.summary}`.slice(0, 120));
  openLink(`https://github.com/${ISSUE_REPO}/issues/new?title=${title}&body=${encodeURIComponent(shown)}`);
  return "브라우저에서 깃허브 새 이슈 화면 열림 — 제출하면 개발자에게 전달됩니다";
}

async function sendPreview(item) {
  let withExcerpt = false;
  const preview = el("pre.odd-preview");
  const draw = async () => {
    const body = await payload(item, withExcerpt);
    if (body.excerpt) body.excerpt = mask(body.excerpt);
    preview.textContent = JSON.stringify(body, null, 2);
  };
  const toggle = el("label.check", {}, [
    el("input", {
      type: "checkbox",
      onchange: (event) => {
        withExcerpt = event.target.checked;
        draw();
      },
    }),
    `대화 마지막 ${EXCERPT_LINES}줄 포함(경로·메일 주소는 가림)`,
  ]);
  await draw();
  const ok = await dialog({
    title: "개발자에게 보낼 내용",
    wide: true,
    body: el("div", {}, [
      el("p", {}, "아래 내용으로 깃허브 새 이슈 화면을 엽니다. 제출 전 수정할 수 있으며 깃허브 계정이 필요합니다."),
      preview,
      toggle,
    ]),
    buttons: [
      { label: "취소", value: false },
      { label: "보내기", value: true, primary: true },
    ],
  });
  if (!ok) return;
  try {
    toast(await send(item, withExcerpt));
  } catch (error) {
    toast(`전송 실패 — ${error.message || error}`, { tone: "error" });
  }
}

/* ── 내 지침 ── */

async function draftGuide(item) {
  toast("지침 초안 작성 중…");
  let draft = "";
  try {
    draft = await invoke("agentchat_guide_draft", {
      text: `설명: ${item.note || SIGNALS[item.kind]}\n\n${item.excerpt}`,
    });
  } catch (error) {
    toast(`초안 작성 실패 — ${error}`, { tone: "error" });
  }
  return openMyGuide(draft);
}

/** 설정 창 「에이전트 지침」: 공유 지침(읽기)와 내 지침(고치기)를 나란히 */
export async function openMyGuide(addLine = "") {
  const info = await invoke("agent_guide_read");
  const mine = el("textarea.field.guide-mine", {
    value: addLine ? `${info.mine.trimEnd()}\n- ${addLine.trim()}\n`.trimStart() : info.mine,
    spellcheck: false,
    rows: 14,
  });
  const skills = (names) => (names.length ? names.join(", ") : "없음");
  const body = el("div.guide-pair", {}, [
    el("section", {}, [
      el("h3", {}, "공유 지침 · 앱에 포함"),
      el("pre.guide-shared", {}, info.shared.replace(/^<!--.*?-->\s*/s, "")),
      el("p.hint", {}, `스킬: ${skills(info.sharedSkills)}`),
    ]),
    el("section", {}, [
      el("h3", {}, "내 지침 · 이 PC에만"),
      mine,
      el("p.hint", {}, [
        `내 스킬: ${skills(info.mySkills)} · `,
        el("button.link", { type: "button", onclick: () => invoke("reveal_path", { path: info.mySkillsDir }) }, "스킬 폴더 열기"),
      ]),
    ]),
  ]);
  const text = await dialog({
    title: "에이전트 지침",
    wide: true,
    body,
    buttons: [
      { label: "취소", value: null },
      { label: "저장", value: () => mine.value, primary: true },
    ],
  });
  if (text === null) return;
  try {
    await invoke("agent_guide_save", { text });
    toast("저장 완료 — 다음에 여는 대화부터 적용");
  } catch (error) {
    toast(String(error), { tone: "error" });
  }
}

/* ── 특이점 하나 열기·목록 ── */

export async function openOdd(item) {
  const when = new Date(item.at).toLocaleString("ko-KR");
  const choice = await dialog({
    title: SIGNALS[item.kind] || "문제 기록",
    subject: `${when} · ${item.agent}${item.model ? ` · ${item.model}` : ""}`,
    body: el("div", {}, [
      item.note ? el("p", {}, item.note) : null,
      el("pre.odd-preview", {}, item.excerpt || "(대화 기록 없음)"),
    ]),
    buttons: [
      { label: "개발자에게 보내기", value: "send", primary: true },
      { label: "내 지침에 반영", value: "guide" },
      { label: "삭제", value: "forget", danger: true },
      { label: "닫기", value: null },
    ],
  });
  if (choice === "forget") forget(item.id);
  if (choice === "guide") await draftGuide(item);
  if (choice === "send") await sendPreview(item);
}

export async function openOddities() {
  const list = oddities();
  if (!list.length) {
    toast("기록된 문제 없음 — 응답 옆 「문제 표시」를 누르거나 앱이 자동으로 감지한 문제가 여기에 표시됩니다");
    return;
  }
  const rows = list.map((item) =>
    el("button.odd-row", { type: "button", onclick: () => finish?.(item) }, [
      el("b", {}, SIGNALS[item.kind] || item.kind),
      el("span", {}, `${new Date(item.at).toLocaleString("ko-KR")} · ${item.note || item.agent}`),
    ]),
  );
  let finish;
  const picked = await dialog({
    title: `문제 기록 ${list.length}건 · 이 PC에만`,
    wide: true,
    body: el("div.odd-list", {}, rows),
    buttons: [{ label: "닫기", value: null }],
    bind: (done) => (finish = done),
  });
  if (picked) await openOdd(picked);
}
