// 코단스 — PDF에서 꺼낸 이미지를 파일로 바꾸기. 원본이 JPEG이면 그대로, 아니면 PNG로 (2026-12-24)
import { el } from "../ui.js";

export async function toBlob({ jpeg, rgba, width, height }) {
  if (jpeg) return { blob: new Blob([jpeg], { type: "image/jpeg" }), extension: "jpg" };
  const canvas = el("canvas", { width, height });
  canvas
    .getContext("2d")
    .putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  return { blob, extension: "png" };
}
