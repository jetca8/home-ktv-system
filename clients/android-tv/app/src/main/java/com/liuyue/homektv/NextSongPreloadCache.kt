package com.liuyue.homektv

import android.util.Log
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.BufferedInputStream
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Prefetches the first ~15% of the upcoming queue song into local disk cache during idle playback
 * and serves HTTP Range requests through a loopback proxy so LibVLC starts immediately on track switch.
 * Automatically cancels and switches if a new song is promoted to the top of the queue.
 */
class NextSongPreloadCache(
    private val cacheDir: File,
    private val preloadRatio: Double = DEFAULT_PRELOAD_RATIO,
    private val minPrefetchBytes: Long = DEFAULT_MIN_PREFETCH_BYTES,
    private val maxPrefetchBytes: Long = DEFAULT_MAX_PREFETCH_BYTES,
    private val fallbackPrefetchBytes: Long = DEFAULT_FALLBACK_PREFETCH_BYTES,
) {
    private data class CachedHeadEntry(
        val key: String,
        val sourceUrl: String,
        val file: File,
        val totalBytes: Long,
        val contentType: String,
        @Volatile var cachedBytes: Long,
        @Volatile var complete: Boolean,
    )

    private data class PrefetchSpec(
        val key: String,
        val url: String,
        val title: String,
    )

    private val client = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private val prefetchExecutor: ExecutorService = Executors.newSingleThreadExecutor { runnable ->
        Thread(runnable, "homektv-next-prefetch").apply { isDaemon = true }
    }
    private val proxyExecutor: ExecutorService = Executors.newCachedThreadPool { runnable ->
        Thread(runnable, "homektv-loopback-proxy").apply { isDaemon = true }
    }

    private val entries = ConcurrentHashMap<String, CachedHeadEntry>()
    private val desiredSpecRef = AtomicReference<PrefetchSpec?>(null)
    private val activeCallRef = AtomicReference<Call?>(null)
    private val activePrefetchKeyRef = AtomicReference<String?>(null)
    private val closed = AtomicBoolean(false)

    @Volatile
    private var serverSocket: ServerSocket? = null

    @Volatile
    private var proxyPort: Int = -1

    init {
        cacheDir.mkdirs()
        cleanupStaleTempFiles()
        startProxyServer()
    }

    private fun cleanupStaleTempFiles() {
        cacheDir.listFiles()?.forEach { file ->
            runCatching { file.delete() }
        }
    }

    private fun startProxyServer() {
        runCatching {
            val socket = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
            serverSocket = socket
            proxyPort = socket.localPort
            proxyExecutor.execute { acceptLoop(socket) }
            logInfo("Loopback media range proxy listening on 127.0.0.1:$proxyPort")
        }.onFailure { error ->
            logWarn("Failed to start loopback proxy, falling back to direct URL: ${error.message}")
        }
    }

    /**
     * Converts a remote media URL to a local loopback proxy URL when the proxy is active.
     */
    fun toPlayableProxyUrl(remoteUrl: String): String {
        val port = proxyPort
        if (closed.get() || port <= 0) return remoteUrl
        if (!remoteUrl.startsWith("http://") && !remoteUrl.startsWith("https://")) return remoteUrl
        if (remoteUrl.startsWith("http://127.0.0.1:")) return remoteUrl
        val encoded = URLEncoder.encode(remoteUrl, "UTF-8")
        return "http://127.0.0.1:$port/stream?url=$encoded"
    }

    /**
     * Updates the desired next-song target. If a new song was promoted or the queue head changed,
     * any in-flight download for the previous next song is cancelled immediately.
     */
    fun updateDesiredNext(preview: QueueEntryPreview?) {
        if (closed.get()) return
        val nextUrl = preview?.playbackUrl?.takeIf { it.isNotBlank() }
        if (preview == null || nextUrl == null) {
            val previous = desiredSpecRef.getAndSet(null)
            if (previous != null) {
                cancelActivePrefetch("queue_emptied")
                evictOtherEntries(keepKey = null)
            }
            return
        }

        val nextKey = buildKey(preview.queueEntryId, nextUrl)
        val previous = desiredSpecRef.getAndSet(PrefetchSpec(key = nextKey, url = nextUrl, title = preview.songTitle))
        if (previous != null && previous.key != nextKey) {
            logInfo("Next queue song changed (${previous.title} -> ${preview.songTitle}), cancelling old preload")
            cancelActivePrefetch("next_song_promoted_or_changed")
            evictOtherEntries(keepKey = nextKey)
        }
    }

    /**
     * Called periodically during playback. Starts downloading the head ~15% of the desired next song
     * only when playback is healthy and not actively buffering/switching.
     */
    fun triggerPrefetchIfIdle(
        isPlaybackHealthy: Boolean,
        currentPlaybackUrl: String?,
    ) {
        if (closed.get() || !isPlaybackHealthy) return
        val spec = desiredSpecRef.get() ?: return
        if (currentPlaybackUrl != null && normalizeUrl(currentPlaybackUrl) == normalizeUrl(spec.url)) {
            return
        }

        val existing = entries[spec.key]
        if (existing != null && existing.complete && existing.file.exists() && existing.cachedBytes > 0L) {
            return
        }
        if (activePrefetchKeyRef.get() == spec.key) {
            return
        }

        prefetchExecutor.execute {
            runPrefetch(spec)
        }
    }

    private fun cancelActivePrefetch(reason: String) {
        activePrefetchKeyRef.set(null)
        val call = activeCallRef.getAndSet(null)
        if (call != null && !call.isCanceled()) {
            logInfo("Cancelling in-flight preload ($reason)")
            runCatching { call.cancel() }
        }
    }

    private fun evictOtherEntries(keepKey: String?) {
        val iterator = entries.entries.iterator()
        while (iterator.hasNext()) {
            val (key, entry) = iterator.next()
            if (key != keepKey) {
                iterator.remove()
                runCatching { entry.file.delete() }
            }
        }
    }

    private fun runPrefetch(spec: PrefetchSpec) {
        if (closed.get()) return
        val currentDesired = desiredSpecRef.get() ?: return
        if (currentDesired.key != spec.key) return

        val existing = entries[spec.key]
        if (existing != null && existing.complete && existing.file.exists()) return

        activePrefetchKeyRef.set(spec.key)
        val hash = sha256Hex(spec.key)
        val targetFile = File(cacheDir, "$hash.head")
        var totalBytes = -1L
        var contentType = "video/mp4"

        try {
            // Probe content length with a lightweight 1-byte Range request so we know exact 15% target
            val probeReq = Request.Builder()
                .url(spec.url)
                .header("Range", "bytes=0-0")
                .build()
            val probeCall = client.newCall(probeReq)
            activeCallRef.set(probeCall)

            probeCall.execute().use { resp ->
                if (!resp.isSuccessful && resp.code != 206) {
                    logWarn("Preload probe failed HTTP ${resp.code} for ${spec.title}")
                    return
                }
                contentType = resp.header("Content-Type") ?: contentType
                totalBytes = parseTotalLengthFromContentRange(resp.header("Content-Range"))
                    ?: resp.header("Content-Length")?.toLongOrNull()?.takeIf { it > 1L }
                    ?: -1L
            }

            if (closed.get() || desiredSpecRef.get()?.key != spec.key) return

            val targetBytes = computeTargetPrefetchBytes(
                totalBytes = totalBytes,
                ratio = preloadRatio,
                minBytes = minPrefetchBytes,
                maxBytes = maxPrefetchBytes,
                fallbackBytes = fallbackPrefetchBytes,
            )

            val entry = CachedHeadEntry(
                key = spec.key,
                sourceUrl = spec.url,
                file = targetFile,
                totalBytes = totalBytes,
                contentType = contentType,
                cachedBytes = 0L,
                complete = false,
            )
            entries[spec.key] = entry
            evictOtherEntries(keepKey = spec.key)

            val rangeEnd = targetBytes - 1L
            val downloadReq = Request.Builder()
                .url(spec.url)
                .header("Range", "bytes=0-$rangeEnd")
                .build()
            val downloadCall = client.newCall(downloadReq)
            activeCallRef.set(downloadCall)

            logInfo("Start preloading next song '${spec.title}' head ${targetBytes / 1024}KB (total=${if (totalBytes > 0) "${totalBytes / 1024}KB" else "unknown"})")

            downloadCall.execute().use { resp ->
                if (!resp.isSuccessful && resp.code != 206) {
                    logWarn("Preload download HTTP ${resp.code} for ${spec.title}")
                    entries.remove(spec.key)
                    targetFile.delete()
                    return
                }
                val body = resp.body ?: return
                val input = BufferedInputStream(body.byteStream(), 64 * 1024)
                FileOutputStream(targetFile).use { fos ->
                    val buffer = ByteArray(64 * 1024)
                    var downloaded = 0L
                    while (!closed.get() && desiredSpecRef.get()?.key == spec.key) {
                        val remaining = targetBytes - downloaded
                        if (remaining <= 0L) break
                        val toRead = minOf(buffer.size.toLong(), remaining).toInt()
                        val read = input.read(buffer, 0, toRead)
                        if (read == -1) break
                        fos.write(buffer, 0, read)
                        downloaded += read
                        entry.cachedBytes = downloaded
                    }
                    fos.flush()

                    if (closed.get() || desiredSpecRef.get()?.key != spec.key) {
                        entries.remove(spec.key)
                        targetFile.delete()
                        logInfo("Discarded cancelled preload for '${spec.title}'")
                        return
                    }

                    entry.complete = true
                    logInfo("Preloaded '${spec.title}' ready: ${entry.cachedBytes / 1024}KB cached")
                }
            }
        } catch (e: Exception) {
            if (desiredSpecRef.get()?.key != spec.key || closed.get()) {
                entries.remove(spec.key)
                runCatching { targetFile.delete() }
            } else {
                logWarn("Preload interrupted for '${spec.title}': ${e.message}")
            }
        } finally {
            activeCallRef.set(null)
            if (activePrefetchKeyRef.get() == spec.key) {
                activePrefetchKeyRef.set(null)
            }
        }
    }

    private fun acceptLoop(server: ServerSocket) {
        while (!closed.get() && !server.isClosed) {
            val clientSocket = runCatching { server.accept() }.getOrNull() ?: break
            proxyExecutor.execute {
                runCatching {
                    handleProxyClient(clientSocket)
                }.onFailure { error ->
                    val msg = error.message.orEmpty()
                    if (!msg.contains("Broken pipe", ignoreCase = true) &&
                        !msg.contains("Connection reset", ignoreCase = true) &&
                        !msg.contains("Socket closed", ignoreCase = true)
                    ) {
                        logWarn("Loopback proxy client closed with error: $msg")
                    }
                }
            }
        }
    }

    private fun handleProxyClient(socket: Socket) {
        socket.use { sock ->
            sock.soTimeout = 30_000
            val input = BufferedInputStream(sock.getInputStream())
            val output = BufferedOutputStream(sock.getOutputStream())

            val requestLines = readHttpHeaders(input)
            if (requestLines.isEmpty()) return

            val requestLineParts = requestLines[0].split(" ")
            if (requestLineParts.size < 2) return
            val method = requestLineParts[0].uppercase()
            val pathAndQuery = requestLineParts[1]
            if (method != "GET" && method != "HEAD") {
                writeSimpleError(output, 405, "Method Not Allowed")
                return
            }

            val remoteUrl = extractUrlQueryParam(pathAndQuery)
            if (remoteUrl.isNullOrBlank()) {
                writeSimpleError(output, 400, "Missing url parameter")
                return
            }

            var rangeHeader: String? = null
            for (i in 1 until requestLines.size) {
                val line = requestLines[i]
                if (line.startsWith("Range:", ignoreCase = true)) {
                    rangeHeader = line.substringAfter(":").trim()
                }
            }

            val cachedEntry = findBestCachedEntryForUrl(remoteUrl)
            if (cachedEntry != null && cachedEntry.file.exists() && cachedEntry.cachedBytes > 0L) {
                serveWithHeadCache(output, method, remoteUrl, rangeHeader, cachedEntry)
            } else {
                streamDirectlyFromUpstream(output, method, remoteUrl, rangeHeader)
            }
        }
    }

    private fun serveWithHeadCache(
        output: BufferedOutputStream,
        method: String,
        remoteUrl: String,
        rangeHeader: String?,
        cached: CachedHeadEntry,
    ) {
        val availableCached = cached.cachedBytes
        val totalBytes = cached.totalBytes
        val requestedRange = parseByteRange(rangeHeader)
        val start = requestedRange?.first ?: 0L
        val requestedEnd = requestedRange?.second

        // If request starts inside our cached head prefix, serve cached prefix immediately and seamlessly bridge tail
        if (start in 0L until availableCached) {
            val end = when {
                requestedEnd != null && totalBytes > 0L -> minOf(requestedEnd, totalBytes - 1L)
                requestedEnd != null -> requestedEnd
                totalBytes > 0L -> totalBytes - 1L
                else -> availableCached - 1L
            }

            if (totalBytes > 0L && end >= start) {
                val contentLength = end - start + 1L
                val statusLine = if (rangeHeader != null) "HTTP/1.1 206 Partial Content" else "HTTP/1.1 200 OK"
                val headers = buildString {
                    append("$statusLine\r\n")
                    append("Content-Type: ${cached.contentType}\r\n")
                    append("Accept-Ranges: bytes\r\n")
                    append("Content-Length: $contentLength\r\n")
                    if (rangeHeader != null) {
                        append("Content-Range: bytes $start-$end/$totalBytes\r\n")
                    }
                    append("Connection: close\r\n\r\n")
                }
                output.write(headers.toByteArray(Charsets.UTF_8))
                if (method == "HEAD") {
                    output.flush()
                    return
                }

                val cachedPartEnd = minOf(end, availableCached - 1L)
                RandomAccessFile(cached.file, "r").use { raf ->
                    raf.seek(start)
                    val buf = ByteArray(64 * 1024)
                    var pos = start
                    while (pos <= cachedPartEnd) {
                        val toRead = minOf(buf.size.toLong(), cachedPartEnd - pos + 1L).toInt()
                        val n = raf.read(buf, 0, toRead)
                        if (n <= 0) break
                        output.write(buf, 0, n)
                        pos += n
                    }
                }
                output.flush()

                // Stream remaining bytes beyond the preloaded 15% prefix directly from upstream
                val tailStart = cachedPartEnd + 1L
                if (tailStart <= end) {
                    val upstreamReq = Request.Builder()
                        .url(remoteUrl)
                        .header("Range", "bytes=$tailStart-$end")
                        .build()
                    client.newCall(upstreamReq).execute().use { resp ->
                        val body = resp.body ?: return
                        val inStream = BufferedInputStream(body.byteStream(), 64 * 1024)
                        val buf = ByteArray(64 * 1024)
                        while (true) {
                            val n = inStream.read(buf)
                            if (n == -1) break
                            output.write(buf, 0, n)
                        }
                        output.flush()
                    }
                }
                return
            }
        }

        // Fall back to direct upstream range streaming (e.g. user seeks beyond cached head or totalBytes unknown)
        streamDirectlyFromUpstream(output, method, remoteUrl, rangeHeader)
    }

    private fun streamDirectlyFromUpstream(
        output: BufferedOutputStream,
        method: String,
        remoteUrl: String,
        rangeHeader: String?,
    ) {
        val reqBuilder = Request.Builder().url(remoteUrl)
        if (rangeHeader != null) {
            reqBuilder.header("Range", rangeHeader)
        }
        if (method == "HEAD") {
            reqBuilder.head()
        }

        client.newCall(reqBuilder.build()).execute().use { resp ->
            val contentType = resp.header("Content-Type") ?: "application/octet-stream"
            val contentLength = resp.header("Content-Length")
            val contentRange = resp.header("Content-Range")
            val acceptRanges = resp.header("Accept-Ranges") ?: "bytes"

            val headers = buildString {
                append("HTTP/1.1 ${resp.code} ${resp.message.ifBlank { "OK" }}\r\n")
                append("Content-Type: $contentType\r\n")
                append("Accept-Ranges: $acceptRanges\r\n")
                if (contentLength != null) append("Content-Length: $contentLength\r\n")
                if (contentRange != null) append("Content-Range: $contentRange\r\n")
                append("Connection: close\r\n\r\n")
            }
            output.write(headers.toByteArray(Charsets.UTF_8))
            if (method == "HEAD") {
                output.flush()
                return
            }

            val body = resp.body ?: return
            val inStream = BufferedInputStream(body.byteStream(), 64 * 1024)
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = inStream.read(buf)
                if (n == -1) break
                output.write(buf, 0, n)
            }
            output.flush()
        }
    }

    private fun findBestCachedEntryForUrl(remoteUrl: String): CachedHeadEntry? {
        val normalized = normalizeUrl(remoteUrl)
        return entries.values.firstOrNull { normalizeUrl(it.sourceUrl) == normalized }
    }

    private fun readHttpHeaders(input: BufferedInputStream): List<String> {
        val lines = mutableListOf<String>()
        val lineBuf = StringBuilder()
        while (true) {
            val b = input.read()
            if (b == -1) break
            if (b == '\n'.code) {
                val line = lineBuf.toString().trimEnd('\r')
                lineBuf.setLength(0)
                if (line.isEmpty()) break
                lines.add(line)
                if (lines.size > 64) break
            } else {
                lineBuf.append(b.toChar())
            }
        }
        return lines
    }

    private fun writeSimpleError(output: BufferedOutputStream, code: Int, message: String) {
        val body = message.toByteArray(Charsets.UTF_8)
        val resp = "HTTP/1.1 $code $message\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n"
        output.write(resp.toByteArray(Charsets.UTF_8))
        output.write(body)
        output.flush()
    }

    fun close() {
        if (!closed.compareAndSet(false, true)) return
        cancelActivePrefetch("cache_closed")
        runCatching { serverSocket?.close() }
        prefetchExecutor.shutdownNow()
        proxyExecutor.shutdownNow()
        evictOtherEntries(keepKey = null)
    }

    private fun logInfo(message: String) {
        runCatching { Log.i(TAG, message) }
    }

    private fun logWarn(message: String) {
        runCatching { Log.w(TAG, message) }
    }

    companion object {
        private const val TAG = "HomeKTV-Preload"
        const val DEFAULT_PRELOAD_RATIO = 0.15
        const val DEFAULT_MIN_PREFETCH_BYTES = 8L * 1024L * 1024L
        const val DEFAULT_MAX_PREFETCH_BYTES = 35L * 1024L * 1024L
        const val DEFAULT_FALLBACK_PREFETCH_BYTES = 16L * 1024L * 1024L

        fun buildKey(queueEntryId: String, url: String): String {
            return "$queueEntryId|${normalizeUrl(url)}"
        }

        fun normalizeUrl(url: String): String = url.trim()

        fun computeTargetPrefetchBytes(
            totalBytes: Long,
            ratio: Double = DEFAULT_PRELOAD_RATIO,
            minBytes: Long = DEFAULT_MIN_PREFETCH_BYTES,
            maxBytes: Long = DEFAULT_MAX_PREFETCH_BYTES,
            fallbackBytes: Long = DEFAULT_FALLBACK_PREFETCH_BYTES,
        ): Long {
            if (totalBytes <= 0L) return fallbackBytes
            val scaled = (totalBytes.toDouble() * ratio).toLong()
            val clamped = scaled.coerceIn(minBytes, maxBytes)
            return minOf(totalBytes, clamped)
        }

        fun parseTotalLengthFromContentRange(header: String?): Long? {
            if (header.isNullOrBlank()) return null
            val slashPart = header.substringAfter("/", "").trim()
            if (slashPart.isEmpty() || slashPart == "*") return null
            return slashPart.toLongOrNull()?.takeIf { it > 0L }
        }

        fun parseByteRange(rangeHeader: String?): Pair<Long, Long?>? {
            if (rangeHeader.isNullOrBlank()) return null
            val spec = rangeHeader.substringAfter("bytes=", "").trim()
            if (spec.isEmpty() || spec.startsWith("-")) return null
            val parts = spec.split("-", limit = 2)
            val start = parts[0].toLongOrNull() ?: return null
            val end = parts.getOrNull(1)?.takeIf { it.isNotBlank() }?.toLongOrNull()
            return start to end
        }

        fun extractUrlQueryParam(pathAndQuery: String): String? {
            val query = pathAndQuery.substringAfter("?", "")
            if (query.isEmpty()) return null
            for (pair in query.split("&")) {
                val idx = pair.indexOf('=')
                if (idx > 0 && pair.substring(0, idx) == "url") {
                    return runCatching { URLDecoder.decode(pair.substring(idx + 1), "UTF-8") }.getOrNull()
                }
            }
            return null
        }

        private fun sha256Hex(value: String): String {
            val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
            return digest.joinToString("") { "%02x".format(it) }
        }
    }
}
