package com.ocira.documents

import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import org.junit.Assert.*
import org.junit.Test

class DocumentPreviewTest {
  private class Pipe(val bytes: ByteArray, val failAfter: Int? = null) : InputStream() {
    var consumed = 0
    var closed = false
    override fun read(): Int = error("Only bulk reads supported")
    override fun available() = 0
    override fun close() { closed = true }
    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
      if (failAfter != null && consumed >= failAfter) throw IOException("Offline")
      if (consumed == bytes.size) return -1
      val count = minOf(length, bytes.size - consumed, 1001)
      bytes.copyInto(buffer, offset, consumed, consumed + count)
      consumed += count
      return count
    }
  }

  @Test fun pipeNeedsNoSizeAndCannotSplitMultibyteCharacters() {
    val text = "\uFEFF" + "汉".repeat(31_999) + "🎵" + "终".repeat(128_000)
    val pipe = Pipe(text.toByteArray())
    val preview = readPreview(pipe, true)
    assertEquals(pipe.bytes.size, preview.size)
    assertEquals("汉".repeat(31_999) + "\n…（内容过长，已截断前 31999 字符）", preview.text)
    assertTrue(pipe.closed)
    assertEquals("星🎵", readPreview(ByteArrayInputStream("星🎵".toByteArray()), true).text)
  }

  @Test fun exactlyAtLimitsIsNotTruncated() {
    val bytes = "a".repeat(32_000).toByteArray()
    assertEquals(String(bytes), readPreview(Pipe(bytes), true).text)
    val binary = Pipe(ByteArray(10 * 1024 * 1024))
    assertEquals(DocumentPreview(binary.bytes.size, null), readPreview(binary, false))
    assertTrue(binary.closed)
  }

  @Test fun excessiveOrFailingStreamsAreClosedWithoutPartialResults() {
    val pipe = Pipe(ByteArray(10 * 1024 * 1024 + 32_000))
    assertThrows(DocumentTooLarge::class.java) { readPreview(pipe, true) }
    assertEquals(10 * 1024 * 1024 + 1, pipe.consumed)
    assertTrue(pipe.closed)
    val error = Pipe(ByteArray(4000), 1500)
    assertThrows(IOException::class.java) { readPreview(error, true) }
    assertTrue(error.closed)
  }
}
