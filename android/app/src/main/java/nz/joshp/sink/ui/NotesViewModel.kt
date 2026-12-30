package nz.joshp.sink.ui

import android.app.Application
import android.graphics.BitmapFactory
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import nz.joshp.sink.data.attach
import nz.joshp.sink.data.attachmentBytes
import nz.joshp.sink.data.cachedAttachment
import nz.joshp.sink.data.pdfThumbnailBytes
import java.io.File
import java.time.LocalDate
import java.time.LocalTime
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import nz.joshp.sink.data.Change
import nz.joshp.sink.data.liveEvents
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.onEach
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import nz.joshp.sink.SinkApp
import nz.joshp.sink.data.pluginsJson
import nz.joshp.sink.data.Api
import nz.joshp.sink.data.ApiException
import nz.joshp.sink.data.NoteMeta
import nz.joshp.sink.data.NoteSaver
import nz.joshp.sink.data.NoteStore
import nz.joshp.sink.data.NoteSync
import nz.joshp.sink.data.Added
import nz.joshp.sink.data.QueuedTodo
import nz.joshp.sink.data.isRefusal
import nz.joshp.sink.data.RefusedEdit
import nz.joshp.sink.data.Todo
import nz.joshp.sink.data.createFolder
import nz.joshp.sink.data.createNote
import nz.joshp.sink.data.fillTemplate
import nz.joshp.sink.data.note
import nz.joshp.sink.data.duplicateNote
import nz.joshp.sink.data.moveNote
import nz.joshp.sink.data.MetaChange
import nz.joshp.sink.data.MetaResult
import nz.joshp.sink.data.restoreFolder
import nz.joshp.sink.data.trashNote
import nz.joshp.sink.data.notes
import nz.joshp.sink.data.restoreNote
import nz.joshp.sink.data.searchNotes
import nz.joshp.sink.data.todos
import nz.joshp.sink.data.toggleTodo
import nz.joshp.sink.data.Toggled
import nz.joshp.sink.data.editTodo
import nz.joshp.sink.data.reminderTime
import nz.joshp.sink.data.todoCount
import nz.joshp.sink.reminders.ReminderSync

data class NotesState(
    val notes: List<NoteMeta> = emptyList(),
    /** PDFs filed in folders, shown as cards among the notes. */
    val files: List<NoteMeta> = emptyList(),
    val folders: List<String> = emptyList(),
    val folder: String = "",
    val query: String = "",
    val results: List<NoteMeta>? = null,
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    /** Showing the copy on the phone because the server can't be reached. */
    val offline: Boolean = false,
    val error: String? = null,
)

/** A note (or a whole folder) just moved to the trash, for the list's Undo. */
data class TrashedNote(val title: String, val trashPath: String, val isFolder: Boolean = false)

data class TodosState(
    val open: List<Todo> = emptyList(),
    val done: List<Todo>? = null,
    val today: String = "",
    val loaded: Boolean = false,
    val refreshing: Boolean = false,
    val error: String? = null,
) {
    /** [t] shown as ticked or not while the server is asked. That changes its note, so the others in it lose their time. */
    fun ticked(t: Todo, done: Boolean) = copy(open = open.map {
        if (it === t) it.copy(status = if (done) "done" else "open") else if (it.path == t.path) it.copy(mtime = null) else it
    })

    /** Back to [t] as it was, after a [ticked] that didn't reach the server. */
    fun untick(t: Todo) = copy(open = open.map { if (it.path == t.path && it.line == t.line && it.raw == t.raw) t else it })
}

/** What's typed in the Todos screen's add field. */
data class TodoDraft(val text: String = "", val due: LocalDate? = null, val time: LocalTime? = null)

/** The Notes grid and the Todos list. Notes are files on the NAS; this keeps the phone's copy of the list. */
class NotesViewModel(app: Application) : AndroidViewModel(app) {
    private val sinkApp = app as SinkApp
    private val store = NoteStore(app)
    private val _state = MutableStateFlow(NotesState())
    val state: StateFlow<NotesState> = _state.asStateFlow()
    private val _todos = MutableStateFlow(TodosState())
    val todos: StateFlow<TodosState> = _todos.asStateFlow()

