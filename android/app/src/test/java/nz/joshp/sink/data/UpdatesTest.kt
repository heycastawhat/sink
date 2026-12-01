package nz.joshp.sink.data

import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test
import java.net.InetSocketAddress

class UpdatesTest {
    private fun release(tag: String, draft: Boolean = false) =
        """{"tag_name":"$tag","html_url":"https://example.test/$tag","draft":$draft,"prerelease":false,""" +
            """"assets":[{"name":"sink-${tag.removePrefix("v")}.apk","browser_download_url":"https://example.test/$tag.apk"}]}"""

    /** A server answering each path with a status and body; returns its base URL. */
    private fun <T> serve(routes: Map<String, Pair<Int, String>>, block: (String) -> T): T {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { exchange ->
            val (code, body) = routes[exchange.requestURI.path] ?: (404 to "{}")
            val bytes = body.toByteArray()
            exchange.sendResponseHeaders(code, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }
        server.start()
        try {
            return block("http://127.0.0.1:${server.address.port}")
        } finally {
            server.stop(0)
        }
    }

    @Test fun `takes the newer of GitHub's and Shed's releases`() {
        serve(mapOf("/github" to (200 to release("v0.8.1")), "/shed" to (200 to release("v0.8.2")))) { base ->
            val found = runBlocking { Updates.check("0.8.0", listOf("$base/github", "$base/shed")) }
            assertEquals("0.8.2", found?.version)
            assertEquals("https://example.test/v0.8.2.apk", found?.apkUrl)
        }
    }

    @Test fun `a source with no releases yet or a draft doesn't hide the other`() {
        serve(mapOf("/github" to (200 to release("v0.8.1")), "/draft" to (200 to release("v0.9.0", draft = true)))) { base ->
            val found = runBlocking { Updates.check("0.8.0", listOf("$base/github", "$base/missing", "$base/draft")) }
            assertEquals("0.8.1", found?.version)
        }
    }

    @Test fun `a source that fails is skipped while another answers`() {
        serve(mapOf("/github" to (500 to "oops"), "/shed" to (200 to release("v0.8.1")))) { base ->
            assertEquals("0.8.1", runBlocking { Updates.check("0.8.0", listOf("$base/github", "$base/shed")) }?.version)
            assertNull(runBlocking { Updates.check("0.8.1", listOf("$base/github", "$base/shed")) })
        }
    }

    @Test fun `throws only when no source could be read`() {
        serve(mapOf("/a" to (500 to "oops"), "/b" to (502 to "oops"))) { base ->
            assertThrows(ApiException::class.java) { runBlocking { Updates.check("0.8.0", listOf("$base/a", "$base/b")) } }
        }
    }

    @Test fun `GitHub is always asked, and Shed's URL only once it's a real one`() {
        assertEquals(Updates.GITHUB_LATEST, Updates.sources.first())
        assertEquals(emptyList<String>(), Updates.sources.filter { '<' in it })
    }

    @Test fun `ties go to the first source`() {
        val a = Update("0.8.1", "a.apk", "a")
        val b = Update("0.8.1", "b.apk", "b")
        assertEquals(a, Updates.newest(listOf(a, b), "0.8.0"))
        assertNull(Updates.newest(listOf(a, b), "0.8.1"))
    }
}
