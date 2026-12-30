// 코단스 — 안드로이드판 화면: 폰은 문서 중심 + 아래 메뉴(파일·목차·보기·편집·전체보기, AI 화면에서는 세션·질문·활동·내 말·산출물)와 문서·AI 전환, 덱스·펼친 폴더블처럼 넓은 창은 PC와 같은 배치. 다른 앱에서 「열기」로 받은 파일 열기,
// 켤 때 옛 평문 깃허브 토큰 잠그기·쓰지 않는 파일 권한 정리·깃허브 릴리스 새 판 확인 (2026-12-06, 12-10)
import { EditorView } from "@codemirror/view";
import { closeSearchPanel } from "@codemirror/search";
import { onBackButtonPress } from "@tauri-apps/api/app";
import { addPluginListener } from "@tauri-apps/api/core";
import { api, rememberName } from "./api.js";
import { docEvents, docs, active, docText, modeOf } from "./docs.js";
import { prune } from "./docfiles.js";
import { sealLegacyToken } from "./github.js";
import { checkOnStart } from "./androidupdate.js";
import { PHONE } from "./platform.js";
import { settings } from "./store.js";
import { favoritePaths } from "./favorites.js";
import { showSideTab } from "./sidebar.js";
import { isViewOnly } from "./kinds.js";
import * as preview from "./preview.js";
import { agentTabs, hide as hideDocsView, isDocsViewOpen } from "./agentdocs.js";
import { closeCheatsheet } from "./toolbar.js";
import { viewSwitch } from "./viewswitch.js";
import { backFromFull, isFull, layoutFull, toggleFull } from "./fullscreen.js";
import { el, icon } from "./ui.js";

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

/** PDF·오피스·한글 문서는 그 보기 화면이 목차를 갖고 있다. 아래 「목차」가 그 버튼을 대신 누른다 */
const viewerOutline = () =>
  [...document.querySelectorAll("[data-outline]:not([hidden])")].find(
    (node) => node.closest(".preview-bar, .dv-toolbar")?.getClientRects().length,
  );

/** AI 화면의 칸. 아래 메뉴가 좁아 이름을 줄이고, 화면 전환의 「문서」와 겹치지 않게 부른다 */
const AGENT_TABS = {
  sessions: ["comment", "세션"],
  questions: ["question", "질문"],
  new: ["history", "활동"],
  said: ["quote", "내 말"],
  docs: ["pages", "산출물"],
};

function agentButton({ key, title, on, count, open }) {
  const [iconName, label] = AGENT_TABS[key];
  return el(
    `button${on ? ".on" : ""}`,
    { type: "button", title, onclick: open, dataset: { nav: key } },
    [icon(iconName), label, count ? el("span.tool-badge", {}, count > 99 ? "99+" : count) : null],
  );
}

/** 왼쪽은 지금 화면의 도구, 오른쪽 끝은 문서·AI 전환. 전환 자리는 두 화면이 같다 */
function renderNav() {
  if (isDocsViewOpen()) return nav.replaceChildren(...agentTabs().map(agentButton), viewSwitch());
  const panel = document.body.classList.contains("phone-panel");
  const tab = panel ? settings.sideTab || "files" : null;
  const mode = modeOf(active);
  const viewOnly = isViewOnly(active);
  const outline = viewOnly ? viewerOutline() : null;
  const editable = !viewOnly || active?.kind === "pdf";
  const button = (iconName, label, on, onclick, disabled = false) =>
    el(
      `button${on ? ".on" : ""}`,
      { type: "button", onclick, disabled, dataset: { nav: iconName } },
      [icon(iconName), label],
    );

  nav.replaceChildren(
    button("folder", "파일", panel && tab !== "outline", () => setPanel(panel ? null : "files")),
    button(
      "outline",
      "목차",
      panel ? tab === "outline" : Boolean(outline?.classList.contains("on")),
      () => {
        if (!viewOnly) return setPanel(panel && tab === "outline" ? null : "outline");
        setPanel(null);
        outline.click();
      },
      viewOnly && !outline,
    ),
    button("book", "보기", !panel && mode === "preview", () => setMode("preview")),
    button("pencil", "편집", !panel && mode !== "preview", () => setMode("source"), !editable),
    button("fullscreen", "전체보기", false, () => toggleFull(true)),
    viewSwitch(),
  );
}

/**
 * 폰은 한 칸만 쓴다. 내용이 있으면 보기로, 빈 문서면 바로 쓰게 고치기로 연다.
 * 덱스 창을 다시 넓히면 나란히 보기로 되돌린다
 */
