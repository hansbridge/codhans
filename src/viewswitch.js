// 코단스 — 문서·AI 화면 전환: 두 칸을 나란히 두고 고른 쪽에 포인트색 밑줄. PC는 제목 표시줄, 휴대폰은 아래 메뉴 오른쪽 끝 (2026-12-30)
import { hide as showDocument, isDocsViewOpen, showDocsView } from "./agentdocs.js";
import { sessionsCount } from "./agentsessions.js";
import { waitingCount } from "./agentdata.js";
import { el } from "./ui.js";

const VIEWS = {
  doc: {
    label: "문서",
    title: "문서 화면 (Ctrl+Shift+D로 전환)",
    open: showDocument,
    // 귀퉁이를 접은 종이
    shape:
      '<path d="M4.1 4.7 12.25 2l7.65 4.9v11.7L4.1 22.3Z"/>' +
      '<path class="point" d="M12.25 2v7.4l7.65-2.5Z"/>' +
      '<path class="cut" d="m7.65 13.1 8.55-2.25m-8.55 6.35 5.4-1.42"/>',
  },
  ai: {
    label: "AI",
    title: "AI 화면 — 세션과 대화·기다리는 질문·최근 활동·내가 한 말·문서 (Ctrl+Shift+D로 전환)",
    open: () => isDocsViewOpen() || showDocsView(),
    // 질문과 답을 비스듬히 포갠 종이 두 장. 회사 심벌과 기울기가 같다
    shape:
      '<path d="M1.6 6.77 16.8 1.75V8.1L1.6 13.12Z"/>' +
      '<path class="point" d="M6 13.54 22.4 8.13v7.9l-4.15 1.37v4.52l-4.7-2.97L6 21.44Z"/>',
  },
};

function mark(shape) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("view-mark");
  svg.innerHTML = shape;
  return svg;
}

/** AI 쪽 숫자: 지금 내 차례인 대화 + 답을 기다리는 지난 질문 */
function badge() {
  const count = (sessionsCount() || 0) + waitingCount();
  return count ? el("span.tool-badge", {}, count > 99 ? "99+" : count) : null;
}

function viewButton(id, pressed) {
  const { label, title, open, shape } = VIEWS[id];
  return el(
    `button.view-button.${id}`,
    { type: "button", title, onclick: open, "aria-pressed": String(pressed) },
    [mark(shape), el("span", {}, label), id === "ai" ? badge() : null],
  );
}

export function viewSwitch() {
  const current = isDocsViewOpen() ? "ai" : "doc";
  return el(
    "div.view-switch",
    { role: "group", "aria-label": "화면 전환" },
    Object.keys(VIEWS).map((id) => viewButton(id, id === current)),
  );
}
