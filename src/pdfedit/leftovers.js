// 쪽을 뺀 뒤 문서에 남는 것: 구조 정보, 기사 흐름, 쪽 번호 이름, 여러 쪽이 함께 쓰는 자원
import { Content } from "./content.js";
import { Name, Ref } from "./lexer.js";
import { readTree, rootOf, writeTree } from "./links.js";
import { pdfText, textOf } from "./notes.js";
import { Stream } from "./pdffile.js";

const isMap = (value) => value instanceof Map;

/* ── 구조 정보 ── */

/** 구조 정보에 적힌 글. 일부 쪽이 빠진 항목에서는 빠진 쪽의 글까지 담고 있을 수 있다 */
const WORDS = ["ActualText", "Alt", "E", "T"];

/** 쪽과 주석이 구조 정보의 어느 줄에 적혀 있는지 */
export function structureKeys(file, refs) {
  const keys = new Set();
  for (const ref of refs) {
    for (const key of ["StructParents", "StructParent"]) {
      const value = file.entry(ref, key);
      if (value != null) keys.add(value);
    }
  }
  return keys;
}

/** 구조 나무에서 빠진 쪽(gone)의 내용을 가리키는 가지와, 빠진 줄(keys)을 뺀다 */
export function pruneStructure(file, gone, keys) {
  const root = rootOf(file);
  const at = root.get("StructTreeRoot");
  const tree = file.get(at);
  if (!isMap(tree)) return;
  const seen = new Set();
  const isGone = (page) => page instanceof Ref && gone.has(page.num);

  /** 남길 값과, 안쪽에서 빠진 것이 있는지를 준다 */
  const visit = (value, page) => {
    if (typeof value === "number") return isGone(page) ? { cut: true } : { value };
    const dict = file.get(value);
    if (!isMap(dict) || seen.has(dict)) return { cut: true };
    const own = dict.get("Pg") ?? page;
    const type = file.entry(dict, "Type")?.name;
    if (type === "MCR") return isGone(own) ? { cut: true } : { value };
    if (type === "OBJR") {
      const lost = isGone(own) || !file.get(dict.get("Obj"));
      return lost ? { cut: true } : { value };
    }
    seen.add(dict);
    const { list, cut } = visitKids(dict, own);
    const unplaced = !own && WORDS.some((key) => dict.has(key));
    if (!list.length && (cut || isGone(own) || unplaced)) {
      if (value instanceof Ref) file.set(value, null);
      return { cut: true };
    }
    if (!cut) return { value };
    const next = new Map(dict).set("K", list);
    for (const key of WORDS) next.delete(key);
    if (isGone(dict.get("Pg"))) next.delete("Pg");
    if (!(value instanceof Ref)) return { value: next, cut };
    file.set(value, next);
    return { value, cut };
  };
  const visitKids = (dict, page) => {
    const kids = file.get(dict.get("K"));
    const list = Array.isArray(kids) ? kids : kids == null ? [] : [dict.get("K")];
    const results = list.map((kid) => visit(kid, page));
    return {
      list: results.filter((r) => r.value != null).map((r) => r.value),
      cut: results.some((r) => r.cut),
    };
  };

  const { list, cut } = visitKids(tree, null);
  if (!cut) return;
  const next = new Map(tree).set("K", list);
  const parents = readTree(file, tree.get("ParentTree"), "Nums");
  const isAlive = (value) => file.get(value) != null;
  if (parents.length) {
    const left = parents.filter(([key, value]) => !keys.has(key) && isAlive(value));
    next.set("ParentTree", file.add(writeTree(file, left, "Nums")));
  }
  const names = readTree(file, tree.get("IDTree"), "Names");
  if (names.length) {
    const left = names.filter(([, value]) => isAlive(value));
    next.set("IDTree", file.add(writeTree(file, left, "Names")));
  }
  if (at instanceof Ref) file.set(at, next);
  else file.set(file.trailer.get("Root"), new Map(root).set("StructTreeRoot", next));
}

