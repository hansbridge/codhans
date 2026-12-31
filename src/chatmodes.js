// 코단스 — 대화의 실행 권한: 두 에이전트의 서로 다른 설정을 다섯 가지 이름으로 맞추고, 세션마다 마지막 값을 기억한다 (2026-12-30)
import { settings, setSetting } from "./store.js";

/** 세션별 기억은 이만큼만 남긴다 */
const REMEMBERED = 400;

/** Codex가 명령을 지금 윈도우 계정으로 실행하게 한다. 코단스가 여는 대화에만 주고 사용자 설정 파일은 그대로 둔다 */
export const CODEX_SANDBOX = { "windows.sandbox": "unelevated" };

const workspace = {
  type: "workspaceWrite",
  writableRoots: [],
  networkAccess: false,
  excludeTmpdirEnvVar: false,
  excludeSlashTmp: false,
};
const readOnly = { type: "readOnly", networkAccess: false };

/** 위에서부터 자유로운 순서. note는 메뉴에 보이는 설명 */
export const MODES = [
  {
    value: "full",
    label: "모두 허용",
    note: "확인 없이 실행 · 이 PC 전체에 쓰기 가능",
    claude: "bypassPermissions",
    codex: {
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "danger-full-access",
      policy: { type: "dangerFullAccess" },
    },
  },
  {
    value: "auto",
    label: "자동",
    note: "작업 폴더 안은 즉시 실행, 그 밖은 자동 검토",
    claude: "auto",
    codex: {
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandbox: "workspace-write",
      policy: workspace,
    },
  },
  {
    value: "edits",
    label: "편집 자동 수락",
    note: "파일 수정은 즉시 반영, 그 밖의 작업은 확인",
    claude: "acceptEdits",
    codex: {
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "workspace-write",
      policy: workspace,
    },
  },
  {
    value: "manual",
    label: "수동",
    note: "실행·수정마다 직접 확인",
    claude: "default",
    codex: {
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandbox: "read-only",
      policy: readOnly,
    },
  },
  {
    value: "plan",
    label: "기획",
    note: "읽기와 조사만 · 파일 변경 없음",
    claude: "plan",
    codex: {
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: "read-only",
      policy: readOnly,
    },
  },
];

/** 다섯 가지에 맞지 않는 값. 사용자 설정 파일이나 다른 앱에서 정한 것이다 */
const CUSTOM = "custom";

export const isKnownMode = (value) => MODES.some((mode) => mode.value === value);

export const modeFor = (value) =>
  MODES.find((mode) => mode.value === value) || MODES.find((mode) => mode.value === "manual");

export function modeLabel(value) {
  if (value === CUSTOM) return "사용자 설정";
  return MODES.find((mode) => mode.value === value)?.label || "기존 설정";
}

/** 휴대폰의 고르는 칸은 목록에 없는 값이면 첫 항목(모두 허용)을 보이므로, 지금 값을 이름과 함께 앞에 넣는다 */
export const modesWithNow = (modes, now) =>
  isKnownMode(now) ? modes : [{ value: now, label: modeLabel(now) }, ...modes];

/** Claude가 알려 준 값 → 우리 이름 */
export const claudeModeOf = (mode) =>
  MODES.find((item) => item.claude === mode)?.value || (mode ? CUSTOM : "");

/** Codex가 알려 준 실제 승인 정책·검토자·쓰기 범위 → 우리 이름 */
export function codexModeOf({ approvalPolicy, approvalsReviewer, sandbox, sandboxPolicy }) {
  const type = (sandbox || sandboxPolicy)?.type;
  if (!approvalPolicy || !type) return "";
  const same = ({ codex }) =>
    codex.policy.type === type &&
    codex.approvalPolicy === approvalPolicy &&
    (approvalPolicy === "never" || codex.approvalsReviewer === approvalsReviewer);
  return MODES.find(same)?.value || CUSTOM;
}

/* ── 기억 ── */

export const newChatMode = () => settings.chatMode || "auto";
export const setNewChatMode = (value) => setSetting("chatMode", value);

export const savedMode = (key) => settings.chatModes?.[key] || "";

export function rememberMode(chat) {
  if (chat.isNew || !chat.mode || chat.mode === CUSTOM || savedMode(chat.key) === chat.mode) return;
  const others = Object.entries(settings.chatModes || {}).filter(([key]) => key !== chat.key);
  const kept = [...others, [chat.key, chat.mode]].slice(-REMEMBERED);
  setSetting("chatModes", Object.fromEntries(kept));
}
