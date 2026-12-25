package nz.joshp.sink.reminders

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant
import java.time.LocalDateTime

class TodoRemindersTest {
    @Test
    fun theSoonestRemindersAreSetFirstAndNotTooMany() {
        val due = dueReminders((1..1_000).associate { "$it" to 2_000L - it }, waiting = emptySet(), now = 10) { it }
        assertEquals((1_000L..1_399L).toList(), due.values.toList())
    }

    @Test
    fun aReminderMissedWhileThePhoneWasOffIsStillSet() {
        val todos = mapOf("missed" to 5L, "shown" to 5L, "next" to 20L)
        assertEquals(setOf("missed", "next"), dueReminders(todos, waiting = setOf("missed", "ticked"), now = 10) { it }.keys)
    }

    @Test
    fun readsTheServersClockOffTheReminder() {
        val at = Instant.parse("2026-11-02T05:00:00Z").toEpochMilli() // 18:00 in Auckland, whatever the phone's zone
        assertEquals(LocalDateTime.parse("2026-11-02T18:05"), serverNow("- [ ] Call (@2026-11-02 18:00)", at, at + 5 * 60_000))
        assertEquals(LocalDateTime.parse("2026-11-02T09:00"), serverNow("- [ ] Rent 📅 2026-11-02", at, at))
        assertEquals(LocalDateTime.parse("2026-11-02T09:00"), serverNow("- [ ] Rent ⏳ 2026-11-02", at, at))
        assertNull(serverNow("- [ ] Rent", at, at))
    }
}
