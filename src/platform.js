// 한스에디터 — 기기 구분: 안드로이드에서는 PC에만 있는 기능(터미널·드라이브·윈도우 탐색기 등)을 빼고 보여 준다 (2026-12-06)
import { invoke } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { isDrive } from "./drive.js";
import { isGithub } from "./github.js";

export const IS_ANDROID = /Android/i.test(navigator.userAgent);

/** 휴대폰 파일 선택 창으로 고른 파일·폴더, 다른 앱(파일 관리자·구글 드라이브 등)이 넘겨준 파일의 주소 */
export const isUri = (path) => typeof path === "string" && path.startsWith("content://");

/** 휴대폰·PC 안 경로가 아닌 파일(고른 파일·폴더, 구글 드라이브, 깃허브). 미리보기 서버가 직접 못 읽는다 */
export const isRemote = (path) => isUri(path) || isDrive(path) || isGithub(path);

/** 세로로 든 휴대폰과, 눕혀서 높이가 낮은 휴대폰. styles.css의 같은 조건과 짝이다 */
export const PHONE = window.matchMedia("(max-width: 839px), (max-height: 500px)");

/** 휴대폰 배치인가. 안드로이드라도 펼친 폴더블·태블릿·덱스의 넓은 창은 PC 배치를 쓴다 */
export const isPhone = () => IS_ANDROID && PHONE.matches;

/** 앱 안 터미널에서 바로 돌릴 수 있는 파일(도구줄 ▶·F5, 탐색기 「터미널에서 실행」) */
export const RUNNABLE_EXT = new Set(["bat", "cmd", "ps1", "py", "js", "mjs", "sh"]);

/**
 * 윈도우 PowerShell(5.1)은 BOM 없는 UTF-8 스크립트를 옛 한글 방식(949)으로 읽어 한글을 깨뜨린다.
 * 한글이 든 .ps1은 VS Code PowerShell 확장처럼 BOM을 붙여 저장한다
 */
export const needsPowerShellBom = (path, encoding, text) =>
  /\.ps1$/i.test(path || "") && encoding === "UTF-8" && /[^\x00-\x7f]/.test(text);

/** 웹 주소를 기본 브라우저로. 휴대폰판에는 PC의 여는 부품이 없어 안드로이드 창구로 연다 */
export const openLink = (url) =>
  IS_ANDROID ? invoke("plugin:ed|openLink", { url }) : openUrl(url);
