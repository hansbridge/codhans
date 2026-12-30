// 코단스 — 시각 자료 칸: 보기·코드 전환, 버전 고르기와 비교, 외부 자료 허용, 새 창. 대화 옆 칸과 새 창이 함께 쓴다 (2026-12-30)
import { invoke } from "@tauri-apps/api/core";
import { emitTo } from "@tauri-apps/api/event";
import { getAllWindows } from "@tauri-apps/api/window";
import {
  KIND_NAMES,
  drawArt,
  foldSame,
  kindOf,
  kindOfPath,
  lineDiff,
  titleIn,
} from "./artkinds.js";
import { api, errorText } from "./api.js";
import { codeInfo, codesOf, colored, copyButton, createText, saveCode } from "./chattext.js";
import { opener } from "./opener.js";
import { el, icon, iconButton, toast } from "./ui.js";
import { ART, LABEL, answer } from "./windowtalk.js";

const VERSION_LIMIT = 30;
const UNTITLED = { html: "화면", svg: "그림", mermaid: "다이어그램", md: "문서", pdf: "PDF" };

/* ── 대화에서 자료와 그 버전들 찾기 ── */

/** 메시지 → 그 안의 시각 자료들. 같은 글을 거듭 읽지 않는다 */
const found = new WeakMap();

function artsIn(item) {
  if (found.get(item)?.text === item.text) return found.get(item).arts;
  const arts = codesOf(item.text)
    .map(({ source, info }) => ({ source, info: codeInfo(info) }))
    .map((code) => ({ ...code, kind: kindOf(code.info, code.source) }))
    .filter(({ kind }) => kind);
  found.set(item, { text: item.text, arts });
  return arts;
}

const familyOf = ({ kind, source, info }) => `${kind}:${titleIn(kind, source, info.name)}`;

/** 같은 이름·제목으로 다시 나온 것들을 한 자료의 버전으로 묶는다 */
function versionsOf(open, family) {
  const versions = [];
  for (const item of open.items) {
    if (item.role !== "agent" || item.streaming) continue;
    for (const art of artsIn(item)) {
      if (familyOf(art) !== family || versions.at(-1)?.source === art.source) continue;
      versions.push({ source: art.source, info: art.info, time: item.time });
    }
  }
  return versions.slice(-VERSION_LIMIT);
}

/** 코드 블록에서: 어느 자료의 몇 번째 버전인지 */
export function artFromCode(open, source, info) {
  const kind = kindOf(info, source);
  const family = familyOf({ kind, source, info });
  const versions = versionsOf(open, family);
  if (!versions.length) versions.push({ source, info });
  const at = versions.findLastIndex((version) => version.source === source);
  return { kind, family, versions, at: at < 0 ? versions.length - 1 : at };
}

async function readFile(path) {
  const kind = kindOfPath(path);
  const source = kind === "pdf" ? String(Date.now()) : (await api.readText(path)).text;
  const name = path.split(/[\\/]/).pop();
  return { source, info: codeInfo(`${kind} ${name}`), time: new Date().toISOString() };
}

export async function artFromFile(path) {
  const version = await readFile(path);
  return { kind: kindOfPath(path), family: `file:${path}`, path, versions: [version], at: 0 };
}

/* ── 새 창 ── */

/** 이 창에서 연 새 창들: 창 이름 → 자료 */
const outside = new Map();
let serving = false;

async function openWindow(art) {
  if (!serving) {
    serving = true;
    answer("art-load", ({ label }) => outside.get(label));
  }
  const taken = new Set((await getAllWindows()).map(({ label }) => label));
  let number = 1;
  while (taken.has(ART + number)) number++;
  const label = ART + number;
  outside.set(label, { ...art });
  localStorage.setItem(`hanseditor.artfrom:${label}`, LABEL);
  await invoke("chat_window_open", { label, atCursor: false }).catch((error) => {
    outside.delete(label);
    toast(`새 창을 열지 못했어요 — ${error}`, { tone: "danger" });
  });
}

function tellOutside(open) {
  for (const [label, art] of outside) {
    if (art.path) continue;
    const versions = versionsOf(open, art.family);
    if (versions.length <= art.versions.length) continue;
    Object.assign(art, { versions, at: versions.length - 1 });
    emitTo(label, "art-changed", art).catch(() => outside.delete(label));
  }
}

/* ── 칸 ── */

/** 같은 뜻의 단추 둘 이상 가운데 하나를 누른 채로 둔다 */
function segment(list, onpick) {
  const buttons = list.map(([value, label]) =>
    el("button", { type: "button", onclick: () => onpick(value) }, label),
  );
  const node = el("div.art-seg", { role: "group" }, buttons);
  return {
    node,
    paint: (value) =>
      buttons.forEach((button, index) =>
        button.setAttribute("aria-pressed", String(list[index][0] === value)),
      ),
  };
}

