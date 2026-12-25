package nz.joshp.sink.data

import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Test
import java.net.InetSocketAddress
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger

class LiveTest {
    /** A server that answers everything with a 404 of this kind. */
    private suspend fun with404(type: String, body: String, check: suspend (Api) -> Unit) {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { exchange ->
            exchange.responseHeaders.set("Content-Type", type)
            exchange.sendResponseHeaders(404, body.length.toLong())
            exchange.responseBody.use { it.write(body.toByteArray()) }
        }
        server.start()
        try {
            check(Api(Session("http://127.0.0.1:${server.address.port}", "test-token")))
        } finally {
            server.stop(0)
        }
    }

    private suspend fun refusal(api: Api): Pair<Int, Boolean> {
        val closed = kotlinx.coroutines.CompletableDeferred<Pair<Int, Boolean>>()
        LiveSocket(api, "/api/live?path=A.md", object : LiveSocket.Listener {
            override fun opened() = Unit
            override fun text(text: String) = Unit
            override fun binary(bytes: okio.ByteString) = Unit
            override fun closed(status: Int, fromSink: Boolean) { closed.complete(status to fromSink) }
        })
        return withTimeout(5_000) { closed.await() }
    }

    @Test fun `a proxy's 404 isn't taken for the note being gone`() = runBlocking {
        with404("text/html", "<h1>404 page not found</h1>") { api ->
            val refused = refusal(api)
            assertEquals(404 to false, refused)
            assertEquals(0, liveCloseStatus(refused.first, refused.second, bound = true))
            assertEquals(400, liveCloseStatus(refused.first, refused.second, bound = false))
            val e = runCatching { api.note("A.md") }.exceptionOrNull()
            assertEquals(true to false, (e is java.io.IOException) to (e is ApiException))
        }
        with404("application/json", """{"error":"not found"}""") { api ->
            val refused = refusal(api)
            assertEquals(404, liveCloseStatus(refused.first, refused.second, bound = true))
            assertEquals(404, (runCatching { api.note("A.md") }.exceptionOrNull() as ApiException).code)
        }
        assertEquals(403, liveCloseStatus(403, fromSink = false, bound = true))
    }

    @Test fun `a new subscription signals catch-up without waiting for a change`() = runBlocking {
        val connections = AtomicInteger()
        val since = CopyOnWriteArrayList<String>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/events") { exchange ->
            since.add(exchange.requestHeaders.getFirst("Last-Event-ID") ?: "")
            exchange.responseHeaders.set("Content-Type", "text/event-stream")
            exchange.sendResponseHeaders(200, 0)
            val change = if (connections.getAndIncrement() == 0) {
                "event: change\ndata: {\"type\":\"note.updated\",\"path\":\"Scratch.md\"}\nid: 8\n\n"
            } else ""
            // Leave the stream open and silent, like a server between heartbeats.
            exchange.responseBody.write(("event: ready\ndata: {}\nid: 7\n\n" + change).toByteArray())
            exchange.responseBody.flush()
        }
        server.start()

        try {
            val api = Api(Session("http://127.0.0.1:${server.address.port}", "test-token"))
            val events = Channel<LiveEvent>(Channel.UNLIMITED)
            val foreground = launch { api.liveEvents().collect { events.send(it) } }
            withTimeout(5_000) {
                assertEquals(LiveEvent.Ready("7"), events.receive())
                assertEquals(LiveEvent.Changed(Change("note.updated", "Scratch.md"), "8"), events.receive())
                // Backgrounding must not block the next subscription on the old read timeout.
                foreground.cancelAndJoin()
            }

            val resumed = launch { api.liveEvents("8").collect { events.send(it) } }
            withTimeout(5_000) {
                assertEquals(LiveEvent.Ready("7"), events.receive())
                resumed.cancelAndJoin()
            }
            assertEquals(listOf("", "8"), since)
        } finally {
            server.stop(0)
        }
    }
}
