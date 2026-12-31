// 코단스 — PDF 편집 화면의 파일 고르기와 내보내기 (2026-12-24)
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { api, rememberName } from "../api.js";
import { docs } from "../docs.js";
import { writeBytes } from "../filebytes.js";
import { IS_ANDROID } from "../platform.js";
import { el, toast } from "../ui.js";

/** 파일 하나를 고른다. 그만두면 null */
export function pickFile(accept) {
  return new Promise((resolve) => {
    const input = el("input", { type: "file", accept });
    input.addEventListener("change", () => resolve(input.files[0] || null));
    input.addEventListener("cancel", () => resolve(null));
    input.click();
  });
}

async function askPlace(name, folder = "") {
  if (IS_ANDROID) {
    const picked = await api.android.createFile(name);
    if (!picked.uri) return null;
    rememberName(picked.uri, picked.name);
    return picked.uri;
  }
  const extension = name.split(".").pop();
  return saveDialog({
    defaultPath: folder ? `${folder}\\${name}` : name,
    filters: [{ name: extension.toUpperCase(), extensions: [extension] }],
  });
}

const plain = (path) => path.replaceAll("/", "\\").toLowerCase();
const isOpen = (path) => docs.some((doc) => doc.path && plain(doc.path) === plain(path));

/** 새 파일을 저장할 자리를 고른다. 그만두면 null. 열려 있는 파일을 고르면 그 내용이 사라지므로 다시 고르게 한다 */
export async function pickPlace(name, folder) {
  for (;;) {
    const path = await askPlace(name, folder);
    if (!path || !isOpen(path)) return path;
    toast("코단스에 열려 있는 파일 · 다른 이름 필요", { tone: "danger" });
  }
}

/** 고른 자리에 새 파일로 남긴다. 남겼으면 경로 */
export async function exportFile(name, folder, bytes) {
  const path = await pickPlace(name, folder);
  if (path) await writeBytes(path, bytes);
  return path;
}
