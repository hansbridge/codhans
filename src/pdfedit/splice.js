// 저장: 원본 내용 스트림에서 고친 개체의 자리만 바꾸고 새 글꼴·이미지를 문서에 넣는다
import { Content, KIND, Walker, cm, tm } from "./content.js";
import { formatNumber, Name, PdfString, Ref, utf16 } from "./lexer.js";
import { IDENTITY, multiply, scaleOf } from "./matrix.js";
import { Stream, compressed } from "./pdffile.js";

const encoder = new TextEncoder();
const numbers = (...list) => list.map(formatNumber).join(" ");
const dictionary = (entries) => new Map(Object.entries(entries));
const rgb = (color) => numbers(...color.slice(0, 3).map((v) => v / 255));

/* ── 자원 ── */

export class Resources {
  constructor(file, resources) {
    this.file = file;
    this.dict = new Map(resources);
    this.groups = new Map();
    this.serial = 0;
  }

  group(kind) {
    if (!this.groups.has(kind)) {
      const map = new Map(this.file.get(this.dict.get(kind)) ?? []);
      this.groups.set(kind, map);
      this.dict.set(kind, map);
    }
    return this.groups.get(kind);
  }

  name(kind, value) {
    const group = this.group(kind);
    for (const [name, item] of group) {
      if (item === value) return name;
      if (item instanceof Ref && value instanceof Ref && item.num === value.num) return name;
    }
    let name;
    do name = "CD" + ++this.serial;
    while (group.has(name));
    group.set(name, value);
    return name;
  }
}

/* ── 새 항목 쓰기 ── */

export class ItemWriter {
  constructor(assets, resources) {
    this.assets = assets;
    this.resources = resources;
  }

  /** 색의 넷째 값은 불투명도(0~255)다 */
  opacity(color, blend) {
    const alpha = (color?.[3] ?? 255) / 255;
    if (alpha >= 1 && !blend) return "";
    const state = this.assets.opacity(alpha, blend);
    return `/${this.resources.name("ExtGState", state)} gs\n`;
  }

  write(item) {
    if (item.type === "text") return this.text(item);
    if (item.type === "path") return this.path(item);
    return this.image(item);
  }

  text(item) {
    const { codeOf, value } = this.assets.fontOf(item);
    const font = this.resources.name("Font", value);
    let text = "BT\n";
    text += `/${font} ${formatNumber(item.size)} Tf 0 Tc 0 Tw 100 Tz 0 Ts\n`;
    if (item.color) text += `${rgb(item.color)} rg\n${this.opacity(item.color)}`;
    text += `${item.mode ?? 0} Tr\n`;
    if (item.outline) {
      const { color, width } = item.outline;
      text += `${formatNumber(width)} w\n`;
      if (color ?? item.color) text += `${rgb(color ?? item.color)} RG\n`;
    }
    // 앞뒤 공백 자리는 띄우기만 하고, 글자 사이는 원래 간격과 다를 때만 숫자를 넣는다
    const visible = item.glyphs.filter((g) => !g.blank);
    if (!visible.length) return "";
    const [a, b, c, d] = item.linear;
    const start = visible[0].at;
    text += tm([a, b, c, d, item.x + start * a, item.y + start * b]);
    let parts = "";
    let hex = "";
    let expected = start;
    for (const glyph of visible) {
      const gap = glyph.at - expected;
      if (Math.abs(gap) > item.size * 0.0005) {
        if (hex) parts += `<${hex}>`;
        hex = "";
        parts += formatNumber(Math.round((-gap * 1e6) / item.size) / 1000);
      }
      const { code, length } = codeOf(glyph);
      hex += code.toString(16).padStart(length * 2, "0");
      expected = glyph.at + (glyph.width / 1000) * item.size;
    }
    text += `[${parts}<${hex}>] TJ\nET\n`;
    if (!item.actual) return text;
    const actual = [...utf16(item.actual)].map((v) => v.toString(16).padStart(2, "0")).join("");
    return `/Span <</ActualText <${actual}>>> BDC\n${text}EMC\n`;
  }

