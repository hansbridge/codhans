// 코단스 — 작업실 화면: 맨 위 줄(주소·메모리·창 단추), 에이전트·방금 바꾼 파일·보는 중 목록, 탭 줄, 실시간 보기,
// 사장님 차례, 아래 줄(조종 중·오늘 연 사이트·손 모드).
// 브라우저 탭 화면은 앱이 탭 자리(#wr-stage)에 겹쳐 놓는다. 그 자리 위에는 메뉴·대화상자를 띄우지 않는다(브라우저 화면에 가려진다) (2026-12-07)
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { brandSymbol } from "./about.js";
import { agentName, timeAgo } from "./agentnames.js";
import { el, icon, setChildren, toast } from "./ui.js";
import { windowButtons } from "./winbuttons.js";
import * as live from "./workroomlive.js";

const top = document.getElementById("wr-top");
const agentsHost = document.getElementById("wr-agents");
const tabsHost = document.getElementById("wr-tablist");
const stage = document.getElementById("wr-stage");
const turnHost = document.getElementById("wr-turn");
const foot = document.getElementById("wr-foot");

let state = { tabs: [], agents: [], requests: [], active: null, hand: false, queued: 0 };

const address = el("input.wr-address", {
  spellcheck: false,
  placeholder: "주소를 넣고 Enter",
  onfocus: (event) => event.target.select(),
  onkeydown: onAddressKey,
});
const memoryLabel = el("span.wr-memory", {
  title: "작업실 브라우저가 쓰는 메모리(화면 엔진 프로세스의 개인 메모리 합계)",
});

/* ── 도우미 ── */

const VIEW_KEYS = { Digit1: "source", Digit2: "split", Digit3: "preview" };

const activeTab = () => state.tabs.find((tab) => tab.id === state.active);

/** 「N초 전」은 1초마다 글자만 고친다(단추를 다시 그리면 누르는 중에 사라진다) */
const ago = (at) => el("span", { dataset: { at } }, timeAgo(at));

function repoName(path) {
  return (path || "")
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop();
}

function run(command, args) {
  return invoke(command, args).catch((error) => toast(String(error), { tone: "danger" }));
}

/* ── 맨 위 줄 ── */

function mountTop() {
  setChildren(
    top,
    el("div.wr-brand", { "data-tauri-drag-region": "" }, [
      brandSymbol("wr-sym"),
      el("strong", { "data-tauri-drag-region": "" }, "코단스 작업실"),
      el("span.wr-badge", { "data-tauri-drag-region": "" }, "에이전트 전용"),
    ]),
    el("div.wr-address-box", { "data-tauri-drag-region": "" }, [address]),
    el("div.wr-top-right", { "data-tauri-drag-region": "" }, [memoryLabel, ...windowButtons()]),
  );
}

function renderAddress() {
  if (document.activeElement === address) return;
  const tab = activeTab();
  address.readOnly = tab?.kind !== "browser";
  address.value = !tab
    ? ""
    : tab.kind === "live"
      ? live.addressOf(tab)
      : tab.address === "about:blank"
        ? ""
        : tab.address;
}

function onAddressKey(event) {
  if (event.key === "Escape") {
    address.blur();
    renderAddress();
  }
  if (event.key !== "Enter" || address.readOnly || !address.value.trim()) return;
  run("workroom_navigate", { address: address.value });
  address.blur();
}

async function refreshMemory() {
  const megabytes = await invoke("workroom_memory").catch(() => null);
  memoryLabel.textContent = megabytes ? `작업실 ${megabytes.toLocaleString()}MB` : "";
}

/* ── 왼쪽: 작업 중인 에이전트 · 보는 중 ── */

function kindLine(tab) {
  if (tab.kind === "live") return live.kindOf(tab);
  const owner = tab.owner ? agentName(tab.owner) : null;
  return ["에이전트 브라우저", owner, tab.pinned && "고정"].filter(Boolean).join(" · ");
}

/** 에이전트가 방금 바꾼 파일 — 누르면 그 실시간 보기 탭의 원본으로 */
function recentFile(file, index) {
  return el(
    `button.wr-recent${index === 0 ? ".latest" : ""}`,
    {
      type: "button",
      title: file.path,
      onclick: async () => {
        await run("workroom_select", { id: file.tab });
        live.openPath(file.tab, file.path);
      },
    },
    [el("span.wr-recent-name", {}, file.rel), " · ", ago(file.at)],
  );
}

