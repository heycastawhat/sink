package nz.joshp.sink.data

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.jsonObject
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okio.ByteString.Companion.encodeUtf8
import nz.joshp.sink.reminders.ReminderSync
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.TimeUnit

// ---------- models (match server/src/notes.ts and todos.ts) ----------

@Serializable
data class NoteMeta(
    val path: String,
    val title: String,
    val tags: List<String> = emptyList(),
    val mtime: Long = 0,
    val hash: String = "",
    val pinned: Boolean = false,
    val color: String? = null,
    /** Start of the text, on list results. */
    val excerpt: String? = null,
    /** Search hit with `[match]` brackets, on search results. */
    val snippet: String? = null,
    /** The first image the note embeds (an attachment name or vault path), on list results. */
    val image: String? = null,
) {
    val isBoard get() = path.endsWith(".excalidraw.md", ignoreCase = true)
    /** A PDF filed in a folder (the server lists them as `files`), shown as a card among the notes. */
    val isPdf get() = path.endsWith(".pdf", ignoreCase = true)
    val folder get() = path.substringBeforeLast('/', "")
    val fileName get() = path.substringAfterLast('/').removeSuffix(".md").removeSuffix(".excalidraw").removeSuffix(".pdf")
}

@Serializable
data class Note(
    val path: String,
    val title: String = "",
    val hash: String,
    val content: String,
    val mtime: Long = 0,
    val pinned: Boolean = false,
    val color: String? = null,
)

@Serializable
data class NoteList(val notes: List<NoteMeta> = emptyList(), val folders: List<String> = emptyList(), val files: List<NoteMeta> = emptyList())

@Serializable
private data class SearchResult(val items: List<NoteMeta> = emptyList(), val files: List<NoteMeta> = emptyList())

@Serializable
private data class Conflict(val current: Note? = null)

@Serializable
data class Attached(val path: String, val embed: String)

@Serializable
private data class Trashed(@SerialName("trashed_to") val trashedTo: String)

