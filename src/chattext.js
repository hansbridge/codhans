// 코단스 — 대화 글 그리기: 마크다운을 덩어리로 나눠 바뀐 덩어리만 갈고, 코드 블록·파일 링크·복사 단추를 붙인다 (2026-12-30)
import { openUrl } from "@tauri-apps/plugin-opener";
import { save as pickSave } from "@tauri-apps/plugin-dialog";
import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";
import { hljs } from "./markdown.js";
import { api, errorText } from "./api.js";
import { kindOfPath } from "./artkinds.js";
import { opener } from "./opener.js";
import { el, icon, syncChildren, toast } from "./ui.js";

/** 이보다 긴 코드는 접어 두고 「모두 보기」로 편다 */
const FOLD_LINES = 24;
/** 답을 받는 동안 이보다 긴 코드는 색을 입히지 않는다. 다 받으면 입힌다 */
const LIVE_COLOR_LIMIT = 12_000;
const COPIED_MS = 1_600;

/* ── 마크다운 규칙 ── */

const md = new MarkdownIt({ linkify: true, breaks: true });
const SCHEME = /^[a-z][a-z0-9+.-]+:/i;
const DRIVE = /^(?:[a-z]:[\\/]|\\\\)/i;
const WEB = /^(?:https?|mailto):/i;
const LOCAL_LINK =
  /\[((?:[^[\]\n]|\[[^\]\n]*\])*)\]\(<?((?:file:\/{2,3}|\/?[a-z]:[\\/]|\\\\)(?:[^()\n<>]|\([^()\n]*\))*)>?\)/iy;

