package nz.joshp.sink.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import okhttp3.Request

/** A newer Sink release, with its signed APK. */
data class Update(val version: String, val apkUrl: String, val pageUrl: String)

@Serializable
private data class Release(
    @SerialName("tag_name") val tag: String,
    @SerialName("html_url") val page: String,
    val draft: Boolean = false,
    val prerelease: Boolean = false,
    val assets: List<Asset> = emptyList(),
)

@Serializable
private data class Asset(val name: String, @SerialName("browser_download_url") val url: String)

/**
 * The APK is sideloaded, so nothing else tells people a new one is out: ask for the latest release (the Android
 * workflow attaches sink-<version>.apk to each one) and compare it with this build.
 *
 * Sink's releases are moving from GitHub to Shed (SHED-CI.md), so this asks both and takes the newer one: phones
 * keep getting GitHub's releases until Shed's start, and follow Shed's after, with no build in between that only
 * knows one of them.
 */
object Updates {
    const val REPO = "heycastawhat/sink"
    const val DAY_MS = 24 * 60 * 60 * 1000L

    const val GITHUB_LATEST = "https://api.github.com/repos/$REPO/releases/latest"

    /**
     * Shed's public API for Sink's latest release (Shed answers with the same fields as GitHub). Still the
     * placeholder until it's set before the cutover (SHED-CI.md); while it has a `<…>` part it isn't asked.
     */
    const val SHED_LATEST = "https://<shed>/api/v1/repos/<owner>/sink/releases/latest"

    /** Where to look, in order, leaving out a placeholder. */
    val sources: List<String> get() = listOf(GITHUB_LATEST, SHED_LATEST).filterNot { '<' in it }

    /**
     * The newest release across [sources] if it's newer than [current], else null. A source that has no releases
     * yet (404) counts as none; throws only when no source could be read.
     */
    suspend fun check(current: String, sources: List<String> = this.sources): Update? = withContext(Dispatchers.IO) {
        val results = sources.map { url -> runCatching { latest(url) } }
        if (results.isNotEmpty() && results.all { it.isFailure }) throw results.first().exceptionOrNull()!!
        newest(results.mapNotNull { it.getOrNull() }, current)
    }

    /** The newest of [releases] if it's newer than [current]; ties go to the first (GitHub's, during the move). */
    fun newest(releases: List<Update>, current: String): Update? =
        releases.fold(null as Update?) { best, u -> if (best == null || isNewer(u.version, best.version)) u else best }
            ?.takeIf { isNewer(it.version, current) }

    /** The latest published release at [url] with an APK, or null if there's none (404, draft, pre-release, no APK). */
    private fun latest(url: String): Update? {
        val req = Request.Builder()
            .url(url)
            .header("Accept", "application/vnd.github+json, application/json")
            .build()
        val release = Http.client.newCall(req).execute().use { res ->
            if (res.code == 404) return null
            if (!res.isSuccessful) throw ApiException(res.code, "${req.url.host} said ${res.code}")
            json.decodeFromString<Release>(res.body.string())
        }
        val apk = release.assets.firstOrNull { it.name.endsWith(".apk") } ?: return null
        if (release.draft || release.prerelease) return null
        return Update(release.tag.removePrefix("v"), apk.url, release.page)
    }

    /** Semver-ish: 0.3.0 > 0.2.1, and a release beats a pre-release of the same number (0.2.0 > 0.2.0-dev.4). */
    fun isNewer(latest: String, current: String): Boolean {
        fun parts(v: String) = v.substringBefore('-').split('.').map { it.toIntOrNull() ?: 0 }
        val a = parts(latest)
        val b = parts(current)
        for (i in 0 until maxOf(a.size, b.size)) {
            val x = a.getOrElse(i) { 0 }
            val y = b.getOrElse(i) { 0 }
            if (x != y) return x > y
        }
        return '-' in current && '-' !in latest
    }
}
