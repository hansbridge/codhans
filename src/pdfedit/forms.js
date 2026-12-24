// 양식: 남은 쪽의 입력 칸만 양식 목록에 두고, 복제하거나 끼워 넣은 쪽의 칸을 목록에 잇는다
import { rootOf } from "./links.js";
import { Name, PdfString, Ref } from "./lexer.js";
import { pdfText, textOf } from "./notes.js";
import { Stream } from "./pdffile.js";

const latin = new TextDecoder("latin1");
const isMap = (value) => value instanceof Map;

export const isWidget = (file, dict) => file.entry(dict, "Subtype")?.name === "Widget";

/** 칸에서 맨 위 항목까지. 앞이 칸이다 */
export function fieldChain(file, ref) {
  const chain = [];
  const seen = new Set();
  let at = ref;
  while (at instanceof Ref && !seen.has(at.num) && isMap(file.get(at))) {
    seen.add(at.num);
    chain.push(at);
    at = file.get(at).get("Parent");
  }
  return chain;
}

/** 위 항목에서 물려받는 값까지 찾는다 */
export function fieldValue(file, chain, key) {
  for (const ref of chain) {
    const value = file.entry(ref, key);
    if (value != null) return value;
  }
  return null;
}

export const fieldName = (file, chain) =>
  chain
    .map((ref) => textOf(file.entry(ref, "T")))
    .filter(Boolean)
    .reverse()
    .join(".");

/**
 * 남길 칸이 없는 항목을 뺀다. 뺀 항목은 비워 두어, 계산 차례나 구조 정보가 가리켜도 값이
 * 파일에 남지 않게 한다. 남길 것이 있으면 true다
 */
function pruneField(file, ref, isKept, seen = new Set()) {
  const dict = file.get(ref);
  if (!isMap(dict) || seen.has(dict)) return false;
  seen.add(dict);
  const kids = file.get(dict.get("Kids"));
  let kept;
  if (Array.isArray(kids) && kids.length) {
    const left = kids.filter((kid) => pruneField(file, kid, isKept, seen));
    kept = left.length > 0;
    if (kept && left.length < kids.length) file.set(ref, withoutKids(file, dict, kids, left));
  } else kept = isKept(ref, dict);
  if (!kept && ref instanceof Ref) file.set(ref, null);
  return kept;
}

/** 빠진 칸이 골라져 있던 선택 단추는 아무것도 고르지 않은 상태로 되돌린다 */
function withoutKids(file, dict, kids, left) {
  const next = new Map(dict).set("Kids", left);
  const labels = file.get(dict.get("Opt"));
  if (Array.isArray(labels) && labels.length === kids.length) {
    const kept = labels.filter((_, i) => left.includes(kids[i]));
    next.set("Opt", kept);
  }
  const chosen = file.get(dict.get("V"));
  if (!(chosen instanceof Name) || chosen.name === "Off") return next;
  const looks = left.map((kid) => file.entry(kid, "AS")?.name);
  const isGroup = looks.every((name) => name !== undefined);
  return isGroup && !looks.includes(chosen.name) ? next.set("V", new Name("Off")) : next;
}

export class FormList {
  constructor(file) {
    this.file = file;
    const form = file.entry(rootOf(file), "AcroForm");
    this.form = isMap(form) ? new Map(form) : null;
    this.fields = [...(file.get(this.form?.get("Fields")) ?? [])];
    this.order = [...(file.get(this.form?.get("CO")) ?? [])];
    this.had = this.fields.length > 0;
  }

  /** lost(칸의 참조와 사전)가 참인 칸을 목록에서 뺀다 */
  prune(isLost) {
    const kept = (ref, dict) => !isLost(ref, dict);
    this.fields = this.fields.filter((ref) => pruneField(this.file, ref, kept));
  }

