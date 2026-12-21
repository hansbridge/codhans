// 코단스 — 글로 고치지 않고 보기만 하는 문서(이미지·PDF) 가리기 (2026-12-14)
const VIEW_ONLY = new Set(["image", "pdf"]);

export const isViewOnly = (doc) => VIEW_ONLY.has(doc?.kind);