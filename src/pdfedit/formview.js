// 양식 입력 칸 그리기: PDFium은 쪽을 그릴 때 입력 칸의 상자와 값을 빼므로 그 위에 덧그린다 (2026-12-25)

const ANNOTATIONS = 1;

/** 입력 칸의 모양을 새로 만들면 문서가 바뀔 수 있어, 저장에 쓰지 않는 문서를 따로 연다 */
export class FormView {
  /** 양식이 없는 문서면 null */
  static of(engine, source) {
    const has = engine.api.FPDF_GetFormType(source.doc.handle) > 0;
    return has ? new FormView(engine, source.doc.again()) : null;
  }

  constructor({ api }, doc) {
    this.api = api;
    this.doc = doc;
    this.info = api.PDFiumExt_OpenFormFillInfo();
    this.form = api.PDFiumExt_InitFormFillEnvironment(doc.handle, this.info);
    this.index = -1;
  }

  /** 마지막에 그린 쪽은 열어 둔다. 확대하거나 넘겨 볼 때 같은 쪽을 거듭 그린다 */
  page(index) {
    if (this.index !== index) {
      this.leave();
      this.shown = this.doc.loadPage(index);
      this.api.FORM_OnAfterLoadPage(this.shown, this.form);
      this.index = index;
    }
    return this.shown;
  }

  leave() {
    if (this.index < 0) return;
    this.api.FORM_OnBeforeClosePage(this.shown, this.form);
    this.api.FPDF_ClosePage(this.shown);
    this.index = -1;
  }

  /** rotate는 이 앱에서 더 돌린 각도, place는 비트맵에서 쪽이 놓이는 [x, y, 너비, 높이] */
  draw(bitmap, { index, rotate }, place, flags) {
    const turned = (((rotate / 90) % 4) + 4) % 4;
    const page = this.page(index);
    this.api.FPDF_FFLDraw(this.form, bitmap, page, ...place, turned, flags | ANNOTATIONS);
  }

  close() {
    this.leave();
    this.api.PDFiumExt_ExitFormFillEnvironment(this.form);
    this.api.PDFiumExt_CloseFormFillInfo(this.info);
    this.doc.close();
  }
}
