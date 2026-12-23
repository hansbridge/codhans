// 코단스 — 휴대폰에서 고른 파일·폴더의 권한이 사라졌거나 구글 드라이브·깃허브 연결이 풀렸을 때 그 자리에서 다시 고르기·다시 연결: 탐색기·파일 열기(빠른 열기·최근 파일)가 함께 쓴다 (2026-12-09, 파일 선택 창 12-10)
import { basename, errorText } from "./api.js";
import { isUri, openLink } from "./platform.js";
import * as docfiles from "./docfiles.js";
import * as drive from "./drive.js";
import * as github from "./github.js";
import { el, toast, dialog } from "./ui.js";

/** 권한이 사라졌거나 연결이 풀려서 실패한 것인지 */
export const connectionLost = (path, error) =>
  (isUri(path) && docfiles.needsAccess(error)) ||
  (drive.isDrive(path) && drive.needsConsent(error)) ||
  (github.isGithub(path) && github.needsLogin(error));

/* ── 깃허브(읽기 전용): 깃허브가 준 코드를 github.com 에 넣어 로그인한다 ── */

function showLoginCode(code, url) {
  let close = () => {};
  let canceled = false;
  const status = el("div.gh-status", {}, "버튼을 누르면 코드가 복사되고 깃허브가 열려요.");
  const body = el("div.gh-login", {}, [el("div.gh-code", {}, code), status]);
  dialog({
    subject: "깃허브 연결 · 읽기 전용",
    title: "이 코드를 깃허브에 넣어 주세요",
    body,
    bind: (finish) => (close = finish),
    buttons: [
      { label: "취소", value: null },
      {
        label: "코드 복사하고 깃허브 열기",
        primary: true,
        keep: true,
        value: () => {
          navigator.clipboard.writeText(code).catch(() => {});
          openLink(url);
          // 깃허브는 주소로 코드를 미리 채워 주지 않는다(12-07 휴대폰 시험). 붙여 넣는 자리를 짚어 준다
          status.replaceChildren(
            el("ol.gh-steps", {}, [
              el("li", {}, "깃허브에서 Continue를 눌러요"),
              el("li", {}, "첫 칸에 붙여넣기 — 휴대폰은 길게 눌러요. 여덟 칸이 한 번에 채워져요"),
              el("li", {}, "Continue → Authorize를 누르고 여기로 돌아오면 바로 열려요"),
            ]),
          );
        },
      },
    ],
  }).then((value) => value === null && (canceled = true));
  return { canceled: () => canceled, done: () => close(true) };
}

/**
 * 고른 파일·폴더는 파일 선택 창에서 다시 고르고, 구글 드라이브는 구글 동의 화면을, 깃허브는 코드 입력을 거친다.
 * 이어서 열 주소(다시 고른 주소 또는 그대로)를 돌려주고, 그만두거나 실패하면 null
 */
export async function connectPlace(path) {
  try {
    if (isUri(path)) return await docfiles.pickAgain(path);
    if (drive.isDrive(path)) await drive.connect();
    else await github.login(showLoginCode);
    return path;
  } catch (error) {
    if (error?.code === "CANCELED") toast(`${serviceName(path)} 연결을 취소했어요`);
    else toast(`다시 열지 못했어요 — ${errorText(error)}`, { tone: "danger" });
    return null;
  }
}

const serviceName = (path) => (drive.isDrive(path) ? "구글 드라이브" : "깃허브");

/** 「권한이 사라졌어요 → 다시 고르기」·「구글 드라이브·깃허브 연결이 만료됐어요 → 다시 연결」. 되면 retry(이어서 열 주소)로 하던 일을 다시 한다 */
export function lostToast(path, retry) {
  const picked = isUri(path);
  toast(picked ? `「${basename(path)}」 권한이 사라졌어요` : `${serviceName(path)} 연결이 만료됐어요`, {
    action: async () => {
      const next = await connectPlace(path);
      if (next) retry(next);
    },
    actionLabel: picked ? "다시 고르기" : "다시 연결",
    duration: 10_000,
  });
}
