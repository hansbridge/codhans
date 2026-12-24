// PDF 편집에서 나는 오류. code로 처리를 가르고 message는 사용자에게 그대로 보일 수 있다
export class PdfEditError extends Error {
  constructor(code, message, detail, stack) {
    super(message);
    this.name = "PdfEditError";
    this.code = code;
    this.detail = detail;
    if (stack) this.stack = stack;
  }
}
