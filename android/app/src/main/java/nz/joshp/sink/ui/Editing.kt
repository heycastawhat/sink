package nz.joshp.sink.ui

import nz.joshp.sink.data.LiveHandoff
import nz.joshp.sink.data.LiveState
import nz.joshp.sink.data.MetaChange
import nz.joshp.sink.data.Note
import nz.joshp.sink.data.NoteStore
import nz.joshp.sink.data.PendingEdit
import nz.joshp.sink.data.QueuedSave
import nz.joshp.sink.data.SaveResult

internal const val CONFLICT_STATUS = "Conflict"

/** What the note screen tracks between saves. Not Compose state: the WebView owns the text. */
internal class Editing(var path: String?, val draftKey: String, var folder: String) {
    var hash: String? = null
    /** Text as last confirmed on the server (or loaded). */
    var saved: String = ""
    /** Latest text from the editor. */
    var current: String = ""
    var queued: PendingEdit? = null
    /** The edit last put in the store before sending it. */
    var kept: PendingEdit? = null
    var loaded = false
    private var followsConflictCopy = false
    /** The page is editing live (web/src/live.js) and syncs every edit itself: nothing here saves it. */
    var liveMode = false
    var deletedLiveNote = false
    /** A pin or colour change waiting to sync. */
    var pendingMeta: MetaChange? = null
    private var retiredLive: Triple<String, String, LiveHandoff>? = null
    val key get() = path ?: draftKey
    val dirty get() = loaded && current != saved
    /** Flushes still reading the page, and whether the screen has gone: the page is destroyed after the last. */
    var flushing = 0
    var closed = false
    /** Keys this screen has in [Leaving], to let go of if its page dies before answering. */
    val leaving = mutableListOf<String>()

    fun needsLiveFallback(state: LiveState): Boolean = liveMode && state.pending

    /** Typed text that only the page had, now that the page is gone. What a live socket took reaches the server itself. */
    fun unsentLive(state: LiveState): Boolean = liveMode && state.pending && !(state.connected && state.bound)

    fun pendingEdit(): PendingEdit? {
        // Back at the saved text (undone) with an edit still queued: that has to go too, or the queued one brings it back.
        if (!loaded || (current == saved && (queued?.text ?: current) == current) || (path == null && current.isBlank())) return null
        val live = retiredLive?.takeIf { it.first == path && it.second == hash }?.third
            ?: queued?.takeIf { it.path == path && it.baseHash == hash }?.live
        val edit = PendingEdit(key, path, folder, hash, current, conflictCopy = deletedLiveNote, live = live)
        return listOfNotNull(queued, kept).firstOrNull {
            it == edit.copy(folder = if (path == null) folder else it.folder, at = it.at)
        } ?: edit.copy(at = System.currentTimeMillis())
    }

    fun retireLive(path: String, baseHash: String, snapshot: LiveHandoff) {
        retiredLive = Triple(path, baseHash, snapshot)
    }

    /** A new note queued offline that the sync worker has since created: carry on in that file, not a second one. */
    fun adoptCreated(store: NoteStore): Boolean {
        val n = store.created(key)?.let(store::note) ?: return false
        path = n.path
        hash = n.hash
        if (n.content == queued?.text) saved = n.content
        queued = null
        // Leaving may have kept the text under the draft's id again since, which the worker would make another note of.
        kept = pendingEdit()?.also(store::putPending)
        store.clearPending(draftKey)
        return true
    }

    /** The note is at [to] now. Not with an edit still queued for the old path: [moved] is that edit, once it's queued for [to]. */
    fun follow(from: String, to: String, moved: PendingEdit? = null): Boolean {
        if (path != from || (queued != null && moved == null)) return false
        if (queued != null) queued = moved
        rename(from, to)
        return true
    }

    private fun rename(from: String, to: String) {
        path = to
        retiredLive = retiredLive?.let { if (it.first == from) it.copy(first = to) else it }
        folder = to.substringBeforeLast('/', "")
    }

    /** A save, or its conflict, was at [to]: the note had been moved there. */
    fun movedTo(to: String) {
        val from = path ?: return
        if (from == to) return
        rename(from, to)
        deletedLiveNote = false
    }

    fun matchesConflict(outcome: QueuedSave.Conflict): Boolean =
        loaded && outcome.matches(queued, key, hash)

    fun toolbarStatus(status: String, isError: Boolean): String = when {
        !followsConflictCopy -> status
        isError && status != CONFLICT_STATUS -> "$CONFLICT_STATUS · $status"
        else -> CONFLICT_STATUS
    }

    /** Follow the copy if it has newer local edits; otherwise continue on the original. */
    fun adoptConflict(result: SaveResult.Conflict) {
        queued = null
        val theirs = result.theirs
        val copy = result.copy
        if (copy != null && (theirs == null || current != result.savedText)) {
            followsConflictCopy = true
            path = copy.path
            deletedLiveNote = false
            hash = copy.hash
            saved = result.savedText
        } else if (theirs != null) {
            movedTo(theirs.path)
            hash = theirs.hash
            saved = theirs.content
            if (copy != null) current = theirs.content
        }
    }

    fun acknowledge(saved: QueuedSave.Saved): Boolean {
        val edit = saved.edit
        if (!loaded || (path != saved.path && (path == null || path != edit.path)) || !saved.matches(queued, key, hash)) return false
        movedTo(saved.path)
        hash = saved.hash
        this.saved = edit.text
        queued = null
        return true
    }

    fun acceptRemote(note: Note, requestedHash: String?): Boolean {
        if (!loaded || dirty || deletedLiveNote || path != note.path || hash != requestedHash || note.hash == hash) return false
        hash = note.hash
        saved = note.content
        current = note.content
        return true
    }
}
