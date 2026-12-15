package network.thetech.fleetwright

/**
 * A join token, as this phone makes and shows one: Add a machine, Set up a
 * machine later (docs/auth-and-join.md, "Join tokens").
 *
 * A PIN THAT DOES NOT HAVE TO BE TYPED IN TEN MINUTES. A token adds one new
 * machine, under the name the person gives it, for an hour, a day or a week,
 * from an install command, a deb preseed or cloud-init at first boot, with
 * nobody there. The fleet makes it, holds it to that name and one use, and
 * takes the host out again if a copy is ever presented after the machine
 * (src/fleet/coordinator/join-tokens.js).
 *
 * SHOWN ONCE. Only the reply that makes it carries the token; the list of
 * waiting ones names the machine and the time, and nothing that would add it.
 *
 * OFFERED ONLY WHERE IT EXISTS (C-2). Add a machine asks for the waiting list
 * first, and a fleet that does not answer it (an older one answers 404) is
 * shown nothing at all: no section, no button, no error.
 *
 * The words are the iPhone's (JoinToken.swift), one list in
 * test/helpers/join-token-words.js that test/join-token-android-in-apps.test.js
 * holds this phone to.
 */
object JoinToken {
    /** The coordinator's shape for one: `fwj_`, a twelve-hex id, a forty-eight-hex secret. */
    val TOKEN_PATTERN = Regex("""^fwj_[0-9a-f]{12}_[0-9a-f]{48}$""")

    /** A machine's name as the coordinator takes one, every character inert in a shell. */
    val NAME_PATTERN = Regex("""^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$""")

    const val SECTION = "Set up a machine later"
    const val OPEN = "New join token"
    const val EXPLAIN = "For a machine nobody will be at when it installs: an image build, cloud-init or a script. It joins once, by itself, under the name you give it here."
    const val NAME_LABEL = "Machine name"
    const val NAME_PROMPT = "The name it joins as"
    const val NAME_PROBLEM = "Letters, digits, dot, dash and underscore, starting with a letter or digit, up to 64."
    const val LIFE_LABEL = "Works for"
    const val ACCOUNT_LABEL = "Account it runs as"
    const val ACCOUNT_PROMPT = "Blank for whoever runs the install"
    const val MAKE = "Make join token"
    const val INSTALL_LABEL = "On the machine, as root:"
    const val CLOUD_LABEL = "Or as its cloud-init, for its first boot:"
    const val COPY_INSTALL = "Copy install command"
    const val COPY_CLOUD = "Copy cloud-init"
    const val COPY_TOKEN = "Copy join token"
    const val COPIED = "Copied"
    const val SHOWN_ONCE = "Shown once. Copy it now: your fleet keeps no copy it can show again."
    const val WAITING = "Waiting to join"
    const val NONE_WAITING = "None waiting."
    const val CANCEL = "Cancel"

    /** The one sentence the design turns on: one machine, one name, until a time, and where it must never go. */
    fun warning(name: String, until: String): String =
        "Anyone with this can add a machine named $name to your fleet until $until. Put it in that one machine's setup, never in an image others start from."

    fun until(whenText: String): String = "Until $whenText"

    /** A fleet that gave no install command: the token by itself, spent on a machine already installed. */
    fun noInstall(token: String): String = "On that machine: fleetwright-sidecar enrol $token"

    /** A life on offer, in the coordinator's hours. */
    data class Life(val hours: Int, val words: String)

    /** An hour, a day, a week. A day unless the person says otherwise, as the coordinator's own default is. */
    val LIVES = listOf(Life(1, "1 hour"), Life(24, "1 day"), Life(168, "7 days"))
    const val DEFAULT_HOURS = 24

    fun isToken(value: String): Boolean = TOKEN_PATTERN.matches(value)

    /** Why this name will not do, or null. Blank is null: the button waits for a name. */
    fun nameProblem(typed: String): String? {
        val name = typed.trim()
        if (name.isEmpty()) return null
        return if (NAME_PATTERN.matches(name)) null else NAME_PROBLEM
    }

    /** Whether the button may be offered for this name (C-2). The account is checked beside it, as the pin's is. */
    fun canMake(name: String): Boolean = name.isNotBlank() && nameProblem(name) == null

    /**
     * The install command, kept only when it carries this token as an
     * environment variable and nowhere else: never in the address, never
     * twice. Anything else shows no command (C-5).
     */
    fun checkedInstall(line: String?, token: String): String? {
        if (line == null || !isToken(token) || !line.startsWith("curl -fsSL ") || line.contains('?')) return null
        val parts = line.split(token)
        if (parts.size != 2 || !parts[0].endsWith("FLEETWRIGHT_JOIN_TOKEN=") || parts[1] != " /bin/sh") return null
        return line
    }

    /** The cloud-init a first boot runs: the reply's own when it is one, or else made from the install command. */
    fun cloudInit(reply: String?, install: String?, token: String): String? {
        if (reply != null && reply.startsWith("#cloud-config\n") && reply.split(token).size == 2) return reply
        val line = checkedInstall(install, token) ?: return null
        return cloudInitFromInstall(line)
    }

    /**
     * runcmd runs as root, so the command without sudo, single-quoted for
     * YAML. A command with a quote in it makes nothing.
     */
    fun cloudInitFromInstall(line: String): String? {
        if (line.contains('\'') || !line.contains(" | sudo ")) return null
        val asRoot = line.replaceFirst(" | sudo ", " | ")
        return "#cloud-config\nruncmd:\n  - '$asRoot'\n"
    }
}
