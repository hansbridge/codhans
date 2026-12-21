// 코단스 — 설정 저장(브라우저 저장소)과 바뀜 알림 (2026-12-04)
import { invoke } from "@tauri-apps/api/core";

const STORAGE_KEY = "hanseditor:settings";

const DEFAULTS = {
  theme: "dark",
  fontSize: 14,
  wrap: true,
  whitespace: false,
  guides: true,
  explorerOpen: true,
  explorerWidth: 270,
  explorerRoot: "",
  favorites: [],
  favoriteTree: null,
  terminalHeight: 300,
  defaultShell: "powershell",
  quickButtons: null,
  formatOnSave: false,
  recent: [],
  recentFolders: [],
  session: { paths: [], active: null },
  snippets: null,
  cheatsheetOpen: false,
  sheetView: "mine",
  sheetPicks: {},
  splitRatio: 0.5,
  manualShown: false,
};

const listeners = new Map();

export const settings = {
  ...DEFAULTS,
  ...JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}"),
};

/** B를 처음 켜면 1.2 설정을 한 번 이어받는다. 이어받았으면 true(화면을 다시 읽어야 함). */
export async function inheritSettings() {
  if (localStorage.getItem(STORAGE_KEY)) return false;
  const legacy = await invoke("legacy_settings").catch(() => null);
  localStorage.setItem(STORAGE_KEY, legacy || "{}");
  return Boolean(legacy);
}

export function saveSettings() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
}

export function setSetting(key, value) {
  settings[key] = value;
  saveSettings();
  (listeners.get(key) || []).forEach((handler) => handler(value));
}

export function onSetting(key, handler) {
  if (!listeners.has(key)) listeners.set(key, []);
  listeners.get(key).push(handler);
}

export function pushRecent(path) {
  const recent = settings.recent.filter((item) => item.toLowerCase() !== path.toLowerCase());
  setSetting("recent", [path, ...recent].slice(0, 15));
}

/** 휴대폰에서 파일 선택 창으로 연 폴더(content://). 주소는 대소문자를 가린다 */
export function pushRecentFolder(path) {
  const recent = settings.recentFolders.filter((item) => item !== path);
  setSetting("recentFolders", [path, ...recent].slice(0, 8));
}
