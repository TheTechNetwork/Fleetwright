package network.thetech.fleetwright

import android.app.Application
import android.content.Intent
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDialog
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import java.security.Key
import java.security.KeyStore
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.SecureRandom
import java.security.Security
import java.security.cert.Certificate
import java.security.spec.AlgorithmParameterSpec
import java.util.Collections
import java.util.Date
import java.util.Enumeration
import javax.crypto.KeyGenerator
import javax.crypto.KeyGeneratorSpi
import javax.crypto.SecretKey
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * A TAP ON "SITE BLOCKED", FROM A COLD START (docs/egress.md "Told when a site
 * is blocked"): the app is not running, the person taps the notification, and
 * MainActivity is launched with the push's keys as extras, exactly as the
 * tray (or Messaging.openIntent, for one the app drew itself) hands them
 * over. It has to land on that session's page, whose Sites reached line
 * opens its list with the blocked site first and Allow on that site's page.
 *
 * THE WHOLE APP, AGAINST A COORDINATOR ON THIS MACHINE. MainActivity starts
 * as it does on a phone, reads its settings, asks the fleet for its sessions
 * and machines over HTTP, and opens what the extras name. The only stand-ins
 * are below the app: the coordinator is a local HTTP server answering with
 * what the real one sends (the JSON the parity tests and Fleet.kt read), and
 * the Android Keystore, which the JVM does not have, is a JCA provider of the
 * same name holding an AES key in memory, so the credential is sealed and
 * opened by Settings' own code. Nothing in the app was changed to be tested.
 */
@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(qualifiers = "w360dp-h640dp-xhdpi")
class EgressBlockedTapTest {

    @get:Rule
    val compose = createEmptyComposeRule()

    private lateinit var coordinator: HttpServer
    private var scenario: ActivityScenario<MainActivity>? = null

    private val now = System.currentTimeMillis()
    private val machine = "deb132"
    private val session = "s1"
    private val title = "Fix the login page"
    private val blocked = "objects.githubusercontent.com"

    /** One session on one machine that limits its sessions and speaks 31, with the blocked site and one it let through. */
    private val list = JSONObject()
        .put("ok", true)
        .put("text", "")
        .put("sessions", JSONArray()
            .put(JSONObject().put("name", session).put("title", title).put("status", "running")
                .put("hostId", machine).put("startedAt", now - 3_600_000))
            // And another on the same machine, so opening "a" session is not enough.
            .put(JSONObject().put("name", "s2").put("title", "Tidy the docs").put("status", "running")
                .put("hostId", machine).put("startedAt", now - 1_800_000)))

    private fun site(host: String, refused: Boolean) = JSONObject()
        .put("host", host).put("port", 443).put("kind", "connect")
        .put("first", now - 600_000).put("last", now - 60_000)
        .put("n", if (refused) 0 else 4).put("refused", if (refused) 2 else 0)
        .apply { if (refused) put("lastRefused", now - 60_000).put("why", "unlisted") else put("allowedBy", "default") }
        .put("sessions", JSONArray().put(session))

    private val hosts = JSONObject().put("hosts", JSONArray().put(
        JSONObject().put("hostId", machine).put("state", "online").put("administers", true).put("health",
            JSONObject()
                .put("protocol", EgressAllow.SINCE)
                .put("egress", "allowlist")
                .put("egressSeen", JSONObject().put("recording", true).put("readAt", now - 30_000).put("people", JSONArray().put(
                    // The let-through site is the more recent, so only the
                    // order the list chooses puts the blocked one first.
                    JSONObject().put("owner", "person.me").put("you", true).put("sites", JSONArray()
                        .put(site("github.com", refused = false).put("last", now - 10_000))
                        .put(site(blocked, refused = true))),
                )))
                .put("egressAllowed", JSONObject()
                    .put("machine", JSONObject().put("https", JSONArray()).put("http", JSONArray()))
                    .put("people", JSONArray().put(JSONObject().put("owner", "person.me").put("you", true).put("https", JSONArray()).put("http", JSONArray())))),
        ),
    ))

    @Before
    fun fleet() {
        // The Keystore's name, as a provider, unless this Android has one.
        if (runCatching { KeyStore.getInstance("AndroidKeyStore") }.isFailure) Security.addProvider(MemoryKeystore())
        coordinator = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0).apply {
            createContext("/") { exchange ->
                val asked = exchange.requestBody.readBytes().toString(Charsets.UTF_8)
                val path = exchange.requestURI.path
                val reply = when {
                    path == "/api/hosts" -> hosts
                    path == "/api/intent" && JSONObject(asked).optString("verb") == "list" -> list
                    path == "/api/intent" -> JSONObject().put("ok", true).put("text", "")
                    else -> JSONObject()
                }.toString().toByteArray()
                exchange.responseHeaders.add("content-type", "application/json")
                exchange.sendResponseHeaders(200, reply.size.toLong())
                exchange.responseBody.use { it.write(reply) }
            }
            start()
        }
        Settings(ApplicationProvider.getApplicationContext<Application>()).apply {
            coordinatorUrl = "http://127.0.0.1:${coordinator.address.port}"
            credential = "a-device-credential"
            signedInAs = "me@example.com"
        }
    }

    @After
    fun stop() {
        scenario?.close()
        coordinator.stop(0)
    }

    /** The extras a tap on this push carries: the tray hands every data key over, Messaging.openIntent the routing ones. */
    private fun tapped() = Intent(ApplicationProvider.getApplicationContext(), MainActivity::class.java)
        .putExtra("event", "session.egress-blocked")
        .putExtra("name", session)
        .putExtra("hostId", machine)
        .putExtra("site", blocked)
        .putExtra("siteKind", "https")

    private fun waitFor(matcher: SemanticsMatcher, unmerged: Boolean = false) =
        compose.waitUntil(timeoutMillis = 15_000) {
            compose.onAllNodes(matcher, useUnmergedTree = unmerged).fetchSemanticsNodes().isNotEmpty()
        }

    /** A page of its own (FullScreen is a dialog window) whose title is the session's. */
    private val sessionPage = hasText(title) and hasAnyAncestor(isDialog())

    @Test
    fun aColdTapOpensThatSessionAndItsLineLeadsToTheBlockedSiteAndAllow() {
        scenario = ActivityScenario.launch(tapped())
        waitFor(sessionPage, unmerged = true)
        compose.onNode(hasText("Tidy the docs") and hasAnyAncestor(isDialog()), useUnmergedTree = true).assertDoesNotExist()

        // Its line, in the words the page draws it in, opens its sites.
        val seen = EgressSeen.parse(hosts.getJSONArray("hosts").getJSONObject(0).getJSONObject("health").getJSONObject("egressSeen"))
        val line = EgressSites.sessionLine("allowlist", seen, session)!!
        compose.onNode(hasText(line) and hasClickAction()).performScrollTo().performClick()
        compose.waitForIdle()

        // The blocked site first, though the other was asked for more recently.
        val rows = compose.onAllNodes(hasContentDescription(", ", substring = true) and hasClickAction() and hasAnyAncestor(isDialog()))
            .fetchSemanticsNodes()
            .map { it.config[androidx.compose.ui.semantics.SemanticsProperties.ContentDescription].joinToString() }
            .filter { it.startsWith(blocked) || it.startsWith("github.com") }
        assertTrue("the rows read $rows", rows.firstOrNull()?.startsWith("$blocked, ${EgressSites.BLOCKED}") == true)

        compose.onAllNodes(hasContentDescription("$blocked, ", substring = true) and hasClickAction()).onFirst().performClick()
        compose.waitForIdle()
        compose.onNode(hasText(EgressAllow.FOR_ME) and hasClickAction()).performScrollTo()
        compose.onNode(hasText(EgressAllow.forEveryone(machine)) and hasClickAction()).performScrollTo()
    }

    /** The control: the same app, launched from its icon, opens on the list and no session's page. */
    @Test
    fun aLaunchFromTheIconOpensNoSession() {
        scenario = ActivityScenario.launch(MainActivity::class.java)
        // The list has the session (its row is a button TalkBack reads by its title).
        waitFor(hasContentDescription(title, substring = true) and hasClickAction())
        compose.onNode(sessionPage, useUnmergedTree = true).assertDoesNotExist()
    }
}