  /**
   * 복제한 쪽의 칸을 원래 칸과 값이 이어지지 않는 새 항목으로 만든다. copies는 원래 칸의 개체
   * 번호 → 복제한 칸이다. 원래 항목을 빼기 전에 부르고, 그 뒤 register로 목록에 넣는다
   */
  copyFields(copies) {
    const { file } = this;
    const widgets = [...copies.values()];
    const made = new Map(copies);
    const roots = [];
    const copyOf = (ref) => {
      if (!made.has(ref.num)) {
        const dict = new Map(file.get(ref));
        const copy = file.add(dict);
        made.set(ref.num, copy);
        this.adopt(copy, dict, copyOf, roots);
      }
      return made.get(ref.num);
    };
    for (const ref of widgets) {
      const dict = new Map(file.get(ref));
      file.set(ref, dict);
      this.adopt(ref, dict, copyOf, roots);
    }
    for (const [number, copy] of made) {
      if (copies.has(number)) continue;
      const dict = file.get(copy);
      const kids = file.get(file.get(new Ref(number)).get("Kids")) ?? [];
      const left = kids.filter((kid) => made.has(kid?.num));
      const next = withoutKids(file, dict, kids, left);
      file.set(
        copy,
        next.set(
          "Kids",
          left.map((kid) => made.get(kid.num)),
        ),
      );
    }
    this.order.push(...this.order.map((ref) => made.get(ref?.num)).filter(Boolean));
    return { roots, widgets };
  }

  adopt(ref, dict, copyOf, roots) {
    const parent = dict.get("Parent");
    if (!(parent instanceof Ref) || !isMap(this.file.get(parent))) {
      dict.delete("Parent");
      roots.push(ref);
      return;
    }
    dict.set("Parent", copyOf(parent));
  }

  /** 다른 문서에서 가져온 쪽의 칸. form은 그 문서의 양식 설정을 옮겨 온 것이다 */
  addImported(widgets, form) {
    const { file } = this;
    const kept = new Set(widgets.map((ref) => ref.num));
    const roots = new Map();
    for (const ref of widgets) {
      const root = fieldChain(file, ref).at(-1);
      roots.set(root.num, root);
    }
    const list = [...roots.values()].filter((ref) =>
      pruneField(file, ref, ({ num }) => kept.has(num)),
    );
    this.inherit(list, widgets, form);
    this.register({ roots: list, widgets });
    const order = file.get(form?.get("CO")) ?? [];
    this.order.push(...order);
  }

  /** 양식 목록에 넣는다. 이름이 겹치면 이름을 바꾸고, 계산식에 적힌 이름도 함께 바꾼다 */
  register({ roots, widgets }) {
    const { file } = this;
    const nameOf = (ref) => textOf(file.entry(ref, "T"));
    const taken = new Set(this.fields.map(nameOf));
    const before = new Map(widgets.map((ref) => [ref.num, fieldName(file, fieldChain(file, ref))]));
    let renamed = false;
    for (const ref of roots) {
      const name = nameOf(ref);
      const next = freeName(name, taken);
      taken.add(next);
      if (!name || next === name) continue;
      renamed = true;
      file.set(ref, new Map(file.get(ref)).set("T", pdfText(next)));
    }
    this.fields.push(...roots);
    const names = new Map();
    const parts = new Map();
    for (const ref of widgets) {
      const chain = fieldChain(file, ref);
      names.set(before.get(ref.num), fieldName(file, chain));
      for (const part of chain) parts.set(part.num, part);
    }
    for (const ref of parts.values()) {
      const dict = new Map(file.get(ref));
      // 서명은 원래 문서의 바이트에 건 것이라 옮긴 쪽에서는 늘 깨진 서명으로 보인다
      if (fieldValue(file, fieldChain(file, ref), "FT")?.name === "Sig") dict.delete("V");
      if (renamed) this.renameInScripts(dict, names);
      file.set(ref, dict);
    }
  }

  renameInScripts(dict, names) {
    const { file } = this;
    const change = (value) => {
      const action = file.get(value);
      if (!isMap(action) || file.entry(action, "S")?.name !== "JavaScript") return value;
      const script = file.get(action.get("JS"));
      const bytes = script instanceof Stream ? file.decode(script) : null;
      const text = bytes ? textOf(new PdfString(bytes)) : textOf(script);
      const next = renameQuoted(text, names);
      return next === text ? value : new Map(action).set("JS", pdfText(next));
    };
    if (dict.has("A")) dict.set("A", change(dict.get("A")));
    const extra = file.get(dict.get("AA"));
    if (!isMap(extra)) return;
    dict.set("AA", new Map([...extra].map(([key, value]) => [key, change(value)])));
  }

