// 코단스 — 자동 업데이트: 새 버전을 몰래 받아 두었다가 앱을 닫을 때 바꾼다 (2026-12-05)
import { check } from "@tauri-apps/plugin-updater";
import { toast } from "./ui.js";
import { versionLabel } from "./app.js";

const FIRST_CHECK = 60_000;
const CHECK_EVERY = 6 * 60 * 60_000;

let ready = null;
let beforeInstall = async () => {};

function offerInstall() {
  toast(`새 버전 ${versionLabel(ready.version)} 다운로드 완료 · 앱을 닫을 때 설치됩니다.`, {
    duration: 8000,
    actionLabel: "지금 다시 시작",
    action: installNow,
  });
}

async function look(manual = false) {
  if (ready) return manual && offerInstall();
  try {
    if (manual) toast("새 버전 확인 중");
    const update = await check();
    if (!update) return manual && toast("최신 버전 사용 중");
    await update.download();
    ready = update;
    offerInstall();
  } catch {
    // 인터넷이 없거나 저장소가 잠시 답하지 않으면 다음 확인 때 다시 본다
    if (manual) toast("업데이트 서버 연결 실패 · 인터넷 연결 확인 필요");
  }
}

async function installNow() {
  if (!ready) return;
  await beforeInstall();
  await ready.install({ restartAfterInstall: true });
}

/** 일반 설정 메뉴의 「업데이트 확인」 */
export const checkForUpdate = () => look(true);

/** 창을 닫기로 한 뒤 부른다. 받아 둔 새 버전이 있으면 설치하고 앱이 끝난다. */
export async function installOnClose() {
  if (ready) await ready.install({ restartAfterInstall: false });
}

export function startUpdater(saveWork) {
  beforeInstall = saveWork;
  setTimeout(look, FIRST_CHECK);
  setInterval(look, CHECK_EVERY);
}
