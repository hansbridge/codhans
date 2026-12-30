// 코단스 — 마크다운을 화면용 HTML로 바꾸기: 코드 색, 원문 줄 번호, 머리말 표, 위험한 태그 막기 (2026-12-23, preview.js에서 나눔)
import MarkdownIt from "markdown-it";
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import powershell from "highlight.js/lib/languages/powershell";
import dos from "highlight.js/lib/languages/dos";
import { el } from "./ui.js";

hljs.registerLanguage("powershell", powershell);
hljs.registerLanguage("dos", dos);
hljs.registerAliases(["bat", "cmd"], { languageName: "dos" });

/** 언어를 더해 둔 코드 색칠기. 대화 화면의 코드 블록도 함께 쓴다 */
export { hljs };

const md = new MarkdownIt({
  html: true,
  linkify: true,
  highlight(code, language) {
    if (language && hljs.getLanguage(language)) {
      return hljs.highlight(code, { language, ignoreIllegals: true }).value;
    }
    return "";
  },
});

function slugify(text, used) {
  const base = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
  const count = used.get(base) || 0;
  used.set(base, count + 1);
  return count ? `${base}-${count}` : base;
}

// 원문 줄 번호를 각 덩어리에 달아 두 화면의 스크롤을 맞추고, 제목에 이동용 이름을 붙인다.
// env.lineOffset: 머리말(front matter)을 떼어 낸 줄 수
md.core.ruler.push("hanseditor_lines", (state) => {
  const used = new Map();
  const offset = state.env.lineOffset || 0;
  state.tokens.forEach((token, index) => {
    if (token.map && token.nesting !== -1) {
      token.attrSet("data-line", String(token.map[0] + offset));
      token.attrSet("data-line-end", String(token.map[1] + offset));
    }
    if (token.type === "heading_open")
      token.attrSet("id", slugify(state.tokens[index + 1].content, used));
  });
});

const defaultFence = md.renderer.rules.fence;
md.renderer.rules.fence = (tokens, index, options, env, self) => {
  const token = tokens[index];
  if (token.info.trim() === "mermaid") {
    const line = token.map[0] + (env.lineOffset || 0);
    const end = token.map[1] + (env.lineOffset || 0);
    const text = md.utils.escapeHtml(token.content);
    return `<div class="mermaid" data-line="${line}" data-line-end="${end}">${text}</div>`;
  }
  return defaultFence(tokens, index, options, env, self);
};

// 깃허브와 같은 규칙: 화면 전체를 삼키는 태그(<style> 뒤 글이 통째로 사라지는 등)는 글자로 보여 준다
const SWALLOWING_TAGS =
  /<(\/?)(title|textarea|style|xmp|iframe|noembed|noframes|script|plaintext)(?=[\s>/])/gi;
for (const rule of ["html_block", "html_inline"]) {
  md.renderer.rules[rule] = (tokens, index) =>
    tokens[index].content.replace(SWALLOWING_TAGS, "&lt;$1$2");
}

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

/** 맨 위 --- 사이 머리말(이름·설명 같은 문서 정보)을 떼어 작은 표로 만든다. */
function frontMatterTable(source) {
  const rows = [];
  // 문서의 0번 줄은 머리말을 여는 --- 이다
  source.split(/\r?\n/).forEach((line, index) => {
    const pair = line.match(/^([\w.-]+):\s?(.*)$/);
    if (pair) rows.push([pair[1], pair[2], index + 1, index + 2]);
    else if (rows.length && line.trim()) {
      rows.at(-1)[1] += "\n" + line.trim();
      rows.at(-1)[3] = index + 2;
    }
  });
  const cells = rows
    .map(([key, value, line, end]) => {
      const text = md.utils.escapeHtml(value.replace(/^["']|["']$/g, ""));
      const lines = `data-line="${line}" data-line-end="${end}"`;
      return `<tr ${lines}><th>${md.utils.escapeHtml(key)}</th><td>${text}</td></tr>`;
    })
    .join("");
  return `<table class="front-matter" data-line="0"><tbody>${cells}</tbody></table>`;
}

export function renderMarkdownHtml(text) {
  const match = text.match(FRONT_MATTER);
  const body = match ? text.slice(match[0].length) : text;
  const lineOffset = match ? match[0].split("\n").length - 1 : 0;
  const head = match ? frontMatterTable(match[1]) : "";
  return DOMPurify.sanitize(head + md.render(body, { lineOffset }));
}

/** 족보 창의 결과 예시용. 줄 번호 표시는 빼고 같은 규칙으로 그린다. */
export function renderSnippet(text) {
  return renderMarkdownHtml(text).replace(/ data-line(-end)?="\d+"/g, "");
}

const ALERT_TITLES = {
  NOTE: "참고",
  TIP: "팁",
  IMPORTANT: "중요",
  WARNING: "주의",
  CAUTION: "경고",
};

export const isRelative = (src) => !/^(https?:|data:|blob:)/i.test(src);

/** 그린 뒤 손질: 체크 목록, 깃허브 알림 상자, 상대 경로 이미지. 보기 화면과 인쇄가 함께 쓴다 */
export function decorateMarkdown(body, baseUrl) {
  for (const item of body.querySelectorAll("li")) {
    const first =
      item.firstChild?.nodeType === 3 ? item.firstChild : item.firstElementChild?.firstChild;
    const match = first?.nodeType === 3 && first.textContent.match(/^\[( |x|X)\]\s/);
    if (!match) continue;
    first.textContent = first.textContent.slice(match[0].length);
    first.before(el("input", { type: "checkbox", checked: match[1] !== " " }));
    item.classList.add("task");
  }

  for (const quote of body.querySelectorAll("blockquote")) {
    const first = quote.querySelector("p");
    const match = first?.textContent.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/);
    if (!match) continue;
    first.innerHTML = first.innerHTML.replace(/^\[!\w+\]\s*(<br>)?/, "");
    quote.classList.add("alert", `alert-${match[1].toLowerCase()}`);
    quote.prepend(el("div.alert-title", {}, ALERT_TITLES[match[1]]));
  }

  if (!baseUrl) return;
  for (const image of body.querySelectorAll("img[src]")) {
    const src = image.getAttribute("src");
    if (isRelative(src)) image.src = new URL(src, baseUrl).href;
  }
}

/** 다이어그램 코드를 그림으로 바꾼다. theme은 mermaid의 테마 이름 */
export async function drawMermaid(body, theme) {
  const nodes = body.querySelectorAll(".mermaid");
  if (!nodes.length) return;
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({ startOnLoad: false, theme });
  try {
    await mermaid.run({ nodes });
  } catch (error) {
    console.warn(error);
  }
}
