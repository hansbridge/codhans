// 코단스 — 오피스 없이 코단스가 직접 그릴 수 있는 문서인가. 무거운 문서 보기 부품을 불러오지 않고 알아본다 (2026-12-24)
export const isDrawable = (name) => /\.(docx|xlsx|pptx|hwpx?)$/i.test(name);
