import { unzip, strFromU8 } from "fflate";

// 압축 안의 XML만 읽는다. 관계 경로는 네트워크나 파일 시스템에 전달하지 않는다.
function extract(bytes, signal) {
  return new Promise((resolve, reject) => {
    const filter = ({ name }) => /^xl\/.*\.(?:xml|rels)$/i.test(name);
    function abort() {
      stop();
      reject(signal.reason);
    }
    const stop = unzip(bytes, { filter }, (error, files) => {
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve((name) => (files[name] ? strFromU8(files[name]) : ""));
    });
    signal?.addEventListener("abort", abort, { once: true });
  });
}

const entities = { amp: "&", lt: "<", gt: ">", apos: "'", quot: '"' };
function plain(text) {
  return text
    .replace(
      /&(amp|lt|gt|apos|quot|#\d+|#x[\da-fA-F]+);/g,
      (_, key) =>
        entities[key] ??
        String.fromCodePoint(key[1] === "x" ? parseInt(key.slice(2), 16) : Number(key.slice(1))),
    )
    .replace(/_x([\da-fA-F]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function attrs(tag) {
  const result = Object.create(null);
  for (const [, key, double, single] of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    result[key] = plain(double ?? single);
  }
  return result;
}

const regex = new Map();
function tags(xml, name) {
  if (!regex.has(name)) {
    const tag = "(?:[\\w.-]+:)?" + name;
    regex.set(
      name,
      new RegExp("<" + tag + "(?=[\\s/>])([^>]*?)(?:/>|>([\\s\\S]*?)</" + tag + "\\s*>)", "g"),
    );
  }
  return xml.matchAll(regex.get(name));
}

function first(xml, name) {
  return tags(xml, name).next().value ?? [];
}
const info = (xml, name) => attrs(first(xml, name)[1] ?? "");
const body = (xml, name) => first(xml, name)[2] ?? "";
const bool = (value) => value === "1" || value === "true";
function rich(xml) {
  let result = "";
  for (const [, , text] of tags(
    xml.replace(/<(?:\w+:)?rPh\b[^>]*>[\s\S]*?<\/(?:\w+:)?rPh>/g, ""),
    "t",
  ))
    result += plain(text ?? "");
  return result;
}

// 열·행은 파일의 A1 좌표처럼 모두 1부터 시작한다.
export function letter(col) {
  let result = "";
  while (col > 0) {
    col--;
    result = String.fromCharCode(65 + (col % 26)) + result;
    col = Math.floor(col / 26);
  }
  return result;
}

function column(name) {
  let index = 0;
  for (const c of name) index = index * 26 + c.charCodeAt(0) - 64;
  return index;
}
export function point(ref) {
  const parts = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/.exec(ref);
  if (!parts) return null;
  const r = +parts[2],
    c = column(parts[1]);
  return r && r <= 1048576 && c <= 16384 ? { r, c } : null;
}
function range(ref) {
  if (!ref) return;
  const [start, end = start] = ref.split(":");
  const a = point(start),
    b = point(end);
  if (a && b) return { r: a.r, c: a.c, b: b.r, d: b.c };
}

// 공유 수식의 상대 참조만 이동한다. 문자열·시트 이름·절대 참조는 유지한다.
function translated(base, r, c) {
  const token =
    /"(?:[^"]|"")*"|'(?:[^']|'')*'|\[[^\]]*\]|(?<![\w.])(\$?)([A-Z]{1,3})(\$?)(\d+)(?![\w.!(])/g;
  return base.formula.replace(token, (match, x, label, y, num) => {
    if (!label || column(label) > 16384) return match;
    const dest = column(label) + (x ? 0 : c - base.c),
      row = +num + (y ? 0 : r - base.r);
    if (dest < 1 || row < 1 || dest > 16384 || row > 1048576) return "#REF!";
    return x + letter(dest) + y + row;
  });
}

const builtin = {
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  14: "yyyy-mm-dd",
  15: "d-mmm-yy",
  16: "d-mmm",
  17: "mmm-yy",
  18: "h:mm AM/PM",
  19: "h:mm:ss AM/PM",
  20: "h:mm",
  21: "h:mm:ss",
  22: "yyyy-mm-dd h:mm",
  37: "#,##0",
  38: "#,##0",
  39: "#,##0.00",
  40: "#,##0.00",
  45: "mm:ss",
  46: "[h]:mm:ss",
};

function dateText(value, code, epoch) {
  const date = new Date(
    Math.round((value - (epoch ? 24107 : value < 60 ? 25568 : 25569)) * 86400) * 1000,
  );
  if (!isFinite(date.getTime())) return String(value);
  const hours = date.getUTCHours();
  const pad = (n, k) => String(n).padStart(k, "0");
  return code.replace(/"[^"]*"|AM\/PM|\[h\]|y+|m+|d+|h+|s+/gi, (key, i) => {
    const k = key.length;
    switch (key[0].toLowerCase()) {
      case '"':
        return key.slice(1, -1);
      case "a":
        return hours < 12 ? "오전" : "오후";
      case "[":
        return String(Math.floor(value * 24));
      case "y":
        return String(date.getUTCFullYear()).slice(-k);
      case "m":
        if (/h[^a-z]*$/i.test(code.slice(0, i)) || /^:s/i.test(code.slice(i + k)))
          return pad(date.getUTCMinutes(), k);
        return k > 2 ? date.getUTCMonth() + 1 + "월" : pad(date.getUTCMonth() + 1, k);
      case "d":
        return k >= 3
          ? "일월화수목금토"[date.getUTCDay()] + (k >= 4 ? "요일" : "")
          : pad(date.getUTCDate(), k);
      case "h":
        return pad(/AM\/PM/i.test(code) ? hours % 12 || 12 : hours, k);
      case "s":
        return pad(date.getUTCSeconds(), k);
    }
  });
}