/** 빠진 쪽에만 있는 기사 흐름을 뺀다 */
export function pruneThreads(file, gone) {
  const root = rootOf(file);
  const threads = file.get(root.get("Threads"));
  if (!Array.isArray(threads)) return;
  const stays = (thread) => {
    const seen = new Set();
    let bead = file.entry(thread, "F");
    while (isMap(bead) && !seen.has(bead)) {
      seen.add(bead);
      if (!gone.has(bead.get("P")?.num)) return true;
      bead = file.get(bead.get("N"));
    }
    return false;
  };
  file.set(file.trailer.get("Root"), new Map(root).set("Threads", threads.filter(stays)));
}

/* ── 쪽 번호 이름 ── */

/** 쪽마다 { style, prefix, number }. 이름을 정하지 않은 문서면 null */
export function readLabels(file, count) {
  const ranges = readTree(file, rootOf(file)?.get("PageLabels"), "Nums");
  if (!ranges.length) return null;
  return Array.from({ length: count }, (_, i) => {
    const [start, value] = ranges.findLast(([first]) => first <= i) ?? [0, null];
    const first = file.entry(value, "St") ?? 1;
    const style = file.entry(value, "S")?.name ?? null;
    return { style, prefix: textOf(file.entry(value, "P")), number: first + i - start };
  });
}

/** 순서가 바뀐 쪽에 원래 이름을 이어 준다 */
export function writeLabels(file, labels) {
  const entries = [];
  let last = null;
  for (const [i, label] of labels.entries()) {
    const { style, prefix, number } = label;
    const goesOn =
      last && last.style === style && last.prefix === prefix && last.number + 1 === number;
    last = label;
    if (goesOn) continue;
    const dict = new Map([["St", number]]);
    if (style) dict.set("S", new Name(style));
    if (prefix) dict.set("P", pdfText(prefix));
    entries.push([i, dict]);
  }
  const tree = file.add(writeTree(file, entries, "Nums"));
  const root = rootOf(file);
  file.set(file.trailer.get("Root"), new Map(root).set("PageLabels", tree));
}

/* ── 자원 ── */

const SHARED = ["XObject", "Properties"];

/** 쪽들이 자원 목록에 올린 그림·폼·속성의 개체 번호 */
export function listedResources(file, pages) {
  const listed = new Set();
  for (const { inherited } of pages) {
    for (const kind of SHARED) {
      const group = file.entry(inherited.Resources, kind);
      if (!isMap(group)) continue;
      for (const value of group.values()) if (value instanceof Ref) listed.add(value.num);
    }
  }
  return listed;
}

/**
 * 여러 쪽이 자원 목록 하나를 함께 쓰는 문서에서, 빠진 쪽(gone)의 그림을 남은 쪽의 목록에서
 * 뺀다. 이 쪽에서 쓰는 것은 그대로 둔다. 바꿀 것이 없으면 받은 자원을 그대로 준다
 */
export function trimResources(file, page, gone) {
  const { Resources: value } = page.inherited;
  const resources = file.get(value);
  if (!isMap(resources) || !gone.size) return value;
  let used = null;
  let next = null;
  for (const kind of SHARED) {
    const group = file.get(resources.get(kind));
    if (!isMap(group)) continue;
    if (![...group.values()].some((item) => gone.has(item?.num))) continue;
    used ??= usedNames(Content.ofPage(file, page));
    const left = [...group].filter(([name, item]) => used.has(name) || !gone.has(item?.num));
    if (left.length === group.size) continue;
    next ??= new Map(resources);
    next.set(kind, new Map(left));
  }
  return next ?? value;
}

/** 쪽과 그 안의 폼에서 부르는 자원 이름. 폼은 바깥 쪽의 자원을 쓰기도 한다 */
function usedNames(content, used = new Set(), seen = new Set()) {
  for (const { name, args } of content.operations()) {
    if (!["Do", "BDC", "DP"].includes(name)) continue;
    const target = args.at(-1);
    if (!(target instanceof Name)) continue;
    used.add(target.name);
    const form = name === "Do" && content.file.get(content.resource("XObject", target.name));
    if (!(form instanceof Stream) || seen.has(form)) continue;
    seen.add(form);
    if (content.file.entry(form, "Subtype")?.name !== "Form") continue;
    usedNames(Content.ofForm(content.file, form, content), used, seen);
  }
  return used;
}
