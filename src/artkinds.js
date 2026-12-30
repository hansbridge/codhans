// 코단스 — 대화 속 시각 자료(HTML·SVG·Mermaid·문서·PDF): 종류 알아보기, 앱과 분리된 틀에서 그리기, 버전 견주기 (2026-12-30)
import { api } from "./api.js";
import { drawMermaid } from "./markdown.js";
import { el } from "./ui.js";

const KINDS = {
  html: "html",
  htm: "html",
  svg: "svg",
  mermaid: "mermaid",
  mmd: "mermaid",
  markdown: "md",
  md: "md",
  pdf: "pdf",
};
export const KIND_NAMES = {
  html: "HTML",
  svg: "SVG",
  mermaid: "Mermaid",
  md: "문서",
  pdf: "PDF",
};

/** 코드 블록이나 파일이 그려 볼 수 있는 것이면 그 종류 */
export function kindOf({ id, extension }, source = "") {
  const kind = KINDS[id] || KINDS[extension] || "";
  return kind || (/^\s*<svg[\s>]/i.test(source) ? "svg" : "");
}

export const kindOfPath = (path) => KINDS[path.split(".").pop().toLowerCase()] || "";

/** 같은 자료의 새 버전인지 알아볼 이름: 파일 이름 → 문서 제목 → 종류 */
export function titleIn(kind, source, name = "") {
  if (name) return name;
  const found = {
    html: () => source.match(/<title[^>]*>([^<]+)/i)?.[1],
    svg: () => source.match(/<title[^>]*>([^<]+)/i)?.[1],
    md: () => source.match(/^#{1,3} +(.+)$/m)?.[1],
    mermaid: () => source.match(/^\s*title:? +(.+)$/m)?.[1],
  }[kind]?.();
  return (found || "").trim();
}

/* ── 격리한 HTML ── */

/**
 * 안쪽 틀: 스크립트는 돌지만 앱·저장소·파일에 닿지 못한다(allow-same-origin 없음).
 * 막힌 상태에서는 문서 안에 든 것만 쓰고, 허용하면 웹(https)에서 가져온다
 */
const policy = (open) => {
  const web = open ? " https:" : "";
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' 'unsafe-eval' blob:${web}`,
    `style-src 'unsafe-inline'${web}`,
    `img-src data: blob:${web}`,
    `font-src data:${web}`,
    `media-src data: blob:${web}`,
    `connect-src ${open ? "https:" : "'none'"}`,
    `frame-src ${open ? "https:" : "'none'"}`,
    "form-action 'none'",
    "base-uri 'none'",
    ...(open ? [] : ["webrtc 'block'"]),
  ].join("; ");
};

const meta = (content) => `<meta http-equiv="Content-Security-Policy" content="${content}">`;
const attribute = (text) => text.replaceAll("&", "&amp;").replaceAll('"', "&quot;");

/** 링크를 누르면 막힌 이동 때문에 화면이 비어 버린다. 문서 안의 이동(#)만 둔다 */
const STAY = `<script>addEventListener("click",(event)=>{const link=event.target.closest?.("a[href]");if(link&&!link.getAttribute("href").startsWith("#"))event.preventDefault()},true)</script>`;

/** 바깥 틀은 안쪽 틀이 다른 주소로 옮겨 가는 것을 막는다. 화면 이동은 안쪽 정책만으로는 막히지 않는다 */
function sealed(source, open) {
  const stay = open ? "" : STAY;
  const inner = `<!doctype html>${meta(policy(open))}<meta charset="utf-8">${stay}${source.replace(/^\s*<!doctype[^>]*>/i, "")}`;
  return [
    "<!doctype html>",
    meta(`frame-src ${open ? "https:" : "'none'"}`),
    "<style>html,body,iframe{margin:0;width:100%;height:100%;border:0;overflow:hidden}</style>",
    `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${attribute(inner)}"></iframe>`,
  ].join("");
}

const frame = (attributes) =>
  el("iframe.art-frame", { referrerPolicy: "no-referrer", title: "미리보기", ...attributes });

function htmlView(source, { open, path }) {
  const node = frame({});
  node.setAttribute("sandbox", "allow-scripts");
  // 허용한 파일은 옆에 있는 그림·스타일까지 읽도록 미리보기 서버로 연다
  if (open && path) api.previewUrl(path).then((url) => (node.src = url));
  else node.srcdoc = sealed(source, open);
  return node;
}

