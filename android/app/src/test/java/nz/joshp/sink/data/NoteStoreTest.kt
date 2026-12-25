package nz.joshp.sink.data

import okio.ByteString.Companion.encodeUtf8
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import kotlin.concurrent.thread

class NoteStoreTest {
    @get:Rule val files = TemporaryFolder()

    @Test fun `offline reopen uses the cached live revision and keeps note metadata`() {
        val store = NoteStore(files.root)
        val original = Note("Scratch.md", "Scratch", "old-hash", "Before", mtime = 42, pinned = true, color = "blue")
        store.saveNote(original)
        val text = "Edited online"
        val hash = text.encodeUtf8().sha256().hex()

        store.saveLiveRevision(original.path, hash, original.content)
        assertEquals(original, NoteStore(files.root).note(original.path))

        store.saveLiveRevision(original.path, hash, text)
        assertEquals(original.copy(hash = hash, content = text), NoteStore(files.root).note(original.path))
    }

    @Test fun `a failed live cache write keeps the previous revision readable`() {
        val store = NoteStore(files.root)
        val original = Note("Scratch.md", hash = "old-hash", content = "Before")
        store.saveNote(original)
        val temporaryName = original.path.encodeUtf8().sha1().hex() + ".tmp"
        val temporaryFile = File(files.root, "notes/content/$temporaryName")
        assertTrue(temporaryFile.mkdir())

        val text = "Saved online"
        store.saveLiveRevision(original.path, text.encodeUtf8().sha256().hex(), text)

        assertEquals(original, NoteStore(files.root).note(original.path))
    }

    private fun edit(key: String) = PendingEdit(key, "Note.md", baseHash = "h", text = key)

    @Test fun `another account never sees or sends the last one's edits, which wait for it`() {
        val ann = NoteStore(files.root).switchTo("ann")
        ann.putPending(edit("from ann"))
        ann.saveNote(Note("Ann.md", hash = "h", content = "Private"))

        val ben = ann.switchTo("ben")
        assertEquals(emptyList<PendingEdit>(), ben.allPending())
        assertEquals(null, ben.note("Ann.md"))
        ben.putPending(edit("from ben"))

        val again = ben.switchTo("ann")
        assertEquals(listOf("from ann"), again.allPending().map { it.key })
        assertEquals("Private", again.note("Ann.md")?.content)
        assertEquals(listOf("from ben"), again.switchTo("ben").allPending().map { it.key })
    }

    @Test fun `the same subject on two servers is two accounts`() {
        val home = NoteStore(files.root).switchTo("home\nann")
        home.putPending(edit("at home"))
        val work = home.switchTo("work\nann")
        assertEquals(emptyList<PendingEdit>(), work.allPending())
        work.putPending(edit("at work"))
        assertEquals(listOf("at home"), work.switchTo("home\nann").allPending().map { it.key })
        assertEquals(listOf("at work"), NoteStore(files.root).switchTo("work\nann").allPending().map { it.key })
    }

    @Test fun `notes recorded by subject alone go to that subject once its server has an id`() {
        val store = NoteStore(files.root).switchTo("ann")
        store.putPending(edit("mine"))
        assertEquals(listOf("mine"), store.switchTo("home\nann").allPending().map { it.key })
        assertEquals("home\nann", NoteStore(files.root).account())
        // Another subject's stay set aside, by subject alone too.
        val ben = NoteStore(files.newFolder()).switchTo("ben").also { it.putPending(edit("from ben")) }.switchTo("home\nann")
        assertEquals(emptyList<PendingEdit>(), ben.allPending())
        assertEquals(listOf("from ben"), ben.switchTo("home\nben").allPending().map { it.key })
    }

    @Test fun `signing back in to the same account keeps its edits`() {
        val store = NoteStore(files.root).switchTo("ann")
        store.putPending(edit("mine"))
        assertEquals(listOf("mine"), store.switchTo("ann").allPending().map { it.key })
    }

    @Test fun `notes from before accounts were recorded are kept`() {
        NoteStore(files.root).putPending(edit("old"))
        val store = NoteStore(files.root).switchTo("ann")
        assertEquals(listOf("old"), store.allPending().map { it.key })
        assertEquals("ann", store.account())
    }

    @Test fun `a switch cut short halfway is finished by the next sign-in, however often it happens`() {
        NoteStore(files.root).switchTo("ann").run { putPending(edit("from ann")); switchTo("ben") }
        repeat(2) {
            File(files.root, "notes/account").delete()
            val ann = NoteStore(files.root).switchTo("ann")
            assertEquals(listOf("from ann"), ann.allPending().map { it.key })
            ann.switchTo("ben")
        }
    }

    @Test fun `a finished save leaves text kept since, but not a new note's`() {
        val store = NoteStore(files.root)
        val sent = edit("Note.md").copy(text = "first", at = 1)
        val newer = sent.copy(text = "first and more", at = 2)
        store.putPending(newer)
        store.clearSaved(sent)
        assertEquals(newer, store.pending("Note.md"))
        store.clearSaved(newer)
        assertEquals(null, store.pending("Note.md"))

        // Sent again under the draft's id, it would make a second note.
        store.putPending(newer.copy(key = "draft:1", path = null))
        store.clearSaved(sent.copy(key = "draft:1", path = null))
        assertEquals(null, store.pending("draft:1"))
    }

    @Test fun `an edit counts as waiting once it has had time to be sent`() {
        val store = NoteStore(files.root)
        store.putPending(edit("Note.md"))
        assertEquals(0, store.pendingCount())
        assertEquals(1, store.pendingCount(System.currentTimeMillis() + 5_000))
    }

    @Test fun `an image still being cached for one view isn't read half written by another`() {
        val bytes = ByteArray(64 * 1024 * 1024)
        val api: Api? = Api(Session("http://127.0.0.1:1", "t"))
        val writer = thread { api.cachedAttachment(files.root, "Photo.jpg") { "image/jpeg" to bytes } }
        val seen = mutableListOf<Pair<Long, String>>()
        while (writer.isAlive) (null as Api?).cachedAttachment(files.root, "Photo.jpg")?.let { seen += it.first.length() to it.second }
        writer.join()
        assertEquals(emptyList<Pair<Long, String>>(), seen.filter { it != bytes.size.toLong() to "image/jpeg" })
    }

    @Test fun `a note renamed elsewhere keeps its unsent edit and its offline copy`() {
        val store = NoteStore(files.root)
        val edit = PendingEdit("Old/A.md", "Old/A.md", baseHash = "h", text = "Typed", at = 1, conflictCopy = true)
        store.saveNote(Note("Old/A.md", hash = "h", content = "Text"))
        store.putPending(edit)
        store.follow("Old/A.md", "New/A.md")
        assertEquals(listOf(edit.copy(key = "New/A.md", path = "New/A.md", conflictCopy = false)), store.allPending())
        assertEquals("Text", store.note("New/A.md")?.content)
        assertNull(store.note("Old/A.md"))
    }
}
