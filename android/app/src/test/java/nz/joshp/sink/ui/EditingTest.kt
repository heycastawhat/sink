package nz.joshp.sink.ui

import nz.joshp.sink.data.LiveHandoff
import nz.joshp.sink.data.LiveState
import nz.joshp.sink.data.Note
import nz.joshp.sink.data.NoteMeta
import nz.joshp.sink.data.NoteStore
import nz.joshp.sink.data.PendingEdit
import nz.joshp.sink.data.QueuedSave
import nz.joshp.sink.data.SaveResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class EditingTest {
    @get:Rule val files = TemporaryFolder()

    @Test fun `a new note the worker made is never left queued to be made again`() {
        for (typed in listOf("New note", "New note and more")) {
            val store = NoteStore(files.newFolder())
            val editing = Editing(null, "draft:1", "").apply {
                loaded = true
                current = "New note"
                queued = pendingEdit()
            }
            store.saveNote(Note("New note.md", hash = "h1", content = "New note"))
            store.rememberCreated("draft:1", "New note.md")

            // Leaving, before the screen has heard of the file.
            editing.current = typed
            editing.pendingEdit()?.let(store::putPending)
            assertTrue(editing.adoptCreated(store))

            assertEquals(null, store.pending("draft:1"))
            assertEquals(typed.takeIf { it != "New note" }, store.pending("New note.md")?.text)
            assertEquals("h1", editing.hash)
        }
    }

    private val path = "Scratch.md"
    private val edit = PendingEdit(path, path, baseHash = "before", text = "Offline edit")
    private val ack = QueuedSave.Saved(edit, path, "after-sync")
    private val remote = Note(path, "Scratch", "remote", "PWA edit")

    private fun offlineEditor(currentText: String) = Editing(path, "draft", "").apply {
        loaded = true
        hash = edit.baseHash
        saved = "Original text"
        current = currentText
        queued = edit
    }

    @Test
    fun retiringLiveAttachesTheSnapshotOnlyToTheSamePathAndBaseHash() {
        val snapshot = LiveHandoff("room", "dXBkYXRl")
        val editor = offlineEditor(edit.text)
        editor.retireLive(path, checkNotNull(edit.baseHash), snapshot)
        val pending = checkNotNull(editor.pendingEdit())
        assertEquals(snapshot, pending.live)

        val reopened = offlineEditor(edit.text + " again").apply { queued = pending }
        assertEquals(snapshot, reopened.pendingEdit()?.live)
        reopened.hash = "new revision"
        assertNull(reopened.pendingEdit()?.live)

        editor.path = "Other.md"
        assertNull(editor.pendingEdit()?.live)
    }

    @Test
    fun anUnconfirmedLiveFlushFallsBackEvenWhileTheSocketLooksConnected() {
        val editor = offlineEditor(edit.text).apply {
            liveMode = true
            queued = null
        }
        val flush = LiveState(connected = true, bound = true, pending = true)

        assertTrue(editor.needsLiveFallback(flush))
        assertEquals(edit.copy(at = 0), editor.pendingEdit()?.copy(at = 0))
        assertFalse(editor.needsLiveFallback(flush.copy(pending = false)))

        editor.liveMode = false
        assertFalse(editor.needsLiveFallback(flush))
    }

    @Test
    fun successfulWorkerSaveUnblocksTheNextRemoteEdit() {
        val editor = offlineEditor(edit.text)
        assertTrue(editor.dirty)
        assertFalse(editor.acceptRemote(remote, edit.baseHash))

        assertTrue(editor.acknowledge(ack))
        assertEquals("after-sync", editor.hash)
        assertEquals(edit.text, editor.saved)
        assertEquals(edit.text, editor.current)
        assertNull(editor.queued)
        assertFalse(editor.dirty)

        assertTrue(editor.acceptRemote(remote, ack.hash))
        assertEquals(remote.content, editor.current)
        assertEquals(remote.hash, editor.hash)
        assertFalse(editor.dirty)
    }

    @Test
    fun workerSaveAdvancesTheBaseWithoutClobberingNewerTyping() {
        val editor = offlineEditor("Offline edit plus new typing")

        assertTrue(editor.acknowledge(ack))
        assertEquals(ack.hash, editor.hash)
        assertEquals(edit.text, editor.saved)
        assertTrue(editor.dirty)
        assertFalse(editor.acceptRemote(remote, ack.hash))
        assertEquals("Offline edit plus new typing", editor.current)
    }

    @Test
    fun deletedEditorDoesNotAdoptOrSaveOverAReplacementAtItsPath() {
        val editor = offlineEditor("Original text").apply {
            queued = null
            deletedLiveNote = true
        }
        assertFalse(editor.acceptRemote(remote, edit.baseHash))
        assertNull(editor.pendingEdit())

        editor.current = "Kept typing after deletion"
        assertTrue(editor.pendingEdit()!!.conflictCopy)
        val copy = NoteMeta("Scratch (conflict).md", "Scratch (conflict)", hash = "copy")
        editor.adoptConflict(SaveResult.Conflict(null, copy, editor.current))
        assertEquals(copy.path, editor.path)
        assertFalse(editor.deletedLiveNote)
        assertFalse(editor.dirty)
    }

    @Test
    fun foregroundSaveWaitingBehindWorkerRebuildsItsEditWithTheAcknowledgedHash() {
        val editor = offlineEditor("Offline edit plus new typing")
        val waiting = editor.pendingEdit()!!
        assertEquals(edit.baseHash, waiting.baseHash)

        val result = ack.beforeWrite(waiting, editor.queued) as SaveResult.Acknowledged
        assertTrue(editor.acknowledge(result.outcome))

        val next = editor.pendingEdit()!!
        assertEquals(ack.hash, next.baseHash)
        assertEquals(waiting.text, next.text)
        assertNull(ack.beforeWrite(next, editor.queued))
    }

    @Test
    fun workerSaveOnlyAcknowledgesTheExactQueuedEditOnTheSameBaseAndPath() {
        val waiting = offlineEditor("New typing").pendingEdit()!!
        assertNull(ack.beforeWrite(waiting, edit.copy(at = edit.at + 1)))
        assertNull(ack.beforeWrite(waiting.copy(baseHash = remote.hash), edit))
        assertNull(ack.beforeWrite(waiting.copy(path = "Other.md"), edit))
    }

    @Test
    fun undoingAQueuedEditSendsTheTextItWentBackTo() {
        val editor = offlineEditor("Original text")
        assertFalse(editor.dirty)
        val undone = editor.pendingEdit()!!
        assertEquals("Original text", undone.text)
        assertEquals(edit.baseHash, undone.baseHash)

        editor.queued = undone
        assertNull(editor.pendingEdit())
    }

    @Test
    fun aSaveAfterTheEditWasKeptSendsThatSameEdit() {
        val editor = offlineEditor("Typed").apply { queued = null }
        val kept = editor.pendingEdit()!!.copy(at = 7)
        editor.kept = kept
        assertEquals(kept, editor.pendingEdit())
        editor.current = "Typed more"
        assertEquals("Typed more", editor.pendingEdit()!!.text)
    }

    @Test
    fun aDeadPageLeavesOnlyWhatItsLiveSocketDidNotTake() {
        val editor = offlineEditor("Typed offline").apply { queued = null; liveMode = true }
        val offline = LiveState(connected = false, bound = true, pending = true)
        assertTrue(editor.unsentLive(offline))
        assertTrue(editor.unsentLive(offline.copy(connected = true, bound = false)))
        assertFalse(editor.unsentLive(offline.copy(connected = true)))
        assertFalse(editor.unsentLive(offline.copy(pending = false)))
    }

    @Test
    fun aNoteMovedElsewhereIsSavedWhereItWent() {
        val editor = offlineEditor("Typed").apply { queued = null }
        assertFalse(editor.follow("Other.md", "Archive/Other.md"))
        assertTrue(editor.follow(path, "Archive/$path"))
        assertEquals("Archive/$path", editor.pendingEdit()!!.path)
        assertEquals("Archive", editor.folder)
        assertFalse(offlineEditor("Typed").follow(path, "Archive/$path"))
        val moved = edit.copy(key = "Archive/$path", path = "Archive/$path")
        val queued = offlineEditor("Typed")
        assertTrue(queued.follow(path, "Archive/$path", moved))
        assertEquals(moved, queued.queued)
    }

    @Test fun `an open note goes on where a save found it`() {
        val moved = offlineEditor("Offline edit and more")
        assertTrue(moved.acknowledge(QueuedSave.Saved(edit, "Work/Scratch.md", "after-sync")))
        assertEquals("Work/Scratch.md", moved.path)
        assertEquals("after-sync", moved.pendingEdit()?.baseHash)
        assertEquals("Work/Scratch.md", moved.pendingEdit()?.key)

        val conflicted = offlineEditor(edit.text)
        conflicted.adoptConflict(SaveResult.Conflict(remote.copy(path = "Work/Scratch.md"), NoteMeta("Copy.md", "Copy", hash = "c"), edit.text))
        assertEquals("Work/Scratch.md", conflicted.path)
    }
}
