package nz.joshp.sink.reminders

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import nz.joshp.sink.R
import nz.joshp.sink.data.Api
import nz.joshp.sink.data.ApiException
import nz.joshp.sink.data.Settings
import nz.joshp.sink.data.Todo
import nz.joshp.sink.data.json
import nz.joshp.sink.data.todos
import nz.joshp.sink.data.toggleTodo
import nz.joshp.sink.data.editTodo
import nz.joshp.sink.data.reminderTime
import java.time.Duration
import java.time.LocalDateTime
import java.util.Locale
import nz.joshp.sink.ui.MainActivity

private val REMINDER_DAY = Regex("""\(@(\d{4}-\d{2}-\d{2})""")
private val DUE_DAY = Regex("""📅\uFE0F?\s*(\d{4}-\d{2}-\d{2})""")
private val SCHEDULED_DAY = Regex("""⏳\uFE0F?\s*(\d{4}-\d{2}-\d{2})""")

/**
 * The server's wall clock now, which its times are in (the phone may be in another zone): what the line says, plus the
 * time since the moment the server said that was.
 */
internal fun serverNow(raw: String, remindAt: Long, now: Long): LocalDateTime? = runCatching {
    val day = (REMINDER_DAY.find(raw) ?: DUE_DAY.find(raw) ?: SCHEDULED_DAY.find(raw))!!.groupValues[1]
    LocalDateTime.parse("${day}T${reminderTime(raw) ?: "09:00"}").plus(Duration.ofMillis(now - remindAt))
}.getOrNull()

/**
 * Alarms that should be set: those to come, and those due that haven't gone off ([waiting]), because Android is
 * running late or the phone was off. One already past when first seen isn't news. Soonest first, and only as many as
 * leave room under the 500 alarms Android allows an app; a later sync sets the rest.
 */
internal fun <T> dueReminders(todos: Map<String, T>, waiting: Set<String>, now: Long, at: (T) -> Long): Map<String, T> =
    todos.filter { (id, t) -> at(t) > now || id in waiting }.entries.sortedBy { at(it.value) }.take(MAX_REMINDERS).associate { it.key to it.value }

internal const val MAX_REMINDERS = 400
private const val MAX_IDLE = 50

/**
 * Alarms for todos with a due date or reminder time (`📅 2026-11-02`, `(@2026-11-02 18:00)`). The server works out
 * `remind_at`; the phone schedules it. Synced with the other reminders, so ticking a todo anywhere cancels it.
 */
object TodoReminders {
    private const val PREFS = "todo_reminders"
    /** Alarms set that haven't gone off. ("scheduled", from older versions, also held ones that had.) */
    private const val WAITING = "waiting"
    private const val WINDOW_MS = 5 * 60 * 1000L
    /** The todos those alarms are for, to set them again without a network. */
    private const val SYNCED = "synced"

    private fun id(t: Todo) = t.key.hashCode()

    private fun fireIntent(context: Context, t: Todo, action: String): PendingIntent =
        PendingIntent.getBroadcast(
            context,
            id(t),
            Intent(context, TodoReminderReceiver::class.java)
                .setAction(action)
                .putExtra(TodoReminderReceiver.EXTRA_PATH, t.path)
                .putExtra(TodoReminderReceiver.EXTRA_LINE, t.line)
                .putExtra(TodoReminderReceiver.EXTRA_RAW, t.raw)
                .putExtra(TodoReminderReceiver.EXTRA_TEXT, t.text)
                .putExtra(TodoReminderReceiver.EXTRA_NOTE, t.noteTitle)
                .putExtra(TodoReminderReceiver.EXTRA_AT, t.remindAt ?: 0L),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

    /** Schedules every future reminder and cancels the ones that went away (ticked, deleted, re-dated). */
    suspend fun sync(context: Context, api: Api) {
        val todos = api.todos("open").todos
        // Signed out while waiting: these aren't this phone's reminders any more.
        if (Settings(context).session()?.token != api.token) return
        schedule(context, todos)
    }

    /** Puts the alarms back after a reboot or an update, from what was last synced: there may be no network for a while. */
    fun restore(context: Context) {
        val synced = prefs(context).getString(SYNCED, null) ?: return
        runCatching { json.decodeFromString<List<Todo>>(synced) }.onSuccess { schedule(context, it) }
    }

    private fun schedule(context: Context, todos: List<Todo>) {
        val am = context.getSystemService(AlarmManager::class.java)
        synchronized(this) {
            val before = waiting(context)
            val due = dueReminders(todos.filter { it.remindAt != null }.associateBy { "${id(it)}" }, before, System.currentTimeMillis()) { it.remindAt!! }
            // First, so the new ones fit under Android's limit. ("scheduled" is what older versions set.)
            for (gone in before + prefs(context).getStringSet("scheduled", emptySet())!! - due.keys) cancel(context, am, gone)
            due.values.forEachIndexed { i, t ->
                am.setWindow(AlarmManager.RTC_WAKEUP, t.remindAt!!, WINDOW_MS, fireIntent(context, t, TodoReminderReceiver.ACTION_FIRE))
                // Doze holds that one back, and lets this one through, which can be late otherwise. The first to go off
                // shows the reminder (see [alarm]).
                if (i < MAX_IDLE) am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, t.remindAt!!, fireIntent(context, t, TodoReminderReceiver.ACTION_FIRE_IDLE))
            }
            setWaiting(context, due.keys)
            prefs(context).edit().remove("scheduled").putString(SYNCED, json.encodeToString(due.values.toList())).apply()
        }
    }

    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private fun waiting(context: Context): Set<String> = prefs(context).getStringSet(WAITING, emptySet())!!
    private fun setWaiting(context: Context, ids: Set<String>) = prefs(context).edit().putStringSet(WAITING, ids).apply()

