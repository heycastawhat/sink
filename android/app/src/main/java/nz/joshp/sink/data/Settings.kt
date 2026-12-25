package nz.joshp.sink.data

import android.content.Context
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import nz.joshp.sink.reminders.TodoReminders

private val Context.dataStore by preferencesDataStore("settings")

data class Session(val serverUrl: String, val token: String)

class Settings(private val context: Context) {
    private val tokenStore = TokenStore(context)
    private object Keys {
        val server = stringPreferencesKey("server_url")
        val token = stringPreferencesKey("token")

        /** The token isn't in DataStore, so changing it must change something here or [session] never re-emits. */
        val sessionRevision = longPreferencesKey("session_revision")
        val dynamicColor = booleanPreferencesKey("dynamic_color")
        val themeMode = stringPreferencesKey("theme_mode")
        val hideFoldered = booleanPreferencesKey("hide_foldered")
        val pendingServer = stringPreferencesKey("pending_server")
        val pendingVerifier = stringPreferencesKey("pending_verifier")
        val updateCheckedAt = longPreferencesKey("update_checked_at")
        val skippedVersion = stringPreferencesKey("skipped_version")
    }

    val session: Flow<Session?> = context.dataStore.data.map { p ->
        val server = p[Keys.server]
        // Read the legacy preference once as a migration fallback. New writes never put tokens in DataStore.
        val token = runCatching { tokenStore.get() }.getOrNull()
            ?: p[Keys.token]?.also { runCatching { tokenStore.put(it) } }
        if (server != null && token != null) Session(server, token) else null
    }

    val lastServerUrl: Flow<String?> = context.dataStore.data.map { it[Keys.server] }

    val dynamicColor: Flow<Boolean> = context.dataStore.data.map { it[Keys.dynamicColor] ?: false }

    /** "auto" follows the system; "light" / "dark" pin it. */
    val themeMode: Flow<String> = context.dataStore.data.map { it[Keys.themeMode] ?: "auto" }

    suspend fun setThemeMode(mode: String) {
        context.dataStore.edit { it[Keys.themeMode] = mode }
    }

    suspend fun session(): Session? = session.first()

    suspend fun saveSession(serverUrl: String, token: String) {
        // Before the token is there to use, so nothing sends one account's queued edits as another.
        Api(Session(serverUrl, token)).account()?.let { NoteSaver.switchAccount(context, it) }
        tokenStore.put(token)
        context.dataStore.edit {
            it[Keys.server] = serverUrl
            it.remove(Keys.token)
            it.remove(Keys.pendingServer)
            it.remove(Keys.pendingVerifier)
            it[Keys.sessionRevision] = (it[Keys.sessionRevision] ?: 0L) + 1
        }
    }

    /** Survives the app being killed while the browser is open for sign-in. */
    suspend fun savePendingLogin(serverUrl: String, verifier: String) {
        context.dataStore.edit {
            it[Keys.pendingServer] = serverUrl
            it[Keys.pendingVerifier] = verifier
            it[Keys.server] = serverUrl
        }
    }

    suspend fun takePendingLogin(): Pair<String, String>? {
        var result: Pair<String, String>? = null
        context.dataStore.edit {
            val server = it[Keys.pendingServer]
            val verifier = it[Keys.pendingVerifier]
            if (server != null && verifier != null) result = server to verifier
            it.remove(Keys.pendingServer)
            it.remove(Keys.pendingVerifier)
        }
        return result
    }

    suspend fun clearToken() {
        // The legacy copy first, or a session read meanwhile could migrate it back in.
        context.dataStore.edit { it.remove(Keys.token) }
        tokenStore.clear()
        TodoReminders.clear(context)
        // Last: it takes down the signed-in screen, and with it a caller there.
        context.dataStore.edit { it[Keys.sessionRevision] = (it[Keys.sessionRevision] ?: 0L) + 1 }
    }

    /** Drops the plaintext token older versions kept, once the encrypted copy is known to read back. */
    suspend fun migrateToken() {
        val old = context.dataStore.data.first()[Keys.token] ?: return
        val moved = runCatching { (tokenStore.get() ?: old.also(tokenStore::put)) == tokenStore.get() }.getOrDefault(false)
        if (moved) context.dataStore.edit { it.remove(Keys.token) }
    }

    /** Home shows only notes that aren't in a folder; the rest are reached through their folders. */
    val hideFoldered: Flow<Boolean> = context.dataStore.data.map { it[Keys.hideFoldered] ?: false }

    suspend fun setHideFoldered(on: Boolean) {
        context.dataStore.edit { it[Keys.hideFoldered] = on }
    }

    suspend fun setDynamicColor(on: Boolean) {
        context.dataStore.edit { it[Keys.dynamicColor] = on }
    }

    /** When the app last asked GitHub for a newer release, so it asks at most once a day. */
    suspend fun updateCheckedAt(): Long = context.dataStore.data.first()[Keys.updateCheckedAt] ?: 0

    suspend fun setUpdateCheckedAt(at: Long) {
        context.dataStore.edit { it[Keys.updateCheckedAt] = at }
    }

    /** A release the user chose to skip: not offered again (a newer one still is). */
    suspend fun skippedVersion(): String? = context.dataStore.data.first()[Keys.skippedVersion]

    suspend fun skipVersion(version: String) {
        context.dataStore.edit { it[Keys.skippedVersion] = version }
    }
}
