// 코단스 — 대화 화면에서 문서를 여는 길. 편집기가 있는 창(main.js)과 대화만 있는 창(chatwindow.js)이 각자 정한다 (2026-12-30)

export const opener = {
  /** 파일들을 열고, line을 주면 그 줄로 간다 */
  files: async (paths, line) => {},
  /** 저장하지 않은 새 문서로 연다: { name, text } */
  draft: (tab) => {},
};