function renderAgents() {
  const agents = state.agents.map((agent) =>
    el(`div.wr-agent${agent.alive ? "" : ".gone"}`, {}, [
      el("div.wr-agent-name", {}, [el("i.wr-dot"), agentName(agent.agent)]),
      el(
        "div.wr-agent-line",
        { title: agent.repo },
        [repoName(agent.repo), agent.doing].filter(Boolean).join(" · "),
      ),
      agent.files?.length ? el("div.wr-recents", {}, agent.files.map(recentFile)) : null,
    ]),
  );
  const watching = state.tabs.map((tab) =>
    el(
      `button.wr-watch${tab.id === state.active ? ".on" : ""}`,
      { type: "button", title: tab.address, onclick: () => run("workroom_select", { id: tab.id }) },
      [el("strong", {}, tab.title || "새 탭"), el("span", {}, kindLine(tab))],
    ),
  );

  setChildren(
    agentsHost,
    el("h2.wr-head", {}, "작업 중인 에이전트"),
    agents.length
      ? el("div.wr-agents", {}, agents)
      : el("div.wr-empty", {}, [
          el("p", {}, "아직 연결된 에이전트가 없어요. MCP로 연결하면 에이전트가 이 창의 브라우저를 써요."),
          el("button.btn", { type: "button", onclick: () => invoke("workroom_show_links") }, "MCP 연결"),
        ]),
    el("h2.wr-head.rule", {}, "보는 중"),
    el("div.wr-watching", {}, watching),
  );
}

/* ── 가운데: 탭 줄과 탭 자리 ── */

function renderTabs() {
  const tabs = state.tabs.map((tab) =>
    el(
      `div.wr-tab${tab.id === state.active ? ".on" : ""}${tab.pinned ? ".pinned" : ""}`,
      {
        title: tab.address,
        onclick: () => run("workroom_select", { id: tab.id }),
        onauxclick: (event) => event.button === 1 && run("workroom_close", { id: tab.id }),
      },
      [
        el(
          "button.wr-tab-pin",
          {
            type: "button",
            title: tab.pinned ? "고정 풀기" : "고정 — 에이전트가 연결을 끊어도 남겨 둠",
            onclick: (event) => {
              event.stopPropagation();
              run("workroom_pin", { id: tab.id, pinned: !tab.pinned });
            },
          },
          [icon("pin")],
        ),
        el("span.wr-tab-title", {}, tab.title || "새 탭"),
        el(
          "button.wr-tab-close",
          {
            type: "button",
            title: "탭 닫기",
            onclick: (event) => {
              event.stopPropagation();
              run("workroom_close", { id: tab.id });
            },
          },
          [icon("close")],
        ),
      ],
    ),
  );
  setChildren(
    tabsHost,
    ...tabs,
    el(
      "button.wr-tab-add",
      {
        type: "button",
        title: "새 탭",
        onclick: async () => {
          await run("workroom_new_tab");
          address.focus();
        },
      },
      [icon("plus")],
    ),
  );
}

/** 실시간 보기 탭은 이 화면이 그린다. 브라우저 탭이면 감춰 두고 앱이 브라우저를 겹쳐 놓는다. */
function renderStage() {
  live.prune(state.tabs);
  const tab = activeTab();
  if (tab?.kind === "live") live.show(tab);
  else live.hide();
}

function reportLayout() {
  const rect = stage.getBoundingClientRect();
  invoke("workroom_layout", {
    x: rect.left,
    y: rect.top,
    width: rect.width,
    height: rect.height,
  });
}

/* ── 오른쪽: 사장님 차례 ── */

/** 카드 하나 — 제목·누가·언제·이유·단추 */
function card(title, agent, at, note, reason, actions, body = null) {
  return el("section.wr-ask", {}, [
    el("h3", {}, title),
    el("p", {}, [agent ? `${agentName(agent)} · ` : "", ago(at), note ? ` · ${note}` : ""]),
    reason ? el("p.wr-ask-reason", {}, reason) : null,
    body,
    el("div.wr-ask-actions", {}, actions),
  ]);
}

const button = (label, command, args, primary = false) =>
  el(`button.${primary ? "btn.primary" : "link"}`, { type: "button", onclick: () => run(command, args) }, label);

function loginCard(item) {
  const fills = item.started
    ? (item.fills || []).map((fill) => button(`보관함에서 채우기 — ${fill.title}`, "vault_fill", { id: fill.id }))
    : [];
  const actions = item.started
    ? [button("로그인 완료 — 에이전트 재개", "workroom_hand", { on: false }, true), ...fills]
    : [
        button("이 창에서 로그인", "workroom_login_start", { id: item.id }, true),
        button("무시", "workroom_dismiss", { id: item.id }),
      ];
  return card(
    `로그인이 필요해요 — ${item.site}`,
    item.agent,
    item.at,
    "로그인하는 동안 에이전트는 일시 중지돼요",
    item.reason,
    actions,
  );
}

