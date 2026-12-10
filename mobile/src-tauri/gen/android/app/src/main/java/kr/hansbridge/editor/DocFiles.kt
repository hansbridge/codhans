// 코단스 안드로이드판 — 파일 선택 창으로 고른 폴더(content:// 문서 나무) 다루기: 목록·찾기·상태·만들기·이름 바꾸기. 구글 드라이브·원드라이브도 같은 길로 (2026-12-10)
package kr.hansbridge.editor

import android.content.ContentResolver
import android.database.Cursor
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.webkit.MimeTypeMap
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import java.io.FileNotFoundException

object DocFiles {
  private val COLUMNS = arrayOf(
    Document.COLUMN_DOCUMENT_ID,
    Document.COLUMN_DISPLAY_NAME,
    Document.COLUMN_MIME_TYPE,
    Document.COLUMN_SIZE,
    Document.COLUMN_LAST_MODIFIED,
  )

  /** 찾기가 훑는 폴더 수 상한. 구글 드라이브처럼 느린 곳에서 끝없이 돌지 않게 */
  private const val SEARCH_FOLDERS = 3000

  private fun entry(cursor: Cursor, uri: Uri) = JSObject()
    .put("uri", uri.toString())
    .put("name", cursor.getString(1) ?: "")
    .put("dir", cursor.getString(2) == Document.MIME_TYPE_DIR)
    .put("size", if (cursor.isNull(3)) 0 else cursor.getLong(3))
    .put("mtime", if (cursor.isNull(4)) 0 else cursor.getLong(4))

  /** 폴더(나무 안 문서 주소)의 바로 아래 항목들 */
  private fun children(resolver: ContentResolver, folder: Uri, each: (Cursor, Uri) -> Unit) {
    val list = DocumentsContract.buildChildDocumentsUriUsingTree(folder, DocumentsContract.getDocumentId(folder))
    resolver.query(list, COLUMNS, null, null, null)?.use { cursor ->
      while (cursor.moveToNext()) {
        each(cursor, DocumentsContract.buildDocumentUriUsingTree(folder, cursor.getString(0)))
      }
    }
  }

  fun list(resolver: ContentResolver, folder: Uri): JSArray {
    val out = JSArray()
    children(resolver, folder) { cursor, uri -> out.put(entry(cursor, uri)) }
    return out
  }

  /** 이름에 query가 든 항목을 하위 폴더까지. 찾은 항목에는 윗폴더 주소(parent)를 붙인다 */
  fun search(resolver: ContentResolver, root: Uri, query: String, limit: Int): JSArray {
    val out = JSArray()
    val folders = ArrayDeque(listOf(root))
    var visited = 0
    while (folders.isNotEmpty() && visited < SEARCH_FOLDERS && out.length() < limit) {
      val folder = folders.removeFirst()
      visited++
      children(resolver, folder) { cursor, uri ->
        val item = entry(cursor, uri)
        if (item.getBoolean("dir")) folders.addLast(uri)
        if (out.length() < limit && item.getString("name").contains(query, ignoreCase = true)) {
          out.put(item.put("parent", folder.toString()))
        }
      }
    }
    return out
  }

  /**
   * 상태: ok(이름·폴더 여부·크기·고친 시각), gone(없어짐), denied(권한이 사라짐 — 다시 골라야 함).
   * 인터넷이 끊긴 것처럼 잠깐 못 읽으면 error
   */
  fun meta(resolver: ContentResolver, uri: Uri): JSObject = try {
    resolver.query(uri, COLUMNS, null, null, null)?.use { cursor ->
      if (cursor.moveToFirst()) entry(cursor, uri).put("state", "ok") else null
    } ?: JSObject().put("state", "gone")
  } catch (error: SecurityException) {
    JSObject().put("state", "denied")
  } catch (error: FileNotFoundException) {
    JSObject().put("state", "gone")
  } catch (error: IllegalArgumentException) {
    JSObject().put("state", "gone")
  } catch (error: Exception) {
    JSObject().put("state", "error")
  }

  /** 이름 끝을 보고 종류를 정한다. 모르는 끝(.md 등)은 octet-stream으로 — 제공자가 .txt를 덧붙이지 않게 */
  fun create(resolver: ContentResolver, parent: Uri, name: String, dir: Boolean): Uri {
    val mime = if (dir) Document.MIME_TYPE_DIR
    else MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
      ?: "application/octet-stream"
    return DocumentsContract.createDocument(resolver, parent, mime, name)
      ?: throw IllegalStateException("이 폴더에는 새로 만들 수 없어요")
  }

  /** 제공자에 따라 이름을 바꾸면 주소도 바뀐다. 바뀐 주소를 돌려준다 */
  fun rename(resolver: ContentResolver, uri: Uri, name: String): Uri =
    DocumentsContract.renameDocument(resolver, uri, name) ?: uri
}
