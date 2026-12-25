package nz.joshp.sink.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import java.io.IOException
import java.util.concurrent.TimeUnit

/** A change on the server: a note created, updated, deleted or moved (from [from]), or a todo ticked. */
@Serializable
data class Change(val type: String, val path: String, val from: String? = null)

/** [id] is where the stream has got to, to carry on from (null from an older server). */
internal sealed interface LiveEvent {
    val id: String?

    data class Ready(override val id: String? = null) : LiveEvent
    data class Changed(val change: Change, override val id: String? = null) : LiveEvent
}

/**
 * The server's live change stream (GET /api/events, Server-Sent Events), until it closes or fails. The server sends a
 * keep-alive every 25s, so a read that waits 90s means the connection is gone. With the last event's id as [since], it
 * starts with the renames missed after that one.
 */
internal fun Api.liveEvents(since: String? = null): Flow<LiveEvent> = callbackFlow {
    val client = Http.client.newBuilder().readTimeout(90, TimeUnit.SECONDS).build()
    val req = request("/api/events").header("Accept", "text/event-stream")
    if (since != null) req.header("Last-Event-ID", since)
    val call = client.newCall(req.build())
    // Keep the blocking read off the producer so cancellation can close the socket immediately.
    launch(Dispatchers.IO) {
        try {
            call.execute().use { res ->
                if (!res.isSuccessful) throw ApiException(res.code, "events: HTTP ${res.code}")
                val source = res.body.source()
                var event = ""
                var data = ""
                var id: String? = null
                while (isActive) {
                    val line = source.readUtf8Line() ?: break
                    when {
                        line.startsWith("event:") -> event = line.removePrefix("event:").trim()
                        line.startsWith("data:") -> data = line.removePrefix("data:").trim()
                        line.startsWith("id:") -> id = line.removePrefix("id:").trim()
                        line.isEmpty() -> {
                            if (event == "ready") send(LiveEvent.Ready(id))
                            else if (event == "change") runCatching { json.decodeFromString<Change>(data) }
                                .getOrNull()?.let { send(LiveEvent.Changed(it, id)) }
                            event = ""
                        }
                    }
                }
            }
            close()
        } catch (e: IOException) {
            close(e)
        }
    }
    awaitClose { call.cancel() }
}
