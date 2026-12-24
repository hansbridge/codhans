import { cropOriginal, originalRect, preparePage } from "./image.js";
import { orderLayout } from "./layout.js";
import { compareNumbers, reviewNumbers } from "./numbers.js";

export { cropOriginal, preparePage };

const IDENTITY = [1, 0, 0, 1, 0, 0];

export function normalizePage(native, original, prepared = {}, { layout = "auto" } = {}) {
  const { width, height } = original;
  const matrix = prepared.toOriginal ?? IDENTITY;
  const restore = (rect) => originalRect(rect, matrix, width, height);
  const { lines, rows } = orderLayout(native, layout);
  const numbers = reviewNumbers(lines, rows).map((item) => {
    const rect = restore(item.rect);
    const [x, y, w, h] = item.rect;
    const pad = Math.max(3, h * 0.3);
    const cropRect = restore([x - pad, y - pad, w + pad * 2, h + pad * 2]);
    return { ...item, rect, cropRect };
  });
  return {
    width, height, language: native.language,
    rotation: prepared.rotation ?? 0,
    skew: prepared.skew ?? 0,
    text: lines.map((line) => line.text).join("\n"),
    lines: lines.map(({ text, rect, words, rowId }) => ({
      text, rect: restore(rect), rowId,
      words: words.map((word) => ({ ...word, rect: restore(word.rect) })),
    })),
    numbers,
    suspects: numbers.filter(({ reasons }) => reasons.length > 0),
  };
}

function recognitionScore(result) {
  let score = 0;
  for (const { words } of result.lines) {
    for (const word of words ?? []) {
      const useful = word.text.match(/[\p{L}\p{N}]/gu)?.length ?? 0;
      const korean = word.text.match(/[가-힣]/gu)?.length ?? 0;
      const digits = word.text.match(/[0-9]/gu)?.length ?? 0;
      score += useful + korean * 0.75 + digits * 0.25 - (word.text.length - useful) * 0.4;
    }
  }
  return score;
}

// 원본은 표시 방향이 적용된 RGBA 이미지다. 인식기는 준비된 이미지를 받아 네이티브 결과를 반환한다.
export async function recognizePage(image, recognize, {
  rotation = 0, layout = "auto", baseline, ...settings
} = {}) {
  const rotations = rotation === "auto" ? [0, 90, 180, 270] : [rotation];
  let best;
  for (const angle of rotations) {
    const prepared = preparePage(image, { ...settings, rotation: angle });
    const native = prepared.unchanged && baseline ? baseline : await recognize(prepared);
    if (native.width !== prepared.width || native.height !== prepared.height) {
      throw new RangeError("인식 이미지 크기와 위치 좌표의 기준이 일치하지 않습니다");
    }
    const score = recognitionScore(native);
    if (!best || score > best.score) {
      const { toOriginal, skew } = prepared;
      best = { native, transform: { toOriginal, skew, rotation: angle }, score };
    }
  }
  const result = normalizePage(best.native, image, best.transform, { layout });
  if (!baseline || baseline === best.native || best.transform.rotation !== 0) return result;
  const original = normalizePage(baseline, image, {}, { layout });
  const keepOriginal = recognitionScore(baseline) > best.score * (best.transform.skew ? 1.12 : 1.03);
  const picked = keepOriginal ? original : result;
  compareNumbers(picked.numbers, (keepOriginal ? result : original).numbers);
  picked.suspects = picked.numbers.filter(({ reasons }) => reasons.length > 0);
  return picked;
}
