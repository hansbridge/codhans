// 코단스 안드로이드판 — 통합검색용 이름 목록: 고른 폴더(구글 드라이브·원드라이브 등)의 하위 폴더를 뒤에서 훑어 이름만 휴대폰에 저장해 두고, 찾을 때는 저장한 목록부터 바로 보인다 (2026-12-23)
package kr.hansbridge.codhans

import android.content.Context
import android.net.Uri
import app.tauri.plugin.JSArray
import app.tauri.plugin.JSObject
import java.io.File
import java.security.MessageDigest
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream
import kotlin.concurrent.thread

object DocIndex {
  /** 이보다 오래된 목록은 보여 주면서 뒤에서 다시 훑는다 */
  private const val FRESH_MS = 10 * 60_000L
  /** 훑다가 실패한 폴더를 곧바로 다시 훑지 않는다 */
  private const val RETRY_MS = 15_000L
  private const val MAX_FOLDERS = 20_000
  private const val READERS = 4

  private class Item(
    val uri: String,
    val parent: String,
    val name: String,
    val dir: Boolean,
    val size: Long,
    val mtime: Long,
  )

  private class Listing(val items: List<Item>, val at: Long)

  private class Crawl {
    val items: MutableList<Item> = Collections.synchronizedList(ArrayList())
    val folders = AtomicInteger()
    val missed = AtomicInteger()

    fun snapshot(): List<Item> = synchronized(items) { items.toList() }
  }

  private class Failure(val reason: String, val at: Long)

  private val kept = ConcurrentHashMap<String, Listing>()
  private val running = ConcurrentHashMap<String, Crawl>()
  private val failures = ConcurrentHashMap<String, Failure>()

  /**
   * 이름에 낱말이 모두 든 항목. busy면 아직 훑는 중이라 화면이 조금 뒤 다시 묻는다.
   * above는 찾은 항목까지 거친 폴더들(위치 표시용), folders는 지금까지 훑은 폴더 수
   */
  fun find(context: Context, root: Uri, query: String, limit: Int, retry: Boolean): JSObject {
    val key = root.toString()
    val old = kept[key] ?: load(context, key)?.also { kept[key] = it }
    val now = System.currentTimeMillis()
    val failure = failures[key]?.takeIf { !retry && now - it.at < RETRY_MS }
    if (failure == null && (retry || old == null || now - old.at > FRESH_MS)) start(context, key, root)

    val crawl = running[key]
    val terms = query.lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
    val all = (old?.items ?: emptyList()) + (crawl?.snapshot() ?: emptyList())
    return answer(all, terms, limit)
      .put("busy", crawl != null)
      .put("folders", crawl?.folders?.get() ?: 0)
      .put("error", failure?.reason)
  }

  private fun answer(all: List<Item>, terms: List<String>, limit: Int): JSObject {
    val dirs = HashMap<String, Item>()
    all.forEach { if (it.dir) dirs[it.uri] = it }
    val found = LinkedHashMap<String, Item>()
    for (item in all) {
      if (found.size >= limit) break
      val name = item.name.lowercase()
      if (terms.all { it in name }) found[item.uri] = item
    }
    val above = LinkedHashMap<String, Item>()
    for (item in found.values) {
      var at = dirs[item.parent]
      while (at != null && above.put(at.uri, at) == null) at = dirs[at.parent]
    }
    return JSObject()
      .put("entries", JSArray(found.values.map(::json)))
      .put("above", JSArray(above.values.map(::json)))
  }

  private fun json(item: Item) = JSObject()
    .put("uri", item.uri)
    .put("parent", item.parent)
    .put("name", item.name)
    .put("dir", item.dir)
    .put("size", item.size)
    .put("mtime", item.mtime)

  /* ── 훑기: 폴더 몇 개를 나란히 읽는다 ── */

  private fun start(context: Context, key: String, root: Uri) {
    val crawl = Crawl()
    if (running.putIfAbsent(key, crawl) != null) return
    failures.remove(key)
    thread(isDaemon = true, priority = Thread.MIN_PRIORITY) {
      try {
        walk(context, root, key, crawl)
        if (!failures.containsKey(key)) keep(context, key, crawl)
      } finally {
        running.remove(key)
      }
    }
  }

