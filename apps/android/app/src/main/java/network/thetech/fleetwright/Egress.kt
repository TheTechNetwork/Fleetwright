package network.thetech.fleetwright

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import org.json.JSONObject

/**
 * What a machine's sessions can reach on the internet, and what each session
 * started with (docs/egress.md, src/fleet/protocol/egress.js): the words, and
 * the three places a person meets them. A machine's page says it under
 * Internet for sessions, after the session image; a session's page says it in
 * one quiet line after "Started by"; New session says it beside the
 * permission mode once a machine is chosen. iOS says every one of these in
 * Egress.swift, and test/egress-in-apps.test.js holds the two phones to the
 * same words, sentence for sentence, and to every word the machine can send.
 *
 * THE MACHINE SAYS, THIS PHONE DRAWS IT. A machine works out its own limit
 * and reports one of four words in health (`egress`): `allowlist`,
 * `observe`, `open` or `none`. Beside `open`, `egressWhy` says why when
 * nobody chose open: `docker` (it runs docker, and the limit needs podman)
 * or `args` (its configuration gives sessions a network of their own). Each
 * session says what it was started with, which can differ from the
 * machine's now, because a session keeps its way of reaching the internet
 * until it restarts.
 *
 * NULL IS UNKNOWN, NEVER OPEN (C-5). A machine too old to say sends nothing,
 * and that is said as Unknown with the update that fixes it, never as Open:
 * a phone that defaulted an absent field would call a machine that has said
 * nothing open. A word this phone does not know is read the same way
 * ([Fleet] keeps only the words in [FACTS]).
 *
 * SOME WORDS HERE NO MACHINE SENDS YET. `observe` arrives with the proxy
 * that watches (a later round), and `docker` only once a machine may limit
 * by default. They are worded now, from the same contract as iOS, so the
 * day a machine sends one both phones already say it. `machines`, reserved
 * beside `open`, has no sentence of its own and is said as plain open,
 * which is true of it.
 *
 * NOTHING HERE IS A CONTROL. Choosing the limit from a phone is a later
 * round; until then nothing is drawn that would pretend to change it (C-2).
 */
object Egress {
    /** Every word a machine or a session may say (`EGRESS_FACTS`, `EGRESS_SESSION_FACTS`), in the protocol's order. */
    val FACTS = listOf("allowlist", "observe", "open", "none")

    /** Where the machine's word came from (`EGRESS_SOURCES`). Read and kept; nothing on this phone acts on it yet. */
    val SOURCES = listOf("env", "admins", "default")

    /** Every reason beside `open` (`EGRESS_WHY`). */
    val WHYS = listOf("docker", "args", "machines")

    /** [said] when it is one of [words], else null: Unknown, never repaired to the nearest word. */
    fun word(words: List<String>, said: String?): String? = said?.takeIf { it in words }
}

/** The words, the same on iOS (Egress.swift), contract §5. */
object EgressWords {
    /** E1: the machine page's section, for every machine with a report. */
    const val TITLE = "Internet for sessions"

    /** E2 to E6: the section's row, one to three words (docs/design-system.md, Words). */
    const val LIMITED = "Limited"
    const val WATCHED = "Watched"
    const val OPEN = "Open"
    const val NO_SANDBOX = "No sandbox"
    const val UNKNOWN = "Unknown"

    /** E7, E19, E8, E20, E21, E9, E10: the one sentence under the row. */
    const val LIMITED_LINE = "Sessions here reach only the sites allowed for them."
    const val WATCHED_LINE = "Nothing through this machine’s proxy is blocked yet; each session lists what a list would block."
    const val OPEN_LINE = "Sessions here can reach any site on the internet."
    const val OPEN_DOCKER = "Sessions here can reach any site: this machine runs its containers with docker, and limiting them needs podman."
    const val OPEN_ARGS = "Sessions here can reach any site: this machine’s configuration gives them network access of their own."
    const val NO_SANDBOX_LINE = "Sessions here run without a container, so nothing here limits what they reach."
    const val UNKNOWN_LINE = "This machine has not said what its sessions can reach. Update fleetwright on it."

    /**
     * E11 and E22: the mechanism, said once and behind Details, only where
     * something limits or watches: what is always reachable and what each
     * person's engines add, and, while watching, what the proxy cannot see.
     */
    const val WHY = "Always reachable: Claude. Reachable by default: GitHub and the package registries this machine lists. Each person’s engines add the sites they need, for that person’s sessions only."
    const val WHY_WATCHED = "A tool that skips the proxy, like ssh, cannot reach the internet here, even while nothing is blocked."

    /** The row for what the machine said. */
    fun row(egress: String?): String = when (egress) {
        "allowlist" -> LIMITED
        "observe" -> WATCHED
        "open" -> OPEN
        "none" -> NO_SANDBOX
        else -> UNKNOWN
    }

    /** The sentence under the row: for open, why it is open when the machine said; `machines` and none are plain open. */
    fun line(egress: String?, why: String?): String = when (egress) {
        "allowlist" -> LIMITED_LINE
        "observe" -> WATCHED_LINE
        "open" -> when (why) {
            "docker" -> OPEN_DOCKER
            "args" -> OPEN_ARGS
            else -> OPEN_LINE
        }
        "none" -> NO_SANDBOX_LINE
        else -> UNKNOWN_LINE
    }

