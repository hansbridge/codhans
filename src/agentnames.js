// 코단스 — 에이전트 이름, 문서 동작 이름, 「N분 전」 표기: 작업실·MCP 연결·에이전트 화면이 함께 쓴다 (2026-12-07, 동작 이름 2026-12-09)
const NAMES = { claude: "Claude Code", codex: "Codex", other: "다른 에이전트" };
const ACTIONS = {
  씀: "생성",
  고침: "수정",
  보냄: "채팅으로 전송",
  올림: "아티팩트로 게시",
  봄: "열람",
  촬영: "스크린샷",
};

export function agentName(id) {
  return NAMES[id] || id || "에이전트";
}

/** 에이전트가 문서에 한 동작(기록의 action 값)의 화면 이름 */
export function actionName(action) {
  return ACTIONS[action] || action;
}

export function timeAgo(at) {
  const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
  if (seconds < 3) return "방금";
  if (seconds < 60) return `${seconds}초 전`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}분 전`;
  return `${Math.floor(seconds / 3600)}시간 전`;
}
