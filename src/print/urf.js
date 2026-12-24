// 코단스 — 인쇄용 쪽 이미지(URF, AirPrint 형식) 만들기: 300dpi 화소를 줄 단위로 줄여 담는다.
// PDF를 받지 않는 프린터, USB 케이블, 윈도우 대기열로 보낼 때 쓴다 (2026-12-24)

export const URF_DPI = 300;
const HEADER_BYTES = 32;
const SHARPEST = 5;

/** 파일 맨 앞. 쪽 수는 먼저 정해져 있어야 한다 */
export function urfStart(pageCount) {
  const bytes = new Uint8Array(12);
  bytes.set(new TextEncoder().encode("UNIRAST"));
  new DataView(bytes.buffer).setUint32(8, pageCount);
  return bytes;
}

/** 쌓이는 만큼 늘어나는 바이트 상자 */
class Sink {
  bytes = new Uint8Array(1 << 20);
  length = 0;

  reserve(count) {
    if (this.length + count <= this.bytes.length) return;
    const larger = new Uint8Array(Math.max(this.bytes.length * 2, this.length + count));
    larger.set(this.bytes.subarray(0, this.length));
    this.bytes = larger;
  }

  done() {
    return this.bytes.slice(0, this.length);
  }
}

/** 한 줄에서 화소 번호 → 비교할 값. 흑백은 밝기 한 칸, 컬러는 RGB 세 칸 */
function readRow(pixels, start, width, color, row) {
  for (let x = 0; x < width; x++) {
    const pixel = pixels[start + x];
    const red = pixel & 255;
    const green = (pixel >> 8) & 255;
    const blue = (pixel >> 16) & 255;
    row[x] = color
      ? (red << 16) | (green << 8) | blue
      : (red * 19595 + green * 38470 + blue * 7471 + 32768) >> 16;
  }
}

const MAX_RUN = 128;
const FILL_WHITE = 128;

/** 같은 화소는 「개수−1, 화소」, 다른 화소들은 「257−개수, 화소…」, 끝까지 흰색이면 128 한 칸 */
function packRow(sink, row, width, color) {
  const white = color ? 0xffffff : 255;
  const size = color ? 3 : 1;
  let end = width;
  while (end > 0 && row[end - 1] === white) end--;

  sink.reserve(end * (size + 1) + 2);
  const { bytes } = sink;
  const put = (value) => {
    if (color) {
      bytes[sink.length++] = value >> 16;
      bytes[sink.length++] = (value >> 8) & 255;
    }
    bytes[sink.length++] = value & 255;
  };

  let x = 0;
  while (x < end) {
    let run = 1;
    while (run < MAX_RUN && x + run < end && row[x + run] === row[x]) run++;
    if (run > 1 || x + 1 === end) {
      bytes[sink.length++] = run - 1;
      put(row[x]);
      x += run;
      continue;
    }
    let count = 1;
    while (count < MAX_RUN && x + count < end && row[x + count] !== row[x + count + 1]) count++;
    if (count === 1) {
      bytes[sink.length++] = 0;
      put(row[x++]);
      continue;
    }
    bytes[sink.length++] = 257 - count;
    for (const stop = x + count; x < stop; x++) put(row[x]);
  }
  if (end < width) bytes[sink.length++] = FILL_WHITE;
}

/**
 * 쪽 하나. image는 { data, width, height }(캔버스에서 꺼낸 RGBA).
 * sides: "one" 단면, "long" 긴 쪽 넘김, "short" 짧은 쪽 넘김. rotate는 뒷면을 거꾸로 담으라는 프린터에서 쓴다
 */
export function urfPage(image, { color, sides, rotate = false }) {
  const { width, height } = image;
  const pixels = new Uint32Array(image.data.buffer, image.data.byteOffset, width * height);
  if (rotate) pixels.reverse();

  const sink = new Sink();
  const head = new DataView(sink.bytes.buffer);
  head.setUint8(0, color ? 24 : 8);
  head.setUint8(1, color ? 1 : 0);
  head.setUint8(2, { one: 1, short: 2, long: 3 }[sides]);
  head.setUint8(3, SHARPEST);
  head.setUint32(12, width);
  head.setUint32(16, height);
  head.setUint32(20, URF_DPI);
  sink.length = HEADER_BYTES;

  let row = new Uint32Array(width);
  let next = new Uint32Array(width);
  readRow(pixels, 0, width, color, row);
  for (let y = 0; y < height;) {
    // 똑같은 줄은 256줄까지 한 번만 담는다
    let repeat = 1;
    while (y + repeat < height) {
      readRow(pixels, (y + repeat) * width, width, color, next);
      if (repeat === 256 || !next.every((value, x) => value === row[x])) break;
      repeat++;
    }
    sink.reserve(1);
    sink.bytes[sink.length++] = repeat - 1;
    packRow(sink, row, width, color);
    [row, next] = [next, row];
    y += repeat;
  }
  return sink.done();
}
