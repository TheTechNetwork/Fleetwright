package network.thetech.fleetwright

import android.content.Context
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/**
 * A FLEET THAT MOVED TO AN ADDRESS OF ITS OWN, as this phone follows it and as
 * an admin moves its machines (docs/tenancy.md, "Moving to fltwrt.com").
 * Moving.swift is the same on iOS, in the same sentences
 * (test/helpers/moving-words.js).
 *
 * FOLLOWING. On the fleet's old address, after the move, `GET /api/me`
 * carries `moved`: the move the fleet's minter signed. The phone takes it only
 * when every check holds, and otherwise keeps its address and says whether it
 * moved is unknown (C-5):
 *
 *  - `to` is one label under fltwrt.com, as the minter signs it;
 *  - `from` is the address this phone uses now;
 *  - now is inside the move's window;
 *  - the fleet is the one `/api/me` names;
 *  - the minter key the new address serves at `/.well-known/fleetwright-minter`
 *    is the one the old address serves, because the phone pinned no minter key
 *    of its own;
 *  - and the signature holds under that key, over the bytes
 *    src/fleet/protocol/relocate.js builds.
 *
 * Then the stored address is rewritten and nothing else is: the credential is
 * kept under its own key (Settings), the same object answers at both
 * addresses, the fleet this phone signs for is carried to the new address
 * (SigningFleet.carry), held commands go wherever the address is when they are
 * sent (Outbox keeps no address), and the address saved before the demo is
 * left as it was. One notice says so.
 */
object Moving {
    // WORDS, the same on iOS.
    const val CANNOT_TELL = "Whether this fleet moved is unknown: the move could not be checked, so this phone kept the address above."
    const val NOTICE_TITLE = "Fleet address"
    fun noticeBody(host: String): String = "Your fleet's address is now $host."
    const val SECTION_TITLE = "Fleet address"
    fun here(to: String, from: String, until: String): String = "This fleet is at $to. $from answers for it until $until."
    const val STILL_OLD = "Still on the old address"
    fun lastUsed(relative: CharSequence): String = "Last used the old address $relative"
    const val NOT_SEEN = "Not seen since the move"
    const val MOVE_BUTTON = "Move"
    const val SPEAKS_UNKNOWN = "Has not said which protocol it speaks. Change it on the machine:"
    fun speaks(version: Int?): String =
        if (version != null) "Speaks protocol $version. Change it on the machine:" else SPEAKS_UNKNOWN
    const val COPY = "Copy"
    const val ALL_SEEN = "Everything has been seen at the new address."
    const val FAILED = "What still uses the old address is unknown."
    const val TRY_AGAIN = "Try again"
    const val MOVING = "Asking it to move…"
    fun answered(status: Int): String = "The request came back with status $status."
    fun copyFor(host: String): String = "Copy the command for $host"

    /** Where a fleet moves to: one label under fltwrt.com (relocate.js MOVE_TO_RE). */
    val TO_RE = Regex("^https://[a-z][a-z0-9-]*[a-z0-9]\\.fltwrt\\.com$")

    /** Where an address serves its minter's keys (intent-keys.js MINTER_KEY_PATH). */
    const val MINTER_KEY_PATH = "/.well-known/fleetwright-minter"

    /**
     * THE FLEET SAID IT MOVED AND THIS PHONE COULD NOT CHECK IT, so it kept its
     * address. Shown under You until a check passes or the fleet says nothing.
     * Not kept across launches: the next one asks.
     */
    var doubt by mutableStateOf(false)

    /** Bumped each time this phone follows a move, so You reads the new address. */
    var followed by mutableIntStateOf(0)

    /** The move as `/api/me` carries it. */
    class Offer(val move: JSONObject, val signature: String)

    /** What `/api/me` said: the move, when there is one, and the fleet's id. */
    class Asked(val offer: Offer?, val fleetId: String?)

    /**
     * The new address when every check holds, null otherwise. Pure, so
     * MoveVerifyTest can hold it to test/fixtures/parity/relocate-move.json.
     */
    fun verified(
        move: JSONObject,
        signature: String,
        storedUrl: String,
        fleetId: String?,
        keyHere: JSONObject?,
        keyThere: JSONObject?,
        nowMs: Long,
    ): String? {
        val v = move.opt("v")
        if (v !is Int || v != 1) return null
        val fleet = move.opt("fleet") as? String ?: return null
        if (!SigningFleet.isFleetId(fleet) || fleet != fleetId) return null
        val from = move.opt("from") as? String ?: return null
        val to = move.opt("to") as? String ?: return null
        if (!TO_RE.matches(to) || tidy(from) != tidy(storedUrl)) return null
        val notBefore = whole(move.opt("notBefore")) ?: return null
        val notAfter = whole(move.opt("notAfter")) ?: return null
        if (nowMs < notBefore || nowMs > notAfter) return null
        if (keyHere == null || keyThere == null) return null
        if (keyHere.optString("x") != keyThere.optString("x") || keyHere.optString("y") != keyThere.optString("y")) return null
        val payload = mapOf("v" to 1, "fleet" to fleet, "from" to from, "to" to to, "notBefore" to notBefore, "notAfter" to notAfter)
        val input = IntentSigning.signingInput("relocate", payload).toByteArray(Charsets.UTF_8)
        return if (XoSetup.verifyKeySig(keyThere, signature, input)) to else null
    }