function formatter(code, epoch) {
  if (!code || /^(general|@)$/i.test(code)) return String;
  const sections = code.split(";").map((section) => {
    const fmt = section.replace(/\\(.)/g, "$1").replace(/\[(?!h\])[^[]*?\]|_.|\*./gi, "");
    if (/[ydhs]/i.test(fmt.replace(/"[^"]*"/g, ""))) return (n) => dateText(n, fmt, epoch);
    const mask = fmt.match(/[0#][0#,]*(?:\.[0#]+)?(?:E\+00)?/i)?.[0];
    if (!mask) return () => fmt.replaceAll('"', "");
    const digits = mask.split(".")[1]?.split(/E/i)[0] ?? "";
    const format = new Intl.NumberFormat("ko-KR", {
      useGrouping: mask.includes(","),
      minimumIntegerDigits: Math.max(
        1,
        Math.min(21, mask.split(".")[0].replace(/[^0]/g, "").length),
      ),
      minimumFractionDigits: Math.min(20, digits.replaceAll("#", "").length),
      maximumFractionDigits: Math.min(20, digits.length),
      notation: /E/i.test(mask) ? "scientific" : "standard",
    });
    return (n) =>
      fmt.replaceAll('"', "").replace(mask, format.format(n * (fmt.includes("%") ? 100 : 1)));
  });
  return (n) =>
    n < 0 && sections[1]
      ? sections[1](-n)
      : n === 0 && sections[2]
        ? sections[2](0)
        : sections[0](n);
}

function styles(xml, theme, epoch) {
  const colors = [
    "lt1",
    "dk1",
    "lt2",
    "dk2",
    "accent1",
    "accent2",
    "accent3",
    "accent4",
    "accent5",
    "accent6",
    "hlink",
    "folHlink",
  ].map((k) => {
    const part = body(body(theme, "clrScheme"), k);
    return info(part, "srgbClr").val ?? info(part, "sysClr").lastClr;
  });
  function color(a) {
    const raw = a.rgb?.slice(-6) ?? colors[a.theme];
    if (!/^[a-fA-F\d]{6}$/.test(raw)) return;
    if (!+a.tint) return "#" + raw;
    const t = +a.tint;
    return (
      "rgb(" +
      raw
        .match(/../g)
        .map((hex) => {
          const n = parseInt(hex, 16);
          return Math.round(t < 0 ? n * (1 + t) : n + (255 - n) * t);
        })
        .join(",") +
      ")"
    );
  }
  const formats = { ...builtin };
  for (const [, tag] of tags(xml, "numFmt")) {
    const a = attrs(tag);
    formats[a.numFmtId] = a.formatCode;
  }
  const fonts = Array.from(tags(body(xml, "fonts"), "font"), ([, , font = ""]) => {
    const enabled = (name) =>
      first(font, name).length && !["0", "false"].includes(info(font, name).val);
    return {
      fontFamily: info(font, "name").val?.replace(/["\\\r\n]/g, ""),
      fontWeight: enabled("b") ? "bold" : "",
      fontStyle: enabled("i") ? "italic" : "",
      textDecoration: enabled("u") ? "underline" : enabled("strike") ? "line-through" : "",
      color: color(info(font, "color")),
      fontSize: Math.min(409, +info(font, "sz").val || 11) * 1.23,
    };
  });
  const fills = Array.from(tags(body(xml, "fills"), "fill"), ([, , fill = ""]) =>
    color(info(fill, "fgColor")),
  );
  const borders = Array.from(tags(body(xml, "borders"), "border"), ([, , border = ""]) => {
    const css = {};
    for (const side of ["Left", "Right", "Top", "Bottom"]) {
      const name = side.toLowerCase();
      const { style } = info(border, name);
      if (!style || style === "none") continue;
      const width = /double|thick/.test(style) ? 3 : /medium/.test(style) ? 2 : 1;
      const line =
        style === "double"
          ? "double"
          : /dash/i.test(style)
            ? "dashed"
            : style === "dotted"
              ? "dotted"
              : "solid";
      css["border" + side] =
        width + "px " + line + " " + (color(info(body(border, name), "color")) || "#30343a");
    }
    return css;
  });
  return Array.from(tags(body(xml, "cellXfs"), "xf"), ([, tag, inner = ""]) => {
    const a = attrs(tag),
      align = info(inner, "alignment");
    return {
      ...fonts[a.fontId ?? 0],
      ...borders[a.borderId],
      backgroundColor: fills[a.fillId],
      textAlign: align.horizontal,
      vertical: align.vertical,
      wrap: bool(align.wrapText),
      rotation: +align.textRotation || 0,
      format: formatter(formats[a.numFmtId], epoch),
    };
  });
}

async function readSheet(xml, strings, looks, signal) {
  if (!xml || !/<(?:\w+:)?worksheet\b/.test(xml)) throw new Error("시트 데이터 누락");
  const rows = [],
    heights = [],
    widths = [],
    shared = new Map();
  const pane = info(xml, "pane"),
    defaults = info(xml, "sheetFormatPr");
  const freeze = pane.state?.startsWith("frozen");
  let lastRow = 0,
    lastCol = 1,
    uncomputed = 0;
  for (const [, tag] of tags(xml, "col")) {
    const a = attrs(tag);
    for (let c = Math.max(1, +a.min); c <= Math.min(16384, +a.max); c++)
      widths[c] = bool(a.hidden) ? 0 : Math.round(Math.min(255, +a.width || 8.43) * 7.6 + 6);
  }
  // 일부 파일은 50만 칸을 넘는다. XML DOM을 만들지 않고 행이 끝날 때마다 소비한다.
  let deadline = performance.now() + 14;
  for (const [, tag, contents = ""] of tags(xml, "row")) {
    const a = attrs(tag);
    const r = +a.r || lastRow + 1;
    if (!Number.isInteger(r) || r < 1 || r > 1048576) throw new Error("잘못된 행 번호");
    lastRow = Math.max(r, lastRow);
    if (bool(a.hidden)) heights[r] = 0;
    else if (+a.ht > 0) heights[r] = Math.round((Math.min(409, +a.ht) * 4) / 3);
    const cells = (rows[r] = []);
    let c = 0;
    for (const [, cellTag, inner = ""] of tags(contents, "c")) {
      const meta = attrs(cellTag);
      c = meta.r ? point(meta.r)?.c : c + 1;
      if (!c || c > 16384) throw new Error("잘못된 열 번호");
      lastCol = Math.max(lastCol, c);
      const style = +meta.s || +a.s || 0;
      const raw = body(inner, "v");
      let formula = "";
      if (inner.includes("<f") || inner.includes(":f")) {
        const [, fTag, fText] = first(inner, "f");
        const id = attrs(fTag ?? "").si;
        if (fText) {
          formula = "=" + plain(fText);
          if (id !== undefined) shared.set(id, { formula, r, c });
        } else if (shared.has(id)) formula = translated(shared.get(id), r, c);
      }
      let text = "",
        number;
      switch (meta.t) {
        case "s":
          text = strings[+raw] ?? "";
          break;
        case "inlineStr":
          text = rich(inner);
          break;
        case "b":
          text = bool(raw) ? "TRUE" : "FALSE";
          break;
        case "str":
        case "e":
        case "d":
          text = plain(raw);
          break;
        default:
          if (raw !== "" && isFinite(+raw)) {
            number = +raw;
            text = looks[style]?.format(number) ?? raw;
          } else text = raw;
      }
      // 결과가 빈 글자인 수식(str)은 엑셀처럼 비워 두고, 계산값이 저장되지 않은 수식만 수식으로 보인다
      const unsolved = formula && !raw && meta.t !== "str";
      if (unsolved) uncomputed++;
      cells[c] = { style, text: text || (unsolved ? formula : ""), number, formula };
    }
    if (!(r % 256) && performance.now() > deadline) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      signal?.throwIfAborted();
      deadline = performance.now() + 14;
    }
  }
  const merges = Array.from(tags(xml, "mergeCell"), ([, tag]) => range(attrs(tag).ref)).filter(
    Boolean,
  );
  for (const m of merges) {
    lastRow = Math.max(lastRow, m.b);
    lastCol = Math.max(lastCol, m.d);
  }
  const filter = range(info(xml, "autoFilter").ref);
  const setup = info(xml, "pageSetup");
  return {
    rows,
    looks,
    uncomputed,
    merges,
    widths,
    heights,
    width: Math.round((+defaults.defaultColWidth || 9) * 7.6 + 6),
    height: Math.max(27, Math.round(((+defaults.defaultRowHeight || 15) * 4) / 3)),
    lastRow: Math.max(lastRow, 1),
    lastCol,
    header:
      filter?.r ?? (merges.find((m) => m.r === 1 && m.c === 1 && m.d === lastCol)?.b ?? 0) + 1,
    end: Math.min(filter?.b ?? lastRow, lastRow),
    freezeRow: freeze ? +pane.ySplit || 0 : 0,
    freezeCol: freeze ? +pane.xSplit || 0 : 0,
    paperHeight: Math.round(((+defaults.defaultRowHeight || 15) * 4) / 3),
    landscape: setup.orientation === "landscape",
    scale: Math.min(4, Math.max(0.1, (+setup.scale || 100) / 100)),
    breaks: new Set(Array.from(tags(body(xml, "rowBreaks"), "brk"), ([, tag]) => +attrs(tag).id)),
  };
}

export async function readBook(bytes, signal) {
  signal?.throwIfAborted();
  const read = await extract(bytes, signal);
  const workbook = read("xl/workbook.xml"),
    relations = new Map();
  for (const [, tag] of tags(read("xl/_rels/workbook.xml.rels"), "Relationship")) {
    const rel = attrs(tag);
    if (rel.TargetMode === "External" || !rel.Target) continue;
    relations.set(
      rel.Id,
      rel.Target.startsWith("/") ? rel.Target.slice(1) : "xl/" + rel.Target.replace(/^\.\//, ""),
    );
  }
  const epoch = bool(info(workbook, "workbookPr").date1904);
  const looks = styles(read("xl/styles.xml"), read("xl/theme/theme1.xml"), epoch);
  const strings = Array.from(tags(read("xl/sharedStrings.xml"), "si"), ([, , text = ""]) =>
    rich(text),
  );
  // 인쇄 영역과 쪽마다 되풀이할 행. 시트 이름 뒤의 주소만 쓴다
  const printNames = new Map();
  for (const [, tag, value = ""] of tags(body(workbook, "definedNames"), "definedName")) {
    const { name, localSheetId } = attrs(tag);
    printNames.set(`${name}:${localSheetId}`, plain(value));
  }
  const sheets = Array.from(tags(body(workbook, "sheets"), "sheet"), ([, tag], index) => {
    const meta = attrs(tag);
    const path = relations.get(meta["r:id"]) ?? "xl/worksheets/sheet" + (index + 1) + ".xml";
    return {
      name: meta.name,
      state: meta.state,
      printArea: (printNames.get(`_xlnm.Print_Area:${index}`) ?? "")
        .split(/,(?=[^']*!)/)
        .map((part) => range(part.slice(part.lastIndexOf("!") + 1)))
        .filter(Boolean),
      printTitles: printNames
        .get(`_xlnm.Print_Titles:${index}`)
        ?.match(/\$(\d+):\$(\d+)/)
        ?.slice(1)
        .map(Number),
      load: () => readSheet(read(path), strings, looks, signal),
    };
  });
  if (!sheets.length) throw new Error("시트 없음");
  const fontNames = looks.map((look) => look.fontFamily).join(",");
  const active = +info(workbook, "workbookView").activeTab || 0;
  return { sheets, fontNames, active: sheets[active] ? active : 0 };
}
