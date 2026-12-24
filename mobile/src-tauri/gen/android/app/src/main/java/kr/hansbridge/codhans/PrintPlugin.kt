// 코단스 안드로이드판 — 화면(웹)에서 부르는 인쇄 창구: 와이파이 프린터 찾기, USB 케이블 프린터, 문서를 PDF로 바꾸기, 안드로이드 인쇄 서비스, 진행 알림 (2026-12-24)
package kr.hansbridge.codhans

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.print.PageRange
import android.print.PdfWriter
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintDocumentInfo
import android.print.PrintManager
import android.provider.Settings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.net.Inet4Address
import java.net.InetAddress
import java.util.concurrent.Executors

/** 안드로이드 17부터 같은 네트워크의 기기를 찾으려면 필요하다. 모르는 버전에서는 묻지 않는다 */
private const val LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK"
private const val PRINTERS = "_ipp._tcp"
private const val READY_MS = 100L
private const val READY_TRIES = 100
private const val MIL_PER_MM = 1000 / 25.4

@TauriPlugin(
  permissions = [
    Permission(strings = [LOCAL_NETWORK], alias = "network"),
    Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notice"),
  ],
)
class PrintPlugin(private val activity: Activity) : Plugin(activity) {
  private val worker = Executors.newCachedThreadPool()
  private val main = Handler(Looper.getMainLooper())
  private val usb = UsbPrint(activity.applicationContext)
  private var watching = true
  private var printer = ""

  override fun onResume(activity: AppCompatActivity) {
    watching = true
  }

  override fun onStop(activity: AppCompatActivity) {
    watching = false
  }

  /** 자료를 두는 자리. Rust의 printjob.rs와 같은 폴더를 쓴다 */
  private fun spool(invoke: Invoke): File {
    val id = invoke.getArgs().getString("id") ?: ""
    require(id.isNotEmpty() && id.all { it.isLetterOrDigit() || it == '-' }) { "인쇄 자료를 찾을 수 없음" }
    return File(activity.cacheDir, "print/$id")
  }

  private fun background(invoke: Invoke, work: () -> JSObject) {
    worker.execute {
      try {
        invoke.resolve(work())
      } catch (error: Exception) {
        invoke.reject(error.message ?: error.toString())
      }
    }
  }

  /* ── 와이파이 프린터 찾기: 찾는 대로 「found」로 알린다 ── */

  private var search: NsdManager.DiscoveryListener? = null
  private val nsd get() = activity.getSystemService(Context.NSD_SERVICE) as NsdManager

  private fun knowsLocalNetwork() =
    runCatching { activity.packageManager.getPermissionInfo(LOCAL_NETWORK, 0) }.isSuccess

  private fun mayUseNetwork() =
    !knowsLocalNetwork() ||
      activity.checkSelfPermission(LOCAL_NETWORK) == android.content.pm.PackageManager.PERMISSION_GRANTED

  /**
   * 결과: usb(연결된 USB 프린터), network(주변 기기 접근이 허용되었는가).
   * again: 거부한 뒤 다시 허용하려 함. 두 번 거부하면 안드로이드가 더 묻지 않으므로 앱 설정을 연다
   */
  @Command
  fun search(invoke: Invoke) {
    if (mayUseNetwork()) return startSearch(invoke)
    val again = invoke.getArgs().optBoolean("again")
    if (again && !activity.shouldShowRequestPermissionRationale(LOCAL_NETWORK)) {
      val settings = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
      activity.startActivity(settings.setData(Uri.fromParts("package", activity.packageName, null)))
      return startSearch(invoke)
    }
    requestPermissionForAlias("network", invoke, "startSearch")
  }

  @PermissionCallback
  fun startSearch(invoke: Invoke) {
    stopDiscovery()
    if (mayUseNetwork()) {
      val listener = Discovery()
      search = listener
      runCatching { nsd.discoverServices(PRINTERS, NsdManager.PROTOCOL_DNS_SD, listener) }
        .onFailure { search = null }
    }
    invoke.resolve(JSObject().put("usb", usb.list()).put("network", mayUseNetwork()))
  }

  @Command
  fun searchStop(invoke: Invoke) {
    stopDiscovery()
    invoke.resolve()
  }

  private fun stopDiscovery() {
    search?.let { runCatching { nsd.stopServiceDiscovery(it) } }
    search = null
  }

  /** 주소 풀기는 한 번에 하나씩만 된다(안드로이드 13 이하). 찾은 것을 줄 세워 차례로 푼다 */
  private inner class Discovery : NsdManager.DiscoveryListener {
    private val waiting = ArrayDeque<NsdServiceInfo>()
    private var resolving = false

    override fun onServiceFound(service: NsdServiceInfo) {
      main.post {
        waiting.add(service)
        next()
      }
    }

    @Suppress("DEPRECATION")
    private fun next() {
      if (resolving || search !== this) return
      val service = waiting.removeFirstOrNull() ?: return
      resolving = true
      val answer = object : NsdManager.ResolveListener {
        override fun onServiceResolved(info: NsdServiceInfo) = finish { tell(info) }

        override fun onResolveFailed(info: NsdServiceInfo, code: Int) = finish {}
      }
      runCatching { nsd.resolveService(service, answer) }.onFailure { finish {} }
    }

    private fun finish(work: () -> Unit) {
      main.post {
        work()
        resolving = false
        next()
      }
    }

    override fun onDiscoveryStarted(type: String) = Unit
    override fun onDiscoveryStopped(type: String) = Unit
    override fun onServiceLost(service: NsdServiceInfo) = Unit
    override fun onStartDiscoveryFailed(type: String, code: Int) = Unit
    override fun onStopDiscoveryFailed(type: String, code: Int) = Unit
  }

