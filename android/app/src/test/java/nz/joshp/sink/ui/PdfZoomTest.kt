package nz.joshp.sink.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PdfZoomTest {
    @Test
    fun pinchKeepsTheDocumentPointUnderTheMovingFingers() {
        val before = PdfZoom(scale = 2f, pan = 240f)
        val after = before.transform(width = 600f, focusX = 120f, factor = 1.5f, dragX = 30f)
        assertEquals(3f, after.scale, 0.001f)
        assertEquals((before.pan + 120f) / before.scale, (after.pan + 150f) / after.scale, 0.001f)
    }

    @Test
    fun panStopsAtBothEdgesAndFitWidthClearsIt() {
        val zoomed = PdfZoom().transform(400f, 200f, 2f, 0f)
        assertEquals(PdfZoom(2f, 200f), zoomed)
        assertEquals(PdfZoom(2f, 0f), zoomed.transform(400f, 200f, 1f, 500f))
        val right = zoomed.transform(400f, 200f, 1f, -500f)
        assertEquals(PdfZoom(2f, 400f), right)
        assertEquals(PdfZoom(), right.transform(400f, 300f, 0.1f, -50f))
    }

    @Test
    fun pinchUsesTheActualScaleChangeAtTheZoomLimit() {
        val result = PdfZoom(4f, 200f).transform(400f, 100f, 2f, 0f)
        assertEquals(PdfZoom(5f, 275f), result)
        assertEquals(result, result.transform(400f, 100f, 1.2f, 0f))
    }

    @Test
    fun renderSizePreservesNormalPagesAndBoundsLargeBitmaps() {
        assertEquals(1080, pdfRenderWidth(1080, 0.75f))
        for (aspect in listOf(0.1f, 0.75f, 1f, 2f, 12f)) {
            val width = pdfRenderWidth(12000, aspect)
            val height = (width / aspect).toInt()
            assertTrue(width in 1..4096)
            assertTrue(height in 1..4096)
            assertTrue(width.toLong() * height <= 4_000_000)
        }
    }
}
