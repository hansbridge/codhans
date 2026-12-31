// 코단스 — 세션 탭에서 다른 PC의 대화를 원격 웹 화면으로 띄우기. 휴대폰은 이 기기에 에이전트가 없어 늘 이 화면이다 (2026-12-30)
import { showDemo, state } from "./agentdata.js";
import { remotePageUrl } from "./agentremote.js";
import { savePhoneServer } from "./myserver.js";
import { IS_ANDROID } from "./platform.js";
import { setSetting, settings } from "./store.js";
import { el, icon, setChildren } from "./ui.js";

let remoteView = IS_ANDROID || Boolean(settings.agentRemoteView);
let remoteFrame = null;
/** 휴대폰: 서버 주소를 다시 묻는 중인가, 붙여 넣은 페어링 링크의 코드(#pair=…) */
let askServer = false;
let phonePair = "";
let redraw = () => {};

export const isRemoteView = () => remoteView;

export function showRemote(on) {
  remoteView = IS_ANDROID || on;
  setSetting("agentRemoteView", remoteView);
  redraw();
}

const needsServer = () => (IS_ANDROID && askServer) || !remotePageUrl();

/** 보기만 하는 기기의 첫 화면: PC에서 켠 「원격 제어」의 서버 주소를 받아 그 페이지를 연다. 서버 키는 필요 없다 */
function serverForm() {
  const input = el("input.field", {
    type: "url",
    placeholder: "https://codhans-server.내계정.workers.dev",
    value: settings.server?.url || "",
    spellcheck: false,
  });
  const note = el("small", { role: "alert" });
  const open = (event) => {
    event.preventDefault();
    const text = input.value;
    if (!savePhoneServer(text)) {
      note.textContent = "서버 주소 확인 필요";
      return;
    }
    phonePair = text.match(/#pair=\w+/)?.[0] || "";
    askServer = false;
    remoteFrame = null;
    redraw();
  };
  return el("form.rm-address", { onsubmit: open }, [
    el("h3", {}, IS_ANDROID ? "PC 에이전트 세션 원격 제어" : "다른 PC 원격 제어"),
    el(
      "p",
      {},
      "PC에서 진행 중인 에이전트 대화를 이 기기에서 이어 갑니다. 두 기기는 내 서버를 거쳐 연결되므로, 대화가 있는 PC의 「원격 제어」 창에 표시된 서버 주소를 먼저 입력합니다. 그 PC는 켜져 있어야 합니다.",
    ),
    el("label.cl-field", {}, [el("span", {}, "서버 주소"), input, note]),
    el("button.btn.primary", { type: "submit" }, "연결"),
    ...(IS_ANDROID
      ? [
          el("p.rm-or", {}, "연결할 PC가 없는 경우"),
          el(
            "button.btn.rm-try",
            { type: "button", onclick: () => showDemo(true) },
            "예시로 둘러보기",
          ),
        ]
      : []),
  ]);
}

document.addEventListener("theme-changed", () => {
  const frame = document.querySelector(".rm-frame");
  frame?.contentWindow.postMessage({ theme: settings.theme }, "*");
});

const demoPane = () =>
  el("div.rm-pane.rm-demo", {}, [
    el("iframe.rm-frame", {
      title: "예시로 둘러보기",
      src: `/rcdemo.html?theme=${settings.theme}`,
    }),
  ]);

function changeServer() {
  askServer = true;
  remoteFrame = null;
  redraw();
}

/** 세션 목록이 뜬 뒤에는 원격 화면의 「설정」이 주소 변경을 맡아 위 줄을 접는다. 옛 서버는 알리지 않으므로 줄이 남는다 */
window.addEventListener("message", ({ source, data }) => {
  if (!remoteFrame || source !== remoteFrame.contentWindow || !data?.rc) return;
  if (data.rc === "server") return changeServer();
  remoteFrame.parentElement?.classList.toggle("listed", data.rc === "list");
});

const phoneBar = () =>
  el("header.rm-pane-head", {}, [
    el("span", {}, new URL(remotePageUrl()).host),
    el("button.btn", { type: "button", onclick: changeServer }, "서버 주소 변경"),
  ]);

const desktopBar = () =>
  el("header.rm-pane-head", {}, [
    el("button.btn", { type: "button", onclick: () => showRemote(false) }, [
      icon("chevronLeft"),
      "이 PC의 세션",
    ]),
    el("span", {}, "제어할 PC의 「원격 제어」 → 「기기 페어링」에 표시된 코드 입력"),
  ]);

function remotePane() {
  if (state.demo) return demoPane();
  if (needsServer())
    return IS_ANDROID ? serverForm() : el("div.rm-pane", {}, [desktopBar(), serverForm()]);
  remoteFrame ||= el("iframe.rm-frame", {
    title: "다른 PC 원격 제어",
    src: `${remotePageUrl()}?theme=${settings.theme}${IS_ANDROID ? "&app=phone" : ""}${phonePair}`,
    allow: "clipboard-write",
  });
  return el("div.rm-pane", {}, [IS_ANDROID ? phoneBar() : desktopBar(), remoteFrame]);
}

/** 이미 띄운 화면이면 그대로 두고, 아니면 바꿔 넣는다 */
export function renderRemote(host, rerender) {
  redraw = rerender;
  let shown = remoteFrame && host.contains(remoteFrame);
  if (state.demo) shown = host.querySelector(".rm-demo");
  else if (needsServer()) shown = host.querySelector(".rm-address");
  if (!shown) setChildren(host, remotePane());
}