    private fun whole(v: Any?): Long? = when (v) {
        is Int -> v.toLong()
        is Long -> v
        else -> null
    }

    private fun tidy(url: String): String = url.trim().lowercase().trimEnd('/')

    /**
     * The minter's signing key [origin] serves, or null when nothing there
     * answers with one. Asked of the address itself, with no credential.
     */
    suspend fun signingKey(origin: String): JSONObject? = withContext(Dispatchers.IO) {
        if (!origin.startsWith("https://")) return@withContext null
        runCatching {
            val connection = URL(origin.trimEnd('/') + MINTER_KEY_PATH).openConnection() as HttpURLConnection
            connection.connectTimeout = 20_000
            connection.readTimeout = 20_000
            try {
                if (connection.responseCode != 200) return@runCatching null
                JSONObject(connection.inputStream.bufferedReader().use { it.readText() }).optJSONObject("signing")
            } finally {
                connection.disconnect()
            }
        }.getOrNull()
    }

    /**
     * Ask the fleet whether it moved, and follow it if it did and every check
     * holds. Nothing changes when it has not moved; when it says it has and a
     * check fails or cannot be made, the address stays and You says whether it
     * moved is unknown.
     */
    suspend fun follow(context: Context, settings: Settings) {
        val here = settings.coordinatorUrl
        if (here.isBlank() || settings.credential.isBlank() || Demo.isActive(here)) return
        val asked = Fleet(settings).movedOffer().getOrNull() ?: return
        val offer = asked.offer
        if (offer == null) {
            doubt = false
            return
        }
        val to = offer.move.opt("to") as? String ?: ""
        val (keyHere, keyThere) = coroutineScope {
            val a = async { signingKey(here) }
            val b = async { signingKey(to) }
            a.await() to b.await()
        }
        // THE ADDRESS CHANGED WHILE THIS ASKED: signed out, typed anew, or
        // already moved. Nothing here is about the address in use now, so
        // nothing is said about it either (C-5), as on iOS.
        if (settings.coordinatorUrl != here) return
        val moved = verified(offer.move, offer.signature, here, asked.fleetId, keyHere, keyThere, System.currentTimeMillis())
        if (moved == null) {
            doubt = true
            return
        }
        SigningFleet.carry(here, moved)
        settings.coordinatorUrl = moved
        doubt = false
        followed += 1
        LocalNotice.post(context, NOTICE_TITLE, noticeBody(host(moved)))
    }

    /** `d MMMM yyyy`, in UTC and in English, as iOS writes it. */
    fun day(ms: Long): String =
        DateTimeFormatter.ofPattern("d MMMM yyyy", Locale.ENGLISH).withZone(ZoneOffset.UTC).format(Instant.ofEpochMilli(ms))

    /** An address without its scheme, as a person reads it. */
    fun host(url: String?): String {
        if (url == null) return ""
        return runCatching { java.net.URI(url).host }.getOrNull() ?: url
    }

    // WHAT STILL USES THE OLD ADDRESS (GET /api/moving).

    /** A machine not seen at the new address since the move. */
    class MovingHost(
        val hostId: String,
        /** What it last said it speaks; null when it has not said. */
        val protocol: Int?,
        val lastLegacyAt: Long?,
        /** At 28 or above and connected: `relocate` can move it. */
        val canMove: Boolean,
        /** Below 28: the command that changes its address on the machine. */
        val handEdit: String?,
    )

    /** A phone or an MCP client not seen at the new address since the move. */
    class MovingClient(val id: String, val name: String?, val email: String?, val lastLegacyAt: Long?)

    class MovingReply(
        val from: String?,
        val to: String?,
        val retiresAt: Long?,
        val hosts: List<MovingHost>,
        val devices: List<MovingClient>,
        val mcp: List<MovingClient>,
    )

    /** What asking came to. */
    sealed interface Loaded {
        /** Nothing to draw: a member, a fleet that has not moved, a coordinator from before the route. */
        object Hidden : Loaded
        data class Moved(val reply: MovingReply) : Loaded
        data class Failed(val why: String) : Loaded
    }

