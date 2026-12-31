// 코단스 — 보관함 화면(편집기 쪽, 설정 메뉴): 키·토큰·로그인 한 목록 — 무엇·값(가림)·레포·끝나는 날(가까우면 주황, 끝나면 빨강)·
// 마지막 사용. 추가·고치기·지우기(확인 뒤), 값은 사장님이 누를 때만 잠깐 보기. 끝나는 날 알림과 에이전트 키 요청 알림도 여기서 잇는다 (2026-12-07)
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { agentName } from "./agentnames.js";
import {
  GOOGLE_SCOPES,
  clientHelp,
  connectButton,
  directBlock,
  reconnectGoogle,
  scopePicker,
} from "./googleconnect.js";
import { closeIfGone, isShowing, openAsks } from "./keyask.js";
import { confirmDialog, dialog, el, icon, setChildren, toast } from "./ui.js";

const KINDS = { key: "키·토큰", google: "구글 계정 연동", meta: "메타 계정 연동", login: "로그인" };
const TABS = [
  ["all", "전체"],
  ["key", "키·토큰"],
  ["auto", "자동 갱신"],
  ["login", "로그인"],
  ["repo", "레포별"],
];
/** 새 항목의 칸 — 앱 쪽 preset과 같다 */
const PRESETS = {
  key: [{ id: "value", label: "값", kind: "secret" }],
  google: [
    { id: "client_id", label: "클라이언트 ID", kind: "text" },
    { id: "client_secret", label: "클라이언트 보안 비밀", kind: "secret" },
    { id: "refresh_token", label: "리프레시 토큰", kind: "secret" },
  ],
  meta: [
    { id: "app_id", label: "앱 ID", kind: "text" },
    { id: "app_secret", label: "앱 시크릿", kind: "secret" },
    { id: "token", label: "장기 액세스 토큰", kind: "secret" },
  ],
  login: [
    { id: "username", label: "아이디", kind: "text" },
    { id: "password", label: "비밀번호", kind: "secret" },
  ],
};
const PEEK_MS = 10000;
const NOTICE_EVERY = 30 * 60 * 1000;

let screen = null;

/* ── 도우미 ── */

function repoName(path) {
  return path
    ? path
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .pop()
    : "모든 레포";
}

function whoName(who) {
  return who === "owner" ? "나" : agentName(who);
}

function dayBefore(date) {
  const day = new Date(`${date}T12:00:00`);
  day.setDate(day.getDate() - 1);
  return day.toLocaleDateString("sv-SE");
}

/** "2026-12-07T14:02:11" → 오늘 14:02 · 어제 22:10 · 12-03 */
function whenText(time, today) {
  if (!time) return "";
  const [date, clock = ""] = time.split("T");
  if (date === today) return `오늘 ${clock.slice(0, 5)}`;
  if (date === dayBefore(today)) return `어제 ${clock.slice(0, 5)}`;
  return date.slice(5);
}