    /** What Details opens, or null where nothing limits or watches and there is no mechanism to explain. */
    fun why(egress: String?): String? = when (egress) {
        "allowlist" -> WHY
        "observe" -> "$WHY $WHY_WATCHED"
        else -> null
    }

    /** E12 to E18: a session's page, one line after "Started by". */
    const val SESSION_LIMITED = "Internet: limited"
    const val SESSION_WATCHED = "Internet: watched"
    const val SESSION_OPEN = "Internet: open"
    const val SESSION_NOT_LIMITED = "Internet: not limited"
    const val SESSION_UNKNOWN = "Internet: unknown"
    const val SESSION_OPEN_BEFORE_LIMIT = "Internet: open — started before this machine limited it, and limited when it restarts"
    const val SESSION_LIMITED_BEFORE_OPEN = "Internet: limited — started before this machine opened it, and open when it restarts"

    /**
     * The session's line, from what it started with ([session]) and what its
     * machine says now ([machine]). Null, and no line, where the machine has
     * not said: a machine too old to report this records nothing for its
     * sessions either, and its own page already says Unknown. A session the
     * machine's record predates is Unknown on its own line (C-5).
     *
     * Where the two differ the line says which way the session will go when
     * it restarts, since that is the one thing a person can do about it.
     */
    fun sessionLine(session: String?, machine: String?): String? {
        if (machine == null) return null
        return when (session) {
            "allowlist" -> if (machine == "open") SESSION_LIMITED_BEFORE_OPEN else SESSION_LIMITED
            "observe" -> SESSION_WATCHED
            "open" -> if (machine == "allowlist" || machine == "observe") SESSION_OPEN_BEFORE_LIMIT else SESSION_OPEN
            "none" -> SESSION_NOT_LIMITED
            else -> SESSION_UNKNOWN
        }
    }

    /**
     * S1a to S1e: New session, beside the permission mode, for the machine
     * chosen under Where. Drawn only once a machine is chosen; while the
     * fleet places the session, or toward a new machine, nothing is said,
     * because nobody can say yet which machine it lands on.
     */
    fun startLine(machine: String, egress: String?): String = when (egress) {
        "allowlist" -> "Internet: limited on $machine"
        "observe" -> "Internet: watched on $machine"
        "open" -> "Internet: open on $machine"
        "none" -> "Internet: not limited — $machine runs sessions without a container"
        else -> "Internet: unknown on $machine"
    }
}

/**
 * A machine's Internet for sessions, after its session image: the row, the
 * one sentence under it, and where something limits or watches, the
 * mechanism behind Details. Drawn for every machine with a report, a Mac
 * included, where the row is No sandbox. The row is in the body ink and
 * Unknown in the dim one, the tone the palette keeps for unknown; the word
 * says it either way, never the colour alone.
 */
@Composable
internal fun MachineEgressSection(egress: String?, why: String?, seen: EgressSeen? = null, onSites: (() -> Unit)? = null) {
    SectionHead(EgressWords.TITLE)
    Text(
        EgressWords.row(egress),
        style = Design.Style.body,
        color = if (egress == null) Design.Palette.inkDim.now else Design.Palette.ink.now,
    )
    Hint(EgressWords.line(egress, why))
    EgressWords.why(egress)?.let { Details(it) }
    // SITES REACHED (protocol 30), only where sessions go through a proxy
    // that could have recorded them (C-2): limited or watched. Its value is
    // Unknown, Not recorded or None yet where there is no count to give,
    // never zero (C-5). The same as iOS (EgressSites).
    if (onSites != null && EgressSites.offered(egress)) {
        OpenRow(EgressSites.TITLE, EgressSites.machineRow(egress, seen), onClick = onSites)
    }
}

/**
 * Which sites a machine's sessions asked its proxy for (protocol 30,
 * docs/egress.md "What is recorded"), as the fleet sends it to this person:
 * whether the machine records, when it last read its proxies, and each
 * person's sites this person may see. [EgressSites] chooses every word from
 * it; EgressSites.kt draws it. iOS keeps the same in Fleet.HostHealth.EgressSeen.
 *
 * NULL IS UNKNOWN, NEVER "NONE REACHED" (C-5). Read leniently: a site whose
 * name, port or kind cannot be read is dropped, any other field that cannot
 * be read is null, and a word this phone does not know is kept as said and
 * read by [EgressSites] as Unknown, so one odd site never blanks a page.
 */
