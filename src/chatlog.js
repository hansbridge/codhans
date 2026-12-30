// 코단스 — 대화 본문: 바뀐 메시지만 갱신하고, 위로 올려 읽는 동안에는 자동으로 따라 내려가지 않는다 (2026-12-30)
import { drawArt, kindOf } from "./artkinds.js";
import { imageUrl, showImages } from "./agentimages.js";
import { showQuote, splitQuotes } from "./chatquote.js";
import { copyButton, createText, watchLinks } from "./chattext.js";
import { el, icon, syncChildren } from "./ui.js";

/** 바닥에서 이만큼 안쪽이면 맨 아래에 있는 것으로 본다 */
const BOTTOM_PX = 4;
/** 이보다 짧고 꾸밈이 없는 안내만 흐리게 보인다. 길게 정리한 글은 답변처럼 읽게 둔다 */
const COMMENT_LIMIT = 600;
const STRUCTURED = /^(?:#{1,6} |```|\||\d+\. |[-*] )/m;
const THUMBS = 6;

const clock = (time) =>
  new Date(time).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });

function spent(from, to) {
  const seconds = Math.round((Date.parse(to) - Date.parse(from)) / 1000);
  if (!(seconds > 0)) return "";
  if (seconds < 60) return `${seconds}초`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}분 ${seconds % 60}초`;
  return `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
}

/** 그림 한 장. 자리를 먼저 잡아 두어 늦게 읽혀도 글이 밀리지 않는다 */
function picture(doc, all, className) {
  const image = el("img", { alt: doc.name, draggable: false });
  const node = el(
    `button.cv-pic.${className}`,
    { type: "button", title: `크게 보기 — ${doc.name}` },
    image,
  );
  node.onclick = () => showImages(all, all.indexOf(doc));
  imageUrl(doc)
    .then((url) => (image.src = url))
    .catch(() => {
      node.classList.add("gone");
      node.disabled = true;
      node.title = "";
      node.replaceChildren(icon("image"), el("span", {}, `${doc.name} — 원본이 없어요`));
    });
  return node;
}

/* ── 코드 블록의 축소 미리보기 ── */

/** 처음부터 그림으로 보일 종류. 문서는 원문을 복사하는 일이 많아 코드로 둔다 */
const DRAWN_FIRST = new Set(["html", "svg", "mermaid"]);

/** 화면에 들어왔을 때 한 번 그린다. 긴 대화를 열 때 모두 그리지 않게 */
const drawer = new IntersectionObserver(
  (seen) => {
    for (const { isIntersecting, target } of seen) {
      if (!isIntersecting) continue;
      drawer.unobserve(target);
      target.draw();
    }
  },
  { rootMargin: "300px" },
);

/** 미리보기 위를 덮는 단추가 휠을 대화로 넘기고, 누르면 옆 칸에서 크게 연다 */
function preview(info, source) {
  const kind = kindOf(info, source);
  if (!kind) return null;
  const stage = el("div.cv-art-stage");
  const node = el(`div.cv-art.${kind}`, {}, [
    stage,
    el("button.cv-art-cover", {
      type: "button",
      title: "옆에서 크게 보기",
      onclick: () =>
        node.dispatchEvent(
          new CustomEvent("chat-open-art", { bubbles: true, detail: { source, info } }),
        ),
    }),
  ]);
  node.draw = () =>
    stage.replaceChildren(
      drawArt(kind, source, {
        text(words) {
          const text = createText();
          text.update(words);
          return text.node;
        },
      }),
    );
  drawer.observe(node);
  return { node, first: DRAWN_FIRST.has(kind) };
}

const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp|svg)$/i;
const fileDoc = (path) => ({ path, name: path.split(/[\\/]/).pop(), kind: "이미지", exists: true });

/** 메시지 아래 한 줄: 복사와 시각, 그 밖의 단추 */
const actionRow = (item, extra = []) =>
  el("div.cv-act", {}, [
    copyButton("메시지 복사", () => item.text, "이 메시지 전체 복사"),
    item.time ? el("time", {}, clock(item.time)) : null,
    ...extra,
  ]);

/* ── 종류별 메시지. 저마다 { node, paint(entry) } ── */