    /** Overdue plus today's todos, for the Todos tab's badge. */
    private val _todoBadge = MutableStateFlow(0)
    val todoBadge: StateFlow<Int> = _todoBadge.asStateFlow()
    val loggedOut = MutableStateFlow(false)
    val trashed = MutableStateFlow<TrashedNote?>(null)
    private fun waitingCount() = store.pendingCount() + store.todos().count { it.refused == null && System.currentTimeMillis() - it.at >= 3_000 }
    private val _queuedEdits = MutableStateFlow(waitingCount())
    val queuedEdits: StateFlow<Int> = _queuedEdits.asStateFlow()

    /** Edits the server won't take, for the list to say so and offer a way out. */
    private val _refusedEdits = MutableStateFlow(store.allRefused())
    val refusedEdits: StateFlow<List<RefusedEdit>> = _refusedEdits.asStateFlow()

    fun refusedText(edit: RefusedEdit): String = store.pending(edit.key)?.text.orEmpty()

    fun discardRefused(edit: RefusedEdit) {
        store.clearPending(edit.key)
        _refusedEdits.value = store.allRefused()
        // A pin or colour may have been waiting on it.
        NoteSync.enqueue(getApplication())
    }

    private var searchJob: Job? = null

    /** The store says whose notes these are, on which server; else it's asked once. */
    private var accountKnown = store.account()?.contains('\n') == true

    /** Changes from the server's live stream, for an open note to pick up (see [listen]). */
    val changes = MutableSharedFlow<Change>(extraBufferCapacity = 32)

    /** The last event heard, so a new stream can tell of the renames since: the app hears nothing in the background. */
    private var lastEvent: String? = null

    suspend fun listen() = listenForNotesUpdates(
        events = { api()?.liveEvents(lastEvent)?.onEach { lastEvent = it.id } },
        completed = NoteSaver.completed,
        onChange = {
            if (it.type == "note.moved" && it.from != null) {
                NoteSaver.follow(store, it.from, it.path)
                // A sync already going looks for the edit under its old name.
                if (store.pending(it.path) != null) NoteSync.enqueue(getApplication())
                if (it.from in opened.value) renameOpened(it.from, it.path)
            }
            changes.emit(it)
        },
        refresh = { change ->
            refresh()
            if (_todos.value.loaded || change?.type?.startsWith("todo.") == true) loadTodos() else loadTodoBadge()
        },
    )

    private val _opened = MutableStateFlow(store.opened())
    /** When this phone last opened each note, for Recents. */
    val opened: StateFlow<Map<String, Long>> = _opened.asStateFlow()

    fun markOpened(path: String) {
        store.markOpened(path, System.currentTimeMillis())
        _opened.value = store.opened()
    }

    fun renameOpened(from: String, to: String) {
        store.renameOpened(from, to)
        _opened.value = store.opened()
    }

    /** Todos still on the phone, for the list to show. */
    private val _queuedTodos = MutableStateFlow(store.todos())
    val queuedTodos: StateFlow<List<QueuedTodo>> = _queuedTodos.asStateFlow()

    // The launch below runs up to its first delay right here, so whatever it reads has to be declared above this.
    init {
        store.list()?.let { cached -> _state.update { it.copy(notes = cached.notes, files = cached.files, folders = cached.folders, loaded = true) } }
        refresh()
        // A note screen can enqueue an edit independently of this view model. Polling the tiny pending directory
        // keeps the home screen honest after a background save without coupling the editor to the list screen.
        viewModelScope.launch {
            while (true) {
                _queuedEdits.value = waitingCount()
                _refusedEdits.value = store.allRefused()
                val todos = store.todos()
                if (todos != _queuedTodos.value) {
                    _queuedTodos.value = todos
                    if (_todos.value.loaded) loadTodos()
                }
                delay(2_000)
            }
        }
    }

    /** Null as well once another account has signed in: what's still going here is the last one's. */
    suspend fun api(): Api? = sinkApp.settings.session.first()?.let(::Api)?.takeIf { store.current }

    private val cardImages = android.util.LruCache<String, ImageBitmap>(40)

