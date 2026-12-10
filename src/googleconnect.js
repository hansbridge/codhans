// 코단스 — 구글에서 허용 받기(보관함 고치기·입력 창·「다시 연결」이 함께 씀): 쓸 곳 고르기, 클라이언트 ID 안내(ⓘ),
// 「구글에서 허용 받기」 단추와 기다리는 동안의 취소, 「직접 넣기」(refresh token)를 접어 두는 칸 (2026-12-07)
import { invoke } from "@tauri-apps/api/core";
import { dialog, el, icon, toast } from "./ui.js";

export const GOOGLE_SCOPES = [
  { label: "서치 콘솔", url: "https://www.googleapis.com/auth/webmasters.readonly" },
  { label: "애널리틱스", url: "https://www.googleapis.com/auth/analytics.readonly" },
  { label: "드라이브", url: "https://www.googleapis.com/auth/drive" },
];
const CLIENT_HELP =
  "구글 클라우드 → API 및 서비스 → 사용자 인증 정보 → OAuth 클라이언트 ID 만들기 → 유형 데스크톱 앱";
const CANCELLED = "구글 연동을 취소했어요";
const KNOWN = GOOGLE_SCOPES.map((scope) => scope.url);

/** 클라이언트 ID 이름 줄 끝의 ⓘ — 누르면 칸 아래에 만드는 곳 한 줄을 펴고 접는다 */
export function clientHelp(fieldBlock) {
  const line = el("small.google-help", { hidden: true }, CLIENT_HELP);
  const toggle = el(
    "span.google-info",
    {
      role: "button",
      tabindex: 0,
      title: CLIENT_HELP,
      onclick: (event) => {
        event.preventDefault();
        line.hidden = !line.hidden;
      },
    },
    [icon("info")],
  );
  fieldBlock.querySelector(".ask-label").append(toggle);
  fieldBlock.append(line);
  return fieldBlock;
}

/** 쓸 곳(체크)과 그 밖의 범위 칸. chosen은 범위 주소 목록 */
export function scopePicker(chosen) {
  const boxes = GOOGLE_SCOPES.map((scope) =>
    el("label", {}, [
      el("input", { type: "checkbox", value: scope.url, checked: chosen.includes(scope.url) }),
      scope.label,
    ]),
  );
  const extra = el("input.field.mono", {
    value: chosen.filter((url) => !KNOWN.includes(url)).join(" "),
    spellcheck: false,
    placeholder: "https://www.googleapis.com/auth/…",
  });
  const element = [
    el("div.ask-field", {}, [
      el("span.ask-label", {}, [el("b", {}, "사용할 서비스"), el("span", {}, "선택한 서비스만 권한을 요청해요")]),
      el("div.vault-kinds", {}, boxes),
    ]),
    el("label.ask-field", {}, [
      el("span.ask-label", {}, [
        el("b", {}, "그 밖의 범위"),
        el("span", {}, "선택 · 여러 개는 공백으로 구분"),
      ]),
      extra,
    ]),
  ];
  const read = () => [
    ...boxes
      .map((box) => box.firstChild)
      .filter((box) => box.checked)
      .map((box) => box.value),
    ...extra.value.split(/\s+/).filter(Boolean),
  ];
  return { element, read };
}

/** 직접 넣기 — refresh token을 따로 구한 때만 펴서 쓴다 */
export function directBlock(children) {
  return el("details.google-direct", {}, [
    el("summary", {}, "직접 입력(리프레시 토큰)"),
    ...children,
  ]);
}

function connected(result) {
  toast(result.account ? `구글 계정을 연동했어요 — ${result.account}` : "구글 계정을 연동했어요");
}

function failed(error) {
  const message = String(error);
  toast(message, message === CANCELLED ? {} : { tone: "danger", duration: 8000 });
}

/** 양식 안의 「구글에서 허용 받기」 — read()로 양식 값을 모아 보낸다. 기다리는 동안 「취소」, 끝나면 settled() */
export function connectButton(read, done, settled = () => {}) {
  const label = "구글 계정 연동";
  const button = el("button.btn.ink", { type: "button" }, label);
  const waitNote = el(
    "span.google-wait",
    { hidden: true },
    "브라우저에서 「허용」을 눌러 주세요 · 최대 5분 대기",
  );
  const cancel = el(
    "button.link.muted",
    { type: "button", hidden: true, onclick: () => invoke("vault_google_cancel") },
    "취소",
  );
  const setWaiting = (waiting) => {
    button.disabled = waiting;
    button.textContent = waiting ? "연동 대기 중…" : label;
    waitNote.hidden = !waiting;
    cancel.hidden = !waiting;
  };
  button.addEventListener("click", async () => {
    setWaiting(true);
    try {
      const result = await invoke("vault_google_connect", { input: read() });
      connected(result);
      done(result);
    } catch (error) {
      failed(error);
    }
    setWaiting(false);
    settled();
  });
  return el("div.google-connect", {}, [button, waitNote, cancel]);
}

/** 목록의 「다시 연결」 — 저장된 클라이언트 정보로 바로 허용 화면을 연다 */
export async function reconnectGoogle(item) {
  let close;
  const waiting = dialog({
    subject: "보관함",
    title: "브라우저에서 허용을 눌러 주세요",
    body: `「${item.title}」를 다시 연동해요. 기본 브라우저에 구글 동의 화면을 열었어요. 최대 5분 기다려요.`,
    buttons: [{ label: "취소", value: "cancel" }],
    bind: (finish) => (close = finish),
  });
  waiting.then((value) => value === "done" || invoke("vault_google_cancel"));
  try {
    connected(await invoke("vault_google_connect", { input: { id: item.id } }));
  } catch (error) {
    failed(error);
  }
  close("done");
}
