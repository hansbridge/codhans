// 코단스 안드로이드판 — 저장 위치 모음: 구글 드라이브·휴대폰 저장공간·깃허브를 탐색기의 맨 위 한 화면에 묶어 보인다 (2026-12-23)
import { invoke } from "@tauri-apps/api/core";
import * as drive from "./drive.js";
import * as github from "./github.js";

/** 탐색기 맨 위 화면의 주소. 실제 폴더가 아니라 저장 위치들을 담은 자리다 */
export const PLACES = "places://~";

export const isPlaces = (path) => path === PLACES;

const place = (section, name, path, icon, extra = {}) => ({
  section,
  name,
  path,
  icon,
  dir: true,
  ...extra,
});

function drivePlaces() {
  if (!drive.LOGIN_READY) return [];
  const section = "구글 드라이브";
  if (!drive.isConnected()) {
    return [place(section, "구글 드라이브 로그인", drive.DRIVE_ROOT, "cloud", { login: true })];
  }
  const note = drive.accountName();
  return [
    place(section, "내 드라이브", drive.DRIVE_ROOT, "drive", { note }),
    place(section, "공유 문서함", drive.DRIVE_SHARED, "users"),
    place(section, "컴퓨터", drive.DRIVE_COMPUTERS, "monitor"),
  ];
}

async function githubPlaces() {
  if (!github.isAvailable()) return [];
  const section = "깃허브";
  if (!github.isConnected()) return [place(section, "깃허브 열기", github.GITHUB_ROOT, "branch", { login: true })];
  const repos = await github.listDir(github.GITHUB_ROOT).catch(() => null);
  if (!repos) return [place(section, "내 레포", github.GITHUB_ROOT, "branch")];
  return repos.map((repo) => ({ ...repo, section, icon: "branch" }));
}

export async function listPlaces() {
  const access = await invoke("plugin:ed|storageAccess");
  const phone = place("이 휴대폰", "휴대폰 저장공간", access.root, "phone", { denied: !access.granted });
  return [...drivePlaces(), phone, ...(await githubPlaces())];
}