  path(item) {
    let text = cm(item.matrix) + this.opacity(item.fill ?? item.stroke?.color, item.blend);
    if (item.stroke) {
      const { color, width, cap = 0, join = 0, dash } = item.stroke;
      if (color) text += `${rgb(color)} RG\n`;
      text += `${formatNumber(width)} w ${cap} J ${join} j `;
      text += dash ? `[${numbers(...dash.array)}] ${formatNumber(dash.phase)} d\n` : "[] 0 d\n";
    }
    if (item.fill) text += `${rgb(item.fill)} rg\n`;
    for (const [kind, ...points] of item.segments) text += `${numbers(...points)} ${kind}\n`;
    const paint = item.fill ? (item.stroke ? "B" : "f") : "S";
    return `${text}${paint}${item.fill && item.evenOdd ? "*" : ""}\n`;
  }

  image(item) {
    const name = this.resources.name("XObject", this.assets.image(item));
    const crop = item.crop ? cropText(item.crop) : "";
    return `${cm(item.matrix)}${crop}/${name} Do\n`;
  }
}

/** 이미지는 한 변이 1인 칸에 그려지므로 자르기 영역도 그 칸의 비율로 적는다 */
const cropText = ([x0, y0, x1, y1]) => `${numbers(x0, y0, x1 - x0, y1 - y0)} re W n\n`;

/* ── 쪽 고쳐 쓰기 ── */

/** 선 굵기는 쪽 좌표의 값이므로 그 자리의 배율로 나누어 적는다 */
function styleText(change, scale) {
  let text = "";
  if (change.fill) text += `${rgb(change.fill)} rg\n`;
  if (change.stroke) text += `${rgb(change.stroke)} RG\n`;
  if (change.strokeWidth != null) text += `${formatNumber(change.strokeWidth / scale)} w\n`;
  return text;
}

function repaint(object, paint) {
  if (!paint) return object;
  const operator = paint.fill ? (paint.stroke ? "B" : "f") : paint.stroke ? "S" : "n";
  return { ...object, body: object.body.replace(/[A-Za-z]+\*?\s*$/, operator) };
}

/** 폼 안쪽 변경을 「자식 번호 → 변경」으로 추린다 */
function nestedChanges(changes, id) {
  const inner = new Map();
  for (const [key, change] of changes) {
    if (key.startsWith(id + "/")) inner.set(key.slice(id.length + 1), change);
  }
  return inner;
}

function rewrite(file, content, changes, options) {
  const {
    resources,
    items = new Map(),
    writer,
    origin,
    unclipped,
    outer = IDENTITY,
    prefix = "",
  } = options;
  const walker = new Walker(content, (object, walk) => {
    const id = String(object.index);
    const change = changes.get(id);
    const added = items.get(id);
    const inner = object.kind === KIND.FORM ? nestedChanges(changes, id) : null;
    if (!change && !added && !inner?.size) return undefined;
    let target = { ...object, outer };
    if (inner?.size) {
      const ref = rewriteForm(file, content, object, inner, { outer, origin, unclipped, prefix });
      target = { ...target, body: `/${resources.name("XObject", ref)} Do` };
    }
    let text = drawChanged(walk, target, change);
    for (const item of added ?? []) {
      const body = writer.write(item);
      if (!body) continue;
      text += item.inherit ? walk.inherit(body) : walk.place(`q\n${body}Q\n`);
    }
    return text;
  });
  walker.unclipped = (index) => unclipped.has(prefix + index);
  walker.origin = (index) => origin(prefix + index);
  return walker.run();
}

function drawChanged(walk, object, change) {
  if (change?.removed) return walk.removed(object);
  const clip = object.clip ? walk.clipOnly(object) : "";
  const crop = change?.crop ? cropText(change.crop) : "";
  const scale = scaleOf(multiply(object.matrix, object.outer)) || 1;
  const style = change ? styleText(change, scale) + crop : "";
  const target = change?.paint ? repaint(object, change.paint) : object;
  if (change?.matrix || style) {
    const matrix = change.matrix ?? IDENTITY;
    return walk.moved(target, matrix, { withClip: change.clip, style }) + clip;
  }
  if (object.kind !== KIND.TEXT) return `${target.body}\n${clip}`;
  const position = walk.broken.text ? tm(walk.textMatrix(object)) : "";
  walk.broken = { text: false, line: walk.broken.line || walk.broken.text };
  return `${position}${object.show}\n`;
}

