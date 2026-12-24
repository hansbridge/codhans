import { union } from "./layout.js";

const replacement = { O: "0", o: "0", I: "1", l: "1", S: "5", s: "5" };
const tokenPattern =
  /[0-9０-９]{4}\s*년\s*[0-9０-９]{1,2}\s*월\s*[0-9０-９]{1,2}\s*일|[+\-−]?[A-Za-zＡ-Ｚａ-ｚ0-9０-９]+(?:\s*[,.:/\-–—−]\s*[A-Za-zＡ-Ｚａ-ｚ0-9０-９]+)*/gu;
const koreanNumberLabels = /[：:]?\s*(?:원|개|건|식|년|월|일|%)$/u;
const amountLabel = /금액|대금|단가|공급가|부가세|세액|청구|합계|총계|소계|견적가/u;
const grouping = /^(?:[+-]?\d+|[+-]?\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/u;

function valueKind(value, context, suffix) {
  if (
    /사업자(?:\s*등록)?(?:\s*번호)?\s*[:：]?\s*$/u.test(context) ||
    /^\d{3}-\d{2}-\d{5}$/u.test(value)
  )
    return "business";
  if (
    /(?:전화(?:\s*번호)?|연락처|휴대폰|팩스|TEL|FAX)\s*[:：]?\s*$/iu.test(context) ||
    /^0\d{1,2}-\d{3,4}-\d{4}$/u.test(value)
  )
    return "phone";
  if (
    /(?:일자|날짜|작성일|계약일|납기일|기한)\s*[:：]?\s*$/u.test(context) ||
    /^\d{4}(?:[-./]\d{1,2}[-./]\d{1,2}|년\d{1,2}월\d{1,2}일)$/u.test(value)
  )
    return "date";
  if (amountLabel.test(context) || /^\s*원/u.test(suffix) || /[₩$]\s*$/u.test(context))
    return "money";
  if (/[A-Za-z]/u.test(value) && !/^[0-9OoIlSs,.+\-]+$/u.test(value)) return "code";
  if (/규격|재질|모델|품번/u.test(context)) return "code";
  return "number";
}

function replacements(value) {
  return value.replace(/[OoIlSs]/g, (letter) => replacement[letter]);
}

function validDate(value) {
  const ISO = value.replace(/^(\d{4})년(\d{1,2})월(\d{1,2})일$/u, "$1-$2-$3");
  const parts = /^(\d{4})([-./])(\d{1,2})\2(\d{1,2})$/u.exec(ISO);
  if (!parts) return false;
  const year = Number(parts[1]);
  const month = Number(parts[3]);
  const day = Number(parts[4]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function validBusiness(value) {
  if (!/^(?:\d{3}-\d{2}-\d{5}|\d{10})$/u.test(value)) return false;
  const digits = [...value.replace(/-/g, "")].map(Number);
  const weights = [1, 3, 7, 1, 3, 7, 1, 3, 5];
  const sum = weights.reduce(
    (total, weight, i) => total + weight * digits[i],
    Math.floor(digits[8] / 2),
  );
  return (10 - (sum % 10)) % 10 === digits[9];
}

function addIssue(field, code, message, candidates = []) {
  field.reasons.push({ code, message });
  for (const candidate of candidates) {
    if (candidate && candidate !== field.text && !field.candidates.includes(candidate)) {
      field.candidates.push(candidate);
    }
  }
}

function checkFormat(field, value) {
  if (field.kind === "date" && !validDate(value)) {
    addIssue(field, "date_format", "날짜 형식 또는 달력 범위 불일치");
  } else if (
    field.kind === "phone" &&
    !/^(?:0\d{8,10}|0\d{1,2}-\d{3,4}-\d{4}|1[568]\d{2}-\d{4})$/u.test(value)
  ) {
    addIssue(field, "phone_format", "전화번호 형식 불일치");
  } else if (field.kind === "business" && !validBusiness(value)) {
    addIssue(field, "business_format", "사업자등록번호 형식 또는 검증 숫자 불일치");
  } else if (field.kind === "money" || field.kind === "number") {
    // 쉼표로 끊어 가다 마지막만 마침표면 쉼표를 잘못 읽은 것이다
    if (/^[+-]?\d{1,3}(?:,\d{3})+\.\d{3}$/u.test(value)) {
      addIssue(field, "separator", "금액의 마침표와 쉼표 구분 확인", [value.replace(".", ",")]);
      return;
    }
    if (!grouping.test(value) && !/^[+-]?\d+(?:[-/:]\d+)+$/u.test(value)) {
      const digits = value.replace(/[,.]/g, "");
      const grouped = /^[+-]?\d+$/u.test(digits) ? groupDigits(digits) : "";
      const decimal = value.replace(/,(?=[^,.]+$)/u, ".");
      addIssue(field, "separator", "소수점 또는 자릿수 구분 기호 확인", [
        grouped,
        grouping.test(decimal) ? decimal : "",
      ]);
    } else if (field.kind === "money" && /^\d{1,3}\.\d{3}$/u.test(value)) {
      addIssue(field, "separator", "금액의 마침표와 쉼표 구분 확인", [value.replace(".", ",")]);
    }
  }
}

function groupDigits(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function fieldsOnLine(line, context, firstIndex) {
  const fields = [];
  for (const match of line.text.matchAll(tokenPattern)) {
    const raw = match[0];
    const value = raw.normalize("NFKC").replace(/\s/g, "").replace(/[−–—]/g, "-");
    const prefix = context + line.text.slice(0, match.index);
    const suffix = line.text.slice(match.index + raw.length);
    const kind = valueKind(replacements(value), prefix, suffix);
    const hasDigit = /\d/.test(value);
    const looksLikeNumber = /^[OoIlSs0-9]+(?:[,.:/\-][OoIlSs0-9]+)*$/u.test(value);
    const labelled =
      /^(date|phone|business|money)$/u.test(kind) ||
      koreanNumberLabels.test(suffix) ||
      /수량|규격/u.test(prefix);
    if (!hasDigit && !(looksLikeNumber && labelled)) continue;
    const spans = line.spans.filter(
      (span) => span.end > match.index && span.start < match.index + raw.length,
    );
    if (!spans.length) continue;
    const field = {
      id: firstIndex + fields.length,
      text: raw,
      kind,
      rowId: line.rowId,
      start: match.index,
      end: match.index + raw.length,
      rect: union(spans.map(({ word }) => word.rect)),
      reasons: [],
      candidates: [],
    };
    let checked = value;
    if (kind !== "code" && looksLikeNumber && replacements(value) !== value) {
      checked = replacements(value);
      addIssue(field, "character", "숫자와 알파벳의 모양 혼동", [checked]);
    }
    checkFormat(field, checked);
    // 품명 뒤 괄호에는 재질·규격이 오는데, SS400을 55400으로 읽는 일이 잦다
    if (/[가-힣A-Za-z]\s*\($/u.test(prefix) && /^\)/u.test(suffix) && /\d/u.test(value)) {
      const steel = /^55\d{3}$/u.test(value) ? value.replace("55", "SS") : "";
      const carbon = /^5(\d{2})[0OQK]$/u.exec(value);
      addIssue(field, "grade", "괄호 안 규격 확인", [steel, carbon ? `S${carbon[1]}C` : ""]);
    }
    if (spans.some(({ word }) => word.confidence !== undefined && word.confidence < 0.55)) {
      addIssue(field, "confidence", "글자 인식 신뢰도 낮음");
    }
    fields.push(field);
  }
  return fields;
}

function integer(field) {
  if (!field) return null;
  const neat = field.text.normalize("NFKC").replace(/\s/g, "");
  if (!/^[+-]?(?:\d+|\d{1,3}(?:,\d{3})+)$/u.test(neat)) return null;
  return BigInt(neat.replace(/,/g, ""));
}

function equation(total, parts) {
  const actual = integer(total);
  const values = parts.map(integer);
  if (actual === null || values.some((value) => value === null)) return;
  const expected = values.reduce((sum, value) => sum + value, 0n);
  if (actual === expected) return;
  addIssue(total, "sum", "합계와 구성 금액의 합산 결과 불일치", [groupDigits(expected)]);
  for (const field of parts) {
    addIssue(field, "sum_component", "합계와 일치하지 않는 구성 금액");
  }
}

function checkTotals(rows, byRow) {
  let items = [];
  let subtotal;
  let tax;
  for (const [i, row] of rows.entries()) {
    const fields = byRow.get(i) ?? [];
    const text = row.text.replace(/\s/g, "");
    const last = fields.at(-1);
    if (!last) {
      items = [];
      if (/금액|품명|품목/u.test(text)) {
        subtotal = undefined;
        tax = undefined;
      }
      continue;
    }
    if (/^(?:공급가액|공급가합계|공급가액합계|소계)/u.test(text)) {
      if (items.length >= 2) equation(last, items);
      subtotal = last;
      items = [];
    } else if (/^(?:부가세|부가가치세|세액|VAT)/iu.test(text)) {
      tax = last;
    } else if (/^(?:총합계|총계|합계|총금액|결제금액)/u.test(text)) {
      if (subtotal && tax) equation(last, [subtotal, tax]);
      else if (!subtotal && !tax && items.length >= 2) equation(last, items);
      subtotal = undefined;
      tax = undefined;
      items = [];
    } else if (
      fields.length >= 2 &&
      (row.cells.length >= 2 || last.kind === "money") &&
      last.kind !== "code" &&
      (last.kind === "money" || /[,]/u.test(last.text))
    ) {
      if (
        items.length &&
        Math.abs(items.at(-1).rect[0] + items.at(-1).rect[2] - last.rect[0] - last.rect[2]) >
          last.rect[3] * 2
      )
        items = [];
      items.push(last);
    } else {
      items = [];
    }
  }
}

export function reviewNumbers(lines, rows) {
  const byRow = new Map();
  const fields = [];
  for (const [lineIndex, line] of lines.entries()) {
    const row = rows[line.rowId];
    const context =
      row.cells.length > 1
        ? row.cells
            .filter((cell) => cell.rect[0] < line.rect[0])
            .slice(-1)
            .map((cell) => cell.text + " ")
            .join("")
        : "";
    for (const field of fieldsOnLine(line, context, fields.length)) {
      field.lineIndex = lineIndex;
      fields.push(field);
      if (!byRow.has(field.rowId)) byRow.set(field.rowId, []);
      byRow.get(field.rowId).push(field);
    }
  }
  for (const row of byRow.values()) row.sort((a, b) => a.rect[0] - b.rect[0] || a.start - b.start);
  checkTotals(rows, byRow);
  return fields;
}

function separation(a, b) {
  const [x, y, w, h] = a.rect;
  const [u, v, width, height] = b.rect;
  const overlapX = Math.min(x + w, u + width) - Math.max(x, u);
  const overlapY = Math.min(y + h, v + height) - Math.max(y, v);
  if (overlapX / Math.max(w, width) < 0.65 || overlapY / Math.max(h, height) < 0.5) return Infinity;
  return Math.abs(x + w / 2 - u - width / 2) + Math.abs(y + h / 2 - v - height / 2);
}

export function compareNumbers(primary, alternate) {
  const equivalent = (value) => value.normalize("NFKC").replace(/\s/gu, "").replace(/[−–—]/g, "-");
  for (const field of primary) {
    let nearest;
    let distance = Infinity;
    for (const other of alternate) {
      const next = separation(field, other);
      if (next < distance) {
        nearest = other;
        distance = next;
      }
    }
    if (nearest && equivalent(field.text) !== equivalent(nearest.text)) {
      addIssue(field, "scan_disagreement", "보정 전후 숫자 인식 결과 불일치", [nearest.text]);
    }
  }
}
