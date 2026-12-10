// 코단스 안드로이드판 — 화면(웹)에서 부르는 안드로이드 기능 창구: 모든 파일 접근 권한, 파일 선택 창으로 고른 파일·폴더(구글 드라이브·원드라이브 포함) 열기·저장·둘러보기, 다른 앱에서 「열기」로 받은 파일, 비밀값 잠금, 화면 가장자리 여백, 깃허브 요청 통로 (2026-12-06, 파일 선택 창·비밀값 잠금 2026-12-10)
package kr.hansbridge.editor

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.webkit.WebView
import androidx.activity.result.ActivityResult
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.FileNotFoundException
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.nio.charset.Charset
import java.nio.charset.CodingErrorAction
import java.util.concurrent.Executors

/** 깃허브 요청 통로가 보낼 수 있는 곳: 로그인·API·원본 파일·코단스 릴리스(새 판 확인) */
private val GITHUB_HOSTS = listOf(
  "https://github.com/login/",
  "https://api.github.com/",
  "https://raw.githubusercontent.com/",
  "https://github.com/hansbridge/codhans/releases/",
)

private const val GRANT_FLAGS = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION

/** 화면은 이 말(「다시 골라」)을 보고 그 자리에서 「다시 고르기」를 띄운다 */
private const val NO_ACCESS = "권한이 사라졌어요 — 다시 골라 주세요"

@TauriPlugin
class EdPlugin(private val activity: Activity) : Plugin(activity) {
  private var webView: WebView? = null
  private var pending: JSObject? = null
  private val worker = Executors.newCachedThreadPool()
  private val resolver get() = activity.contentResolver

  override fun load(webView: WebView) {
    this.webView = webView
    pending = fileOf(activity.intent)
  }

  /** 앱이 떠 있는 동안 다른 앱에서 「열기」로 파일을 넘겨받으면 화면에 알린다 */
  override fun onNewIntent(intent: Intent) {
    fileOf(intent)?.let { trigger("opened", it) }
  }

  private fun fileOf(intent: Intent?): JSObject? {
    val uri = when (intent?.action) {
      Intent.ACTION_VIEW, Intent.ACTION_EDIT -> intent.data
      Intent.ACTION_SEND -> intent.getParcelableExtra(Intent.EXTRA_STREAM)
      else -> null
    } ?: return null
    keep(uri, intent?.flags ?: 0)
    return JSObject().put("uri", uri.toString()).put("name", nameOf(uri))
  }

  /** 받은 권한을 앱을 다시 켜도 쓰게 붙잡는다. 보낸 쪽이 허락하지 않았으면 이번만 쓴다 */
  private fun keep(uri: Uri, flags: Int) {
    runCatching { resolver.takePersistableUriPermission(uri, flags and GRANT_FLAGS) }
  }

  private fun nameOf(uri: Uri): String {
    if (uri.scheme == "file") return uri.lastPathSegment ?: "문서"
    runCatching {
      resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
        ?.use { if (it.moveToFirst()) return it.getString(0) }
    }
    return uri.lastPathSegment?.substringAfterLast('/') ?: "문서"
  }

  /** 파일 일은 느린 곳(구글 드라이브 등)도 있어 뒤에서 돌린다. 권한이 사라졌으면 NO_ACCESS로 알린다 */
  private fun background(invoke: Invoke, failed: String, work: () -> JSObject) {
    worker.execute {
      try {
        invoke.resolve(work())
      } catch (error: SecurityException) {
        invoke.reject(NO_ACCESS, "NO_ACCESS")
      } catch (error: FileNotFoundException) {
        invoke.reject("$failed — 파일이 없어요. 지워졌거나 옮겨졌을 수 있어요")
      } catch (error: Exception) {
        invoke.reject("$failed — ${error.message}")
      }
    }
  }

  private fun uriArg(invoke: Invoke, name: String = "uri"): Uri =
    Uri.parse(invoke.getArgs().getString(name) ?: "")

  /* ── 모든 파일 접근: 휴대폰 안 폴더 전체를 PC처럼 둘러보려면 필요하다(고르지 않고 쓰는 길) ── */

