package nz.joshp.sink.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Surface
import androidx.compose.material3.VerticalDivider
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.ui.unit.IntSize
import android.annotation.SuppressLint
import android.content.Context
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.rememberScrollState
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.material.icons.automirrored.outlined.FormatIndentDecrease
import androidx.compose.material.icons.automirrored.outlined.FormatIndentIncrease
import androidx.compose.material.icons.automirrored.outlined.FormatListBulleted
import androidx.compose.material.icons.automirrored.outlined.Redo
import androidx.compose.material.icons.automirrored.outlined.Undo
import androidx.compose.material.icons.outlined.CheckBox
import androidx.compose.material.icons.outlined.Code
import androidx.compose.material.icons.outlined.FormatBold
import androidx.compose.material.icons.outlined.FormatItalic
import androidx.compose.material.icons.outlined.FormatListNumbered
import androidx.compose.material.icons.outlined.FormatQuote
import androidx.compose.material.icons.outlined.KeyboardHide
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.StrikethroughS
import android.content.Intent
import android.graphics.Color as AndroidColor
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.animation.EnterExitState
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.browser.customtabs.CustomTabsIntent
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.selection.selectable
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.outlined.AddPhotoAlternate
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.BugReport
import androidx.compose.material.icons.outlined.Delete
import io.github.ingoau.errata.Errata
import androidx.compose.material.icons.outlined.Unarchive
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material.icons.outlined.DriveFileRenameOutline
import androidx.compose.material.icons.automirrored.outlined.DriveFileMove
import androidx.compose.material.icons.outlined.FormatColorReset
import androidx.compose.material.icons.outlined.MoreVert
import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material3.ColorScheme
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.material.icons.outlined.Title
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.webkit.WebViewAssetLoader
import kotlin.coroutines.resume
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Dispatchers
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import nz.joshp.sink.data.backlinksJson
import nz.joshp.sink.data.linkMention
import nz.joshp.sink.data.mentionsJson
import nz.joshp.sink.data.pluginFile
import nz.joshp.sink.data.saveNote
import nz.joshp.sink.data.templatesIn
import nz.joshp.sink.data.textAfterMeta
import nz.joshp.sink.data.Api
import nz.joshp.sink.data.ApiException
import nz.joshp.sink.data.NOTE_COLORS
import nz.joshp.sink.data.Note
import nz.joshp.sink.data.NoteSaver
import nz.joshp.sink.data.LiveHandoff
import nz.joshp.sink.data.frontmatterMeta
import nz.joshp.sink.data.LiveSocket
import nz.joshp.sink.data.liveCloseStatus
import nz.joshp.sink.data.LiveState
import nz.joshp.sink.data.MetaChange
import nz.joshp.sink.data.MetaResult
import okio.ByteString
import okio.ByteString.Companion.decodeBase64
import nz.joshp.sink.data.NoteStore
import nz.joshp.sink.data.NoteSync
import nz.joshp.sink.data.SaveResult
import nz.joshp.sink.data.QueuedSave
import nz.joshp.sink.data.attach
import nz.joshp.sink.data.cachedAttachment
import nz.joshp.sink.data.json
import nz.joshp.sink.data.moveNote
import nz.joshp.sink.data.note
import nz.joshp.sink.data.trashNote
import java.io.ByteArrayInputStream
import java.io.File
import nz.joshp.sink.capture.SharedFiles

private const val SAVE_DELAY_MS = 700L
// A new note's file is named on its first save, so give the first line time to be written.
private const val DRAFT_DELAY_MS = 3000L
private const val POLL_MS = 30_000L
private const val DELETED_ELSEWHERE = "Deleted elsewhere"
private const val EDITOR_URL = "https://appassets.androidplatform.net/editor.html"

/** The editor page's callbacks (see web/src/embed-editor.js). They arrive on a binder thread. */
private class Bridge(
    val onReady: () -> Unit,
    val onChanged: (String) -> Unit,
    val onLink: (String) -> Unit,
    val onLinkMention: (src: String, hash: String, start: Int, text: String) -> Unit,
    val onPickImage: () -> Unit,
    val onUploadImage: (id: Int, name: String, mime: String, base64: String) -> Unit,
    val onPickTemplate: () -> Unit,
    val onHaptic: (String) -> Unit,
    val onEmbed: (String) -> Unit,
    val onLive: (String) -> Unit,
    val onLiveFlushed: (String) -> Unit,
    val onLiveOpen: (String) -> Unit,
    val onLiveSend: (String) -> Unit,
    val onLiveSendBinary: (String) -> Unit,
    val onLiveClose: () -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())

    @JavascriptInterface fun ready() = main.post(onReady).let { }
    @JavascriptInterface fun changed(text: String) = main.post { onChanged(text) }.let { }
    @JavascriptInterface fun openLink(target: String) = main.post { onLink(target) }.let { }
    @JavascriptInterface fun haptic(kind: String) = main.post { onHaptic(kind) }.let { }
    @JavascriptInterface fun linkMention(src: String, hash: String, start: Int, text: String) = main.post { onLinkMention(src, hash, start, text) }.let { }
    @JavascriptInterface fun pickImage() = main.post(onPickImage).let { }
    @JavascriptInterface fun uploadImage(id: Int, name: String, mime: String, base64: String) = main.post { onUploadImage(id, name, mime, base64) }.let { }
    @JavascriptInterface fun pickTemplate() = main.post(onPickTemplate).let { }
    @JavascriptInterface fun embed(target: String) = main.post { onEmbed(target) }.let { }
    @JavascriptInterface fun live(state: String) = main.post { onLive(state) }.let { }
    @JavascriptInterface fun liveFlushed(state: String) = main.post { onLiveFlushed(state) }.let { }
    @JavascriptInterface fun liveOpen(path: String) = main.post { onLiveOpen(path) }.let { }
    // Straight to the socket (OkHttp's send is thread-safe), so typing isn't held up behind the main thread.
    @JavascriptInterface fun liveSend(text: String) = onLiveSend(text)
    @JavascriptInterface fun liveSendBinary(base64: String) = onLiveSendBinary(base64)
    @JavascriptInterface fun liveClose() = main.post(onLiveClose).let { }
}

/** The page's live-editing socket and what it last said about live editing (see [LiveSocket]). */
private class LiveLink {
    @Volatile var socket: LiveSocket? = null
    var connection = 0
    var canResume = false
    var restoreSnapshot: Note? = null
    var state = LiveState()
    var flushReply: ((LiveState) -> Unit)? = null
    var retiredBase: Pair<String, String>? = null
}

@Serializable
private data class RetiredEdit(val text: String? = null, val live: LiveHandoff? = null)

private enum class TemplateAsk { Slash, Menu }

/** Lets a list shown beside an open note save it before opening another in its place. */
class NoteFlusher {
    var flush: (then: () -> Unit) -> Unit = { it() }
}

/** The app's Material colours as the CSS variables the editor styles use. */
private fun ColorScheme.css() = mapOf(
    "--md-sys-color-primary" to primary,
    "--md-sys-color-secondary" to secondary,
    "--md-sys-color-tertiary" to tertiary,
    "--md-sys-color-on-surface" to onSurface,
    "--md-sys-color-on-surface-variant" to onSurfaceVariant,
    "--md-sys-color-surface-container-high" to surfaceContainerHigh,
    "--md-sys-color-surface-container" to surfaceContainer,
    "--md-sys-color-secondary-container" to secondaryContainer,
    "--md-sys-color-on-secondary-container" to onSecondaryContainer,
    "--md-sys-color-error" to error,
    "--md-sys-color-shadow" to scrim,
    "--md-sys-color-outline-variant" to outlineVariant,
).mapValues { (_, c) -> "#%06X".format(c.toArgb() and 0xFFFFFF) }

