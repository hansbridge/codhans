// 코단스 — 메모장처럼 닫기: 열린 탭과 저장 안 한 글을 앱 안 보관함(IndexedDB)에 남겼다가 다음에 그대로 연다 (2026-12-05)

import { inStore } from "./appdb.js";

const KEY = "session";
const run = (mode, work) => inStore("drafts", mode, work);

/** 보관한 작업: { tabs: [{ path, name, text?, savedText?, mtime, encoding, eol, mode }], active } */
export async function loadDrafts() {
  try {
    return (await run("readonly", (store) => store.get(KEY))) || null;
  } catch {
    return null;
  }
}

export function storeDrafts(session) {
  return run("readwrite", (store) => store.put(session, KEY)).catch(() => {});
}