function myMessage() {
  const node = el("article.cv-me", { "aria-label": "내 메시지" });
  let shown = null;
  return {
    node,
    paint({ item }) {
      if (shown === item.text) return;
      shown = item.text;
      const files = item.files || [];
      const said = splitQuotes(item.text || "");
      const pictures = [
        ...(item.images || []),
        ...files.filter((path) => IMAGE_FILE.test(path)).map(fileDoc),
      ];
      const others = files.filter((path) => !IMAGE_FILE.test(path));
      const from = item.by || (item.midway ? "응답 중 전달" : "");
      node.replaceChildren(
        ...[
          pictures.length
            ? el(
                "div.cv-pics",
                {},
                pictures.map((doc) => picture(doc, pictures, "sent")),
              )
            : null,
          others.length
            ? el(
                "div.cv-sent-files",
                {},
                others.map((path) =>
                  el(
                    "a.cv-file",
                    { dataset: { path }, tabIndex: 0, title: `코단스에서 열기 — ${path}` },
                    [icon("file"), path.split(/[\\/]/).pop()],
                  ),
                ),
              )
            : null,
          said.quotes.length
            ? el(
                "div.cv-sent-files",
                {},
                said.quotes.map((quote) =>
                  el("button.cv-file", { type: "button", onclick: () => showQuote(quote) }, [
                    icon("comment"),
                    quote.name,
                  ]),
                ),
              )
            : null,
          said.text ? el("div.cv-bubble", {}, said.text) : null,
          actionRow(item, from ? [el("span", {}, from)] : []),
        ].filter(Boolean),
      );
    },
  };
}

function agentMessage(tools) {
  const inline = (path, alt) => {
    const doc = { ...fileDoc(path), name: alt || fileDoc(path).name };
    return picture(doc, [doc], "made");
  };
  const text = createText({ cwd: tools.cwd, picture: inline, art: preview });
  const node = el("article.cv-agent", { "aria-label": "에이전트 메시지" }, text.node);
  let actions = null;
  let key = "";
  let shown = "";
  return {
    node,
    paint({ item, comment, last }) {
      const next = `${Boolean(item.streaming)}|${comment}|${last}`;
      if (next === key && item.text === shown) return;
      key = next;
      shown = item.text;
      node.classList.toggle("comment", comment);
      node.classList.toggle("final", last);
      node.classList.toggle("streaming", Boolean(item.streaming));
      text.update(item.text, Boolean(item.streaming));
      const wanted = !item.streaming && !comment;
      if (wanted && !actions) node.append((actions = actionRow(item, tools.actions(item))));
      else if (!wanted && actions) {
        actions.remove();
        actions = null;
      }
    },
  };
}

function noteLine() {
  const node = el("p.cv-note");
  return {
    node,
    paint: ({ item }) => node.textContent !== item.text && (node.textContent = item.text),
  };
}

function pictureMessage() {
  const node = el("article.cv-agent");
  return {
    node,
    paint({ item }) {
      if (node.firstChild) return;
      node.append(
        el(
          "div.cv-pics",
          {},
          item.images.map((doc) => picture(doc, item.images, "made")),
        ),
        item.time ? el("div.cv-act", {}, el("time", {}, clock(item.time))) : "",
      );
    },
  };
}

