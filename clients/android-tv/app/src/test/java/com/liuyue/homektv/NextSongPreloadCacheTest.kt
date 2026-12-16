package com.liuyue.homektv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.ServerSocket
import kotlin.concurrent.thread

class NextSongPreloadCacheTest {
    @Test
    fun `computes 15 percent prefetch target within bounds`() {
        // 100 MB -> 15 MB
        assertEquals(
            15L * 1024L * 1024L,
            NextSongPreloadCache.computeTargetPrefetchBytes(100L * 1024L * 1024L),
        )
        // 20 MB -> 15% is 3 MB, clamped up to 8 MB min
        assertEquals(
            8L * 1024L * 1024L,
            NextSongPreloadCache.computeTargetPrefetchBytes(20L * 1024L * 1024L),
        )
        // 500 MB -> 15% is 75 MB, clamped down to 35 MB max
        assertEquals(
            35L * 1024L * 1024L,
            NextSongPreloadCache.computeTargetPrefetchBytes(500L * 1024L * 1024L),
        )
        // Unknown size -> fallback 16 MB
        assertEquals(
            16L * 1024L * 1024L,
            NextSongPreloadCache.computeTargetPrefetchBytes(-1L),
        )
    }

    @Test
    fun `parses Content-Range total size and HTTP Range headers`() {
        assertEquals(104857600L, NextSongPreloadCache.parseTotalLengthFromContentRange("bytes 0-0/104857600"))
        assertNull(NextSongPreloadCache.parseTotalLengthFromContentRange("bytes 0-0/*"))
        assertEquals(0L to 1023L, NextSongPreloadCache.parseByteRange("bytes=0-1023"))
        assertEquals(4096L to null, NextSongPreloadCache.parseByteRange("bytes=4096-"))
    }

    @Test
    fun `prefetches head 15 percent and cancels immediately when next song is promoted`() {
        val payload = ByteArray(200_000) { (it % 251).toByte() }
        val server = ServerSocket(0)
        val serverThread = thread(isDaemon = true) {
            while (!server.isClosed) {
                val client = runCatching { server.accept() }.getOrNull() ?: break
                thread(isDaemon = true) {
                    client.use { sock ->
                        val reader = sock.getInputStream().bufferedReader()
                        var rangeHeader: String? = null
                        while (true) {
                            val line = reader.readLine() ?: break
                            if (line.isEmpty()) break
                            if (line.startsWith("Range:", ignoreCase = true)) {
                                rangeHeader = line.substringAfter(":").trim()
                            }
                        }
                        val range = NextSongPreloadCache.parseByteRange(rangeHeader)
                        val start = (range?.first ?: 0L).toInt().coerceIn(0, payload.size - 1)
                        val end = (range?.second ?: (payload.size - 1).toLong()).toInt().coerceIn(start, payload.size - 1)
                        val slice = payload.copyOfRange(start, end + 1)
                        val out = sock.getOutputStream()
                        val header = "HTTP/1.1 206 Partial Content\r\n" +
                            "Content-Type: video/mp4\r\n" +
                            "Content-Range: bytes $start-$end/${payload.size}\r\n" +
                            "Content-Length: ${slice.size}\r\n" +
                            "Connection: close\r\n\r\n"
                        out.write(header.toByteArray())
                        out.write(slice)
                        out.flush()
                    }
                }
            }
        }

        val tempDir = File(System.getProperty("java.io.tmpdir"), "homektv-preload-test-${System.nanoTime()}")
        val cache = NextSongPreloadCache(
            cacheDir = tempDir,
            preloadRatio = 0.15,
            minPrefetchBytes = 10_000L,
            maxPrefetchBytes = 100_000L,
            fallbackPrefetchBytes = 20_000L,
        )

        try {
            val baseUrl = "http://127.0.0.1:${server.localPort}"
            val songA = QueueEntryPreview(
                queueEntryId = "q-1",
                songTitle = "Song A",
                artistName = "Artist A",
                playbackUrl = "$baseUrl/song-a.mp4",
            )
            val songB = QueueEntryPreview(
                queueEntryId = "q-2",
                songTitle = "Song B (Promoted)",
                artistName = "Artist B",
                playbackUrl = "$baseUrl/song-b.mp4",
            )

            cache.updateDesiredNext(songA)
            cache.triggerPrefetchIfIdle(isPlaybackHealthy = true, currentPlaybackUrl = "$baseUrl/current.mp4")
            Thread.sleep(250)

            // Promote Song B -> should cancel Song A and preload Song B
            cache.updateDesiredNext(songB)
            cache.triggerPrefetchIfIdle(isPlaybackHealthy = true, currentPlaybackUrl = "$baseUrl/current.mp4")
            Thread.sleep(250)

            val proxyUrlB = cache.toPlayableProxyUrl(songB.playbackUrl!!)
            assertTrue(proxyUrlB.startsWith("http://127.0.0.1:"))
            val downloaded = java.net.URL(proxyUrlB).openStream().use { it.readBytes() }
            assertEquals(payload.size, downloaded.size)
            assertTrue(payload.contentEquals(downloaded))
        } finally {
            cache.close()
            server.close()
            serverThread.interrupt()
            tempDir.deleteRecursively()
        }
    }
}