    /** An alarm went off: shown once, even if a sync set it again as it did. */
    internal fun alarm(context: Context, intent: Intent) {
        val path = intent.getStringExtra(TodoReminderReceiver.EXTRA_PATH) ?: return
        val raw = intent.getStringExtra(TodoReminderReceiver.EXTRA_RAW) ?: return
        val id = "${id(Todo(path, 0, raw, "", "open"))}"
        synchronized(this) {
            val waiting = waiting(context)
            // Until the first sync, an alarm set by an older version is one this list doesn't know.
            if (id !in waiting) { if (prefs(context).contains(WAITING)) return }
            else setWaiting(context, waiting - id)
        }
        fire(context, intent)
    }

    private fun cancel(context: Context, am: AlarmManager, scheduled: String) {
        val id = scheduled.toIntOrNull() ?: return
        for (action in listOf(TodoReminderReceiver.ACTION_FIRE, TodoReminderReceiver.ACTION_FIRE_IDLE)) PendingIntent.getBroadcast(
            context,
            id,
            Intent(context, TodoReminderReceiver::class.java).setAction(action),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_NO_CREATE,
        )?.let { am.cancel(it); it.cancel() }
    }

    /** Signed out: no more of that account's todos on this phone's screen. */
    fun clear(context: Context) {
        val am = context.getSystemService(AlarmManager::class.java)
        synchronized(this) {
            for (id in waiting(context)) cancel(context, am, id)
            setWaiting(context, emptySet())
            prefs(context).edit().remove(SYNCED).apply()
        }
        NotificationManagerCompat.from(context).cancelAll()
    }

