// 코단스 — 「에이전트 연결」: 이 PC의 Claude Code·Codex 사용자 설정에 작업실 도구와 브라우저 도구를 넣고 빼는 화면.
// 바뀌는 줄을 먼저 보여 주고, 원본은 작업실 backup 폴더에 남기고, 되돌리기 한 번이면 넣기 전으로 (2026-12-07)
import { invoke } from "@tauri-apps/api/core";
import { agentName, timeAgo } from "./agentnames.js";
import { dialog, el, setChildren, toast } from "./ui.js";

const INSTALL_HINT = {
  claude: "Claude 앱을 설치하고 Code 탭을 한 번 열면 돼요",
  codex: "Codex 앱을 설치하면 돼요",
};

function toolStatus(link) {
  if (link.error) return el("span.link-status.bad", {}, link.error);
  if (link.state === "linked") {
    const used = link.lastUsed
      ? ` · ${timeAgo(link.lastUsed)}에 작업실을 썼어요`
      : " · 새로 여는 세션부터 써요";
    return el("span.link-status.on", {}, `작업실 MCP 연결됨${used}`);
  }
  if (link.state === "partial")
    return el("span.link-status", {}, "작업실 MCP 일부만 연결됨 — 다시 연결하면 맞춰져요");
  return el("span.link-status", {}, link.found ? "작업실 MCP 연결 안 됨" : "이 PC에서 못 찾음");
}

/** 대화는 작업실 도구 연결과 따로 — 이 PC에서 실행 파일을 찾았는지로 된다 */
function chatStatus(link, exe) {
  if (!(link.id in INSTALL_HINT)) return null;
  if (!exe) return el("span.link-status.bad", {}, `채팅 불가 — ${INSTALL_HINT[link.id]}`);
  const inApp = /WindowsApps|Claude-Data|\\Claude\\claude-code/i.test(exe);
  return el(
    "span.link-status.on",
    { title: exe },
    `채팅 가능 — ${inApp ? "데스크톱 앱 내장 버전" : "별도 설치 버전"}을 사용해요`,
  );
}

function statusOf(link, exe) {
  return el("div.link-states", {}, [toolStatus(link), chatStatus(link, exe)]);
}

function preview(link) {
  const replaced = link.changes.some((line) => line.startsWith("-"));
  return el("div.link-preview", {}, [
    el(
      "p.link-preview-head",
      {},
      replaced
        ? "연결을 누르면 이렇게 바뀌어요 — 이전 항목을 현재 버전으로, 다른 설정은 그대로"
        : "연결을 누르면 이렇게 바뀌어요 — 두 항목 추가, 다른 설정은 그대로",
    ),
    el(
      "pre.link-lines",
      {},
      link.changes.map((line) => el(line.startsWith("-") ? "del" : "ins", {}, line)),
    ),
    el("p.link-note", {}, "변경 전 설정은 백업해요 · 「실행 취소」 한 번이면 원래대로"),
  ]);
}

export async function showAgentLinks() {
  const body = el("div.links");
  let alive = true;

  const unlink = async (link) => {
    try {
      await invoke("agent_unlink", { id: link.id });
      toast(`${link.name} 연결을 해제했어요 — 연결 전 설정으로 복원했어요`);
    } catch (error) {
      toast(String(error), { tone: "danger" });
    }
    render();
  };

  const linkUp = async (link) => {
    try {
      await invoke("agent_link", { id: link.id });
      toast(`${link.name}에 연결했어요 — 새로 여는 세션부터 작업실을 써요`, {
        actionLabel: "실행 취소",
        action: () => unlink(link),
        duration: 10000,
      });
    } catch (error) {
      toast(String(error), { tone: "danger" });
    }
    render();
  };

  const copySnippet = async () => {
    await navigator.clipboard.writeText(await invoke("agent_link_snippet"));
    toast("설정을 복사했어요 — 그 도구의 MCP 설정(mcpServers)에 붙여 넣으세요");
  };

  const row = (link, tools) => {
    const button =
      link.state === "linked"
        ? el("button.btn", { type: "button", onclick: () => unlink(link) }, "연결 해제")
        : link.found
          ? el("button.btn.ink", { type: "button", onclick: () => linkUp(link) }, "연결")
          : null;
    const showPreview = link.found && link.state !== "linked" && link.changes.length > 0;
    return el("section.link-row", {}, [
      el("div.link-name", {}, [
        el("strong", {}, link.name),
        el("span", {}, `${link.found ? "찾음" : "못 찾음"} · 사용자 설정 ${link.file}`),
      ]),
      statusOf(link, tools[link.id]),
      el("div.link-action", {}, button),
      showPreview ? preview(link) : null,
    ]);
  };

  const checkRow = async () => {
    const room = await invoke("workroom_state").catch(() => null);
    const seen = (room?.agents || []).filter((agent) => agent.alive);
    return el("section.link-row", {}, [
      el("div.link-name", {}, [
        el("strong", {}, "연결 확인"),
        el("span", {}, "에이전트에게 「작업실 연결 확인해 줘」라고 말해 보세요"),
      ]),
      seen.length
        ? el(
            "span.link-status.on",
            {},
            seen
              .map((agent) => agentName(agent.agent))
              .filter((name, i, all) => all.indexOf(name) === i)
              .join(" · ") + " — 작업실에 연결됨",
          )
        : el("span.link-status", {}, "작업실이 응답하면 여기에 이름이 떠요"),
      el("div.link-action"),
    ]);
  };

  // 연결 확인 줄만 몇 초마다 새로 그린다(단추 줄을 다시 그리면 누르는 중에 사라진다)
  const checkSlot = el("div.link-check");
  const refreshCheck = async () => {
    if (alive) checkSlot.replaceChildren(await checkRow());
  };

  async function render() {
    if (!alive) return;
    const [links, tools] = await Promise.all([
      invoke("agent_links"),
      invoke("agentchat_tools").catch(() => ({})),
    ]);
    setChildren(
      body,
      el(
        "p.links-intro",
        {},
        "이 PC에서 찾은 에이전트예요. 「채팅」은 코단스에서 세션과 메시지를 주고받는 것으로, 앱만 있으면 따로 할 일이 없어요. 「작업실 MCP」는 연결하면 에이전트가 작업실 브라우저와 도구(로그인 요청·실시간 보기·보관함 키 요청·키 넣고 실행)를 쓸 수 있어요. 키·토큰 값은 에이전트에게 가지 않고 보관함 변수 이름으로만 참조해요.",
      ),
      ...links.map((link) => row(link, tools)),
      el("section.link-row", {}, [
        el("div.link-name", {}, [
          el("strong", {}, "다른 에이전트"),
          el("span", {}, "Cursor · Gemini CLI · Windsurf 등 MCP를 쓰는 도구"),
        ]),
        el("span.link-status", {}, "설정을 복사해 그 도구에 붙여 넣어요"),
        el(
          "div.link-action",
          {},
          el("button.btn", { type: "button", onclick: copySnippet }, "설정 복사"),
        ),
      ]),
      checkSlot,
    );
    refreshCheck();
  }

  await render();
  const timer = setInterval(refreshCheck, 4000);
  await dialog({
    subject: "설정",
    title: "MCP 연결",
    body,
    wide: true,
    buttons: [{ label: "닫기", value: null, primary: true }],
  });
  alive = false;
  clearInterval(timer);
}
