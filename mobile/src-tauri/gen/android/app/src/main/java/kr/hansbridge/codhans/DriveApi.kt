// 코단스 안드로이드판 — 구글 드라이브 로그인: 드라이브 REST(v3)로 폴더 목록·찾기·읽기·저장·만들기·이름 바꾸기·휴지통. 휴대폰이 구글과 바로 주고받고 다른 서버를 거치지 않는다 (2026-12-23)
package kr.hansbridge.codhans

import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.time.Instant
import org.json.JSONArray
import org.json.JSONObject

object DriveApi {
  const val SCOPE = "https://www.googleapis.com/auth/drive"
  const val FOLDER = "application/vnd.google-apps.folder"

  private const val BASE = "https://www.googleapis.com/drive/v3"
  private const val UPLOAD = "https://www.googleapis.com/upload/drive/v3"
  private const val FIELDS =
    "id,name,mimeType,size,modifiedTime,parents,trashed,shortcutDetails(targetId,targetMimeType)"
  private const val ALL_DRIVES = "supportsAllDrives=true"

  class DriveError(val status: Int, message: String) : Exception(message)

  /* ── 요청 ── */

  private fun open(token: String, method: String, url: String): HttpURLConnection {
    val connection = URL(url).openConnection() as HttpURLConnection
    // 안드로이드의 HttpURLConnection은 PATCH를 못 보낸다. 구글 API는 POST + 덮어쓰기 머리글을 받아 준다
    connection.requestMethod = if (method == "PATCH") "POST" else method
    if (method == "PATCH") connection.setRequestProperty("X-HTTP-Method-Override", "PATCH")
    connection.setRequestProperty("Authorization", "Bearer $token")
    connection.connectTimeout = 15_000
    connection.readTimeout = 60_000
    return connection
  }

  private fun call(
    token: String,
    method: String,
    url: String,
    body: ByteArray? = null,
    contentType: String = "application/json; charset=UTF-8",
  ): ByteArray {
    val connection = open(token, method, url)
    if (body != null) {
      connection.doOutput = true
      connection.setRequestProperty("Content-Type", contentType)
      connection.outputStream.use { it.write(body) }
    }
    return answer(connection)
  }

  private fun answer(connection: HttpURLConnection): ByteArray {
    val status = connection.responseCode
    if (status in 200..299) return connection.inputStream.use { it.readBytes() }

    val detail = connection.errorStream?.use { String(it.readBytes()) } ?: ""
    val message = runCatching {
      JSONObject(detail).getJSONObject("error").getString("message")
    }.getOrDefault(detail.take(200))
    throw DriveError(status, message)
  }

  private fun json(token: String, method: String, url: String, body: JSONObject? = null) =
    JSONObject(String(call(token, method, url, body?.toString()?.toByteArray())))

  private fun enc(text: String) = URLEncoder.encode(text, "UTF-8")

