// 문서 안의 이동: 이동 위치 이름, 링크와 동작, 목차. 쪽 구성이 바뀌면 남은 쪽에 맞춰 다시 잇는다
import { Name, PdfString, Ref } from "./lexer.js";

const LEAF = 64;
const latin = new TextDecoder("latin1");

const keyOf = (value) => (value instanceof PdfString ? latin.decode(value.bytes) : value.name);

export const rootOf = (file) => file.get(file.trailer.get("Root"));

/** 이름 나무(Names)나 번호 나무(Nums)를 [열쇠, 값]의 목록으로 편다 */
export function readTree(file, root, leaf) {
  const list = [];
  const seen = new Set();
  const visit = (value) => {
    const node = file.get(value);
    if (!(node instanceof Map) || seen.has(node)) return;
    seen.add(node);
    const pairs = file.get(node.get(leaf)) ?? [];
    for (let i = 0; i + 1 < pairs.length; i += 2) list.push([file.get(pairs[i]), pairs[i + 1]]);
    for (const kid of file.get(node.get("Kids")) ?? []) visit(kid);
  };
  visit(root);
  return list;
}

/** 차례대로 놓인 목록을 나무로 쓴다 */
export function writeTree(file, entries, leaf) {
  if (entries.length <= LEAF) return new Map([[leaf, entries.flat()]]);
  const kids = [];
  for (let i = 0; i < entries.length; i += LEAF) {
    const part = entries.slice(i, i + LEAF);
    const limits = [part[0][0], part.at(-1)[0]];
    kids.push(
      file.add(
        new Map([
          ["Limits", limits],
          [leaf, part.flat()],
        ]),
      ),
    );
  }
  return new Map([["Kids", kids]]);
}

export class Destinations {
  /**
   * pages는 문서의 모든 쪽, kept는 남는 쪽의 개체 번호다. explicit이면 이름으로 적은 이동
   * 위치를 쪽과 좌표로 바꾼다. 다른 문서로 옮길 때 이름이 겹치지 않게 하려는 것이다
   */
  constructor(file, { pages, kept, explicit = false }) {
    this.file = file;
    this.pages = pages;
    this.kept = kept;
    this.explicit = explicit;
  }

  get names() {
    if (!this.found) {
      const root = rootOf(this.file);
      const tree = readTree(this.file, this.file.entry(root, "Names")?.get("Dests"), "Names");
      this.found = new Map(this.file.entry(root, "Dests") ?? []);
      for (const [key, value] of tree) if (key) this.found.set(keyOf(key), value);
    }
    return this.found;
  }

  resolve(value) {
    let dest = this.file.get(value);
    if (dest instanceof Name || dest instanceof PdfString) dest = this.names.get(keyOf(dest));
    dest = this.file.get(dest);
    if (dest instanceof Map) dest = this.file.get(dest.get("D"));
    return Array.isArray(dest) ? dest : null;
  }

  pageOf(dest) {
    const [first] = dest ?? [];
    if (typeof first === "number") return this.pages[first]?.ref ?? null;
    return first instanceof Ref ? first : null;
  }

  /** 가리키는 쪽이 남으면 쓸 값을, 빠졌으면 null을 준다 */
  keep(value) {
    const dest = this.resolve(value);
    const page = this.pageOf(dest);
    if (!page) return this.explicit ? null : value;
    if (!this.kept.has(page.num)) return null;
    return this.explicit || typeof dest[0] === "number" ? [page, ...dest.slice(1)] : value;
  }

  action(value, depth = 0) {
    const dict = this.file.get(value);
    if (!(dict instanceof Map) || depth > 16) return value;
    const after = this.file.get(dict.get("Next"));
    const list = after ? [after instanceof Map ? dict.get("Next") : after].flat() : [];
    const rest = list.map((item) => this.action(item, depth + 1)).filter(Boolean);
    const moves = this.file.entry(dict, "S")?.name === "GoTo";
    const dest = moves ? this.keep(dict.get("D")) : null;
    if (moves && !dest) return rest[0] ?? null;
    const steady = rest.length === list.length && rest.every((item, i) => item === list[i]);
    if (steady && (!moves || dest === dict.get("D"))) return value;
    const next = new Map(dict);
    next.delete("SD");
    if (moves) next.set("D", dest);
    if (rest.length) next.set("Next", rest);
    else next.delete("Next");
    return next;
  }

