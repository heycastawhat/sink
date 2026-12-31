package nz.joshp.sink.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class ErrataNoteTest {
    @Test fun `a note's screen doesn't say which note it was`() {
        assertEquals("note", errataScreen("note?path={path}&line={line}"))
        assertEquals("note", errataScreen("note?path=Secret%20plans.md"))
        assertEquals("todos", errataScreen("todos"))
        assertEquals("login", errataScreen(null))
    }
}
