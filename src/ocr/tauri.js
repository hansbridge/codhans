import { recognizePage } from "./index.js";

async function encodePng({ width, height, rgba }) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  try {
    const context = canvas.getContext("2d");
    context.putImageData(new ImageData(rgba, width, height), 0, 0);
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("쪽 이미지를 인코딩하지 못했습니다");
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function base64(bytes) {
  if (typeof bytes.toBase64 === "function") return bytes.toBase64();
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(binary);
}

export async function recognizeScan(
  image,
  { invoke, android = false, compare = true, ...settings },
) {
  const native = async (pixels) => {
    const imageBytes = await encodePng(pixels);
    return android
      ? invoke("plugin:ocr|recognize", { image: base64(imageBytes) })
      : invoke("ocr_page", imageBytes);
  };
  // 네이티브 최대 크기를 넘는 원본은 보정본 기준으로만 검사한다.
  const readable =
    Math.max(image.width, image.height) <= 6000 && image.width * image.height <= 8_000_000;
  const baseline = compare && readable ? await native(image) : undefined;
  return recognizePage(image, native, { ...settings, baseline });
}