function onActive(doc) {
  // 전체보기에서는 휴대폰도 나란히(위아래)를 쓴다
  if (isFull()) return setPanel(null);
  if (PHONE.matches && modeOf(doc) === "split") {
    const mode = doc.unread || docText(doc).trim() ? "preview" : "source";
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
  if (!file.path) rememberName(file.uri, file.name);
  await openPaths([file.path || file.uri]);
}

function showCaret() {
  const view = EditorView.findFromDOM(document.activeElement);
  if (view) view.dispatch({ effects: EditorView.scrollIntoView(view.state.selection.main.head) });
  else document.activeElement?.scrollIntoView({ block: "nearest" });
}

async function applyInsets() {
  const insets = await api.android.insets().catch(() => ({}));
  for (const side of ["top", "bottom", "left", "right"]) {
    document.documentElement.style.setProperty(`--inset-${side}`, `${insets[side] || 0}px`);
  }
  // 키보드가 올라오면 아래 여백이 그 높이가 된다. 아래 단추 줄은 감추고, 쓰던 줄이 가려지지 않게 한다
  document.body.classList.toggle("typing", Boolean(insets.typing));
  if (insets.typing) showCaret();
  // 펼친 폴더블·태블릿·덱스에서는 안드로이드가 앱의 화면 돌리기를 받아 주지 않아 단추를 감춘다
  document.body.classList.toggle("turnable", Boolean(insets.turnable));
  layoutFull();
}

/** Esc로 닫히는 것들. 위에 뜬 것부터 */
const ESCAPABLE =
  ".backdrop, .print-window, .iv, .layer, .vault, .page-shade:not([hidden]), .goto.open .goto-input, .jump-box input, .pdf-find:not([hidden]) input, .dv-menu:not([hidden]), .dv-search:not([hidden]) input";

/** 안드로이드 「뒤로 가기」: 맨 위에 열린 것 하나를 닫고, 닫을 것이 없으면 앱을 뒤로 보낸다 */
function goBack({ canGoBack }) {
  const open = document.querySelector(ESCAPABLE);
  if (open) {
    open.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    return;
  }
  // PDF 편집: 치던 글자, 고른 것, 숫자 확인 창을 차례로 닫는다
  const screen = preview.pdfScreen(active);
  if (screen?.shortcut("escape", { target: document.body })) return;
  const view = EditorView.findFromDOM(document.querySelector(".cm-editor"));
  if (view && closeSearchPanel(view)) return;
  if (!document.getElementById("cheatsheet").hidden) return closeCheatsheet();
  if (document.body.classList.contains("phone-panel")) return setPanel(null);
  if (backFromFull()) return;
  // 원격 화면(예시 포함)에서 대화를 열어 두었으면 세션 목록으로 먼저 돌아간다
  if (isDocsViewOpen() && canGoBack && document.querySelector(".rm-frame")) return history.back();
  if (isDocsViewOpen()) return hideDocsView();
  api.android.leave();
}

/** 상태 표시줄 글자가 앱 배경에 묻히지 않게 앱 테마를 따라가게 한다 */
function followTheme() {
  const apply = () => api.android.barStyle(settings.theme === "dark").catch(() => {});
  new MutationObserver(apply).observe(document.documentElement, {
    attributeFilter: ["data-theme"],
  });
  apply();
}

/** 문서를 되살리기 전에 부른다. 늦으면 켜지는 동안 PC 배치가 비친다 */
export async function dressAndroid() {
  document.body.classList.add("android");
  document.body.append(nav);
  followTheme();
  await applyInsets();
}

export async function initAndroid({ openPaths }) {
  window.addEventListener("resize", applyInsets);
  addPluginListener("ed", "insets", applyInsets);
  onBackButtonPress(goBack);

  docEvents.addEventListener("active", (event) => onActive(event.detail));
  document.addEventListener("cheatsheet-open", () => setPanel(null));
  document.addEventListener("mode-changed", renderNav);
  document.addEventListener("outline-changed", renderNav);
  document.addEventListener("agent-tabs-changed", renderNav);
  document.addEventListener("full-toggled", ({ detail: on }) => {
    if (on) setPanel(null);
    else onActive(active);
  });
  document.addEventListener("docs-view-toggled", () => {
    renderNav();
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
  checkOnStart();
}

/** 붙잡아 둔 파일·폴더 권한 중 최근·즐겨찾기·열린 탭·에이전트 파일이 쓰지 않는 것을 놓는다(안드로이드 10 이하 128개 한도) */
function prunePermissions() {
  const keep = [
    ...settings.recent,
    ...settings.recentFolders,
    ...favoritePaths(),
    settings.explorerRoot,
    settings.agentBundleUri,
    ...docs.map((doc) => doc.path),
  ].filter(Boolean);
  prune(keep).catch(() => {});
}
