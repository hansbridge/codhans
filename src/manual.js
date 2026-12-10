// 코단스 — 사용 매뉴얼 열기: 처음 켤 때 한 번, 그 뒤로는 만든 사람 카드에서 (2026-12-08)
import { invoke } from "@tauri-apps/api/core";
import { openPath } from "./docs.js";
import { setMode } from "./preview.js";
import { settings, setSetting } from "./store.js";
import { toast } from "./ui.js";

/** 앱과 함께 설치된 매뉴얼(HTML판)을 새 탭의 보기 모드로 연다 */
export async function openManual() {
  try {
    await openPath(await invoke("manual_path"));
    setMode("preview");
  } catch (error) {
    toast(`매뉴얼을 열지 못했어요 — ${error}`, { tone: "danger" });
  }
}

/** 설치하고 처음 켰을 때만 따라하기용으로 연다 */
export async function openManualOnFirstRun() {
  if (settings.manualShown) return;
  setSetting("manualShown", true);
  await openManual();
}
