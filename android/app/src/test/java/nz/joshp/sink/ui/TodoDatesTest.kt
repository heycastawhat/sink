package nz.joshp.sink.ui

import nz.joshp.sink.data.reminderTime
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class TodoDatesTest {
    @Test
    fun aDateTheCalendarLacksIsShownAsWritten() {
        assertEquals("2026-02-30", dayLabel("2026-02-30", "2026-02-28"))
        assertEquals("tomorrow", dayLabel("2026-03-01", "2026-02-28"))
    }

    @Test
    fun anImpossibleReminderTimeIsNone() {
        assertNull(reminderTime("- [ ] Call (@2026-11-02 25:00)"))
        assertEquals("09:05", reminderTime("- [ ] Call (@2026-11-02 9:05)"))
    }
}