/* ── 종류별로 그리기 ── */

const isDark = () => document.documentElement.dataset.theme !== "light";

/** 그림 태그로 넣으면 SVG 안의 스크립트와 바깥 주소는 움직이지 않는다 */
function svgView(source) {
  const named = /xmlns=/.test(source)
    ? source
    : source.replace(/<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  const url = URL.createObjectURL(new Blob([named], { type: "image/svg+xml" }));
  const image = el("img.art-image", { alt: "SVG 미리보기" });
  image.onload = () => URL.revokeObjectURL(url);
  image.onerror = () => image.replaceWith(broken("SVG를 그리지 못했어요 — 「코드」로 확인하세요"));
  image.src = url;
  return image;
}

const broken = (text) => el("p.art-broken", {}, text);

function mermaidView(source) {
  const node = el("div.art-mermaid", {}, el("div.mermaid", {}, source));
  const draw = async () => {
    await drawMermaid(node, isDark() ? "dark" : "default");
    if (!node.querySelector("svg") || node.querySelector(".error-icon")) {
      node.replaceChildren(broken("다이어그램 문법을 읽지 못했어요 — 「코드」로 확인하세요"));
    }
  };
  // 화면에 붙은 뒤에 그려야 글자 너비가 맞는다
  requestAnimationFrame(draw);
  return node;
}

function pdfView(path) {
  const node = frame({});
  api.previewUrl(path).then((url) => (node.src = url));
  return node;
}

/** options: { open 외부 자료 허용, path 파일이면 그 경로, text(source) 문서를 그리는 일 } */
export function drawArt(kind, source, options = {}) {
  if (kind === "html") return htmlView(source, options);
  if (kind === "svg") return svgView(source);
  if (kind === "mermaid") return mermaidView(source);
  if (kind === "pdf") return pdfView(options.path);
  return el("div.art-doc", {}, options.text(source));
}

/* ── 버전 견주기 ── */

const DIFF_LIMIT = 4_000_000;
const SAME_AROUND = 3;

/** 두 글을 줄 단위로 견준다: [{ mark: " " | "-" | "+", text }] */
export function lineDiff(before, after) {
  const old = before.split("\n");
  const now = after.split("\n");
  let head = 0;
  while (head < old.length && head < now.length && old[head] === now[head]) head++;
  let tail = 0;
  const room = Math.min(old.length, now.length) - head;
  while (tail < room && old.at(-1 - tail) === now.at(-1 - tail)) tail++;
  const left = old.slice(head, old.length - tail);
  const right = now.slice(head, now.length - tail);
  const same = (text) => ({ mark: " ", text });
  const removed = (text) => ({ mark: "-", text });
  const added = (text) => ({ mark: "+", text });
  const middle = [];

  if (left.length * right.length > DIFF_LIMIT) {
    middle.push(...left.map(removed), ...right.map(added));
  } else {
    const width = right.length + 1;
    const longest = new Uint32Array((left.length + 1) * width);
    for (let i = left.length - 1; i >= 0; i--) {
      for (let j = right.length - 1; j >= 0; j--) {
        longest[i * width + j] =
          left[i] === right[j]
            ? longest[(i + 1) * width + j + 1] + 1
            : Math.max(longest[(i + 1) * width + j], longest[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < left.length || j < right.length) {
      if (i < left.length && j < right.length && left[i] === right[j]) {
        middle.push(same(left[i++]));
        j++;
      } else if (
        j === right.length ||
        (i < left.length && longest[(i + 1) * width + j] >= longest[i * width + j + 1])
      ) {
        middle.push(removed(left[i++]));
      } else {
        middle.push(added(right[j++]));
      }
    }
  }
  return [...old.slice(0, head).map(same), ...middle, ...old.slice(old.length - tail).map(same)];
}

/** 바뀐 줄과 그 앞뒤만 남기고, 같은 줄이 길면 { skipped: 줄 수 }로 접는다 */
export function foldSame(lines) {
  const near = new Uint8Array(lines.length);
  lines.forEach(({ mark }, index) => {
    if (mark === " ") return;
    near.fill(1, Math.max(0, index - SAME_AROUND), index + SAME_AROUND + 1);
  });
  const folded = [];
  lines.forEach((line, index) => {
    if (near[index]) folded.push(line);
    else if (folded.at(-1)?.skipped) folded.at(-1).skipped++;
    else folded.push({ skipped: 1 });
  });
  return folded;
}