@Serializable
data class Todo(
    val path: String,
    val line: Int,
    val raw: String,
    val text: String,
    val status: String,
    val due: String? = null,
    @SerialName("remind_at") val remindAt: Long? = null,
    @SerialName("done_on") val doneOn: String? = null,
    @SerialName("note_title") val noteTitle: String = "",
    /** Tasks priority: 0 highest .. 3 none .. 5 lowest. */
    val priority: Int = 3,
    /** 🛫 start date: kept out of the way until then. */
    val start: String? = null,
    /** The note's time in the list this came from; null when that may be out of date. */
    val mtime: Long? = null,
) {
    val open get() = status == "open"
    /** Stable across line moves: same note, same text. */
    val key get() = "$path\n${raw.replace(Regex("""\[[xX ]]"""), "[ ]")}"
}

@Serializable
private data class FolderPath(val path: String)

@Serializable
data class TodoList(val todos: List<Todo> = emptyList(), val today: String = "")

/** Where a ticked line ended up; [next] is the new copy a recurring todo added above it (to take out on undo). */
@Serializable
data class Toggled(val line: Int, val raw: String, val next: String? = null)

private val REMINDER_TIME = Regex("""\(@\d{4}-\d{2}-\d{2}[ T](\d{1,2}):(\d{2})\)""")

/** A todo's reminder time as HH:mm, if its line has one (a due date alone has none). */
fun reminderTime(raw: String): String? =
    REMINDER_TIME.find(raw)?.let { "${it.groupValues[1].padStart(2, '0')}:${it.groupValues[2]}" }
        ?.takeIf { runCatching { java.time.LocalTime.parse(it) }.isSuccess }

/** Where quick todos go (server/src/todos.ts TODO_FILE). */
const val TODO_NOTE = "Todo.md"

/** Keep's card colours, as the server accepts them. */
val NOTE_COLORS = listOf("red", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "brown", "gray")

// ---------- API ----------

private fun Api.pathUrl(endpoint: String, path: String) =
    (base + endpoint).toHttpUrl().newBuilder().addQueryParameter("path", path).build()

private fun Api.authed(url: okhttp3.HttpUrl) = Request.Builder().url(url).header("Authorization", "Bearer $token")

suspend fun Api.notes(): NoteList = call(request("/api/notes").build()) { json.decodeFromString(it) }

suspend fun Api.searchNotes(q: String): List<NoteMeta> {
    val url = (base + "/api/notes").toHttpUrl().newBuilder().addQueryParameter("q", q).addQueryParameter("limit", "100").build()
    return call(authed(url).build()) { json.decodeFromString<SearchResult>(it).let { r -> r.items + r.files } }
}

suspend fun Api.note(path: String): Note = call(authed(pathUrl("/api/notes/file", path)).build()) { json.decodeFromString(it) }

private const val MAX_LIVE_UPDATE_LENGTH = 16 * 1024 * 1024

/** [keepVersion]: keep the text being replaced as a version even mid-sitting (restoring an old version). */
suspend fun Api.saveNote(path: String, content: String, baseHash: String?, keepVersion: Boolean = false, live: LiveHandoff? = null): NoteMeta {
    suspend fun putNote(handoff: LiveHandoff?): NoteMeta {
        val body = buildJsonObject {
            put("content", content)
            if (baseHash == null) put("base_hash", JsonNull) else put("base_hash", baseHash)
            if (keepVersion) put("keep_version", true)
            if (handoff != null) put("live", json.encodeToJsonElement(LiveHandoff.serializer(), handoff))
        }
        return call(authed(pathUrl("/api/notes/file", path)).put(jsonBody(body)).build()) { json.decodeFromString(it) }
    }

    if (live == null) return putNote(null)
    if (baseHash.isNullOrEmpty()) throw ApiException(400, "invalid live save")
    if (!takesLive()) {
        settleLive(this, path, live)
        return putNote(null)
    }
    if (live.update.length > MAX_LIVE_UPDATE_LENGTH) return putNote(null)
    return try {
        putNote(live)
    } catch (e: ApiException) {
        if (e.code != 413) throw e
        putNote(null)
    }
}

/** An earlier version of a note (version history): when, how big, and how it starts. */
@Serializable
data class Version(val id: Long, val at: Long, val size: Int = 0, val preview: String = "")

@Serializable
private data class VersionList(val items: List<Version>)

@Serializable
private data class VersionText(val content: String)

/** A note's earlier versions, newest first. */
suspend fun Api.versions(path: String): List<Version> =
    call(authed(pathUrl("/api/notes/versions", path)).build()) { json.decodeFromString<VersionList>(it).items }

/** One earlier version's full text. */
suspend fun Api.versionText(path: String, id: Long): String =
    call(authed(pathUrl("/api/notes/versions/$id", path)).build()) { json.decodeFromString<VersionText>(it).content }

/** [clientId] is the same on every try, so one whose answer was lost doesn't leave a second note. */
suspend fun Api.createNote(folder: String, title: String, content: String, clientId: String? = null): NoteMeta {
    val body = buildJsonObject {
        clientId?.let { put("client_id", it) }
        put("folder", folder)
        put("title", title)
        put("content", content)
    }
    return call(request("/api/notes").post(jsonBody(body)).build()) { json.decodeFromString(it) }
}

/** The server fetches the page and saves its article as a note (the web clipper). */
suspend fun Api.clipUrl(url: String): NoteMeta {
    val body = buildJsonObject { put("url", url) }
    return call(request("/api/clip").post(jsonBody(body)).build()) { json.decodeFromString(it) }
}

private val NOTE_FRONTMATTER = Regex("""^---\r?\n[\s\S]*?\r?\n---(\r?\n|$)""")
private val FRONTMATTER_YAML = Regex("""^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)""")
private val FRONTMATTER_LINE = Regex("""^(\w[\w-]*):\s*(.*)$""")
private val FRONTMATTER_TRUE = Regex("""^(true|yes|1)$""", RegexOption.IGNORE_CASE)

/** Pin and colour read from a note's YAML frontmatter (mirrors server/src/notes.ts readFrontmatter). */
data class FrontmatterMeta(val pinned: Boolean = false, val color: String? = null)

fun frontmatterMeta(content: String): FrontmatterMeta {
    val yaml = FRONTMATTER_YAML.find(content)?.groupValues?.get(1) ?: return FrontmatterMeta()
    var pinned = false
    var color: String? = null
    for (line in yaml.split(Regex("""\r?\n"""))) {
        val m = FRONTMATTER_LINE.matchEntire(line) ?: continue
        val raw = m.groupValues[2].trim()
        val value = if (raw.length >= 2 && ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith('\'') && raw.endsWith('\'')))) {
            raw.substring(1, raw.length - 1).trim()
        } else raw
        when (m.groupValues[1]) {
            "pinned" -> pinned = FRONTMATTER_TRUE.matches(value)
            "color" -> value.lowercase().takeIf { it in NOTE_COLORS }?.let { color = it }
        }
    }
    return FrontmatterMeta(pinned, color)
}

/**
 * What the editor should hold after a pin or colour change rewrote the note's frontmatter on the server (mirrors
 * web/src/notes.js setMeta). Untouched since [savedBefore]: the server's text. Typed meanwhile: that body under the
 * server's new frontmatter. Either way the next autosave can't write the old pin or colour back.
 */
fun textAfterMeta(editorText: String, savedBefore: String, serverContent: String): String {
    if (editorText == savedBefore) return serverContent
    val frontmatter = NOTE_FRONTMATTER.find(serverContent)?.value ?: ""
    val body = editorText.removePrefix(NOTE_FRONTMATTER.find(editorText)?.value ?: "")
    return frontmatter + body
}

/** Pin and colour; `clearColor` sends `color: null`. */
suspend fun Api.noteMeta(path: String, pinned: Boolean? = null, color: String? = null, clearColor: Boolean = false): NoteMeta {
    val body = buildJsonObject {
        pinned?.let { put("pinned", it) }
        if (clearColor) put("color", JsonNull) else color?.let { put("color", it) }
    }
    return following(path) { p -> call(authed(pathUrl("/api/notes/meta", p)).patch(jsonBody(body)).build()) { json.decodeFromString(it) } }
}

@Serializable
internal data class MetaChange(val pinned: Boolean? = null, val color: String? = null, val clearColor: Boolean = false) {
    fun then(next: MetaChange) = MetaChange(
        pinned = next.pinned ?: pinned,
        color = if (next.clearColor) null else next.color ?: color,
        clearColor = next.clearColor || (next.color == null && clearColor),
    )
}

internal sealed interface MetaResult {
    data class Saved(val note: Note) : MetaResult
    data class Failed(val message: String) : MetaResult
    data object Offline : MetaResult
}

suspend fun Api.moveNote(from: String, to: String) {
    val body = buildJsonObject {
        put("from", from)
        put("to", to)
    }
    call(request("/api/notes/move").post(jsonBody(body)).build()) { }
}

/** A copy beside the note, `Name copy.md` (numbered if taken); without publish/searchable. */
suspend fun Api.duplicateNote(path: String): NoteMeta {
    val body = buildJsonObject { put("path", path) }
    return call(request("/api/notes/duplicate").post(jsonBody(body)).build()) { json.decodeFromString(it) }
}

/** Moves a note to the trash; returns where it went, for [restoreNote]. */
suspend fun Api.trashNote(path: String): String =
    call(authed(pathUrl("/api/notes/file", path)).delete().build()) { json.decodeFromString<Trashed>(it).trashedTo }

@Serializable
private data class ShareJson(
    val id: String? = null,
    val editable: Boolean = false,
    @SerialName("edited_by") val editedBy: String? = null,
    @SerialName("edited_at") val editedAt: Long? = null,
)

/** A note's share link (anyone can read it at /s/<id>, and edit it if [editable]); [editedBy] made the last edit through it. */
data class ShareLink(val url: String, val editable: Boolean, val editedBy: String?, val editedAt: Long?)

private fun Api.parseShare(body: String): ShareLink? =
    json.decodeFromString<ShareJson>(body).let { s -> s.id?.let { ShareLink(absolute("/s/$it"), s.editable, s.editedBy, s.editedAt) } }

/** The note's share link, or null if it isn't shared. */
suspend fun Api.shareLink(path: String): ShareLink? = call(authed(pathUrl("/api/notes/share", path)).build()) { parseShare(it) }

/** Shares the note (or returns its existing link), letting the link edit or not. */
suspend fun Api.share(path: String, editable: Boolean): ShareLink =
    call(request("/api/notes/share").post(jsonBody(buildJsonObject { put("path", path); put("editable", editable) })).build()) { parseShare(it)!! }

/** Stops sharing the note: its link stops working. */
suspend fun Api.unshare(path: String) {
    call(authed(pathUrl("/api/notes/share", path)).delete().build()) { }
}

/** Puts a trashed note back (numbered if its name is taken now). */
suspend fun Api.restoreNote(trashPath: String): NoteMeta {
    val body = buildJsonObject { put("path", trashPath) }
    return call(request("/api/notes/trash/restore").post(jsonBody(body)).build()) { json.decodeFromString(it) }
}

/** Creates a folder (and any missing parents); returns its path. */
suspend fun Api.createFolder(path: String): String {
    val body = buildJsonObject { put("path", path) }
    return call(request("/api/notes/folders").post(jsonBody(body)).build()) { json.decodeFromString<FolderPath>(it).path }
}

/** Puts a whole trashed folder back (numbered if its name is taken now); returns where it went. */
suspend fun Api.restoreFolder(trashPath: String): String {
    val body = buildJsonObject { put("path", trashPath) }
    return call(request("/api/notes/trash/restore").post(jsonBody(body)).build()) { json.decodeFromString<FolderPath>(it).path }
}

/** Uploads a file into attachments/, or into [folder] ("" the top level) to file it there. */
suspend fun Api.attach(name: String, mime: String, bytes: ByteArray, folder: String? = null): Attached {
    val form = MultipartBody.Builder().setType(MultipartBody.FORM)
        .addFormDataPart("file", name, bytes.toRequestBody(mime.toMediaType()))
        .apply { if (folder != null) addFormDataPart("folder", folder) }
        .build()
    return call(request("/api/notes/attachments").post(form).build()) { json.decodeFromString(it) }
}

/** Blocking: the WebView asks for images on its own thread. [exact]: [ref] is a vault path, even with no folder. */
fun Api.attachmentBytes(ref: String, exact: Boolean = false): Pair<String, ByteArray>? {
    val url = (base + "/api/notes/attachment").toHttpUrl().newBuilder()
        .addQueryParameter(if (exact || '/' in ref) "path" else "name", ref)
        .build()
    Http.client.newCall(authed(url).build()).execute().use { res ->
        if (!res.isSuccessful) return null
        return (res.header("content-type") ?: "application/octet-stream") to res.body.bytes()
    }
}

/** Blocking: page one of a PDF filed in a folder, as a JPEG for its card. */
fun Api.pdfThumbnailBytes(path: String): Pair<String, ByteArray>? {
    val url = (base + "/api/notes/thumbnail").toHttpUrl().newBuilder().addQueryParameter("path", path).build()
    Http.client.newCall(authed(url).build()).execute().use { res ->
        if (!res.isSuccessful) return null
        return "image/jpeg" to res.body.bytes()
    }
}

private const val STALE_ATTACHMENT_MS = 60 * 60 * 1000L
private val refreshing: MutableSet<String> = java.util.concurrent.ConcurrentHashMap.newKeySet()

/**
 * Blocking: an attachment from the on-disk cache in [dir], fetched (and kept) first if it isn't there yet. The file
 * and its content type, or null if it can't be had.
 */
fun Api?.cachedAttachment(dir: File, ref: String, fetch: Api.() -> Pair<String, ByteArray>? = { attachmentBytes(ref) }): Pair<File, String>? {
    val id = java.security.MessageDigest.getInstance("SHA-1").digest(ref.toByteArray()).joinToString("") { "%02x".format(it) }
    val file = File(dir, id)
    val typeFile = File(dir, "$id.type")
    // The cache can be cleared, or the phone be full, at any point.
    fun load() = runCatching {
        val (type, bytes) = this?.fetch() ?: return@runCatching false
        dir.mkdirs()
        typeFile.writeText(type)
        // Whole or not there: a download cut short, or still being written for another view, would show as a broken image.
        val part = File.createTempFile(id, ".part", dir)
        part.writeBytes(bytes)
        part.renameTo(file)
    }.getOrDefault(false)
    if (!file.isFile) {
        if (!load()) return null
    } else if (this != null && !ref.startsWith("pdf:") && System.currentTimeMillis() - file.lastModified() > STALE_ATTACHMENT_MS && refreshing.add(file.path)) {
        // The file may have been replaced on the server under the same name: this view gets what's here, the next the new one.
        NoteSaver.scope.launch {
            // Offline or a slow server: not asked again by every view.
            if (!load()) file.setLastModified(System.currentTimeMillis())
            refreshing.remove(file.path)
        }
    }
    return file to (typeFile.takeIf { it.isFile }?.let { runCatching { it.readText() }.getOrNull() }?.substringBefore(';') ?: "application/octet-stream")
}

/** The server's enabled plugins, as the JSON array the editor page takes (GET /api/plugins -> "plugins"). */
suspend fun Api.pluginsJson(): String = call(request("/api/plugins").build()) {
    json.parseToJsonElement(it).jsonObject["plugins"]?.toString() ?: "[]"
}

/**
 * Blocking: a file the editor page asks for at https://sink.server/<path> (a plugin's client script, styles or its
 * GET routes), fetched from the server with our token. Only plugin paths; nothing else of the API is reachable.
 */
fun Api.pluginFile(pathAndQuery: String): Triple<Int, String, ByteArray>? {
    if (!pathAndQuery.startsWith("/plugins/") && !pathAndQuery.startsWith("/api/plugins/")) return null
    Http.client.newCall(authed((base + pathAndQuery).toHttpUrl()).build()).execute().use { res ->
        return Triple(res.code, res.header("content-type") ?: "application/octet-stream", res.body.bytes())
    }
}

/** The notes that link to [path], as the JSON array the editor page's `sink.backlinks()` takes. */
suspend fun Api.backlinksJson(path: String): String =
    call(request("/api/notes/backlinks?path=${java.net.URLEncoder.encode(path, "UTF-8").replace("+", "%20")}").build()) {
        json.parseToJsonElement(it).jsonObject["items"]?.toString() ?: "[]"
    }

/** Notes that write [path]'s name without linking it, as the JSON array the editor page's `sink.mentions()` takes. */
suspend fun Api.mentionsJson(path: String): String =
    call(request("/api/notes/mentions?path=${java.net.URLEncoder.encode(path, "UTF-8").replace("+", "%20")}").build()) {
        json.parseToJsonElement(it).jsonObject["items"]?.toString() ?: "[]"
    }

/** Turns the mention at [start] in [src] into a link to [target]; 409 if [src] changed since [baseHash]. */
suspend fun Api.linkMention(src: String, target: String, start: Int, text: String, baseHash: String) {
    val body = buildJsonObject {
        put("path", src)
        put("target", target)
        put("start", start)
        put("text", text)
        put("base_hash", baseHash)
    }
    call(request("/api/notes/mentions/link").post(jsonBody(body)).build()) { }
}

@Serializable
data class TodoCount(val overdue: Int = 0, val today: Int = 0)

suspend fun Api.todoCount(): TodoCount = call(request("/api/todos/count").build()) { json.decodeFromString(it) }

suspend fun Api.todos(view: String = "open"): TodoList = call(request("/api/todos?view=$view").build()) { json.decodeFromString(it) }

suspend fun Api.toggleTodo(t: Todo, done: Boolean, next: String? = null): Toggled = following(t.path) { path ->
    val body = buildJsonObject {
        put("path", path)
        put("line", t.line)
        put("raw", t.raw)
        put("done", done)
        t.mtime?.let { put("mtime", it) }
        next?.let { put("next", it) }
    }
    call(request("/api/todos/toggle").post(jsonBody(body)).build()) { json.decodeFromString<Toggled>(it) }
}

/**
 * Changes a todo's text and/or its date, or its [status] ("cancelled" to cancel it). With [setDate], [due] and [time]
 * are written as given (null clears); without, the date and reminder stay as they are.
 */
suspend fun Api.editTodo(
    t: Todo,
    text: String? = null,
    setDate: Boolean = false,
    due: String? = null,
    time: String? = null,
    status: String? = null,
) = following(t.path) { path ->
    val body = buildJsonObject {
        put("path", path)
        put("line", t.line)
        put("raw", t.raw)
        text?.let { put("text", it) }
        status?.let { put("status", it) }
        if (setDate) {
            put("due", due)
            put("time", if (due == null) null else time)
        }
    }
    call(request("/api/todos/edit").post(jsonBody(body)).build()) { }
}

/** Where a quick todo went, and the date and time the server read off its text ("call mum tomorrow 6pm"). */
@Serializable
data class Added(val path: String = TODO_NOTE, val due: String? = null, val time: String? = null)

/** [today]: the day it was typed, if that was offline, for "tomorrow" to count from. */
suspend fun Api.addTodo(text: String, due: String?, time: String?, clientId: String, today: String? = null): Added {
    val body = buildJsonObject {
        put("client_id", clientId)
        put("text", text)
        due?.let { put("due", it) }
        if (due != null) time?.let { put("time", it) }
        put("natural", true)
        today?.let { put("today", it) }
    }
    return call(request("/api/todos").post(jsonBody(body)).build()) { json.decodeFromString<Added>(it) }
}

// ---------- local copy ----------

@Serializable
data class LiveHandoff(val guid: String, val update: String)

/** An edit not yet on the server. [path] null = a new note that has no file yet. */
@Serializable
data class PendingEdit(
    val key: String,
    val path: String?,
    val folder: String = "",
    @SerialName("base_hash") val baseHash: String?,
    val text: String,
    val at: Long = 0,
    val conflictCopy: Boolean = false,
    val live: LiveHandoff? = null,
)

/** A todo not yet on the server. [id] is the same on every try, so it's added once; [refused] is why it never will be. */
@Serializable
data class QueuedTodo(val id: String, val text: String, val due: String?, val time: String?, val today: String, val at: Long, val refused: String? = null)

/** A [PendingEdit] the server refused for good, by its key. */
@Serializable
data class RefusedEdit(val key: String, val path: String?, val name: String, val reason: String)

/**
 * Notes as last seen, so the grid and notes open offline, plus edits waiting for the network.
 * Plain JSON files under the app's files dir.
 */
/** Until the server has been asked once: Sink's built-in editor plugins, which ship inside the app anyway. */
private const val DEFAULT_PLUGINS =
    """[{"id":"diagrams","bundled_client":true},{"id":"math","bundled_client":true},{"id":"daily","bundled_client":true}]"""

class NoteStore internal constructor(private val filesDir: File) {
    constructor(context: Context) : this(context.filesDir)

    private val dir = folder(filesDir).apply { mkdirs() }
    private val notesDir = File(dir, "content").apply { mkdirs() }
    private val pendingDir = File(dir, "pending").apply { mkdirs() }
    // Older versions kept these by token, so signing in again lost them.
    private fun metaDir(api: Api) = File(dir, "meta").apply {
        if (!exists()) File(dir, "meta-" + id(api.base + "\n" + api.token)).renameTo(this)
        mkdirs()
    }
    private fun metaFile(api: Api, path: String) = File(metaDir(api), id(path))

    @Serializable
    private data class PendingMeta(val path: String, val change: MetaChange)

    internal fun pendingMeta(api: Api, path: String): MetaChange? =
        readPendingMeta(metaFile(api, path))?.change

    internal fun allMetaPaths(api: Api): List<String> =
        metaDir(api).listFiles().orEmpty().filterNot { it.name.endsWith(".tmp") }.mapNotNull { readPendingMeta(it)?.path }

    internal fun putPendingMeta(api: Api, path: String, change: MetaChange) =
        atomic(metaFile(api, path), json.encodeToString(PendingMeta.serializer(), PendingMeta(path, change)))

    internal fun clearPendingMeta(api: Api, path: String) {
        metaFile(api, path).delete()
    }

    private fun readPendingMeta(file: File): PendingMeta? =
        runCatching { json.decodeFromString<PendingMeta>(file.readText()) }.getOrNull()
    private val listFile = File(dir, "list.json")

    private val accountFile = File(dir, "account")

    /** Whose notes these are; null if saved by a version that didn't say. */
    internal fun account(): String? = runCatching { accountFile.readText() }.getOrNull()
    internal fun setAccount(account: String) = atomic(accountFile, account)

    /**
     * The store for [account], in use from now on. Each account's notes and unsent edits stay in a folder of their own,
     * so work still going for the last one can't reach the next one's. Notes from before the store said whose they
     * were go to whoever signs in, unless they have some already.
     */
    internal fun switchTo(account: String): NoteStore = synchronized(LOCK) {
        // From before servers had ids, the subject is all that was recorded: it's this server's then.
        val subject = account.substringAfter('\n')
        val stores = filesDir.listFiles().orEmpty().filter { it.isDirectory && (it.name == "notes" || it.name.startsWith("notes-")) }
            .associateBy { runCatching { File(it, "account").readText() }.getOrNull() }
        val mine = stores[account] ?: stores[subject] ?: File(filesDir, "notes").takeIf { !File(it, "account").exists() } ?: File(filesDir, "notes-" + id(account))
        atomic(inUse(filesDir), mine.name)
        NoteStore(filesDir).also { it.setAccount(account) }
    }

    /** False once another account has signed in: nothing may be sent from here with its session. */
    internal val current get() = folder(filesDir) == dir

    private fun id(s: String) = MessageDigest.getInstance("SHA-1").digest(s.toByteArray()).joinToString("") { "%02x".format(it) }

    private val pluginsFile = File(dir, "plugins.json")
    /** Last plugin list from the server, so built-in plugins (diagrams, math) still work offline. */
    fun plugins(): String = runCatching { pluginsFile.readText() }.getOrDefault(DEFAULT_PLUGINS)
    fun savePlugins(list: String) = atomic(pluginsFile, list)

    private val openedFile = File(dir, "opened.json")
    private val openedSerializer = MapSerializer(String.serializer(), Long.serializer())

    /** When this phone last opened each note (path -> epoch ms), for Recents. Newest 200 only. */
    fun opened(): Map<String, Long> = runCatching { json.decodeFromString(openedSerializer, openedFile.readText()) }.getOrDefault(emptyMap())

    fun markOpened(path: String, at: Long) = saveOpened(opened() + (path to at))

    /** A note was moved or renamed: its open time follows it. */
    fun renameOpened(from: String, to: String) {
        val map = opened()
        val at = map[from] ?: return
        saveOpened(map - from + (to to at))
    }

    private fun saveOpened(map: Map<String, Long>) =
        atomic(openedFile, json.encodeToString(openedSerializer, map.entries.sortedByDescending { it.value }.take(200).associate { it.key to it.value }))

    fun list(): NoteList? = runCatching { json.decodeFromString<NoteList>(listFile.readText()) }.getOrNull()
    fun saveList(list: NoteList) = atomic(listFile, json.encodeToString(NoteList.serializer(), list))

    fun note(path: String): Note? = runCatching { json.decodeFromString<Note>(File(notesDir, id(path)).readText()) }.getOrNull()
    fun saveNote(note: Note) = atomic(File(notesDir, id(note.path)), json.encodeToString(Note.serializer(), note))

    internal fun saveLiveRevision(path: String, hash: String, content: String) {
        val cached = note(path) ?: return
        if (hash == cached.hash) return
        // On reconnect, the room can announce its hash before the new text reaches the editor.
        if (content.encodeUtf8().sha256().hex() != hash) return
        runCatching { saveNote(cached.copy(hash = hash, content = content)) }
    }

    /** A note was moved or renamed elsewhere: what the phone has of it follows, an edit still to send too. */
    internal fun follow(from: String, to: String) = synchronized(LOCK) {
        note(from)?.let {
            if (note(to) == null) saveNote(it.copy(path = to))
            forget(from)
        }
        val edit = pending(from)
        if (edit != null && pending(to) == null) {
            putPending(edit.copy(key = to, path = to, conflictCopy = false))
            clearPending(from)
        }
    }

    /** A save found the note at [to]: the phone's old copy goes, as the caller has kept the new one. */
    internal fun moved(from: String, to: String) {
        if (from == to) return
        forget(from)
        renameOpened(from, to)
    }

    fun forget(path: String) {
        File(notesDir, id(path)).delete()
    }

    fun pending(key: String): PendingEdit? =
        runCatching { json.decodeFromString<PendingEdit>(File(pendingDir, id(key)).readText()) }.getOrNull()

    fun allPending(): List<PendingEdit> =
        pendingDir.listFiles().orEmpty().filterNot { it.name.endsWith(".tmp") }.mapNotNull { f -> runCatching { json.decodeFromString<PendingEdit>(f.readText()) }.getOrNull() }

    /** Number of edits waiting for a network connection or conflict resolution; one only just kept is still being sent. */
    fun pendingCount(now: Long = System.currentTimeMillis()): Int =
        pendingDir.listFiles().orEmpty().count { it.isFile && !it.name.endsWith(".tmp") && !File(refusedDir, it.name).exists() && now - it.lastModified() >= 3_000 }

    private val createdDir = File(dir, "created").apply { mkdirs() }

    /** A new note's draft [key] became [path], so its screen can carry on in that file, even rebuilt after it was closed. */
    fun rememberCreated(key: String, path: String) = atomic(File(createdDir, id(key)), path)

    /** Where the draft [key] was saved; null if it hasn't been. */
    fun created(key: String): String? = File(createdDir, id(key)).takeIf { it.isFile }?.readText()

    /** Puts [edit] in the queue, unless something newer was kept meanwhile. False if so. */
    internal fun keepPending(edit: PendingEdit): Boolean = synchronized(LOCK) {
        ((pending(edit.key)?.at ?: 0) <= edit.at).also { if (it) putPending(edit) }
    }

    fun putPending(p: PendingEdit) = synchronized(LOCK) {
        atomic(File(pendingDir, id(p.key)), json.encodeToString(PendingEdit.serializer(), p))
        File(refusedDir, id(p.key)).delete()
        Unit
    }

    fun clearPending(key: String) = synchronized(LOCK) {
        File(pendingDir, id(key)).delete()
        File(refusedDir, id(key)).delete()
        Unit
    }

    private val todosDir = File(dir, "todos").apply { mkdirs() }

    /** Todos waiting to be sent, oldest first. */
    fun todos(): List<QueuedTodo> =
        todosDir.listFiles().orEmpty().filterNot { it.name.endsWith(".tmp") }
            .mapNotNull { runCatching { json.decodeFromString<QueuedTodo>(it.readText()) }.getOrNull() }.sortedBy { it.at }

    fun putTodo(t: QueuedTodo) = atomic(File(todosDir, id(t.id)), json.encodeToString(QueuedTodo.serializer(), t))
    fun clearTodo(id: String) {
        File(todosDir, id(id)).delete()
    }

    // Beside the edits, not in them: the badge looks every two seconds, and a refused one can be huge.
    private val refusedDir = File(dir, "refused").apply { mkdirs() }

    /** The server won't take [edit] however often it's sent. It stays, but isn't sent again until it's changed or opened. */
    internal fun refuse(edit: PendingEdit, reason: String) = synchronized(LOCK) {
        if (keepPending(edit)) {
            val name = edit.path?.substringAfterLast('/')?.removeSuffix(".md") ?: NoteSaver.titleFor(edit.text).ifEmpty { "New note" }
            atomic(File(refusedDir, id(edit.key)), json.encodeToString(RefusedEdit.serializer(), RefusedEdit(edit.key, edit.path, name, reason)))
        }
    }

    internal fun refused(key: String): RefusedEdit? =
        runCatching { json.decodeFromString<RefusedEdit>(File(refusedDir, id(key)).readText()) }.getOrNull()

    fun allRefused(): List<RefusedEdit> =
        refusedDir.listFiles().orEmpty().filterNot { it.name.endsWith(".tmp") }
            .mapNotNull { runCatching { json.decodeFromString<RefusedEdit>(it.readText()) }.getOrNull() }

    /** Why [path] can't be changed on the server yet, if it has edits still here. */
    internal fun blocked(path: String): String? = when {
        pending(path) == null -> null
        refused(path) != null -> "The server refused your last edits to this note. Copy or discard them from the notes list first."
        else -> "This note has edits still on their way to the server. Try again once they're saved."
    }

    /** [edit] is on the server. Text kept since by the same note stays. */
    internal fun clearSaved(edit: PendingEdit) = synchronized(LOCK) {
        if (newer(edit) == null) clearPending(edit.key)
    }

    /** [edit] went to another file, [path]: a new note's first, or a conflict copy. Text kept since goes there too. */
    internal fun clearSaved(edit: PendingEdit, path: String, hash: String) = synchronized(LOCK) {
        val newer = newer(edit)
        clearPending(edit.key)
        if (newer != null) putPending(newer.copy(key = path, path = path, baseHash = hash, conflictCopy = false, live = null))
    }

    private fun newer(edit: PendingEdit) = pending(edit.key)?.takeIf { it.at > edit.at && it.text != edit.text }

    private fun atomic(file: File, text: String) = synchronized(LOCK) {
        val tmp = File(file.parentFile, file.name + ".tmp")
        tmp.writeText(text)
        tmp.renameTo(file)
        Unit
    }

    private companion object {
        /** A screen keeps text without waiting for a save on its way, which reads and clears the same files. */
        val LOCK = Any()

        /** Names the folder of the account signed in. */
        fun inUse(filesDir: File) = File(filesDir, "notes-in-use")
        fun folder(filesDir: File) = File(filesDir, runCatching { inUse(filesDir).readText() }.getOrDefault("notes"))
    }
}

/** The server will never take it, however often it's sent. */
internal fun isRefusal(e: Throwable) = e is ApiException && (e.code == 400 || e.code == 413)

/** What a save came to. */
internal sealed interface SaveResult {
    /** Written; [meta] is the file now. */
    data class Saved(val meta: NoteMeta) : SaveResult
    data class Acknowledged(val outcome: QueuedSave.Saved) : SaveResult
    /** Changed elsewhere: their version is [theirs]; ours went to [copy] (null if theirs already matched ours). */
    data class Conflict(val theirs: Note?, val copy: NoteMeta?, val savedText: String) : SaveResult
    /** No network or the NAS is down: kept on the phone, retried by [NoteSync]. */
    data object Offline : SaveResult
    data class Failed(val message: String) : SaveResult
}

internal sealed interface QueuedSave {
    val edit: PendingEdit

    fun matches(queued: PendingEdit?, key: String, baseHash: String?) =
        edit == queued && edit.key == key && edit.baseHash == baseHash

    data class Saved(override val edit: PendingEdit, val path: String, val hash: String) : QueuedSave
    data class Conflict(override val edit: PendingEdit, val server: Note?, val copy: NoteMeta?) : QueuedSave {
        fun result() = SaveResult.Conflict(server, copy, edit.text)
    }

    fun beforeWrite(next: PendingEdit, queued: PendingEdit?): SaveResult? {
        if (!matches(queued, next.key, next.baseHash)) return null
        return when (this) {
            is Saved -> if (path == next.path || (next.path != null && edit.path == next.path)) SaveResult.Acknowledged(this) else null
            is Conflict -> result()
        }
    }
}

/**
 * Saves the way the web app does: the hash we last saw goes with the text, and a mismatch never overwrites.
 * The other side's version wins the file; ours is kept as "<name> (conflict <time>)" beside it.
 */
object NoteSaver {
    /** Saves outlive the screen that started them (leaving a note flushes it). */
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val lock = Mutex()
    private val outcomes = mutableMapOf<String, QueuedSave>()
    private val _completed = MutableSharedFlow<QueuedSave>()
    internal val completed = _completed.asSharedFlow()
    private val _metaCompleted = MutableSharedFlow<Pair<String, Note>>()
    /** The path a pin or colour was changed at, and the note after: elsewhere, if it had been moved. */
    internal val metaCompleted = _metaCompleted.asSharedFlow()

    /** Makes the phone's copy [account]'s, once any save under way is done. */
    internal suspend fun switchAccount(context: Context, account: String) = withContext(Dispatchers.IO) {
        lock.withLock {
            val store = NoteStore(context)
            if (store.account() == account) return@withLock
            // Kept by name only, and two accounts can each have a Photo.jpg.
            for (cache in listOf("attachments", "pdf")) File(context.cacheDir, cache).deleteRecursively()
            store.switchTo(account)
            outcomes.clear()
        }
    }

    /** Keeps an edit on the phone when there's no session to send it with. */
    internal suspend fun keep(store: NoteStore, edit: PendingEdit) = withContext(Dispatchers.IO) {
        lock.withLock { store.putPending(edit) }
    }

    /** [NoteStore.follow], once any save under way is done. */
    internal suspend fun follow(store: NoteStore, from: String, to: String) = withContext(Dispatchers.IO) {
        lock.withLock { store.follow(from, to) }
    }

    /**
     * Puts the [embed] of a file that finished uploading after its note was left at the end of that note: [path], or the
     * new note [draftKey], which may have been saved since or never written at all.
     */
    internal suspend fun addLateEmbed(context: Context, store: NoteStore, api: Api, draftKey: String, path: String?, folder: String, embed: String) = embedLock.withLock {
        val edit = withContext(Dispatchers.IO) { lock.withLock { withLateEmbed(store, api, draftKey, path, folder, embed) } }
        if (edit != null) save(context, store, api, edit, queued = null, kept = true)
    }
    // Of two for one note, the second has to start from the first's save.
    private val embedLock = Mutex()

    /** The edit that adds it, kept on the phone already; null if the note is gone. */
    internal suspend fun withLateEmbed(store: NoteStore, api: Api, draftKey: String, path: String?, folder: String, embed: String): PendingEdit? {
        val at = path ?: store.created(draftKey)
        val waiting = store.pending(at ?: draftKey)
        val edit = when {
            waiting != null -> waiting
            at == null -> PendingEdit(draftKey, null, folder, null, "")
            else -> {
                // The phone's copy can be behind what live editing wrote.
                val now = try {
                    following(at) { api.note(it) }
                } catch (e: IOException) {
                    if ((e as? ApiException)?.code == 404) return null
                    store.note(at) ?: return null
                }
                PendingEdit(now.path, now.path, baseHash = now.hash, text = now.content)
            }
        }
        val before = edit.text.trimEnd()
        return edit.copy(text = if (before.isEmpty()) "$embed\n" else "$before\n\n$embed\n", at = System.currentTimeMillis()).also(store::putPending)
    }

    internal suspend fun lastOutcome(path: String): QueuedSave? = lock.withLock { outcomes[path] }

    fun titleFor(text: String): String {
        Regex("""^#\s+(.+)$""", RegexOption.MULTILINE).find(text)?.let { return it.groupValues[1].trim().take(60) }
        // A shared photo on its own is named after the file, not "![[Photo.jpg]]".
        val embed = Regex("""^!\[\[([^\]|]+)[^\]]*]]$""")
        val lines = text.trim().lineSequence().map { it.trim() }.filter { it.isNotEmpty() }.toList()
        val first = lines.firstOrNull { !embed.matches(it) }
            ?: return lines.firstOrNull()?.let { embed.find(it)!!.groupValues[1].substringBeforeLast('.') }.orEmpty().take(60)
        return first.replace(Regex("""^[-*+]\s+(\[.]\s+)?|^#+\s+"""), "").take(60)
    }

    /** [kept]: the edit is in the store already, where a rebuilt screen may have found it, so that one hears how it went. */
    internal suspend fun save(context: Context, store: NoteStore, api: Api, edit: PendingEdit, queued: PendingEdit?, kept: Boolean): SaveResult =
        save(edit, queued, kept) { saveLocked(store, api, edit) { NoteSync.enqueue(context) } }

    internal suspend fun save(edit: PendingEdit, queued: PendingEdit?, kept: Boolean = false, write: suspend () -> SaveResult): SaveResult = lock.withLock {
        outcomes[edit.key]?.beforeWrite(edit, queued)?.let { return@withLock it }
        write().also { result ->
            val resolved = outcome(edit, result)
            if ((kept || edit == queued) && resolved != null) {
                outcomes[edit.key] = resolved
                scope.launch { _completed.emit(resolved) }
            }
        }
    }

    private fun outcome(edit: PendingEdit, result: SaveResult): QueuedSave? = when (result) {
        is SaveResult.Saved -> QueuedSave.Saved(edit, result.meta.path, result.meta.hash)
        is SaveResult.Conflict -> QueuedSave.Conflict(edit, result.theirs, result.copy)
        else -> null
    }

    internal suspend fun sync(store: NoteStore, api: Api, edit: PendingEdit): SaveResult? {
        var outcome: QueuedSave? = null
        val result = lock.withLock {
            if (store.pending(edit.key) != edit) return@withLock null
            saveLocked(store, api, edit, requeue = null).also { result ->
                val completed = outcome(edit, result)
                if (completed != null) {
                    outcomes[edit.key] = completed
                    outcome = completed
                }
            }
        }
        outcome?.let { _completed.emit(it) }
        return result
    }

    /**
     * Sends a queued todo. A failure leaves it queued, unless the server refused it. Null if it's not queued any more:
     * another try got it through, or it was taken back. [typedNow]: the server goes by its own today.
     */
    internal suspend fun sendTodo(store: NoteStore, api: Api, id: String, typedNow: Boolean = false): Result<Added>? = withContext(NonCancellable + Dispatchers.IO) {
        todoLock.withLock {
            val todo = store.todos().find { it.id == id } ?: return@withLock null
            runCatching { api.addTodo(todo.text, todo.due, todo.time, todo.id, todo.today.takeUnless { typedNow }) }
                .onSuccess { store.clearTodo(id) }
                .onFailure { if (isRefusal(it)) store.putTodo(todo.copy(refused = it.message)) }
        }
    }

    /** Takes a todo back out of the queue; false if it was sent meanwhile. */
    internal suspend fun takeTodo(store: NoteStore, id: String): Boolean = todoLock.withLock {
        store.todos().any { it.id == id }.also { store.clearTodo(id) }
    }
    private val todoLock = Mutex()

    internal suspend fun changeMeta(context: Context, store: NoteStore, api: Api, path: String, change: MetaChange): MetaResult =
        withContext(NonCancellable + Dispatchers.IO) {
            lock.withLock {
                if (store.refused(path) != null) return@withLock MetaResult.Failed(store.blocked(path)!!)
                val next = store.pendingMeta(api, path)?.then(change) ?: change
                store.putPendingMeta(api, path, next)
                saveMetaLocked(store, api, path, next).also {
                    if (it == MetaResult.Offline) NoteSync.enqueue(context)
                }
            }
        }

    internal suspend fun syncMeta(store: NoteStore, api: Api, path: String): MetaResult? {
        val result = lock.withLock {
            val change = store.pendingMeta(api, path) ?: return@withLock null
            saveMetaLocked(store, api, path, change)
        }
        if (result is MetaResult.Saved) _metaCompleted.emit(path to result.note)
        return result
    }

    private suspend fun saveMetaLocked(store: NoteStore, api: Api, path: String, change: MetaChange): MetaResult {
        if (store.pending(path) != null) return MetaResult.Offline
        return try {
            val updated = api.note(api.noteMeta(path, change.pinned, change.color, change.clearColor).path)
            store.saveNote(updated)
            store.moved(path, updated.path)
            store.clearPendingMeta(api, path)
            MetaResult.Saved(updated)
        } catch (e: ApiException) {
            if (e.code == 401 || e.code == 409 || e.code >= 500) MetaResult.Offline
            else {
                store.clearPendingMeta(api, path)
                MetaResult.Failed(e.message ?: "Couldn't change it")
            }
        } catch (_: IOException) {
            MetaResult.Offline
        }
    }

    internal suspend fun saveLocked(store: NoteStore, api: Api, edit: PendingEdit, requeue: (() -> Unit)?): SaveResult {
        // Whatever stopped it, the text stays on the phone: the screen it was typed in may already be gone.
        fun keep() {
            store.keepPending(edit)
            requeue?.invoke()
        }
        fun offline() = SaveResult.Offline.also { keep() }
        fun failed(e: ApiException) = SaveResult.Failed(e.message ?: "Couldn't save").also {
            if (isRefusal(e)) store.refuse(edit, if (e.code == 413) "It's too big for the server" else it.message) else keep()
        }
        return try {
            // Taken for deleted when the live session ended; it may only have been moved.
            val movedTo = if (edit.conflictCopy && edit.path != null) {
                val gone = runCatching { api.note(edit.path) }.exceptionOrNull()
                if (gone is IOException && (gone as? ApiException)?.code != 404) throw gone
                (gone as? ApiException)?.movedTo ?: return resolveConflict(store, api, edit, null)
            } else null
            val meta = if (edit.path == null) {
                if (edit.text.isBlank()) return SaveResult.Saved(NoteMeta("", ""))
                val made = api.createNote(edit.folder, titleFor(edit.text), edit.text, edit.key)
                // An earlier try had got through, with less typed: this text goes over it.
                if (made.hash == edit.text.encodeUtf8().sha256().hex()) made else api.saveNote(made.path, edit.text, made.hash)
            } else {
                following(movedTo ?: edit.path) { api.saveNote(it, edit.text, edit.baseHash, live = edit.live) }
            }
            store.saveNote(Note(meta.path, meta.title, meta.hash, edit.text, meta.mtime, meta.pinned, meta.color))
            if (edit.path != null) store.moved(edit.path, meta.path)
            val waiting = store.pending(edit.key)
            if (edit.path == null) store.clearSaved(edit, meta.path, meta.hash) else store.clearSaved(edit)
            // The same text kept again while this was on its way (leaving, a rotation): a screen rebuilt from that one is
            // waiting to hear about it, and would save its next edit over the old hash.
            if (waiting != null && waiting != edit && waiting.text == edit.text) {
                val saved = QueuedSave.Saved(waiting, meta.path, meta.hash)
                outcomes[edit.key] = saved
                scope.launch { _completed.emit(saved) }
            }
            // Tell the new note's screen which file it is now: one still open behind the worker, or one Android closed before
            // it heard and rebuilds later. Starting blank, that one's next save would go over this file.
            if (edit.path == null) store.rememberCreated(edit.key, meta.path)
            SaveResult.Saved(meta)
        } catch (e: ApiException) {
            when {
                // Saving our copy beside theirs needs the network too; if that fails, keep the edit queued (the
                // retry meets the same conflict and tries again) rather than lose it.
                e.code == 409 && edit.path != null -> try {
                    resolveConflict(store, api, edit, e.body)
                } catch (e2: ApiException) {
                    if (e2.code == 401 || e2.code >= 500) offline() else failed(e2)
                } catch (_: IOException) {
                    offline()
                }
                e.code == 401 || e.code >= 500 -> offline()
                else -> failed(e)
            }
        } catch (_: IOException) {
            offline()
        }
    }

    private suspend fun resolveConflict(store: NoteStore, api: Api, edit: PendingEdit, body: String?): SaveResult {
        val theirs = body?.let { runCatching { json.decodeFromString<Conflict>(it).current }.getOrNull() }
        if (theirs != null && theirs.content == edit.text) {
            store.saveNote(theirs)
            store.moved(edit.path!!, theirs.path)
            store.clearSaved(edit, theirs.path, theirs.hash)
            return SaveResult.Conflict(theirs, null, edit.text)
        }
        val path = theirs?.path ?: edit.path!!
        // A board's copy has to keep the ending that makes it one.
        val board = if (path.endsWith(".excalidraw.md", ignoreCase = true)) ".excalidraw" else ""
        val name = path.substringAfterLast('/').dropLast(board.length + ".md".length)
        val stamp = SimpleDateFormat("yyyy-MM-dd HH-mm", Locale.US).format(Date())
        val copy = api.createNote(path.substringBeforeLast('/', ""), "$name (conflict $stamp)$board", edit.text, "copy:" + "$path\n${edit.at}\n${edit.text}".encodeUtf8().sha256().hex())
        store.clearSaved(edit, copy.path, copy.hash)
        if (theirs != null) {
            store.saveNote(theirs)
            store.moved(edit.path!!, theirs.path)
        } else if (!edit.conflictCopy) store.forget(path)
        return SaveResult.Conflict(theirs, copy, edit.text)
    }

    fun newDraftKey() = "draft:" + UUID.randomUUID()
}