data class EgressSeen(
    val recording: Boolean? = null,
    val readAt: Long? = null,
    val people: List<Person> = emptyList(),
) {
    data class Person(
        /** `person.<tag>`, or `box` for sessions started on the machine itself. */
        val owner: String? = null,
        /** For whoever administers the machine: the address the fleet has for [owner]. */
        val who: String? = null,
        /** Whether this is the asker's own. */
        val you: Boolean? = null,
        val since: Long? = null,
        /** Sites reached and not kept, because the record was full. */
        val overflow: Int? = null,
        /** Sites kept on the machine and not sent. */
        val more: Int? = null,
        val sites: List<Site> = emptyList(),
    )

    data class Site(
        val host: String,
        val port: Int,
        /** `connect` or `http`. */
        val kind: String,
        val first: Long? = null,
        val last: Long? = null,
        /** How many times it was let through. */
        val n: Int? = null,
        val refused: Int? = null,
        val lastRefused: Long? = null,
        /** SEEN_WHY, SEEN_WOULD and ALLOWED_BY words, kept as said. */
        val why: String? = null,
        val would: String? = null,
        val allowedBy: String? = null,
        val sessions: List<String> = emptyList(),
    ) {
        val id: String get() = "$host|$port|$kind"
    }

    companion object {
        /** `has` first everywhere: optInt and optLong read a missing number as 0, and optString a JSON null as "null". */
        private fun JSONObject.str(k: String): String? = if (has(k) && !isNull(k)) opt(k) as? String else null
        private fun JSONObject.long(k: String): Long? = if (has(k) && !isNull(k)) (opt(k) as? Number)?.toLong() else null
        private fun JSONObject.int(k: String): Int? = if (has(k) && !isNull(k)) (opt(k) as? Number)?.toInt() else null
        private fun JSONObject.bool(k: String): Boolean? = if (has(k) && !isNull(k)) opt(k) as? Boolean else null

        fun parse(o: JSONObject): EgressSeen = EgressSeen(
            recording = o.bool("recording"),
            readAt = o.long("readAt"),
            people = o.optJSONArray("people")?.let { arr ->
                (0 until arr.length()).mapNotNull { i -> arr.optJSONObject(i)?.let(::person) }
            } ?: emptyList(),
        )

        private fun person(p: JSONObject) = Person(
            owner = p.str("owner"),
            who = p.str("who"),
            you = p.bool("you"),
            since = p.long("since"),
            overflow = p.int("overflow"),
            more = p.int("more"),
            sites = p.optJSONArray("sites")?.let { arr ->
                (0 until arr.length()).mapNotNull { i -> arr.optJSONObject(i)?.let(::site) }
            } ?: emptyList(),
        )

        /** The site, port and kind, or nothing: without them no other field means anything. */
        private fun site(s: JSONObject): Site? {
            val host = s.str("host") ?: return null
            val port = s.int("port") ?: return null
            val kind = s.str("kind") ?: return null
            return Site(
                host = host, port = port, kind = kind,
                first = s.long("first"), last = s.long("last"),
                n = s.int("n"), refused = s.int("refused"), lastRefused = s.long("lastRefused"),
                why = s.str("why"), would = s.str("would"), allowedBy = s.str("allowedBy"),
                sessions = s.optJSONArray("sessions")?.let { arr ->
                    (0 until arr.length()).mapNotNull { i -> arr.opt(i) as? String }
                } ?: emptyList(),
            )
        }
    }
}

/**
 * Sites reached: the words and how each is chosen, for the machine's row,
 * the Sites page, a site's page and a session's line. The same on iOS
 * (EgressSites in Egress.swift); test/egress-in-apps.test.js holds the two
 * equal, sentence for sentence and word for word.
 *
 * NOTHING HERE ALLOWS A SITE. Allowing one from a phone is the next round;
 * until then a site's page says how it is done on the machine (C-2).
 */
object EgressSites {
    /** E23: the machine page's row, and W1, the Sites page's title. */
    const val TITLE = "Sites reached"
    /** E27 to E29: the row's value when there is no count to give. */
    const val NONE_YET = "None yet"
    const val UNKNOWN = "Unknown"
    const val NOT_RECORDED = "Not recorded"

    /** E24: "1 site" or "{n} sites". */
    fun sites(n: Int): String = if (n == 1) "1 site" else "$n sites"
    /** E25, E26: the row with what was blocked, or what a limit would block. */
    fun sitesBlocked(n: Int, b: Int) = "${sites(n)} · $b blocked"
    fun sitesWouldBlock(n: Int, b: Int) = "${sites(n)} · $b would be blocked"

    /** W2 to W5: what the list says first, by mode and what it holds. */
    fun blockedOf(machine: String, b: Int, n: Int) =
        if (n == 1) "$machine blocked the one site its sessions asked for." else "$machine blocked $b of the $n sites its sessions asked for."
    fun letThroughAll(machine: String) = "$machine let through every site its sessions asked for."
    fun wouldBlockOf(machine: String, b: Int, n: Int) =
        if (n == 1) "Nothing is blocked on $machine yet. A limit would block the one site its sessions asked for."
        else "Nothing is blocked on $machine yet. A limit would block $b of the $n sites its sessions asked for."
    fun wouldBlockNone(machine: String) = "Nothing is blocked on $machine yet, and a limit would block none of the sites its sessions asked for."
    /** W6, W7: Unknown, and a machine that cannot record. */
    fun notSaid(machine: String) = "$machine has not said which sites its sessions reached. Update fleetwright on it."
    fun cannotRecord(machine: String) = "$machine is not recording sites: it could not build the part that records them. Whoever runs it can see why in its log."
    /** W8: nothing yet, for a person and for whoever runs the machine. */
    fun noneOfYours(machine: String) = "No session of yours on $machine has asked for a site yet."
    fun noneAtAll(machine: String) = "No session on $machine has asked for a site yet."

    /** W9 to W11: whose sessions each group is. */
    const val YOURS = "Your sessions"
    fun theirs(who: String) = "$who’s sessions"
    const val SOMEONE_ELSE = "Someone else’s sessions"
    const val MACHINE_ITSELF = "Started on the machine itself"

    /** W13 to W16: a site's status. */
    const val ALLOWED = "Allowed"
    const val BLOCKED = "Blocked"
    const val WOULD_BLOCK = "Would be blocked"

