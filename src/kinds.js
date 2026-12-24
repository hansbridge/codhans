// 코단스 — 글로 고치지 않고 보기만 하는 문서(이미지·PDF·워드·엑셀·파워포인트·한글) 가리기 (2026-12-14)
const VIEW_ONLY = new Set(["image", "pdf", "office"]);

export const isViewOnly = (doc) => VIEW_ONLY.has(doc?.kind);