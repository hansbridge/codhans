const RADIANS = Math.PI / 180;
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function luminance({ width, height, rgba }) {
  const gray = new Uint8Array(width * height);
  for (let i = 0, j = 0; i < gray.length; i++, j += 4) {
    const level = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) / 256;
    gray[i] = 255 - (255 - level) * rgba[j + 3] / 255;
  }
  return gray;
}

function estimateSkew(gray, width, height, quarterTurn) {
  const step = Math.max(1, Math.ceil(Math.sqrt(width * height / 180000)));
  const points = [];
  const side = quarterTurn % 180 ? height : width;
  const depth = quarterTurn % 180 ? width : height;
  const right = quarterTurn === 90 || quarterTurn === 270;
  for (let y = Math.floor(height * 0.04); y < height * 0.96; y += step) {
    for (let x = Math.floor(width * 0.04); x < width * 0.96; x += step) {
      const p = y * width + x;
      if (gray[p] > 235) continue;
      // 짙은 글자만 골라 투영하면 스캔 배경과 흐린 그림의 영향이 줄어든다.
      const radius = Math.max(6, 3 * step);
      const before = right ? Math.max(0, y - radius) * width + x : y * width + Math.max(0, x - radius);
      const after = right
        ? Math.min(height - 1, y + radius) * width + x
        : y * width + Math.min(width - 1, x + radius);
      if (Math.max(gray[before], gray[after]) - gray[p] < 20) continue;
      points.push((right ? y : x) - side / 2, right ? x : y);
    }
  }
  if (points.length < 100) return 0;
  const margin = Math.ceil(side * 0.08 / step);
  const bins = new Uint32Array(Math.ceil(depth / step) + margin * 2 + 2);
  const score = (angle) => {
    bins.fill(0);
    const slope = Math.tan(angle * RADIANS);
    let sum = 0;
    for (let i = 0; i < points.length; i += 2) {
      const row = Math.round((points[i + 1] - slope * points[i]) / step) + margin;
      sum += 2 * bins[row] + 1;
      bins[row]++;
    }
    return sum;
  };
  const flat = score(0);
  let best = flat;
  let angle = 0;
  for (let trial = -7; trial <= 7; trial += 0.5) {
    const strength = score(trial);
    if (strength > best) {
      best = strength;
      angle = trial;
    }
  }
  return best > flat * 1.07 ? -angle * (right ? -1 : 1) : 0;
}

function transform(width, height, degrees, longEdge, maxPixels) {
  const cos = Math.cos(degrees * RADIANS);
  const sin = Math.sin(degrees * RADIANS);
  const spanX = Math.abs(width * cos) + Math.abs(height * sin);
  const spanY = Math.abs(width * sin) + Math.abs(height * cos);
  const scale = Math.min(longEdge / Math.max(spanX, spanY), Math.sqrt(maxPixels / (spanX * spanY)), 2);
  const outWidth = Math.max(1, Math.round(spanX * scale));
  const outHeight = Math.max(1, Math.round(spanY * scale));
  const a = cos / scale;
  const b = sin / scale;
  const x = width / 2 - a * outWidth / 2 - b * outHeight / 2;
  const y = height / 2 + b * outWidth / 2 - a * outHeight / 2;
  return { width: outWidth, height: outHeight, toOriginal: [a, -b, b, a, x, y] };
}

function sample(gray, width, height, x, y) {
  if (x < -0.5 || y < -0.5 || x > width - 0.5 || y > height - 0.5) return 255;
  const px = clamp(x, 0, width - 1);
  const py = clamp(y, 0, height - 1);
  const left = Math.floor(px);
  const top = Math.floor(py);
  const i = top * width + left;
  const right = left + 1 < width ? 1 : 0;
  const below = top + 1 < height ? width : 0;
  const upper = gray[i] + (gray[i + right] - gray[i]) * (px - left);
  const lower = gray[i + below] + (gray[i + below + right] - gray[i + below]) * (px - left);
  return upper + (lower - upper) * (py - top);
}