    /** W12: a row's line. "1 time" or "{n} times". */
    fun times(n: Int) = if (n == 1) "1 time" else "$n times"
    fun rowLine(status: String, n: Int, ago: String) = "$status · ${times(n)} · $ago"
    fun rowLinePlain(status: String, n: Int, ago: String) = "$status · plain HTTP · ${times(n)} · $ago"

    /** W17, W18: what is not on the page. */
    fun moreKept(n: Int, machine: String) =
        if (n == 1) "1 more site is kept on $machine and not shown here." else "$n more sites are kept on $machine and not shown here."
    fun notKept(n: Int) =
        if (n == 1) "1 more was reached and not kept: the record keeps 512 sites a person." else "$n more were reached and not kept: the record keeps 512 sites a person."
    /** W19: when the machine last read its proxies. */
    fun asOf(time: String) = "As of $time"
    /** W20, W21: how the list is made. */
    const val HOW_MADE = "How this list is made"
    const val HOW_MADE_SAYS = "Each site is a name a session asked this machine’s proxy for. Sites are kept for 30 days after they were last asked for, and only you and the people who run this machine see the ones your sessions asked for. A tool that skips the proxy, like ssh, is not listed."

    /** X1 to X16: a site's page. */
    const val STATUS = "Status"
    const val BECAUSE_REQUIRED = "Always allowed: Claude needs it."
    const val BECAUSE_DEFAULT = "Allowed on every machine that limits sessions."
    const val BECAUSE_ENV = "Allowed in this machine’s own settings."
    const val BECAUSE_ENGINE = "Allowed for the engines these sessions use."
    const val NOT_LISTED = "Not on the list of sites sessions here may reach."
    const val NOT_LISTED_PLAIN = "Not listed for plain HTTP here. Over HTTPS it is treated like any other site."
    fun otherPort(port: Int) = "Asked for on port $port. Only port 443 is reached through this machine, and plain HTTP on port 80."
    const val BY_ADDRESS = "Asked for by address. Only sites asked for by name can be allowed."
    const val NEVER_REACHED = "Its name leads to an address sessions are never let reach, such as this machine’s own or another person’s session."
    /** X20 (protocol 33): refused for the machine's own network, not the list. */
    const val ON_OWN_NETWORK = "Its name leads to an address on this machine’s own network, which sessions here are refused unless whoever runs the machine lets them reach it."
    /** W22: the same, in a row's line after its status word. */
    const val OWN_NETWORK_ROW = "on this machine’s own network"
    const val NO_LONGER_ALLOWED = "No longer allowed here."
    const val FIRST_ASKED = "First asked for"
    const val LAST_ASKED = "Last asked for"
    const val LET_THROUGH = "Let through"
    const val BLOCKED_TIMES = "Blocked"
    const val SESSIONS = "Sessions"
    /** X17 to X19: how to allow a site today, on the machine. */
    const val ALLOWING = "Allowing it"
    fun allowOnMachine(site: String) = "On the machine, add $site to FLEETWRIGHT_SANDBOX_EGRESS_ALLOW in /etc/fleetwright.env and restart fleetwright."
    fun allowPlainOnMachine(site: String) = "On the machine, add $site to FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP in /etc/fleetwright.env and restart fleetwright."

    /** SL1 to SL3: a session's line. */
    fun sessionReached(n: Int) = "Sites reached: $n"
    fun sessionBlocked(n: Int, b: Int) = "Sites reached: $n · $b blocked"
    fun sessionWouldBlock(n: Int, b: Int) = "Sites reached: $n · $b would be blocked"

    /** What a site is now, on a machine in its mode. */
    enum class Status { ALLOWED, BLOCKED, WOULD_BLOCK, UNKNOWN }

    /** Whether a machine in this mode has a Sites reached row: only where its sessions go through a proxy, which is what records them. */
    fun offered(mode: String?): Boolean = mode == "allowlist" || mode == "observe"

    /**
     * THE LAST ASK DECIDES. Refused at its last ask is Blocked, in either
     * mode (under observe that is only an address it never reaches).
     * Otherwise under the allowlist it was let through, and under observe it
     * was let through and would be refused by a list as it is now, or not.
     * Any other mode, or a site with no times, is Unknown.
     */
    fun status(mode: String?, site: EgressSeen.Site): Status {
        val last = site.last ?: return Status.UNKNOWN
        val refused = site.lastRefused
        if (refused != null && refused >= last) return Status.BLOCKED
        return when (mode) {
            "allowlist" -> Status.ALLOWED
            "observe" -> if (wouldWord(site.would) == null) Status.ALLOWED else Status.WOULD_BLOCK
            else -> Status.UNKNOWN
        }
    }

    fun statusWord(s: Status): String = when (s) {
        Status.ALLOWED -> ALLOWED
        Status.BLOCKED -> BLOCKED
        Status.WOULD_BLOCK -> WOULD_BLOCK
        Status.UNKNOWN -> UNKNOWN
    }

    /** A SEEN_WOULD word, or null for none or one this phone does not know. */
    fun wouldWord(said: String?): String? = when (said) {
        "unlisted", "port", "ip-literal" -> said
        else -> null
    }

    /** Blocked, or would be: what a header and a row count. */
    fun notAllowed(s: Status) = s == Status.BLOCKED || s == Status.WOULD_BLOCK

    /** Whether a person could allow the site on the machine today: a name on the port its kind uses, not on the list. */
    fun unlisted(mode: String?, site: EgressSeen.Site): Boolean {
        val s = status(mode, site)
        return (s == Status.BLOCKED && site.why == "unlisted") || (s == Status.WOULD_BLOCK && site.would == "unlisted")
    }