/**
 * One note, fullscreen. The text editor is the web app's CodeMirror page in a WebView (bundled in the APK, so it
 * works offline); this screen owns loading, saving and the network. Boards open in the browser instead.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun NoteScreen(
    vm: NotesViewModel,
    path: String?,
    line: Int?,
    folder: String,
    onBack: () -> Unit,
    onOpenNote: (String) -> Unit,
    /** Opens the quick switcher. */
    onSwitch: () -> Unit = {},
    /** For a new note: its id until it has a file. Text to start with is under it in [SharedFiles.text]. */
    draftKey: String,
    /** For a new note: photos and PDFs shared from another app (copies in the cache), uploaded and embedded. */
    sharedFiles: List<File> = emptyList(),
    /** Set to this note's save-then-continue, for a list beside it that swaps in another note. */
    flusher: NoteFlusher? = null,
    /** Told where the note is now, as it's first saved, renamed or moved. */
    onPath: (String?) -> Unit = {},
    /** The card this note grows out of and shrinks back into (see [morphBounds]). */
    morphKey: String? = null,
    /**
     * Back is the NavHost's, so a predictive back gesture can animate the note away as it's dragged; the note saves as
     * it pauses (when the gesture starts, or when it's popped) instead of before leaving.
     */
    navBack: Boolean = false,
) {
    // A board opens in the same page, in Excalidraw, and saves like a note: hash-checked, queued offline, with history.
    val board = path?.endsWith(".excalidraw.md", ignoreCase = true) == true
    val ext = if (board) ".excalidraw.md" else ".md"

    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberHaptics()
    val motion = MaterialTheme.motionScheme
    val snackbar = remember { SnackbarHostState() }
    val store = remember { NoteStore(context) }
    val main = remember { Handler(Looper.getMainLooper()) }
    val colors = MaterialTheme.colorScheme
    val dark = colors.surface.luminance() < 0.5f

    var status by remember { mutableStateOf("") }
    var pinned by remember { mutableStateOf(false) }
    // Known from the list already, so the page opens in its card's colour rather than changing once loaded.
    var color by remember { mutableStateOf(vm.state.value.notes.find { it.path == path }?.color) }
    // Where the note is now (it moves when a new one is first saved, renamed or filed), for the toolbar's name and folder.
    // Kept through a rotation, so a new note's screen carries on in its file.
    var shownPath by rememberSaveable { mutableStateOf(path) }
    LaunchedEffect(shownPath) { onPath(shownPath) }
    // A new note goes in the folder being browsed, unless it was opened for a specific one. One rebuilt after it was
    // renamed or filed carries on where it went, not where it was opened.
    val ed = remember(path) { Editing(path?.let { shownPath }, draftKey, if (path == null && folder.isEmpty()) vm.state.value.folder else folder) }
    var menu by remember { mutableStateOf(false) }
    var moving by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf(false) }
    var history by remember { mutableStateOf(false) }
    var sharing by remember { mutableStateOf(false) }
    // Picking a template to drop in: from /template (the page waits for an answer) or the menu.
    var templating by remember { mutableStateOf<TemplateAsk?>(null) }
    var web by remember { mutableStateOf<WebView?>(null) }
    val focus = LocalFocusManager.current
    fun clearEditorFocus() {
        clearViewFocus(web, focus)
    }
    fun leave() {
        clearEditorFocus()
        onBack()
    }
    var pageReady by remember { mutableStateOf(false) }
    var loadedNote by remember { mutableStateOf<String?>(null) }
    var editorLoaded by remember(path) { mutableStateOf(false) }
    var freshDone by remember(path) { mutableStateOf(false) }
    var saveJob by remember { mutableStateOf<Job?>(null) }
    val saveLock = remember { Mutex() }
    val live = remember { LiveLink() }

    fun js(code: String) = web?.evaluateJavascript(code, null)
    fun setEditorText(text: String) = js("window.sink.setText(${JsonPrimitive(text)})")

    suspend fun api(): Api? = vm.api()

    fun closeLive() {
        live.connection++
        live.socket?.close()
        live.socket = null
    }

    fun destroyPage(w: WebView) {
        closeLive()
        w.destroy()
    }

    /** Has the page send what's typed and the server write it; the page's state after (pending if it took too long). */
    suspend fun liveFlush(): LiveState =
        withTimeoutOrNull(3000) {
            suspendCancellableCoroutine { k ->
                live.flushReply = { k.resume(it) }
                js("window.sink.liveFlush()")
            }
        } ?: live.state.copy(pending = true)

    // Linked mentions, then the unlinked ones (slower: the server reads notes); a failure just leaves a section out.
    suspend fun showLinks(p: String) {
        api()?.let { a ->
            runCatching { a.backlinksJson(p) }.onSuccess { js("window.sink.backlinks($it)") }
            runCatching { a.mentionsJson(p) }.onSuccess { js("window.sink.mentions($it)") }
        }
    }

    fun applyMeta(n: Note) {
        pinned = n.pinned
        color = n.color
        shownPath = n.path
    }

    fun applyPendingMeta(change: MetaChange) {
        ed.pendingMeta = ed.pendingMeta?.then(change) ?: change
        pinned = change.pinned ?: pinned
        color = if (change.clearColor) null else change.color ?: color
    }

    /** Pin and colour from the text itself, under a change still queued to sync: the text doesn't have that yet. */
    fun applyTextMeta(text: String) {
        val meta = frontmatterMeta(text)
        pinned = meta.pinned
        color = meta.color
        ed.pendingMeta?.let(::applyPendingMeta)
    }

    /**
     * The editor's text now, not the debounced copy in `ed.current` (a board's last stroke is up to 500ms behind).
     * Nothing while the page is still loading the note: there's no text of its own yet.
     */
    suspend fun readEditor(flush: Boolean = true) {
        val w = web?.takeUnless { ed.closed } ?: return
        val options = if (flush) "" else "{ flush: false }"
        ed.flushing++
        try {
            val raw = suspendCancellableCoroutine { k ->
                w.evaluateJavascript("window.sink.textOrNull($options)") { k.resume(it) }
            }
            runCatching { json.decodeFromString<String>(raw) }.getOrNull()?.let { ed.current = it }
        } finally {
            if (--ed.flushing == 0 && ed.closed) destroyPage(w)
        }
    }

    /** The note is somewhere else than this screen last showed: a save found it there, or [followMove] did. */
    fun showPath() {
        val from = shownPath
        val to = ed.path ?: return
        if (from == to) return
        live.retiredBase = live.retiredBase?.let { if (it.first == from) it.copy(first = to) else it }
        shownPath = to
        if (from != null) vm.renameOpened(from, to)
    }

    /** Moved elsewhere (the web, another phone): follow it, or the next save would hit the old path. */
    suspend fun followMove(from: String, to: String) = saveLock.withLock {
        if (store.pending(from) == null && ed.follow(from, to, store.pending(to))) {
            showPath()
            // Back from a dropped connection, the live session can look at the old path, and call it deleted, before
            // this. refreshOpen picks it up again; what was typed since goes as an ordinary save.
            if (ed.deletedLiveNote && (ed.dirty || ed.queued != null || !live.canResume)) {
                ed.deletedLiveNote = false
                status = if (ed.dirty) "Editing…" else "Saved"
            }
        }
    }

    suspend fun applyConflict(result: SaveResult.Conflict) {
        readEditor()
        val theirs = result.theirs
        val copy = result.copy
        ed.adoptConflict(result)
        if (ed.path != copy?.path) showPath()
        status = when {
            copy != null -> CONFLICT_STATUS
            ed.dirty -> "Editing…"
            else -> "Saved"
        }
        if (!ed.closed && copy != null) {
            haptics.reject()
            val message = if (ed.path == copy.path) {
                shownPath = copy.path
                pinned = copy.pinned
                color = copy.color
                if (theirs == null) "That note was deleted elsewhere. Kept yours as “${copy.fileName}”."
                else "Changed somewhere else. You’re editing “${copy.fileName}”."
            } else {
                if (theirs != null) {
                    applyMeta(theirs)
                    setEditorText(theirs.content)
                }
                "Changed somewhere else. Your version was saved as “${copy.fileName}”."
            }
            scope.launch { snackbar.showSnackbar(message) }
        }
        vm.refresh()
    }

    /**
     * One save of the editor's current text; mirrors web/src/notes.js doSave. One at a time, and never cancelled
     * half way: a save cut off after the server wrote would lose the new hash and make the next save a false conflict.
     */
    suspend fun saveNow(saveContext: Context = context) {
        if (ed.liveMode) return
        if (ed.path == null && ed.queued != null && ed.adoptCreated(store)) shownPath = ed.path
        // With nothing to send, there is no save call to return the worker's outcome.
        val p = ed.path
        if (p != null && ed.queued != null && !ed.dirty) {
            when (val outcome = NoteSaver.lastOutcome(p)) {
                is QueuedSave.Conflict -> if (ed.matchesConflict(outcome)) {
                    applyConflict(outcome.result())
                }
                is QueuedSave.Saved -> if (ed.acknowledge(outcome)) showPath()
                null -> Unit
            }
        }
        while (true) {
            val edit = ed.pendingEdit()
            if (edit == null) {
                if (ed.loaded && !ed.dirty && status != CONFLICT_STATUS) status = if (ed.deletedLiveNote) DELETED_ELSEWHERE else "Saved"
                return
            }
            val followingConflict = status == CONFLICT_STATUS
            if (!followingConflict) status = "Saving…"
            val api = api()
            if (api == null) {
                NoteSaver.keep(store, edit)
                ed.queued = edit
                status = "Signed out, will save"
                return
            }
            when (val result = NoteSaver.save(saveContext, store, api, edit, queued = ed.queued, kept = edit == ed.kept)) {
                is SaveResult.Saved -> {
                    if (ed.path == null) {
                        ed.path = result.meta.path
                        shownPath = result.meta.path
                        store.clearPending(ed.draftKey)
                    } else if (ed.path == edit.path) {
                        ed.movedTo(result.meta.path)
                        showPath()
                    }
                    ed.hash = result.meta.hash
                    ed.saved = edit.text
                    ed.queued = null
                    status = if (followingConflict) CONFLICT_STATUS else if (ed.dirty) "Editing…" else "Saved"
                    vm.refresh()
                }
                is SaveResult.Conflict -> {
                    applyConflict(result)
                    if (ed.dirty) continue
                }
                is SaveResult.Acknowledged -> {
                    if (ed.acknowledge(result.outcome)) {
                        showPath()
                        continue
                    }
                }
                SaveResult.Offline -> {
                    ed.queued = edit
                    status = "Offline, will save"
                }
                is SaveResult.Failed -> {
                    ed.queued = edit
                    status = "Can't save"
                    if (!ed.closed) scope.launch { snackbar.showSnackbar(result.message) }
                }
            }
            return
        }
    }

    suspend fun save(): Unit = withContext(NonCancellable) {
        // Live, "save" means the server writes what the page has synced.
        if (ed.liveMode) liveFlush() else saveLock.withLock { saveNow() }
    }

    fun scheduleSave() {
        saveJob?.cancel()
        saveJob = scope.launch {
            delay(if (ed.path == null) DRAFT_DELAY_MS else SAVE_DELAY_MS)
            save()
        }
    }

    /** Saves the latest text outside this screen's scope, so it finishes even if the screen goes. */
    fun saveInBackground() {
        saveJob?.cancel()
        // On the phone first: the app can be killed, or this screen rebuilt, long before a bad network answers.
        if (!ed.liveMode) ed.pendingEdit()?.let {
            store.putPending(it)
            ed.kept = it
        }
        // Undone while a save of it is on its way, it only differs from the saved text once that's done.
        if (ed.dirty || ed.queued != null || saveLock.isLocked) {
            val app = context.applicationContext
            NoteSaver.scope.launch(Dispatchers.Main.immediate) {
                // After any save still in flight, so the hash is the one it got back.
                saveLock.withLock { saveNow(app) }
            }
        }
    }

    // ---- live editing: while `ed.liveMode`, the page syncs every edit with the server itself and nothing here saves.

    fun liveOpen(p: String) {
        closeLive()
        val connection = live.connection
        scope.launch {
            val a = api()
            if (connection != live.connection || ed.closed) return@launch
            if (a == null) return@launch js("window.sink.live.closed(0)").let { }
            live.socket = LiveSocket(a, p, object : LiveSocket.Listener {
                fun send(code: String) = main.post { if (connection == live.connection) js(code) }.let { }
                override fun opened() = send("window.sink.live.opened()")
                override fun text(text: String) = send("window.sink.live.text(${JsonPrimitive(text)})")
                override fun binary(bytes: ByteString) = send("window.sink.live.binary('${bytes.base64()}')")
                override fun closed(status: Int, fromSink: Boolean) = send("window.sink.live.closed(${liveCloseStatus(status, fromSink, live.state.bound)})")
            })
        }
    }

    /** Back to saving here: live editing isn't on offer, or what's typed couldn't reach it before leaving. */
    fun exitLive() {
        if (!ed.liveMode) return
        ed.liveMode = false
        ed.path?.let { p -> ed.hash?.let { live.retiredBase = p to it } }
        js("window.sink.retireLive()")
        closeLive()
    }

    // Edits made elsewhere show up while the note sits open and untouched: from the live stream or a slower poll.
    suspend fun refreshOpen() {
        val p = ed.path ?: return
        fun canRefresh() = !ed.closed && !ed.liveMode && ed.loaded && ed.path == p && !ed.dirty &&
            ed.queued == null && saveJob?.isActive != true && !saveLock.isLocked && store.pending(p) == null
        if (!canRefresh()) return
        val hash = ed.hash
        val got = runCatching { api()?.note(p) }
        (got.exceptionOrNull() as? ApiException)?.movedTo?.let { to ->
            NoteSaver.follow(store, p, to)
            followMove(p, to)
            if (ed.path == to) refreshOpen()
            return
        }
        val n = got.getOrNull() ?: return
        if (!canRefresh() || ed.hash != hash || (ed.deletedLiveNote && !live.canResume)) return
        if (ed.deletedLiveNote) {
            val args = buildJsonObject {
                put("path", p)
                put("saved", ed.saved)
                hash?.let { put("hash", it) }
            }
            ed.liveMode = true
            live.restoreSnapshot = n
            js("window.sink.resumeLive($args)")
            return
        }
        if (n.hash == hash) return
        readEditor(flush = false)
        if (canRefresh() && ed.acceptRemote(n, hash)) {
            store.saveNote(n)
            applyMeta(n)
            setEditorText(n.content)
            status = "Updated ${relativeTime(n.mtime)}"
        }
    }

    fun readAndSave(w: WebView, then: () -> Unit, saveLatest: () -> Unit = ::saveInBackground) {
        val previous = ed.current
        val hash = ed.hash
        val finish: (String) -> Unit = { latest ->
            if (ed.hash == hash || latest != previous) ed.current = latest
            saveLatest()
            then()
        }
        val base = live.retiredBase
        if (base != null && base.first == ed.path && base.second == hash) {
            w.evaluateJavascript("window.sink.retiredEdit()") { raw ->
                val retired = raw?.let { runCatching { json.decodeFromString<RetiredEdit>(it) }.getOrNull() }
                retired?.live?.let { ed.retireLive(base.first, base.second, it) }
                finish(retired?.text ?: ed.current)
            }
        } else {
            readEditorText({ ed.current }, { script, done -> w.evaluateJavascript(script) { done(it) } }, finish)
        }
    }

    fun onLive(raw: String) {
        val s = runCatching { json.decodeFromString<LiveState>(raw) }.getOrNull() ?: return
        live.state = s
        if (!ed.liveMode) return
        if (s.gone) {
            val firstGone = !ed.deletedLiveNote
            ed.deletedLiveNote = true
            live.canResume = s.canResume
            live.restoreSnapshot = null
            status = DELETED_ELSEWHERE
            exitLive()
            scope.launch {
                readEditor(flush = false)
                if (!ed.liveMode && ed.dirty) scheduleSave()
                else if (firstGone) refreshOpen()
            }
            return
        }
        if (s.unavailable) {
            exitLive()
            val w = web
            if (s.bound && w != null) {
                // Refused on the way back in (signed out, say): the page has what it couldn't send, and what it's based on.
                readAndSave(w, { if (!saveLock.isLocked) status = if (ed.dirty) "Editing…" else "Saved" })
            } else if (ed.dirty) scheduleSave()
            return
        }
        if (s.bound) ed.deletedLiveNote = false
        if (!ed.deletedLiveNote && s.status.isNotEmpty()) status = s.status
        // Written by the server: the pair a fallback save (see flush) is checked against.
        if (s.saved != null && s.hash != null) {
            if (s.path != null && s.path == ed.path && (s.hash != ed.hash || s.saved != ed.saved)) {
                store.saveLiveRevision(s.path, s.hash, s.saved)
            }
            ed.hash = s.hash
            ed.saved = s.saved
            ed.current = s.saved
            applyTextMeta(s.saved)
            val restored = live.restoreSnapshot
            if (s.bound && restored != null && restored.path == ed.path) {
                live.restoreSnapshot = null
                // CodeMirror normalizes newlines. Cache only the file bytes that produced the verified live hash.
                if (restored.hash == s.hash) {
                    store.saveNote(restored)
                    applyMeta(restored)
                } else {
                    val connection = live.connection
                    scope.launch {
                        val n = runCatching { api()?.note(restored.path) }.getOrNull() ?: return@launch
                        if (n.hash == s.hash && ed.hash == s.hash && ed.path == n.path &&
                            connection == live.connection && ed.liveMode && !ed.closed
                        ) {
                            store.saveNote(n)
                            applyMeta(n)
                        }
                    }
                }
            }
        }
    }

    /**
     * The page's renderer died. Left alone, the WebView takes the whole app down with it, so drop it, save the last
     * text the page sent (it can't be asked for more now) and close the note.
     */
    fun rendererGone(w: WebView) {
        if (web === w) web = null
        (w.parent as? ViewGroup)?.removeView(w)
        destroyPage(w)
        if (ed.unsentLive(live.state)) ed.liveMode = false
        saveInBackground()
        Leaving.endAll(ed)
        Toast.makeText(context, "The editor stopped, so the note was closed. Open it again to carry on.", Toast.LENGTH_LONG).show()
        if (!ed.closed) onBack()
    }

    /**
     * Pulls the very latest text out of the page and saves it, even if this screen is gone by then. Blurring first makes
     * the keyboard commit the word it's still composing, which the editor's text doesn't include yet.
     */
    fun flush(then: () -> Unit = {}) {
        val w = web
        if (w == null || !ed.loaded) return then()
        w.evaluateJavascript("document.activeElement && document.activeElement.blur()", null)
        ed.flushing++
        val key = ed.key
        Leaving.begin(key)
        ed.leaving += key
        val done = {
            if (ed.leaving.remove(key)) Leaving.end(key)
            if (--ed.flushing == 0 && ed.closed) destroyPage(w)
            then()
        }
        // Not w.postDelayed, which waits for the view to be attached: a note popped mid-flush never is again.
        main.postDelayed({
            if (!ed.liveMode) readAndSave(w, done)
            else NoteSaver.scope.launch(Dispatchers.Main.immediate) {
                val s = liveFlush()
                // A dropped network can leave the socket looking connected after the flush timed out.
                if (ed.needsLiveFallback(s)) {
                    exitLive()
                    readAndSave(w, done) {
                        // The next editor may open before a network request would have failed.
                        ed.pendingEdit()?.let { edit ->
                            store.putPending(edit)
                            ed.queued = edit
                            NoteSync.enqueue(context)
                            status = "Offline, will save"
                        }
                    }
                } else done()
            }
        }, 120)
    }

    // Not if it's gone meanwhile (back pressed again): it would leave whatever's under it too.
    fun flushAndLeave() {
        clearEditorFocus()
        flush { if (!ed.closed) leave() }
    }
    // Handed back when this note goes, so a later tap in the list doesn't wait on a closed page.
    if (flusher != null) DisposableEffect(flusher) {
        flusher.flush = { then -> flush { clearEditorFocus(); then() } }
        onDispose { flusher.flush = { it() } }
    }

    val keyboardUp = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    // The page stops above the floating toolbar (see the editor below), so none of it is covered. The call still matters:
    // the page changes height as the keyboard comes and goes, and it brings the cursor back into sight after.
    LaunchedEffect(pageReady, keyboardUp, board) {
        if (!pageReady || board) return@LaunchedEffect
        js("window.sink.inset && window.sink.inset(0)")
    }
    // Text scrolling on behind the toolbar read as cut off under it, so the page ends just above it while it shows (a
    // board right at its top, as Excalidraw's tools sit along the bottom). It follows the toolbar sliding in and out.
    // The spring can overshoot zero; neither the editor nor its fade can accept negative padding.
    val pageBottom = animateDpAsState(
        when {
            keyboardUp -> 0.dp
            board -> TOOLBAR_BOTTOM + TOOLBAR_HEIGHT
            else -> TOOLBAR_BOTTOM + TOOLBAR_HEIGHT + 8.dp
        },
        motion.defaultSpatialSpec(),
        label = "page-bottom",
    ).value.coerceAtLeast(0.dp)
    fun hideKeyboard() {
        val w = web ?: return
        w.evaluateJavascript("document.activeElement && document.activeElement.blur()", null)
        (context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).hideSoftInputFromWindow(w.windowToken, 0)
        clearEditorFocus()
    }

    // Switching apps or locking the phone saves too.
    val lifecycle = androidx.lifecycle.compose.LocalLifecycleOwner.current.lifecycle
    DisposableEffect(lifecycle) {
        val observer = androidx.lifecycle.LifecycleEventObserver { _, event ->
            if (event == androidx.lifecycle.Lifecycle.Event.ON_PAUSE) flush()
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }

    // Navigation's default Back pops the WebView without giving the live editor time to save.
    BackHandler(enabled = !navBack || (loadedNote != null && ed.liveMode)) { flushAndLeave() }

    // On its own page, pulling the note down from its top closes it, like a back gesture (see PullDownToClose).
    val backDispatcher = androidx.activity.compose.LocalOnBackPressedDispatcherOwner.current?.onBackPressedDispatcher
    val pullTravel = with(LocalDensity.current) { 360.dp.toPx() }
    // Read on the WebView's touches, so not state: whether a pull may start right now.
    val pullDownAllowed = remember { booleanArrayOf(false) }
    val pullDown = remember(backDispatcher, pullTravel) {
        PullDownToClose(dispatcher = { backDispatcher }, travel = { pullTravel }, enabled = { pullDownAllowed[0] })
    }
    // Not while the note is still opening: a back gesture started mid-transition seeks back while the opening carries
    // on underneath, and the two pages are left blended and stuck (a quick pull up to create, then a pull down, did it).
    val navScope = LocalNavScope.current
    val settled = navScope == null ||
        (navScope.transition.currentState == EnterExitState.Visible && navScope.transition.targetState == EnterExitState.Visible)
    pullDownAllowed[0] = navBack && settled && !keyboardUp && !board && !ed.closed

    // Load: the phone's copy first (works offline), then the server's.
    LaunchedEffect(path) {
        Leaving.settle(shownPath ?: draftKey)
        if (path == null) {
            // Rebuilt (a rotation, or back from another note) after this draft was saved or queued: starting blank again
            // under the same key would write over it.
            val made = (shownPath ?: store.created(draftKey))?.let(store::note)
            val queued = store.pending(draftKey)
            if (made != null || queued != null) {
                if (made != null) {
                    ed.path = made.path
                    ed.hash = made.hash
                    ed.saved = made.content
                    ed.queued = store.pending(made.path)
                    applyMeta(made)
                } else {
                    ed.queued = queued
                    status = "Offline, will save"
                }
                ed.current = ed.queued?.text ?: ed.saved
                ed.loaded = true
                loadedNote = ed.current
                if (ed.dirty) scheduleSave()
                return@LaunchedEffect
            }
            val embeds = mutableListOf<String>()
            val failed = mutableListOf<String>()
            if (sharedFiles.isNotEmpty()) status = "Uploading…"
            for (f in sharedFiles) {
                // Gone already: the screen was rebuilt after uploading it.
                if (!f.isFile) continue
                val uploaded = runCatching {
                    val bytes = withContext(Dispatchers.IO) { f.readBytes() }
                    api()!!.attach(f.name, SharedFiles.mimeOf(f), bytes)
                }
                // Cut off by a rotation: the files have to be there for the rebuilt screen to upload.
                ensureActive()
                uploaded.onSuccess { embeds += it.embed }.onFailure { failed += f.name }
            }
            status = ""
            if (failed.isNotEmpty()) {
                val what = failed.singleOrNull()?.let { "“$it”" } ?: "${failed.size} files"
                scope.launch { snackbar.showSnackbar("Couldn't upload $what. Share again when you're online.") }
            }
            val text = SharedFiles.text(context, draftKey)
            val start = listOf(if (text.isFile) text.readText().trimEnd() else "", embeds.joinToString("\n")).filter { it.isNotEmpty() }.joinToString("\n\n")
                .let { if (it.isEmpty()) it else it + "\n" }
            ed.loaded = true
            ed.current = start
            (sharedFiles + text).forEach(SharedFiles::discard)
            loadedNote = start
            if (start.isNotBlank()) scheduleSave()
            return@LaunchedEffect
        }
        var path = shownPath ?: path
        vm.markOpened(path)
        var pending = store.pending(path)
        val cached = store.note(path)
        cached?.let(::applyMeta)
        api()?.let { store.pendingMeta(it, path) }?.let(::applyPendingMeta)
        loadCachedNote(ed, cached, pending)?.let { start ->
            if (pending != null) status = "Offline, will save"
            loadedNote = start
        }
        val initialHash = ed.hash
        val initialSaved = ed.saved
        var fresh = runCatching { api()?.note(path) }
        (fresh.exceptionOrNull() as? ApiException)?.movedTo?.let { to ->
            NoteSaver.follow(store, path, to)
            followMove(path, to)
            if (ed.path == to) {
                path = to
                if (pending != null) pending = ed.queued
                fresh = runCatching { api()?.note(to) }
            }
        }
        freshDone = true
        val err = fresh.exceptionOrNull()
        if (err is ApiException && err.code == 404) {
            if (ed.loaded && editorLoaded) readEditor(flush = false)
            if (shouldKeepOnMissingNote(ed, pending, saveJob?.isActive == true, store.pending(path) != null)) {
                if (editorLoaded && !board && pending == null) js("window.sink.retireLive()")
                scheduleSave()
                return@LaunchedEffect
            }
            snackbar.showSnackbar("That note is gone")
            leave()
            return@LaunchedEffect
        }
        val n = fresh.getOrNull()
        if (n == null) {
            if (!ed.loaded) {
                status = "Offline"
                snackbar.showSnackbar("Can't open this note offline yet")
                return@LaunchedEffect
            }
            if (!ed.dirty && ed.queued == null) status = "Offline copy"
            if (editorLoaded && !board && pending == null) js("window.sink.retireLive()")
            return@LaunchedEffect
        }
        if (ed.loaded && editorLoaded && pending == null) readEditor(flush = false)
        val prevHash = ed.hash
        val prevSaved = ed.saved
        val prevCurrent = ed.current
        val outcome = applyFreshNote(
            ed = ed,
            fresh = n,
            pending = pending,
            board = board,
            saving = saveJob?.isActive == true,
            pendingNow = store.pending(path) != null,
            statusText = "Edited ${relativeTime(n.mtime)}",
            initialPath = path,
            initialHash = initialHash,
            initialSaved = initialSaved,
        )
        if (outcome.saveCache) store.saveNote(n)
        if (outcome.applyMeta) {
            applyMeta(n)
            ed.pendingMeta?.let(::applyPendingMeta)
        }
        outcome.status?.let { status = it }
        val revertStaleRefresh = {
            ed.liveMode = false
            ed.hash = prevHash
            ed.saved = prevSaved
            ed.current = prevCurrent
            scope.launch {
                readEditor(flush = false)
                if (ed.dirty) scheduleSave()
            }
        }
        if (loadedNote == null) {
            loadedNote = ed.current
        } else if (editorLoaded) {
            if (outcome.startLive) {
                val liveInit = buildJsonObject {
                    put("saved", n.content)
                    put("hash", n.hash)
                    outcome.replaceEditorText?.let {
                        put("expected", prevCurrent)
                        put("replace", it)
                    }
                }
                web?.evaluateJavascript("window.sink.startLive($liveInit)") { raw ->
                    if (raw == "false") revertStaleRefresh()
                }
            } else if (outcome.replaceEditorText != null) {
                val expected = JsonPrimitive(prevCurrent)
                val replace = JsonPrimitive(outcome.replaceEditorText)
                web?.evaluateJavascript("window.sink.setTextIfUnchanged($expected, $replace)") { raw ->
                    if (raw == "false") revertStaleRefresh()
                }
            } else if (outcome.retireLive) {
                js("window.sink.retireLive()")
            }
        }
        if (outcome.scheduleSave) scheduleSave()
    }

    // The page and the note can arrive in either order; load once both are here.
    // Metadata may have changed before the bridge existed, so send the current text, not the initial payload.
    LaunchedEffect(pageReady, loadedNote) {
        val text = editorLoadText(pageReady, loadedNote, ed.current) ?: return@LaunchedEffect
        val payload = buildJsonObject {
            put("text", text)
            ed.path?.let { put("path", it) }
            put("dark", dark)
            putJsonObject("colors") { colors.css().forEach { (k, v) -> put(k, v) } }
            put("links", buildJsonArray {
                vm.linkTargets().forEach { (label, detail) -> add(buildJsonObject { put("label", label); put("detail", detail) }) }
            })
            if (line != null) put("line", line)
            put("plugins", Json.parseToJsonElement(vm.pluginsJson()))
            put("board", board)
            if (ed.liveMode) putJsonObject("live") {
                put("saved", ed.saved)
                ed.hash?.let { put("hash", it) }
            } else if (!board && ed.path != null && ed.queued == null && !freshDone) putJsonObject("live") {
                put("saved", ed.saved)
                ed.hash?.let { put("hash", it) }
                put("start", false)
            }
        }
        editorLoaded = true
        js("window.sink.load($payload)")
        // Mentions after the text, so a slow or offline server never holds the note up.
        val p = ed.path?.takeIf { !board } ?: return@LaunchedEffect
        showLinks(p)
    }

    LaunchedEffect(path, pageReady) {
        while (pageReady) {
            delay(POLL_MS)
            refreshOpen()
        }
    }
    LaunchedEffect(pageReady) {
        if (!pageReady) return@LaunchedEffect
        vm.changes.collect { c ->
            if (c.type == "note.moved" && c.from != null && c.from == ed.path) followMove(c.from, c.path)
            if (c.path == ed.path || c.from == ed.path) refreshOpen()
        }
    }
    LaunchedEffect(ed) {
        NoteSaver.completed.collect { outcome ->
            if (outcome.edit.key != ed.key) return@collect
            val acknowledged = saveLock.withLock {
                when (outcome) {
                    is QueuedSave.Saved -> {
                        readEditor(flush = false)
                        val applied = ed.acknowledge(outcome)
                        if (applied) showPath()
                        if (applied && !ed.dirty && status == "Offline, will save") status = "Saved"
                        applied
                    }
                    is QueuedSave.Conflict -> {
                        if (!ed.matchesConflict(outcome)) return@withLock false
                        applyConflict(outcome.result())
                        if (ed.dirty) scheduleSave()
                        true
                    }
                }
            }
            if (acknowledged) refreshOpen()
        }
    }
    LaunchedEffect(ed) {
        NoteSaver.metaCompleted.collect { (from, note) ->
            if (!ed.loaded) return@collect
            if (note.path != ed.path && from == ed.path) followMove(from, note.path)
            if (note.path != ed.path) return@collect
            ed.pendingMeta = null
            if (ed.liveMode) {
                applyMeta(note)
                return@collect
            }
            // Only the frontmatter moved: carry on from the new hash, or the next save of what's being typed would conflict.
            val rebased = saveLock.withLock {
                readEditor(flush = false)
                if (ed.queued != null || textAfterMeta(note.content, "", ed.saved) != ed.saved) return@withLock false
                val text = textAfterMeta(ed.current, ed.saved, note.content)
                ed.hash = note.hash
                ed.saved = note.content
                if (text != ed.current) {
                    ed.current = text
                    setEditorText(text)
                }
                applyMeta(note)
                true
            }
            if (!rebased) refreshOpen() else if (ed.dirty) scheduleSave()
        }
    }

    /** Uploads a file for this note; [insert] has the page add its embed. Carries on if the note is left meanwhile. */
    fun upload(read: suspend () -> Triple<String, String, ByteArray>, insert: (String) -> Unit, failed: (Throwable) -> Unit = {}) {
        val app = context.applicationContext
        NoteSaver.scope.launch(Dispatchers.Main.immediate) {
            status = "Uploading…"
            val result = runCatching {
                val (name, mime, bytes) = withContext(Dispatchers.IO) { read() }
                val api = api()!!
                api to api.attach(name, mime, bytes).embed
            }
            if (ed.closed) {
                result.onSuccess { (api, embed) ->
                    // After what was typed: leaving may still be reading and saving that.
                    Leaving.settle(ed.key)
                    saveLock.withLock { }
                    // Deleted before it was ever saved.
                    if (ed.path != null || ed.loaded) runCatching { NoteSaver.addLateEmbed(app, store, api, ed.draftKey, ed.path, ed.folder, embed) }
                    vm.refresh()
                }.onFailure { Toast.makeText(app, "Upload failed: ${it.message}", Toast.LENGTH_LONG).show() }
                return@launch
            }
            status = ""
            result.onSuccess { insert(it.second) }.onFailure {
                failed(it)
                scope.launch { snackbar.showSnackbar("Upload failed: ${it.message}") }
            }
        }
    }

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri != null) upload({ readPicked(context, uri) }, { js("window.sink.insert(${JsonPrimitive(it)})") })
    }

    // An image pasted into the page (it can't reach the server itself; its fetches stay in the app): upload it and
    // hand the embed back for the page to put at the cursor.
    fun uploadPasted(id: Int, name: String, mime: String, base64: String) {
        upload(
            { Triple(name, mime, base64.decodeBase64()?.toByteArray() ?: error("not an image")) },
            { js("window.sink.uploaded($id, ${JsonPrimitive(it)})") },
            { js("window.sink.uploaded($id, null, ${JsonPrimitive(it.message ?: "it could not be uploaded")})") },
        )
    }

    fun linkMention(src: String, hash: String, start: Int, text: String) {
        val p = ed.path ?: return
        scope.launch {
            runCatching { api()!!.linkMention(src, p, start, text, hash) }.onFailure {
                snackbar.showSnackbar(
                    if ((it as? ApiException)?.code == 409) "That note changed. Try again." else "Couldn't link: ${it.message}",
                )
            }
            showLinks(p)
        }
    }

    fun openLink(target: String) {
        if (Regex("^(https?:|mailto:)", RegexOption.IGNORE_CASE).containsMatchIn(target)) {
            runCatching { CustomTabsIntent.Builder().build().launchUrl(context, Uri.parse(target)) }
                .onFailure { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(target))) }
            return
        }
        scope.launch {
            saveJob?.cancel()
            save()
            val hit = vm.resolveLink(target) ?: vm.createLinked(target)
            if (hit != null) {
                clearEditorFocus()
                onOpenNote(hit.path)
            } else snackbar.showSnackbar("Couldn't open “$target”")
        }
    }

    /** A note for the page's `![[target]]`: fresh from the server, else the offline copy, else none. */
    fun sendEmbed(target: String) {
        scope.launch {
            val hit = vm.resolveLink(target)
            val n = hit?.let { runCatching { api()?.note(it.path) }.getOrNull() ?: store.note(it.path) }
            val note = if (hit != null && n != null) buildJsonObject { put("path", n.path); put("title", hit.title); put("content", n.content) } else null
            js("window.sink.embed(${JsonPrimitive(target)}, ${note ?: "null"})")
        }
    }

    /**
     * Puts an earlier version back. The text it replaces is kept as a version too, so a restore can be undone. Runs
     * under the save lock after saving what's on screen, so no autosave races it; refused while an offline edit is
     * still queued, since replaying that later would fight the restored text.
     */
    fun restore(text: String) {
        history = false
        val w = web ?: return
        if (ed.liveMode) {
            // An edit like anyone's, so everyone in the note sees it; the text it replaces is kept as a version.
            js("window.sink.keepVersion()")
            setEditorText(text)
            status = "Restored"
            return
        }
        readEditorText({ ed.current }, { script, done -> w.evaluateJavascript(script) { done(it) } }) { latest ->
            ed.current = latest
            saveJob?.cancel()
            scope.launch {
                saveLock.withLock {
                    val p = ed.path ?: return@withLock
                    val api = api() ?: return@withLock
                    if (ed.dirty || ed.queued != null) saveNow()
                    if (ed.path != p || ed.queued != null || store.pending(ed.key) != null || ed.dirty) {
                        snackbar.showSnackbar("Your latest edits haven't reached the server yet. Try again once they have.")
                        return@withLock
                    }
                    runCatching { api.saveNote(p, text, ed.hash, keepVersion = true) }
                        .onSuccess { m ->
                            store.saveNote(Note(m.path, m.title, m.hash, text, m.mtime, m.pinned, m.color))
                            ed.hash = m.hash
                            ed.saved = text
                            ed.current = text
                            setEditorText(text)
                            status = "Restored"
                            vm.refresh()
                        }
                        .onFailure {
                            snackbar.showSnackbar(
                                if ((it as? ApiException)?.code == 409) "This note changed elsewhere just now. Try again."
                                else "Couldn't restore: ${it.message}",
                            )
                        }
                }
            }
        }
    }

    /** Saved first, so the copy has what's on screen; then the copy opens over this note, and Back comes back here. */
    fun duplicate() {
        scope.launch {
            saveJob?.cancel()
            save()
            val from = ed.path ?: return@launch snackbar.showSnackbar("Write something first").let { }
            var copy: String? = null
            vm.duplicateCard(from) { copy = it }?.let { snackbar.showSnackbar(it); return@launch }
            copy?.let(onOpenNote)
        }
    }

    /** Keep's Archive: moves the note into Archive/ (or, from there, back to the top level) and leaves the note. */
    fun archive() {
        saveJob?.cancel()
        val p = ed.path ?: return
        val name = p.substringAfterLast('/')
        val archived = p.startsWith("Archive/", ignoreCase = true)
        val dest = if (archived) name else "Archive/$name"
        flush {
            scope.launch {
                save()
                store.blocked(p)?.let { return@launch snackbar.showSnackbar(it).let { } }
                runCatching { api()!!.moveNote(p, dest) }
                    .onSuccess {
                        store.forget(p)
                        vm.renameOpened(p, dest)
                        ed.saved = ed.current
                        vm.refresh()
                        leave()
                    }
                    .onFailure {
                        snackbar.showSnackbar(
                            when {
                                it is ApiException && it.code == 409 -> "There's already a note called “${name.removeSuffix(".md")}” there"
                                it is ApiException -> it.message ?: "Couldn't archive"
                                else -> "You're offline. Archiving needs the server."
                            },
                        )
                    }
            }
        }
    }

    /** No "are you sure?": the notes list offers Undo, and the web's Trash page has it after that. */
    fun trash() {
        saveJob?.cancel()
        // Saved first, so what comes back from the trash is what was on screen.
        flush {
            scope.launch {
                save()
                val p = ed.path
                if (p == null) {
                    // Never reached the server: not loaded, leaving doesn't save it after all.
                    ed.loaded = false
                    store.clearPending(ed.key)
                    return@launch leave()
                }
                runCatching { api()!!.trashNote(p) }
                    .onSuccess { trashedTo ->
                        store.forget(p)
                        store.clearPending(p)
                        ed.saved = ed.current
                        ed.queued = null
                        vm.trashed(p, trashedTo)
                        leave()
                    }
                    .onFailure { snackbar.showSnackbar(it.message ?: "Couldn't delete") }
            }
        }
    }

    suspend fun setMeta(pin: Boolean? = null, newColor: String? = null, clearColor: Boolean = false) {
        saveJob?.cancel()
        readEditor()
        save()
        val p = ed.path ?: return snackbar.showSnackbar("Write something first").let { }
        val api = api() ?: return
        val change = MetaChange(pin, newColor, clearColor)
        val message = saveLock.withLock {
            when (val result = NoteSaver.changeMeta(context, store, api, p, change)) {
                MetaResult.Offline -> {
                    applyPendingMeta(change)
                    "Pin or colour change will sync when connected"
                }
                is MetaResult.Failed -> {
                    // Dropped, along with anything queued before it.
                    ed.pendingMeta = null
                    result.message
                }
                is MetaResult.Saved -> {
                    ed.pendingMeta = null
                    val n = result.note
                    if (ed.path == p && ed.queued == null) {
                        ed.movedTo(n.path)
                        showPath()
                    }
                    if (!ed.liveMode) {
                        // Keep anything typed while the server rewrote the frontmatter.
                        readEditor()
                        // Only if nothing else changed there: going on from its hash would write over that.
                        if (textAfterMeta(n.content, "", ed.saved) == ed.saved) {
                            val text = textAfterMeta(ed.current, ed.saved, n.content)
                            ed.hash = n.hash
                            ed.saved = n.content
                            if (text != ed.current) {
                                ed.current = text
                                setEditorText(text)
                            }
                        }
                    }
                    applyMeta(n)
                    vm.refresh()
                    null
                }
            }
        }
        if (ed.dirty) scheduleSave() else if (!ed.liveMode) refreshOpen()
        if (message != null) snackbar.showSnackbar(message)
    }

    val paper = noteTint(color, MaterialTheme.colorScheme.surfaceContainerLowest, 0.16f)
    Box(Modifier.fillMaxSize().morphBounds(morphKey, note = true).background(paper)) {
      Box(Modifier.fillMaxSize().morphContent()) {
        Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().imePadding()) {
            AndroidView(
                factory = { ctx -> editorWebView(ctx, vm, Bridge(
                    onReady = { pageReady = true },
                    onChanged = { text ->
                        if (ed.loaded) {
                            ed.current = text
                            applyTextMeta(text)
                            if (!ed.liveMode && (!ed.deletedLiveNote || ed.dirty)) {
                                status = "Editing…"
                                scheduleSave()
                            }
                        }
                    },
                    onLink = ::openLink,
                    onLinkMention = ::linkMention,
                    onPickImage = { picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                    onUploadImage = ::uploadPasted,
                    onPickTemplate = { templating = TemplateAsk.Slash },
                    onHaptic = { kind ->
                        when (kind) {
                            "tick" -> haptics.tick()
                            "confirm" -> haptics.confirm()
                            "reject" -> haptics.reject()
                            // The page only sends a toggle for unticking; ticking is a confirm.
                            "toggle" -> haptics.toggle(false)
                            "longPress" -> haptics.longPress()
                            "threshold" -> haptics.threshold()
                        }
                    },
                    onEmbed = ::sendEmbed,
                    onLive = ::onLive,
                    onLiveFlushed = { raw ->
                        val s = runCatching { json.decodeFromString<LiveState>(raw) }.getOrNull() ?: live.state.copy(pending = true)
                        live.state = s
                        live.flushReply?.invoke(s)
                        live.flushReply = null
                    },
                    onLiveOpen = ::liveOpen,
                    onLiveSend = { live.socket?.send(it) },
                    onLiveSendBinary = { b64 -> b64.decodeBase64()?.let { live.socket?.send(it) } },
                    onLiveClose = ::closeLive,
                ), onRendererGone = ::rendererGone).also { web = it; it.pullDown = pullDown } },
                modifier = Modifier.fillMaxWidth().weight(1f).padding(bottom = pageBottom),
            )
            // While typing, the bar above the keyboard is for formatting; the note's toolbar comes back with the keyboard down.
            if (keyboardUp && !board) {
                FormatBar(onFormat = { js("window.sink.format(${JsonPrimitive(it)})") }, onImage = {
                    picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                }, onDone = ::hideKeyboard)
            }
        }
        // Text scrolls away under a fade instead of being cut off at the status bar.
        Box(
            Modifier.align(Alignment.TopCenter).statusBarsPadding().fillMaxWidth().height(14.dp)
                .background(Brush.verticalGradient(listOf(paper, Color.Transparent))),
        )
        // And fades out above the toolbar the same way, rather than stopping at a hard edge.
        if (!keyboardUp && !board) Box(
            Modifier.align(Alignment.BottomCenter).navigationBarsPadding().padding(bottom = pageBottom).fillMaxWidth().height(14.dp)
                .background(Brush.verticalGradient(listOf(Color.Transparent, paper))),
        )
        // A floating toolbar under the thumb, like the tabs on the other screens; the note ends just above it.
        AnimatedVisibility(
            visible = !keyboardUp,
            enter = slideInVertically(motion.defaultSpatialSpec()) { it } + fadeIn(motion.defaultEffectsSpec()),
            exit = slideOutVertically(motion.fastSpatialSpec()) { it } + fadeOut(motion.fastEffectsSpec()),
            modifier = Modifier.align(Alignment.BottomCenter),
        ) {
            Surface(
                shape = CircleShape,
                color = MaterialTheme.colorScheme.surfaceContainerHigh,
                shadowElevation = 6.dp,
                modifier = Modifier
                    .navigationBarsPadding()
                    .padding(start = 16.dp, end = 16.dp, bottom = TOOLBAR_BOTTOM)
                    .fillMaxWidth()
                    .height(TOOLBAR_HEIGHT),
            ) {
                Row(Modifier.padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    IconButton(onClick = ::flushAndLeave) { Icon(Icons.AutoMirrored.Outlined.ArrowBack, "Back") }
                    // The note's name, then where it lives and how its saving is going.
                    val sp = shownPath
                    val name = sp?.substringAfterLast('/')?.removeSuffix(".md")?.removeSuffix(".excalidraw") ?: "New note"
                    val where = (sp?.substringBeforeLast('/', "") ?: ed.folder).substringAfterLast('/').ifEmpty { "Notes" }
                    val saveError = status == DELETED_ELSEWHERE || status.startsWith("Offline") || status.startsWith("Can't")
                    val toolbarStatus = ed.toolbarStatus(status, saveError)
                    Column(Modifier.weight(1f).padding(start = 4.dp)) {
                        Text(name, style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.Bold), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(
                            listOf(where, toolbarStatus).filter { it.isNotEmpty() }.joinToString(" · "),
                            style = MaterialTheme.typography.labelSmall,
                            color = if (saveError || toolbarStatus == CONFLICT_STATUS) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    IconButton(enabled = !ed.deletedLiveNote, onClick = {
                        haptics.toggle(!pinned)
                        scope.launch { setMeta(pin = !pinned) }
                    }) {
                        Icon(
                            if (pinned) Icons.Filled.PushPin else Icons.Outlined.PushPin,
                            if (pinned) "Unpin" else "Pin",
                            tint = if (pinned) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    FilledTonalIconButton(enabled = !ed.deletedLiveNote, onClick = { haptics.tick(); menu = true }) { Icon(Icons.Outlined.MoreVert, "More") }
                }
            }
        }
        SnackbarHost(
            snackbar,
            Modifier.align(Alignment.BottomCenter).navigationBarsPadding().imePadding()
                .padding(bottom = if (keyboardUp) 56.dp else TOOLBAR_BOTTOM + TOOLBAR_HEIGHT + 8.dp),
        )
      }
    }

    val writeErrataNote = LocalErrataNote.current
    if (menu && !ed.deletedLiveNote) {
        NoteActionsSheet(
            board = board,
            color = color,
            saved = ed.path != null,
            archived = ed.path?.startsWith("Archive/", ignoreCase = true) == true,
            onColor = { c ->
                haptics.confirm()
                menu = false
                scope.launch { if (c == null) setMeta(clearColor = true) else setMeta(newColor = c) }
            },
            onAction = { a ->
                menu = false
                when (a) {
                    NoteAction.Image -> picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                    NoteAction.Template -> templating = TemplateAsk.Menu
                    // Saved first, so the link shows what's on screen.
                    NoteAction.Share -> { haptics.tick(); flush { sharing = true } }
                    NoteAction.History -> history = true
                    NoteAction.GoTo -> onSwitch()
                    NoteAction.Move -> moving = true
                    NoteAction.Rename -> renaming = true
                    NoteAction.Duplicate -> { haptics.confirm(); duplicate() }
                    NoteAction.Archive -> { haptics.confirm(); archive() }
                    NoteAction.Errata -> { haptics.tick(); writeErrataNote() }
                    NoteAction.Delete -> { haptics.reject(); trash() }
                }
            },
            onDismiss = { menu = false },
        )
    }

    DisposableEffect(Unit) {
        onDispose {
            // The server ended the session, which takes this screen down without anyone leaving the note.
            if (vm.loggedOut.value) if (web != null) flush() else saveInBackground()
            ed.closed = true
            if (ed.flushing == 0) web?.let(::destroyPage) ?: closeLive()
        }
    }

    templating?.let { ask ->
        // /template is waiting on an answer; anything but a template is null, so it stops waiting.
        fun answer(text: String?) {
            templating = null
            if (ask == TemplateAsk.Slash) js("window.sink.template(${JsonPrimitive(text)})")
            else if (text != null) js("window.sink.insert(${JsonPrimitive(text)})")
        }
        TemplatePickerSheet(
            templatesIn(vm.state.value.notes),
            onPick = { p ->
                templating = null
                scope.launch {
                    val title = ed.path?.substringAfterLast('/')?.removeSuffix(".md").orEmpty()
                    val (text, error) = vm.templateText(p, title, inline = true)
                    answer(text)
                    error?.let { snackbar.showSnackbar(it) }
                }
            },
            onDismiss = { answer(null) },
        )
    }

    /**
     * Saves, then moves the note to [dest] (a full path ending in .md). The editor keeps going on the moved file.
     * Mirrors web/src/notes.js; the server refuses to overwrite, so a taken name is a 409.
     */
    fun relocate(dest: String, taken: String, done: String) {
        scope.launch {
            saveJob?.cancel()
            save()
            val from = ed.path ?: return@launch snackbar.showSnackbar("Write something first").let { }
            if (dest == from) return@launch
            // Queued under the old name, they'd come back as a conflict copy.
            store.blocked(from)?.let { return@launch snackbar.showSnackbar(it).let { } }
            runCatching { api()!!.moveNote(from, dest) }
                .onSuccess {
                    store.note(from)?.let { store.saveNote(it.copy(path = dest)) }
                    store.forget(from)
                    vm.renameOpened(from, dest)
                    ed.path = dest
                    ed.folder = dest.substringBeforeLast('/', "")
                    shownPath = dest
                    vm.refresh()
                    snackbar.showSnackbar(done)
                }
                .onFailure {
                    snackbar.showSnackbar(
                        when {
                            it is ApiException && it.code == 409 -> taken
                            it is ApiException -> it.message ?: "Couldn't move"
                            else -> "You're offline. Moving needs the server."
                        },
                    )
                }
        }
    }

    if (moving) {
        val current = ed.path ?: ed.folder
        val here = ed.path?.substringBeforeLast('/', "") ?: ed.folder
        FolderPickerSheet(
            title = "Move to folder",
            folders = vm.state.value.folders,
            current = here,
            onPick = { parent ->
                moving = false
                val name = current.substringAfterLast('/')
                relocate(listOf(parent, name).filter { it.isNotEmpty() }.joinToString("/"), "A note with that name is already there", "Moved")
            },
            onNewFolder = { p ->
                val (made, error) = vm.createFolderAt(p)
                error?.let { snackbar.showSnackbar(it) }
                made
            },
            onDismiss = { moving = false },
        )
    }

    if (sharing) {
        val p = ed.path
        if (p == null) sharing = false
        else ShareDialog(api = ::api, path = p, title = p.substringAfterLast('/').removeSuffix(".md"), onDismiss = { sharing = false })
    }

    if (history) {
        val p = ed.path
        if (p == null) history = false
        else VersionHistorySheet(api = ::api, path = p, onRestore = ::restore, onDismiss = { history = false })
    }

    if (renaming) {
        val p = ed.path
        NameDialog(
            title = if (board) "Rename board" else "Rename note",
            initial = p?.substringAfterLast('/')?.removeSuffix(ext).orEmpty(),
            confirm = "Rename",
            onConfirm = { name ->
                renaming = false
                if (p == null) return@NameDialog
                val parent = p.substringBeforeLast('/', "")
                relocate(listOf(parent, "$name$ext").filter { it.isNotEmpty() }.joinToString("/"), "A note with that name already exists", "Renamed")
            },
            onDismiss = { renaming = false },
        )
    }
}

/**
 * The bar above the keyboard: headings, todos, lists and marks a tap away (the editor page does the edit, see
 * editor.js format), scrolling sideways. Undo, redo and closing the keyboard stay put at the end, always in reach.
 */
@Composable
private fun FormatBar(onFormat: (String) -> Unit, onImage: () -> Unit, onDone: () -> Unit) {
    val tools: List<Pair<String, @Composable () -> Unit>> = listOf(
        Pair("heading") { Icon(Icons.Outlined.Title, "Heading (again for smaller)") },
        Pair("task") { Icon(Icons.Outlined.CheckBox, "Todo") },
        Pair("bullet") { Icon(Icons.AutoMirrored.Outlined.FormatListBulleted, "Bulleted list") },
        Pair("numbered") { Icon(Icons.Outlined.FormatListNumbered, "Numbered list") },
        Pair("bold") { Icon(Icons.Outlined.FormatBold, "Bold") },
        Pair("italic") { Icon(Icons.Outlined.FormatItalic, "Italic") },
        Pair("strike") { Icon(Icons.Outlined.StrikethroughS, "Strikethrough") },
        Pair("link") { Icon(Icons.Outlined.Link, "Link to a note") },
        Pair("quote") { Icon(Icons.Outlined.FormatQuote, "Quote") },
        Pair("code") { Icon(Icons.Outlined.Code, "Code") },
        Pair("outdent") { Icon(Icons.AutoMirrored.Outlined.FormatIndentDecrease, "Outdent") },
        Pair("indent") { Icon(Icons.AutoMirrored.Outlined.FormatIndentIncrease, "Indent") },
    )
    Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp)) {
        Row(Modifier.fillMaxWidth().height(52.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
                for ((kind, content) in tools.take(4)) IconButton(onClick = { onFormat(kind) }) { content() }
                IconButton(onClick = onImage) { Icon(Icons.Outlined.AddPhotoAlternate, "Add image") }
                for ((kind, content) in tools.drop(4)) IconButton(onClick = { onFormat(kind) }) { content() }
            }
            VerticalDivider(Modifier.height(28.dp).padding(horizontal = 2.dp))
            IconButton(onClick = { onFormat("undo") }) { Icon(Icons.AutoMirrored.Outlined.Undo, "Undo") }
            IconButton(onClick = { onFormat("redo") }) { Icon(Icons.AutoMirrored.Outlined.Redo, "Redo") }
            IconButton(onClick = onDone) { Icon(Icons.Outlined.KeyboardHide, "Hide keyboard") }
        }
    }
}

private enum class NoteAction { Image, Template, Share, History, GoTo, Move, Rename, Duplicate, Archive, Errata, Delete }

/**
 * The note's options in a sheet, bottom up where the thumb is: its colour, then the common actions as big tiles,
 * then the rest as a list with Delete last. [saved] is false for a new note not yet written (no share or history).
 * A [board] has no colour, images, templates or share link, as on the web.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun NoteActionsSheet(board: Boolean, color: String?, saved: Boolean, archived: Boolean, onColor: (String?) -> Unit, onAction: (NoteAction) -> Unit, onDismiss: () -> Unit) {
    val haptics = rememberHaptics()
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(bottom = 12.dp)) {
            if (!board) LazyRow(
                contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 20.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.padding(bottom = 16.dp),
            ) {
                item { Swatch(null, color == null) { onColor(null) } }
                items(NOTE_COLORS.size) { i -> Swatch(NOTE_COLORS[i], color == NOTE_COLORS[i]) { onColor(NOTE_COLORS[i]) } }
            }
            val tiles = listOfNotNull(
                if (!board) Triple(NoteAction.Image, Icons.Outlined.AddPhotoAlternate, "Image") else null,
                if (!board) Triple(NoteAction.Template, Icons.Outlined.ContentCopy, "Template") else null,
                if (saved && !board) Triple(NoteAction.Share, Icons.Outlined.Share, "Share") else null,
                if (saved) Triple(NoteAction.History, Icons.Outlined.History, "History") else null,
            )
            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((action, icon, label) in tiles) {
                    Column(
                        Modifier
                            .weight(1f)
                            .clip(RoundedCornerShape(20.dp))
                            .background(MaterialTheme.colorScheme.secondaryContainer)
                            .clickable { haptics.tick(); onAction(action) }
                            .padding(vertical = 14.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Icon(icon, null, tint = MaterialTheme.colorScheme.onSecondaryContainer)
                        Text(label, style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSecondaryContainer)
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
            @Composable
            fun Item(action: NoteAction, icon: ImageVector, label: String, danger: Boolean = false) = Row(
                Modifier.fillMaxWidth().clickable { onAction(action) }.padding(horizontal = 24.dp, vertical = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                val error = MaterialTheme.colorScheme.error
                Icon(icon, null, tint = if (danger) error else MaterialTheme.colorScheme.onSurfaceVariant)
                Text(label, style = MaterialTheme.typography.bodyLarge, color = if (danger) error else MaterialTheme.colorScheme.onSurface)
            }
            Item(NoteAction.GoTo, Icons.Outlined.Search, "Go to note")
            Item(NoteAction.Move, Icons.AutoMirrored.Outlined.DriveFileMove, "Move to folder")
            Item(NoteAction.Rename, Icons.Outlined.DriveFileRenameOutline, "Rename")
            if (saved) Item(NoteAction.Duplicate, Icons.Outlined.ContentCopy, "Make a copy")
            if (saved) Item(NoteAction.Archive, if (archived) Icons.Outlined.Unarchive else Icons.Outlined.Archive, if (archived) "Unarchive" else "Archive")
            if (Errata.isEnabled(LocalContext.current)) Item(NoteAction.Errata, Icons.Outlined.BugReport, "Note about Sink")
            Item(NoteAction.Delete, Icons.Outlined.Delete, "Delete", danger = true)
        }
    }
}

@Composable
fun Swatch(name: String?, selected: Boolean, onClick: () -> Unit) {
    val ring = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant
    Box(
        Modifier
            .size(34.dp)
            .clip(CircleShape)
            .background(if (name == null) Color.Transparent else noteTint(name, MaterialTheme.colorScheme.surfaceContainerLow, 0.55f))
            .border(2.dp, ring, CircleShape)
            .selectable(selected, role = Role.RadioButton, onClick = onClick)
            .semantics { contentDescription = name ?: "No colour" },
        Alignment.Center,
    ) {
        if (name == null) Icon(Icons.Outlined.FormatColorReset, null, Modifier.size(18.dp))
    }
}

/** Name, type and bytes of a picked image. */
private fun readPicked(context: Context, uri: Uri): Triple<String, String, ByteArray> {
    val resolver = context.contentResolver
    val mime = resolver.getType(uri) ?: "image/jpeg"
    val ext = mime.substringAfter('/').replace("jpeg", "jpg")
    val bytes = resolver.openInputStream(uri)!!.use { it.readBytes() }
    return Triple("Photo ${System.currentTimeMillis() / 1000}.$ext", mime, bytes)
}

/**
 * The bundled editor page (copied from web/dist by Gradle), served from a fake https origin so it runs as a normal
 * page. `https://sink.attachment/<name>` images come from the server with our token, cached on disk.
 */
@SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
private fun editorWebView(context: Context, vm: NotesViewModel, bridge: Bridge, onRendererGone: (WebView) -> Unit): NoteWebView {
    val assets = WebViewAssetLoader.Builder()
        .addPathHandler("/", WebViewAssetLoader.PathHandler { path ->
            runCatching {
                val mime = when {
                    path.endsWith(".js") -> "text/javascript"
                    path.endsWith(".css") -> "text/css"
                    path.endsWith(".html") -> "text/html"
                    path.endsWith(".woff2") -> "font/woff2"
                    else -> "application/octet-stream"
                }
                WebResourceResponse(mime, "utf-8", context.assets.open("web/$path"))
            }.getOrNull()
        })
        .build()
    val cache = File(context.cacheDir, "attachments").apply { mkdirs() }

    return NoteWebView(context).apply {
        setBackgroundColor(AndroidColor.TRANSPARENT)
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        addJavascriptInterface(bridge, "SinkBridge")
        webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val url = request.url
                if (url.host == "sink.attachment") return attachment(url.path.orEmpty().trimStart('/'))
                if (url.host == "sink.server") return pluginFile(url.encodedPath.orEmpty() + (url.encodedQuery?.let { "?$it" } ?: ""))
                return assets.shouldInterceptRequest(url)
            }

            /** A plugin's script or styles (or one of its GET routes), from the server with our token. */
            private fun pluginFile(pathAndQuery: String): WebResourceResponse {
                val res = runCatching { kotlinx.coroutines.runBlocking { vm.api() }?.pluginFile(pathAndQuery) }.getOrNull()
                // Module scripts from this "other origin" need CORS, or the page won't run them.
                val headers = mapOf("Access-Control-Allow-Origin" to "*", "Cache-Control" to "no-cache")
                if (res == null) return WebResourceResponse("text/plain", "utf-8", 404, "Not Found", headers, ByteArrayInputStream(ByteArray(0)))
                val (code, type, bytes) = res
                return WebResourceResponse(type.substringBefore(';'), "utf-8", code, if (code in 200..299) "OK" else "Error", headers, ByteArrayInputStream(bytes))
            }

            private fun attachment(ref: String): WebResourceResponse {
                val (image, type) = kotlinx.coroutines.runBlocking { vm.api() }.cachedAttachment(cache, ref)
                    ?.let { (file, type) -> runCatching { file.inputStream() }.getOrNull()?.to(type) }
                    ?: return WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))
                // Boards fetch() images (to hand Excalidraw data URLs), which needs CORS from this "other origin".
                return WebResourceResponse(type, null, 200, "OK", mapOf("Access-Control-Allow-Origin" to "*"), image)
            }

            // The page never navigates; links go through the bridge.
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

            // True: we handle it (by dropping this WebView), rather than the system killing the app.
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                onRendererGone(view)
                return true
            }
        }
        loadUrl(EDITOR_URL)
    }
}