function enhance(raw, pixels, width, height) {
  const tile = Math.max(24, Math.round(Math.max(width, height) / 32));
  const cols = Math.ceil(width / tile);
  const rows = Math.ceil(height / tile);
  const background = new Uint8Array(cols * rows);
  for (let y = 0; y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const cell = Math.floor(y / tile) * cols + Math.floor(x / tile);
      background[cell] = Math.max(background[cell], raw[y * width + x]);
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const cell = Math.floor(y / tile) * cols + Math.floor(x / tile);
      let value = raw[i];
      if (x && y && x + 1 < width && y + 1 < height) {
        const near = (raw[i - 1] + raw[i + 1] + raw[i - width] + raw[i + width]) / 4;
        value += 0.55 * (value - near);
      }
      const level = clamp(255 - (Math.max(130, background[cell]) - value) * 1.32, 0, 255);
      pixels[i * 4] = pixels[i * 4 + 1] = pixels[i * 4 + 2] = level;
      pixels[i * 4 + 3] = 255;
    }
  }
}

export function preparePage(image, {
  rotation = 0, deskew = true, improve = true, longEdge, maxPixels = 6_000_000,
} = {}) {
  const { width, height, rgba } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
      rgba?.length !== width * height * 4) throw new RangeError("쪽 이미지 크기 오류");
  const edge = Math.max(width, height);
  longEdge ??= clamp(edge, 1800, 2800);
  if (![0, 90, 180, 270].includes(rotation) || !(longEdge >= 1) || !(maxPixels >= 1)) {
    throw new RangeError("쪽 이미지 회전 또는 해상도 설정 오류");
  }
  const gray = luminance(image);
  const skew = deskew ? estimateSkew(gray, width, height, rotation) : 0;
  let white = 0;
  let black = 0;
  let ink = 0;
  for (let i = 0; i < gray.length; i += 31) {
    if (gray[i] > 247) white++;
    if (gray[i] < 190) ink++;
    if (gray[i] < 75) black++;
  }
  const highContrast = white > gray.length / 62 && black > 0 && black >= ink * 0.35;
  const adjustTones = improve && !highContrast;
  if (!skew && rotation === 0 && !adjustTones && edge === longEdge && width * height <= maxPixels) {
    return { width, height, toOriginal: [1, 0, 0, 1, 0, 0], rgba, rotation, skew, unchanged: true };
  }
  const output = transform(width, height, rotation + skew, longEdge, maxPixels);
  const [a, b, c, d, tx, ty] = output.toOriginal;
  const raw = new Uint8Array(output.width * output.height);
  const pixels = new Uint8ClampedArray(raw.length * 4);
  for (let y = 0; y < output.height; y++) {
    for (let x = 0; x < output.width; x++) {
      const px = x + 0.5;
      const py = y + 0.5;
      const i = y * output.width + x;
      const level = sample(gray, width, height, a * px + c * py + tx - 0.5, b * px + d * py + ty - 0.5);
      raw[i] = level;
      if (!adjustTones) {
        pixels[i * 4] = pixels[i * 4 + 1] = pixels[i * 4 + 2] = level;
        pixels[i * 4 + 3] = 255;
      }
    }
  }
  if (adjustTones) enhance(raw, pixels, output.width, output.height);
  return { ...output, rgba: pixels, rotation, skew };
}

export function originalRect(rect, [a, b, c, d, tx, ty], width, height) {
  const [x, y, w, h] = rect;
  const corners = [[x, y], [x + w, y], [x, y + h], [x + w, y + h]]
    .map(([px, py]) => [a * px + c * py + tx, b * px + d * py + ty]);
  const xs = corners.map(([px]) => px);
  const ys = corners.map(([, py]) => py);
  const left = clamp(Math.floor(Math.min(...xs) + 1e-7), 0, width);
  const top = clamp(Math.floor(Math.min(...ys) + 1e-7), 0, height);
  const right = clamp(Math.ceil(Math.max(...xs) - 1e-7), 0, width);
  const bottom = clamp(Math.ceil(Math.max(...ys) - 1e-7), 0, height);
  return [left, top, right - left, bottom - top];
}

export function cropOriginal(image, [x, y, w, h]) {
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let row = 0; row < h; row++) {
    const start = ((y + row) * image.width + x) * 4;
    rgba.set(image.rgba.subarray(start, start + w * 4), row * w * 4);
  }
  return { width: w, height: h, rgba };
}