function clockText(ms) {
  return new Date(ms).toLocaleTimeString("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

const isAuto = (item) => item.kind === "google" || item.kind === "meta";
const failed = (item) => item.refresh?.state === "failed";
const ended = (item) => item.daysLeft !== null && item.daysLeft < 0;
const soon = (item) => item.daysLeft !== null && item.daysLeft >= 0 && item.daysLeft <= 7;

/* ── 목록 칸 ── */

function whatCell(item) {
  const sub = [KINDS[item.kind], item.memo].filter(Boolean).join(" · ");
  return el("div.vault-what", {}, [
    el(
      "button.vault-title",
      { type: "button", title: "수정", onclick: () => edit(item) },
      item.title,
    ),
    el("small", {}, sub),
    el("small.mono", {}, item.name),
  ]);
}

function valueText(item) {
  if (failed(item)) return el("span.vault-failed", {}, "갱신 실패");
  if (ended(item) && !isAuto(item)) return el("span.vault-muted", {}, "만료됨");
  if (item.kind === "google" && item.account)
    return el("span.vault-note.vault-account", {}, `연동됨 · ${item.account}`);
  if (isAuto(item))
    return ["•••• ", el("span.vault-note", {}, item.refresh.state === "ok" ? "갱신됨" : "갱신 중")];
  if (item.kind === "login") return ["•••• ", el("span.vault-note", {}, "저장됨")];
  return `••••${item.tail || ""}`;
}

/** 값 칸 — 누르면 잠깐(10초) 값을 보이고 다시 가린다 */
function valueCell(item) {
  const cell = el("button.vault-value", { type: "button", title: "클릭하면 10초 동안 표시" });
  const hide = () => setChildren(cell, ...[].concat(valueText(item)));
  cell.addEventListener("click", async () => {
    if (cell.classList.contains("peek")) return (hide(), cell.classList.remove("peek"));
    try {
      const shown = await invoke("vault_reveal", { id: item.id });
      cell.classList.add("peek");
      setChildren(
        cell,
        ...shown.map((row) => el("span.vault-peek", {}, [el("small", {}, row.label), row.value])),
      );
      setTimeout(() => {
        cell.classList.remove("peek");
        hide();
      }, PEEK_MS);
    } catch (error) {
      toast(String(error), { tone: "danger" });
    }
  });
  hide();
  return cell;
}

function endsCell(item) {
  const main = ended(item)
    ? el("span.vault-ended", {}, `${item.expires.slice(5)} 만료됨`)
    : soon(item)
      ? el("span.vault-soon", {}, item.daysLeft === 0 ? "오늘 만료" : `${item.daysLeft}일 뒤`)
      : el("span", {}, item.expires || "설정 안 함");
  let sub = null;
  if (failed(item)) sub = el("small.vault-failed", {}, item.refresh.message);
  else if (item.kind === "google" && item.refresh.until)
    sub = el(
      "small",
      {},
      `액세스 토큰 ${clockText(item.refresh.until)}까지 · 만료 전에 자동 갱신`,
    );
  else if (item.kind === "meta") sub = el("small", {}, "장기 토큰 · 만료 전에 자동 갱신");
  return el("div", {}, [main, sub]);
}

function useCell(item, today) {
  const use = item.lastUse;
  if (!use) return el("div.vault-muted", {}, "—");
  return el("div", {}, [
    el("span", {}, item.kind === "login" && use.who === "owner" ? "직접 입력" : whoName(use.who)),
    el("small", {}, whenText(use.time, today)),
  ]);
}

async function fill(item) {
  try {
    await invoke("vault_fill", { id: item.id });
    toast(`작업실 로그인 칸에 「${item.title}」 입력 완료`);
  } catch (error) {
    toast(String(error), { tone: "danger" });
  }
}

function actionCell(item) {
  const [label, action] =
    item.kind === "login"
      ? ["작업실에 자동 입력", () => fill(item)]
      : item.kind === "google"
        ? ["다시 연동", () => reconnectGoogle(item).then(refresh)]
        : isAuto(item)
          ? ["다시 연동", () => edit(item)]
          : [ended(item) ? "새 값 입력" : "값 변경", () => edit(item)];
  return el("button.link.vault-action", { type: "button", onclick: action }, label);
}

function row(item, today) {
  return el(`div.vault-row${ended(item) || failed(item) ? ".bad" : ""}`, {}, [
    whatCell(item),
    el("div", {}, valueCell(item)),
    el("div", { title: item.repo }, [
      el("span", {}, repoName(item.repo)),
      item.kind === "login" && item.site ? el("small", {}, item.site) : null,
    ]),
    endsCell(item),
    useCell(item, today),
    actionCell(item),
  ]);
}

/* ── 화면 ── */

function filtered(items, tab) {
  if (tab === "key") return items.filter((item) => item.kind === "key");
  if (tab === "auto") return items.filter(isAuto);
  if (tab === "login") return items.filter((item) => item.kind === "login");
  return items;
}

function render() {
  if (!screen) return;
  const { items, today } = screen.data;
  const count = (tab) => filtered(items, tab).length;
  const warn = [
    [items.filter(soon).length, "곧 만료"],
    [items.filter(ended).length, "만료됨"],
    [items.filter(failed).length, "갱신 실패"],
  ]
    .filter(([number]) => number)
    .map(([number, label]) => `${label} ${number}`)
    .join(" · ");

  const tabs = TABS.map(([id, label]) =>
    el(
      `button.vault-tab${screen.tab === id ? ".on" : ""}`,
      {
        type: "button",
        onclick: () => {
          screen.tab = id;
          render();
        },
      },
      id === "all" || id === "repo" ? label : `${label} ${count(id)}`,
    ),
  );
  const head = el(
    "div.vault-row.head",
    {},
    ["항목", "값", "레포", "만료일", "마지막 사용", ""].map((text) => el("span", {}, text)),
  );

  let rows;
  if (screen.tab === "repo") {
    const groups = new Map();
    for (const item of items) {
      const key = item.repo || "";
      groups.set(key, [...(groups.get(key) || []), item]);
    }
    rows = [...groups.keys()]
      .sort((a, b) => (a === "" ? -1 : b === "" ? 1 : repoName(a).localeCompare(repoName(b))))
      .flatMap((key) => [
        el("h3.vault-group", { title: key }, `${repoName(key)} ${groups.get(key).length}`),
        ...groups.get(key).map((item) => row(item, today)),
      ]);
  } else {
    rows = filtered(items, screen.tab).map((item) => row(item, today));
  }

  setChildren(
    screen.body,
    el("div.vault-head", {}, [
      el("div", {}, [
        el("h1", {}, `보관함 ${items.length}`),
        el("p.vault-lead", {}, [
          "에이전트가 사용하는 키·토큰·로그인 정보를 관리합니다. 에이전트는 변수 이름으로만 참조합니다.",
          warn ? el("b", {}, ` ${warn}`) : null,
        ]),
      ]),
      el("div.spacer"),
      el("button.btn.ink", { type: "button", onclick: () => edit(null) }, [icon("plus"), "추가"]),
      el("button.tool", { type: "button", title: "닫기(Esc)", onclick: closeVault }, [
        icon("close"),
      ]),
    ]),
    el("div.vault-tabs", {}, tabs),
    el("div.vault-table", {}, [
      head,
      ...rows,
      rows.length
        ? null
        : el(
            "p.vault-empty",
            {},
            "저장된 항목이 없습니다. 에이전트가 키를 요청하면 입력 창이 열리고, 입력한 값이 여기에 저장됩니다.",
          ),
    ]),
    el(
      "p.vault-foot",
      {},
      "값은 이 PC의 윈도우 계정으로 암호화되어 파일을 다른 PC로 옮겨도 열 수 없습니다. 값 칸을 클릭하면 10초 동안 표시됩니다.",
    ),
  );
}

async function refresh() {
  if (!screen) return;
  try {
    screen.data = await invoke("vault_list");
    render();
  } catch (error) {
    toast(String(error), { tone: "danger" });
  }
}

function onKey(event) {
  if (event.key !== "Escape" || document.querySelector(".backdrop")) return;
  event.stopPropagation();
  closeVault();
}

export async function showVault() {
  if (screen) return refresh();
  const body = el("div.vault-inner");
  const root = el("section.vault", { role: "dialog" }, [body]);
  screen = { root, body, tab: "all", data: { items: [], today: "" } };
  document.body.append(root);
  document.addEventListener("keydown", onKey, true);
  await refresh();
}

function closeVault() {
  screen?.root.remove();
  screen = null;
  document.removeEventListener("keydown", onKey, true);
}

/* ── 추가·고치기 ── */

function formField(label, input, hint) {
  return el("label.vault-field", {}, [
    el("span.ask-label", {}, [el("b", {}, label), hint ? el("span", {}, hint) : null]),
    input,
  ]);
}

async function edit(item) {
  const adding = !item;
  let kind = item?.kind || "key";
  const inputs = {
    title: el("input.field", {
      value: item?.title || "",
      placeholder: "예: 클라우드플레어 API 토큰",
    }),
    name: el("input.field.mono", {
      value: item?.name || "",
      spellcheck: false,
      placeholder: "변수 이름(예: cloudflare_pages_token)",
    }),
    memo: el("input.field", { value: item?.memo || "", placeholder: "용도(선택)" }),
    site: el("input.field", { value: item?.site || "", placeholder: "https://…" }),
    expires: el("input.field", { type: "date", value: item?.expires || "" }),
    repo: el("input.field", {
      value: item?.repo || "",
      placeholder: "비우면 모든 레포 · 레포 폴더 경로",
    }),
  };
  const valuesHost = el("div.vault-values");
  const siteBlock = formField("사이트 주소", inputs.site, "작업실에서 로그인 정보를 입력할 사이트");
  const expiresBlock = formField("만료일", inputs.expires);

  let scopes = null;
  let close;
  let dialogBox = null;
  const saveButton = () => dialogBox?.querySelector(".dialog-actions .main");
  const formValues = () => {
    const values = {};
    for (const input of valuesHost.querySelectorAll("[data-field]")) {
      if (input.value.trim()) values[input.dataset.field] = input.value.trim();
    }
    return values;
  };
  const connectInput = () => ({
    id: item?.id || null,
    name: inputs.name.value,
    title: inputs.title.value,
    memo: inputs.memo.value,
    repo: inputs.repo.value,
    expires: inputs.expires.value,
    values: formValues(),
    scopes: scopes.read(),
  });

  const drawValues = () => {
    const fields = !adding && kind === item.kind ? item.fields : PRESETS[kind];
    const blocks = fields
      .filter((field) => field.kind !== "date")
      .map((field) => [
        field.id,
        formField(
          field.label,
          el("input.field", {
            type: field.kind === "secret" ? "password" : "text",
            autocomplete: "off",
            spellcheck: false,
            dataset: { field: field.id },
            placeholder: adding || kind !== item.kind ? "" : "변경하지 않으려면 비워 두기",
          }),
          field.kind === "secret" ? "에이전트에게 표시되지 않음" : field.hint,
        ),
      ]);
    const google = kind === "google";
    if (google) {
      const block = Object.fromEntries(blocks);
      scopes = scopePicker(
        item?.scopes?.length ? item.scopes : GOOGLE_SCOPES.map((scope) => scope.url),
      );
      setChildren(
        valuesHost,
        clientHelp(block.client_id),
        block.client_secret,
        ...scopes.element,
        connectButton(connectInput, () => {
          close(true);
          refresh();
        }),
        directBlock([block.refresh_token]),
      );
    } else {
      setChildren(valuesHost, ...blocks.map(([, block]) => block));
    }
    saveButton()?.classList.toggle("primary", !google);
    siteBlock.hidden = kind !== "login";
    setChildren(
      expiresBlock.firstChild,
      el("b", {}, google ? "리프레시 토큰 만료일" : "만료일"),
      el(
        "span",
        {},
        google ? "구글 OAuth 앱이 「테스트」 상태면 7일마다 만료" : "모르는 경우 비워 두기",
      ),
    );
  };

  const kindPicker = adding
    ? el(
        "div.vault-kinds",
        {},
        Object.entries(KINDS).map(([id, label]) =>
          el("label", {}, [
            el("input", {
              type: "radio",
              name: "vault-kind",
              value: id,
              checked: id === kind,
              onchange: () => {
                kind = id;
                drawValues();
              },
            }),
            label,
          ]),
        ),
      )
    : null;
  drawValues();

  const body = el("div.vault-form", {}, [
    kindPicker,
    formField("항목", inputs.title),
    formField("변수 이름", inputs.name, "에이전트가 참조하는 이름 · 명령에는 대문자 환경 변수로"),
    valuesHost,
    siteBlock,
    expiresBlock,
    formField("레포", inputs.repo),
    formField("메모", inputs.memo),
    item?.envs?.length
      ? el("p.vault-envs", {}, `명령에 사용되는 환경 변수 — ${item.envs.join(", ")}`)
      : null,
  ]);

  const save = async () => {
    const values = formValues();
    try {
      await invoke("vault_save", {
        input: {
          id: item?.id || null,
          name: inputs.name.value,
          title: inputs.title.value,
          kind,
          memo: inputs.memo.value,
          repo: inputs.repo.value,
          site: inputs.site.value,
          expires: inputs.expires.value,
          values,
        },
      });
      close(true);
      toast(adding ? "보관함 저장 완료" : "수정 완료");
      refresh();
    } catch (error) {
      toast(String(error), { tone: "danger" });
    }
  };
  const remove = async () => {
    const sure = await confirmDialog(
      "보관함 항목 삭제",
      "보관한 값까지 삭제되며 복구할 수 없습니다. 이 이름을 사용하는 에이전트 명령은 더 이상 실행되지 않습니다.",
      "삭제",
      { danger: true, safe: true, subject: item.title },
    );
    if (!sure) return;
    try {
      await invoke("vault_delete", { id: item.id });
      close(true);
      toast("삭제 완료");
      refresh();
    } catch (error) {
      toast(String(error), { tone: "danger" });
    }
  };
  const renew = async () => {
    try {
      await invoke("vault_refresh_now", { id: item.id });
      toast("새 토큰 발급 완료");
    } catch (error) {
      toast(String(error), { tone: "danger" });
    }
    refresh();
  };

  const buttons = [
    !adding && isAuto(item) ? { label: "지금 갱신", value: null, keep: true } : null,
    adding ? null : { label: "삭제", value: null, danger: true, keep: true },
    { label: "취소", value: false },
    { label: adding ? "추가" : "저장", value: null, primary: true, keep: true },
  ].filter(Boolean);
  const actions = { 삭제: remove, "지금 갱신": renew, 추가: save, 저장: save };
  for (const button of buttons) {
    if (actions[button.label]) button.value = () => actions[button.label]();
  }
  await dialog({
    subject: "보관함",
    title: adding ? "보관함에 추가" : item.title,
    body,
    buttons,
    bind: (finish) => {
      close = finish;
      dialogBox = body.closest(".dialog");
      saveButton().classList.toggle("primary", kind !== "google");
    },
  });
  // 허용을 기다리는 중에 양식을 닫으면(Esc·취소) 기다림도 멈춘다
  if (kind === "google") invoke("vault_google_cancel");
}

/* ── 알림 연결 ── */

async function notice() {
  const due = await invoke("vault_notice").catch(() => []);
  if (!due.length) return;
  const names = due
    .map((item) =>
      item.failed
        ? `${item.title}(갱신 실패)`
        : item.days < 0
          ? `${item.title}(만료됨)`
          : `${item.title}(${item.days === 0 ? "오늘" : `${item.days}일 뒤`})`,
    )
    .join(" · ");
  toast(`보관함 — 곧 만료되거나 확인이 필요한 항목: ${names}`, {
    actionLabel: "보관함 열기",
    action: showVault,
    duration: 20000,
  });
}

/** 키 요청 알림 — 요청이 끝나면(넣음·거절·에이전트 떠남) 알림도 거둔다 */
const askToasts = new Map();

async function dropAnswered() {
  const open = new Set((await invoke("vault_asks").catch(() => [])).map((ask) => ask.id));
  closeIfGone(open);
  for (const [id, item] of askToasts) {
    if (open.has(id)) continue;
    item.remove();
    askToasts.delete(id);
  }
}

export function initVault() {
  listen("vault-ask-new", ({ payload }) => {
    askToasts.get(payload.id)?.remove();
    if (isShowing(payload.id)) return;
    askToasts.set(
      payload.id,
      toast(`키 요청 — ${payload.title} · ${agentName(payload.agent)}`, {
        actionLabel: "입력 창 열기",
        action: () => invoke("vault_ask_show", { id: payload.id }),
        duration: 15000,
      }),
    );
  });
  listen("vault-ask-show", ({ payload }) => {
    askToasts.get(payload)?.remove();
    openAsks(payload);
  });
  listen("vault-changed", dropAnswered);
  // 명령 허락 알림은 하나만 — 여러 개가 와도 쌓지 않고 마지막 것으로
  let runToast = null;
  listen("vault-run-ask", ({ payload }) => {
    runToast?.remove();
    runToast = toast(
      `키 값이 출력될 수 있는 명령 실행 요청 — ${agentName(payload.agent)} · 작업실 「응답 대기」에서 허용 또는 거부 필요`,
      { duration: 15000 },
    );
  });
  listen("vault-open", showVault);
  listen("vault-changed", refresh);
  openAsks();
  notice();
  setInterval(notice, NOTICE_EVERY);
  window.addEventListener("focus", notice);
}