  /** 가져온 양식의 글꼴 목록과 기본 글자 모양을 잇는다. 이름이 같은 다른 글꼴은 이름을 바꾼다 */
  inherit(roots, widgets, form) {
    const { file } = this;
    if (!this.form) {
      this.form = new Map([...(form ?? [])].filter(([key]) => ["DR", "DA", "Q"].includes(key)));
      return;
    }
    if (!form) return;
    const defaults = new Map(file.get(this.form.get("DR")) ?? []);
    const fonts = new Map(file.get(defaults.get("Font")) ?? []);
    const swapped = new Map();
    for (const [name, font] of file.get(file.entry(form, "DR")?.get("Font")) ?? []) {
      if (fonts.has(name) && !isSameFont(file, fonts.get(name), font)) {
        let next = name;
        for (let i = 2; fonts.has(next); i++) next = `${name}_${i}`;
        swapped.set(name, next);
      }
      fonts.set(swapped.get(name) ?? name, fonts.get(swapped.get(name) ?? name) ?? font);
    }
    this.form.set("DR", defaults.set("Font", fonts));
    for (const ref of roots) {
      const dict = new Map(file.get(ref));
      for (const key of ["DA", "Q"]) {
        if (!dict.has(key) && form.has(key)) dict.set(key, form.get(key));
      }
      file.set(ref, dict);
    }
    if (!swapped.size) return;
    const parts = new Map(
      widgets.flatMap((ref) => fieldChain(file, ref).map((part) => [part.num, part])),
    );
    for (const ref of parts.values()) {
      const look = file.entry(ref, "DA");
      if (!(look instanceof PdfString)) continue;
      const text = latin
        .decode(look.bytes)
        .replace(/\/([^\s/]+)(?=\s+[\d.]+\s+Tf)/, (all, name) => "/" + (swapped.get(name) ?? name));
      file.set(
        ref,
        new Map(file.get(ref)).set(
          "DA",
          new PdfString(Uint8Array.from(text, (c) => c.charCodeAt(0))),
        ),
      );
    }
  }

  write() {
    const { file, form, fields } = this;
    const root = rootOf(file);
    const at = root.get("AcroForm");
    if (!form || (this.had && !fields.length)) {
      if (at !== undefined) file.set(file.trailer.get("Root"), without(root, "AcroForm"));
      return;
    }
    form.set("Fields", fields);
    const order = this.order.filter((ref) => isMap(file.get(ref)));
    if (order.length) form.set("CO", order);
    else form.delete("CO");
    // XFA에는 양식 전체의 값이 따로 적혀 있어, 쪽을 뺀 뒤에는 맞지 않는다
    form.delete("XFA");
    if (at instanceof Ref) file.set(at, form);
    else file.set(file.trailer.get("Root"), new Map(root).set("AcroForm", form));
  }
}

function without(map, key) {
  const next = new Map(map);
  next.delete(key);
  return next;
}

function freeName(name, taken) {
  if (!taken.has(name)) return name;
  const base = name.replace(/_\d+$/, "");
  for (let i = 2; ; i++) if (!taken.has(`${base}_${i}`)) return `${base}_${i}`;
}

function isSameFont(file, a, b) {
  const [first, second] = [file.get(a), file.get(b)];
  const name = (font) => file.entry(font, "BaseFont")?.name;
  const embedded = (font) => file.entry(font, "FontDescriptor") ?? file.entry(font, "ToUnicode");
  return (
    first === second || (name(first) === name(second) && !embedded(first) && !embedded(second))
  );
}

/** 따옴표 안에 적힌 칸 이름을 바꾼다. 여러 이름을 쉼표로 이어 적은 것도 본다 */
function renameQuoted(text, names) {
  return text.replace(/(["'])((?:(?!\1)[^\\\n]|\\.)*)\1/g, (all, mark, body) => {
    const next = body.replace(/[^,]+/g, (part) => {
      const name = part.trim();
      return names.has(name) ? part.replace(name, () => names.get(name)) : part;
    });
    return mark + next + mark;
  });
}