/** 이어진 도구 사용은 「작업 내역 N단계」 한 줄로 접는다 */
function stepGroup() {
  let open = false;
  let latest = null;
  let key = "";
  const arrow = el("span.cv-steps-arrow");
  const words = el("span.cv-steps-count");
  const failed = el("span.cv-fail");
  const now = el("span.cv-last");
  const head = el("button.cv-steps-head", { type: "button" }, [arrow, words, failed, now]);
  const list = el("ol");
  const pictures = el("div.cv-pics.small");
  const node = el("div.cv-steps", {}, [head, pictures, list]);

  function paint(entry) {
    latest = entry;
    const { steps, running, until } = entry;
    const bad = steps.filter((step) => step.failed).length;
    const images = steps.flatMap((step) => step.images || []);
    const next = [steps.length, bad, running, open, until, images.length].join("|");
    if (next === key) return;
    key = next;
    const took = running ? "진행 중" : spent(steps[0].time, until);
    arrow.replaceChildren(icon(open ? "chevronDown" : "chevronRight"));
    words.textContent = ["작업 내역 ", `${steps.length}단계`, took && ` · ${took}`].join("");
    failed.textContent = bad ? ` · 실패 ${bad}` : "";
    now.textContent = open ? "" : steps.at(-1).text;
    now.hidden = open || !running;
    head.setAttribute("aria-expanded", String(open));
    list.hidden = !open;
    if (open) {
      list.replaceChildren(
        ...steps.map((step) => el(`li${step.failed ? ".failed" : ""}`, {}, step.text)),
      );
    }
    pictures.hidden = !images.length;
    if (images.length && pictures.childElementCount !== Math.min(images.length, THUMBS + 1)) {
      const rest = images.length - THUMBS;
      pictures.replaceChildren(
        ...images.slice(0, THUMBS).map((doc) => picture(doc, images, "step")),
        ...(rest > 0
          ? [
              el(
                "button.cv-pic-more",
                { type: "button", onclick: () => showImages(images, THUMBS) },
                `+${rest}`,
              ),
            ]
          : []),
      );
    }
  }
  head.onclick = () => {
    open = !open;
    paint(latest);
  };
  return { node, paint };
}

/* ── 무엇을 어떤 모양으로 보일지 ── */

/** 대화를 오가도 남는 읽던 자리: 대화 → { following, top } */
const places = new WeakMap();

function busyWords({ loading, status, stopping }) {
  if (loading) return "지난 대화를 불러오는 중";
  if (status === "starting") return "연결 중";
  if (status !== "working") return "";
  return stopping ? "멈추는 중" : "작업 중";
}

const isPlainComment = (text) => text.length < COMMENT_LIMIT && !STRUCTURED.test(text);

/**
 * 대화 항목을 화면 순서의 { key, kind, … }로 바꾼다. 진행 안내와 최종 답변은 에이전트가 준 표시(phase)로 가르고,
 * 표시가 없으면 같은 차례에서 뒤에 도구 사용이 이어지는지로 본다
 */
export function entriesOf(chat) {
  const { items } = chat;
  const entries = [];
  const working = chat.status === "working";
  // 뒤에서부터 보며, 같은 차례 안에 도구 사용이 남아 있는지 적어 둔다
  const stepsLeft = new Array(items.length);
  let left = false;
  for (let index = items.length - 1; index >= 0; index--) {
    stepsLeft[index] = left;
    if (items[index].role === "step") left = true;
    if (items[index].role === "me") left = false;
  }
  let group = null;
  let afterWork = false;
  items.forEach((item, index) => {
    if (item.role === "step") {
      if (!group) {
        group = { key: item, kind: "steps", steps: [], until: item.time };
        entries.push(group);
      }
      group.steps.push(item);
      group.until = item.time;
      afterWork = true;
      return;
    }
    if (group && item.time) group.until = item.time;
    group = null;
    if (item.role === "me") {
      afterWork = false;
      entries.push({ key: item, kind: "me", item });
    } else if (item.role === "note") {
      entries.push({ key: item, kind: "note", item });
    } else if (item.role === "picture") {
      entries.push({ key: item, kind: "picture", item });
    } else {
      const guide = item.phase ? item.phase === "commentary" : stepsLeft[index];
      const comment = guide && isPlainComment(item.text);
      // 받는 중에는 뒤에 도구 사용이 이어질지 몰라, 다 받은 뒤에 마지막 답변으로 표시한다
      const last = !guide && afterWork && (item.phase === "final" || !item.streaming);
      entries.push({ key: item, kind: "agent", item, comment, last });
      if (!guide) afterWork = false;
    }
  });
  if (group) group.running = working;
  return entries;
}

const MAKERS = {
  me: myMessage,
  agent: agentMessage,
  note: noteLine,
  picture: pictureMessage,
  steps: stepGroup,
};

/* ── 대화 본문 칸 ── */

/**
 * tools: cwd() 대화 폴더, actions(item) 답변 아래 더할 단추,
 * earlier(chat) 앞 대화 더 불러오기
 */
