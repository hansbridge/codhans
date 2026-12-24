// 코단스 안드로이드판 — 화면(웹)에서 부르는 안드로이드 기능 창구: 모든 파일 접근 권한, 파일 선택 창으로 고른 파일·폴더(구글 드라이브·원드라이브 포함) 열기·저장·둘러보기, 다른 앱에서 「열기」로 받은 파일, 비밀값 잠금, 화면 가장자리 여백, 깃허브 요청 통로, 구글 드라이브 로그인, 전체보기 (2026-12-06, 파일 선택 창·비밀값 잠금 2026-12-10, 드라이브 로그인·전체보기 2026-12-23)
package kr.hansbridge.codhans

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Base64
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.result.ActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.core.content.FileProvider
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.ClearTokenRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.Scope
import com.google.android.gms.tasks.Tasks
import java.io.File
import java.io.FileNotFoundException
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.nio.charset.Charset
import java.nio.charset.CodingErrorAction
import java.util.concurrent.ExecutionException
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

/** 드라이브 항목 주소의 앞머리. 뒤에 드라이브 ID가 온다(drive.js와 짝) */
private const val DRIVE_PREFIX = "gdrive://"

private const val NEED_LOGIN = "구글 드라이브에 다시 연결해 주세요"

/** 화면을 가로로 둘지 기억하는 이름 */
private const val WIDE = "wide"

@TauriPlugin
class EdPlugin(private val activity: Activity) : Plugin(activity) {
  private var webView: WebView? = null
  private var pending: JSObject? = null
  private val worker = Executors.newCachedThreadPool()
  private val resolver get() = activity.contentResolver

  override fun load(webView: WebView) {
    this.webView = webView
    pending = fileOf(activity.intent)
    holdScreen()
    (activity as ComponentActivity).addOnConfigurationChangedListener { holdScreen() }
    watchKeyboard()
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
    return placed(uri, nameOf(uri))
  }

