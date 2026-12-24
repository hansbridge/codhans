// 저장: 원본 바이트에 쪽 구성·내용·주석의 변경을 적용해 새 PDF 바이트를 만든다
import { applyEdit } from "./apply.js";
import { Content } from "./content.js";
import { writeNotes } from "./notes.js";
import { Importer, arrangePages, dropNotes, placePages, relinkPages } from "./pages.js";
import { PdfFile } from "./pdffile.js";
import { readObjects } from "./source.js";
import { Assets, rewritePage } from "./splice.js";

/** 화면의 현재 상태를 그대로 담은 PDF 바이트. 파일에는 쓰지 않는다 */
export function buildFile(session, state) {
  return protect(session, buildPlain(session, state));
}

/** 암호를 걸기 전의 바이트. 저장본의 주석과 양식 값을 대조할 때도 쓴다 */
export function buildPlain(session, state) {
  const { sources } = session;
  const file = sources[0].openFile();
  const placed = placePages(file, state, sources);
  const { originals, pages } = placed;
  const assets = new Assets(file, {
    shelf: session.shelf,
    images: session.pictures,
    texts: collectTexts(state),
  });
  state.pages.forEach((page, i) => writePage(session, file, { page, target: pages[i], assets }));

  const same =
    pages.length === originals.length && pages.every((page, i) => page.ref === originals[i].ref);
  if (same) dropNotes(file, pages, (_, i) => state.pages[i].edit.notes.changes.size > 0);
  else {
    relinkPages(file, placed);
    arrangePages(file, pages);
  }
  return file.write();
}

/** 대체 글꼴마다 문서 전체에서 쓰는 글자 */
function collectTexts(state) {
  const texts = new Map();
  const add = (item) => {
    if (!item.font?.face) return;
    const old = texts.get(item.font.face) ?? "";
    texts.set(item.font.face, old + item.glyphs.map((g) => (g.blank ? "" : g.char)).join(""));
  };
  for (const { edit } of state.pages) {
    edit.items.forEach(add);
    for (const note of edit.notes.items) note.items?.forEach(add);
  }
  return texts;
}

function writePage(session, file, { page, target, assets }) {
  const { edit } = page;
  if (edit.items.length || edit.changes.size) {
    const source = session.sources[page.src];
    const live = session.open(page);
    if (live.matched) {
      const content = Content.ofPage(file, target);
      const fontOf = (ref) => source.fontOf(ref);
      const needed = edit.items.some((item) => item.font?.source != null || item.original);
      const { texts, images } = needed ? readObjects(content, page.src ? noFont : fontOf) : {};
      assets.sourceFont = (item) => texts.get(item.font.source).ref;
      assets.sourceImage = (item) => images.get(item.original);
      const origin = (id) => live.localOrigin(id);
      const { unclipped } = live;
      rewritePage(file, target, edit, { assets, origin, unclipped });
    } else regenerate(session, file, { page, target });
  }
  if (page.rotate) {
    const dict = new Map(file.get(target.ref));
    const turn = (file.get(target.inherited.Rotate) ?? 0) + page.rotate;
    dict.set("Rotate", ((turn % 360) + 360) % 360);
    file.set(target.ref, dict);
  }
  if (edit.notes.items.length || edit.notes.changes.size) {
    const { upright } = session.open(page);
    writeNotes(file, target, edit.notes, { assets, upright });
  }
}

const noFont = () => null;

/** 원본 명령과 개체를 맞추지 못한 쪽은 PDFium이 쪽 내용을 통째로 다시 쓰게 한다 */
function regenerate(session, file, { page, target }) {
  const { engine } = session;
  const doc = session.sources[page.src].doc.again();
  const handle = doc.loadPage(page.index);
  const context = session.applyContext(doc.handle, handle);
  const { removed } = applyEdit(context, handle, page.edit);
  engine.api.FPDFPage_GenerateContent(handle);
  for (const object of removed) engine.api.FPDFPageObj_Destroy(object);
  engine.api.FPDF_ClosePage(handle);
  const bytes = engine.save(doc.handle);
  session.forgetFaces(doc.handle);
  doc.close();
  const importer = new Importer(file, { openFile: () => new PdfFile(() => bytes) });
  const made = importer.pages[page.index];
  const dict = new Map(file.get(target.ref));
  dict.set("Contents", importer.copy(made.dict.get("Contents")));
  dict.set("Resources", importer.copy(made.inherited.Resources));
  file.set(target.ref, dict);
}

/** 암호가 걸려 있던 문서는 연 암호로 다시 잠근다 */
export function protect(session, bytes) {
  const { engine, security } = session;
  if (!security) return bytes;
  const doc = engine.open(bytes);
  try {
    const { password, permissions } = security;
    engine.api.EPDF_SetEncryption(doc.handle, password, password, permissions);
    return engine.save(doc.handle, { keepSecurity: true });
  } finally {
    doc.close();
  }
}
