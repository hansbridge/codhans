// 코단스 — PDF 엔진(pdf.js) 준비와 문서 열기. PDF 보기와 인쇄가 함께 쓴다 (2026-12-24, pdfview.js에서 나눔)
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.min.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { promptDialog } from "./ui.js";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
// pdf_viewer는 전역 pdfjsLib에서 엔진을 찾는다
globalThis.pdfjsLib = pdfjs;

/** 한글 글꼴을 넣지 않은 PDF의 글자 표와 기본 글꼴, 스캔 이미지 풀기(vite.config.js가 dist/pdfjs에 넣는다) */
const asset = (folder) => new URL(`pdfjs/${folder}/`, document.baseURI).href;

const OPEN_ERRORS = {
  InvalidPDFException: "손상된 파일로 PDF를 열 수 없음",
  PasswordException: "암호를 입력하지 않아 열기 취소됨",
};

export const pdfErrorText = (error) => OPEN_ERRORS[error.name] || error.message;

/** source는 { url } 또는 { data }. 암호가 걸린 문서는 그 자리에서 묻는다. 다 쓰면 destroy()를 부른다 */
export function openPdfTask(source) {
  const task = pdfjs.getDocument({
    ...source,
    cMapUrl: asset("cmaps"),
    standardFontDataUrl: asset("standard_fonts"),
    wasmUrl: asset("wasm"),
  });
  task.onPassword = async (answer, reason) => {
    const wrong = reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD;
    const password = await promptDialog(wrong ? "암호 불일치" : "PDF 암호", "", "암호", "열기");
    if (password === null) task.destroy();
    else answer(password);
  };
  return task;
}

export { pdfjs };
