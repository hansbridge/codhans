// 코단스 안드로이드판 — USB 케이블로 연결한 프린터: 찾기, 접근 허용 받기, 지원 형식 읽기, 인쇄 자료 전송 (2026-12-24)
package kr.hansbridge.codhans

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.usb.UsbConstants
import android.hardware.usb.UsbDevice
import android.hardware.usb.UsbDeviceConnection
import android.hardware.usb.UsbEndpoint
import android.hardware.usb.UsbInterface
import android.hardware.usb.UsbManager
import android.os.Build
import androidx.core.content.ContextCompat
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import java.io.File

private const val ALLOW = "kr.hansbridge.codhans.USB_PRINTER"
/** 프린터 등급 요청(USB 프린터 표준): 장치 정보, 상태 */
private const val FROM_PRINTER = 0xA1
private const val GET_DEVICE_ID = 0
private const val GET_PORT_STATUS = 1
private const val ASK_MS = 3000
private const val PIECE = 16 * 1024
/** IPP-over-USB 프로토콜. 인쇄 자료를 그대로 보내는 자리가 아니다 */
private const val IPP_PROTOCOL = 4

private const val PAPER_OUT = 0x20
private const val NO_ERROR = 0x08

class UsbPrint(private val context: Context) {
  private val manager = context.getSystemService(Context.USB_SERVICE) as UsbManager
  private val jobs = HashMap<String, Job>()

  /** 자료를 받는 자리: 프린터 등급 인터페이스와 보내는 통로 */
  private class Port(val face: UsbInterface, val out: UsbEndpoint)

  private fun portOf(device: UsbDevice): Port? {
    for (index in 0 until device.interfaceCount) {
      val face = device.getInterface(index)
      val isPrinter = face.interfaceClass == UsbConstants.USB_CLASS_PRINTER
      if (!isPrinter || face.interfaceProtocol == IPP_PROTOCOL) continue
      for (at in 0 until face.endpointCount) {
        val end = face.getEndpoint(at)
        val isBulk = end.type == UsbConstants.USB_ENDPOINT_XFER_BULK
        if (isBulk && end.direction == UsbConstants.USB_DIR_OUT) return Port(face, end)
      }
    }
    return null
  }

  fun list(): JSArray {
    val found = JSArray()
    for (device in manager.deviceList.values) {
      if (portOf(device) == null) continue
      val name = listOfNotNull(device.manufacturerName, device.productName).joinToString(" ")
      found.put(
        JSObject()
          .put("device", device.deviceName)
          .put("id", "usb-${device.vendorId}-${device.productId}")
          .put("name", name.ifBlank { "USB 프린터" }),
      )
    }
    return found
  }

  private fun find(name: String): UsbDevice? = manager.deviceList[name]

