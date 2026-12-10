// 코단스 — 앱 이름과 화면에 보이는 판 번호(C.0.91 = 내부 0.91.0). 앞자리 1 이상은 만든 사람이 정할 때만 붙인다 (2026-12-07, 이름·번호 2026-12-10)
export const APP_NAME = "코단스";

export function versionLabel(version) {
  const [major, minor, patch] = String(version).split(".").map(Number);
  if (![major, minor, patch].every(Number.isFinite)) return version;
  return patch ? `C.${major}.${minor}.${patch}` : `C.${major}.${minor}`;
}
