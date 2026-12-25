package nz.joshp.sink.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CardSampleTest {
    @Test
    fun `photos are scaled to about card width`() {
        assertEquals(1, cardSample(800, 600))
        assertEquals(4, cardSample(4000, 3000))
    }

    @Test
    fun `a long screenshot stays small enough to draw`() {
        val sample = cardSample(1080, 25_000)
        assertTrue(1080L / sample * (25_000 / sample) * 4 <= 16_000_000)
    }
}
