package network.thetech.fleetwright

import androidx.compose.material3.Text
import androidx.compose.runtime.Composable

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
internal fun MachineEgressSection(egress: String?, why: String?) {
    SectionHead(EgressWords.TITLE)
    Text(
        EgressWords.row(egress),
        style = Design.Style.body,
        color = if (egress == null) Design.Palette.inkDim.now else Design.Palette.ink.now,
    )
    Hint(EgressWords.line(egress, why))
    EgressWords.why(egress)?.let { Details(it) }
}
