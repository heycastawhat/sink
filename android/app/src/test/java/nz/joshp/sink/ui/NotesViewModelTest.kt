package nz.joshp.sink.ui

import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.cancel
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment

@RunWith(RobolectricTestRunner::class)
class NotesViewModelTest {
    @Test fun `starts without crashing`() {
        // A coroutine's exception goes to the thread's handler, not out of the constructor: on a phone, that's the crash.
        var crash: Throwable? = null
        val thread = Thread.currentThread()
        val before = thread.uncaughtExceptionHandler
        thread.setUncaughtExceptionHandler { _, e -> crash = e }
        try {
            NotesViewModel(RuntimeEnvironment.getApplication()).viewModelScope.cancel()
        } finally {
            thread.uncaughtExceptionHandler = before
        }
        crash?.let { throw AssertionError("NotesViewModel crashed as it started", it) }
    }
}