/** 키 요청 — 값은 여기서 받지 않는다. 편집기 창의 입력 창으로 */
function keyCard(item) {
  return card(
    `키가 필요해요 — ${item.title}`,
    item.agent,
    item.at,
    "값은 편집기 창의 입력 창에서 입력해요",
    item.why,
    [
      button("입력 창 열기", "vault_ask_show", { id: item.id }, true),
      button("거부", "vault_ask_cancel", { id: item.id }),
    ],
  );
}

/** 키 값을 찍을 수 있는 명령 — 허락하면 돌리고 출력은 가려서 돌려준다 */
function runCard(item) {
  return card(
    "키 값이 출력될 수 있는 명령이에요",
    item.agent,
    item.at,
    `사용 키 ${item.keys.join(", ")}`,
    `${item.reason} — 허용하면 실행하고, 출력에 나온 값은 ••••로 가려서 전달해요`,
    [
      button("허용하고 실행", "vault_run_decide", { id: item.id, allow: true }, true),
      button("거부", "vault_run_decide", { id: item.id, allow: false }),
    ],
    el("pre.wr-ask-command", {}, item.command),
  );
}

function tokenCard(item) {
  return card(
    `토큰을 새로 받지 못했어요 — ${item.title}`,
    null,
    item.at,
    "보관함에서 다시 연결해 주세요",
    item.message,
    [button("보관함 열기", "vault_open", {}, true), button("무시", "vault_dismiss", { id: item.id })],
  );
}

const CARDS = { login: loginCard, key: keyCard, run: runCard, token: tokenCard };

function renderRequest(item) {
  return CARDS[item.kind]?.(item) ?? null;
}

function renderTurn() {
  const pending = state.requests;
  setChildren(
    turnHost,
    el("h2.wr-turn-title", {}, `응답 대기 ${pending.length}`),
    el(
      "p.wr-turn-sub",
      {},
      pending.length ? "에이전트가 기다리는 일이에요" : "기다리는 일이 없어요",
    ),
    ...pending.map(renderRequest),
  );
}

/* ── 아래 줄 ── */

let footRecent = false;

/** 그 에이전트가 아직 붙어 있고 마지막 동작이 5분 안이면 「조종 중」 */
function controlling() {
  const last = state.lastAction;
  const linked = state.agents.some((item) => item.agent === last?.agent && item.alive);
  return Boolean(last && linked && Date.now() - last.at < 5 * 60 * 1000);
}

function renderFoot() {
  const last = state.lastAction;
  const recent = controlling();
  footRecent = recent;
  const hand = state.hand
    ? `직접 제어 모드 켜짐 · 에이전트 명령 ${state.queued}개 대기 중 · F8로 끄기`
    : "직접 제어 모드 F8";

  setChildren(
    foot,
    el(
      "span",
      {},
      recent
        ? [`${agentName(last.agent)}가 제어 중 · 마지막 동작 `, ago(last.at)]
        : "제어 중인 에이전트 없음",
    ),
    el("span", {}, `오늘 연 사이트 ${state.sitesToday || 0}곳`),
    el("div.spacer"),
    el(
      `button.wr-hand${state.hand ? ".on" : ""}`,
      {
        type: "button",
        title: "에이전트 제어를 잠시 멈추고 이 창을 직접 써요. 끄면 쌓인 명령이 차례로 실행돼요.",
        onclick: toggleHand,
      },
      hand,
    ),
  );
}

function toggleHand() {
  run("workroom_hand", { on: !state.hand });
}

/* ── 그리기·연결 ── */

function render() {
  document.body.classList.toggle("hand", state.hand);
  renderAddress();
  renderAgents();
  renderTabs();
  renderStage();
  renderTurn();
  renderFoot();
}

function tickAges() {
  for (const node of document.querySelectorAll("[data-at]")) {
    node.textContent = timeAgo(Number(node.dataset.at));
  }
  if (controlling() !== footRecent) renderFoot();
}

async function start() {
  mountTop();
  state = await invoke("workroom_state");
  render();
  listen("workroom-state", ({ payload }) => {
    state = payload;
    render();
  });
  listen("workroom-change", ({ payload }) => {
    live.onChange(payload);
    renderAddress();
  });

  new ResizeObserver(reportLayout).observe(stage);
  reportLayout();
  window.addEventListener("keydown", (event) => {
    // 편집기와 같은 보기 단축키 — 한글 입력 중에도 먹게 자판 위치(code)로 읽는다
    const view = event.ctrlKey && !event.shiftKey && !event.altKey && VIEW_KEYS[event.code];
    if (view) {
      event.preventDefault();
      live.setMode(view);
      return;
    }
    if (event.ctrlKey && !event.shiftKey && !event.altKey && event.code === "KeyP") {
      event.preventDefault();
      live.print();
      return;
    }
    if (event.key !== "F8") return;
    event.preventDefault();
    if (!event.repeat) toggleHand();
  });

  setInterval(tickAges, 1000);
  refreshMemory();
  setInterval(refreshMemory, 5000);
}

start();
