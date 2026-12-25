package nz.joshp.sink.data

import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okio.ByteString.Companion.encodeUtf8
import okio.ByteString.Companion.toByteString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.DataInputStream
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread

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

    @Test fun `a todo made offline is sent once it can be, as the same one, from its own account`() = runBlocking {
        val sent = CopyOnWriteArrayList<JsonObject>()
        val statuses = ArrayDeque(listOf(502, 201, 400))
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api/todos") { exchange ->
            sent.add(json.decodeFromString(exchange.requestBody.bufferedReader().use { it.readText() }))
            val status = statuses.removeFirst()
            val reply = (if (status == 201) """{"path":"Todo.md","due":"2026-12-26"}""" else """{"error":"no"}""").toByteArray()
            exchange.sendResponseHeaders(status, reply.size.toLong())
            exchange.responseBody.use { it.write(reply) }
        }
        server.start()
        try {
            val api = Api(Session("http://127.0.0.1:${server.address.port}", "test-token"))
            val ann = NoteStore(files.root).switchTo("home\nann")
            val todo = QueuedTodo("id-1", "Call mum tomorrow", null, null, "2026-12-25", 1)
            ann.putTodo(todo)
            val offline = Api(Session("http://127.0.0.1:1", "test-token"))
            assertTrue(NoteSaver.sendTodo(ann, offline, "id-1")!!.isFailure)
            assertTrue(NoteSaver.sendTodo(ann, api, "id-1")!!.isFailure)
            assertEquals(listOf(todo), ann.todos())

            val ben = ann.switchTo("home\nben")
            assertEquals(emptyList<QueuedTodo>(), ben.todos())
            val back = ben.switchTo("home\nann")
            assertEquals("2026-12-26", NoteSaver.sendTodo(back, api, "id-1")!!.getOrThrow().due)
            assertEquals(emptyList<QueuedTodo>(), back.todos())
            assertEquals(null, NoteSaver.sendTodo(back, api, "id-1"))
            assertEquals(2, sent.size)
            assertEquals(sent[0], sent[1])
            assertEquals(listOf("id-1", "2026-12-25"), listOf("client_id", "today").map { (sent[1][it] as JsonPrimitive).content })

            back.putTodo(todo.copy(id = "id-2"))
            NoteSaver.sendTodo(back, api, "id-2")
            assertEquals(listOf("no"), back.todos().map { it.refused })
            assertTrue(NoteSaver.takeTodo(back, "id-2"))
            assertTrue(!NoteSaver.takeTodo(back, "id-2"))
        } finally {
            server.stop(0)
        }
    }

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

    /** An older server, by hand: OkHttp's client has nothing to answer its sockets here. [says] is its live side's reply to each message. */
    private suspend fun withOldServer(says: (String) -> List<String>, check: suspend (Api, List<String>) -> Unit) {
        val seen = CopyOnWriteArrayList<String>()
        val server = ServerSocket(0, 10, InetAddress.getLoopbackAddress())
        fun serve(socket: Socket) = socket.use {
            val input = DataInputStream(socket.getInputStream())
            val out = socket.getOutputStream()
            val head = generateSequence { input.readLine() }.takeWhile { it.isNotEmpty() }.toList()
            fun header(name: String) = head.firstOrNull { it.startsWith("$name:", ignoreCase = true) }?.substringAfter(": ")
            fun json(body: String) = out.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body".toByteArray())
            fun text(body: String) = out.write(byteArrayOf(0x81.toByte(), body.length.toByte()) + body.toByteArray())
            if ("/api/auth/me" in head[0]) return@use json("""{"subject":"ann"}""")
            if ("/api/notes/file" in head[0]) {
                val body = ByteArray(header("Content-Length")!!.toInt()).also { input.readFully(it) }
                seen.add(String(body))
                return@use json("""{"path":"Scratch.md","title":"Scratch","hash":"saved"}""")
            }
            seen.add(head[0].split(" ")[1])
            val accept = (header("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encodeUtf8().sha1().base64()
            out.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: $accept\r\n\r\n".toByteArray())
            says("open").forEach(::text)
            while (true) {
                val kind = input.readUnsignedByte() and 0xf
                val size = input.readUnsignedByte() and 0x7f
                val mask = ByteArray(4).also { input.readFully(it) }
                val data = ByteArray(size).also { input.readFully(it) }.mapIndexed { i, b -> (b.toInt() xor mask[i % 4].toInt()).toByte() }.toByteArray()
                if (kind == 8) break
                val message = if (kind == 2) data.toByteString().hex() else String(data)
                seen.add(message)
                says(message).forEach(::text)
            }
        }
        thread(isDaemon = true) {
            while (!server.isClosed) runCatching { server.accept() }.onSuccess { thread(isDaemon = true) { runCatching { serve(it) } } }
        }
        server.use { check(Api(Session("http://127.0.0.1:${server.localPort}", "test-token")), seen) }
    }

    @Test fun `an older server gets a live edit into its document before the save`() = runBlocking {
        val save = """{"t":"save"}"""
        val answers = ArrayDeque(listOf(true, false))
        withOldServer({
            when (it) {
                // A write from before it has the edit doesn't count.
                "open" -> listOf("""{"t":"hello","guid":"${handoff.guid}"}""", """{"t":"saved","dirty":false}""", """{"t":"presence","people":[]}""")
                "0200" -> listOf("""{"t":"ack"}""")
                else -> listOf("""{"t":"saved","dirty":${answers.removeFirst()}}""")
            }
        }) { api, seen ->
            api.saveNote("Scratch.md", "Edited text", "last-seen", keepVersion = true, live = handoff)
            assertEquals(listOf("/api/live?path=Scratch.md", "0200", save, save, plainBody.toString()), seen)
        }
        // Its document is another by now: only what it holds is written first.
        withOldServer({ if (it == "open") listOf("""{"t":"hello","guid":"another"}""") else listOf("""{"t":"saved"}""") }) { api, seen ->
            api.saveNote("Scratch.md", "Edited text", "last-seen", keepVersion = true, live = handoff)
            assertEquals(listOf("/api/live?path=Scratch.md", save, plainBody.toString()), seen)
        }
    }

    @Test fun `an edit an older server doesn't settle isn't saved over it`() = runBlocking {
        withOldServer({ if (it == "open") listOf("""{"t":"hello","guid":"${handoff.guid}"}""") else emptyList() }) { api, seen ->
            assertTrue(runCatching { settleLive(api, "Scratch.md", handoff, timeoutMs = 300) }.exceptionOrNull() is IOException)
            assertEquals(listOf("/api/live?path=Scratch.md", "0200"), seen)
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
        server.createContext("/api/auth/me") { exchange ->
            val reply = """{"subject":"ann","server":"home"}""".toByteArray()
            exchange.sendResponseHeaders(200, reply.size.toLong())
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

    @Test fun `an edit the server won't take is kept, but isn't waiting any more`() = runBlocking {
        val later = System.currentTimeMillis() + 5_000
        for (edit in listOf(
            PendingEdit("Scratch.md", "Scratch.md", baseHash = "last-seen", text = "Edited text", at = 1),
            PendingEdit("draft:1", null, baseHash = null, text = "New note", at = 1),
        )) for (status in listOf(400, 413)) {
            val store = NoteStore(files.newFolder())
            store.putPending(edit)
            withServer(status, 503) { api, _ ->
                var queued = 0
                assertTrue(NoteSaver.saveLocked(store, api, edit) { queued++ } is SaveResult.Failed)
                assertEquals(0, queued)
                assertEquals(edit, store.pending(edit.key))
                assertEquals(0, store.pendingCount(later))
                assertEquals(listOf(edit.key), store.allRefused().map { it.key })

                // Changed, it's sent again.
                val shorter = edit.copy(text = "Edit", at = 2)
                assertEquals(SaveResult.Offline, NoteSaver.saveLocked(store, api, shorter) { queued++ })
                assertEquals(1, queued)
                assertEquals(shorter, store.pending(edit.key))
                assertEquals(1, store.pendingCount(later))
                assertEquals(emptyList<RefusedEdit>(), store.allRefused())
            }
        }
    }

    @Test fun `text typed since a refused save is still to be sent`() = runBlocking {
        val store = NoteStore(files.root)
        val edit = PendingEdit("Scratch.md", "Scratch.md", baseHash = "last-seen", text = "Edited text", at = 1)
        val newer = edit.copy(text = "Edit", at = 2)
        store.putPending(newer)
        withServer(400) { api, _ -> NoteSaver.saveLocked(store, api, edit) {} }
        assertEquals(newer, store.pending("Scratch.md"))
        assertEquals(emptyList<RefusedEdit>(), store.allRefused())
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

    /** A server where Old.md was moved to Work/New.md, which holds "Text" at hash h0. */
    private suspend fun withMoved(check: suspend (Api, List<String>) -> Unit) {
        val seen = CopyOnWriteArrayList<String>()
        var hash = "h0"
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/api") { exchange ->
            val method = exchange.requestMethod
            val sent = exchange.requestBody.bufferedReader().use { it.readText() }.takeIf { it.isNotEmpty() }?.let { json.decodeFromString<JsonObject>(it) }
            val path = exchange.requestURI.query?.removePrefix("path=") ?: sent?.get("path")?.let { (it as JsonPrimitive).content } ?: ""
            seen.add("$method ${exchange.requestURI.path} $path")
            val meta = """"path":"Work/New.md","title":"New","content":"Text""""
            val (status, reply) = when {
                exchange.requestURI.path == "/api/notes" -> 201 to """{"path":"Copy.md","title":"Copy","hash":"copy"}"""
                path == "Old.md" -> (if (method == "PUT") 409 else 404) to """{"error":"gone","moved_to":"Work/New.md"}"""
                path != "Work/New.md" -> 404 to """{"error":"not found"}"""
                exchange.requestURI.path.startsWith("/api/todos") -> 200 to """{"line":0,"raw":"- [x] Water"}"""
                method == "PUT" && (sent!!["base_hash"] as JsonPrimitive).content != hash -> 409 to """{"error":"changed","current":{$meta,"hash":"$hash"}}"""
                else -> {
                    if (method != "GET") hash = "h1"
                    200 to """{$meta,"hash":"$hash"}"""
                }
            }
            val bytes = reply.toByteArray()
            exchange.sendResponseHeaders(status, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            check(Api(Session("http://127.0.0.1:${server.address.port}", "test-token")), seen)
        } finally {
            server.stop(0)
        }
    }

    @Test fun `an unsent edit to a note moved meanwhile goes to where it is now`() = runBlocking {
        for (takenForDeleted in listOf(false, true)) {
            val store = NoteStore(files.newFolder())
            val edit = PendingEdit("Old.md", "Old.md", baseHash = "h0", text = "Typed", at = 1, conflictCopy = takenForDeleted)
            store.saveNote(Note("Old.md", hash = "h0", content = "Text"))
            store.markOpened("Old.md", 5)
            store.putPending(edit)
            withMoved { api, seen ->
                assertEquals("Work/New.md", (NoteSaver.saveLocked(store, api, edit) {} as SaveResult.Saved).meta.path)
                assertEquals(emptyList<String>(), seen.filter { it.startsWith("POST") })
            }
            assertEquals(emptyList<PendingEdit>(), store.allPending())
            assertEquals("Typed", store.note("Work/New.md")?.content)
            assertEquals(null, store.note("Old.md"))
            assertEquals(mapOf("Work/New.md" to 5L), store.opened())
        }
    }

    @Test fun `an unsent edit to a note moved and changed meanwhile keeps both, beside it`() = runBlocking {
        val store = NoteStore(files.root)
        val edit = PendingEdit("Old.md", "Old.md", baseHash = "older", text = "Typed", at = 1)
        store.putPending(edit)
        withMoved { api, _ ->
            val result = NoteSaver.saveLocked(store, api, edit) {} as SaveResult.Conflict
            assertEquals("Work/New.md", result.theirs?.path)
            assertEquals("Copy.md", result.copy?.path)
        }
        assertEquals(emptyList<PendingEdit>(), store.allPending())
    }

    @Test fun `a note that is really gone still leaves a copy of the unsent edit`() = runBlocking {
        val store = NoteStore(files.root)
        val edit = PendingEdit("Gone.md", "Gone.md", baseHash = "h0", text = "Typed", at = 1, conflictCopy = true)
        withMoved { api, _ -> assertEquals("Copy.md", (NoteSaver.saveLocked(store, api, edit) {} as SaveResult.Conflict).copy?.path) }
    }

    @Test fun `an image uploaded after its note was left still goes into it`() = runBlocking {
        val embed = "![[Photo.png]]"
        withMoved { api, _ ->
            // Saved, and moved since; the phone's copy is behind.
            val store = NoteStore(files.newFolder())
            store.saveNote(Note("Old.md", hash = "older", content = "Tex"))
            val edit = NoteSaver.withLateEmbed(store, api, "draft:1", "Old.md", "", embed)!!
            assertEquals(listOf("Work/New.md", "h0", "Text\n\n$embed\n"), listOf(edit.path, edit.baseHash, edit.text))
            assertEquals(edit, store.pending("Work/New.md"))
            assertTrue(NoteSaver.saveLocked(store, api, edit) {} is SaveResult.Saved)
            assertEquals(null, NoteSaver.withLateEmbed(store, api, "draft:1", "Gone.md", "", embed))

            // Typing left with it hasn't been sent yet.
            val typed = PendingEdit("Gone.md", "Gone.md", baseHash = "h", text = "Typed", at = 1)
            store.putPending(typed)
            assertEquals("Typed\n\n$embed\n" to "h", NoteSaver.withLateEmbed(store, api, "draft:1", "Gone.md", "", embed)!!.let { it.text to it.baseHash })

            // A new note: nothing written, then written and saved behind the closed screen.
            assertEquals(PendingEdit("draft:2", null, "Work", null, "$embed\n"), NoteSaver.withLateEmbed(store, api, "draft:2", null, "Work", embed)!!.copy(at = 0))
            store.clearPending("draft:2")
            store.rememberCreated("draft:2", "Work/New.md")
            assertEquals("Work/New.md", NoteSaver.withLateEmbed(store, api, "draft:2", null, "Work", embed)!!.path)
        }
    }

    @Test fun `a pin and a tick follow a note that was moved`() = runBlocking {
        withMoved { api, seen ->
            assertEquals("Work/New.md", api.noteMeta("Old.md", pinned = true).path)
            api.toggleTodo(Todo("Old.md", 0, "- [ ] Water", "Water", "open"), true)
            assertEquals(listOf("PATCH /api/notes/meta Old.md", "PATCH /api/notes/meta Work/New.md", "POST /api/todos/toggle Old.md", "POST /api/todos/toggle Work/New.md"), seen)
            assertEquals(404, (runCatching { api.noteMeta("Gone.md", pinned = true) }.exceptionOrNull() as ApiException).code)
        }
    }
}
