// 코단스 — 문서 칸: 탭 줄·알림 줄·편집기·보기를 한 벌로 묶고, 하나로 쓰거나 좌우 둘로 나눈다 (2026-12-23)
import { focusView, mountEditor, unmountEditor } from "./editor.js";
import { createPreview, focusPreview } from "./preview.js";
import { settings, setSetting } from "./store.js";
import { el } from "./ui.js";

const host = document.getElementById("panes");
/** 탭 줄 맨 오른쪽(전체보기·대화 버튼). 칸이 둘이면 오른쪽 칸에 붙는다 */
const tail = document.getElementById("bartail");
const divider = el("div.resizer.col", { dataset: { resize: "panes" } });

export const MAX_PANES = 2;

/** 왼쪽부터. 칸마다 tabs(탭 순서), active(보이는 문서), 편집기 view, 보기 preview를 갖는다 */
export const panes = [];
/** 마지막에 누른 칸. 도구 모음·상태 표시줄·목차가 이 칸을 따른다 */
export let focused = null;

/** onScroll: 이 칸의 원문이 스크롤될 때 */
export function addPane(at = panes.length, { onScroll } = {}) {
  const tabsHost = el("div.tabs");
  const modesHost = el("div.viewmodes");
  const noticeHost = el("div.notice", { hidden: true });
  const editorHost = el("div.editor-pane");
  const previewHost = el("div.preview-pane");
  const docArea = el("div.docarea.mode-source", {}, [
    editorHost,
    el("div.resizer.col", { dataset: { resize: "split" } }),
    previewHost,
  ]);
  const bar = el("div.tabbar", {}, [tabsHost, modesHost]);
  const root = el("section.pane", {}, [bar, noticeHost, docArea]);
  const view = mountEditor(editorHost);
  const pane = {
    root,
    bar,
    tabsHost,
    noticeHost,
    docArea,
    view,
    tabs: [],
    active: null,
    modes: new WeakMap(),
    scrolls: new WeakMap(),
  };
  pane.preview = createPreview({ docArea, pane: previewHost, modesHost, view, spot: pane });
  view.scrollDOM.addEventListener("scroll", () => {
    pane.preview.syncFromEditor();
    onScroll?.();
  });

  panes.splice(at, 0, pane);
  arrange();
  if (!focused) setFocused(pane);
  return pane;
}

export function dropPane(pane) {
  panes.splice(panes.indexOf(pane), 1);
  pane.root.remove();
  pane.preview.destroy();
  unmountEditor(pane.view);
  if (focused === pane) setFocused(panes[0]);
  arrange();
}

function arrange() {
  const [first, second] = panes;
  // 자리가 바뀌지 않은 칸은 옮기지 않는다. 옮기면 보기 칸의 페이지가 처음부터 다시 열린다
  if (second) {
    if (first.root.isConnected) first.root.after(divider, second.root);
    else second.root.before(first.root, divider);
  } else {
    divider.remove();
    if (!first.root.isConnected) host.append(first.root);
  }
  panes.at(-1).bar.append(tail);
  host.classList.toggle("split", Boolean(second));
  applyPaneRatio();
}

export function setFocused(pane) {
  focused = pane;
  for (const item of panes) item.root.classList.toggle("focused", item === pane);
  focusView(pane.view);
  focusPreview(pane.preview);
}

/** 화면의 이 자리가 든 칸 */
export const paneAt = (node) => panes.find((pane) => pane.root.contains(node)) || null;

export function applyPaneRatio() {
  host.style.setProperty("--panes", `${(settings.paneRatio ?? 0.5) * 100}%`);
}

export function setPaneRatio(clientX) {
  const rect = host.getBoundingClientRect();
  const ratio = (clientX - rect.left) / rect.width;
  setSetting("paneRatio", Math.max(0.2, Math.min(0.8, ratio)));
  applyPaneRatio();
}