    /**
     * A reply read. A coordinator from before the route (404) and a member
     * (403) draw nothing, and so does a fleet that has not moved; anything
     * else that is not a list is a failure said as one, never nothing to show.
     */
    fun loaded(status: Int, body: String): Loaded {
        if (status == 404 || status == 403) return Loaded.Hidden
        val reply = runCatching { JSONObject(body) }.getOrNull()
        if (status != 200 || reply == null) return Loaded.Failed(answered(status))
        if (reply.opt("moved") != true) return Loaded.Hidden
        return Loaded.Moved(
            MovingReply(
                from = text(reply, "from"),
                to = text(reply, "to"),
                retiresAt = whole(reply.opt("retiresAt")),
                hosts = objects(reply.optJSONArray("hosts")).mapNotNull { o ->
                    val id = text(o, "hostId") ?: return@mapNotNull null
                    MovingHost(id, o.opt("protocol") as? Int, whole(o.opt("lastLegacyAt")), o.opt("canMove") == true, text(o, "handEdit"))
                },
                devices = clients(reply.optJSONArray("devices")),
                mcp = clients(reply.optJSONArray("mcp")),
            ),
        )
    }

    private fun text(o: JSONObject, key: String): String? = o.opt(key) as? String

    private fun objects(a: JSONArray?): List<JSONObject> =
        if (a == null) emptyList() else (0 until a.length()).mapNotNull { a.optJSONObject(it) }

    private fun clients(a: JSONArray?): List<MovingClient> = objects(a).mapNotNull { o ->
        val id = text(o, "id") ?: return@mapNotNull null
        MovingClient(id, text(o, "name"), text(o, "email"), whole(o.opt("lastLegacyAt")))
    }
}

/**
 * WHAT STILL USES THE OLD ADDRESS, under You, for an admin, drawn only once
 * GET /api/moving says the fleet moved (C-2). A machine that speaks 28 is moved
 * from here with a signed `relocate`; an older one gets the command that
 * changes it on the machine. Never "fine" for something not seen at all.
 */
@Composable
fun FleetAddressSection(settings: Settings, reply: Moving.MovingReply, reload: () -> Unit) {
    SectionHead(Moving.SECTION_TITLE)
    Text(
        Moving.here(Moving.host(reply.to), Moving.host(reply.from), reply.retiresAt?.let(Moving::day) ?: ""),
        style = Design.Style.label,
        color = Design.Palette.ink.now,
    )
    if (reply.hosts.isEmpty() && reply.devices.isEmpty() && reply.mcp.isEmpty()) {
        Hint(Moving.ALL_SEEN)
        return
    }
    Text(Moving.STILL_OLD, style = Design.Style.bodyStrong, color = Design.Palette.ink.now)
    Column {
        reply.hosts.forEachIndexed { i, h ->
            if (i > 0) RowHairline()
            MovingHostRow(settings, h, reload)
        }
        (reply.devices + reply.mcp).forEachIndexed { i, c ->
            if (i > 0 || reply.hosts.isNotEmpty()) RowHairline()
            MovingClientRow(c)
        }
    }
}

private fun seen(lastLegacyAt: Long?): String = lastLegacyAt?.let { Moving.lastUsed(relative(it)) } ?: Moving.NOT_SEEN

@Composable
private fun MovingHostRow(settings: Settings, h: Moving.MovingHost, reload: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var asking by remember { mutableStateOf(false) }
    var said by remember { mutableStateOf<String?>(null) }
    Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(h.hostId, style = Design.Style.body, color = Design.Palette.ink.now)
                Text(seen(h.lastLegacyAt), style = Design.Style.label, color = Design.Palette.inkDim.now)
            }
            // ONLY WHERE THE MOVE EXISTS: a machine at 28 or above that is
            // connected (C-2). Older ones are moved by hand, below.
            if (h.canMove) {
                QuietButton(
                    Moving.MOVE_BUTTON,
                    enabled = !asking,
                    onClick = {
                        asking = true
                        scope.launch {
                            val got = runCatching { Fleet(settings).relocate(h.hostId) }
                            said = got.fold({ it.text.said() }, { it.message ?: "" })
                            asking = false
                            if (got.getOrNull()?.ok == true) reload()
                        }
                    },
                )
            }
        }
        AnimatedContent(
            targetState = if (asking) Moving.MOVING else said,
            transitionSpec = { fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change()) },
            label = "moving ${h.hostId}",
        ) { line ->
            if (line != null && line.isNotEmpty()) SelectionContainer { Hint(line) }
        }
        h.handEdit?.let { edit ->
            Hint(Moving.speaks(h.protocol))
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) { Quoted(edit) }
                QuietButton(
                    Moving.COPY,
                    onClick = {
                        context.getSystemService(android.content.ClipboardManager::class.java)
                            ?.setPrimaryClip(android.content.ClipData.newPlainText("Fleet address command", edit))
                    },
                    modifier = Modifier.semantics { contentDescription = Moving.copyFor(h.hostId) },
                )
            }
        }
    }
}

@Composable
private fun MovingClientRow(c: Moving.MovingClient) {
    Column(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalArrangement = Arrangement.Center) {
        Text(c.name ?: c.id, style = Design.Style.body, color = Design.Palette.ink.now)
        c.email?.takeIf { it.isNotBlank() }?.let { Text(it, style = Design.Style.label, color = Design.Palette.inkDim.now) }
        Text(seen(c.lastLegacyAt), style = Design.Style.label, color = Design.Palette.inkDim.now)
    }
}
