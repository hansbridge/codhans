// 열어 둔 원본 PDF 하나. 고친 내용은 여기에 쓰지 않고, 저장할 때 이 바이트에서 새로 만든다
import { Content, KIND, Walker } from "./content.js";
import { IDENTITY, multiply } from "./matrix.js";
import { PdfFont } from "./pdffonts.js";
import { PdfFile } from "./pdffile.js";

export class SourceDocument {
  /** normalized는 PDFium이 암호와 압축 목록을 풀어 다시 쓴 바이트로 연 문서다 */
  constructor(normalized) {
    this.doc = normalized;
    this.fonts = new Map();
    this.contents = new Map();
  }

  get file() {
    this.reader ??= new PdfFile(() => this.doc.bytes());
    return this.reader;
  }

  get pages() {
    this.pageList ??= this.file.pages();
    return this.pageList;
  }

  /** 저장할 때마다 새 사본을 만들어 원본의 상태를 건드리지 않는다 */
  openFile() {
    return new PdfFile(() => this.doc.bytes());
  }

  fontOf(ref) {
    const key = ref?.num ?? ref;
    if (!this.fonts.has(key)) {
      const dict = this.file.get(ref);
      this.fonts.set(key, dict instanceof Map ? new PdfFont(this.file, dict) : null);
    }
    return this.fonts.get(key);
  }

  /** kinds는 PDFium의 개체 차례와 맞춰 보는 데 쓴다 */
  content(index) {
    if (!this.contents.has(index)) {
      const content = Content.ofPage(this.file, this.pages[index]);
      this.contents.set(
        index,
        readObjects(content, (ref) => this.fontOf(ref)),
      );
      if (this.contents.size > 12) this.contents.delete(this.contents.keys().next().value);
    }
    return this.contents.get(index);
  }

  close() {
    this.doc.close();
  }
}

/** 글자 개체의 글꼴·글자 코드와 이미지의 참조를 읽는다. 폼 안쪽은 「부모/자식」 번호로 적는다 */
export function readObjects(content, fontOf) {
  const texts = new Map();
  const images = new Map();
  const visit = (current, prefix, outer) => {
    const kinds = [];
    const { file } = current;
    new Walker(current, (object) => {
      kinds.push(object.kind);
      const id = prefix + object.index;
      if (object.kind === KIND.TEXT) {
        const font = fontOf(object.font);
        const codes = object.items.flatMap((s) => (s?.bytes ? (font?.split(s.bytes) ?? []) : []));
        texts.set(id, { font, ref: object.font, codes, user: multiply(object.matrix, outer) });
      }
      if (object.kind === KIND.IMAGE && object.ref) images.set(id, object.ref);
      if (object.kind === KIND.FORM && id.split("/").length < 32) {
        const matrix = file.get(object.stream.dict.get("Matrix")) ?? IDENTITY;
        const inner = Content.ofForm(file, object.stream, current);
        kinds.push(visit(inner, id + "/", multiply(multiply(matrix, object.matrix), outer)));
      }
    }).run();
    return kinds;
  };
  return { kinds: visit(content, "", IDENTITY), texts, images };
}

/** PDFium이 읽은 개체 차례를 같은 모양으로 만든다 */
export function objectKinds(api, count, get) {
  const kinds = [];
  for (let i = 0; i < count; i++) {
    const object = get(i);
    const kind = api.FPDFPageObj_GetType(object);
    kinds.push(kind);
    if (kind === KIND.FORM) {
      const inner = api.FPDFFormObj_CountObjects(object);
      kinds.push(objectKinds(api, inner, (k) => api.FPDFFormObj_GetObject(object, k)));
    }
  }
  return kinds;
}
