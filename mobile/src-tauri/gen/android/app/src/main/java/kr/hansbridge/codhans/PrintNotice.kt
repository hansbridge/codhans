// 코단스 안드로이드판 — 인쇄 알림: 보내는 동안 화면이 꺼져도 전송이 이어지게 붙잡고, 결과를 알림으로 남긴다 (2026-12-24)
package kr.hansbridge.codhans

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

private const val CHANNEL = "print"
private const val ONGOING = 41
private const val RESULT = 42
private const val TITLE = "title"
private const val PRINTER = "printer"
private const val AWAKE_MS = 10 * 60 * 1000L

class PrintNotice : Service() {
  private var awake: PowerManager.WakeLock? = null

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val title = intent?.getStringExtra(TITLE) ?: "인쇄 준비 중"
    val shown = build(this, title, intent?.getStringExtra(PRINTER) ?: "", ongoing = true)
    val type =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_SHORT_SERVICE
      } else {
        0
      }
    ServiceCompat.startForeground(this, ONGOING, shown, type)
    if (awake == null) {
      val power = getSystemService(Context.POWER_SERVICE) as PowerManager
      awake = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "codhans:print")
        .apply { acquire(AWAKE_MS) }
    }
    return START_NOT_STICKY
  }

  /** 짧은 작업용 알림은 3분까지만 허용된다. 프린터가 받은 작업은 앱과 관계없이 이어진다 */
  override fun onTimeout(startId: Int) = stopSelf()

  override fun onDestroy() {
    awake?.takeIf { it.isHeld }?.release()
    awake = null
    super.onDestroy()
  }

  companion object {
    private var last = ""
    /** 보내고 있는 인쇄 수. 하나가 끝나도 나머지를 보내는 동안은 붙잡고 있는다 */
    private var going = 0
    private var results = 0

    /** 앱이 화면에 있을 때만 시작할 수 있다. 시작하지 못해도 인쇄는 그대로 한다 */
    fun begin(context: Context, printer: String) {
      last = ""
      going++
      val intent = Intent(context, PrintNotice::class.java)
        .putExtra(TITLE, "인쇄 준비 중").putExtra(PRINTER, printer)
      runCatching { ContextCompat.startForegroundService(context, intent) }
    }

    fun progress(context: Context, title: String, printer: String) {
      if (title == last) return
      last = title
      runCatching { manager(context).notify(ONGOING, build(context, title, printer, ongoing = true)) }
    }

    /** 결과. 화면을 보고 있으면 진행 카드가 알려 주므로 알림은 남기지 않는다 */
    fun finish(context: Context, title: String, printer: String, watching: Boolean) {
      last = ""
      going = maxOf(0, going - 1)
      if (going == 0) context.stopService(Intent(context, PrintNotice::class.java))
      runCatching {
        if (going == 0) manager(context).cancel(ONGOING)
        if (!watching) {
          manager(context).notify(RESULT + results++, build(context, title, printer, ongoing = false))
        }
      }
    }

    private fun manager(context: Context) =
      context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    private fun build(
      context: Context,
      title: String,
      printer: String,
      ongoing: Boolean,
    ): Notification {
      manager(context).createNotificationChannel(
        NotificationChannel(CHANNEL, "인쇄", NotificationManager.IMPORTANCE_LOW),
      )
      val open = PendingIntent.getActivity(
        context,
        0,
        Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
        PendingIntent.FLAG_IMMUTABLE,
      )
      return NotificationCompat.Builder(context, CHANNEL)
        .setSmallIcon(R.drawable.ic_print)
        .setContentTitle(title)
        .setContentText(printer)
        .setContentIntent(open)
        .setOngoing(ongoing)
        .setAutoCancel(!ongoing)
        .build()
    }
  }
}
