// 한스에디터 — 안드로이드판 화면: 폰은 문서 중심 + 아래 단추 넷(파일·목차·보기·고치기), 덱스·펼친 폴더블처럼 넓은 창은 PC와 같은 배치. 다른 앱에서 「열기」로 받은 파일 열기,
// 켤 때 옛 평문 깃허브 토큰 잠그기·쓰지 않는 파일 권한 정리·깃허브 릴리스 새 판 확인 (2026-12-06, 12-10)
import { addPluginListener, invoke } from "@tauri-apps/api/core";
import { api, rememberName } from "./api.js";
import { docEvents, docs, active, docText } from "./docs.js";
import { prune } from "./docfiles.js";
import { sealLegacyToken } from "./github.js";
import { versionLabel } from "./app.js";
import { settings } from "./store.js";
import { showSideTab } from "./sidebar.js";
import * as preview from "./preview.js";
import { closeCheatsheet } from "./toolbar.js";
import { getVersion } from "@tauri-apps/api/app";
import { el, icon, toast } from "./ui.js";
import { openLink } from "./platform.js";

const PHONE = window.matchMedia("(max-width: 839px)");
const nav = el("nav.phone-nav");

/** 폰 화면은 한 번에 하나만: 파일·목차 칸을 열거나 보기로 바꾸면 족보는 닫는다 */
function setPanel(tab) {
  document.body.classList.toggle("phone-panel", Boolean(tab));
  if (tab) {
    closeCheatsheet();
    showSideTab(tab);
  }
  renderNav();
}

function setMode(mode) {
  setPanel(null);
  if (mode === "preview") closeCheatsheet();
  preview.setMode(mode);
  renderNav();
}

function renderNav() {
  const panel = document.body.classList.contains("phone-panel");
  const tab = panel ? settings.sideTab || "files" : null;
  const mode = active?.mode;
  const button = (iconName, label, on, onclick) =>
    el(`button${on ? ".on" : ""}`, { type: "button", onclick }, [icon(iconName), label]);

  nav.replaceChildren(
    button("folder", "파일", panel && tab !== "outline", () => setPanel(panel ? null : "files")),
    button("outline", "목차", panel && tab === "outline", () =>
      setPanel(panel && tab === "outline" ? null : "outline"),
    ),
    button("book", "보기", !panel && mode === "preview", () => setMode("preview")),
    button("pencil", "편집", !panel && mode !== "preview", () => setMode("source")),
  );
}

/**
 * 폰은 한 칸만 쓴다. 내용이 있으면 보기로, 빈 문서면 바로 쓰게 고치기로 연다.
 * 덱스 창을 다시 넓히면 나란히 보기로 되돌린다
 */
function onActive(doc) {
  if (PHONE.matches && doc?.mode === "split") {
    const mode = docText(doc).trim() ? "preview" : "source";
    if (mode === "preview") closeCheatsheet();
    doc.wasSplit = true;
    preview.setMode(mode);
  } else if (!PHONE.matches && doc?.wasSplit) {
    doc.wasSplit = false;
    preview.setMode("split");
  }
  setPanel(null);
}

async function openShared(file, openPaths) {
  if (!file?.uri) return;
  rememberName(file.uri, file.name);
  await openPaths([file.uri]);
}

async function applyInsets() {
  const insets = await api.android.insets().catch(() => ({}));
  for (const side of ["top", "bottom", "left", "right"]) {
    document.documentElement.style.setProperty(`--inset-${side}`, `${insets[side] || 0}px`);
  }
}

export async function initAndroid({ openPaths }) {
  document.body.classList.add("android");
  document.body.append(nav);
  await applyInsets();
  window.addEventListener("resize", applyInsets);

  docEvents.addEventListener("active", (event) => onActive(event.detail));
  document.addEventListener("cheatsheet-open", () => setPanel(null));
  document.addEventListener("docs-view-toggled", () => {
    if (PHONE.matches && document.getElementById("main").classList.contains("docs-view")) {
      closeCheatsheet();
      if (document.body.classList.contains("phone-panel")) setPanel(null);
    }
  });
  PHONE.addEventListener("change", () => onActive(active));
  onActive(active);

  const { file } = await api.android.opened();
  await openShared(file, openPaths);
  addPluginListener("ed", "opened", (shared) => openShared(shared, openPaths));
  sealLegacyToken().catch(() => {});
  prunePermissions();
  checkNewVersion();
}

/** 붙잡아 둔 파일·폴더 권한 중 최근·즐겨찾기·열린 탭·에이전트 파일이 쓰지 않는 것을 놓는다(안드로이드 10 이하 128개 한도) */
function prunePermissions() {
  const keep = [
    ...settings.recent,
    ...settings.recentFolders,
    ...settings.favorites,
    settings.explorerRoot,
    settings.agentBundleUri,
    ...docs.map((doc) => doc.path),
  ].filter(Boolean);
  prune(keep).catch(() => {});
}

/* ── 새 판 알림: 공개 저장소 최신 릴리스의 android.json(도구/안드로이드올리기.mjs가 만든다)과 이 앱 판을 견준다 ── */

const ANDROID_LATEST = "https://github.com/hansbridge/codhans/releases/latest/download/android.json";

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
  try {
    const reply = await invoke("plugin:ed|githubRequest", { url: ANDROID_LATEST, method: "GET" });
    return reply.status === 200 ? JSON.parse(reply.body) : null;
  } catch {
    return null;
  }
}

async function checkNewVersion() {
  const latest = await latestRelease();
  const mine = await getVersion().catch(() => "");
  if (!latest?.version || !latest.url || !mine || !isNewer(latest.version, mine)) return;
  toast(`새 버전(${versionLabel(latest.version)})이 나왔어요`, {
    action: () => openLink(latest.url),
    actionLabel: "업데이트",
    duration: 20000,
  });
}