  /** 주석·쪽·문서에 달린 이동을 남은 쪽에 맞춘다. 달라진 것이 없으면 받은 사전을 그대로 준다 */
  relinked(dict) {
    const next = new Map(dict);
    const put = (map, key, value) => (value == null ? map.delete(key) : map.set(key, value));
    if (dict.has("Dest")) put(next, "Dest", this.keep(dict.get("Dest")));
    for (const key of ["A", "PA"]) {
      if (dict.has(key)) put(next, key, this.action(dict.get(key)));
    }
    const extra = this.file.get(dict.get("AA"));
    if (extra instanceof Map) {
      const actions = new Map(extra);
      for (const [key, value] of extra) put(actions, key, this.action(value));
      if (!isSame(actions, extra)) next.set("AA", actions);
    }
    return isSame(next, dict) ? dict : next;
  }

  /* ── 목차 ── */

  outline() {
    return this.outlineItems(this.file.entry(rootOf(this.file), "Outlines"), new Set());
  }

  /** 빠진 쪽을 가리키는 항목은 제목까지 빼고, 그 하위 항목은 한 단계 올린다 */
  outlineItems(parent, seen) {
    const list = [];
    let ref = parent?.get("First");
    while (ref instanceof Ref && !seen.has(ref.num)) {
      seen.add(ref.num);
      const item = this.file.get(ref);
      if (!(item instanceof Map)) break;
      const items = this.outlineItems(item, seen);
      if (this.isLost(item) || (isHeading(item) && !items.length)) list.push(...items);
      else {
        const linked = this.relinked(item);
        const keys = ["Title", "C", "F", "A", "Dest"].filter((key) => linked.has(key));
        const values = new Map(keys.map((key) => [key, linked.get(key)]));
        const open = (this.file.get(item.get("Count")) ?? 0) > 0;
        list.push({ values, open, items, page: this.pageOf(this.outlineDest(item)) });
      }
      ref = item.get("Next");
    }
    return list;
  }

  outlineDest(item) {
    return this.resolve(item.get("Dest") ?? this.file.get(item.get("A"))?.get?.("D"));
  }

  isLost(item) {
    const linked = this.relinked(item);
    if (item.has("Dest") || item.has("A")) return !linked.has("Dest") && !linked.has("A");
    const page = this.file.get(item.get("SE"))?.get?.("Pg");
    return page instanceof Ref && !this.kept.has(page.num);
  }
}

const isSame = (a, b) => a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);

/** 이동 없이 하위 항목만 묶는 제목 */
const isHeading = (item) => item.has("First") && !item.has("Dest") && !item.has("A");

/** 끼워 넣은 문서의 목차를 그 쪽이 놓인 차례에 맞춰 넣는다 */
export function insertOutline(own, added, order) {
  const placeOf = (item) =>
    order.get(item.page?.num) ?? Math.min(...item.items.map(placeOf), Infinity);
  const start = placeOf({ items: added });
  const at = own.findIndex((item) => placeOf(item) > start && placeOf(item) < Infinity);
  if (at < 0) own.push(...added);
  else own.splice(at, 0, ...added);
}

export function writeOutline(file, items) {
  const write = (parent, list) => {
    const refs = list.map(() => file.add(null));
    let shown = refs.length;
    for (const [i, { values, open, items: inner }] of list.entries()) {
      const dict = new Map(values).set("Parent", parent);
      if (i) dict.set("Prev", refs[i - 1]);
      if (refs[i + 1]) dict.set("Next", refs[i + 1]);
      if (inner.length) {
        const { first, last, count } = write(refs[i], inner);
        dict.set("First", first).set("Last", last);
        dict.set("Count", open ? count : -count);
        if (open) shown += count;
      }
      file.set(refs[i], dict);
    }
    return { first: refs[0], last: refs.at(-1), count: shown };
  };
  const root = file.add(null);
  const { first, last, count } = write(root, items);
  const dict = new Map([["Type", new Name("Outlines")]]);
  file.set(root, dict.set("First", first).set("Last", last).set("Count", count));
  return root;
}
