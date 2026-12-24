// 코단스 — 문서 보기가 그린 워드·엑셀·파워포인트·한글 문서를 인쇄용 A4 쪽으로 옮긴다. 휴대폰과 오피스가 없는 PC에서 쓴다 (2026-12-24)
import "./view.css";
import { unzipSync } from "fflate";
import { el } from "../ui.js";
import { prepareFonts, registerFonts, usedFonts } from "./fonts.js";
import { checkBytes, inspectOffice } from "./safe.js";

const PX_PER_MM = 96 / 25.4;
const A4 = [210 * PX_PER_MM, 297 * PX_PER_MM];
/** 크기가 이만큼만 다르면 같은 용지로 보고 글자 크기를 그대로 둔다 */
const SAME_SIZE = 0.01;
/** 쪽보다 조금 길면 한 장에 맞춰 줄이고, 이보다 길면 다음 용지로 이어 보낸다 */
const SHRINK_UP_TO = 1.25;
const NO_MARGIN = [0, 0, 0, 0];

/** 문서 보기가 그리지 못해 인쇄에서도 빠지는 것 */
const LOST = {
  docx: [/^word\/charts\/chart/, "차트"],
  xlsx: [/^xl\/drawings\/drawing/, "차트와 이미지"],
};

const SHEET_STYLE = `
  .sheet {
    position: relative;
    height: 100vh;
    overflow: clip;
    break-inside: avoid;
  }
  .sheet > div {
    position: absolute;
    top: 0;
    left: 0;
    transform-origin: 0 0;
  }
  .sheet + .sheet, .sheet + .flow, .flow + .sheet, .flow + .flow {
    break-before: page;
  }
  .flow > section.docx {
    display: block;
    overflow: visible;
    margin: auto;
    -webkit-box-decoration-break: clone;
    box-decoration-break: clone;
  }
  .past {
    position: absolute;
    width: 0;
    height: 0;
    overflow: clip;
    visibility: hidden;
  }
  svg {
    display: block;
    width: 100%;
    height: 100%;
  }`;

const shadow = (inner) => `<template shadowrootmode="open">${inner}</template>`;

/** 용지 한 장에 맞춰 가운데 놓은 쪽 */
function placed({ width, height }, inner) {
  const landscape = width > height;
  const [w, h] = landscape ? [...A4].reverse() : A4;
  const fit = Math.min(w / width, h / height);
  const scale = Math.abs(fit - 1) < SAME_SIZE ? 1 : fit;
  const x = Math.max(0, (w - width * scale) / 2);
  const y = Math.max(0, (h - height * scale) / 2);
  const place = `width: ${width}px; height: ${height}px; transform: translate(${x}px, ${y}px) scale(${scale})`;
  return { landscape, html: `<div class="sheet"><div style="${place}">${inner}</div></div>` };
}

/**
 * 용지 방향이 같은 쪽끼리 묶는다. 방향이 섞인 PDF는 휴대폰에서 한 번에 만들 수 없다.
 * apart는 앞쪽과 한 PDF로 만들지 않는 쪽
 */
function inRuns(pages, wrap) {
  const runs = [];
  pages.forEach(({ landscape, apart }, index) => {
    const last = runs.at(-1);
    if (last?.landscape === landscape && !apart) last.to = index + 1;
    else runs.push({ landscape, from: index, to: index + 1 });
  });
  return runs.map(({ landscape, from, to }) => ({
    landscape,
    margins: NO_MARGIN,
    html: wrap(pages.slice(from, to), pages.slice(0, from)),
  }));
}

const htmlOf = (pages) => pages.map(({ html }) => html).join("");

/* ── 형식별 ── */