    /** A card's image, scaled down to about card width, from the disk cache the editor's images use (works offline). */
    suspend fun cardImage(ref: String): ImageBitmap? = cachedImage(ref) { cachedAttachment(it, ref) }

    /** A PDF's first page; keyed by its mtime so a new version is fetched again. */
    suspend fun pdfThumbnail(n: NoteMeta): ImageBitmap? = cachedImage("pdf:${n.path}@${n.mtime}") { dir ->
        cachedAttachment(dir, "pdf:${n.path}@${n.mtime}") { pdfThumbnailBytes(n.path) }
    }

    private suspend fun cachedImage(key: String, load: suspend Api?.(File) -> Pair<File, String>?): ImageBitmap? = cardImages[key] ?: withContext(Dispatchers.IO) {
        val dir = File(getApplication<Application>().cacheDir, "attachments").apply { mkdirs() }
        val (file, type) = api().load(dir) ?: return@withContext null
        if (!type.startsWith("image/") || type == "image/svg+xml") return@withContext null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, bounds)
        BitmapFactory.decodeFile(file.path, BitmapFactory.Options().apply { inSampleSize = cardSample(bounds.outWidth, bounds.outHeight) })?.asImageBitmap()
    }?.also { cardImages.put(key, it) }

    val hideFoldered: StateFlow<Boolean> = sinkApp.settings.hideFoldered.stateIn(viewModelScope, SharingStarted.Eagerly, false)

    fun setHideFoldered(on: Boolean) {
        viewModelScope.launch { sinkApp.settings.setHideFoldered(on) }
    }

    /** Enabled plugins for the editor page; the cached list until the server answers. */
    fun pluginsJson(): String = store.plugins()

    suspend fun logout() {
        runCatching { api()?.logout() }
        sinkApp.settings.clearToken()
    }

    fun refresh(pull: Boolean = false) {
        _state.update { it.copy(refreshing = pull) }
        viewModelScope.launch {
            val api = api() ?: return@launch
            try {
                val list = api.notes()
                // Signed out while waiting: the store may be another account's by now.
                if (api()?.token != api.token) return@launch
                store.saveList(list)
                runCatching { store.savePlugins(api.pluginsJson()) }
                if (!accountKnown) runCatching {
                    // Not another account's: only what an older version, or server, left unsaid.
                    api.account()?.let { if (store.account().let { was -> was == null || was == it.substringAfter('\n') }) store.setAccount(it) }
                    accountKnown = true
                }
                _state.update { it.copy(notes = list.notes, files = list.files, folders = list.folders, loaded = true, offline = false, error = null) }
                if (_state.value.query.isNotBlank()) search()
            } catch (e: ApiException) {
                if (e.code == 401) loggedOut.value = true
                _state.update { it.copy(error = e.message, offline = it.loaded, loaded = true) }
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                _state.update { it.copy(error = e.message ?: "Can't reach the server", offline = it.loaded, loaded = true) }
            } finally {
                _state.update { it.copy(refreshing = false) }
            }
        }
    }

    /** The folder being browsed: a full path like "Projects/Sink", or "" for all notes. */
    fun setFolder(folder: String) = _state.update { it.copy(folder = folder) }

    /** Up one level; false at the top (so Back can leave the app instead). */
    fun folderUp(): Boolean {
        val f = _state.value.folder
        if (f.isEmpty()) return false
        setFolder(f.substringBeforeLast('/', ""))
        return true
    }

    /**
     * Runs a folder change on the server, then reloads. Returns an error message for the snackbar, or null.
     * Folder changes need the server; offline they fail with a friendly message rather than queueing.
     */
    private suspend fun folderChange(conflict: String, block: suspend (Api) -> Unit): String? {
        val api = api() ?: return "Signed out"
        val error = runCatching { block(api) }.exceptionOrNull()
        refresh()
        return when {
            error == null -> null
            error is ApiException && error.code == 409 -> conflict
            error is ApiException && error.code == 400 -> error.message ?: "That doesn't work as a folder name"
            error is ApiException -> error.message ?: "Couldn't change the folder"
            else -> "You're offline. Folder changes need the server."
        }
    }

    /** New folder named [name] inside [parent]; opens it. */
    suspend fun newFolder(parent: String, name: String): String? {
        val path = listOf(parent, name.trim().trim('/')).filter { it.isNotEmpty() }.joinToString("/")
        return folderChange("That folder already exists") { api ->
            val made = api.createFolder(path)
            setFolder(made)
        }
    }

    /** Creates [path] (from the top level) for the move picker: the created path, or null and an error message. */
    suspend fun createFolderAt(path: String): Pair<String?, String?> {
        var made: String? = null
        val error = folderChange("That folder already exists") { api -> made = api.createFolder(path.trim().trim('/')) }
        return made to error
    }

    /** Renames the folder being browsed, in place. */
    suspend fun renameFolder(from: String, name: String): String? {
        val to = listOf(from.substringBeforeLast('/', ""), name.trim().trim('/')).filter { it.isNotEmpty() }.joinToString("/")
        if (to == from) return null
        return folderChange("A folder with that name is already there") { api ->
            api.moveNote(from, to)
            setFolder(to)
        }
    }

    /** Moves the folder [from] into [parent] ("" for the top level), keeping its name. */
    suspend fun moveFolder(from: String, parent: String): String? {
        val to = listOf(parent, from.substringAfterLast('/')).filter { it.isNotEmpty() }.joinToString("/")
        if (to == from) return null
        return folderChange("A folder with that name is already there") { api ->
            api.moveNote(from, to)
            setFolder(to)
        }
    }

    /** Moves a folder and everything in it to the trash; the list offers Undo. */
    suspend fun trashFolder(path: String): String? = folderChange("Couldn't delete that folder") { api ->
        val trashPath = api.trashNote(path)
        setFolder(path.substringBeforeLast('/', ""))
        trashed.value = TrashedNote(path.substringAfterLast('/'), trashPath, isFolder = true)
    }

    fun setQuery(q: String) {
        _state.update { it.copy(query = q, results = if (q.isBlank()) null else it.results) }
        searchJob?.cancel()
        if (q.isBlank()) return
        searchJob = viewModelScope.launch {
            delay(250)
            search()
        }
    }

    private suspend fun search() {
        val q = _state.value.query
        // "#tag" alone: exactly the notes tagged that (or a nested tag under it), as on the web.
        Regex("""^#([\p{L}\p{N}_/-]+)$""").find(q.trim())?.let { m ->
            val tag = m.groupValues[1].lowercase()
            val hits = _state.value.notes.filter { n -> n.tags.any { it.lowercase() == tag || it.lowercase().startsWith("$tag/") } }
            if (_state.value.query == q) _state.update { it.copy(results = hits) }
            return
        }
        val api = api() ?: return
        // Offline: match titles and the cached excerpts instead.
        val hits = runCatching { api.searchNotes(q) }.getOrElse {
            val words = q.lowercase().split(Regex("\\s+")).filter { it.isNotBlank() }
            _state.value.notes.filter { n -> words.all { w -> n.title.lowercase().contains(w) || n.excerpt.orEmpty().lowercase().contains(w) } }
        }
        if (_state.value.query == q) _state.update { it.copy(results = hits) }
    }

    /** Like Obsidian: by path, then file name, then title. */
    fun resolveLink(target: String): NoteMeta? {
        val name = target.substringBefore('#').removeSuffix(".md").trim()
        val lower = name.lowercase()
        val notes = _state.value.notes
        return notes.firstOrNull { it.path.lowercase() == "$lower.md" }
            ?: notes.firstOrNull { it.fileName.lowercase() == lower.substringAfterLast('/') }
            ?: notes.firstOrNull { it.title.lowercase() == lower }
    }

    /** Following a link to a note that doesn't exist creates it, as Obsidian does. */
    suspend fun createLinked(target: String): NoteMeta? {
        val name = target.substringBefore('#').removeSuffix(".md").trim()
        val title = name.substringAfterLast('/')
        return runCatching {
            api()?.createNote(name.substringBeforeLast('/', ""), title, "# $title\n\n")
        }.getOrNull()?.also { refresh() }
    }

    /** Called by the note screen after a delete; the list then offers Undo. */
    fun trashed(path: String, trashPath: String) {
        val title = _state.value.notes.firstOrNull { it.path == path }?.title ?: path.substringAfterLast('/').removeSuffix(".md")
        _state.update { s -> s.copy(notes = s.notes.filterNot { it.path == path }, files = s.files.filterNot { it.path == path }, results = s.results?.filterNot { it.path == path }) }
        trashed.value = TrashedNote(title, trashPath)
        refresh()
    }

    /** Puts the note back; returns an error message, or null. */
    suspend fun undoTrash(note: TrashedNote): String? {
        val api = api() ?: return "Signed out"
        val error = runCatching {
            if (note.isFolder) api.restoreFolder(note.trashPath) else api.restoreNote(note.trashPath)
        }.exceptionOrNull()
        refresh()
        return error?.let { "Couldn't restore: ${it.message}" }
    }

    /**
     * Changes a note from its card, then reloads. Returns an error message for the snackbar, or null. Not while edits
     * to it are still queued on the phone: they were made against the file as it was, so they'd come back a conflict.
     */
    private suspend fun cardChange(path: String, conflict: String = "Someone else changed this note. Try again.", block: suspend (Api) -> Unit): String? {
        store.blocked(path)?.let { return it }
        val api = api() ?: return "Signed out"
        val error = runCatching { block(api) }.exceptionOrNull()
        refresh()
        return when {
            error == null -> null
            error is ApiException && error.code == 409 -> conflict
            error is ApiException -> error.message ?: "Couldn't change the note"
            else -> "You're offline. That needs the server."
        }
    }

    /** Pin or colour from the card; the card changes at once rather than after the round trip. */
    suspend fun setCardMeta(path: String, pin: Boolean? = null, color: String? = null, clearColor: Boolean = false): String? {
        val api = api() ?: return "Signed out"
        val before = _state.value.notes.find { it.path == path }
        _state.update { s ->
            s.copy(notes = s.notes.map { if (it.path == path) it.copy(pinned = pin ?: it.pinned, color = if (clearColor) null else color ?: it.color) else it })
        }
        return when (val result = NoteSaver.changeMeta(getApplication(), store, api, path, MetaChange(pin, color, clearColor))) {
            MetaResult.Offline -> "Pin or colour change will sync when connected"
            is MetaResult.Saved -> { refresh(); null }
            is MetaResult.Failed -> {
                if (before != null) _state.update { s ->
                    s.copy(notes = s.notes.map { if (it.path == path) it.copy(pinned = before.pinned, color = before.color) else it })
                }
                result.message
            }
        }
    }

    /** Moves a note to [dest], a full path ending in .md. Archive is a move into (or out of) Archive/. */
    suspend fun moveCard(path: String, dest: String): String? = if (dest == path) null else cardChange(path, "A note with that name is already there") { api ->
        api.moveNote(path, dest)
        store.forget(path)
        renameOpened(path, dest)
    }

    /** Copies a note beside itself; [onCopy] gets the copy's path. */
    suspend fun duplicateCard(path: String, onCopy: (String) -> Unit = {}): String? = cardChange(path, "Too many copies of that note") { api ->
        onCopy(api.duplicateNote(path).path)
    }

    suspend fun trashCard(path: String): String? = cardChange(path) { api ->
        val trashPath = api.trashNote(path)
        store.forget(path)
        trashed(path, trashPath)
    }

    /**
     * A PDF to show, downloaded into the cache under its own name (an app it's opened in shows that). The copy from
     * last time when offline.
     */
    suspend fun pdfFile(path: String): Result<File> = withContext(Dispatchers.IO) {
        val id = java.security.MessageDigest.getInstance("SHA-1").digest(path.toByteArray()).joinToString("") { "%02x".format(it) }
        val file = File(File(getApplication<Application>().cacheDir, "pdf/$id").apply { mkdirs() }, path.substringAfterLast('/'))
        runCatching {
            val (_, bytes) = runCatching { api()?.attachmentBytes(path, exact = true) }.getOrNull()
                ?: if (file.isFile) return@runCatching file else error("Couldn't download it. Are you online?")
            file.writeBytes(bytes)
            file
        }
    }

    /** Files PDFs picked on the phone in [folder]. Returns what to tell the person. */
    suspend fun addPdfs(uris: List<android.net.Uri>, folder: String): String {
        val api = api() ?: return "Signed out"
        val resolver = getApplication<Application>().contentResolver
        var added = 0
        var failed: String? = null
        for (uri in uris) {
            runCatching {
                val name = resolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                    if (c.moveToFirst()) c.getString(0) else null
                } ?: "Document.pdf"
                val bytes = withContext(Dispatchers.IO) { resolver.openInputStream(uri)!!.use { it.readBytes() } }
                api.attach(if (name.endsWith(".pdf", ignoreCase = true)) name else "$name.pdf", "application/pdf", bytes, folder)
            }.onSuccess { added++ }.onFailure { failed = it.message }
        }
        refresh()
        val where = folder.substringAfterLast('/').ifEmpty { "Notes" }
        return when {
            added == 0 -> "Couldn't add ${if (uris.size == 1) "it" else "them"}: $failed"
            failed != null -> "Added $added of ${uris.size} to $where"
            else -> "Added ${if (added == 1) "it" else "$added PDFs"} to $where"
        }
    }

    fun linkTargets(): List<Pair<String, String>> =
        _state.value.notes.filterNot { it.isBoard }.map { it.fileName to it.folder }

    // ---------- todos ----------

    fun loadTodos(pull: Boolean = false) {
        _todos.update { it.copy(refreshing = pull) }
        viewModelScope.launch {
            val api = api() ?: return@launch
            try {
                val open = api.todos("open")
                val done = if (_todos.value.done != null) api.todos("done").todos else null
                _todos.update { it.copy(open = open.todos, done = if (it.done == null) null else done ?: it.done, today = open.today, loaded = true, error = null) }
                loadTodoBadge()
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                _todos.update { it.copy(error = e.message ?: "Can't reach the server", loaded = true) }
            } finally {
                _todos.update { it.copy(refreshing = false) }
            }
        }
    }

    fun loadTodoBadge() {
        viewModelScope.launch {
            val api = api() ?: return@launch
            runCatching { api.todoCount() }.onSuccess { _todoBadge.value = it.overdue + it.today }
        }
    }

    fun toggleDone() {
        _todos.update { it.copy(done = if (it.done == null) emptyList() else null) }
        if (_todos.value.done != null) loadTodos()
    }

    /**
     * Ticks straight away on screen, then on the server; a 409 means the line changed, so reload. Returns where the
     * line ended up (for Undo) or an error message.
     */
    suspend fun toggle(t: Todo, done: Boolean): Result<Toggled> = viewModelScope.async {
        // Not in the caller's scope: leaving the screen would skip the reminder sync, and the todo's alarm would still go off.
        _todos.update { it.ticked(t, done) }
        val api = api() ?: return@async Result.failure(Exception("Signed out"))
        val result = runCatching { api.toggleTodo(t, done) }
        if (result.isFailure) _todos.update { it.untick(t) }
        delay(350)
        loadTodos()
        ReminderSync.now(getApplication())
        result.recoverCatching { throw Exception(todoError(it)) }
    }.await()

    /** Unticks what [toggle] ticked, taking out the next copy a recurring todo added. */
    suspend fun undoToggle(t: Todo, ticked: Toggled): String? {
        val api = api() ?: return "Signed out"
        val error = runCatching { api.toggleTodo(t.copy(line = ticked.line, raw = ticked.raw), false, ticked.next) }.exceptionOrNull()
        loadTodos()
        ReminderSync.now(getApplication())
        return error?.let(::todoError)
    }

    /** New text and/or date for a todo (see [editTodo]); null on success, else an error message. */
    suspend fun editTodo(t: Todo, text: String? = null, setDate: Boolean = false, due: String? = null, time: String? = null): String? {
        val api = api() ?: return "Signed out"
        val error = runCatching { api.editTodo(t, text, setDate, due, time) }.exceptionOrNull()
        loadTodos()
        if (setDate) ReminderSync.now(getApplication())
        return error?.let(::todoError)
    }

    /** Every overdue todo moved to today, keeping reminder times. One at a time: each save needs the note's latest hash. */
    suspend fun moveOverdueToToday(): String {
        val api = api() ?: return "Signed out"
        val today = _todos.value.today
        val overdue = _todos.value.open.filter { it.due != null && it.due < today && !(it.start != null && it.start > today) }
        var offline = false
        val moved = overdue.count { t ->
            !offline && runCatching { api.editTodo(t, setDate = true, due = today, time = reminderTime(t.raw)) }
                .onFailure { offline = it !is ApiException }.isSuccess
        }
        loadTodos()
        ReminderSync.now(getApplication())
        return movedMessage(moved, overdue.size - moved, offline)
    }

    private fun todoError(e: Throwable) =
        if (e is ApiException && e.code == 409) "That todo changed; reloaded" else e.message ?: "Couldn't save"

    /** The add field's text lives here, not on the screen, so a rotation or a look at another tab doesn't clear it. */
    var todoDraft by mutableStateOf(TodoDraft())

    /** How [sendTodoDraft] went, for the Todos screen's snackbar: now, or when it's next opened. */
    val todoMessage = MutableStateFlow<String?>(null)

    /** Adds what's in the add field and clears it. If that fails it goes back in to try again, even with the screen gone. */
    fun sendTodoDraft() {
        val sent = todoDraft.copy(text = todoDraft.text.trim())
        if (sent.text.isEmpty()) return
        todoDraft = TodoDraft()
        viewModelScope.launch {
            val added = tryAddTodo(sent.text, sent.due?.toString(), sent.time?.let { "%02d:%02d".format(java.util.Locale.ROOT, it.hour, it.minute) })
            todoMessage.value = added.fold({ it }, {
                // Unless something else is being typed there: then the message is the only place left for it.
                if (todoDraft.text.isEmpty()) {
                    todoDraft = sent
                    it.message
                } else "Couldn't add “${sent.text}”: ${it.message}"
            })
        }
    }

    /** The last todo that failed or was taken back, and its id: trying it again mustn't add it twice if only the answer was lost. */
    private var unsentTodo: Pair<Triple<String, String?, String?>, String>? = null

    /** Puts a waiting todo back in the add field, to change or drop. */
    fun takeBackTodo(t: QueuedTodo) {
        if (todoDraft.text.isNotBlank()) {
            todoMessage.value = "Add what you're typing first"
            return
        }
        viewModelScope.launch {
            if (NoteSaver.takeTodo(store, t.id)) {
                unsentTodo = Triple(t.text, t.due, t.time) to t.id
                todoDraft = TodoDraft(t.text, t.due?.let(LocalDate::parse), t.time?.let(LocalTime::parse))
            }
            _queuedTodos.value = store.todos()
        }
    }

    /**
     * Adds a todo; the server reads a date off the end of the text when none is picked ("call mum tomorrow 6pm").
     * Returns the error, or what to tell the user: "Added for Sat 31 Oct, 18:00" when a date was read, else null. It's
     * queued on the phone first, and stays there if the server can't be reached.
     */
    suspend fun tryAddTodo(text: String, due: String?, time: String?): Result<String?> {
        val api = api() ?: return Result.failure(Exception("Signed out"))
        val todo = Triple(text, due, time)
        val id = unsentTodo?.takeIf { it.first == todo }?.second ?: java.util.UUID.randomUUID().toString()
        store.putTodo(QueuedTodo(id, text, due, time, LocalDate.now().toString(), System.currentTimeMillis()))
        // The sync worker may have sent it first.
        val added = NoteSaver.sendTodo(store, api, id, typedNow = true) ?: Result.success(Added())
        val refused = added.exceptionOrNull()?.let(::isRefusal) == true
        // Back to the person to change.
        if (refused) store.clearTodo(id)
        unsentTodo = if (refused) todo to id else null
        _queuedTodos.value = store.todos()
        if (added.isFailure && !refused) {
            NoteSync.enqueue(getApplication())
            loadTodos()
            return Result.success("Can't reach the server. It'll be added when it's back.")
        }
        loadTodos()
        if (added.getOrNull()?.due != null) ReminderSync.now(getApplication())
        return added.fold(
            { a ->
                Result.success(a.due?.takeIf { due == null }?.let { d ->
                    val day = runCatching { LocalDate.parse(d).format(java.time.format.DateTimeFormatter.ofPattern("EEE d MMM")) }.getOrDefault(d)
                    "Added for $day" + (a.time?.let { ", $it" } ?: "")
                })
            },
            { Result.failure(Exception(it.message ?: "Couldn't add")) },
        )
    }

    /** Cancels a todo (Tasks' `[-]`): it goes to the done list, struck out, rather than being deleted. */
    suspend fun cancelTodo(t: Todo): String {
        val api = api() ?: return "Signed out"
        val error = runCatching { api.editTodo(t, status = "cancelled") }.exceptionOrNull()
        loadTodos()
        ReminderSync.now(getApplication())
        return error?.let(::todoError) ?: "Cancelled"
    }

    /**
     * A template's text with its variables filled in (see Templates.kt), or null and an error message. Uses the
     * phone's copy when the server can't be reached.
     */
    suspend fun templateText(path: String, title: String = "", inline: Boolean = false): Pair<String?, String?> {
        val note = runCatching { api()?.note(path) }.getOrNull() ?: store.note(path)
            ?: return null to "Couldn't load that template. You're offline."
        return fillTemplate(note.content, title, inline) to null
    }

    /** The quick switcher's "new note called …": its path, or null and an error message. */
    suspend fun newNamed(title: String): Pair<String?, String?> {
        val api = api() ?: return null to "Signed out"
        val made = runCatching { api.createNote(_state.value.folder, title, "# $title\n\n") }
        refresh()
        return made.fold({ it.path to null }, { null to (it.message ?: "Couldn't make that note") })
    }

    /** A blank Excalidraw board in Boards/, named for now: its path, or null and an error message. */
    suspend fun newBoard(): Pair<String?, String?> {
        val api = api() ?: return null to "Signed out"
        val title = "Drawing ${java.time.LocalDateTime.now().format(java.time.format.DateTimeFormatter.ofPattern("yyyy-MM-dd HH.mm"))}.excalidraw"
        val made = runCatching { api.createNote("Boards", title, EMPTY_BOARD) }
        refresh()
        return made.fold({ it.path to null }, { null to (if (it is ApiException) it.message ?: "Couldn't make a board" else "You're offline. Boards need the server.") })
    }
}

