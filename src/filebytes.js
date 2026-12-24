// 코단스 — 글자가 아닌 파일(PDF 등)의 내용을 통째로 읽고 쓰기. 덮어쓰기 전 원본을 앱 안에 보관한다 (2026-12-24)
import { invoke } from "@tauri-apps/api/core";
import { api, isServed, remoteOf } from "./api.js";
import { toBase64 } from "./cloudcrypto.js";
import { idOf, isDrive } from "./drive.js";
import { IS_ANDROID, isRemote } from "./platform.js";

const PIECE = 3 * 1024 * 1024;

export async function readBytes(path) {
  if (!isRemote(path)) return new Uint8Array(await invoke("read_file_bytes", { path }));
  // 미리보기 서버는 PDF만 앱 화면에 읽혀 준다(preview.rs)
  const direct = isServed(path) && /\.pdf$/i.test(path);
  const url = direct ? await api.previewUrl(path) : await api.readDataUrl(path);
  return new Uint8Array(await (await fetch(url)).arrayBuffer());
}

/** 휴대폰은 큰 바이트를 한 번에 넘기지 못해 임시 파일에 나눠 담은 뒤, 그 파일로 일한다 */
async function withSpool(bytes, work) {
  const id = await invoke("print_spool_new");
  try {
    for (let at = 0; at < bytes.length; at += PIECE) {
      await invoke("print_spool_add", { id, data: toBase64(bytes.subarray(at, at + PIECE)) });
    }
    return await work(id);
  } finally {
    invoke("print_spool_drop", { id }).catch(() => {});
  }
}

/** 파일 하나를 통째로 바꿔 쓰고, 저장한 뒤의 고친 시각을 돌려준다 */
export async function writeBytes(path, bytes) {
  if (remoteOf(path)) {
    const command = isDrive(path) ? "driveWriteFile" : "writeUriFile";
    const place = isDrive(path) ? { id: idOf(path) } : { uri: path };
    const save = (file) => invoke(`plugin:ed|${command}`, { ...place, file });
    return (await withSpool(bytes, save)).mtime;
  }
  if (IS_ANDROID) return withSpool(bytes, (id) => invoke("write_file_spool", { id, path }));
  return invoke("write_file_bytes", bytes, { headers: { "x-path": encodeURIComponent(path) } });
}

/* ── 덮어쓰기 전의 원본 ── */

/** 지금 디스크에 있는 내용을 path의 원본으로 보관한다. 새 파일로 저장할 때는 from에 고치기 전 파일을 준다 */
export async function keepOriginal(path, from = path) {
  if (!remoteOf(from)) return invoke("keep_original", { path, from });
  return withSpool(await readBytes(from), (id) => invoke("keep_original_spool", { id, path }));
}

/** 보관해 둔 원본: [{ id, at, size }] 새것부터 */
export const keptOriginals = (path) => invoke("kept_originals", { path });
export const readKept = async (path, id) => new Uint8Array(await invoke("read_kept", { path, id }));
/** 보관한 원본의 사본을 임시 폴더에 name으로 만들고 그 경로를 준다. 하루 지난 사본은 앱이 지운다 */
export const openKept = (path, id, name) => invoke("open_kept", { path, id, name });
export const isKeptCopy = (path) => /[\\/]kept-copies[\\/]/.test(path);
