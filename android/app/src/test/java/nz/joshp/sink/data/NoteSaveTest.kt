package nz.joshp.sink.data

import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.net.InetSocketAddress
import java.util.concurrent.CopyOnWriteArrayList

class NoteSaveTest {
    @get:Rule val files = TemporaryFolder()

    private val plainBody = buildJsonObject {
        put("content", "Edited text")
        put("base_hash", "last-seen")
        put("keep_version", true)
    }
    private val handoff = LiveHandoff("04a42d2e-ef81-4a91-a68e-55c63dec797a", "AA==")

    @Test fun `a 413 retries without the live handoff but keeps the hash and text`() = runBlocking {
        withServer(413, 200) { api, requests ->
            val saved = api.saveNote("Scratch.md", "Edited text", "last-seen", keepVersion = true, live = handoff)

            assertEquals("saved", saved.hash)
            assertEquals(listOf(liveBody(), plainBody), requests)
        }
    }

    @Test fun `a conflict is not retried without the live handoff`() = runBlocking {
        withServer(409) { api, requests ->
            val failure = runCatching {
                api.saveNote("Scratch.md", "Edited text", "last-seen", keepVersion = true, live = handoff)
            }.exceptionOrNull()

            assertEquals(409, (failure as ApiException).code)
            assertEquals(listOf(liveBody()), requests)
        }
    }

    @Test fun `a handoff above the server field limit is omitted`() = runBlocking {
        withServer(200) { api, requests ->
            val large = handoff.copy(update = "AAAA".repeat(4 * 1024 * 1024 + 1))
            val saved = api.saveNote("Scratch.md", "Edited text", "last-seen", keepVersion = true, live = large)

            assertEquals("saved", saved.hash)
            assertEquals(listOf(plainBody), requests)
        }
    }

    private fun liveBody() = JsonObject(plainBody + ("live" to json.encodeToJsonElement(LiveHandoff.serializer(), handoff)))

    @Test fun `a tick says which version of the note it was on`() = runBlocking {
        val sent = CopyOnWriteArrayList<JsonObject>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/todos") { exchange ->
            val body = exchange.requestBody.bufferedReader().use { it.readText() }
            if (exchange.requestMethod == "POST") sent.add(json.decodeFromString(body))
            val reply = (if (exchange.requestMethod == "POST") """{"line":1,"raw":"- [x] Water"}"""
            else """{"todos":[{"path":"A.md","line":0,"raw":"- [ ] Water","text":"Water","status":"open","mtime":1766600000123}]}""").toByteArray()
            exchange.sendResponseHeaders(200, reply.size.toLong())
            exchange.responseBody.use { it.write(reply) }
        }
        server.start()
        try {
            val api = Api(Session("http://127.0.0.1:${server.address.port}", "test-token"))
            api.toggleTodo(api.todos().todos.single(), true)
            // A notification's Done button has no list to go by.
            api.toggleTodo(Todo("A.md", 0, "- [ ] Water", "Water", "open"), true)
            assertEquals(listOf("1766600000123", null), sent.map { it["mtime"]?.toString() })
        } finally {
            server.stop(0)
        }
    }

    private suspend fun withServer(vararg statuses: Int, check: suspend (Api, List<JsonObject>) -> Unit) {
        val requests = CopyOnWriteArrayList<JsonObject>()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/notes") { exchange ->
            val body = exchange.requestBody.bufferedReader().use { it.readText() }
            requests.add(json.decodeFromString(body))
            val status = statuses.getOrElse(requests.size - 1) { 500 }
            val reply = """{"path":"Scratch.md","title":"Scratch","hash":"saved"}""".toByteArray()
            exchange.sendResponseHeaders(status, reply.size.toLong())
            exchange.responseBody.use { it.write(reply) }
        }
        server.start()

        try {
            check(Api(Session("http://127.0.0.1:${server.address.port}", "test-token")), requests)
        } finally {
            server.stop(0)
        }
    }

    @Test fun `a refused save stays on the phone and a later one clears it`() = runBlocking {
        val store = NoteStore(files.root)
        val edit = PendingEdit("Scratch.md", "Scratch.md", baseHash = "last-seen", text = "Edited text", at = 1)
        withServer(404, 200) { api, _ ->
            var queued = 0
            assertTrue(NoteSaver.saveLocked(store, api, edit) { queued++ } is SaveResult.Failed)
            assertEquals(1, queued)
            assertEquals(edit, store.pending("Scratch.md"))

            assertTrue(NoteSaver.saveLocked(store, api, edit) { queued++ } is SaveResult.Saved)
            assertEquals(null, store.pending("Scratch.md"))
        }
    }

    @Test fun `an older save that failed doesn't replace text kept since`() = runBlocking {
        val store = NoteStore(files.root)
        val edit = PendingEdit("Scratch.md", "Scratch.md", baseHash = "last-seen", text = "Edited text", at = 1)
        val newer = edit.copy(text = "Edited text and more", at = 2)
        store.putPending(newer)
        withServer(503) { api, _ -> assertEquals(SaveResult.Offline, NoteSaver.saveLocked(store, api, edit) {}) }
        assertEquals(newer, store.pending("Scratch.md"))
    }

    @Test fun `a new note's rebuilt screen finds the file it was saved as`() = runBlocking {
        val store = NoteStore(files.root)
        val draft = PendingEdit("draft:1", null, baseHash = null, text = "New note", at = 1)
        withServer(200, 200) { api, _ -> assertTrue(NoteSaver.saveLocked(store, api, draft) {} is SaveResult.Saved) }
        assertEquals("New note", NoteStore(files.root).run { note(created("draft:1")!!) }?.content)
    }

    @Test fun `a screen rebuilt mid-save hears that the edit it found was saved`() = runBlocking {
        val store = NoteStore(files.root)
        val sending = PendingEdit("Rebuilt.md", "Rebuilt.md", baseHash = "h0", text = "Typed", at = 1)
        // Leaving keeps the text while that save is out; the rebuilt screen starts from what it finds.
        val kept = sending.copy(at = 2)
        store.putPending(kept)
        withServer(200) { api, _ -> NoteSaver.save(sending, queued = null) { NoteSaver.saveLocked(store, api, sending) {} } }
        assertEquals(null, store.pending("Rebuilt.md"))
        assertEquals(QueuedSave.Saved(kept, "Scratch.md", "saved"), NoteSaver.lastOutcome("Rebuilt.md"))
    }
}
