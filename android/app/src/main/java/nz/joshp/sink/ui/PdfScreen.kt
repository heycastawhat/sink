package nz.joshp.sink.ui

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import android.widget.Toast
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.PictureAsPdf
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LoadingIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.math.roundToInt

/**
 * A PDF filed in a folder, page by page, drawn by Android's own PdfRenderer (no library, no Play services). "Open in"
 * hands it to another app for annotating or printing.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
fun PdfScreen(vm: NotesViewModel, path: String, onBack: () -> Unit) {
    val context = LocalContext.current
    val file by produceState<Result<File>?>(null, path) { value = vm.pdfFile(path) }
    Column(
        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceContainerLowest).statusBarsPadding(),
    ) {
        ScreenTitle(
            path.substringAfterLast('/').removeSuffix(".pdf").removeSuffix(".PDF"),
            sub = path.substringBeforeLast('/', "").ifEmpty { null },
            onBack = onBack,
        ) {
            file?.getOrNull()?.let { f -> IconButton(onClick = { openElsewhere(context, f) }) { Icon(Icons.AutoMirrored.Outlined.OpenInNew, "Open in another app") } }
        }
        val f = file
        when {
            f == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { LoadingIndicator() }
            f.isFailure -> EmptyState("Can't open this PDF", f.exceptionOrNull()?.message.orEmpty(), Icons.Outlined.CloudOff)
            else -> Pages(f.getOrThrow())
        }
    }
}

@OptIn(ExperimentalMaterial3ExpressiveApi::class)
@Composable
private fun Pages(file: File) {
    val renderer = remember(file) { runCatching { PdfRenderer(ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)) }.getOrNull() }
    // PdfRenderer allows one open page at a time, so every use (sizes, drawing, closing) holds its lock.
    DisposableEffect(renderer) { onDispose { renderer?.let { synchronized(it) { it.close() } } } }
    if (renderer == null) return EmptyState("Can't read this PDF", "It may be damaged or need a password. Try opening it in another app.", Icons.Outlined.PictureAsPdf)
    // Off the main thread: a book has thousands. Locked a page at a time, so leaving meanwhile doesn't wait for them all.
    val sizes = produceState<List<Float>?>(null, renderer) {
        value = withContext(Dispatchers.IO) {
            val pages = synchronized(renderer) { runCatching { renderer.pageCount }.getOrDefault(0) }
            // A damaged page throws when opened. It stays blank, at the size of an A4 one, and the rest still show.
            List(pages) { i ->
                ensureActive()
                synchronized(renderer) { runCatching { renderer.openPage(i).use { it.width.toFloat() / it.height } } }.getOrDefault(0.707f)
            }
        }
    }.value ?: return Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { LoadingIndicator() }
    BoxWithConstraints(Modifier.fillMaxSize().navigationBarsPadding().padding(horizontal = 12.dp).clipToBounds()) {
        val width = constraints.maxWidth.coerceAtLeast(1)
        val list = rememberLazyListState()
        var zoom by remember(renderer, width) { mutableStateOf(PdfZoom()) }

        fun transform(focus: Offset, factor: Float, drag: Offset) {
            val next = zoom.transform(width.toFloat(), focus.x, factor, drag.x)
            // Anchor the page under the fingers, even when the pinch starts on the second visible page.
            if (next.scale != zoom.scale || drag.y != 0f) {
                val item = list.layoutInfo.visibleItemsInfo.lastOrNull { it.offset <= focus.y }
                if (item != null && item.size > 0) {
                    val fraction = (focus.y - item.offset) / item.size
                    val height = width * next.scale / sizes[item.index]
                    list.requestScrollToItem(item.index, (fraction * height - focus.y - drag.y).roundToInt())
                }
            }
            zoom = next
        }

        val pageWidth = (width * zoom.scale).roundToInt()
        // Scale the existing bitmaps during a pinch. Redraw sharply once the fingers settle,
        // so even pages newly scrolled into view don't start a render for every gesture event.
        val renderWidth by produceState(width, renderer, width, pageWidth) {
            delay(150)
            value = pageWidth
        }
        LazyColumn(
            state = list,
            contentPadding = PaddingValues(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
            modifier = Modifier.fillMaxSize()
                .pointerInput(renderer, width) {
                    awaitEachGesture {
                        awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                        var pinching = false
                        do {
                            // Intercept a pinch before the list starts scrolling. Leave ordinary vertical
                            // drags and flings to the list, while following their horizontal component.
                            val event = awaitPointerEvent(PointerEventPass.Initial)
                            if (event.changes.count { it.pressed } >= 2) pinching = true
                            val drag = event.calculatePan()
                            if (pinching) {
                                val focus = event.calculateCentroid(useCurrent = false)
                                if (focus != Offset.Unspecified) transform(focus, event.calculateZoom(), drag)
                                event.changes.forEach { it.consume() }
                            } else if (zoom.scale > 1f && drag.x != 0f) {
                                zoom = zoom.transform(width.toFloat(), 0f, 1f, drag.x)
                            }
                        } while (event.changes.any { it.pressed })
                    }
                }
                .pointerInput(renderer, width) {
                    detectTapGestures(onDoubleTap = { focus ->
                        transform(focus, if (zoom.scale > 1f) 1f / zoom.scale else 2f, Offset.Zero)
                    })
                }
                // Measure at the zoomed width so the list knows the real page heights and scroll limits.
                .layout { measurable, bounds ->
                    val pages = measurable.measure(bounds.copy(minWidth = pageWidth, maxWidth = pageWidth))
                    layout(width, pages.height) { pages.place(-zoom.pan.roundToInt(), 0) }
                },
        ) {
            items(sizes.size) { i ->
                val target = pdfRenderWidth(renderWidth, sizes[i])
                val page by produceState<ImageBitmap?>(null, renderer, i, target) {
                    value = withContext(Dispatchers.IO) { render(renderer, i, target) } ?: value
                }
                Box(
                    Modifier.fillMaxWidth().aspectRatio(sizes[i]).clip(RoundedCornerShape(4.dp)).background(Color.White),
                ) {
                    page?.let { Image(it, "Page ${i + 1}", Modifier.fillMaxSize(), contentScale = ContentScale.FillBounds) }
                }
            }
        }
    }
}

/** Page [i] at [width] pixels across; null once the screen has closed the file. */
private fun render(renderer: PdfRenderer, i: Int, width: Int): ImageBitmap? = runCatching {
    synchronized(renderer) {
        renderer.openPage(i).use { page ->
            val bitmap = Bitmap.createBitmap(width, (width.toLong() * page.height / page.width).coerceIn(1L, 4096L).toInt(), Bitmap.Config.ARGB_8888)
            bitmap.eraseColor(android.graphics.Color.WHITE)
            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
            bitmap.asImageBitmap()
        }
    }
}.getOrNull()

private fun openElsewhere(context: Context, file: File) {
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.files", file)
    val view = Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/pdf").addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    try {
        context.startActivity(Intent.createChooser(view, null))
    } catch (_: ActivityNotFoundException) {
        Toast.makeText(context, "No app here opens PDFs", Toast.LENGTH_SHORT).show()
    }
}
