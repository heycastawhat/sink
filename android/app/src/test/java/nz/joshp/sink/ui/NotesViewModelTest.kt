package nz.joshp.sink.ui

import android.app.Application
import android.content.Context
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.cancel
import nz.joshp.sink.SinkApp
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import org.robolectric.util.ReflectionHelpers.ClassParameter

@RunWith(RobolectricTestRunner::class)
@Config(application = Application::class, sdk = [36])
class NotesViewModelTest {
    /** Attached but not started: its onCreate needs WorkManager, whose content provider Robolectric doesn't run. */
    private fun app() = SinkApp().also {
        val context = ClassParameter.from(Context::class.java, RuntimeEnvironment.getApplication())
        ReflectionHelpers.callInstanceMethod<Unit>(it, "attachBaseContext", context)
    }

    @Test fun `starts without crashing`() {
        // A coroutine's exception goes to the thread's handler, not out of the constructor: on a phone, that's the crash.
        var crash: Throwable? = null
        val thread = Thread.currentThread()
        val before = thread.uncaughtExceptionHandler
        thread.setUncaughtExceptionHandler { _, e -> crash = e }
        try {
            NotesViewModel(app()).viewModelScope.cancel()
        } finally {
            thread.uncaughtExceptionHandler = before
        }
        crash?.let { throw AssertionError("NotesViewModel crashed as it started", it) }
    }
}