/** 폼은 여러 쪽이 함께 쓸 수 있으므로 고친 사본을 만들어 이 자리에만 쓴다 */
function rewriteForm(file, content, object, changes, options) {
  const { stream } = object;
  const inner = Content.ofForm(file, stream, content);
  const resources = new Resources(file, inner.resources);
  const matrix = file.get(stream.dict.get("Matrix")) ?? IDENTITY;
  const outer = multiply(multiply(matrix, object.matrix), options.outer);
  const prefix = `${options.prefix}${object.index}/`;
  const { origin, unclipped } = options;
  const walker = rewrite(file, inner, changes, { resources, outer, origin, unclipped, prefix });
  const copy = compressed(closed(walker));
  for (const [key, value] of stream.dict) {
    if (!["Filter", "DecodeParms", "Length", "Resources"].includes(key)) copy.dict.set(key, value);
  }
  dropUnused(file, resources, walker);
  copy.dict.set("Resources", resources.dict);
  return file.add(copy);
}

function closed(walker, tail = "") {
  const open = walker.inText ? "ET\n" : "";
  const close = "Q\n".repeat(walker.levels.length);
  const body = walker.result();
  const head = encoder.encode("q\n");
  const foot = encoder.encode(`\n${open}${close}${tail}`);
  const out = new Uint8Array(head.length + body.length + foot.length);
  out.set(head);
  out.set(body, head.length);
  out.set(foot, head.length + body.length);
  return out;
}

export function rewritePage(file, page, edit, { assets, origin, unclipped }) {
  const content = Content.ofPage(file, page);
  const resources = new Resources(file, content.resources);
  const writer = new ItemWriter(assets, resources);
  const items = new Map();
  let tail = "";
  for (const item of edit.items) {
    if (item.after == null) {
      const body = writer.write(item);
      if (body) tail += `q\n${body}Q\n`;
      continue;
    }
    const key = item.after.split("/")[0];
    if (!items.has(key)) items.set(key, []);
    items.get(key).push(item);
  }
  const walker = rewrite(file, content, edit.changes, {
    resources,
    items,
    writer,
    origin,
    unclipped,
  });
  const dict = new Map(page.dict);
  dict.set("Contents", file.add(compressed(closed(walker, tail))));
  dropUnused(file, resources, walker);
  dict.set("Resources", resources.dict);
  file.set(page.ref, dict);
}

/** 지운 이미지가 파일에 남지 않도록 더는 쓰지 않는 그림 자원을 뺀다 */
function dropUnused(file, resources, walker) {
  const used = new Set();
  for (const op of new Content(file, walker.result(), new Map()).operations()) {
    if (op.name === "Do" && op.args[0]) used.add(op.args[0].name);
  }
  if (!resources.dict.has("XObject")) return;
  const group = resources.group("XObject");
  for (const name of [...group.keys()]) {
    if (!used.has(name) && !name.startsWith("CD")) group.delete(name);
  }
}

/* ── 글꼴·이미지 넣기 ── */

export class Assets {
  constructor(file, { shelf, images, texts }) {
    this.file = file;
    this.shelf = shelf;
    this.images = images;
    // 쪽마다 바뀐다. 원본 개체 번호로 그 쪽의 글꼴과 이미지를 찾는다
    this.sourceFont = null;
    this.sourceImage = null;
    this.texts = texts;
    this.faces = new Map();
    this.states = new Map();
    this.pictures = new Map();
  }

  fontOf(item) {
    if (!item.font.face) return { value: this.sourceFont(item), codeOf: (glyph) => glyph };
    const { ref, glyphs } = this.face(item.font.face);
    return { value: ref, codeOf: (g) => ({ code: glyphs.get(g.char), length: 2 }) };
  }

  /** 문서 전체에서 그 글꼴로 쓴 글자를 모아 한 번만 넣는다 */
  face(key) {
    if (!this.faces.has(key)) {
      const { font } = this.shelf.get(key);
      const subset = font.subset(this.texts.get(key));
      this.faces.set(key, { ref: embedFont(this.file, font, subset), glyphs: subset.glyphs });
    }
    return this.faces.get(key);
  }

  opacity(value, blend) {
    const key = `${value} ${blend ?? ""}`;
    if (!this.states.has(key)) {
      const state = dictionary({ Type: new Name("ExtGState"), ca: value, CA: value });
      if (blend) state.set("BM", new Name(blend));
      this.states.set(key, this.file.add(state));
    }
    return this.states.get(key);
  }

  /** 원본에 있던 이미지를 다시 쓰는 항목은 같은 이미지 개체를 가리킨다 */
  image(item) {
    if (item.original) return this.sourceImage(item);
    if (!this.pictures.has(item.image)) {
      this.pictures.set(item.image, embedImage(this.file, this.images.get(item.image)));
    }
    return this.pictures.get(item.image);
  }
}

