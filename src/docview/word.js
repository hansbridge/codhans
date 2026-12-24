import { parseAsync, renderDocument } from "docx-preview";

const options = {
  inWrapper: false,
  ignoreLastRenderedPageBreak: false,
  renderAltChunks: false,
  ignoreFonts: true,
  useBase64URL: true,
  keepOrigin: true,
};

const wordml = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const attr = (node, name = "val") => node?.getAttributeNS(wordml, name);
const imageData = /^data:image\/(?:png|jpeg|gif|webp|bmp|svg\+xml);base64,/i;

// 문서에 저장된 필드 결과만 표시한다. 필드 명령과 링크는 실행하지 않는다.
function prepareParts(doc) {
  const loadImage = doc.loadDocumentImage.bind(doc);
  doc.loadDocumentImage = async (...args) => {
    const image = await loadImage(...args);
    return imageData.test(image) ? image : "data:,";
  };
  for (const part of doc.parts) {
    const xml = part._xmlDocument;
    if (!xml || !(part.body || part.rootElement || part.notes)) continue;
    const fields = xml.getElementsByTagNameNS(wordml, "fldSimple");
    if (!fields.length) continue;
    for (const field of [...fields]) field.replaceWith(...field.childNodes);
    part.parseXml(xml.documentElement);
  }
  const blocks = doc.documentPart.body.children;
  for (const [i, p] of blocks.entries()) {
    if (p.type !== "paragraph") continue;
    p.cssStyle ??= {};
    if (p.outlineLevel < 9) p.className = (p.className || "") + " docx-heading";
    if (p.lineSpacing?.line && !p.lineSpacing.lineRule) {
      p.cssStyle["line-height"] = String(p.lineSpacing.line / 240);
      delete p.cssStyle["min-height"];
    }
    // 문단 맨 앞에서 저장된 쪽 경계는 앞쪽에 빈 문단을 남기지 않는다.
    const runs = p.children.find((run) => run.type === "run")?.children;
    if (runs?.[0]?.break === "lastRenderedPageBreak") {
      runs.shift();
      p.pageBreakBefore = i > 0;
    }
  }
  breakSections(blocks, doc.documentPart.body.props);
}

// 구역이 바뀌는 자리에서 쪽을 나눈다. 「이어서」로 정한 구역만 같은 쪽에 잇는다.
function breakSections(blocks, lastSection) {
  const ends = [...blocks.entries()].filter(([, block]) => block.sectionProps);
  ends.forEach(([at, end], order) => {
    const next = ends[order + 1]?.[1].sectionProps ?? lastSection;
    if (next?.type === "continuous" || blocks[at + 1]?.pageBreakBefore) return;
    end.children.push({ type: "run", children: [{ type: "break", break: "page" }] });
  });
}

// docx-preview에서 생략하는 제목 자간과 웹 문단의 자동 여백을 복원한다.
function prepareStyles(doc) {
  const styles = doc.stylesPart?.styles ?? [];
  const xml = doc.stylesPart?._xmlDocument;
  const definitions = new Map(styles.map((style) => [style.id, style]));
  for (const element of xml?.getElementsByTagNameNS(wordml, "style") ?? []) {
    const style = definitions.get(attr(element, "styleId"));
    if (!style) continue;
    // 연결된 글자 스타일은 별도로 지정할 때만 쓴다. 제목 자체의 크기가 우선이다.
    if (style.target === "p" || style.target === "span") style.linked = null;
    const run = style.styles.find((item) => item.target === "span")?.values;
    const space = attr(element.querySelector(":scope > rPr > spacing"));
    if (run && space && Number.isFinite(+space)) run["letter-spacing"] = `${space / 20}pt`;
    const para = style.styles.find((item) => item.target === "p")?.values;
    if (!para) continue;
    if (run?.["font-size"]) para["font-size"] = run["font-size"];
    const spacing = element.querySelector(":scope > pPr > spacing");
    if (/^(1|true)$/.test(attr(spacing, "beforeAutospacing"))) para["margin-top"] = "1em";
    if (/^(1|true)$/.test(attr(spacing, "afterAutospacing"))) para["margin-bottom"] = "1em";
  }
  return styles;
}