    /**
     * The one sentence that says why, or null where the machine said nothing
     * this phone can word. `machine` and `me` are the next round's, which
     * allows sites from a phone; they have no sentence here yet.
     */
    fun reason(mode: String?, site: EgressSeen.Site): String? = when (val s = status(mode, site)) {
        Status.BLOCKED, Status.WOULD_BLOCK -> when (if (s == Status.BLOCKED) site.why else site.would) {
            "unlisted" -> if (site.kind == "http") NOT_LISTED_PLAIN else NOT_LISTED
            "port" -> otherPort(site.port)
            "ip-literal" -> BY_ADDRESS
            "loopback", "link-local", "unspecified", "multicast", "podman", "egress-subnet" -> NEVER_REACHED
            "removed" -> NO_LONGER_ALLOWED
            "lan" -> ON_OWN_NETWORK
            else -> null
        }
        Status.ALLOWED -> when (site.allowedBy) {
            "required" -> BECAUSE_REQUIRED
            "default" -> BECAUSE_DEFAULT
            "env" -> BECAUSE_ENV
            "engine" -> BECAUSE_ENGINE
            "machine", "me" -> null
            else -> null
        }
        Status.UNKNOWN -> null
    }

    /** The site as its page's title: its name, and its port where it is not the one its kind uses. */
    fun siteTitle(site: EgressSeen.Site): String {
        val usual = if (site.kind == "http") 80 else 443
        return if (site.port == usual) site.host else "${site.host}:${site.port}"
    }

    /** How often a row says: refused when it is Blocked, let through otherwise. */
    private fun shownCount(mode: String?, site: EgressSeen.Site): Int =
        if (status(mode, site) == Status.BLOCKED) site.refused ?: 0 else site.n ?: 0

    /** A row's whole line, for TalkBack: what it is, how often, how long ago. */
    fun rowLine(mode: String?, site: EgressSeen.Site, ago: (Long) -> String = { relative(it).toString() }): String {
        val s = status(mode, site)
        val word = if (lanRefused(s, site)) "${statusWord(s)} · $OWN_NETWORK_ROW" else statusWord(s)
        val n = shownCount(mode, site)
        val whenSaid = site.last?.let(ago) ?: UNKNOWN
        return if (site.kind == "http") rowLinePlain(word, n, whenSaid) else rowLine(word, n, whenSaid)
    }

    /** Blocked at its last ask for the machine's own network (protocol 33): a row says so after its status word. */
    fun lanRefused(s: Status, site: EgressSeen.Site): Boolean = s == Status.BLOCKED && site.why == "lan"

    /** The rest of a row's line after its status word, which a row draws in the status's own tone. */
    fun rowRest(mode: String?, site: EgressSeen.Site, ago: (Long) -> String = { relative(it).toString() }): String {
        val n = shownCount(mode, site)
        val whenSaid = site.last?.let(ago) ?: UNKNOWN
        val rest = if (site.kind == "http") "plain HTTP · ${times(n)} · $whenSaid" else "${times(n)} · $whenSaid"
        return if (lanRefused(status(mode, site), site)) "$OWN_NETWORK_ROW · $rest" else rest
    }

    /** Blocked and would-be-blocked first, then the most recently asked for. */
    fun ordered(mode: String?, sites: List<EgressSeen.Site>): List<EgressSeen.Site> =
        sites.sortedWith(compareBy<EgressSeen.Site> { if (notAllowed(status(mode, it))) 0 else 1 }.thenByDescending { it.last ?: 0L })

    /** The sites a list or a line counts: every entry this phone may see, or one session's. */
    fun sitesSeen(seen: EgressSeen, session: String? = null): List<EgressSeen.Site> =
        seen.people.flatMap { it.sites }.filter { site -> session == null || session in site.sessions }

    /** How many sites, and how many are blocked (allowlist) or blocked or would be (observe). */
    fun counts(mode: String?, sites: List<EgressSeen.Site>): Pair<Int, Int> =
        sites.size to sites.count { notAllowed(status(mode, it)) }

    /** E23's value on the machine's page. */
    fun machineRow(mode: String?, seen: EgressSeen?): String {
        if (seen == null) return UNKNOWN
        if (seen.recording == false) return NOT_RECORDED
        val (n, b) = counts(mode, sitesSeen(seen))
        if (n == 0) return NONE_YET
        if (b == 0) return sites(n)
        return if (mode == "observe") sitesWouldBlock(n, b) else sitesBlocked(n, b)
    }

    /** The Sites page's first sentence. */
    fun header(machine: String, mode: String?, seen: EgressSeen?, session: String? = null, administers: Boolean = false): String {
        if (seen == null) return notSaid(machine)
        if (seen.recording == false) return cannotRecord(machine)
        val (n, b) = counts(mode, sitesSeen(seen, session))
        if (n == 0) return if (administers) noneAtAll(machine) else noneOfYours(machine)
        if (mode == "observe") return if (b == 0) wouldBlockNone(machine) else wouldBlockOf(machine, b, n)
        return if (b == 0) letThroughAll(machine) else blockedOf(machine, b, n)
    }

    /** Whose sessions a group is. */
    fun groupTitle(person: EgressSeen.Person): String = when {
        person.you == true -> YOURS
        person.owner == "box" -> MACHINE_ITSELF
        !person.who.isNullOrEmpty() -> theirs(person.who)
        else -> SOMEONE_ELSE
    }