  private fun walk(context: Context, root: Uri, key: String, crawl: Crawl) {
    val readers = Executors.newFixedThreadPool(READERS)
    val waiting = AtomicInteger(1)
    val finished = CountDownLatch(1)

    fun visit(folder: Uri) {
      readers.execute {
        try {
          crawl.folders.incrementAndGet()
          DocFiles.children(context.contentResolver, folder) { cursor, uri ->
            val entry = DocFiles.entry(cursor, uri)
            val dir = entry.getBoolean("dir")
            crawl.items += Item(
              uri.toString(), folder.toString(), entry.getString("name"), dir,
              entry.getLong("size"), entry.getLong("mtime"),
            )
            if (dir && crawl.folders.get() + waiting.get() < MAX_FOLDERS) {
              waiting.incrementAndGet()
              visit(uri)
            }
          }
        } catch (error: SecurityException) {
          failed(folder == root, key, "NO_ACCESS", crawl)
        } catch (error: Exception) {
          failed(folder == root, key, error.message ?: "", crawl)
        } finally {
          if (waiting.decrementAndGet() == 0) finished.countDown()
        }
      }
    }

    visit(root)
    finished.await()
    readers.shutdown()
  }

  private fun failed(whole: Boolean, key: String, reason: String, crawl: Crawl) {
    crawl.missed.incrementAndGet()
    if (whole) failures[key] = Failure(reason, System.currentTimeMillis())
  }

  /** 중간에 못 읽은 폴더가 있으면(인터넷 끊김 등) 옛 목록을 함께 두고, 다음에 찾을 때 다시 훑는다 */
  private fun keep(context: Context, key: String, crawl: Crawl) {
    val fresh = crawl.snapshot()
    val whole = crawl.missed.get() == 0
    val items = if (whole) fresh else (fresh + (kept[key]?.items ?: emptyList())).distinctBy { it.uri }
    val listing = Listing(items, if (whole) System.currentTimeMillis() else 0L)
    kept[key] = listing
    runCatching { save(context, key, listing) }
  }

  /* ── 휴대폰에 저장: 폴더마다 압축한 글 파일 하나. 첫 줄은 훑은 시각 ── */

  private fun fileOf(context: Context, key: String): File {
    val hash = MessageDigest.getInstance("SHA-256").digest(key.toByteArray())
      .joinToString("") { "%02x".format(it) }.take(32)
    return File(File(context.filesDir, "docindex").apply { mkdirs() }, "$hash.gz")
  }

  private fun save(context: Context, key: String, listing: Listing) {
    GZIPOutputStream(fileOf(context, key).outputStream()).bufferedWriter().use { out ->
      out.appendLine(listing.at.toString())
      for (item in listing.items) {
        val name = item.name.replace(Regex("[\t\r\n]"), " ")
        out.appendLine("${item.uri}\t${item.parent}\t${item.dir}\t${item.size}\t${item.mtime}\t$name")
      }
    }
  }

  private fun load(context: Context, key: String): Listing? {
    val file = fileOf(context, key)
    if (!file.exists()) return null
    return runCatching {
      GZIPInputStream(file.inputStream()).bufferedReader().useLines { lines ->
        val rows = lines.iterator()
        val at = rows.next().toLong()
        val items = rows.asSequence().map { it.split('\t', limit = 6) }.map { (uri, parent, dir, size, mtime, name) ->
          Item(uri, parent, name, dir.toBoolean(), size.toLong(), mtime.toLong())
        }.toList()
        Listing(items, at)
      }
    }.getOrNull()
  }

  private operator fun <T> List<T>.component6(): T = this[5]

  /** 폴더 권한을 놓으면 저장한 이름 목록도 지운다 */
  fun forget(context: Context, root: Uri) {
    kept.remove(root.toString())
    fileOf(context, root.toString()).delete()
  }
}
