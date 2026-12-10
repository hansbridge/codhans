// 코단스 — 보관함 입력 창(편집기 창에만): 에이전트가 key_request로 보낸 칸 설명대로 그때그때 칸을 그려 사장님께 값을 받는다.
// 에이전트가 조종하는 작업실 창에는 띄우지 않는다. 에이전트는 「넣었어요」 답과 이름만 받는다 (2026-12-07)
import { invoke } from "@tauri-apps/api/core";
import { brandSymbol } from "./about.js";
import { agentName } from "./agentnames.js";
import {
  GOOGLE_SCOPES,
  clientHelp,
  connectButton,
  directBlock,
  scopePicker,
} from "./googleconnect.js";
import { openLink } from "./platform.js";
import { el, icon, toast } from "./ui.js";

/** 지금 떠 있는 입력 창의 요청 번호와 닫기 — 하나씩 띄운다 */
let showing = null;
let closeShowing = null;
/** 사장님이 넣기·거절을 누른 뒤 답을 기다리는 중(이때 요청이 사라지는 것은 떠남이 아니다) */
let settling = false;

function repoName(path) {
  return (path || "")
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop();
}

/** 「토큰이」·「키가」 — 영문·숫자로 끝나면 읽는 소리로 고른다 */
function subject(word) {
  const last = word.trim().at(-1) || "";
  const code = last.charCodeAt(0);
  if (code >= 0xac00 && code <= 0xd7a3) return `${word}${(code - 0xac00) % 28 ? "이" : "가"}`;
  return `${word}${/[013678lmnrLMNR]/.test(last) ? "이" : "가"}`;
}

/** 칸 하나: 이름 줄(굵은 이름 + 흐린 도움말)과 입력 */
function fieldBlock(label, hint, input) {
  return el("label.ask-field", {}, [
    el("span.ask-label", {}, [el("b", {}, label), hint ? el("span", {}, hint) : null]),
    input,
  ]);
}

function secretInput(id) {
  const pasted = el("span.ask-pasted", {}, "붙여 넣음");
  const input = el("input.field", {
    type: "password",
    autocomplete: "off",
    spellcheck: false,
    dataset: { field: id },
    onpaste: () => pasted.classList.add("on"),
    oninput: (event) => event.target.value || pasted.classList.remove("on"),
  });
  return el("div.ask-secret", {}, [input, pasted]);
}

