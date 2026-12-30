// 코단스 — 시각 자료를 따로 연 창. 내용은 연 창에서 받고, 새 버전이 나오면 이어서 보인다 (2026-12-30)
import { api, listen } from "./api.js";
import { createArtPane } from "./artpane.js";
import { titleIn } from "./artkinds.js";
import { setWindowTitle, dressWindow } from "./viewerwindow.js";
import { FIRST, LABEL, ask } from "./windowtalk.js";
import "./chat.css";

const FROM = `hanseditor.artfrom:${LABEL}`;

const pane = createArtPane();

function show(art) {
  pane.show(art);
  const { source, info } = art.versions[art.at];
  setWindowTitle(titleIn(art.kind, source, info.name) || "시각 자료");
}

async function start() {
  dressWindow(pane.node, pane.repaint);
  listen("art-changed", ({ payload }) => show(payload));
  const from = localStorage.getItem(FROM) || FIRST;
  localStorage.removeItem(FROM);
  const art = await ask(from, "art-load", { label: LABEL });
  if (art?.versions) show(art);
  await api.showMain();
}

start();