  /** 안드로이드가 기기마다 접근 허용을 묻는다. 이미 허용했으면 바로 이어진다 */
  fun allow(name: String, then: (Boolean) -> Unit) {
    val device = find(name) ?: return then(false)
    if (manager.hasPermission(device)) return then(true)
    val receiver = object : BroadcastReceiver() {
      override fun onReceive(from: Context, intent: Intent) {
        context.unregisterReceiver(this)
        then(manager.hasPermission(device))
      }
    }
    val filter = IntentFilter(ALLOW)
    ContextCompat.registerReceiver(context, receiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
    val mutable = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
    val answer = Intent(ALLOW).setPackage(context.packageName)
    manager.requestPermission(device, PendingIntent.getBroadcast(context, 0, answer, mutable))
  }

  private fun <T> connected(name: String, work: (UsbDeviceConnection, Port) -> T): T {
    val device = find(name) ?: error("USB 케이블 연결 확인 필요")
    val port = portOf(device) ?: error("인쇄 자료를 받을 수 없는 기기")
    val connection = manager.openDevice(device) ?: error("USB 프린터 접근 허용 필요")
    try {
      check(connection.claimInterface(port.face, true)) { "다른 앱에서 사용 중인 프린터" }
      connection.setInterface(port.face)
      return work(connection, port)
    } finally {
      connection.releaseInterface(port.face)
      connection.close()
    }
  }

  /** 프린터가 알려 주는 자기 정보. 「MFG:Samsung;CMD:SPL,URF;MDL:M203x」 같은 글이다 */
  fun identity(name: String): String =
    connected(name) { connection, port ->
      val reply = ByteArray(1024)
      val place = (port.face.id shl 8) or port.face.alternateSetting
      val read =
        connection.controlTransfer(FROM_PRINTER, GET_DEVICE_ID, 0, place, reply, reply.size, ASK_MS)
      if (read > 2) String(reply, 2, read - 2, Charsets.ISO_8859_1) else ""
    }

  /* ── 전송 ── */

  /** 진행 상황. 이름은 직접 전송(ipp.rs)의 단계와 같다 */
  private class Job(val total: Long) {
    @Volatile var phase = "connect"
    @Volatile var sent = 0L
    @Volatile var reasons = emptyList<String>()
    @Volatile var detail = ""
    @Volatile var canceled = false
    @Volatile var connection: UsbDeviceConnection? = null
  }

  fun send(name: String, id: String, file: File, onChange: (String) -> Unit) {
    val job = Job(file.length())
    synchronized(jobs) { jobs[id] = job }
    Thread {
      try {
        connected(name) { connection, port -> transfer(job, connection, port, file) }
        job.phase = if (job.canceled) "canceled" else "sent"
      } catch (error: Exception) {
        job.detail = error.message ?: ""
        job.phase = when {
          job.canceled -> "canceled"
          job.sent > 0 -> "aborted"
          else -> "rejected"
        }
      }
      file.delete()
      onChange(job.phase)
    }.start()
  }

  /** 용지가 없으면 프린터가 받기를 멈추므로 제한 시간 없이 기다린다. 취소하면 연결을 닫아 깨운다 */
  private fun transfer(job: Job, connection: UsbDeviceConnection, port: Port, file: File) {
    job.connection = connection
    job.phase = "send"
    val watcher = Thread { watch(job, connection, port) }.apply { start() }
    try {
      file.inputStream().use { input ->
        val piece = ByteArray(PIECE)
        while (!job.canceled) {
          val size = input.read(piece)
          if (size < 0) break
          var from = 0
          while (from < size) {
            val moved = connection.bulkTransfer(port.out, piece, from, size - from, 0)
            check(moved > 0) { "USB 전송이 끊김" }
            from += moved
            job.sent += moved
          }
        }
      }
    } finally {
      job.connection = null
      watcher.interrupt()
      watcher.join()
    }
  }

  private fun watch(job: Job, connection: UsbDeviceConnection, port: Port) {
    val status = ByteArray(1)
    try {
      while (true) {
        val read = connection.controlTransfer(
          FROM_PRINTER, GET_PORT_STATUS, 0, port.face.id, status, 1, ASK_MS,
        )
        val bits = status[0].toInt()
        job.reasons = when {
          read < 1 -> emptyList()
          bits and PAPER_OUT != 0 -> listOf("media-empty-error")
          bits and NO_ERROR == 0 -> listOf("other-error")
          else -> emptyList()
        }
        Thread.sleep(700)
      }
    } catch (stopped: InterruptedException) {
      job.reasons = emptyList()
    }
  }

  fun status(id: String): JSObject? {
    val job = synchronized(jobs) { jobs[id] } ?: return null
    val reasons = JSArray()
    job.reasons.forEach { reasons.put(it) }
    // 막힌 이유가 있으면 인쇄 단계로 보여 용지 없음 같은 안내가 나오게 한다
    val phase = if (job.phase == "send" && job.reasons.isNotEmpty()) "print" else job.phase
    return JSObject()
      .put("phase", phase).put("sent", job.sent).put("total", job.total)
      .put("pages", 0).put("reasons", reasons).put("detail", job.detail)
  }

  fun cancel(id: String) {
    val job = synchronized(jobs) { jobs[id] } ?: return
    job.canceled = true
    job.connection?.close()
  }

  fun leave(id: String) {
    synchronized(jobs) { jobs.remove(id) }
  }
}