async function wordRuns(host, options) {
  const { word } = await import("./word.js");
  const { pages } = await word(host, options);
  const rules = host.shadowRoot.adoptedStyleSheets.flatMap((sheet) => [...sheet.cssRules]);
  const style = rules.map((rule) => rule.cssText).join("\n") + SHEET_STYLE;
  const papers = pages.map(({ el: section, width, height }) => {
    const paperHeight = parseFloat(getComputedStyle(section).minHeight) || height;
    if (height <= paperHeight + 2) return placed({ width, height: paperHeight }, section.outerHTML);
    if (height <= paperHeight * SHRINK_UP_TO) return placed({ width, height }, section.outerHTML);
    const landscape = width > paperHeight;
    const fit = A4[landscape ? 1 : 0] / width;
    const zoom = Math.abs(fit - 1) < SAME_SIZE ? 1 : fit;
    return {
      landscape,
      html: `<div class="flow" style="zoom: ${zoom}">${section.outerHTML}</div>`,
    };
  });
  // 번호 목록은 문서 처음부터 세므로 앞쪽도 보이지 않게 함께 둔다
  const past = (before) => (before.length ? `<div class="past">${htmlOf(before)}</div>` : "");
  return inRuns(papers, (own, before) => {
    const inner = `<style>${style}</style>${past(before)}${htmlOf(own)}`;
    return `<div>${shadow(inner)}</div>`;
  });
}

/** 쪽마다 SVG 하나. 쪽끼리 겹치는 도형 이름이 섞이지 않게 따로 가둔다 */
async function drawingRuns(host, options, type) {
  const slide = type === "pptx";
  const { pages } = slide
    ? await (await import("./slides.js")).slides(host, options)
    : await (await import("./hangul.js")).hangul(host, options);
  const style = "<style>svg { display: block; width: 100%; height: 100% }</style>";
  const papers = pages.map((page) => {
    const svg = slide ? page.root : page.root.querySelector("svg");
    return placed(page, `<div style="height: 100%">${shadow(style + svg.outerHTML)}</div>`);
  });
  return inRuns(papers, (own) => `<style>${SHEET_STYLE}</style>${htmlOf(own)}`);
}

async function sheetRuns(host, options) {
  const { sheetPapers } = await import("./sheetPaper.js");
  const { style, fontNames, papers, uncomputed } = await sheetPapers(options);
  options.uncomputed = uncomputed;
  await prepareFonts(fontNames)?.catch(() => {});
  // 표에 쓰인 글꼴만 불러오도록 모양마다 한 글자씩 화면 밖에 놓아 본다
  host.attachShadow({ mode: "open" }).innerHTML =
    `<style>${style}</style><table>${papers.sample}</table>`;
  return inRuns(papers.list, (own) => `<style>${style}</style>${htmlOf(own)}`).map((run) => ({
    ...run,
    margins: papers.margins,
  }));
}

/* ── 문서 → 인쇄용 쪽 ── */

function lostParts(bytes, type) {
  if (!LOST[type]) return "";
  const [pattern, name] = LOST[type];
  let found = false;
  unzipSync(bytes, {
    filter: (file) => {
      found ||= pattern.test(file.name);
      return false;
    },
  });
  return found ? name : "";
}

/**
 * runs는 용지 방향이 같은 쪽의 묶음 { landscape, margins(mm, 위·오른쪽·아래·왼쪽), html },
 * fonts는 그 쪽에 쓰인 앱 글꼴, lost는 그리지 못해 빠진 것의 이름,
 * uncomputed는 계산값이 저장되지 않아 수식으로 보이는 칸의 수
 */
export async function drawPaper(name, bytes) {
  const type = name.split(".").at(-1).toLowerCase();
  const { signal } = new AbortController();
  const options = { bytes, signal };
  const isOffice = !type.startsWith("hwp");
  checkBytes(bytes, type);
  registerFonts();
  if (isOffice) {
    const checked = inspectOffice(bytes, type, true);
    Object.assign(options, { bytes: checked.bytes, vertical: checked.vertical });
    if (checked.nanum) await prepareFonts("나눔고딕").catch(() => {});
  }
  // 글자 너비를 재고 글꼴을 불러오려면 화면에 붙어 있어야 한다
  const host = el("div.dv-draft");
  document.body.append(host);
  try {
    const draw = { docx: wordRuns, xlsx: sheetRuns }[type] || drawingRuns;
    const runs = await draw(host, options, type);
    host.getBoundingClientRect();
    await document.fonts.ready;
    const fonts = await usedFonts(runs.map(({ html }) => html).join(""));
    const lost = isOffice ? lostParts(bytes, type) : "";
    return { runs, fonts, lost, uncomputed: options.uncomputed || 0 };
  } finally {
    host.remove();
  }
}