    fun fire(context: Context, intent: Intent) {
        if (!Reminders.canNotify(context)) return
        val path = intent.getStringExtra(TodoReminderReceiver.EXTRA_PATH) ?: return
        val line = intent.getIntExtra(TodoReminderReceiver.EXTRA_LINE, 0)
        val text = intent.getStringExtra(TodoReminderReceiver.EXTRA_TEXT) ?: "Todo"
        val id = (path + intent.getStringExtra(TodoReminderReceiver.EXTRA_RAW)).hashCode()
        val open = PendingIntent.getActivity(
            context,
            id,
            Intent(context, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                .putExtra(MainActivity.EXTRA_OPEN_NOTE, path)
                .putExtra(MainActivity.EXTRA_OPEN_LINE, line),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val done = PendingIntent.getBroadcast(
            context,
            id + 1,
            Intent(intent).setClass(context, TodoReminderReceiver::class.java).setAction(TodoReminderReceiver.ACTION_DONE),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        // Snoozing rewrites the todo's date and reminder in the note, so every device agrees on when it's next due.
        fun snooze(until: String, request: Int) = PendingIntent.getBroadcast(
            context,
            id + request,
            Intent(intent).setClass(context, TodoReminderReceiver::class.java)
                .setAction(TodoReminderReceiver.ACTION_SNOOZE)
                .putExtra(TodoReminderReceiver.EXTRA_UNTIL, until),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val n = NotificationCompat.Builder(context, Reminders.CHANNEL_DUE)
            .setSmallIcon(R.drawable.ic_tile)
            .setContentTitle(text)
            .setContentText(intent.getStringExtra(TodoReminderReceiver.EXTRA_NOTE)?.let { "In $it" } ?: "Todo")
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(open)
            .setAutoCancel(true)
            .addAction(0, "Done", done)
            .addAction(0, "1 hour", snooze(TodoReminderReceiver.UNTIL_HOUR, 2))
            .addAction(0, "Tomorrow", snooze(TodoReminderReceiver.UNTIL_TOMORROW, 3))
            .build()
        NotificationManagerCompat.from(context).notify(id, n)
    }
}

class TodoReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            ACTION_FIRE, ACTION_FIRE_IDLE -> TodoReminders.alarm(context, intent)
            ACTION_SNOOZE -> {
                val path = intent.getStringExtra(EXTRA_PATH) ?: return
                val raw = intent.getStringExtra(EXTRA_RAW) ?: return
                NotificationManagerCompat.from(context).cancel((path + raw).hashCode())
                // In an hour: that day and time. Tomorrow: same reminder time (or the 9am default) a day later.
                val firedFor = intent.getLongExtra(EXTRA_AT, 0L)
                val clock = (if (firedFor > 0) serverNow(raw, firedFor, System.currentTimeMillis()) else null) ?: LocalDateTime.now()
                val (due, time) = if (intent.getStringExtra(EXTRA_UNTIL) == UNTIL_HOUR) {
                    val at = clock.plusHours(1)
                    at.toLocalDate().toString() to "%02d:%02d".format(Locale.ROOT, at.hour, at.minute)
                } else {
                    clock.toLocalDate().plusDays(1).toString() to reminderTime(raw)
                }
                val pending = goAsync()
                CoroutineScope(Dispatchers.IO).launch {
                    try {
                        val api = Settings(context).session()?.let(::Api) ?: return@launch
                        val todo = Todo(path, intent.getIntExtra(EXTRA_LINE, 0), raw, intent.getStringExtra(EXTRA_TEXT) ?: "", "open")
                        runCatching { api.editTodo(todo, setDate = true, due = due, time = time) }.onFailure { putBack(context, intent, it) }
                        ReminderSync.now(context)
                    } finally {
                        pending.finish()
                    }
                }
            }
            ACTION_DONE -> {
                val path = intent.getStringExtra(EXTRA_PATH) ?: return
                val raw = intent.getStringExtra(EXTRA_RAW) ?: return
                NotificationManagerCompat.from(context).cancel((path + raw).hashCode())
                val pending = goAsync()
                CoroutineScope(Dispatchers.IO).launch {
                    try {
                        val api = Settings(context).session()?.let(::Api) ?: return@launch
                        val todo = Todo(path, intent.getIntExtra(EXTRA_LINE, 0), raw, intent.getStringExtra(EXTRA_TEXT) ?: "", "open")
                        runCatching { api.toggleTodo(todo, true) }.onFailure { putBack(context, intent, it) }
                    } finally {
                        pending.finish()
                    }
                }
            }
        }
    }

    /** It didn't save, so show the reminder again. Not if the todo has changed or gone: this one is out of date. */
    private fun putBack(context: Context, intent: Intent, e: Throwable) {
        if ((e as? ApiException)?.code !in setOf(404, 409)) TodoReminders.fire(context, intent)
    }

    companion object {
        const val ACTION_FIRE = "nz.joshp.sink.todo.FIRE"
        const val ACTION_FIRE_IDLE = "nz.joshp.sink.todo.FIRE_IDLE"
        const val ACTION_DONE = "nz.joshp.sink.todo.DONE"
        const val ACTION_SNOOZE = "nz.joshp.sink.todo.SNOOZE"
        const val EXTRA_UNTIL = "until"
        const val UNTIL_HOUR = "hour"
        const val UNTIL_TOMORROW = "tomorrow"
        const val EXTRA_PATH = "path"
        const val EXTRA_LINE = "line"
        const val EXTRA_RAW = "raw"
        const val EXTRA_TEXT = "text"
        const val EXTRA_NOTE = "note"
        const val EXTRA_AT = "at"
    }
}