/** 주소의 %·줄 번호를 풀어 { path, line }으로. 웹 주소와 쪽 안 이동은 null */
export function localTarget(href, cwd = "") {
  if (!href || href.startsWith("#") || WEB.test(href)) return null;
  let path = href.replace(/^file:\/{2,3}/i, "").replace(/^\/(?=[a-z]:[\\/])/i, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    // %가 이름에 든 파일은 적힌 그대로 쓴다
  }
  if (SCHEME.test(path) && !DRIVE.test(path)) return null;
  const spot = path.match(/(?:#L|:)(\d+)(?:[-:]L?\d+)?$/);
  if (spot) path = path.slice(0, spot.index);
  path = path.replace(/\//g, "\\");
  if (!DRIVE.test(path)) {
    if (!cwd) return null;
    path = `${cwd.replace(/[\\/]+$/, "")}\\${path.replace(/^(?:\.\\)+/, "")}`;
  }
  return { path, line: Number(spot?.[1]) || 0 };
}

const validateLink = md.validateLink;
md.validateLink = (url) => /^file:/i.test(url) || DRIVE.test(url) || validateLink(url);

// 빈칸이나 괄호가 든 윈도우 경로도 링크로 읽는다. 표준 규칙은 거기서 끊겨 원문이 그대로 보인다
md.inline.ruler.before("link", "local_link", (state, silent) => {
  if (state.src[state.pos] !== "[") return false;
  LOCAL_LINK.lastIndex = state.pos;
  const match = LOCAL_LINK.exec(state.src);
  if (!match) return false;
  if (!silent) {
    const token = state.push("local_link", "a", 0);
    token.content = match[1];
    token.meta = match[2];
  }
  state.pos = LOCAL_LINK.lastIndex;
  return true;
});

const escape = md.utils.escapeHtml;
const fileTag = (href, label) => `<a class="cv-file" data-href="${escape(href)}">${label}</a>`;

md.renderer.rules.local_link = (tokens, index) =>
  fileTag(tokens[index].meta, escape(tokens[index].content.replace(/[`*]/g, "")));

// 경로만 적힌 인라인 코드도 눌러 열 수 있게 한다
md.renderer.rules.code_inline = (tokens, index) => {
  const { content } = tokens[index];
  const isPath = DRIVE.test(content) && /\.\w{1,6}(?::\d+)?$/.test(content);
  return isPath ? fileTag(content, escape(content)) : `<code>${escape(content)}</code>`;
};

// 코드 블록과 그림은 자리만 잡아 두고, 화면에 넣은 뒤 단추 달린 부품으로 바꾼다
md.renderer.rules.fence = (tokens, index, options, env) => {
  env.codes.push({ source: tokens[index].content, info: tokens[index].info.trim() });
  return `<div data-code="${env.codes.length - 1}"></div>`;
};
md.renderer.rules.code_block = md.renderer.rules.fence;
md.renderer.rules.image = (tokens, index) => {
  const token = tokens[index];
  return `<span data-image="${escape(token.attrGet("src") || "")}">${escape(token.content)}</span>`;
};

/** 맨 바깥 덩어리(문단·목록·표·코드)로 나눈다. source가 같으면 다시 그리지 않는다 */
function blocksOf(text) {
  const env = {};
  const tokens = md.parse(text, env);
  const lines = text.split("\n");
  const blocks = [];
  let start = 0;
  let depth = 0;
  tokens.forEach((token, index) => {
    depth += token.nesting;
    if (depth) return;
    const group = tokens.slice(start, index + 1);
    start = index + 1;
    const [from, to] = group[0].map || [0, 0];
    blocks.push({ tokens: group, env, source: lines.slice(from, to).join("\n") });
  });
  return blocks;
}

/** 글 속의 코드 블록들: [{ source, info }] */
export const codesOf = (text) =>
  (text || "").includes("```") || (text || "").includes("~~~")
    ? md
        .parse(text, {})
        .filter(({ type }) => type === "fence")
        .map(({ content, info }) => ({ source: content.replace(/\n$/, ""), info: info.trim() }))
    : [];

/* ── 복사 ── */

/** 누르면 복사하고 잠시 「복사됨」을 보인다. 쓰던 글 칸의 초점은 그대로 둔다 */
export function copyButton(label, text, title = label) {
  const face = (name, words) => [icon(name), el("span", {}, words)];
  const button = el("button.cv-tool.cv-copy", { type: "button", title }, face("copy", label));
  let timer = 0;
  const show = (state, name, words) => {
    clearTimeout(timer);
    button.dataset.state = state;
    button.replaceChildren(...face(name, words));
    timer = setTimeout(
      () => {
        button.dataset.state = "";
        button.replaceChildren(...face("copy", label));
      },
      COPIED_MS * (state === "failed" ? 3 : 1),
    );
  };
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text());
      show("done", "check", "복사됨");
    } catch {
      show("failed", "alert", "복사 실패 — 다시 누르기");
    }
  });
  return button;
}

/* ── 코드 블록 ── */

const LANGUAGES = {
  bash: "Bash",
  bat: "배치 파일",
  c: "C",
  cpp: "C++",
  cs: "C#",
  css: "CSS",
  csv: "CSV",
  diff: "변경 내용",
  html: "HTML",
  java: "Java",
  javascript: "JavaScript",
  js: "JavaScript",
  json: "JSON",
  jsx: "JSX",
  kotlin: "Kotlin",
  markdown: "Markdown",
  md: "Markdown",
  mermaid: "Mermaid",
  powershell: "PowerShell",
  ps1: "PowerShell",
  py: "Python",
  python: "Python",
  rust: "Rust",
  sh: "Shell",
  sql: "SQL",
  svg: "SVG",
  toml: "TOML",
  ts: "TypeScript",
  tsx: "TSX",
  typescript: "TypeScript",
  xml: "XML",
  yaml: "YAML",
  yml: "YAML",
};
const EXTENSIONS = {
  bash: "sh",
  javascript: "js",
  kotlin: "kt",
  markdown: "md",
  mermaid: "mmd",
  powershell: "ps1",
  python: "py",
  rust: "rs",
  shell: "sh",
  typescript: "ts",
  yaml: "yml",
};

/** 「```js 파일.js」·「```js title="파일.js"」에서 언어와 파일 이름을 읽는다 */
export function codeInfo(info) {
  const [language = ""] = info.split(/[\s{:]/);
  const rest = info.slice(language.length);
  const named =
    rest.match(/(?:title|file(?:name)?)=["']?([^"'}]+)/)?.[1] || rest.replace(/^[\s:]+/, "");
  const name = /^[^{}=]+\.\w{1,8}$/.test(named) ? named.trim().split(/[\\/]/).pop() : "";
  const id = language.toLowerCase();
  const extension = name.split(".").pop() || EXTENSIONS[id] || (LANGUAGES[id] ? id : "txt");
  return { id, name, extension, label: name || LANGUAGES[id] || language || "일반 텍스트" };
}

export function colored(source, id) {
  if (!id || !hljs.getLanguage(id)) return escape(source);
  return hljs.highlight(source, { language: id, ignoreIllegals: true }).value;
}

export async function saveCode(source, { name, extension }) {
  const path = await pickSave({
    title: "코드를 파일로 저장",
    defaultPath: name || `코드.${extension}`,
  });
  if (!path) return;
  try {
    await api.writeText(path, source, "UTF-8");
    toast("저장 완료", { actionLabel: "열기", action: () => opener.files([path]) });
  } catch (error) {
    toast(`저장하지 못했어요 — ${errorText(error)}`, { tone: "danger" });
  }
}

/** 문서를 열어 대화 화면을 떠나기 직전. 어느 대화에서 열었는지 바깥에서 알아보게 요소에서 알린다 */
const tellLeaving = (node) =>
  node.dispatchEvent(new CustomEvent("chat-open-doc", { bubbles: true }));

/** 옆 칸에서 볼 자료: { source, info } 또는 { path }. 대화 칸(chatview.js)이 받는다 */
const tellArt = (node, detail) =>
  node.dispatchEvent(new CustomEvent("chat-open-art", { bubbles: true, detail }));

function openCode(node, source, { name, extension }) {
  tellLeaving(node);
  opener.draft({ name: name || `코드.${extension}`, text: source });
}

/**
 * 코드 블록 하나. kept: 편 상태·줄바꿈을 기억하는 곳(답을 받는 동안 블록이 바뀌어도 남는다).
 * art(info, source): 그려 볼 수 있는 코드면 { node: 축소 미리보기, first: 처음부터 그림으로 보일지 }
 */
function codeBlock(kept, art) {
  let source = "";
  let shown = null;
  let info = codeInfo("");
  const code = el("code");
  const pre = el("pre", { tabIndex: 0 }, code);
  const label = el("strong");
  const wrap = el("button.cv-tool", { type: "button", title: "줄바꿈 켜기·끄기" }, [
    icon("wrap"),
    "줄바꿈",
  ]);
  const more = el("button.cv-code-more", { type: "button" });
  const view = el("div.cv-code-view", { hidden: true });
  const flip = el("button.cv-tool.cv-code-flip", { type: "button", hidden: true });
  const beside = el("button.cv-tool.cv-code-flip", { type: "button", hidden: true }, [
    icon("split"),
    "옆에서 보기",
  ]);
  beside.onclick = () => tellArt(node, { source, info });
  const node = el("div.cv-code", {}, [
    el("header", {}, [
      label,
      flip,
      beside,
      wrap,
      el("button.cv-tool", { type: "button", onclick: () => openCode(node, source, info) }, [
        icon("fileCode"),
        "편집기에서 열기",
      ]),
      el("button.cv-tool", { type: "button", onclick: () => saveCode(source, info) }, [
        icon("download"),
        "파일로 저장",
      ]),
      copyButton("코드 복사", () => source, "이 코드만 복사"),
    ]),
    view,
    pre,
    more,
  ]);

  const paint = () => {
    const lines = source.split("\n").length;
    const long = lines > FOLD_LINES;
    const drawn = Boolean(shown) && (kept.drawn ?? shown.first);
    flip.hidden = beside.hidden = !shown;
    flip.replaceChildren(icon(drawn ? "fileCode" : "eye"), drawn ? "코드" : "보기");
    view.hidden = !drawn;
    pre.hidden = wrap.hidden = drawn;
    node.classList.toggle("folded", long && !kept.open);
    node.classList.toggle("nowrap", Boolean(kept.nowrap));
    wrap.setAttribute("aria-pressed", String(!kept.nowrap));
    more.hidden = !long || drawn;
    more.textContent = kept.open ? "접기" : `모두 보기 (${lines.toLocaleString()}줄)`;
  };
  flip.onclick = () => {
    kept.drawn = view.hidden;
    paint();
  };
  wrap.onclick = () => {
    kept.nowrap = !kept.nowrap;
    paint();
  };
  more.onclick = () => {
    kept.open = !kept.open;
    paint();
    if (!kept.open) node.scrollIntoView({ block: "nearest" });
  };

  return {
    node,
    update(next, live) {
      source = next.source.replace(/\n$/, "");
      info = codeInfo(next.info);
      label.textContent = info.label;
      const plain = live && source.length > LIVE_COLOR_LIMIT;
      code.innerHTML = plain ? escape(source) : colored(source, info.id);
      if (!live && shown?.source !== source) {
        const made = art?.(info, source);
        shown = made ? { ...made, source } : null;
        view.replaceChildren(...(made ? [made.node] : []));
      }
      paint();
    },
  };
}

/* ── 글 한 건 ── */

/** 사용자가 고르는 중이라 그리기를 미룬 글. 고르기가 풀리면 이어서 그린다 */
const held = new Set();

document.addEventListener("selectionchange", () => {
  if (held.size && getSelection()?.isCollapsed) for (const retry of [...held]) retry();
});

/**
 * 글 한 건을 그리는 칸. update를 여러 번 불러도 바뀐 덩어리만 갈아, 앞쪽의 선택·펼침이 남는다.
 * cwd(): 상대 경로의 기준 폴더, picture(path, alt): 본문 그림, art: 코드 블록을 그려 보이는 일
 */
export function createText({ cwd = () => "", picture = null, art = null } = {}) {
  const node = el("div.cv-md");
  /** 화면에 있는 덩어리: { source, live, nodes, codes } */
  let drawn = [];
  let latest = null;
  const retry = () => update(...latest);
  const keptCodes = [];

  function draw(block, at, live) {
    const env = Object.assign(block.env, { codes: [] });
    const html = DOMPurify.sanitize(md.renderer.render(block.tokens, md.options, env), {
      ADD_ATTR: ["target"],
    });
    const holder = el("div");
    holder.innerHTML = html;
    const codes = env.codes.map((code, index) => {
      const kept = ((keptCodes[at] ||= [])[index] ||= {});
      const part = codeBlock(kept, art);
      part.update(code, live);
      holder.querySelector(`[data-code="${index}"]`)?.replaceWith(part.node);
      return part;
    });
    for (const spot of holder.querySelectorAll("[data-image]")) {
      const target = localTarget(spot.dataset.image, cwd());
      const shown = target && picture?.(target.path, spot.textContent);
      if (shown) spot.replaceWith(shown);
    }
    for (const link of holder.querySelectorAll("a")) dressLink(link);
    return { source: block.source, live, nodes: [...holder.childNodes], codes };
  }

  /** 웹 주소가 아닌 링크는 이름만 보이고, 누르면 코단스에서 연다 */
  function dressLink(link) {
    const target = localTarget(link.dataset.href || link.getAttribute("href"), cwd());
    if (!target) return;
    link.className = "cv-file";
    link.removeAttribute("href");
    link.setAttribute("role", "link");
    link.tabIndex = 0;
    link.title = `코단스에서 열기 — ${target.path}`;
    link.dataset.path = target.path;
    link.dataset.line = target.line;
    link.prepend(icon("file"));
    if (art && kindOfPath(target.path)) {
      link.after(
        el(
          "button.cv-file-side",
          {
            type: "button",
            title: "옆에서 보기",
            onclick: () => tellArt(link, { path: target.path }),
          },
          icon("split"),
        ),
      );
    }
  }

  /** 끌어서 고르는 중인 덩어리는 놓을 때까지 그대로 둔다 */
  function selecting(part) {
    const selection = getSelection();
    if (!selection || selection.isCollapsed) return false;
    return part.nodes.some((item) => selection.containsNode(item, true));
  }

  function update(text, live = false) {
    held.delete(retry);
    const blocks = blocksOf(text || "");
    const next = [];
    for (const [index, block] of blocks.entries()) {
      const old = drawn[index];
      const open = live && index === blocks.length - 1;
      if (old?.source === block.source && (old.live === open || !old.codes.length)) {
        next.push(old);
        continue;
      }
      if (old && selecting(old)) {
        latest = [text, live];
        held.add(retry);
        next.push(...drawn.slice(index));
        break;
      }
      const only = block.tokens.length === 1 && block.tokens[0].type === "fence";
      if (only && old?.codes.length === 1 && old.nodes[0] === old.codes[0].node) {
        old.codes[0].update(
          { source: block.tokens[0].content, info: block.tokens[0].info.trim() },
          open,
        );
        next.push(Object.assign(old, { source: block.source, live: open }));
        continue;
      }
      next.push(draw(block, index, open));
    }
    drawn = next;
    syncChildren(
      node,
      drawn.flatMap((part) => part.nodes),
    );
  }

  return { node, update };
}

/* ── 링크 누르기: 대화 칸 하나에 한 번만 건다 ── */

async function openAt(link, path, line) {
  const kind = await api.pathKind(path).catch(() => "missing");
  if (kind === "missing") return toast(`파일이 없어요 — ${path}`, { tone: "danger" });
  tellLeaving(link);
  await opener.files([path], line);
}

export function watchLinks(host) {
  const follow = (event) => {
    const link = event.target.closest?.("a");
    if (!link || !host.contains(link)) return;
    event.preventDefault();
    if (link.dataset.path) {
      openAt(link, link.dataset.path, Number(link.dataset.line));
    } else if (WEB.test(link.href)) {
      openUrl(link.href);
    }
  };
  host.addEventListener("click", follow);
  host.addEventListener("auxclick", follow);
  host.addEventListener("keydown", (event) => event.key === "Enter" && follow(event));
}
