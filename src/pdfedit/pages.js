// 저장할 문서의 쪽 구성: 다른 문서의 쪽을 옮겨 오고, 쪽을 복제하고, 빠진 쪽에 딸린 것을 정리한다
import { FormList, isWidget } from "./forms.js";
import {
  listedResources,
  pruneStructure,
  pruneThreads,
  readLabels,
  structureKeys,
  trimResources,
  writeLabels,
} from "./leftovers.js";
import { Ref } from "./lexer.js";
import { Destinations, insertOutline, readTree, rootOf, writeOutline, writeTree } from "./links.js";
import { Stream } from "./pdffile.js";

const INHERITED = ["Resources", "MediaBox", "CropBox", "Rotate"];
/** 옮기거나 복제한 쪽에서는 원래 문서의 구조 정보와 기사 흐름을 따르지 않는다 */
const UNSHARED = ["Parent", "StructParents", "B"];

const isMap = (value) => value instanceof Map;
const notesOf = (file, page) => file.get(file.entry(page, "Annots")) ?? [];

/** 다른 문서의 개체를 옮겨 온다. 가져오지 않는 쪽을 가리키는 참조는 비운다 */
export class Importer {
  constructor(file, source, indexes = []) {
    this.file = file;
    this.source = source.openFile();
    this.pages = this.source.pages();
    this.moved = new Map();
    this.pageNumbers = new Set(this.pages.map((page) => page.ref.num));
    // 가져온 쪽끼리 잇는 링크가 살도록 쪽의 자리를 먼저 정한다
    for (const index of indexes) this.moved.set(this.pages[index].ref.num, file.add(null));
    const kept = new Set(indexes.map((index) => this.pages[index].ref.num));
    this.links = new Destinations(this.source, { pages: this.pages, kept, explicit: true });
    const left = this.pages.filter((page) => !kept.has(page.ref.num));
    this.gone = indexes.length ? listedResources(this.source, left) : new Set();
  }

  copy(value) {
    if (value instanceof Ref) {
      if (this.moved.has(value.num)) return this.moved.get(value.num);
      if (this.pageNumbers.has(value.num)) return null;
      const ref = this.file.add(null);
      this.moved.set(value.num, ref);
      this.file.set(ref, this.copy(this.source.get(value)));
      return ref;
    }
    if (Array.isArray(value)) return value.map((item) => this.copy(item));
    if (isMap(value)) return this.copyMap(value);
    if (!(value instanceof Stream)) return value;
    const data = this.source.raw(value).slice();
    const dict = this.copyMap(value.dict);
    dict.set("Length", data.length);
    return new Stream(dict, data);
  }

  copyMap(map) {
    return new Map([...map].map(([key, value]) => [key, this.copy(value)]));
  }

  page(index) {
    const page = this.pages[index];
    const { ref, inherited } = page;
    const dict = this.links.relinked(page.dict);
    const target = this.moved.get(ref.num);
    const copy = new Map();
    for (const [key, value] of dict) {
      if (key !== "Annots" && !UNSHARED.includes(key)) copy.set(key, this.copy(value));
    }
    const notes = notesOf(this.source, page.ref);
    if (notes.length)
      copy.set(
        "Annots",
        notes.map((note) => this.note(note)),
      );
    const values = {};
    for (const key of INHERITED) {
      if (inherited[key] === undefined) continue;
      const value =
        key === "Resources" ? trimResources(this.source, page, this.gone) : inherited[key];
      values[key] = this.copy(value);
      copy.set(key, values[key]);
    }
    this.file.set(target, copy);
    return { ref: target, dict: copy, inherited: values };
  }

  note(value) {
    const dict = this.source.get(value);
    if (!isMap(dict)) return null;
    const linked = new Map(this.links.relinked(dict));
    linked.delete("StructParent");
    if (!(value instanceof Ref)) return this.copyMap(linked);
    if (!this.moved.has(value.num)) this.moved.set(value.num, this.file.add(null));
    const ref = this.moved.get(value.num);
    this.file.set(ref, this.copyMap(linked));
    return ref;
  }

  get form() {
    const form = this.source.entry(rootOf(this.source), "AcroForm");
    if (!isMap(form)) return null;
    return new Map(
      ["DR", "DA", "Q", "CO"]
        .map((key) => [key, this.copy(form.get(key))])
        .filter(([, v]) => v != null),
    );
  }

  outline() {
    const move = ({ values, page, items, ...rest }) => ({
      ...rest,
      values: this.copyMap(values),
      page: page && this.moved.get(page.num),
      items: items.map(move),
    });
    return this.links.outline().map(move);
  }
}