  @Suppress("DEPRECATION")
  private fun hostsOf(info: NsdServiceInfo): List<InetAddress> =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) info.hostAddresses
    else listOfNotNull(info.host)

  private fun tell(info: NsdServiceInfo) {
    val host = hostsOf(info).firstOrNull { it is Inet4Address }?.hostAddress ?: return
    val about = info.attributes.mapValues { (_, value) -> value?.toString(Charsets.UTF_8) ?: "" }
    val queue = about["rp"]?.trimStart('/').takeUnless { it.isNullOrEmpty() } ?: "ipp/print"
    trigger(
      "found",
      JSObject()
        .put("address", "http://$host:${info.port}/$queue")
        .put("name", about["ty"].takeUnless { it.isNullOrEmpty() } ?: info.serviceName)
        .put("uuid", about["UUID"] ?: ""),
    )
  }

  /* ── USB 케이블 ── */

  /** 접근 허용을 받고 프린터의 자기 정보를 읽는다 */
  @Command
  fun usbOpen(invoke: Invoke) {
    val device = invoke.getArgs().getString("device") ?: ""
    usb.allow(device) { allowed ->
      if (allowed) background(invoke) { JSObject().put("identity", usb.identity(device)) }
      else invoke.resolve(JSObject().put("denied", true))
    }
  }

  @Command
  fun usbSend(invoke: Invoke) = background(invoke) {
    val args = invoke.getArgs()
    val name = printer
    usb.send(args.getString("device") ?: "", args.getString("id") ?: "", spool(invoke)) { phase ->
      report(phase, name)
    }
    JSObject()
  }

  @Command
  fun usbStatus(invoke: Invoke) =
    invoke.resolve(JSObject().put("status", usb.status(invoke.getArgs().getString("id") ?: "")))

  @Command
  fun usbCancel(invoke: Invoke) {
    usb.cancel(invoke.getArgs().getString("id") ?: "")
    invoke.resolve()
  }

  @Command
  fun usbLeave(invoke: Invoke) {
    usb.leave(invoke.getArgs().getString("id") ?: "")
    invoke.resolve()
  }

  /* ── 웹페이지 → PDF: 화면 밖 웹뷰에 띄워 A4로 나눈다 ── */

  private fun mils(mm: Double) = Math.round(mm * MIL_PER_MM).toInt()

  private fun paperOf(args: JSObject): PrintAttributes {
    val sides = args.getJSONArray("margins")
    val margins = PrintAttributes.Margins(
      mils(sides.getDouble(3)),
      mils(sides.getDouble(0)),
      mils(sides.getDouble(1)),
      mils(sides.getDouble(2)),
    )
    val a4 = PrintAttributes.MediaSize.ISO_A4
    return PrintAttributes.Builder()
      .setMediaSize(if (args.optBoolean("landscape")) a4.asLandscape() else a4)
      .setResolution(PrintAttributes.Resolution("pdf", "pdf", 600, 600))
      .setMinMargins(margins)
      .setColorMode(PrintAttributes.COLOR_MODE_COLOR)
      .build()
  }

  /** 배경색과 배율은 웹뷰의 인쇄 설정에 없어 문서에 입힌다 */
  private fun dressing(args: JSObject): String {
    val background =
      if (args.optBoolean("background", true)) {
        "*{-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important}"
      } else {
        "*{background:none!important}"
      }
    val zoom = "html{zoom:${args.optDouble("scale", 1.0)}}"
    return """
      (() => {
        const style = document.createElement("style");
        style.textContent = "@media print{$background$zoom}";
        document.head.append(style);
      })()
    """.trimIndent()
  }

  @SuppressLint("SetJavaScriptEnabled")
  @Command
  fun pagePdf(invoke: Invoke) {
    val args = invoke.getArgs()
    val url = args.getString("url") ?: return invoke.reject("주소가 없음")
    val file = runCatching { spool(invoke) }.getOrElse { return invoke.reject(it.message) }
    activity.runOnUiThread {
      val page = WebView(activity)
      page.settings.javaScriptEnabled = true
      page.settings.domStorageEnabled = true
      page.webViewClient = object : WebViewClient() {
        private var started = false

        override fun onPageFinished(view: WebView, address: String) {
          if (started) return
          started = true
          view.evaluateJavascript(dressing(args), null)
          whenReady(view, READY_TRIES) { writePdf(invoke, view, paperOf(args), file) }
        }
      }
      page.loadUrl(url)
    }
  }

  /** 글꼴과 이미지까지 받은 뒤에. 끝내 받지 못하는 것이 있으면 10초 뒤 있는 대로 만든다 */
  private fun whenReady(page: WebView, tries: Int, then: () -> Unit) {
    val ready = "document.fonts.status==='loaded'&&[...document.images].every(i=>i.complete)"
    page.evaluateJavascript(ready) { answer ->
      if (answer == "true" || tries == 0) then()
      else main.postDelayed({ whenReady(page, tries - 1, then) }, READY_MS)
    }
  }

  private fun writePdf(invoke: Invoke, page: WebView, paper: PrintAttributes, file: File) {
    val mode = ParcelFileDescriptor.MODE_READ_WRITE or ParcelFileDescriptor.MODE_CREATE or
      ParcelFileDescriptor.MODE_TRUNCATE
    val target = runCatching { ParcelFileDescriptor.open(file, mode) }
      .getOrElse { return invoke.reject(it.message) }
    PdfWriter.write(page.createPrintDocumentAdapter("문서"), paper, target) { error ->
      target.close()
      page.destroy()
      if (error == null) invoke.resolve() else invoke.reject(error)
    }
  }

  /* ── 안드로이드 인쇄 서비스: 제조사 인쇄 앱과 「PDF로 저장」 ── */

  @Command
  fun service(invoke: Invoke) {
    val args = invoke.getArgs()
    val name = args.getString("name") ?: "문서"
    val file = runCatching { spool(invoke) }.getOrElse { return invoke.reject(it.message) }
    activity.runOnUiThread {
      val manager = activity.getSystemService(Context.PRINT_SERVICE) as PrintManager
      val paper = PrintAttributes.Builder().setMediaSize(PrintAttributes.MediaSize.ISO_A4).build()
      runCatching { manager.print(name, FileAdapter(name, file, args.optInt("pages")), paper) }
        .onSuccess { invoke.resolve() }
        .onFailure { invoke.reject(it.message) }
    }
  }

  private inner class FileAdapter(
    private val name: String,
    private val file: File,
    private val pages: Int,
  ) : PrintDocumentAdapter() {
    override fun onLayout(
      old: PrintAttributes?,
      new: PrintAttributes,
      cancel: CancellationSignal,
      answer: LayoutResultCallback,
      extras: Bundle?,
    ) {
      val info = PrintDocumentInfo.Builder(name)
        .setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT)
        .setPageCount(pages)
        .build()
      answer.onLayoutFinished(info, false)
    }

    override fun onWrite(
      ranges: Array<out PageRange>,
      target: ParcelFileDescriptor,
      cancel: CancellationSignal,
      answer: WriteResultCallback,
    ) {
      worker.execute {
        runCatching {
          file.inputStream().use { from ->
            ParcelFileDescriptor.AutoCloseOutputStream(target).use { from.copyTo(it) }
          }
        }
          .onSuccess { main.post { answer.onWriteFinished(arrayOf(PageRange.ALL_PAGES)) } }
          .onFailure { main.post { answer.onWriteFailed(it.message) } }
      }
    }

    override fun onFinish() {
      file.delete()
    }
  }

  /* ── 진행 알림 ── */

  /** 인쇄를 시작할 때. 알림이 허용되지 않아도 인쇄는 이어진다 */
  @Command
  fun begin(invoke: Invoke) {
    printer = invoke.getArgs().getString("printer") ?: ""
    PrintNotice.begin(activity, printer)
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return invoke.resolve()
    requestPermissionForAlias("notice", invoke, "noticeAnswered")
  }

  @PermissionCallback
  fun noticeAnswered(invoke: Invoke) = invoke.resolve()

  /** 보내기 전에 그만두었거나 만들지 못했을 때 */
  @Command
  fun end(invoke: Invoke) {
    PrintNotice.finish(activity, "인쇄 취소됨", printer, watching = true)
    invoke.resolve()
  }

  /** 직접 전송의 진행. 화면이 꺼져 있어도 Rust가 1초마다 부른다 */
  @Command
  fun notice(invoke: Invoke) {
    val args = invoke.getArgs()
    report(args.getString("phase") ?: "", printer, args.optInt("pages"))
    invoke.resolve()
  }

  private fun report(phase: String, printer: String, pages: Int = 0) {
    val context = activity.applicationContext
    val result = when (phase) {
      "done" -> "인쇄 완료"
      "faulty" -> "인쇄 오류 발생"
      "sent" -> "프린터로 전송 완료"
      "canceled" -> "인쇄 취소됨"
      "aborted" -> "프린터에서 인쇄 중단됨"
      "offline", "other" -> "프린터 연결 안 됨"
      "rejected" -> "인쇄 실패"
      "unclear" -> "전송 결과 확인 필요"
      else -> null
    }
    if (result != null) return PrintNotice.finish(context, result, printer, watching)
    val title = when {
      phase != "print" -> "프린터로 전송 중"
      pages > 0 -> "인쇄 중 · ${pages}쪽"
      else -> "인쇄 중"
    }
    PrintNotice.progress(context, title, printer)
  }
}
