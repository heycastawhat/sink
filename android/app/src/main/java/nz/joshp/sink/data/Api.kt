package nz.joshp.sink.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.IOException
import java.util.concurrent.TimeUnit

@Serializable
private data class LoginResponse(val token: String? = null, val error: String? = null)

@Serializable
private data class ErrorResponse(val error: String? = null)

@Serializable
private data class MovedResponse(@SerialName("moved_to") val movedTo: String? = null)

@Serializable
private data class MeResponse(val subject: String? = null, val server: String? = null)

/** A non-2xx reply; [body] is the raw response (a 409 on a note save carries the current note). */
class ApiException(val code: Int, message: String, val body: String? = null) : IOException(message) {
    /** Where the note went, if there's none at the path asked for because it was moved (an older server doesn't say). */
    internal val movedTo: String?
        get() = body?.let { runCatching { json.decodeFromString<MovedResponse>(it).movedTo }.getOrNull() }
}

/** [send] with [path], or with where the note is now if it was moved. */
internal suspend fun <T> following(path: String, send: suspend (String) -> T): T = try {
    send(path)
} catch (e: ApiException) {
    send(e.movedTo ?: throw e)
}

val json = Json { ignoreUnknownKeys = true; explicitNulls = false }

object Http {
    val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(120, TimeUnit.SECONDS)
        .build()
}

/** Normalises what people type: adds https:// (or http:// for LAN IPs), strips trailing slash. */
fun normalizeServerUrl(input: String): String {
    var url = input.trim().trimEnd('/')
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
        val lan = Regex("""^(localhost|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|[\w-]+\.local)""").containsMatchIn(url)
        url = (if (lan) "http://" else "https://") + url
    }
    return url
}

class Api(private val session: Session) {
    internal val base = session.serverUrl
    internal val token = session.token

    fun absolute(path: String) = base + path

    internal fun request(path: String) = Request.Builder()
        .url(base + path)
        .header("Authorization", "Bearer ${session.token}")

    internal suspend fun <T> call(req: Request, parse: (String) -> T): T = withContext(Dispatchers.IO) {
        Http.client.newCall(req).execute().use { res ->
            val body = res.body.string()
            if (!res.isSuccessful) {
                // Sink says so in JSON. A proxy's own 404, while the server behind it restarts, isn't about the note.
                if (res.code == 404 && runCatching { json.parseToJsonElement(body) is JsonObject }.getOrDefault(false).not()) {
                    throw IOException("Can't reach the server")
                }
                val msg = runCatching { json.decodeFromString<ErrorResponse>(body).error }.getOrNull()
                throw ApiException(res.code, msg ?: "HTTP ${res.code}", body)
            }
            parse(body)
        }
    }

    internal fun jsonBody(obj: JsonObject) = obj.toString().toRequestBody("application/json".toMediaType())

    suspend fun logout() = call(request("/api/auth/logout").post(ByteArray(0).toRequestBody()).build()) { }

    /**
     * Whose token this is, as "server\nsubject": two servers can share a sign-in provider. Only the subject from a server
     * without an id, and null from one too old to say.
     */
    suspend fun account(): String? = call(request("/api/auth/me").build()) {
        val me = json.decodeFromString<MeResponse>(it)
        if (me.server != null && me.subject != null) "${me.server}\n${me.subject}" else me.subject
    }

    /** Whether a save can carry the live document it was typed in. The server has said who it is for as long as it could. */
    internal suspend fun takesLive(): Boolean = call(request("/api/auth/me").build()) { json.decodeFromString<MeResponse>(it).server != null }

    companion object {
        /** Swaps the one-time code from a QR code shown on a signed-in browser for a device token. */
        suspend fun exchangeQr(serverUrl: String, code: String, device: String): String =
            login("$serverUrl/api/auth/qr/exchange", buildJsonObject {
                put("code", code)
                put("device", device)
            })

        /** Swaps the one-time code from the sign-in redirect (plus our PKCE verifier) for a device token. */
        suspend fun exchange(serverUrl: String, code: String, verifier: String): String =
            login("$serverUrl/api/auth/oidc/exchange", buildJsonObject {
                put("code", code)
                put("verifier", verifier)
            })

        private suspend fun login(url: String, body: JsonObject): String = withContext(Dispatchers.IO) {
            val req = Request.Builder().url(url).post(body.toString().toRequestBody("application/json".toMediaType())).build()
            Http.client.newCall(req).execute().use { res ->
                val parsed = runCatching { json.decodeFromString<LoginResponse>(res.body.string()) }.getOrNull()
                if (!res.isSuccessful || parsed?.token == null) {
                    throw ApiException(res.code, parsed?.error ?: "HTTP ${res.code}")
                }
                parsed.token
            }
        }
    }
}
