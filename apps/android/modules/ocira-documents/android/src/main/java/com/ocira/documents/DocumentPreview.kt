package com.ocira.documents

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream

internal class DocumentTooLarge : IOException()
internal data class DocumentPreview(val size: Int, val text: String?)

/**
 * Never seek or rely on available()/OpenableColumns.SIZE: remote document
 * providers commonly supply only a pipe. Count the real bytes, but retain
 * at most a UTF-8 prefix. text uses UTF-16 units to match JS string.slice.
 */
internal fun readPreview(stream: InputStream, text: Boolean): DocumentPreview = stream.use { input ->
  val maxBytes = 10 * 1024 * 1024
  val maxChars = 32_000
  val prefixLimit = (maxChars + 2) * 4
  val prefix = if (text) ByteArrayOutputStream() else null
  val buffer = ByteArray(16 * 1024)
  var total = 0
  while (true) {
    if (Thread.currentThread().isInterrupted) throw IOException("Read cancelled")
    val read = input.read(buffer, 0, minOf(buffer.size, maxBytes - total + 1))
    if (read == -1) break
    if (read == 0) throw IOException("Provider did not return data")
    total += read
    if (total > maxBytes) throw DocumentTooLarge()
    if (prefix != null && prefix.size() < prefixLimit) {
      prefix.write(buffer, 0, minOf(read, prefixLimit - prefix.size()))
    }
  }
  val preview = prefix?.toString("UTF-8")?.removePrefix("\uFEFF")?.let { raw ->
    if (raw.length <= maxChars) raw else {
      val end = if (raw[maxChars - 1].isHighSurrogate()) maxChars - 1 else maxChars
      raw.substring(0, end) + "\n…（内容过长，已截断前 ${end} 字符）"
    }
  }
  DocumentPreview(total, preview)
}
