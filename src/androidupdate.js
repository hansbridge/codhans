// 코단스 안드로이드판 — 새 버전 확인. 깃허브 apk로 깐 판은 릴리스의 android.json을 보고 알린다.
// 플레이스토어판(__PLAY_STORE__)은 업데이트를 스토어가 맡으므로 깃허브를 보지 않고 스토어 화면만 연다 (2026-12-14)
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { openLink } from "./platform.js";
import { versionLabel } from "./app.js";
import { toast } from "./ui.js";

const STORE_PAGE = "https://play.google.com/store/apps/details?id=kr.hansbridge.codhans";
/** 도구/안드로이드올리기.mjs가 만들어 릴리스에 올린다 */
const ANDROID_LATEST =
  "https://github.com/hansbridge/codhans/releases/latest/download/android.json";

function isNewer(latest, mine) {
  const a = latest.split(".").map(Number);
  const b = mine.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  }
  return false;
}

/** 릴리스 파일 주소는 다른 곳으로 넘겨 주고 화면에서 직접 부르는 것(CORS)을 받지 않아 안드로이드 창구로 받는다 */
async function latestRelease() {
  const reply = await invoke("plugin:ed|githubRequest", { url: ANDROID_LATEST, method: "GET" });
  if (reply.status !== 200) throw new Error(`릴리스 정보를 받지 못함: ${reply.status}`);
  return JSON.parse(reply.body);
}

async function look(manual) {
  try {
    const latest = await latestRelease();
    if (!isNewer(latest.version, await getVersion())) {
      if (manual) toast("최신 버전을 사용 중이에요");
      return;
    }
    toast(`새 버전(${versionLabel(latest.version)})이 나왔어요`, {
      action: () => openLink(latest.url),
      actionLabel: "업데이트",
      duration: 20000,
    });
  } catch {
    if (manual) toast("새 버전을 확인하지 못했어요. 인터넷 연결을 확인해 주세요");
  }
}

/** 켤 때 한 번 */
export function checkOnStart() {
  if (!__PLAY_STORE__) look(false);
}

/** 일반 설정 메뉴의 「업데이트 확인」 */
export const checkNow = () => (__PLAY_STORE__ ? openLink(STORE_PAGE) : look(true));