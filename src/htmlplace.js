// 코단스 — HTML 원문의 커서가 가리키는 태그·스타일 규칙 찾기, 보기 화면에서 고른 태그를 원문에서 찾기 (2026-12-24)
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";

const PARSE_MS = 120;
const SNIPPET_LENGTH = 40;
const PATH_LENGTH = 5;
const HIDDEN_TAGS = new Set(["head", "script", "style", "title", "meta", "link", "base", "template"]);
const OPEN_TAGS = /^(OpenTag|SelfClosingTag)$/;

const treeOf = (state, to) => ensureSyntaxTree(state, to, PARSE_MS) || syntaxTree(state);

const openTagOf = (element) =>
  element.firstChild && OPEN_TAGS.test(element.firstChild.name) ? element.firstChild : null;

/** 여는 태그의 이름과 id·class */
function describe(state, open) {
  const name = open.getChild("TagName");
  if (!name) return null;
  const info = { tag: state.sliceDoc(name.from, name.to).toLowerCase(), id: "", classes: [] };
  for (const attribute of open.getChildren("Attribute")) {
    const key = attribute.getChild("AttributeName");
    const value =
      attribute.getChild("AttributeValue") || attribute.getChild("UnquotedAttributeValue");
    if (!key || !value) continue;
    const text = state.sliceDoc(value.from, value.to).replace(/^["']|["']$/g, "");
    const keyName = state.sliceDoc(key.from, key.to).toLowerCase();
    if (keyName === "id") info.id = text;
    if (keyName === "class") info.classes = text.split(/\s+/).filter(Boolean);
  }
  return info;
}

/** 이 여는 태그가 wanted의 id·class를 모두 갖는가 */
const matches = (info, wanted) =>
  info.tag === wanted.tag &&
  (!wanted.id || info.id === wanted.id) &&
  wanted.classes.every((name) => info.classes.includes(name));

/** 태그 바로 안쪽의 첫 글. 다른 태그가 나오기 전까지만 본다 */
function leadText(state, open, end = state.doc.length) {
  const source = state.sliceDoc(open.to, Math.min(end, open.to + SNIPPET_LENGTH * 6));
  return source.split("<")[0].replace(/\s+/g, " ").trim().slice(0, SNIPPET_LENGTH);
}

function decode(text) {
  const box = document.createElement("textarea");
  box.innerHTML = text;
  return box.value.replace(/\s+/g, " ").trim();
}

const sameNames = (one, other) => [...one].sort().join(" ") === [...other].sort().join(" ");

const labelOf = ({ tag, id, classes }) =>
  tag + (id ? `#${id}` : "") + (classes.length ? `.${classes[0]}` : "");

/** 들여쓰기 자리는 그 줄의 첫 글자로, 줄 끝은 바로 앞 글자로 본다 */
function nodeAt(state, head) {
  const line = state.doc.lineAt(head);
  const indent = line.text.match(/^\s*/)[0].length;
  const position = Math.max(head, line.from + Math.min(indent, line.length));
  const atEnd = position === line.to && line.text.trim();
  return treeOf(state, position).resolveInner(position, atEnd ? -1 : 1);
}

function closest(node, test) {
  for (let item = node; item; item = item.parent) if (test(item)) return item;
  return null;
}

/** 앞에서부터 여는 태그를 차례로 준다. 스타일 안의 태그 선택자도 TagName이라 부모까지 본다 */
function eachOpenTag(state, to, visit) {
  treeOf(state, to).iterate({
    to,
    enter(node) {
      if (OPEN_TAGS.test(node.name)) visit(node.node);
    },
  });
}

/** 안쪽에 겹쳐 쓴 규칙은 바깥 규칙과 합친다 */
function selectorOf(state, rule) {
  const block = rule.getChild("Block");
  const own = state
    .sliceDoc(rule.from, block ? block.from : rule.to)
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .trim();
  const outer = closest(rule.parent, (node) => node.name === "RuleSet");
  if (!outer) return own;
  const wrapped = `:is(${selectorOf(state, outer)})`;
  return own.includes("&") ? own.replaceAll("&", wrapped) : `${wrapped} ${own}`;
}

/** 마우스를 올렸을 때 같은 상태와 앞뒤 장식은 떼고, 규칙이 걸리는 요소 자체를 찾는다 */
const withoutStates = (selector) =>
  selector
    .replace(/\s*,\s*/g, ",")
    .replace(/::?(before|after|first-line|first-letter)\b|::[\w-]+(\([^)]*\))?/g, "")
    .replace(/:(hover|active|focus-within|focus-visible|focus|visited|target)\b/g, "")
    .replace(/(^|[\s,>+~(])(?=$|[,)])/g, "$1*");

function rulePlace(state, rule) {
  const block = rule.getChild("Block");
  const label = state.sliceDoc(rule.from, block ? block.from : rule.to).replace(/\s+/g, " ").trim();
  return { kind: "rule", selector: withoutStates(selectorOf(state, rule)), label };
}

/**
 * 커서가 가리키는 것. kind: tag(본문 태그) · rule(스타일 규칙) · page(본문 전체) · hidden(화면에 안 나오는 코드)
 */
export function htmlPlace(state) {
  const node = nodeAt(state, state.selection.main.head);
  const rule = closest(node, (item) => item.name === "RuleSet");
  if (rule) return rulePlace(state, rule);

  const chain = [];
  for (let item = node; item; item = item.parent) {
    if (item.name === "Comment" || item.name === "DoctypeDecl") return { kind: "hidden" };
    const open = item.name === "Element" && openTagOf(item);
    const info = open && describe(state, open);
    if (info) chain.push({ ...info, open, element: item });
  }
  if (chain.some((item) => HIDDEN_TAGS.has(item.tag))) return { kind: "hidden" };

  const inner = chain[0];
  if (!inner || inner.tag === "body" || inner.tag === "html") return { kind: "page" };

  let nth = -1;
  // 스크립트가 끼워 넣은 요소에 순서가 밀리지 않도록 이름표(id·class)까지 같은 것끼리 센다
  eachOpenTag(state, inner.open.from, (open) => {
    const info = describe(state, open);
    if (info && matches(info, inner)) nth++;
  });
  const path = chain.filter((item) => !["html", "body"].includes(item.tag)).map(labelOf).reverse();
  const { tag, id, classes, open, element } = inner;
  const text = leadText(state, open, element.to);
  return {
    kind: "tag",
    tag,
    nth,
    id,
    classes,
    text,
    label: labelOf(inner),
    path: (path.length > PATH_LENGTH ? ["…", ...path.slice(-PATH_LENGTH)] : path).join(" › "),
  };
}

/** 보기 화면에서 고른 태그의 원문 자리. 안쪽부터 보고, 원문에 없으면 바깥 태그로 넘어간다 */
export function sourceOf(state, path) {
  const seen = new Map();
  eachOpenTag(state, state.doc.length, (open) => {
    const info = describe(state, open);
    if (!info) return;
    if (!seen.has(info.tag)) seen.set(info.tag, []);
    seen.get(info.tag).push({ ...info, open });
  });
  for (const step of path) {
    if (step.tag === "body") return null;
    const fits = (item) => step.text.startsWith(decode(leadText(state, item.open)));
    const tags = seen.get(step.tag) || [];
    const twins = tags.filter((item) => item.id === step.id && sameNames(item.classes, step.classes));
    if (twins[step.rank] && fits(twins[step.rank])) return twins[step.rank].open.from;

    // 스크립트가 class를 더 붙였으면 원문의 class만 맞춰 본다
    const near = tags
      .map((item, index) => ({ ...item, gap: Math.abs(index - step.nth) }))
      .filter((item) => (!item.id || item.id === step.id) && matches(step, item) && fits(item))
      .sort((a, b) => a.gap - b.gap);
    if (near.length) return near[0].open.from;
  }
  return null;
}
