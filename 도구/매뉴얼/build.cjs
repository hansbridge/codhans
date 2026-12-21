// 코단스 사용 매뉴얼 — MD판에서 목차를 채우고 같은 내용의 HTML판(그림 base64·왼쪽 목차)을 만든다 (2026-12-08)
const fs = require("fs");
const path = require("path");
const ROOT = path.join(__dirname, "..", "..");
const MarkdownIt = require(path.join(ROOT, "node_modules", "markdown-it"));

const DIR = path.join(ROOT, "src", "manual");
const MD = path.join(DIR, "사용매뉴얼.md");
const HTML = path.join(DIR, "사용매뉴얼.html");
const IMG = __dirname;

// 앱 미리보기(preview.js)와 같은 규칙 — MD판 목차 링크가 앱 안에서도 그대로 맞는다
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

const md = new MarkdownIt({ html: true, linkify: false });
const plain = (inline) => inline.children.filter((t) => t.type === "text" || t.type === "code_inline").map((t) => t.content).join("");

/* ── 1. MD판 목차 채우기 ── */
let source = fs.readFileSync(MD, "utf8");
const headings = [];
{
  const used = new Map();
  const tokens = md.parse(source, {});
  tokens.forEach((token, index) => {
    if (token.type !== "heading_open") return;
    const inline = tokens[index + 1];
    const text = inline.content;
    headings.push({ level: Number(token.tag[1]), text, id: slugify(text, used) });
  });
}
const tocItems = headings.filter((h) => h.level === 2 && h.text !== "목차");
const tocMd = tocItems.map((h) => `- [${h.text}](#${h.id})`).join("\n");
source = source.replace(/<!-- 목차 시작 -->[\s\S]*?<!-- 목차 끝 -->/, `<!-- 목차 시작 -->\n${tocMd}\n<!-- 목차 끝 -->`);
fs.writeFileSync(MD, source);

/* ── 2. HTML 본문 ── */
md.core.ruler.push("ids", (state) => {
  const used = new Map();
  state.tokens.forEach((token, index) => {
    if (token.type === "heading_open") token.attrSet("id", slugify(state.tokens[index + 1].content, used));
  });
});
let body = md.render(source.replace(/^<!--[^\n]*-->\n/, ""));

// 장 번호는 따로 감싸 색으로 구분
body = body.replace(/<h2 id="([^"]+)">(\d+)\. /g, '<h2 id="$1"><span class="num">$2.</span> ');

// 본문 목차: 넓은 화면에서는 왼쪽 목차가 대신한다
body = body.replace(
  /<h2 id="목차">목차<\/h2>\s*<!-- 목차 시작 -->\s*([\s\S]*?)<!-- 목차 끝 -->/,
  (_, list) => `<nav class="toc-inline" aria-label="목차"><h2 id="목차">목차</h2>${list.replace(/^<ul>/, "<ol>").replace(/<\/ul>\s*$/, "</ol>").replace(/>\d+\. /g, ">")}</nav>`,
);

// 그림 자리: <!-- 그림: 파일 | 설명 -->
body = body.replace(/<!-- 그림: ([^|]+?) \| (.+?) -->/g, (_, file, caption) => {
  const data = fs.readFileSync(path.join(IMG, file.trim())).toString("base64");
  return `<figure><img src="data:image/jpeg;base64,${data}" alt="${caption}" loading="lazy"><figcaption>${caption}</figcaption></figure>`;
});

/* ── 3. 왼쪽 목차 ── */
const side = [];
let open = false;
for (const h of headings) {
  if (h.level === 2 && h.text !== "목차") {
    if (open) side.push("</ol></li>");
    const label = h.text.replace(/^(\d+)\. /, '<span class="num">$1.</span> ');
    side.push(`<li><a href="#${h.id}">${label}</a><ol>`);
    open = true;
  } else if (h.level === 3 && open) {
    side.push(`<li><a href="#${h.id}">${md.renderInline(h.text)}</a></li>`);
  }
}
if (open) side.push("</ol></li>");

const css = fs.readFileSync(path.join(__dirname, "style.css"), "utf8");
const script = fs.readFileSync(path.join(__dirname, "spy.js"), "utf8");

const html = `<!-- 코단스 사용 매뉴얼 (2026-12-08) — 코단스 C.0.91.1(내부 0.91.1) 기준. 내용은 사용매뉴얼.md와 같다 -->
<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>코단스 사용 매뉴얼</title>
<style>
${css}</style>
</head>
<body>
<aside class="toc-side" aria-label="목차">
<a class="toc-title" href="#코단스-사용-매뉴얼">코단스<br><span>사용 매뉴얼</span></a>
<ol>
${side.join("\n")}
</ol>
</aside>
<main>
${body}</main>
<script>
${script}</script>
</body>
</html>
`;
fs.writeFileSync(HTML, html);
console.log("headings", headings.length, "toc", tocItems.length, "html bytes", Buffer.byteLength(html));
