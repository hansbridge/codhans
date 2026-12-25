// 코단스 — 설정 저장(브라우저 저장소)과 바뀜 알림. 창이 여럿이면 바뀐 항목만 쓰고 다른 창에 알린다 (2026-12-04, 창 여러 개 12-23)
import { invoke } from "@tauri-apps/api/core";

const STORAGE_KEY = "hanseditor:settings";

const DEFAULTS = {
  theme: "dark",
  fontSize: 14,
  wrap: true,
  whitespace: false,
  guides: true,
  cursorMark: true,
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
  markdownZoom: 1,
  manualShown: false,
  pageList: false,
  pageListTab: "pages",
  printerPick: "",
  printerChoice: {},
  printerKnown: {},
  printerAdded: [],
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

const saved = () => JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");

export function setSetting(key, value) {
  settings[key] = value;
  // 통째로 쓰면 다른 창이 그사이 바꾼 항목을 옛 값으로 되돌린다
  localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...saved(), [key]: value }));
  (listeners.get(key) || []).forEach((handler) => handler(value));
}

/** 창마다 따로인 것. 다른 창에서 바꿔도 이 창은 그대로 둔다 */
const WINDOW_ONLY = new Set([
  "explorerOpen",
  "explorerRoot",
  "explorerWidth",
  "sideTab",
  "terminalHeight",
  "cheatsheetOpen",
  "sheetView",
  "splitRatio",
  "paneRatio",
  "gripPlace",
]);

/** 다른 창이 설정을 바꾸면 이 창에도 받아 놓고, 바뀐 항목 이름들로 부른다 */
export function onOtherWindow(handler) {
  window.addEventListener("storage", ({ key }) => {
    if (key !== STORAGE_KEY) return;
    const next = saved();
    const changed = Object.keys(next).filter(
      (name) =>
        !WINDOW_ONLY.has(name) && JSON.stringify(next[name]) !== JSON.stringify(settings[name]),
    );
    if (!changed.length) return;
    for (const name of changed) settings[name] = next[name];
    handler(changed);
  });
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