export function toUnicodeMap(glyphs) {
  const hex = (n) => n.toString(16).padStart(4, "0");
  const lines = [...glyphs].map(([char, glyph]) => {
    const units = Array.from({ length: char.length }, (_, i) => hex(char.charCodeAt(i)));
    return `<${hex(glyph)}> <${units.join("")}>`;
  });
  let text = "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n";
  text += "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n";
  text += "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n";
  text += "1 begincodespacerange\n<0000> <ffff>\nendcodespacerange\n";
  for (let i = 0; i < lines.length; i += 100) {
    const part = lines.slice(i, i + 100);
    text += `${part.length} beginbfchar\n${part.join("\n")}\nendbfchar\n`;
  }
  return text + "endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n";
}

/** 담은 글자가 같으면 이름도 같게 하려고 글자에서 여섯 자리 꼬리표를 만든다 */
function subsetTag(glyphs) {
  let hash = 7;
  for (const char of glyphs.keys()) hash = (hash * 31 + char.codePointAt(0)) % 308915776;
  let text = "";
  for (let i = 0; i < 6; i++) {
    text += String.fromCharCode(65 + (hash % 26));
    hash = Math.floor(hash / 26);
  }
  return text;
}

function embedFont(file, font, { bytes, glyphs, widths }) {
  const scale = 1000 / font.unitsPerEm;
  const name = new Name(`${subsetTag(glyphs)}+${font.postscriptName}`);
  const program = compressed(bytes, { Length1: bytes.length });
  const descriptor = dictionary({
    Type: new Name("FontDescriptor"),
    FontName: name,
    Flags: 4,
    FontBBox: font.box.map((v) => Math.round(v * scale)),
    ItalicAngle: 0,
    Ascent: Math.round(font.ascent * scale),
    Descent: Math.round(font.descent * scale),
    CapHeight: Math.round(font.ascent * scale * 0.8),
    StemV: font.weight >= 600 ? 140 : 80,
    FontFile2: file.add(program),
  });
  const systemInfo = dictionary({
    Registry: new PdfString(encoder.encode("Adobe")),
    Ordering: new PdfString(encoder.encode("Identity")),
    Supplement: 0,
  });
  const descendant = dictionary({
    Type: new Name("Font"),
    Subtype: new Name("CIDFontType2"),
    BaseFont: name,
    CIDSystemInfo: systemInfo,
    FontDescriptor: file.add(descriptor),
    DW: 1000,
    W: [0, widths.map((w) => Math.round(w * 100) / 100)],
    CIDToGIDMap: new Name("Identity"),
  });
  return file.add(
    dictionary({
      Type: new Name("Font"),
      Subtype: new Name("Type0"),
      BaseFont: name,
      Encoding: new Name("Identity-H"),
      DescendantFonts: [file.add(descendant)],
      ToUnicode: file.add(compressed(encoder.encode(toUnicodeMap(glyphs)))),
    }),
  );
}

function embedImage(file, picture) {
  const base = {
    Type: new Name("XObject"),
    Subtype: new Name("Image"),
    Width: picture.width,
    Height: picture.height,
    BitsPerComponent: 8,
  };
  if (picture.jpeg) {
    const { bytes, components, inverted } = picture.jpeg;
    const space = { 1: "DeviceGray", 3: "DeviceRGB", 4: "DeviceCMYK" }[components];
    const dict = dictionary({ ...base, ColorSpace: new Name(space) });
    if (inverted) dict.set("Decode", [1, 0, 1, 0, 1, 0, 1, 0]);
    dict.set("Filter", new Name("DCTDecode"));
    return file.add(new Stream(dict, bytes));
  }
  const { rgba, width, height } = picture;
  const color = new Uint8Array(width * height * 3);
  const alpha = new Uint8Array(width * height);
  let opaque = true;
  for (let i = 0; i < alpha.length; i++) {
    color[i * 3] = rgba[i * 4];
    color[i * 3 + 1] = rgba[i * 4 + 1];
    color[i * 3 + 2] = rgba[i * 4 + 2];
    alpha[i] = rgba[i * 4 + 3];
    opaque &&= alpha[i] === 255;
  }
  const image = { ...base, ColorSpace: new Name("DeviceRGB") };
  if (!opaque) {
    const mask = { ...base, ColorSpace: new Name("DeviceGray") };
    image.SMask = file.add(compressed(alpha, mask));
  }
  return file.add(compressed(color, image));
}
