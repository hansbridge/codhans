// 한스에디터 — 화면 빌드 설정: 편집기, 작업실, 예시로 둘러보기 세 장 (2026-12-04, 12-14)
// 검사 기준: pdf.js 엔진 파일에서 쪽 크기 식(round) 2곳을 찾지 못하면 빌드를 멈춘다(엔진을 올리면 식이 바뀔 수 있다)
import { cpSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

/** PDF 보기(pdf.js)가 문서에 따라 찾아 읽는 파일: 한글 글자 표, 기본 글꼴, 스캔 이미지 풀기 */
const pdfAssets = {
  name: "pdf-assets",
  apply: "build",
  closeBundle() {
    for (const folder of ["cmaps", "standard_fonts", "wasm"]) {
      cpSync(`node_modules/pdfjs-dist/${folder}`, `dist/pdfjs/${folder}`, { recursive: true });
    }
  },
};

/**
 * pdf.js는 쪽 크기를 CSS round()로만 준다. round()를 모르는 웹뷰(125판 미만)에서는 쪽 크기가 0이 되어
 * PDF가 검은 화면으로만 보인다. 그런 웹뷰에는 반올림 없는 같은 크기를 준다
 */
const pdfPageSize = {
  name: "pdf-page-size",
  transform(code, id) {
    if (!/pdfjs-dist[\\/]legacy[\\/]build[\\/]pdf\.min\.mjs$/.test(id)) return null;
    const size = /`round\(down, (var\(--total-scale-factor\) \* \$\{\w+\}px), (var\(--scale-round-[xy]\))\)`/g;
    if (code.match(size)?.length !== 2) this.error("pdf.js 쪽 크기 식을 찾지 못했습니다");
    const known = `CSS.supports("width", "round(down, 1px, 1px)")`;
    return code.replace(size, (rounded, plain) => `(${known} ? ${rounded} : \`calc(${plain})\`)`);
  },
};

export default defineConfig({
  clearScreen: false,
  plugins: [pdfAssets, pdfPageSize],
  // 예시로 둘러보기가 쓰는 원격 화면(server/public/rc)은 서버 주소로 암호 파일을 부른다
  resolve: {
    alias: { "/rccrypto.js": fileURLToPath(new URL("src/rccrypto.js", import.meta.url)) },
  },
  // 플레이스토어에 올릴 판만 true. 도구/안드로이드빌드.mjs가 정한다
  // 구글 드라이브 로그인은 구글 심사 전이라 시험 배포판에서만 켠다
  define: {
    __PLAY_STORE__: JSON.stringify(process.env.CODHANS_STORE === "play"),
    __DRIVE_LOGIN__: JSON.stringify(process.env.CODHANS_DRIVE === "1"),
  },
  server: { port: 5173, strictPort: true },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 4000,
    rollupOptions: {
      input: {
        main: "index.html",
        chat: "chat.html",
        art: "art.html",
        workroom: "workroom.html",
        rcdemo: "rcdemo.html",
      },
    },
  },
});