/** 쪽을 복제한다. 주석은 한쪽을 고쳐도 다른 쪽이 바뀌지 않게 따로 만든다 */
export function duplicatePage(file, page) {
  const dict = new Map(page.dict);
  for (const key of UNSHARED) dict.delete(key);
  const ref = file.add(dict);
  const old = notesOf(file, page.ref);
  const copies = new Map([[page.ref.num, ref]]);
  for (const note of old) if (note instanceof Ref) copies.set(note.num, file.add(null));
  const swap = (value) => {
    if (value instanceof Ref) return copies.get(value.num) ?? value;
    if (Array.isArray(value)) return value.map(swap);
    if (isMap(value)) return new Map([...value].map(([key, item]) => [key, swap(item)]));
    return value;
  };
  const list = old.map((note) => {
    const from = file.get(note);
    if (!isMap(from)) return note;
    const copy = swap(from);
    copy.delete("StructParent");
    if (copy.has("AP")) copy.set("AP", copyLooks(file, copy.get("AP")));
    if (!(note instanceof Ref)) return copy;
    file.set(copies.get(note.num), copy);
    return copies.get(note.num);
  });
  if (old.length) dict.set("Annots", list);
  copies.delete(page.ref.num);
  return { ref, dict, inherited: page.inherited, copies };
}

/** 주석의 겉모습. 뷰어가 칸을 채울 때 이 스트림을 그 자리에서 고쳐 쓰므로 나눠 쓰지 않는다 */
function copyLooks(file, value) {
  const look = file.get(value);
  if (isMap(look)) {
    return new Map([...look].map(([key, item]) => [key, copyLooks(file, item)]));
  }
  if (!(look instanceof Stream)) return value;
  return file.add(new Stream(new Map(look.dict), file.raw(look).slice()));
}

/** 저장할 차례대로 쪽을 놓는다. source는 원본 순번, copies는 복제한 주석이다 */
export function placePages(file, state, sources) {
  const originals = file.pages();
  const importers = new Map();
  for (const src of new Set(state.pages.map((page) => page.src))) {
    if (src === 0) continue;
    const indexes = state.pages.filter((page) => page.src === src).map((page) => page.index);
    importers.set(src, new Importer(file, sources[src], [...new Set(indexes)]));
  }
  const made = new Map();
  const pages = state.pages.map(({ src, index }) => {
    const name = `${src} ${index}`;
    if (made.has(name)) return { ...duplicatePage(file, made.get(name)), src, index };
    const page = src === 0 ? originals[index] : importers.get(src).page(index);
    made.set(name, page);
    return { ...page, src, index };
  });
  return { originals, importers, pages };
}

export function arrangePages(file, pages) {
  const root = rootOf(file);
  const tree = root.get("Pages");
  for (const { ref, inherited } of pages) {
    const dict = new Map(file.get(ref));
    dict.set("Parent", tree);
    for (const key of INHERITED) {
      if (!dict.has(key) && inherited[key] !== undefined) dict.set(key, inherited[key]);
    }
    file.set(ref, dict);
  }
  const node = new Map(file.get(tree));
  for (const key of INHERITED) node.delete(key);
  node.set(
    "Kids",
    pages.map((page) => page.ref),
  );
  node.set("Count", pages.length);
  file.set(tree, node);
}

/**
 * 쪽 구성이 바뀐 문서의 양식·목차·링크·구조 정보를 남은 쪽에 맞춘다. 빠진 쪽과 지운 주석은
 * 비워 두어, 어디에서 가리키더라도 그 값이 파일에 남지 않게 한다
 */
export function relinkPages(file, { originals, importers, pages }) {
  const kept = new Set(pages.map((page) => page.ref.num));
  const lost = originals.filter((page) => !kept.has(page.ref.num));
  const gone = new Set(lost.map((page) => page.ref.num));
  const present = new Set(pages.flatMap(({ ref }) => notesOf(file, ref).map((note) => note?.num)));
  const notes = originals
    .flatMap((page) => file.get(page.dict.get("Annots")) ?? [])
    .filter((note) => note instanceof Ref && !present.has(note.num));
  const dropped = new Set(notes.map((note) => note.num));
  const labels = readLabels(file, originals.length);
  const links = new Destinations(file, { pages: originals, kept });
  const listed = listedResources(file, lost);
  const empty = [...lost.map((page) => page.ref), ...notes];
  const keys = structureKeys(file, empty);

  linkForms(file, { importers, pages, present }, (ref, dict) => {
    return gone.has(dict.get("P")?.num) || dropped.has(ref?.num);
  });
  if (lost.length) {
    for (const page of pages) if (page.src === 0) relinkPage(file, page, links, listed);
    relinkRoot(file, links);
  }
  const outline = lost.length || importers.size ? links.outline() : null;
  for (const ref of empty) file.set(ref, null);
  if (lost.length) {
    pruneStructure(file, gone, keys);
    pruneThreads(file, gone);
  }
  if (outline) setOutline(file, outline, { importers, pages });
  if (!labels) return;
  const plain = (i) => ({ style: "D", prefix: "", number: i + 1 });
  const named = pages.map(({ src, index }, i) => (src === 0 ? labels[index] : plain(i)));
  writeLabels(file, named);
}

