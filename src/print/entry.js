// 코단스 — 인쇄 진입점: 보고 있는 문서와 탐색기에서 고른 파일을 인쇄 창으로 넘긴다. 인쇄 부품은 처음 쓸 때 불러온다 (2026-12-24)
import { api, basename, errorText } from "../api.js";
import { active, docText, docs, kindOf, modeOf } from "../docs.js";
import { detectIndent } from "../editor.js";
import { isViewOnly } from "../kinds.js";
import { toast } from "../ui.js";
import { officeApp, refusal } from "./source.js";

let parts = null;

/** 고치는 중인 PDF면 화면의 내용을 인쇄한다. 고친 내용이 없으면 null */
async function editedPdf({ path }) {
  const doc = docs.find((item) => item.path === path && item.kind === "pdf");
  return doc ? (await import("../pdfscreen/view.js")).editedBytes(doc) : null;
}

const load = () =>
  (parts ||= import("./print.js").then(
    (print) => {
      print.connectPdfSource(editedPdf);
      return print;
    },
    (error) => {
      parts = null;
      throw error;
    },
  ));

export function printDoc(doc = active) {
  if (!doc) return toast("인쇄할 문서 없음");
  // 확인 창·암호 창이 떠 있으면 그 일이 먼저다
  if (document.querySelector(".backdrop, .print-window")) return;
  const { path, name, kind, dirty, indent, page } = doc;
  const text = isViewOnly(doc) ? "" : docText(doc);
  open({ path, name, kind, dirty, indent, page, text, mode: modeOf(doc) });
}

const open = (doc) =>
  load()
    .then((print) => print.openPrint(doc))
    .catch((error) => toast(`인쇄 창을 열 수 없음 — ${errorText(error)}`, { tone: "danger" }));

/** 열지 않은 파일을 바로 인쇄한다. 이미 열려 있으면 화면의 내용으로 */
export async function printPath(path) {
  const opened = docs.find((doc) => doc.path?.toLowerCase() === path.toLowerCase());
  if (opened) return printDoc(opened);
  const name = basename(path);
  const kind = kindOf(name);
  try {
    const isText = !isViewOnly({ kind }) && !officeApp(name) && !refusal(name);
    const text = isText ? (await api.readText(path)).text.replace(/\r\n?/g, "\n") : "";
    await open({ path, name, kind, text, indent: detectIndent(text), dirty: false });
  } catch (error) {
    toast(`인쇄할 파일을 읽을 수 없음 — ${errorText(error)}`, { tone: "danger" });
  }
}

/** 앱이나 창을 닫아도 되는가. 인쇄를 보내는 중이면 묻는다 */
export async function mayCloseNow() {
  const print = await parts?.catch(() => null);
  return print ? print.mayClose() : true;
}
