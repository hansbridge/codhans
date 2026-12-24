// 코단스 안드로이드판 — 화면 엔진의 인쇄 자료를 PDF 파일로 받기. 결과를 받는 콜백은 이 묶음(android.print) 안에서만 만들 수 있다 (2026-12-24)
package android.print;

import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.ParcelFileDescriptor;

public final class PdfWriter {
  /** error가 null이면 성공 */
  public interface Done {
    void onDone(String error);
  }

  private PdfWriter() {}

  public static void write(
      PrintDocumentAdapter adapter,
      PrintAttributes attributes,
      ParcelFileDescriptor target,
      Done done) {
    adapter.onStart();
    adapter.onLayout(
        null,
        attributes,
        new CancellationSignal(),
        new PrintDocumentAdapter.LayoutResultCallback() {
          @Override
          public void onLayoutFinished(PrintDocumentInfo info, boolean changed) {
            writePages(adapter, target, done);
          }

          @Override
          public void onLayoutFailed(CharSequence error) {
            finish(adapter, done, String.valueOf(error));
          }
        },
        new Bundle());
  }

  private static void writePages(
      PrintDocumentAdapter adapter, ParcelFileDescriptor target, Done done) {
    adapter.onWrite(
        new PageRange[] {PageRange.ALL_PAGES},
        target,
        new CancellationSignal(),
        new PrintDocumentAdapter.WriteResultCallback() {
          @Override
          public void onWriteFinished(PageRange[] pages) {
            finish(adapter, done, null);
          }

          @Override
          public void onWriteFailed(CharSequence error) {
            finish(adapter, done, String.valueOf(error));
          }
        });
  }

  private static void finish(PrintDocumentAdapter adapter, Done done, String error) {
    adapter.onFinish();
    done.onDone(error);
  }
}