internal fun movedMessage(moved: Int, failed: Int, offline: Boolean): String = when {
    failed == 0 -> "Moved $moved to today"
    offline -> "Can't reach the server. " + if (moved == 0) "Nothing was moved." else "Moved $moved of ${moved + failed}."
    else -> "Moved $moved; $failed changed, reloaded"
}

/**
 * How much to scale an image down for its card: to about card width, and to 4 million pixels however tall it is.
 * Android throws when asked to draw a bitmap over 100 MB, which a long scrolling screenshot is at full size.
 */
internal fun cardSample(width: Int, height: Int): Int {
    var sample = 1
    while (width / (sample * 2) >= 600 || (width / sample).toLong() * (height / sample) > 4_000_000) sample *= 2
    return sample
}

/** What the web app writes for a new board (web/src/board.js): the Obsidian Excalidraw plugin's file, empty. */
private val EMPTY_BOARD = listOf(
    "---\n\nexcalidraw-plugin: parsed\ntags: [excalidraw]\n\n---",
    "==⚠  Switch to EXCALIDRAW VIEW in the MORE OPTIONS menu of this document. ⚠== You can decompress Drawing data with the command palette: 'Decompress current Excalidraw file'. For more info check in plugin settings under 'Saving'",
    "",
    "",
    "# Excalidraw Data",
    "",
    "## Text Elements",
    "",
    "%%",
    "## Drawing",
    "```json",
    "{\n\t\"elements\": [],\n\t\"appState\": {},\n\t\"files\": {}\n}",
    "```",
    "%%",
    "",
).joinToString("\n")
