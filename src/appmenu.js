// 코단스 — 일반 설정 메뉴(제목 표시줄 맨 오른쪽 톱니바퀴): 도구 모음 모양, 작업실·에이전트 연결, 기본 프로그램, 단축키, 만든 사람 (2026-12-05)
import { officeInside } from "./docs.js";
import { settings, setSetting } from "./store.js";
import { api } from "./api.js";
import { el, iconButton, menuAt, dialog, toast } from "./ui.js";
import { showAbout } from "./about.js";
import { APP_NAME } from "./app.js";
import { IS_ANDROID } from "./platform.js";
import { checkForUpdate } from "./updater.js";
import * as androidUpdate from "./androidupdate.js";
import { showAgentLinks } from "./agentlink.js";
import { showVault } from "./keyvault.js";
import { IS_FIRST } from "./windows.js";

const SHORTCUTS = [
  [
    "파일",
    [
      ["Ctrl+N", "새 문서"],
      ["Ctrl+O", "열기"],
      ["Ctrl+Shift+F", "통합검색"],
      ["Ctrl+S", "저장"],
      ["Ctrl+Shift+S", "다른 이름으로 저장"],
      ["Ctrl+P", "인쇄"],
      ["Ctrl+W", "탭 닫기"],
      ["Ctrl+Shift+T", "닫은 탭 다시 열기"],
      ["Ctrl+Tab", "다음 탭"],
      ...(IS_ANDROID ? [] : [["Ctrl+\\", "분할 화면으로 탭 이동"]]),
    ],
  ],
  [
    "편집",
    [
      ["Ctrl+F · Ctrl+H", "찾기 · 바꾸기"],
      ["Ctrl+D", "다음 일치 항목 선택"],
      ["Shift+Alt+F", "서식 지정"],
      ["Ctrl+B · Ctrl+I · Ctrl+K", "굵게 · 기울임 · 링크"],
    ],
  ],
  [
    "보기",
    [
      ["Ctrl+Shift+O", "제목으로 이동"],
      ["Ctrl+Shift+E", "탐색기"],
      ["Ctrl+1 · 2 · 3", "원문 · 나란히 · 보기"],
      ["Ctrl+`", "터미널"],
      ["Ctrl+Shift+D", "문서·AI 화면 전환"],
      ["F11", "전체보기"],
      ["← · → · Ctrl+Alt+G", "PDF 이전 쪽 · 다음 쪽 · 쪽 번호 입력"],
      ["F1", "족보"],
      ["F5", "파이썬 파일 실행"],
      ["Ctrl+= · Ctrl+- · Ctrl+0", "글자 크게 · 작게 · 기본"],
    ],
  ],
];

function setToolbarMode(mode) {
  setSetting("toolbarMode", mode);
  document.dispatchEvent(new CustomEvent("toolbar-mode-changed"));
}

function showShortcuts() {
  const body = el(
    "div.shortcut-sheet",
    {},
    SHORTCUTS.map(([group, rows]) =>
      el("section", {}, [
        el("h3", {}, group),
        el(
          "dl",
          {},
          rows.flatMap(([keys, label]) => [el("dt", {}, keys), el("dd", {}, label)]),
        ),
      ]),
    ),
  );
  dialog({
    title: "단축키",
    body,
    wide: true,
    buttons: [{ label: "닫기", value: null }],
  });
}

// 윈도우는 앱이 스스로 기본 앱을 바꾸지 못하게 막아 둔다. 설치 때 등록해 둔 이 앱의 기본 앱 화면을 열어 준다.
export function openDefaultApps() {
  api.openDefault(`ms-settings:defaultapps?registeredAppUser=${encodeURIComponent(APP_NAME)}`);
  toast(`열린 윈도우 설정에서 .md 등 확장자 옆을 눌러 「${APP_NAME}」을 고르면 돼요`, {
    duration: 9000,
  });
}

function openWorkroom() {
  api.openWorkroom().catch((error) => toast(String(error), { tone: "danger" }));
}

export function appMenuButton() {
  const mode = settings.toolbarMode || "simple";
  return iconButton("settings", "일반 설정", (event) =>
    menuAt(event.currentTarget, [
      {
        label: "도구 모음: 간단히 보기 — 아이콘만 한 줄",
        checked: mode === "simple",
        action: () => setToolbarMode("simple"),
      },
      {
        label: "도구 모음: 자세히 보기 — 이름까지 두 줄",
        checked: mode === "detail",
        action: () => setToolbarMode("detail"),
      },
      "-",
      {
        label: "워드·엑셀·파워포인트·한글 파일을 코단스에서 보기",
        checked: officeInside(),
        action: () => setSetting("officeInside", !officeInside()),
      },
      "-",
      { label: "작업실 열기", icon: "monitor", desktop: true, action: openWorkroom },
      { label: "MCP 연결", icon: "plug", desktop: true, action: showAgentLinks },
      IS_FIRST ? { label: "보관함", icon: "shield", desktop: true, action: showVault } : null,
      "-",
      { label: "기본 앱으로 설정", icon: "fileCheck", desktop: true, action: openDefaultApps },
      { label: "단축키", icon: "keyboard", action: showShortcuts },
      IS_FIRST
        ? {
            label: "업데이트 확인",
            icon: "refresh",
            action: IS_ANDROID ? androidUpdate.checkNow : checkForUpdate,
          }
        : null,
      "-",
      { label: `${APP_NAME} 정보`, icon: "info", action: showAbout },
    ].filter(Boolean)),
  );
}