/** Pushes edits made offline once there's a network. */
object NoteSync {
    private const val NAME = "note-sync"

    /** [restart]: try now, rather than after a run that's waiting to retry (hours, once it has failed enough). */
    fun enqueue(context: Context, restart: Boolean = false) {
        val req = OneTimeWorkRequestBuilder<NoteSyncWorker>()
            .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        // Append: a run already going may have passed this edit by.
        WorkManager.getInstance(context).enqueueUniqueWork(NAME, if (restart) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.APPEND_OR_REPLACE, req)
    }
}

class NoteSyncWorker(context: Context, params: WorkerParameters) : CoroutineWorker(context, params) {
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val store = NoteStore(applicationContext)
        val api = Api(Settings(applicationContext).session() ?: return@withContext Result.success())
        // Another account signed in between the two.
        if (!store.current) return@withContext Result.retry()
        var retry = false
        for (edit in store.allPending().filter { store.refused(it.key) == null }.sortedBy { it.at }) {
            when (NoteSaver.sync(store, api, edit)) {
                SaveResult.Offline -> retry = true
                else -> Unit
            }
        }
        for (path in store.allMetaPaths(api).filter { store.refused(it) == null }) {
            if (NoteSaver.syncMeta(store, api, path) == MetaResult.Offline) retry = true
        }
        val todos = store.todos().filter { it.refused == null }
        for (todo in todos) {
            if (NoteSaver.sendTodo(store, api, todo.id)?.exceptionOrNull().let { it != null && !isRefusal(it) }) retry = true
        }
        if (todos.isNotEmpty()) ReminderSync.now(applicationContext)
        if (retry) Result.retry() else Result.success()
    }
}