  /** 화면에 주는 파일·폴더 자리. 「모든 파일 접근」을 허용했고 휴대폰 안 파일이면 경로(path)도 줘서 휴대폰 전체에서 연 것과 똑같이 쓴다 */
  private fun placed(uri: Uri, name: String): JSObject =
    JSObject().put("uri", uri.toString()).put("name", name)
      .put("path", if (hasStorage()) DocFiles.realPath(activity, uri) else null)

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
      } catch (error: OutOfMemoryError) {
        invoke.reject("$failed — 파일이 너무 커요")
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
    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
    // 문서 주소를 주면 그 문서가 든 폴더에서, 없으면 Documents에서 창이 열린다.
    // 휴대폰 맨 위는 안드로이드가 고르지 못하게 막아 두어 거기서 열리면 처음부터 막힌 화면이 된다
    val near = invoke.getArgs().optString("near").takeIf { it.isNotEmpty() }
      ?: "content://com.android.externalstorage.documents/document/primary%3ADocuments"
    intent.putExtra(DocumentsContract.EXTRA_INITIAL_URI, Uri.parse(near))
    startActivityForResult(invoke, intent, "pickedFolder")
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
    invoke.resolve(placed(uri, nameOf(uri)))
  }

  /** 폴더는 나무(tree) 권한을 붙잡고, 화면에는 그 맨 위 문서 주소를 준다(아래 항목 주소와 같은 꼴) */
  @ActivityCallback
  fun pickedFolder(invoke: Invoke, result: ActivityResult) {
    val tree = result.data?.data
    if (result.resultCode != Activity.RESULT_OK || tree == null) return invoke.resolve(JSObject())
    keep(tree, result.data!!.flags)
    val folder = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
    invoke.resolve(placed(folder, nameOf(folder)))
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
    val uri = uriArg(invoke)
    if (DocumentsContract.isTreeUri(uri)) {
      DocIndex.forget(activity, DocumentsContract.buildDocumentUriUsingTree(uri, DocumentsContract.getTreeDocumentId(uri)))
    }
    runCatching { resolver.releasePersistableUriPermission(uri, GRANT_FLAGS) }
      .recoverCatching { resolver.releasePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION) }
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

  /** 화면이 나눠 담아 둔 임시 파일(printjob.rs) */
  private fun spoolArg(invoke: Invoke): File {
    val id = invoke.getArgs().getString("file") ?: ""
    require(id.isNotEmpty() && id.all { it.isLetterOrDigit() || it == '-' }) { "저장할 내용이 없어요" }
    return File(activity.cacheDir, "print/$id")
  }

  /** PDF처럼 글자가 아닌 파일을 통째로 바꿔 쓴다 */
  @Command
  fun writeUriFile(invoke: Invoke) {
    val uri = uriArg(invoke)
    background(invoke, "저장하지 못했어요") {
      val file = spoolArg(invoke)
      val stream = runCatching { resolver.openOutputStream(uri, "wt") }.getOrNull()
        ?: resolver.openOutputStream(uri, "w")!!
      stream.use { out -> file.inputStream().use { it.copyTo(out) } }
      JSObject().put("mtime", DocFiles.meta(resolver, uri).optLong("mtime", 0))
    }
  }

  private fun encode(text: String, encoding: String): ByteArray = when (encoding) {
    "UTF-8 BOM" -> byteArrayOf(0xEF.toByte(), 0xBB.toByte(), 0xBF.toByte()) +
      text.toByteArray(Charsets.UTF_8)
    "UTF-16LE" -> byteArrayOf(0xFF.toByte(), 0xFE.toByte()) + text.toByteArray(Charsets.UTF_16LE)
    "UTF-16BE" -> byteArrayOf(0xFE.toByte(), 0xFF.toByte()) + text.toByteArray(Charsets.UTF_16BE)
    "EUC-KR" -> {
      val korean = Charset.forName("MS949")
      require(korean.newEncoder().canEncode(text)) {
        "EUC-KR로 저장할 수 없는 글자가 있어요. 인코딩을 UTF-8로 바꿔 저장하세요"
      }
      text.toByteArray(korean)
    }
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

  /** 미리보기가 쓰는 길: 문서가 든 폴더부터 윗폴더 차례로 상대 경로(path)의 파일을 찾아 내용을 준다. 없으면 data가 비어 있다 */
  @Command
  fun readNear(invoke: Invoke) {
    val args = invoke.getArgs()
    val folders = args.getJSONArray("folders").let { list -> (0 until list.length()).map(list::getString) }
    val path = args.getString("path") ?: ""
    if (folders.firstOrNull()?.startsWith(DRIVE_PREFIX) == true) {
      return drive(invoke) { token ->
        val bytes = DriveApi.readNear(token, folders.map { it.removePrefix(DRIVE_PREFIX) }, path)
        JSObject().put("data", bytes?.let { Base64.encodeToString(it, Base64.NO_WRAP) })
      }
    }
    background(invoke, "파일을 읽지 못했어요") {
      val found = DocFiles.findNear(resolver, folders.map(Uri::parse), path)
      val bytes = found?.let { resolver.openInputStream(it) }?.use { it.readBytes() }
      JSObject().put("data", bytes?.let { Base64.encodeToString(it, Base64.NO_WRAP) })
    }
  }

  /** PC판과 같은 판정: BOM → 글이 아닌 파일 막기(깨진 글자로 열어 저장하면 원본이 망가진다) → UTF-8 → 한글 윈도우 글자(EUC-KR) */
  private fun decode(bytes: ByteArray): Pair<String, String> {
    if (bytes.size >= 3 && bytes[0] == 0xEF.toByte() && bytes[1] == 0xBB.toByte() &&
      bytes[2] == 0xBF.toByte()
    ) {
      return String(bytes, 3, bytes.size - 3, Charsets.UTF_8) to "UTF-8 BOM"
    }
    if (bytes.size >= 2 && bytes[0] == 0xFF.toByte() && bytes[1] == 0xFE.toByte()) {
      return String(bytes, 2, bytes.size - 2, Charsets.UTF_16LE) to "UTF-16LE"
    }
    if (bytes.size >= 2 && bytes[0] == 0xFE.toByte() && bytes[1] == 0xFF.toByte()) {
      return String(bytes, 2, bytes.size - 2, Charsets.UTF_16BE) to "UTF-16BE"
    }
    require((0 until minOf(bytes.size, 8000)).none { bytes[it] == 0.toByte() }) {
      "텍스트 파일이 아니라서 열 수 없어요"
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
      DocFiles.search(resolver, root, query, limit)
    }
  }

  /** 통합검색: 저장해 둔 이름 목록에서 바로 찾고, 목록이 없거나 오래됐으면 뒤에서 훑는다(busy) */
  @Command
  fun findDocs(invoke: Invoke) {
    val args = invoke.getArgs()
    val root = uriArg(invoke)
    val query = args.getString("query") ?: ""
    val limit = args.getInteger("limit", 60)
    val retry = args.getBoolean("retry", false) == true
    background(invoke, "찾지 못했어요") {
      DocIndex.find(activity, root, query, limit, retry)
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

  /* ── 구글 드라이브 로그인: 처음 한 번 구글 동의 화면, 그 뒤로는 구글 플레이 서비스가 토큰을 준다 ── */

  private class NeedLogin : Exception()

  private fun authorization() = Identity.getAuthorizationClient(activity)

  private fun driveRequest() = AuthorizationRequest.builder()
    .setRequestedScopes(listOf(Scope(DriveApi.SCOPE)))
    .build()

  /** 뒤에서 도는 줄(worker)에서만 부른다 */
  private fun driveToken(): String {
    val result = Tasks.await(authorization().authorize(driveRequest()))
    return result.accessToken?.takeIf { !result.hasResolution() } ?: throw NeedLogin()
  }

  private fun clearDriveToken(token: String) {
    runCatching { Tasks.await(authorization().clearToken(ClearTokenRequest.builder().setToken(token).build())) }
  }

  /** 토큰이 만료돼 401이 오면 한 번 버리고 새로 받아 다시 한다 */
  private fun <T> withDrive(work: (String) -> T): T {
    val token = driveToken()
    return try {
      work(token)
    } catch (error: DriveApi.DriveError) {
      if (error.status != 401) throw error
      clearDriveToken(token)
      work(driveToken())
    }
  }

  private fun drive(invoke: Invoke, work: (String) -> JSObject) = worker.execute {
    try {
      invoke.resolve(withDrive(work))
    } catch (error: NeedLogin) {
      invoke.reject(NEED_LOGIN, "NEED_LOGIN")
    } catch (error: ExecutionException) {
      invoke.reject("구글 로그인을 확인하지 못했어요 — ${error.cause?.message ?: error.message}")
    } catch (error: OutOfMemoryError) {
      invoke.reject("파일이 너무 커요")
    } catch (error: Exception) {
      invoke.reject(DriveApi.explain(error))
    }
  }

  private fun driveAccount(token: String) = JSObject()
    .put("rootId", DriveApi.rootId(token))
    .put("account", DriveApi.account(token))

  @Command
  fun driveConnect(invoke: Invoke) {
    authorization().authorize(driveRequest())
      .addOnSuccessListener { result ->
        val consent = result.pendingIntent
        if (result.hasResolution() && consent != null) {
          startIntentSenderForResult(invoke, IntentSenderRequest.Builder(consent).build(), "driveConsented")
        } else {
          drive(invoke, ::driveAccount)
        }
      }
      .addOnFailureListener { error ->
        invoke.reject("구글 로그인을 하지 못했어요 — ${error.message}")
      }
  }

  @ActivityCallback
  fun driveConsented(invoke: Invoke, result: ActivityResult) {
    if (result.resultCode != Activity.RESULT_OK) {
      return invoke.reject("구글 드라이브 로그인을 마치지 않았어요", "CANCELED")
    }
    drive(invoke, ::driveAccount)
  }

  @Command
  fun driveDisconnect(invoke: Invoke) = drive(invoke) { token ->
    DriveApi.revoke(token)
    clearDriveToken(token)
    JSObject()
  }

  @Command
  fun driveList(invoke: Invoke) {
    val folder = invoke.getArgs().getString("folder") ?: "root"
    drive(invoke) { token -> JSObject().put("entries", DriveApi.list(token, folder)) }
  }

  /** 이름을 바꾼 컴퓨터까지 찾는 전체 훑기. 몇 분 걸려 화면이 뒤에서 가끔 부른다 */
  @Command
  fun driveComputers(invoke: Invoke) = drive(invoke) { token ->
    JSObject().put("entries", DriveApi.computers(token, quick = false))
  }

  @Command
  fun driveSearch(invoke: Invoke) {
    val args = invoke.getArgs()
    val text = args.getString("query") ?: ""
    val limit = args.getInteger("limit", 400)
    drive(invoke) { token -> JSObject().put("entries", DriveApi.search(token, text, limit)) }
  }

  /** 여러 항목을 나란히 묻는다. 지워졌으면 null, 잠깐 끊겼으면 빈 객체(화면은 「바뀌지 않음」으로 본다) */
  @Command
  fun driveMeta(invoke: Invoke) {
    val ids = invoke.getArgs().getJSONArray("ids")
    drive(invoke) { token ->
      val asked = (0 until ids.length()).map { index ->
        worker.submit<Any> {
          try {
            DriveApi.meta(token, ids.getString(index))
          } catch (error: DriveApi.DriveError) {
            if (error.status == 404) org.json.JSONObject.NULL else JSObject()
          } catch (error: Exception) {
            JSObject()
          }
        }
      }
      val items = JSArray()
      asked.forEach { items.put(it.get()) }
      JSObject().put("items", items)
    }
  }

  @Command
  fun driveRead(invoke: Invoke) {
    val args = invoke.getArgs()
    val id = args.getString("id") ?: ""
    val forced = args.getString("encoding", null)
    drive(invoke) { token ->
      val meta = DriveApi.meta(token, id)
      val bytes = DriveApi.download(token, id)
      val (text, encoding) =
        if (forced == "EUC-KR") String(bytes, Charset.forName("MS949")) to "EUC-KR" else decode(bytes)
      JSObject()
        .put("text", text)
        .put("encoding", encoding)
        .put("size", bytes.size)
        .put("mtime", meta.getLong("mtime"))
        .put("entry", meta)
    }
  }

  @Command
  fun driveReadData(invoke: Invoke) {
    val id = invoke.getArgs().getString("id") ?: ""
    drive(invoke) { token ->
      val mime = DriveApi.meta(token, id).getString("mime")
      val data = Base64.encodeToString(DriveApi.download(token, id), Base64.NO_WRAP)
      JSObject().put("url", "data:$mime;base64,$data")
    }
  }

  @Command
  fun driveWrite(invoke: Invoke) {
    val args = invoke.getArgs()
    val id = args.getString("id") ?: ""
    val bytes = encode(args.getString("text") ?: "", args.getString("encoding") ?: "UTF-8")
    drive(invoke) { token -> JSObject().put("mtime", DriveApi.upload(token, id, bytes)) }
  }

  @Command
  fun driveWriteFile(invoke: Invoke) {
    val id = invoke.getArgs().getString("id") ?: ""
    drive(invoke) { token ->
      JSObject().put("mtime", DriveApi.uploadFile(token, id, spoolArg(invoke)))
    }
  }

  @Command
  fun driveCreate(invoke: Invoke) {
    val args = invoke.getArgs()
    val parent = args.getString("parent") ?: "root"
    val name = args.getString("name") ?: "새 파일.md"
    val mime = if (args.getBoolean("dir", false) == true) DriveApi.FOLDER
    else MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase())
      ?: "text/plain"
    drive(invoke) { token -> JSObject().put("entry", DriveApi.create(token, parent, name, mime)) }
  }

  @Command
  fun driveRename(invoke: Invoke) {
    val args = invoke.getArgs()
    val id = args.getString("id") ?: ""
    val name = args.getString("name") ?: ""
    drive(invoke) { token -> JSObject().put("entry", DriveApi.rename(token, id, name)) }
  }

  @Command
  fun driveTrash(invoke: Invoke) {
    val id = invoke.getArgs().getString("id") ?: ""
    drive(invoke) { token ->
      DriveApi.trash(token, id)
      JSObject()
    }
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

  /** 상태 표시줄·제스처 줄 글자색을 앱 테마에 맞춘다(휴대폰 설정의 테마와 다를 수 있다) */
  @Command
  fun barStyle(invoke: Invoke) {
    val dark = invoke.getArgs().getBoolean("dark", true) == true
    activity.runOnUiThread {
      WindowCompat.getInsetsController(activity.window, activity.window.decorView).apply {
        isAppearanceLightStatusBars = !dark
        isAppearanceLightNavigationBars = !dark
      }
    }
    invoke.resolve()
  }

  /* ── 전체보기: 상태 표시줄과 탐색 막대까지 감춘다. 가장자리를 쓸면 잠깐 나왔다 저절로 들어간다 ── */

  private var fullscreen = false

  @Command
  fun fullscreen(invoke: Invoke) {
    fullscreen = invoke.getArgs().getBoolean("on", false) == true
    activity.runOnUiThread {
      WindowCompat.getInsetsController(activity.window, activity.window.decorView).apply {
        systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        if (fullscreen) hide(WindowInsetsCompat.Type.systemBars())
        else show(WindowInsetsCompat.Type.systemBars())
      }
    }
    invoke.resolve()
  }

  /** 가장자리 손잡이 자리만 「뒤로 가기」 쓸기에서 뺀다. 자리는 웹 화면 단위(CSS px)로 받는다 */
  @Command
  fun edgeHandles(invoke: Invoke) {
    val view = webView ?: return invoke.resolve()
    val density = activity.resources.displayMetrics.density
    val spots = invoke.getArgs().getJSONArray("spots")
    val rects = (0 until spots.length()).map { index ->
      val spot = spots.getJSONObject(index)
      val (left, top, right, bottom) = listOf("left", "top", "right", "bottom")
        .map { (spot.getDouble(it) * density).toInt() }
      Rect(left, top, right, bottom)
    }
    activity.runOnUiThread { ViewCompat.setSystemGestureExclusionRects(view, rects) }
    invoke.resolve()
  }

  private var keyboard = 0

  /**
   * 키보드가 오르내리면 화면에 알려 아래 여백을 다시 재게 한다.
   * 웹뷰 판마다 키보드를 다루는 방식이 달라, 웹뷰에는 키보드가 없는 것으로 넘기고 화면이 직접 비킨다
   */
  private fun watchKeyboard() {
    ViewCompat.setOnApplyWindowInsetsListener(activity.findViewById(android.R.id.content)) { _, insets ->
      val height = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      if (height != keyboard) {
        keyboard = height
        trigger("insets", JSObject())
      }
      WindowInsetsCompat.Builder(insets).setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE).build()
    }
  }

  /** 화면 가장자리(상태 표시줄·제스처 줄·키보드) 여백. 웹 화면 단위(CSS px)로 준다 */
  @Command
  fun insets(invoke: Invoke) {
    val view = webView ?: return invoke.resolve(JSObject())
    val density = activity.resources.displayMetrics.density
    // 전체보기는 카메라 구멍 옆까지 문서를 채운다
    val edges = WindowInsetsCompat.Type.systemBars() or
      (if (fullscreen) 0 else WindowInsetsCompat.Type.displayCutout())
    val bars = ViewCompat.getRootWindowInsets(view)?.getInsets(edges)
    invoke.resolve(
      JSObject()
        .put("top", (bars?.top ?: 0) / density)
        .put("bottom", maxOf(bars?.bottom ?: 0, keyboard) / density)
        .put("left", (bars?.left ?: 0) / density)
        .put("right", (bars?.right ?: 0) / density)
        .put("typing", keyboard > 0)
        .put("turnable", turnable)
    )
  }

  /* ── 가로·세로 전환 ── */

  private val screen = activity.getSharedPreferences("screen", Context.MODE_PRIVATE)

  /** 휴대폰 폭에서만 돌린다. 펼친 폴더블·태블릿·다중 창은 안드로이드가 앱의 요청을 받아 주지 않아 시스템에 맡긴다 */
  private val turnable
    get() = activity.resources.configuration.smallestScreenWidthDp < 600 && !activity.isInMultiWindowMode

  /** 휴대폰을 기울여도 화면이 따라 돌지 않는다. 사용자가 버튼으로 고른 방향을 앱을 다시 켜도 지킨다 */
  private fun holdScreen() {
    activity.requestedOrientation = when {
      !turnable -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
      screen.getBoolean(WIDE, false) -> ActivityInfo.SCREEN_ORIENTATION_USER_LANDSCAPE
      else -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
    }
  }

  @Command
  fun turn(invoke: Invoke) {
    val wide = activity.resources.configuration.orientation == Configuration.ORIENTATION_LANDSCAPE
    screen.edit().putBoolean(WIDE, !wide).apply()
    activity.runOnUiThread { holdScreen() }
    invoke.resolve()
  }

  /** 닫을 것이 없을 때의 「뒤로 가기」: 앱을 끝내지 않고 뒤로 보내, 돌아오면 쓰던 화면 그대로다 */
  @Command
  fun leave(invoke: Invoke) {
    activity.runOnUiThread { activity.moveTaskToBack(true) }
    invoke.resolve()
  }

  /* ── 다른 앱으로 열기 ── */

  /** 코단스가 다루지 않는 형식(워드·압축 파일 등)이나 PDF를 다른 앱에 넘긴다. 고르는 창에서 코단스는 뺀다 */
  @Command
  fun openWith(invoke: Invoke) {
    val place = invoke.getArgs().getString("place") ?: ""
    try {
      val uri =
        if (place.startsWith("content:")) Uri.parse(place)
        else FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", File(place))
      val ext = nameOf(uri).substringAfterLast('.', "").lowercase()
      val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: resolver.getType(uri) ?: "*/*"
      val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      activity.startActivity(
        Intent.createChooser(view, null)
          .putExtra(Intent.EXTRA_EXCLUDE_COMPONENTS, arrayOf(activity.componentName))
      )
      invoke.resolve()
    } catch (error: IllegalArgumentException) {
      invoke.reject("다른 앱으로 넘길 수 없는 자리에 있는 파일이에요")
    } catch (error: SecurityException) {
      invoke.reject(NO_ACCESS, "NO_ACCESS")
    }
  }
}
