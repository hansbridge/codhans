// 한스에디터 — 화면 빌드 설정: 편집기 화면과 작업실 화면 두 장 (2026-12-04)
import { defineConfig } from "vite";

export default defineConfig({
  clearScreen: false,
  server: { port: 5173, strictPort: true },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 4000,
    rollupOptions: {
      input: { main: "index.html", workroom: "workroom.html" },
    },
  },
});