  private fun millis(time: String?): Long =
    time?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() } ?: 0L

  /* ── 항목 하나를 화면이 쓰는 모양으로 ── */

  /** 바로가기는 가리키는 대상으로 바꿔 보여 준다. 구글 문서·시트는 열 수 없어 흐리게 */
  fun entry(item: JSONObject): JSObject {
    val shortcut = item.optJSONObject("shortcutDetails")
    val id = shortcut?.optString("targetId") ?: item.getString("id")
    val mime = shortcut?.optString("targetMimeType") ?: item.optString("mimeType")
    val dir = mime == FOLDER
    val parents = item.optJSONArray("parents")
    return JSObject()
      .put("id", id)
      .put("name", item.optString("name"))
      .put("dir", dir)
      .put("google", !dir && mime.startsWith("application/vnd.google-apps."))
      .put("mime", mime)
      .put("size", item.optLong("size", 0))
      .put("mtime", millis(item.optString("modifiedTime")))
      .put("parent", if (parents != null && parents.length() > 0) parents.getString(0) else "")
  }

  /** keep으로 거른 항목만 담는다. fields를 줄이면 많은 항목을 훑을 때 빨라진다 */
  private fun listQuery(
    token: String,
    query: String,
    limit: Int,
    fields: String = FIELDS,
    keep: (JSONObject) -> Boolean = { true },
  ): JSArray {
    val out = JSArray()
    var page: String? = null
    do {
      val url = "$BASE/files?q=${enc(query)}&fields=${enc("nextPageToken,files($fields)")}" +
        "&pageSize=1000&includeItemsFromAllDrives=true&$ALL_DRIVES" +
        (if (fields == FIELDS) "&orderBy=folder,name" else "") +
        (page?.let { "&pageToken=${enc(it)}" } ?: "")
      val result = json(token, "GET", url)
      val files = result.optJSONArray("files") ?: JSONArray()
      for (index in 0 until files.length()) {
        if (out.length() >= limit) return out
        val item = files.getJSONObject(index)
        if (keep(item)) out.put(entry(item))
      }
      page = result.optString("nextPageToken").ifEmpty { null }
    } while (page != null)
    return out
  }

  /* ── 공개 기능 ── */

  fun rootId(token: String): String = json(token, "GET", "$BASE/files/root?fields=id").getString("id")

  /** folder: 폴더 ID, "root"(내 드라이브), "shared"(공유 문서함), "computers"(컴퓨터 — 흔한 이름으로 빨리 찾기) */
  fun list(token: String, folder: String): JSArray {
    if (folder == "computers") return computers(token, quick = true)
    val query = if (folder == "shared") "sharedWithMe and trashed=false"
    else "'$folder' in parents and trashed=false"
    return listQuery(token, query, 5000)
  }

  /**
   * 「컴퓨터」 칸(PC용 구글 드라이브가 올리는 폴더)은 API에 따로 없다.
   * 그 맨 위 폴더는 상위 폴더가 없고 공유할 수 없다. 상위 폴더가 지워져 떨어져 나온 폴더는 공유가 돼서 이것으로 가른다.
   * quick: 흔한 이름(노트북·컴퓨터·PC 등)만 바로 찾는다. 아니면 내 폴더를 모두 훑는다(9만 개에 약 3분)
   */
  fun computers(token: String, quick: Boolean): JSArray {
    val names = listOf("노트북", "컴퓨터", "데스크톱", "PC", "Laptop", "Computer", "Desktop", "Mac")
    val nameQuery = if (quick) " and (" + names.joinToString(" or ") { "name contains '$it'" } + ")"
    else ""
    val query = "'me' in owners and mimeType='$FOLDER' and trashed=false$nameQuery"
    val fields = if (quick) "$FIELDS,capabilities(canShare)"
    else "id,name,mimeType,modifiedTime,parents,capabilities(canShare)"
    return listQuery(token, query, 100_000, fields) { item ->
      item.optJSONArray("parents") == null &&
        item.optJSONObject("capabilities")?.optBoolean("canShare", true) == false
    }
  }

  /** 이름에 낱말이 모두 든 항목. 드라이브는 낱말의 앞부분이 맞는 것만 찾아 준다(「견적」은 「견적서」를 찾고 「적서」는 못 찾는다) */
  fun search(token: String, text: String, limit: Int): JSArray {
    val terms = text.split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" and ") { term ->
      "name contains '" + term.replace("\\", "\\\\").replace("'", "\\'") + "'"
    }
    return listQuery(token, "$terms and trashed=false", limit)
  }

  /** 미리보기가 쓰는 길: folders 차례로 상대 경로(path)를 따라가 처음 나오는 파일의 내용. 폴더에 닿으면 그 안의 index.html */
  fun readNear(token: String, folders: List<String>, path: String): ByteArray? {
    val names = path.split('/').filter { it.isNotEmpty() }
    for (folder in folders) {
      var at: JSObject? = JSObject().put("id", folder).put("dir", true)
      for (name in names) at = at?.takeIf { it.getBoolean("dir") }?.let { child(token, it.getString("id"), name) }
      if (at?.getBoolean("dir") == true) at = child(token, at.getString("id"), "index.html")
      if (at != null) return download(token, at.getString("id"))
    }
    return null
  }

  private fun child(token: String, folder: String, name: String): JSObject? {
    val escaped = name.replace("\\", "\\\\").replace("'", "\\'")
    val found = listQuery(token, "'$folder' in parents and name='$escaped' and trashed=false", 1)
    return if (found.length() > 0) found.getJSONObject(0) as JSObject else null
  }

  /** 로그인한 구글 계정 주소 */
  fun account(token: String): String =
    json(token, "GET", "$BASE/about?fields=${enc("user(emailAddress)")}")
      .getJSONObject("user").optString("emailAddress")

  fun meta(token: String, id: String): JSObject =
    entry(json(token, "GET", "$BASE/files/${enc(id)}?fields=${enc(FIELDS)}&$ALL_DRIVES"))

  fun download(token: String, id: String): ByteArray =
    call(token, "GET", "$BASE/files/${enc(id)}?alt=media&$ALL_DRIVES")

  /** 내용을 바꿔 올린다. 파일 종류(mimeType)는 원래 것을 그대로 쓴다 */
  fun upload(token: String, id: String, bytes: ByteArray): Long {
    val mime = meta(token, id).getString("mime").ifEmpty { "text/plain" }
    val url = "$UPLOAD/files/${enc(id)}?uploadType=media&fields=modifiedTime&$ALL_DRIVES"
    val result = JSONObject(String(call(token, "PATCH", url, bytes, mime)))
    return millis(result.optString("modifiedTime"))
  }

  /** 큰 파일은 올릴 자리를 먼저 받아 흘려 보낸다. 한 번에 보내는 방식은 5MB까지만 받아 준다 */
  fun uploadFile(token: String, id: String, file: File): Long {
    val mime = meta(token, id).getString("mime").ifEmpty { "application/octet-stream" }
    val url = "$UPLOAD/files/${enc(id)}?uploadType=resumable&fields=modifiedTime&$ALL_DRIVES"
    val start = open(token, "PATCH", url)
    start.setRequestProperty("X-Upload-Content-Type", mime)
    start.setRequestProperty("X-Upload-Content-Length", file.length().toString())
    start.doOutput = true
    start.setFixedLengthStreamingMode(0)
    start.outputStream.close()
    answer(start)
    val place = start.getHeaderField("Location") ?: throw DriveError(0, "올릴 자리를 받지 못했어요")

    val send = open(token, "PUT", place)
    send.readTimeout = 120_000
    send.setRequestProperty("Content-Type", mime)
    send.doOutput = true
    send.setFixedLengthStreamingMode(file.length())
    send.outputStream.use { out -> file.inputStream().use { it.copyTo(out) } }
    return millis(JSONObject(String(answer(send))).optString("modifiedTime"))
  }

  fun create(token: String, parent: String, name: String, mime: String): JSObject {
    val body = JSONObject()
      .put("name", name)
      .put("parents", JSONArray().put(parent))
      .put("mimeType", mime)
    return entry(json(token, "POST", "$BASE/files?fields=${enc(FIELDS)}&$ALL_DRIVES", body))
  }

  fun rename(token: String, id: String, name: String): JSObject = entry(
    json(token, "PATCH", "$BASE/files/${enc(id)}?fields=${enc(FIELDS)}&$ALL_DRIVES",
      JSONObject().put("name", name))
  )

  fun trash(token: String, id: String) {
    json(token, "PATCH", "$BASE/files/${enc(id)}?fields=id&$ALL_DRIVES",
      JSONObject().put("trashed", true))
  }

  fun revoke(token: String) {
    runCatching {
      val connection = URL("https://oauth2.googleapis.com/revoke?token=${enc(token)}")
        .openConnection() as HttpURLConnection
      connection.requestMethod = "POST"
      connection.responseCode
    }
  }

  /** 드라이브가 준 영어 오류를 사용자가 알아볼 말로 */
  fun explain(error: Exception): String {
    val status = (error as? DriveError)?.status ?: 0
    val message = error.message ?: ""
    return when {
      message.contains("has not been used") || message.contains("is disabled") ->
        "구글 클라우드에서 Google Drive API가 꺼져 있어요"
      message.contains("binary content") || message.contains("export") ->
        "구글 문서·시트·슬라이드는 이 앱에서 열 수 없어요"
      status == 404 -> "드라이브에서 파일을 찾지 못했어요. 지워졌거나 옮겨졌을 수 있어요"
      status == 403 -> "드라이브가 허락하지 않았어요 — $message"
      error is java.io.IOException -> "인터넷에 연결되지 않았어요 — $message"
      else -> message
    }
  }
}
