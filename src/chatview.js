// 코단스 — 대화 칸 하나: 제목 줄·본문·확인 카드·입력창. 답을 받는 동안에는 바뀐 부분만 갱신한다 (2026-12-30)
import * as chat from "./agentchat.js";
import { artFromCode, createArtPane, fileArt } from "./artpane.js";
import { createComposer } from "./chatcomposer.js";
import { cardNodes } from "./chatcards.js";
import { createLog } from "./chatlog.js";
import { el, syncChildren } from "./ui.js";
import { createWidthBar } from "./widthbar.js";
import "./chat.css";

/** 대화와 시각 자료를 나란히 놓을 수 있는 가장 좁은 폭 */
const BESIDE_WIDTH = 720;

/**
 * about(open): 제목 줄에 보일 것 { title, sub, folder, key }. key가 그대로면 제목 줄을 다시 만들지 않는다.
 * head(open): 제목 줄 오른쪽 단추들, notice(open): 입력창 위 한 줄(없으면 null)
 * leaving(open): 대화에서 문서를 열어 화면을 떠나기 직전
 * tools: actions(open, item) 답변 아래 더할 단추
 */
export function createChatView({ about, head, notice, leaving = () => {}, tools, className = "" }) {
  let open = null;
  let headKey = "";
  let noticeKey = "";

  const title = el("h3");
  const sub = el("span");
  const names = el("div.cv-title", {}, [title, sub]);
  const actions = el("div.ad-actions");
  const bar = el("header.cv-head", {}, [names, actions]);
  const log = createLog({
    actions: (item) => tools.actions(open, item).filter(Boolean),
    earlier: chat.loadEarlier,
    cwd: () => open?.cwd || "",
  });
  const composer = createComposer({ onSend: () => log.follow() });
  const cards = el("div.cv-cards");
  const line = el("div.cv-notice");
  const foot = el("footer.cv-foot", {}, [log.down, cards, line, composer.node]);
  const node = el(`section.cv${className}`, {}, [bar, log.node, foot]);
  node.addEventListener("chat-open-doc", () => leaving(open));

  /* 옆 칸: 대화에서 만든 화면·문서를 크게 본다. 처음 열 때 만든다 */
  let art = null;
  let wasBusy = false;
  const closeArt = () => node.classList.remove("with-art");

  function makeArt() {
    art = createArtPane({ onclose: closeArt });
    const width = createWidthBar({
      host: node,
      name: "beside",
      side: "right",
      label: "시각 자료",
      fallback: 560,
      min: 320,
      max: () => node.clientWidth - 360,
    });
    node.append(width.node, art.node);
    new ResizeObserver(() =>
      node.classList.toggle("art-over", node.clientWidth < BESIDE_WIDTH),
    ).observe(node);
  }

  node.addEventListener("chat-open-art", async ({ detail }) => {
    const { path, source, info } = detail;
    const next = path ? await fileArt(path) : artFromCode(open, source, info);
    if (!next) return;
    if (!art) makeArt();
    node.classList.add("with-art");
    art.show(next);
  });

  function updateArt() {
    if (!art) return;
    art.update(open);
    const busy = open.status === "working";
    if (wasBusy && !busy) art.reread();
    wasBusy = busy;
  }

  function paintHead() {
    const info = about(open);
    if (info.key === headKey) return;
    headKey = info.key;
    title.textContent = title.title = info.title;
    sub.textContent = info.sub;
    sub.title = info.folder;
    actions.replaceChildren(...head(open).filter(Boolean));
  }

  function paintNotice() {
    const next = notice?.(open) || { key: "", node: null };
    if (next.key === noticeKey) return;
    noticeKey = next.key;
    line.replaceChildren(...(next.node ? [next.node] : []));
  }

  function update() {
    if (!open) return;
    paintHead();
    log.update(open);
    syncChildren(cards, cardNodes(open));
    paintNotice();
    composer.update(open);
    updateArt();
  }

  return {
    node,
    head: bar,
    composer,
    log,
    update,
    get chat() {
      return open;
    },
    show(next) {
      if (next !== open) {
        headKey = noticeKey = "";
        closeArt();
      }
      open = next;
      update();
    },
    focus: () => composer.focus(),
  };
}
