import { invoke } from "@tauri-apps/api/core";
import { api } from "../api.js";
import { readBytes } from "../filebytes.js";
import { IS_ANDROID, isRemote } from "../platform.js";
import { openDocView } from "./index.js";

// 외부 편집 중 바뀐 로컬 파일만 갱신한다. 원격 파일은 앱의 변경 알림을 사용한다.
function watchLocal(path, refresh, signal) {
  let last, timer;
  async function check() {
    if (signal.aborted) return;
    try {
      const [time] = await api.fileMtimes([path]);
      if (time != null && !signal.aborted) {
        if (last != null && last !== time) return refresh();
        last = time;
      }
    } catch {
      // 워드가 저장 중 파일을 잠그면 다음 확인에서 다시 읽는다.
    }
    if (!signal.aborted) timer = setTimeout(check, 2000);
  }
  signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  check();
}

export function openDocTab(stage, doc, actions = {}) {
  const { name, path } = doc;
  const remote = isRemote(path);
  const localPC = !IS_ANDROID && !remote;
  return openDocView(stage, {
    name,
    remote,
    place: doc.page,
    bytes: () => readBytes(path),
    officePdf: localPC ? () => invoke("office_pdf", { path }) : null,
    openOutside: () => api.openDefault(path),
    watch: localPC ? (refresh, signal) => watchLocal(path, refresh, signal) : null,
    ...actions,
  });
}