    /**
     * A session's line, or null where nothing is drawn: the machine has not
     * said, does not record, or nothing here is of this session's person
     * (this person's own entry, or a site the session asked for in an entry
     * this person may see because they run the machine).
     */
    fun sessionLine(mode: String?, seen: EgressSeen?, session: String): String? {
        if (seen == null || seen.recording != true) return null
        val mine = sitesSeen(seen, session)
        if (mine.isEmpty() && seen.people.none { it.you == true }) return null
        val (n, b) = counts(mode, mine)
        if (b == 0) return sessionReached(n)
        return if (mode == "observe") sessionWouldBlock(n, b) else sessionBlocked(n, b)
    }
}

/**
 * What a phone allowed on a machine (protocol 31, docs/egress.md "Allowing a
 * site from the phone", [EgressAllow]): the sites allowed for everybody's
 * sessions here and, as this person may see them, their own or everybody's.
 * iOS keeps the same in Fleet.HostHealth.EgressAllowed.
 *
 * NULL IS UNKNOWN (C-5), and a machine that has not said is one this phone
 * offers no Allow on. Read leniently: an entry that is not a name or a
 * person is dropped, and [machine] null is a list the fleet does not show
 * this person, never an empty one.
 */
data class EgressAllowed(
    val machine: Lists? = null,
    val people: List<Person> = emptyList(),
) {
    /** Sites over HTTPS (a tunnel to port 443) and over plain HTTP. */
    data class Lists(val https: List<String> = emptyList(), val http: List<String> = emptyList()) {
        /** The list for a site's kind as the record says it (`connect` or `http`). */
        fun list(kind: String): List<String> = if (kind == "http") http else https
    }

    data class Person(
        /** `person.<tag>`, as in egressSeen. */
        val owner: String? = null,
        /** For whoever administers the machine: the address the fleet has for [owner]. */
        val who: String? = null,
        /** Whether this is the asker's own. */
        val you: Boolean? = null,
        val https: List<String> = emptyList(),
        val http: List<String> = emptyList(),
        /** Allowed for them and not sent. */
        val more: Int? = null,
    ) {
        fun list(kind: String): List<String> = if (kind == "http") http else https
    }

    /** This person's own entry, when the fleet sent it. */
    val yours: Person? get() = people.firstOrNull { it.you == true }

    companion object {
        private fun JSONObject.str(k: String): String? = if (has(k) && !isNull(k)) opt(k) as? String else null
        private fun JSONObject.int(k: String): Int? = if (has(k) && !isNull(k)) (opt(k) as? Number)?.toInt() else null
        private fun JSONObject.bool(k: String): Boolean? = if (has(k) && !isNull(k)) opt(k) as? Boolean else null
        private fun JSONObject.names(k: String): List<String> =
            optJSONArray(k)?.let { arr -> (0 until arr.length()).mapNotNull { i -> arr.opt(i) as? String } } ?: emptyList()

        fun parse(o: JSONObject): EgressAllowed = EgressAllowed(
            machine = o.optJSONObject("machine")?.let { Lists(https = it.names("https"), http = it.names("http")) },
            people = o.optJSONArray("people")?.let { arr ->
                (0 until arr.length()).mapNotNull { i ->
                    arr.optJSONObject(i)?.let { p ->
                        Person(owner = p.str("owner"), who = p.str("who"), you = p.bool("you"), https = p.names("https"), http = p.names("http"), more = p.int("more"))
                    }
                }
            } ?: emptyList(),
        )
    }
}

/**
 * Allowing a site from the phone (protocol 31): the words, and where Allow
 * and Stop allowing are drawn. EgressSites.kt draws them. iOS's EgressAllow
 * in Egress.swift says the same, word for word (test/egress-in-apps.test.js).
 *
 * DRAWN ONLY WHERE THE MACHINE WOULD TAKE IT (C-2): it speaks 31 and has
 * said what is allowed, its sessions go through a proxy, the site is a name
 * its list does not hold, asked for on the port its kind uses, and the
 * person may: for their own sessions where the site is in their own entry,
 * for everybody where they run the machine and, on one that pins its
 * admins, are one of them ([Fleet.FleetHost.boxWideAllowed]). Never from a
 * notification: the person opens the site's page and decides there.
 */
object EgressAllow {
    /** The first protocol whose machines take `egressallow`. */
    const val SINCE = 31

    /** What a page needs to know of the machine to offer anything. */
    data class Machine(
        /** What the machine says it speaks. */
        val speaks: Int? = null,
        /** What it says is allowed from a phone, null where it has not said. */
        val allowed: EgressAllowed? = null,
        /** Whether this person runs it, and it takes box-wide changes from them where it pins its admins. */
        val runs: Boolean = false,
    )

    /** For whom a site is allowed: the person's own sessions here, or everybody's. */
    enum class Scope(val word: String) { ME("me"), MACHINE("machine") }

    /** What the fleet's list says of a machine, for a session's sheet: null for one with no report. */
    fun machine(host: Fleet.FleetHost?): Machine? =
        host?.let { Machine(speaks = it.protocol, allowed = it.egressAllowed, runs = it.administers != false && it.boxWideAllowed) }

    // The words (the same on iOS)

