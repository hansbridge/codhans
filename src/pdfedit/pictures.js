// 이미지: 넣은 이미지 보관, 열린 쪽에 그리기, 원본 이미지의 화소 꺼내기와 자르기
import { PdfEditError } from "./engine.js";

const BGRA = 4;
const GRAY = 1;
const BGR = 2;

export class PictureStore {
  constructor(engine) {
    this.engine = engine;
    this.items = new Map();
    this.serial = 0;
  }

  get(key) {
    return this.items.get(key);
  }

  put(picture) {
    const key = "p" + ++this.serial;
    this.items.set(key, picture);
    return key;
  }

  /** JPEG·PNG 바이트나 { width, height, rgba }를 받는다. 다른 형식은 워커가 먼저 푼다 */
  add(input) {
    if (input.rgba) return this.put(input);
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return this.put(readJpeg(bytes));
    if (bytes[0] === 0x89 && bytes[1] === 0x50) return this.put(this.decodePng(bytes));
    throw new PdfEditError("image", "읽을 수 없는 이미지 형식입니다");
  }

  decodePng(bytes) {
    const { api } = this.engine;
    const doc = this.engine.blank();
    const object = api.FPDFPageObj_NewImageObj(doc.handle);
    try {
      const ok = this.engine.withBytes(bytes, (p) =>
        api.EPDFImageObj_SetPng(0, 0, object, p, bytes.length),
      );
      if (!ok) throw new PdfEditError("image", "이미지를 읽지 못했습니다");
      return this.pixelsOf(doc.handle, 0, object);
    } finally {
      api.FPDFPageObj_Destroy(object);
      doc.close();
    }
  }

  /** 투명도까지 합친 원본 크기의 화소. 개체의 배치와 상관없이 바로 선 모양으로 준다 */
  pixelsOf(handle, page, object) {
    const { engine } = this;
    const { api } = engine;
    const size = engine.integers(2, (w, h) => api.FPDFImageObj_GetImagePixelSize(object, w, h));
    if (!size?.[0] || !size[1]) throw new PdfEditError("image", "이미지의 크기를 알 수 없습니다");
    const matrix = engine.matrix(object);
    const [width, height] = size;
    engine.setMatrix(object, [width, 0, 0, height, 0, 0]);
    const bitmap = api.FPDFImageObj_GetRenderedBitmap(handle, page, object);
    engine.setMatrix(object, matrix);
    if (!bitmap) throw new PdfEditError("image", "이미지를 그리지 못했습니다");
    const picture = readBitmap(engine, bitmap);
    api.FPDFBitmap_Destroy(bitmap);
    return picture;
  }

  /** 열린 문서에 이미지 개체를 만든다 */
  create(handle, picture) {
    const { engine } = this;
    const { api } = engine;
    const object = api.FPDFPageObj_NewImageObj(handle);
    if (picture.jpeg) {
      const { bytes } = picture.jpeg;
      const ok = engine.withBytes(bytes, (p) =>
        api.EPDFImageObj_SetJpeg(0, 0, object, p, bytes.length),
      );
      if (!ok) throw new PdfEditError("image", "이미지를 읽지 못했습니다");
      return object;
    }
    const { width, height, rgba } = picture;
    const bitmap = api.FPDFBitmap_CreateEx(width, height, BGRA, 0, 0);
    if (!bitmap) throw new PdfEditError("memory", "이미지를 다룰 메모리가 부족합니다");
    const stride = api.FPDFBitmap_GetStride(bitmap);
    const target = engine.bytes(api.FPDFBitmap_GetBuffer(bitmap), stride * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const from = (y * width + x) * 4;
        const to = y * stride + x * 4;
        target[to] = rgba[from + 2];
        target[to + 1] = rgba[from + 1];
        target[to + 2] = rgba[from];
        target[to + 3] = rgba[from + 3];
      }
    }
    api.FPDFImageObj_SetBitmap(0, 0, object, bitmap);
    api.FPDFBitmap_Destroy(bitmap);
    return object;
  }
}

/** 엔진이 바로 읽는 PNG와, 돌려 찍지 않은 JPEG만 그대로 쓴다 */
export function needsDecoding(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return false;
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return true;
  return exifOrientation(bytes) > 1;
}

function exifOrientation(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  for (let i = 2; i + 4 < bytes.length && bytes[i] === 0xff && bytes[i + 1] !== 0xda;) {
    const size = view.getUint16(i + 2);
    const isExif = bytes[i + 1] === 0xe1 && view.getUint32(i + 4) === 0x45786966;
    if (!isExif) {
      i += 2 + size;
      continue;
    }
    const start = i + 10;
    const little = view.getUint16(start) === 0x4949;
    const table = start + view.getUint32(start + 4, little);
    const count = view.getUint16(table, little);
    for (let k = 0; k < count; k++) {
      const at = table + 2 + k * 12;
      if (view.getUint16(at, little) === 0x112) return view.getUint16(at + 8, little);
    }
    return 1;
  }
  return 1;
}

export function readBitmap(engine, bitmap) {
  const { api } = engine;
  const width = api.FPDFBitmap_GetWidth(bitmap);
  const height = api.FPDFBitmap_GetHeight(bitmap);
  const stride = api.FPDFBitmap_GetStride(bitmap);
  const format = api.FPDFBitmap_GetFormat(bitmap);
  const step = { [GRAY]: 1, [BGR]: 3 }[format] ?? 4;
  const source = engine.bytes(api.FPDFBitmap_GetBuffer(bitmap), stride * height);
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const from = y * stride + x * step;
      const to = (y * width + x) * 4;
      rgba[to] = source[from + (step > 1 ? 2 : 0)];
      rgba[to + 1] = source[from + (step > 1 ? 1 : 0)];
      rgba[to + 2] = source[from];
      rgba[to + 3] = format === BGRA ? source[from + 3] : 255;
    }
  }
  return { width, height, rgba };
}

/** crop은 왼쪽 아래가 0, 오른쪽 위가 1인 비율이다. 잘린 바깥은 투명하게 둔다 */
export function cropPicture({ width, height, rgba }, [x0, y0, x1, y1]) {
  const out = rgba.slice();
  for (let y = 0; y < height; y++) {
    const up = 1 - (y + 0.5) / height;
    for (let x = 0; x < width; x++) {
      const across = (x + 0.5) / width;
      if (across < x0 || across > x1 || up < y0 || up > y1) out[(y * width + x) * 4 + 3] = 0;
    }
  }
  return { width, height, rgba: out };
}

function readJpeg(bytes) {
  let adobe = false;
  for (let i = 2; i + 9 < bytes.length;) {
    if (bytes[i] !== 0xff) {
      i++;
      continue;
    }
    const kind = bytes[i + 1];
    if (kind === 0xff || (kind >= 0xd0 && kind <= 0xd9)) {
      i += kind === 0xff ? 1 : 2;
      continue;
    }
    if (kind === 0xee && bytes[i + 4] === 0x41 && bytes[i + 5] === 0x64) adobe = true;
    if (kind >= 0xc0 && kind <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(kind)) {
      const height = bytes[i + 5] * 256 + bytes[i + 6];
      const width = bytes[i + 7] * 256 + bytes[i + 8];
      const components = bytes[i + 9];
      // 포토샵이 만든 CMYK JPEG는 색이 뒤집혀 있다
      return { width, height, jpeg: { bytes, components, inverted: adobe && components === 4 } };
    }
    i += 2 + bytes[i + 2] * 256 + bytes[i + 3];
  }
  throw new PdfEditError("image", "이미지를 읽지 못했습니다");
}