function normalizeStyle(style, natural) {
  for (const key of [...style]) {
    // 번호 뒤의 탭(\9)은 목록 번호에 늘 붙는 안전한 글자다
    const value = style.getPropertyValue(key).replace(/\\9 ?/g, "");
    if (/url\(|image-set\(|expression\(|-webkit-image\(|\\|\/\*/i.test(value)) {
      style.removeProperty(key);
    }
  }
  if (style.position === "fixed" || style.position === "sticky") style.position = "static";
  const line = style.lineHeight;
  if (/^[\d.]+$/.test(line)) style.lineHeight = String(+line * natural);
  const minimum = /^calc\(100% \+ ([\d.]+pt)\)$/.exec(line);
  if (minimum) style.lineHeight = `max(${natural}em, ${minimum[1]})`;
}

// 먼저 분리된 스타일시트로 해석한다. 문서가 지정한 외부 자원과 앱 대상 규칙은 버린다.
function pageStyles(nodes, natural) {
  const sheet = new CSSStyleSheet();
  const rules = [];
  for (const node of nodes) {
    if (node.nodeName !== "STYLE") continue;
    sheet.replaceSync(node.textContent);
    for (const rule of sheet.cssRules) {
      if (!(rule instanceof CSSStyleRule)) continue;
      const selector = rule.selectorText;
      if (/:host|::slotted|\\/i.test(selector)) continue;
      normalizeStyle(rule.style, natural);
      if (selector === ":root") {
        for (const key of [...rule.style]) {
          if (!key.startsWith("--docx-") && key !== "counter-reset") rule.style.removeProperty(key);
        }
      }
      rules.push(`${selector === ":root" ? ":host" : selector}{${rule.style.cssText}}`);
    }
  }
  sheet.replaceSync(
    rules.join("\n") +
      `
    section.docx {
      flex: none;
      background: white;
      width: 210mm;
      min-height: 297mm;
      font: 11pt/${natural} "맑은 고딕", "Noto Sans KR", sans-serif;
      text-autospace: normal;
      user-select: text;
      -webkit-user-select: text;
    }
    section.docx article { display: flow-root }
    section.docx article > p:first-child { margin-top: 0 }
    section.docx article > p:last-child { margin-bottom: 0 }
    section.docx p[data-circle]::before { content: none }
    section.docx img { max-width: 100% }
    section.docx > ol { border-top: 1px solid; padding-top: .5em; font-size: .85em }
  `,
  );
  return sheet;
}

function normalizePage(section, natural) {
  section.lang = "ko";
  for (const link of section.querySelectorAll("a")) link.removeAttribute("href");
  for (const img of section.querySelectorAll('img[src="data:,"]')) {
    img.removeAttribute("src");
    img.alt = "외부 또는 누락된 그림";
  }
  for (const element of section.querySelectorAll("[style]")) normalizeStyle(element.style, natural);
  for (const image of section.querySelectorAll("svg image")) {
    if (!imageData.test(image.getAttribute("href"))) image.removeAttribute("href");
  }
  for (const graphic of section.querySelectorAll("svg [fill], svg [stroke]")) {
    for (const property of ["fill", "stroke"]) {
      if (/url|\\|\/\*/i.test(graphic.getAttribute(property))) graphic.removeAttribute(property);
    }
  }
}

function circledNumber(value) {
  if (value === 0) return "⓪";
  if (value >= 1 && value <= 20) return String.fromCodePoint(0x245f + value);
  if (value >= 21 && value <= 35) return String.fromCodePoint(0x323c + value);
  if (value >= 36 && value <= 50) return String.fromCodePoint(0x328d + value);
  return String(value);
}

function restoreNumbers(root, doc) {
  const levels = new Map();
  for (const num of doc.numberingPart?.domNumberings ?? []) {
    if (!/^(decimalEnclosedCircle|decimalEnclosedCircleChinese)$/.test(num.format)) continue;
    const key = `docx-num-${num.id}-${num.level}`;
    levels.set(key, { ...num, value: num.start });
  }
  if (!levels.size) return;
  for (const p of root.querySelectorAll("p")) {
    const key = [...p.classList].find((name) => name.startsWith("docx-num-"));
    if (!key) continue;
    for (const num of levels.values()) {
      if (key === `docx-num-${num.id}-${num.level - 1}`) num.value = num.start;
    }
    const num = levels.get(key);
    if (!num) continue;
    p.dataset.circle = "";
    const marker = circledNumber(num.value++);
    p.prepend(
      (num.levelText || "%1").replace(/%\d+/g, marker) + (num.suff === "nothing" ? "" : " "),
    );
  }
}

function headings(sections, styles) {
  const names = new Set(
    styles
      .filter(
        (style) =>
          style.paragraphProps?.outlineLevel < 9 || /^(heading|제목)\s*[1-9]$/i.test(style.name),
      )
      .map((style) => style.cssName),
  );
  names.add("docx-heading");
  const outline = [];
  sections.forEach((section, page) => {
    for (const p of section.querySelectorAll("article p")) {
      if (![...p.classList].some((name) => names.has(name))) continue;
      const title = p.textContent.trim();
      if (title) outline.push({ title, page });
    }
  });
  return outline;
}

// 쪽 경계가 없는 긴 문서는 한 번 실측한 뒤 문단 또는 병합이 끝나는 행에서 나눈다.
function splitPages(section) {
  const css = getComputedStyle(section);
  const pageHeight = parseFloat(css.minHeight);
  const article = section.querySelector(":scope > article:only-of-type");
  if (!article || section.offsetHeight <= pageHeight + 2 || +article.style.columnCount > 1) {
    return [section];
  }
  const notes = section.querySelector(":scope > ol");
  const room =
    pageHeight -
    parseFloat(css.paddingTop) -
    parseFloat(css.paddingBottom) -
    (notes?.offsetHeight ?? 0);
  if (!(room > 0)) return [section];
  const groups = [[]];
  let start = article.getBoundingClientRect().top;
  const add = (nodes, table) => {
    const bottom = nodes.at(-1).getBoundingClientRect().bottom;
    if (groups.at(-1).length && bottom - start > room) {
      groups.push([]);
      start = nodes[0].getBoundingClientRect().top;
    }
    groups.at(-1).push({ nodes, table });
  };
  for (const block of article.children) {
    if (!block.rows?.length) {
      add([block]);
      continue;
    }
    const rows = [...block.rows];
    let first = 0;
    let last = 0;
    rows.forEach((row, index) => {
      for (const cell of row.cells) last = Math.max(last, index + cell.rowSpan - 1);
      if (index >= last || index === rows.length - 1) {
        add(rows.slice(first, index + 1), block);
        first = index + 1;
      }
    });
  }
  if (groups.length === 1) return [section];
  let nextNote = 0;
  const parts = groups.map((blocks, index) => {
    const page = section.cloneNode(false);
    const body = article.cloneNode(false);
    const tables = new Map();
    for (const { nodes, table } of blocks) {
      if (table && !tables.has(table)) {
        const copy = table.cloneNode(false);
        const columns = table.querySelector(":scope > colgroup");
        if (columns) copy.append(columns.cloneNode(true));
        tables.set(table, copy);
        body.append(copy);
      }
      const target = tables.get(table) ?? body;
      target.append(...nodes);
    }
    for (const child of [...section.children]) {
      if (child === notes && notes.dataset.footnotes) {
        const count = body.querySelectorAll(".docx-note").length;
        if (!count) continue;
        const list = notes.cloneNode(false);
        list.start = nextNote + 1;
        for (let i = 0; i < count && notes.children[nextNote]; i++) {
          list.append(notes.children[nextNote++].cloneNode(true));
        }
        page.append(list);
      } else if (child === article) page.append(body);
      else if (child.tagName !== "OL" || index === groups.length - 1) {
        page.append(child.cloneNode(true));
      }
    }
    return page;
  });
  section.replaceWith(...parts);
  return parts;
}

function markNotes(node) {
  if (node.type === "run" && node.children.some((child) => child.type === "footnoteReference")) {
    node.className = (node.className || "") + " docx-note";
  }
  for (const child of node.children ?? []) markNotes(child);
}

// 다른 탭에 가려진 동안에는 쪽 크기가 0으로 재어진다. 그 탭을 볼 때까지 기다린다.
function shown(host) {
  return new Promise((resolve) => {
    const observer = new ResizeObserver(() => {
      if (!host.getClientRects().length) return;
      observer.disconnect();
      resolve();
    });
    observer.observe(host);
  });
}

export async function word(host, { bytes, signal }) {
  const doc = await parseAsync(bytes, options);
  signal.throwIfAborted();
  prepareParts(doc);
  const styles = prepareStyles(doc);
  if (doc.footnotesPart) markNotes(doc.documentPart.body);
  const nodes = await renderDocument(doc, options);
  signal.throwIfAborted();
  const root = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  const sections = nodes.filter((node) => node.nodeName === "SECTION");
  if (!sections.length) throw new Error("워드 본문을 찾을 수 없습니다.");
  // 한글 웹 문단을 워드에서 가져온 문서는 동아시아 레이아웃의 추가 행간을 반영한다.
  const eastAsian = doc.settingsPart?._xmlDocument?.querySelector("compat > useFELayout");
  const webSpacing = styles.some((style) =>
    style.styles.some((s) => s.values["margin-top"] === "1em"),
  );
  const natural = eastAsian && webSpacing ? 1.33 * 1.2 : 1.33;
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, pageStyles(nodes, natural)];
  for (const section of sections) {
    normalizePage(section, natural);
    const notes = section.querySelector(":scope > ol");
    const refs = section.querySelectorAll("article .docx-note");
    if (refs.length && refs.length === notes?.children.length) notes.dataset.footnotes = "1";
  }
  root.append(...sections);
  restoreNumbers(root, doc);
  await shown(host);
  await document.fonts.ready;
  await shown(host);
  signal.throwIfAborted();
  const sheets = sections.flatMap(splitPages);
  const pages = sheets.map((el) => ({
    el,
    root: el,
    width: el.offsetWidth,
    height: el.offsetHeight,
  }));
  return { pages, outline: headings(sheets, styles) };
}