function show(ask) {
  showing = ask.id;
  const values = ask.fields.filter((field) => field.kind !== "date");
  const dates = ask.fields.filter((field) => field.kind === "date");
  const nameInput = el("input.field.mono", { value: ask.name, spellcheck: false });
  const expiresInput = el("input.field", { type: "date", value: "" });
  const scopeName = `ask-scope-${ask.id}`;
  const scope = ask.repo
    ? el("div.ask-scope", {}, [
        el("label", {}, [
          el("input", { type: "radio", name: scopeName, value: "repo", checked: true }),
          "이 레포만",
        ]),
        el("label", {}, [
          el("input", { type: "radio", name: scopeName, value: "all" }),
          "모든 레포",
        ]),
      ])
    : null;

  const inputs = values.map((field) => {
    const input =
      field.kind === "secret"
        ? secretInput(field.id)
        : el("input.field", { spellcheck: false, dataset: { field: field.id } });
    const hint =
      field.kind === "secret"
        ? ["에이전트에게는 보이지 않아요", field.hint].filter(Boolean).join(" · ")
        : field.hint;
    return fieldBlock(field.label, hint, input);
  });
  // 에이전트가 끝나는 날 칸을 따로 보냈으면 그것을, 아니면 기본 칸
  const expiresBlock = fieldBlock(
    dates[0]?.label || "만료일",
    dates[0]?.hint || "모르면 비워 두세요",
    expiresInput,
  );
  const link = ask.url
    ? el(
        "button.ask-link",
        { type: "button", onclick: () => openLink(ask.url) },
        "키 발급 페이지 열기 →",
      )
    : null;

  const close = () => {
    backdrop.remove();
    document.removeEventListener("keydown", onKey, true);
    showing = null;
    closeShowing = null;
    // 구글 허용을 기다리는 중에 창을 닫으면 기다림도 멈춘다(끝난 뒤라면 할 일 없음)
    if (google) invoke("vault_google_cancel");
  };
  closeShowing = close;
  const onKey = (event) => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    close();
  };

  const submit = async () => {
    const answer = {
      id: ask.id,
      name: nameInput.value.trim(),
      title: ask.title,
      expires: expiresInput.value,
      repo: repoValue(),
      values: {},
    };
    for (const input of box.querySelectorAll("[data-field]")) {
      answer.values[input.dataset.field] = input.value.trim();
    }
    const empty = values.find((field) => !answer.values[field.id]);
    if (empty) {
      toast(`「${empty.label}」 칸을 채워 주세요`, { tone: "danger" });
      box.querySelector(`[data-field="${empty.id}"]`)?.focus();
      return;
    }
    settling = true;
    try {
      await invoke("vault_ask_answer", { answer });
      close();
      toast(`보관함에 저장했어요 — ${agentName(ask.agent)}에게는 「입력 완료」만 알렸어요`);
      openAsks();
    } catch (error) {
      toast(String(error), { tone: "danger" });
    }
    settling = false;
  };

  const refuse = async () => {
    settling = true;
    await invoke("vault_ask_cancel", { id: ask.id });
    settling = false;
    close();
    toast(`거부했어요 — ${agentName(ask.agent)}에게 거부를 전달했어요`);
    openAsks();
  };

  const repoValue = () => (scope?.querySelector("input:checked")?.value === "repo" ? ask.repo : "");
  const google = ask.kind === "google";
  let body = [inputs[0] || null, link, ...inputs.slice(1)];
  let actions = [
    el("button.link.muted", { type: "button", onclick: refuse }, "거부"),
    el("button.btn.ink", { type: "button", onclick: submit }, "보관함에 저장"),
  ];
  if (google) {
    const block = Object.fromEntries(values.map((field, index) => [field.id, inputs[index]]));
    const picker = scopePicker(
      ask.scopes?.length ? ask.scopes : GOOGLE_SCOPES.map((item) => item.url),
    );
    const readInput = () => {
      settling = true;
      const given = {};
      for (const input of box.querySelectorAll("[data-field]")) {
        if (input.value.trim()) given[input.dataset.field] = input.value.trim();
      }
      return {
        ask: ask.id,
        name: nameInput.value.trim(),
        title: ask.title,
        expires: expiresInput.value,
        repo: repoValue(),
        values: given,
        scopes: picker.read(),
      };
    };
    const connect = connectButton(
      readInput,
      () => {
        close();
        toast(`${agentName(ask.agent)}에게는 「입력 완료」만 알렸어요`);
        openAsks();
      },
      () => (settling = false),
    );
    body = [
      clientHelp(block.client_id),
      link,
      block.client_secret,
      ...picker.element,
      directBlock([
        block.refresh_token,
        el("button.btn", { type: "button", onclick: submit }, "직접 입력한 값으로 저장"),
      ]),
    ];
    actions = [actions[0], connect];
  }

  const from = [
    el("b", {}, agentName(ask.agent)),
    ask.repo ? ` · ${repoName(ask.repo)}` : "",
    ask.doing && ask.doing !== "대기 중" ? ` · 「${ask.doing}」` : "",
  ];
  const box = el("div.ask-box", { role: "dialog" }, [
    el("div.ask-head", {}, [
      brandSymbol("ask-sym"),
      el("span", {}, "보관함 · 입력 요청"),
      el("button.tool", { type: "button", title: "닫기(요청은 남아 있어요)", onclick: close }, [
        icon("close"),
      ]),
    ]),
    el("div.ask-body", {}, [
      el("p.ask-from", {}, from),
      el("h2", {}, `${subject(ask.title)} 필요해요`),
      ask.why ? el("p.ask-why", {}, ask.why) : null,
      fieldBlock("변수 이름", "에이전트가 참조하는 이름", nameInput),
      ...body,
      expiresBlock,
      scope
        ? el("div.ask-field", {}, [el("span.ask-label", {}, el("b", {}, "레포")), scope])
        : null,
      el("div.ask-actions", {}, actions),
      el(
        "p.ask-note",
        {},
        "이 창은 에이전트가 제어할 수 없는 편집기 창에서 열려요. 에이전트는 「입력 완료」 응답만 받아요.",
      ),
    ]),
  ]);
  box.addEventListener("keydown", (event) => {
    const typing =
      event.target.tagName === "INPUT" && !["radio", "checkbox"].includes(event.target.type);
    // 구글은 「직접 넣기」 칸에서만 Enter로 넣는다(나머지는 허용 받기 단추로)
    const direct = !google || event.target.dataset.field === "refresh_token";
    if (event.key === "Enter" && typing && direct) {
      event.preventDefault();
      submit();
    }
  });
  const backdrop = el("div.backdrop", {}, [box]);
  document.body.append(backdrop);
  document.addEventListener("keydown", onKey, true);
  (box.querySelector("[data-field]") || nameInput).focus();
}

export const isShowing = (id) => showing === id;

/** 떠 있는 입력 창의 요청이 끝났으면(에이전트가 떠남 등) 닫는다 */
export function closeIfGone(openIds) {
  if (showing === null || settling || openIds.has(showing)) return;
  closeShowing();
  toast("에이전트 세션이 끝나 키 요청이 취소됐어요");
}

/** 사장님이 「입력 창 열기」를 누른 요청을 띄운다(id를 주면 그 요청) */
export async function openAsks(id = null) {
  if (showing !== null) return;
  const asks = await invoke("vault_asks").catch(() => []);
  const next = id === null ? asks.find((ask) => ask.shown) : asks.find((ask) => ask.id === id);
  if (next) show(next);
}
