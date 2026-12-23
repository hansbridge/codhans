// 코단스 안드로이드판 — 파일 선택 창으로 고른 폴더(content:// 문서 나무) 다루기: 목록·찾기·상태·만들기·이름 바꾸기. 구글 드라이브·원드라이브도 같은 길로 (2026-12-10)
package kr.hansbridge.codhans

import android.content.ContentResolver
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.os.Environment
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import java.io.File
import java.io.FileNotFoundException
import java.util.concurrent.ConcurrentHashMap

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

  fun entry(cursor: Cursor, uri: Uri) = JSObject()
    .put("uri", uri.toString())
    .put("name", cursor.getString(1) ?: "")
    .put("dir", cursor.getString(2) == Document.MIME_TYPE_DIR)
    .put("size", if (cursor.isNull(3)) 0 else cursor.getLong(3))
    .put("mtime", if (cursor.isNull(4)) 0 else cursor.getLong(4))

  /** 구글 드라이브 같은 제공자는 처음 물으면 「불러오는 중」 표시와 함께 일부만 준다. 다 올 때까지 다시 묻는다 */
  private const val LOADING_TRIES = 12
  private const val LOADING_WAIT_MS = 400L

  /** 폴더(나무 안 문서 주소)의 바로 아래 항목들 */
  fun children(resolver: ContentResolver, folder: Uri, each: (Cursor, Uri) -> Unit) {
    val list = DocumentsContract.buildChildDocumentsUriUsingTree(folder, DocumentsContract.getDocumentId(folder))
    for (attempt in 1..LOADING_TRIES) {
      resolver.query(list, COLUMNS, null, null, null)?.use { cursor ->
        val loading = cursor.extras?.getBoolean(DocumentsContract.EXTRA_LOADING) == true
        if (loading && attempt < LOADING_TRIES) return@use
        while (cursor.moveToNext()) {
          each(cursor, DocumentsContract.buildDocumentUriUsingTree(folder, cursor.getString(0)))
        }
        return
      } ?: return
      SystemClock.sleep(LOADING_WAIT_MS)
    }
  }

  fun list(resolver: ContentResolver, folder: Uri): JSArray {
    val out = JSArray()
    children(resolver, folder) { cursor, uri -> out.put(entry(cursor, uri)) }
    return out
  }

  /** 이름에 query가 든 항목을 하위 폴더까지. 찾은 항목에는 윗폴더 주소(parent)를, above에는 거기까지 거친 폴더들을 준다 */
  fun search(resolver: ContentResolver, root: Uri, query: String, limit: Int): JSObject {
    val out = JSArray()
    val seen = HashMap<String, JSObject>()
    val above = LinkedHashMap<String, JSObject>()
    val folders = ArrayDeque(listOf(root))
    var visited = 0
    while (folders.isNotEmpty() && visited < SEARCH_FOLDERS && out.length() < limit) {
      val folder = folders.removeFirst()
      visited++
      children(resolver, folder) { cursor, uri ->
        val item = entry(cursor, uri).put("parent", folder.toString())
        if (item.getBoolean("dir")) {
          folders.addLast(uri)
          seen[uri.toString()] = item
        }
        if (out.length() < limit && item.getString("name").contains(query, ignoreCase = true)) {
          out.put(item)
          var at = seen[folder.toString()]
          while (at != null && above.put(at.getString("uri"), at) == null) at = seen[at.getString("parent")]
        }
      }
    }
    return JSObject().put("entries", out).put("above", JSArray(above.values))
  }

  /** 미리보기 한 번에 같은 폴더를 여러 번 묻지 않게 목록을 잠깐 쥔다 */
  private const val LISTING_MS = 5_000L

  private class Listing(val at: Long, val items: Map<String, Pair<Uri, Boolean>>)

  private val listings = ConcurrentHashMap<String, Listing>()

  private fun listing(resolver: ContentResolver, folder: Uri): Map<String, Pair<Uri, Boolean>> {
    val now = SystemClock.elapsedRealtime()
    listings[folder.toString()]?.let { if (now - it.at < LISTING_MS) return it.items }
    val items = HashMap<String, Pair<Uri, Boolean>>()
    children(resolver, folder) { cursor, uri ->
      items[cursor.getString(1) ?: ""] = uri to (cursor.getString(2) == Document.MIME_TYPE_DIR)
    }
    listings.values.removeIf { now - it.at >= LISTING_MS }
    listings[folder.toString()] = Listing(now, items)
    return items
  }

  /** folders 차례로 상대 경로를 따라가 처음 나오는 파일. 폴더에 닿으면 그 안의 index.html */
  fun findNear(resolver: ContentResolver, folders: List<Uri>, path: String): Uri? {
    val names = path.split('/').filter { it.isNotEmpty() }
    return folders.firstNotNullOfOrNull { folder ->
      names.fold<String, Pair<Uri, Boolean>?>(folder to true) { at, name ->
        if (at?.second == true) listing(resolver, at.first)[name] else null
      }?.let { (uri, dir) -> if (dir) listing(resolver, uri)["index.html"]?.first else uri }
    }
  }

  /** 파일 선택 창의 휴대폰 안 파일·폴더 주소를 실제 경로로. 읽을 수 없거나 인터넷 저장소면 null */
  fun realPath(context: Context, uri: Uri): String? = runCatching {
    val path = when (uri.authority) {
      "com.android.externalstorage.documents" -> {
        val (volume, inside) = DocumentsContract.getDocumentId(uri).split(':', limit = 2)
        val base = if (volume == "primary") Environment.getExternalStorageDirectory().path else "/storage/$volume"
        "$base/$inside".trimEnd('/')
      }
      "com.android.providers.downloads.documents" ->
        DocumentsContract.getDocumentId(uri).takeIf { it.startsWith("raw:") }?.removePrefix("raw:")
          ?: dataColumn(context, uri)
      "com.android.providers.media.documents", "media" -> dataColumn(context, uri)
      else -> if (uri.scheme == "file") uri.path else null
    }
    path?.takeIf { File(it).canRead() }
  }.getOrNull()

  /** 미디어 저장소가 아는 실제 경로. 파일 선택 창 주소는 미디어 주소로 바꿔 묻는다 */
  private fun dataColumn(context: Context, uri: Uri): String? {
    val media = if (uri.authority == "media") uri else MediaStore.getMediaUri(context, uri) ?: return null
    return context.contentResolver.query(media, arrayOf(MediaStore.MediaColumns.DATA), null, null, null)
      ?.use { if (it.moveToFirst()) it.getString(0) else null }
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