    /** A2, A3: the two buttons. */
    const val FOR_ME = "Allow for my sessions"
    fun forEveryone(machine: String) = "Allow for everyone on $machine"
    /** A4: under them. */
    const val SOON = "Sessions already running reach it within a few seconds of allowing it."
    /** A5 to A8: the question before it is sent, which says what is opened. */
    fun askTitle(site: String) = "Allow $site?"
    fun askMe(site: String, machine: String, plain: Boolean) =
        if (plain) "Your sessions on $machine, the ones running now included, will reach $site over plain HTTP, which anybody on the way can read and change."
        else "Your sessions on $machine, the ones running now included, will reach $site. Whatever they send it leaves the machine."
    fun askEveryone(site: String, machine: String, plain: Boolean) =
        if (plain) "Every person’s sessions on $machine, the ones running now included, will reach $site over plain HTTP, which anybody on the way can read and change."
        else "Every person’s sessions on $machine, the ones running now included, will reach $site. Whatever they send it leaves the machine."
    const val ALLOW = "Allow"
    /** A9 to A13: taking it off again. */
    const val STOP_MINE = "Stop allowing for my sessions"
    const val STOP_EVERYONE = "Stop allowing for everyone"
    fun stopTitle(site: String) = "Stop allowing $site?"
    fun stopSays(site: String, machine: String) = "Sessions on $machine will be refused $site again, and a connection to it that is open now is closed."
    const val STOP = "Stop allowing"
    /** A14: while the machine is asked. */
    fun asking(machine: String) = "Asking $machine…"
    /** A15 to A17: the reason a site is allowed, for the two a phone made. */
    const val BECAUSE_MACHINE = "Allowed from a phone for everyone on this machine."
    const val BECAUSE_YOURS = "Allowed from a phone for your sessions here."
    const val BECAUSE_THEIRS = "Allowed from a phone for this person’s sessions here."
    /** A18: a machine too old to be asked, before how to allow it there. */
    fun tooOld(machine: String) = "$machine runs a release from before a site could be allowed from a phone."
    /** A19 to A21: the list of what a phone allowed, on the Sites page. */
    const val ALLOWED_TITLE = "Allowed from a phone"
    const val FOR_EVERYONE_ROW = "For everyone"
    const val FOR_YOU_ROW = "For your sessions"
    fun forThemRow(who: String) = "For $who’s sessions"
    const val FOR_SOMEONE_ROW = "For someone else’s sessions"
    fun moreAllowed(n: Int) = if (n == 1) "1 more is allowed and not shown here." else "$n more are allowed and not shown here."
    const val PLAIN_SUFFIX = " · plain HTTP"

    // Choosing

    private val NAME = Regex("^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$")

    /** A name a list may hold: lowercase, with a dot and a top level of letters, never an address. */
    fun isName(host: String): Boolean = NAME.matches(host)

    /** `https` or `http`, as `egressallow` says it, for a site as the record says it. */
    fun kind(site: EgressSeen.Site): String = if (site.kind == "http") "http" else "https"

    /** Whether this machine can be asked at all: it speaks 31, has said what is allowed, and its sessions go through a proxy. */
    fun askable(mode: String?, machine: Machine): Boolean =
        (machine.speaks ?: 0) >= SINCE && machine.allowed != null && EgressSites.offered(mode)

    /**
     * For whom this person may allow this site on this machine, in the order
     * the buttons are drawn; empty draws none. [yours] is whether the site is
     * in this person's own entry.
     */
    fun scopes(mode: String?, machine: Machine, site: EgressSeen.Site, yours: Boolean): List<Scope> {
        val allowed = machine.allowed
        if (!askable(mode, machine) || allowed == null || !isName(site.host) || !EgressSites.unlisted(mode, site)) return emptyList()
        val out = mutableListOf<Scope>()
        if (yours && allowed.yours?.list(site.kind)?.contains(site.host) != true) out += Scope.ME
        // For everybody only where the machine's own list is shown to this person.
        val list = allowed.machine?.list(site.kind)
        if (machine.runs && list != null && site.host !in list) out += Scope.MACHINE
        return out
    }

    /** What this person may stop allowing for this site, by why it is allowed now. */
    fun removable(mode: String?, machine: Machine, site: EgressSeen.Site, yours: Boolean): Scope? {
        if (!askable(mode, machine) || !isName(site.host)) return null
        return when (site.allowedBy) {
            "me" -> if (yours) Scope.ME else null
            "machine" -> if (machine.runs) Scope.MACHINE else null
            else -> null
        }
    }

    /** The reason a site a phone allowed is allowed, or null for any other. */
    fun reason(site: EgressSeen.Site, yours: Boolean): String? = when (site.allowedBy) {
        "machine" -> BECAUSE_MACHINE
        "me" -> if (yours) BECAUSE_YOURS else BECAUSE_THEIRS
        else -> null
    }

    /** One row of the list of what a phone allowed. */
    data class Row(val site: String, val kind: String, val scope: Scope, val who: String?, val yours: Boolean) {
        val id: String get() = "${scope.word}|${who.orEmpty()}|$kind|$site"
        val line: String
            get() {
                val whose = when (scope) {
                    Scope.MACHINE -> EgressAllow.FOR_EVERYONE_ROW
                    Scope.ME -> if (yours) EgressAllow.FOR_YOU_ROW else who?.let { EgressAllow.forThemRow(it) } ?: EgressAllow.FOR_SOMEONE_ROW
                }
                return if (kind == "http") whose + EgressAllow.PLAIN_SUFFIX else whose
            }
    }

