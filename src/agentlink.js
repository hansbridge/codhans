// 코단스 — 「에이전트 연결」: 이 PC의 Claude Code·Codex 사용자 설정에 작업실 도구와 브라우저 도구를 넣고 빼는 화면.
// 바뀌는 줄을 먼저 보여 주고, 원본은 작업실 backup 폴더에 남기고, 되돌리기 한 번이면 넣기 전으로 (2026-12-07)
import { invoke } from "@tauri-apps/api/core";
import { agentName, timeAgo } from "./agentnames.js";
import { dialog, el, setChildren, toast } from "./ui.js";

const INSTALL_HINT = {
  claude: "Claude 앱 설치 후 Code 탭을 한 번 열면 사용 가능",
  codex: "Codex 앱을 설치하면 사용 가능",
};

function toolStatus(link) {
  if (link.error) return el("span.link-status.bad", {}, link.error);
  if (link.state === "linked") {
    const used = link.lastUsed
      ? ` · 작업실 사용 ${timeAgo(link.lastUsed)}`
      : " · 새로 여는 세션부터 사용 가능";
    return el("span.link-status.on", {}, `작업실 MCP 연결됨${used}`);
  }
  if (link.state === "partial")
    return el("span.link-status", {}, "작업실 MCP 일부만 연결됨 · 다시 연결 필요");
  return el("span.link-status", {}, link.found ? "작업실 MCP 연결 안 됨" : "이 PC에 설치되지 않음");
}

/** 대화는 작업실 도구 연결과 따로 — 이 PC에서 실행 파일을 찾았는지로 된다 */
function chatStatus(link, exe) {
  if (!(link.id in INSTALL_HINT)) return null;
  if (!exe) return el("span.link-status.bad", {}, `채팅 불가 — ${INSTALL_HINT[link.id]}`);
  const inApp = /WindowsApps|Claude-Data|\\Claude\\claude-code/i.test(exe);
  return el(
    "span.link-status.on",
    { title: exe },
    `채팅 가능 — ${inApp ? "데스크톱 앱 내장 버전" : "별도 설치 버전"} 사용`,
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
        ? "연결 시 변경 내용 — 이전 항목을 현재 버전으로 교체, 다른 설정은 유지"
        : "연결 시 변경 내용 — 두 항목 추가, 다른 설정은 유지",
    ),
    el(
      "pre.link-lines",
      {},
      link.changes.map((line) => el(line.startsWith("-") ? "del" : "ins", {}, line)),
    ),
    el("p.link-note", {}, "변경 전 설정 자동 백업 · 「실행 취소」로 복원 가능"),
  ]);
}

export async function showAgentLinks() {
  const body = el("div.links");
  let alive = true;

  const unlink = async (link) => {
    try {
      await invoke("agent_unlink", { id: link.id });
      toast(`${link.name} 연결 해제 완료 — 연결 전 설정으로 복원됨`);
    } catch (error) {
      toast(String(error), { tone: "danger" });
    }
    render();
  };

  const linkUp = async (link) => {
    try {
      await invoke("agent_link", { id: link.id });
      toast(`${link.name} 연결 완료 — 새로 여는 세션부터 작업실 사용 가능`, {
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
    toast("설정 복사 완료 — 사용할 도구의 MCP 설정(mcpServers)에 붙여넣기");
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
        el("span", {}, `${link.found ? "설치됨" : "설치 안 됨"} · 사용자 설정 ${link.file}`),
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
        el("span", {}, "에이전트에게 「작업실 연결 확인해 줘」 메시지 전송"),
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
        : el("span.link-status", {}, "작업실이 응답하면 에이전트 이름이 표시됩니다"),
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
        "이 PC에 설치된 에이전트 목록입니다. 「채팅」은 코단스에서 에이전트와 메시지를 주고받는 기능으로, 앱이 설치되어 있으면 별도 설정이 필요 없습니다. 「작업실 MCP」를 연결하면 에이전트가 작업실 브라우저와 도구(로그인 요청·실시간 보기·보관함 키 요청·키를 사용한 명령 실행)를 사용할 수 있습니다. 키·토큰 값은 에이전트에게 전달되지 않고 보관함 변수 이름으로만 참조됩니다.",
      ),
      ...links.map((link) => row(link, tools)),
      el("section.link-row", {}, [
        el("div.link-name", {}, [
          el("strong", {}, "다른 에이전트"),
          el("span", {}, "Cursor · Gemini CLI · Windsurf 등 MCP 지원 도구"),
        ]),
        el("span.link-status", {}, "설정을 복사해 해당 도구에 붙여넣기"),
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
    buttons: [{ label: "닫기", value: null }],
  });
  alive = false;
  clearInterval(timer);
}