  private fun hasStorage(): Boolean =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) Environment.isExternalStorageManager()
    else activity.checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
      android.content.pm.PackageManager.PERMISSION_GRANTED

  @Command
  fun storageAccess(invoke: Invoke) {
    invoke.resolve(
      JSObject()
        .put("granted", hasStorage())
        .put("root", Environment.getExternalStorageDirectory().absolutePath)
    )
  }

  @Command
  fun requestStorage(invoke: Invoke) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION)
        .setData(Uri.parse("package:${activity.packageName}"))
      activity.startActivity(intent)
    } else {
      activity.requestPermissions(
        arrayOf(
          android.Manifest.permission.READ_EXTERNAL_STORAGE,
          android.Manifest.permission.WRITE_EXTERNAL_STORAGE,
        ),
        7,
      )
    }
    invoke.resolve()
  }

  /* ── 파일 선택 창: 파일·폴더를 고르면 권한을 붙잡아 두고 같은 자리에 저장한다 ── */

  @Command
  fun pickFile(invoke: Invoke) {
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .setType("*/*")
    startActivityForResult(invoke, intent, "picked")
  }

  @Command
  fun pickFolder(invoke: Invoke) {
    startActivityForResult(invoke, Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), "pickedFolder")
  }

  @Command
  fun createFile(invoke: Invoke) {
    val name = invoke.getArgs().getString("name") ?: "새 문서.md"
    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
      .addCategory(Intent.CATEGORY_OPENABLE)
      .setType("text/plain")
      .putExtra(Intent.EXTRA_TITLE, name)
    startActivityForResult(invoke, intent, "picked")
  }

  @ActivityCallback
  fun picked(invoke: Invoke, result: ActivityResult) {
    val uri = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || uri == null) return invoke.resolve(JSObject())
    keep(uri, result.data!!.flags)
    invoke.resolve(JSObject().put("uri", uri.toString()).put("name", nameOf(uri)))
  }

  /** 폴더는 나무(tree) 권한을 붙잡고, 화면에는 그 맨 위 문서 주소를 준다(아래 항목 주소와 같은 꼴) */
  @ActivityCallback
  fun pickedFolder(invoke: Invoke, result: ActivityResult) {
    val tree = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || tree == null) return invoke.resolve(JSObject())
    keep(tree, result.data!!.flags)
    val folder = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
    invoke.resolve(JSObject().put("uri", folder.toString()).put("name", nameOf(folder)))
  }

  /** 붙잡아 둔 권한 목록(파일 주소·폴더 나무 주소). 최근 목록에서 권한이 사라진 항목을 가린다 */
  @Command
  fun persistedUris(invoke: Invoke) {
    val uris = JSArray()
    resolver.persistedUriPermissions.forEach { uris.put(it.uri.toString()) }
    invoke.resolve(JSObject().put("uris", uris))
  }

  @Command
  fun releaseUri(invoke: Invoke) {
    runCatching { resolver.releasePersistableUriPermission(uriArg(invoke), GRANT_FLAGS) }
      .recoverCatching { resolver.releasePersistableUriPermission(uriArg(invoke), Intent.FLAG_GRANT_READ_URI_PERMISSION) }
    invoke.resolve()
  }

  @Command
  fun readUri(invoke: Invoke) {
    val uri = uriArg(invoke)
    val forced = invoke.getArgs().getString("encoding", null)
    background(invoke, "파일을 읽지 못했어요") {
      val bytes = resolver.openInputStream(uri)!!.use { it.readBytes() }
      val (text, encoding) =
        if (forced == "EUC-KR") String(bytes, Charset.forName("MS949")) to "EUC-KR" else decode(bytes)
      val meta = DocFiles.meta(resolver, uri)
      JSObject()
        .put("text", text)
        .put("encoding", encoding)
        .put("size", bytes.size)
        .put("mtime", meta.optLong("mtime", 0))
        .put("name", meta.optString("name").ifEmpty { nameOf(uri) })
    }
  }

  /** 고친 시각은 쓴 뒤 다시 물어 돌려준다. 바깥 바뀜 감지가 방금 저장한 것을 바깥 변경으로 보지 않게 */
  @Command
  fun writeUri(invoke: Invoke) {
    val args = invoke.getArgs()
    val uri = uriArg(invoke)
    val bytes = encode(args.getString("text") ?: "", args.getString("encoding") ?: "UTF-8")
    background(invoke, "저장하지 못했어요") {
      // "wt" = 기존 내용을 지우고 쓴다. 구글 드라이브처럼 "wt"를 못 받는 곳은 "w"로
      val stream = runCatching { resolver.openOutputStream(uri, "wt") }.getOrNull()
        ?: resolver.openOutputStream(uri, "w")!!
      stream.use { it.write(bytes) }
      JSObject().put("mtime", DocFiles.meta(resolver, uri).optLong("mtime", 0))
    }
  }

  private fun encode(text: String, encoding: String): ByteArray = when (encoding) {
    "UTF-8 BOM" -> byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()) +
      text.toByteArray(Charsets.UTF_8)
    "EUC-KR" -> text.toByteArray(Charset.forName("MS949"))
    else -> text.toByteArray(Charsets.UTF_8)
  }

  /** 그림 파일은 글자로 못 읽어서, 화면이 바로 그릴 수 있는 data 주소로 넘긴다 */
  @Command
  fun readUriData(invoke: Invoke) {
    val uri = uriArg(invoke)
    background(invoke, "이미지를 읽지 못했어요") {
      val bytes = resolver.openInputStream(uri)!!.use { it.readBytes() }
      val mime = resolver.getType(uri) ?: "application/octet-stream"
      JSObject().put("url", "data:$mime;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP))
    }
  }

  /** PC판과 같은 판정: BOM → UTF-8(틀린 바이트 없음) → 한글 윈도우 글자(EUC-KR) */
  private fun decode(bytes: ByteArray): Pair<String, String> {
    if (bytes.size >= 3 && bytes[0] == 0xEF.toByte() && bytes[1] == 0xBB.toByte() &&
      bytes[2] == 0xBF.toByte()
    ) {
      return String(bytes, 3, bytes.size - 3, Charsets.UTF_8) to "UTF-8 BOM"
    }
    val strict = Charsets.UTF_8.newDecoder()
      .onMalformedInput(CodingErrorAction.REPORT)
      .onUnmappableCharacter(CodingErrorAction.REPORT)
    return runCatching { strict.decode(ByteBuffer.wrap(bytes)).toString() to "UTF-8" }
      .getOrElse { String(bytes, Charset.forName("MS949")) to "EUC-KR" }
  }

  /* ── 고른 폴더 둘러보기 ── */

  @Command
  fun listDocs(invoke: Invoke) {
    val folder = uriArg(invoke)
    background(invoke, "폴더를 읽지 못했어요") {
      JSObject().put("entries", DocFiles.list(resolver, folder))
    }
  }

  @Command
  fun searchDocs(invoke: Invoke) {
    val args = invoke.getArgs()
    val root = uriArg(invoke)
    val query = args.getString("query") ?: ""
    val limit = args.getInteger("limit", 400)
    background(invoke, "찾지 못했어요") {
      JSObject().put("entries", DocFiles.search(resolver, root, query, limit))
    }
  }

  /** 여러 주소의 상태를 한 번에(바깥 바뀜 감지·즐겨찾기·최근 목록) */
  @Command
  fun docMeta(invoke: Invoke) {
    val uris = invoke.getArgs().getJSONArray("uris")
    background(invoke, "파일 상태를 읽지 못했어요") {
      val items = JSArray()
      for (index in 0 until uris.length()) items.put(DocFiles.meta(resolver, Uri.parse(uris.getString(index))))
      JSObject().put("items", items)
    }
  }

  @Command
  fun createDoc(invoke: Invoke) {
    val args = invoke.getArgs()
    val parent = uriArg(invoke, "parent")
    val name = args.getString("name") ?: "새 파일.md"
    val dir = args.getBoolean("dir", false) == true
    background(invoke, "만들지 못했어요") {
      DocFiles.meta(resolver, DocFiles.create(resolver, parent, name, dir))
    }
  }

  @Command
  fun renameDoc(invoke: Invoke) {
    val uri = uriArg(invoke)
    val name = invoke.getArgs().getString("name") ?: ""
    background(invoke, "이름을 바꾸지 못했어요") {
      DocFiles.meta(resolver, DocFiles.rename(resolver, uri, name))
    }
  }

  /* ── 비밀값: 깃허브 토큰을 키 저장소 열쇠로 잠가 둔다 ── */

  @Command
  fun secretSave(invoke: Invoke) {
    val args = invoke.getArgs()
    val name = args.getString("name") ?: ""
    val value = args.getString("value") ?: ""
    background(invoke, "암호화해 저장하지 못했어요") {
      Secrets.save(activity, name, value)
      JSObject()
    }
  }

  @Command
  fun secretLoad(invoke: Invoke) {
    val name = invoke.getArgs().getString("name") ?: ""
    background(invoke, "암호화된 값을 읽지 못했어요") {
      JSObject().put("value", Secrets.load(activity, name))
    }
  }

  @Command
  fun secretDelete(invoke: Invoke) {
    Secrets.delete(activity, invoke.getArgs().getString("name") ?: "")
    invoke.resolve()
  }

  /* ── 깃허브(읽기 전용): 화면은 github.com 로그인 주소를 직접 부를 수 없어(CORS) 여기서 대신 보낸다 ── */

  @Command
  fun githubRequest(invoke: Invoke) {
    val args = invoke.getArgs()
    val url = args.getString("url", "") ?: ""
    if (GITHUB_HOSTS.none { url.startsWith(it) }) return invoke.reject("깃허브 주소가 아니에요")
    val method = args.getString("method", "GET") ?: "GET"
    val token = args.getString("token", "") ?: ""
    val body = args.getString("body", "") ?: ""
    val binary = args.optBoolean("binary", false)
    worker.execute {
      try {
        val connection = URL(url).openConnection() as HttpURLConnection
        connection.requestMethod = method
        connection.connectTimeout = 15_000
        connection.readTimeout = 60_000
        connection.setRequestProperty("Accept", args.getString("accept", "application/json") ?: "application/json")
        connection.setRequestProperty("User-Agent", "CodHans")
        if (token.isNotEmpty()) connection.setRequestProperty("Authorization", "Bearer $token")
        if (method == "POST") {
          connection.doOutput = true
          connection.setRequestProperty("Content-Type", "application/json")
          connection.outputStream.use { it.write(body.toByteArray()) }
        }
        val status = connection.responseCode
        val stream = if (status in 200..299) connection.inputStream else connection.errorStream
        val bytes = stream?.use { it.readBytes() } ?: ByteArray(0)
        val text = if (binary) Base64.encodeToString(bytes, Base64.NO_WRAP) else String(bytes)
        invoke.resolve(JSObject().put("status", status).put("body", text))
      } catch (error: Exception) {
        invoke.reject("인터넷에 연결되지 않았어요 — ${error.message}")
      }
    }
  }

  /** 웹 주소를 휴대폰 브라우저로 연다(깃허브 로그인, 미리보기 속 링크, 새 판 받기) */
  @Command
  fun openLink(invoke: Invoke) {
    val url = invoke.getArgs().getString("url") ?: ""
    if (!url.startsWith("https://") && !url.startsWith("http://")) return invoke.reject("웹 주소가 아니에요")
    activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    invoke.resolve()
  }

  /** 앱을 켤 때 다른 앱에서 「열기」로 받은 파일. 한 번 넘기면 비운다 */
  @Command
  fun opened(invoke: Invoke) {
    invoke.resolve(JSObject().put("file", pending))
    pending = null
  }

  /** 화면 가장자리(상태 표시줄·제스처 줄) 여백. 웹 화면 단위(CSS px)로 준다 */
  @Command
  fun insets(invoke: Invoke) {
    val view = webView ?: return invoke.resolve(JSObject())
    val density = activity.resources.displayMetrics.density
    val bars = ViewCompat.getRootWindowInsets(view)
      ?.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
    invoke.resolve(
      JSObject()
        .put("top", (bars?.top ?: 0) / density)
        .put("bottom", (bars?.bottom ?: 0) / density)
        .put("left", (bars?.left ?: 0) / density)
        .put("right", (bars?.right ?: 0) / density)
    )
  }
}
