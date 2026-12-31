package nz.joshp.sink.ui

import android.app.Activity
import androidx.compose.runtime.staticCompositionLocalOf
import io.github.ingoau.errata.Errata
import org.json.JSONObject
import java.io.File

/**
 * Errata (https://github.com/ingoau/errata): developer notes about Sink itself, sent to the Errata server whose
 * connection code you paste in. Off until switched on in Settings → Developer, as on the web (web/src/errata.js).
 */

/** Opens the form for the screen that's showing. Does nothing while Errata is off. */
val LocalErrataNote = staticCompositionLocalOf<() -> Unit> { {} }

/** Which kind of screen a navigation [route] is, without its arguments: they name the note. */
internal fun errataScreen(route: String?): String = route?.substringBefore('?') ?: "login"

/**
 * Everyone in the Errata project sees the note's screen, so that only says which kind it was. [path], the note that was
 * open, goes in a file the sender can remove, private unless they share it.
 */
fun writeErrataNote(activity: Activity, route: String?, path: String?) {
    if (!Errata.isEnabled(activity)) return
    val screen = errataScreen(route)
    val details = runCatching {
        File(activity.cacheDir, "errata").apply { mkdirs() }.resolve("route.json").apply {
            writeText(JSONObject().put("screen", screen).put("path", path).toString(2))
        }
    }.getOrNull()
    Errata.open(activity, attachments = listOfNotNull(details), screen = screen)
}