/** onclose가 없으면 새 창 안이다 */
export function createArtPane({ onclose = null } = {}) {
  let art = null;
  let mode = "view";
  let comparing = false;
  let allowed = false;
  let drawn = "";

  const title = el("strong");
  const kindName = el("span");
  const modes = segment(
    [
      ["view", "보기"],
      ["code", "코드"],
    ],
    (value) => {
      mode = value;
      paint();
    },
  );
  const versions = el("select.art-version", {
    title: "버전",
    onchange: () => {
      art.at = Number(versions.value);
      paint();
    },
  });
  const compare = el(
    "button.cv-tool",
    {
      type: "button",
      onclick: () => {
        comparing = !comparing;
        paint();
      },
    },
    [icon("split"), "이전 버전과 비교"],
  );
  const allow = el(
    "button.cv-tool",
    {
      type: "button",
      onclick: () => {
        allowed = !allowed;
        paint();
      },
    },
    [icon("shield"), el("span")],
  );
  const body = el("div.art-body");
  const current = () => art.versions[art.at];
  const actions = el("div.art-actions");
  const node = el("aside.art", { "aria-label": "시각 자료" }, [
    el("header.art-head", {}, [
      el("div.art-title", {}, [title, kindName]),
      onclose ? iconButton("window", "새 창에서 열기", () => openWindow(art)) : null,
      onclose ? iconButton("close", "시각 자료 닫기", () => onclose()) : null,
    ]),
    el("div.art-bar", {}, [modes.node, versions, compare, allow, actions]),
    body,
  ]);

  const words = createText();

  function draw(version) {
    return drawArt(art.kind, version.source, {
      open: allowed,
      path: art.path,
      text(source) {
        const text = version === current() ? words : createText();
        text.update(source);
        return text.node;
      },
    });
  }

  const labeled = (label, content) => el("section.art-side", {}, [el("h4", {}, label), content]);
  const nameOf = (index) =>
    `버전 ${index + 1}${index === art.versions.length - 1 ? " · 최신" : ""}`;

  function codeNode() {
    const { source, info } = current();
    const code = el("code");
    code.innerHTML = colored(source, info.id);
    return el("pre.art-code", {}, code);
  }

  function diffNode(before) {
    const lines = foldSame(lineDiff(before.source, current().source));
    if (!lines.some(({ mark }) => mark === "+" || mark === "-")) {
      return el("p.art-broken", {}, "이전 버전과 내용이 같아요");
    }
    return el(
      "pre.art-code.art-diff",
      {},
      lines.map(({ mark, text, skipped }) =>
        skipped
          ? el("span.skip", {}, `같은 내용 ${skipped}줄`)
          : el(`span${{ "+": ".add", "-": ".cut" }[mark] || ""}`, {}, `${mark} ${text}`),
      ),
    );
  }

  function paintBody() {
    const before = comparing ? art.versions[art.at - 1] : null;
    const next = [art.family, art.at, current().source.length, mode, Boolean(before), allowed];
    const key = `${next.join("|")}|${document.documentElement.dataset.theme}`;
    if (key === drawn) return;
    drawn = key;
    if (mode === "code") body.replaceChildren(before ? diffNode(before) : codeNode());
    else if (before) {
      body.replaceChildren(
        labeled(nameOf(art.at - 1), draw(before)),
        labeled(nameOf(art.at), draw(current())),
      );
    } else body.replaceChildren(draw(current()));
    body.classList.toggle("two", mode === "view" && Boolean(before));
  }

  function paint() {
    const { info, source } = current();
    title.textContent = titleIn(art.kind, source, info.name) || UNTITLED[art.kind];
    title.title = art.path || title.textContent;
    kindName.textContent = KIND_NAMES[art.kind];
    modes.paint(mode);
    modes.node.hidden = art.kind === "pdf";
    versions.hidden = art.versions.length < 2;
    versions.replaceChildren(
      ...art.versions.map((_, index) =>
        el("option", { value: index, selected: index === art.at }, nameOf(index)),
      ),
    );
    compare.hidden = !art.at || art.kind === "pdf";
    compare.setAttribute("aria-pressed", String(comparing));
    allow.hidden = art.kind !== "html" || mode === "code";
    allow.setAttribute("aria-pressed", String(allowed));
    allow.lastChild.textContent = allowed ? "외부 자료 허용됨" : "외부 자료 이번만 허용";
    allow.title = allowed
      ? "다시 누르면 외부 연결을 막아요"
      : "웹 이미지·글꼴·스크립트를 이번 한 번 불러와요. 앱과 파일에는 닿지 못해요";
    actions.replaceChildren(
      ...(art.path
        ? [
            el("button.cv-tool", { type: "button", onclick: () => opener.files([art.path]) }, [
              icon("fileCode"),
              "편집기에서 열기",
            ]),
          ]
        : [
            el("button.cv-tool", { type: "button", onclick: () => saveCode(source, info) }, [
              icon("download"),
              "파일로 저장",
            ]),
          ]),
      ...(art.kind === "pdf" ? [] : [copyButton("코드 복사", () => current().source)]),
    );
    paintBody();
  }

  return {
    node,
    get art() {
      return art;
    },
    show(next) {
      if (next.family !== art?.family) allowed = comparing = false;
      art = next;
      if (art.kind === "pdf") mode = "view";
      paint();
    },
    /** 대화가 바뀌었다. 최신을 보고 있었으면 새 버전으로 넘어간다 */
    update(open) {
      tellOutside(open);
      if (!art || art.path) return;
      const list = versionsOf(open, art.family);
      if (list.length <= art.versions.length) return;
      const wasLatest = art.at === art.versions.length - 1;
      art = { ...art, versions: list, at: wasLatest ? list.length - 1 : art.at };
      paint();
    },
    /** 에이전트가 파일을 고쳤을 수 있을 때 다시 읽는다 */
    async reread() {
      const { path } = art || {};
      if (!path) return;
      const version = await readFile(path).catch(() => null);
      if (!version || art.path !== path || art.kind === "pdf") return;
      if (version.source === art.versions.at(-1).source) return;
      const list = [...art.versions, version].slice(-VERSION_LIMIT);
      art = { ...art, versions: list, at: list.length - 1 };
      paint();
    },
    repaint: () => art && paint(),
  };
}

export async function fileArt(path) {
  try {
    return await artFromFile(path);
  } catch (error) {
    toast(`파일을 읽지 못했어요 — ${errorText(error)}`, { tone: "danger" });
    return null;
  }
}