export function createLog(tools) {
  const earlier = el("button.cv-earlier", { type: "button" }, "이전 대화 더 보기");
  const list = el("div.cv-items");
  const working = el("p.cv-working", { role: "status" });
  const node = el("div.cv-log", { tabIndex: -1 }, [earlier, list, working]);
  const down = el("button.cv-down", { type: "button", hidden: true }, [
    icon("arrowDown"),
    "최신 답변",
  ]);

  let chat = null;
  let parts = new Map();
  /** 최신 답변을 따라 내려가는 중인가. 사용자가 위로 움직이면 꺼지고 맨 아래로 오면 다시 켜진다 */
  let following = true;
  let lastTop = 0;
  let pressed = false;

  const distance = () => node.scrollHeight - node.scrollTop - node.clientHeight;
  const paintDown = () => (down.hidden = following || distance() < 60);

  function toBottom() {
    node.scrollTop = node.scrollHeight;
    lastTop = node.scrollTop;
  }

  function follow(on) {
    following = on;
    if (on) toBottom();
    paintDown();
  }

  const selecting = () => {
    const selection = getSelection();
    return Boolean(selection && !selection.isCollapsed && node.contains(selection.anchorNode));
  };

  node.addEventListener("scroll", () => {
    if (!node.clientHeight) return;
    const top = node.scrollTop;
    if (distance() <= BOTTOM_PX) {
      if (!selecting() && !pressed) following = true;
    } else if (top < lastTop) {
      following = false;
    }
    lastTop = top;
    paintDown();
  });
  // 답변이 이어지는 동안에는 조금만 올려도 바로 멈춘다. 스크롤이 일어나기 전에 꺼야 다시 끌려 내려가지 않는다
  node.addEventListener(
    "wheel",
    (event) => {
      if (event.deltaY < 0 && node.scrollTop > 0) following = false;
    },
    { passive: true },
  );
  node.addEventListener("keydown", (event) => {
    if (["ArrowUp", "PageUp", "Home"].includes(event.key)) following = false;
  });
  // 글을 끌어 고르거나 스크롤 막대를 잡은 동안에는 화면을 움직이지 않는다
  node.addEventListener("pointerdown", () => (pressed = true));
  window.addEventListener("pointerup", () => {
    if (!pressed) return;
    pressed = false;
    if (selecting()) following = false;
    paintDown();
  });
  down.addEventListener("mousedown", (event) => event.preventDefault());
  down.addEventListener("click", () => {
    getSelection()?.removeAllRanges();
    follow(true);
  });
  earlier.addEventListener("click", async () => {
    earlier.disabled = true;
    const height = node.scrollHeight;
    const top = node.scrollTop;
    following = false;
    await tools.earlier(chat).catch(() => {});
    update(chat);
    node.scrollTop = top + (node.scrollHeight - height);
    earlier.disabled = false;
  });

  // 입력창이 커지거나 창 크기가 바뀌어 높이가 달라졌을 때
  let height = 0;
  new ResizeObserver(() => {
    const back = !height;
    height = node.clientHeight;
    if (!height) return;
    if (following) toBottom();
    else if (back) node.scrollTop = lastTop;
    paintDown();
  }).observe(node);
  // 그림이 늦게 읽히거나 코드가 펴져 본문 길이가 달라졌을 때
  new ResizeObserver(() => {
    if (following && !pressed && node.clientHeight) toBottom();
    paintDown();
  }).observe(list);

  watchLinks(node);

  function update(next) {
    if (next !== chat) {
      if (chat) places.set(chat, { following, top: lastTop });
      chat = next;
      parts = new Map();
      const place = places.get(chat);
      following = place?.following ?? true;
      lastTop = place?.top ?? 0;
    }
    const kept = new Map();
    const nodes = entriesOf(chat).map((entry) => {
      const old = parts.get(entry.key);
      const part =
        old?.kind === entry.kind ? old : { kind: entry.kind, ...MAKERS[entry.kind](tools) };
      part.paint(entry);
      kept.set(entry.key, part);
      return part.node;
    });
    parts = kept;
    syncChildren(list, nodes);
    const words = busyWords(chat);
    working.hidden = !words;
    if (words && working.textContent !== words) working.textContent = words;
    earlier.hidden = !chat.historyMore;
    if (following && !pressed) toBottom();
    else if (!node.scrollTop && lastTop) node.scrollTop = lastTop;
    paintDown();
  }

  return { node, down, update, follow: () => follow(true), isFollowing: () => following };
}