/**
 * "AndroidKeyStore", for a JVM that has none: what Settings asks for by
 * name, a KeyStore holding secret keys by alias and an AES KeyGenerator that
 * puts the key it makes there, under the alias its KeyGenParameterSpec names.
 * The key never leaves the process, like the real one; unlike it, it is not
 * in hardware, which nothing here can tell.
 */
private class MemoryKeystore : Provider("AndroidKeyStore", 1.0, "Settings' Keystore, in memory, for tests") {
    init {
        put("KeyStore.AndroidKeyStore", Store::class.java.name)
        put("KeyGenerator.AES", Generator::class.java.name)
    }

    companion object {
        val keys: MutableMap<String, SecretKey> = Collections.synchronizedMap(HashMap())
    }

    class Store : KeyStoreSpi() {
        override fun engineGetKey(alias: String, password: CharArray?): Key? = keys[alias]
        override fun engineGetEntry(alias: String, protParam: KeyStore.ProtectionParameter?): KeyStore.Entry? =
            keys[alias]?.let { KeyStore.SecretKeyEntry(it) }
        override fun engineGetCertificateChain(alias: String): Array<Certificate>? = null
        override fun engineGetCertificate(alias: String): Certificate? = null
        override fun engineGetCreationDate(alias: String): Date? = null
        override fun engineSetKeyEntry(alias: String, key: Key, password: CharArray?, chain: Array<out Certificate>?) {
            keys[alias] = key as SecretKey
        }
        override fun engineSetKeyEntry(alias: String, key: ByteArray, chain: Array<out Certificate>?) = throw UnsupportedOperationException()
        override fun engineSetCertificateEntry(alias: String, cert: Certificate) = throw UnsupportedOperationException()
        override fun engineDeleteEntry(alias: String) {
            keys.remove(alias)
        }
        override fun engineAliases(): Enumeration<String> = Collections.enumeration(keys.keys.toList())
        override fun engineContainsAlias(alias: String) = alias in keys
        override fun engineSize() = keys.size
        override fun engineIsKeyEntry(alias: String) = alias in keys
        override fun engineIsCertificateEntry(alias: String) = false
        override fun engineGetCertificateAlias(cert: Certificate): String? = null
        override fun engineStore(stream: java.io.OutputStream?, password: CharArray?) = Unit
        override fun engineLoad(stream: java.io.InputStream?, password: CharArray?) = Unit
    }

    class Generator : KeyGeneratorSpi() {
        private var alias: String? = null
        override fun engineInit(random: SecureRandom?) = Unit
        override fun engineInit(params: AlgorithmParameterSpec?, random: SecureRandom?) {
            alias = (params as? android.security.keystore.KeyGenParameterSpec)?.keystoreAlias
        }
        override fun engineInit(keysize: Int, random: SecureRandom?) = Unit
        override fun engineGenerateKey(): SecretKey {
            val key = KeyGenerator.getInstance("AES", "SunJCE").apply { init(256) }.generateKey()
            alias?.let { keys[it] = key }
            return key
        }
    }
}
