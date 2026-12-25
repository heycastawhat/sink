package nz.joshp.sink.data

import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.Buffer
import okio.ByteString
import okio.ByteString.Companion.decodeBase64
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The editor page's live-editing socket (web/src/live.js), opened here rather than in the page: it carries the app's
 * token, and reaches a server on the LAN over plain http, which the page (served over https) couldn't. Messages pass
 * through untouched. The callbacks come on OkHttp's thread.
 */
internal class LiveSocket(api: Api, path: String, listener: Listener) {
    interface Listener {
        fun opened()
        fun text(text: String)
        fun binary(bytes: ByteString)
        /**
         * `status` is the HTTP status if the server refused the socket, else 0 (the connection dropped). `fromSink`: it
         * was Sink that said so, not a proxy in front of it.
         */
        fun closed(status: Int, fromSink: Boolean = true)
    }

    private val done = AtomicBoolean(false)
    private val socket: WebSocket = client.newWebSocket(api.request(path).build(), object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) = listener.opened()
        override fun onMessage(webSocket: WebSocket, text: String) = listener.text(text)
        override fun onMessage(webSocket: WebSocket, bytes: ByteString) = listener.binary(bytes)
        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
        }
        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            if (done.compareAndSet(false, true)) listener.closed(0)
        }
        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            if (done.compareAndSet(false, true)) listener.closed(
                response?.code?.takeIf { it in 400..599 } ?: 0,
                response?.header("Content-Type")?.startsWith("application/json") == true,
            )
        }
    })

    fun send(text: String) = socket.send(text)
    fun send(bytes: ByteString) = socket.send(bytes)
    fun close() {
        done.set(true)
        socket.close(1000, null)
    }

    private companion object {
        // No read timeout: a note can sit open and quiet. Pings find a dead connection instead (and keep proxies from
        // closing an idle one).
        val client = Http.client.newBuilder().readTimeout(0, TimeUnit.SECONDS).pingInterval(30, TimeUnit.SECONDS).build()
    }
}

/**
 * Sends [edit] into the live document it was typed in, and has the server write the note. For a server too old to take it
 * along with a save: that may have part of the edit already, not in the file yet, and a save would add that part again.
 * After this one either finds its text there, or a note that has changed.
 */
internal suspend fun settleLive(api: Api, path: String, edit: LiveHandoff, timeoutMs: Long = 20_000) {
    val heard = Channel<String>(Channel.UNLIMITED)
    val socket = LiveSocket(api, "/api/live?path=" + URLEncoder.encode(path, "UTF-8"), object : LiveSocket.Listener {
        override fun opened() {}
        override fun text(text: String) { heard.trySend(text) }
        override fun binary(bytes: ByteString) {}
        // Sink refusing it (the note is gone, say) is for the save to run into.
        override fun closed(status: Int, fromSink: Boolean) {
            heard.close(if (fromSink && status in 400..499) null else IOException("Can't reach the server"))
        }
    })
    try {
        withTimeoutOrNull(timeoutMs) {
            var sent = false
            for (text in heard) {
                val msg = json.decodeFromString<LiveMessage>(text)
                when (msg.t) {
                    "hello" -> if (msg.guid == edit.guid) {
                        socket.send(Buffer().writeByte(LIVE_UPDATE).write(edit.update.decodeBase64()!!).readByteString())
                        continue
                    }
                    "ack" -> {}
                    // Someone else's typing, or from before it had ours.
                    "saved" -> if (!sent) continue else if (!msg.dirty) return@withTimeoutOrNull
                    else -> continue
                }
                sent = true
                socket.send("""{"t":"save"}""")
            }
        } ?: throw IOException("The server didn't answer")
    } finally {
        socket.close()
    }
}

/** As in server/src/live.ts: the byte before a Yjs update. */
private const val LIVE_UPDATE = 2

@Serializable
private data class LiveMessage(val t: String = "", val guid: String? = null, val dirty: Boolean = false)

/**
 * What to tell the page a refused socket was. To the page a 404 is the note deleted, but a proxy's own, while the server
 * restarts, is a dropped connection; or no live editing here at all, if the note never got in ([bound]).
 */
internal fun liveCloseStatus(status: Int, fromSink: Boolean, bound: Boolean): Int = when {
    status != 404 || fromSink -> status
    bound -> 0
    else -> 400
}

/** What the editor page says about live editing (see web/src/embed-editor.js, SinkBridge.live). */
@Serializable
internal data class LiveState(
    val status: String = "",
    val kind: String = "",
    val bound: Boolean = false,
    val connected: Boolean = false,
    val pending: Boolean = true,
    val unavailable: Boolean = false,
    val gone: Boolean = false,
    val canResume: Boolean = false,
    val path: String? = null,
    val hash: String? = null,
    val saved: String? = null,
)