/** 원본에서 지운 주석만 있을 때. 양식 목록에 남은 칸의 값까지 지운다 */
export function dropNotes(file, pages, isEdited) {
  const removed = pages.filter(isEdited).flatMap((page) => {
    const now = new Set(notesOf(file, page.ref).map((note) => note?.num));
    const old = file.get(page.dict.get("Annots")) ?? [];
    return old.filter((note) => note instanceof Ref && !now.has(note.num));
  });
  if (!removed.some((note) => isWidget(file, note))) return;
  const gone = new Set(removed.map((note) => note.num));
  const form = new FormList(file);
  form.prune((ref) => gone.has(ref?.num));
  form.write();
}

function linkForms(file, { importers, pages, present }, isLost) {
  const form = new FormList(file);
  const isShown = (ref) => present.has(ref.num) && isWidget(file, ref);
  const copied = pages
    .filter((page) => page.copies)
    .map(({ copies }) => new Map([...copies].filter(([, ref]) => isShown(ref))))
    .filter((copies) => copies.size)
    .map((copies) => form.copyFields(copies));
  form.prune(isLost);
  for (const [src, importer] of importers) {
    const own = pages.filter((page) => page.src === src && !page.copies);
    const widgets = own
      .flatMap((page) => notesOf(file, page.ref))
      .filter((ref) => ref && isShown(ref));
    if (widgets.length) form.addImported(widgets, importer.form);
  }
  for (const copy of copied) form.register(copy);
  form.write();
}

/** 쪽의 동작과 링크를 잇고, 빠진 쪽의 그림을 자원 목록에서 뺀다 */
function relinkPage(file, { ref, inherited }, links, listed) {
  const page = file.get(ref);
  const dict = new Map(links.relinked(page));
  const list = notesOf(file, ref);
  if (list.length) {
    const linked = list.map((note) => {
      const old = file.get(note);
      const next = isMap(old) ? links.relinked(old) : old;
      if (next === old) return note;
      if (!(note instanceof Ref)) return next;
      file.set(note, next);
      return note;
    });
    dict.set("Annots", linked);
  }
  const Resources = page.get("Resources") ?? inherited.Resources;
  const trimmed = trimResources(file, { dict: page, inherited: { Resources } }, listed);
  if (trimmed !== undefined) dict.set("Resources", trimmed);
  file.set(ref, dict);
}

/** 문서를 열 때의 동작과 이동 위치 이름 */
function relinkRoot(file, links) {
  const root = new Map(links.relinked(rootOf(file)));
  if (root.has("OpenAction")) {
    const value = root.get("OpenAction");
    const isAction = isMap(file.get(value));
    const next = isAction ? links.action(value) : links.keep(value);
    if (next == null) root.delete("OpenAction");
    else root.set("OpenAction", next);
  }
  const stays = ([, value]) => links.keep(value) != null;
  const byName = file.get(root.get("Dests"));
  if (isMap(byName)) root.set("Dests", new Map([...byName].filter(stays)));
  const names = file.get(root.get("Names"));
  if (isMap(names) && names.has("Dests")) {
    const left = readTree(file, names.get("Dests"), "Names").filter(stays);
    root.set("Names", new Map(names).set("Dests", file.add(writeTree(file, left, "Names"))));
  }
  file.set(file.trailer.get("Root"), root);
}

function setOutline(file, items, { importers, pages }) {
  const order = new Map(pages.map((page, i) => [page.ref.num, i]));
  for (const importer of importers.values()) {
    const added = importer.outline();
    if (added.length) insertOutline(items, added, order);
  }
  const root = new Map(rootOf(file));
  if (items.length) root.set("Outlines", writeOutline(file, items));
  else {
    root.delete("Outlines");
    if (file.entry(root, "PageMode")?.name === "UseOutlines") root.delete("PageMode");
  }
  file.set(file.trailer.get("Root"), root);
}