    /** Everything a phone allowed that this person is shown: everybody's first, then their own, then others'. */
    fun rows(allowed: EgressAllowed?): List<Row> {
        if (allowed == null) return emptyList()
        val out = mutableListOf<Row>()
        allowed.machine?.let { m ->
            out += m.https.map { Row(it, "https", Scope.MACHINE, null, false) }
            out += m.http.map { Row(it, "http", Scope.MACHINE, null, false) }
        }
        for (p in allowed.people.sortedBy { if (it.you == true) 0 else 1 }) {
            val yours = p.you == true
            out += p.https.map { Row(it, "https", Scope.ME, p.who, yours) }
            out += p.http.map { Row(it, "http", Scope.ME, p.who, yours) }
        }
        return out
    }

    /** Whether this person may stop allowing a row: their own, or everybody's where they run the machine. */
    fun mayStop(row: Row, machine: Machine): Boolean = if (row.scope == Scope.MACHINE) machine.runs else row.yours
}

/**
 * Whether a machine's sessions may reach its own network (protocol 33,
 * docs/egress.md "The machine's own network"): the words, and when the row
 * and its switch are drawn. [MachineLanRow] draws them. iOS's EgressLan in
 * Egress.swift says the same, word for word (test/egress-in-apps.test.js).
 *
 * OFF UNLESS WHOEVER RUNS THE MACHINE TURNS IT ON. A machine on 33 refuses a
 * name that leads to its LAN, carrier-grade NAT and Tailscale addresses, or
 * IPv6 unique local addresses, after the name is looked up; turned on, its
 * sessions reach them through the same proxy. The switch is signed on this
 * phone for that one request, never delegated (`egresslan`).
 *
 * DRAWN ONLY WHERE THE MACHINE SAYS (C-5), as true or false, and its
 * sessions go through a proxy. THE SWITCH ONLY FOR WHOEVER MAY TURN IT
 * (C-2); everybody else sees On or Off, as a value.
 */
object EgressLan {
    /** The first protocol whose machines take `egresslan`. */
    const val SINCE = 33

    // The words (the same on iOS)

    /** L1: the row. */
    const val TITLE = "Sessions may reach this network"
    /** L2, L3: the value, for somebody who may not turn it. */
    const val ON = "On"
    const val OFF = "Off"
    /** L4, L5: the line under it. */
    const val ON_SAYS = "Sessions here can reach the network this machine is on: its LAN, Tailscale and other private addresses."
    const val OFF_SAYS = "Sessions here are refused the network this machine is on: its LAN, Tailscale and other private addresses, even for a site allowed by name."
    /** L6 to L8: the question before turning it on, which says what it opens. */
    const val ASK_ON_TITLE = "Let sessions reach this network?"
    fun askOn(machine: String) =
        "Every person’s sessions on $machine, the ones running now included, will reach the devices on its network: your router, other computers, and anything with a private or Tailscale address. A site allowed by name that leads there is reached too."
    const val TURN_ON = "Let them reach it"
    /** L9 to L11: and before turning it off. */
    const val ASK_OFF_TITLE = "Keep sessions off this network?"
    fun askOff(machine: String) = "Sessions on $machine will be refused its network again, and a connection to it that is open now is closed."
    const val TURN_OFF = "Keep them off"

    // Choosing

    /** Whether the row is drawn: the machine said, and its sessions go through a proxy, which is what keeps them off that network. */
    fun shownOn(mode: String?, lan: Boolean?): Boolean = lan != null && EgressSites.offered(mode)

    fun value(on: Boolean) = if (on) ON else OFF
    fun says(on: Boolean) = if (on) ON_SAYS else OFF_SAYS
}

/**
 * The machine's own network, on its page after Internet for sessions: the
 * switch for whoever may turn it, with the question before it is sent, or
 * the value for anybody else, and the line under it. The machine's answer
 * is the page's ([run] in MachinesScreen.kt), which reads the machine again
 * once it lands: the switch moves when the machine says, never before (C-5).
 * TalkBack reads the row as one: its name, and the switch's own on or off.
 */
@Composable
internal fun MachineLanRow(machine: String, on: Boolean, mayTurn: Boolean, busy: Boolean, turn: (Boolean) -> Unit) {
    var asked by remember(machine) { mutableStateOf<Boolean?>(null) }
    val toggles = if (mayTurn) {
        Modifier.toggleable(value = on, enabled = !busy, role = Role.Switch, onValueChange = { asked = it })
    } else {
        Modifier.semantics(mergeDescendants = true) {}
    }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).then(toggles),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
    ) {
        Text(EgressLan.TITLE, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
        if (mayTurn) Switch(checked = on, onCheckedChange = null, enabled = !busy)
        else Text(EgressLan.value(on), style = Design.Style.bodySmall, color = Design.Palette.ink.now)
    }
    Hint(EgressLan.says(on))
    asked?.let { to ->
        AlertDialog(
            onDismissRequest = { asked = null },
            title = { Text(if (to) EgressLan.ASK_ON_TITLE else EgressLan.ASK_OFF_TITLE) },
            text = { Text(if (to) EgressLan.askOn(machine) else EgressLan.askOff(machine)) },
            confirmButton = {
                QuietButton(if (to) EgressLan.TURN_ON else EgressLan.TURN_OFF, onClick = { asked = null; turn(to) }, destructive = to)
            },
            dismissButton = { QuietButton("Cancel", onClick = { asked = null }) },
        )
    }
}
