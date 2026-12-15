package nz.joshp.sink.ui

import kotlin.math.sqrt

/** Horizontal scroll in screen pixels. The lazy list handles the vertical axis. */
internal data class PdfZoom(val scale: Float = 1f, val pan: Float = 0f) {
    fun transform(width: Float, focusX: Float, factor: Float, dragX: Float): PdfZoom {
        val next = (scale * factor).coerceIn(1f, 5f)
        val scroll = (pan + focusX) * (next / scale) - focusX - dragX
        return PdfZoom(next, scroll.coerceIn(0f, width * (next - 1f)))
    }
}

/** A full page at 5× can otherwise take hundreds of MB, even when only a sliver is visible. */
internal fun pdfRenderWidth(width: Int, aspect: Float): Int = minOf(
    width, 4096, (4096 * aspect).toInt(), sqrt(4_000_000.0 * aspect).toInt(),
).coerceAtLeast(1)
