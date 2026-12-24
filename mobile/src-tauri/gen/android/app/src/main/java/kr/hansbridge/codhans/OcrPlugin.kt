package kr.hansbridge.codhans

import android.app.Activity
import android.graphics.BitmapFactory
import android.graphics.Rect
import android.util.Base64
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.android.gms.tasks.Tasks
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.korean.KoreanTextRecognizerOptions
import org.json.JSONArray
import java.util.concurrent.Executors

@TauriPlugin
class OcrPlugin(activity: Activity) : Plugin(activity) {
  private val worker = Executors.newSingleThreadExecutor()

  @Command
  fun recognize(invoke: Invoke) {
    worker.execute {
      try {
        recognizePage(invoke)
      } catch (error: IllegalArgumentException) {
        invoke.reject("쪽 이미지를 읽을 수 없습니다", "invalid_image")
      } catch (error: Exception) {
        invoke.reject("글자 인식 작업 오류", "mlkit_ocr")
      }
    }
  }

  private fun recognizePage(invoke: Invoke) {
    val data = requireNotNull(invoke.getArgs().getString("image"))
    val bytes = Base64.decode(data, Base64.DEFAULT)
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    require(bounds.outWidth > 0 && bounds.outHeight > 0)
    if (bounds.outWidth.toLong() * bounds.outHeight > 16_000_000L) {
      invoke.reject("쪽 이미지의 상한은 1,600만 픽셀입니다", "image_too_large")
      return
    }
    val bitmap = requireNotNull(BitmapFactory.decodeByteArray(bytes, 0, bytes.size))
    try {
      TextRecognition.getClient(KoreanTextRecognizerOptions.Builder().build()).use { engine ->
        // 쪽을 한 장씩 처리해 디코딩한 비트맵이 겹쳐 쌓이지 않게 한다.
        val text = Tasks.await(engine.process(InputImage.fromBitmap(bitmap, 0)))
        val lines = JSONArray()
        for (block in text.textBlocks) {
          for (line in block.lines) {
            val words = JSONArray()
            for (word in line.elements) {
              val rect = word.boundingBox ?: continue
              words.put(JSObject().apply {
                put("text", word.text)
                put("rect", coordinates(rect))
                if (word.confidence > 0f) put("confidence", word.confidence.toDouble())
              })
            }
            lines.put(JSObject().apply {
              put("text", line.text)
              line.boundingBox?.let { put("rect", coordinates(it)) }
              put("words", words)
            })
          }
        }
        invoke.resolve(JSObject().apply {
          put("width", bitmap.width)
          put("height", bitmap.height)
          put("language", "ko")
          put("lines", lines)
        })
      }
    } finally {
      bitmap.recycle()
    }
  }

  private fun coordinates(rect: Rect) =
    JSONArray(listOf(rect.left, rect.top, rect.width(), rect.height()))
}
