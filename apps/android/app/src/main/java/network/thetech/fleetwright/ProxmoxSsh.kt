package network.thetech.fleetwright

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import net.schmizz.sshj.DefaultConfig
import net.schmizz.sshj.SSHClient
import net.schmizz.sshj.common.Buffer
import net.schmizz.sshj.common.IOUtils
import net.schmizz.sshj.transport.verification.HostKeyVerifier
import org.bouncycastle.jce.provider.BouncyCastleProvider
import java.security.MessageDigest
import java.security.PublicKey
import java.security.Security
import java.util.Base64
import java.util.concurrent.TimeUnit

/**
 * THE PROXMOX SETUP RUN FROM THIS PHONE, over SSH to the node as root.
 * docs/proxmox.md, "From the phone". The same steps as iOS's ProxmoxSSH, and
 * the same commands, which test/pve-pools.test.js holds equal.
 *
 * THE ROOT PASSWORD GOES FROM THIS PHONE TO THE NODE AND NOWHERE ELSE. No
 * machine of the fleet is in the path, so there is nothing to seal it to and
 * nobody but the node to read it; it lives in the screen's memory while the
 * screen is open.
 *
 * THE NODE IS WHO IT SAYS ONLY ONCE ITS KEY IS. The first connection reads the
 * host key and goes no further; the person compares its fingerprint with the
 * node's console, and only then is the password sent, to a node holding that
 * key and no other. The fingerprint is kept for the address, so a later run
 * goes straight through, and a different key is refused and said.
 *
 * THE JOB OUTLIVES THE CONNECTION. The setup takes minutes, mostly building
 * the image, and a phone locks: it runs under `systemd-run` as a unit of its
 * own, and the phone asks it how far it has got rather than holding a pipe
 * open. The line it ends with, which is the token, is written to a file only
 * root reads and never printed, so the journal the phone reads never holds it.
 */
internal object ProxmoxSsh {
    init {
        // ANDROID'S OWN "BC" IS A CUT-DOWN BOUNCYCASTLE that lacks what sshj
        // asks for (curve25519, among others); the full one takes its name.
        Security.removeProvider("BC")
        Security.insertProviderAt(BouncyCastleProvider(), 1)
    }

    const val UNIT = "fleetwright-pve-setup"
    const val LINE_FILE = "/root/.fleetwright-pve-line"

    /** The node's clock at the start, so the journal is read from this run alone. */
    const val NOW = "date +%s"

    /**
     * Start the setup as a unit of its own, with the command the phone shows
     * for running it by hand, and the line to a file. A run already going is
     * stopped first: the person asked again.
     */
    fun startCommand(coordinator: String, vmids: String = "", options: ProxmoxOptions = ProxmoxOptions(), holderJoin: Boolean = false): String {
        // ITS OWN MACHINE only with the file its pin was written to, and made
        // again only then: the script refuses one without the other.
        val holder = if (holderJoin) " " + HOLDER_JOIN_FLAG + " " + HOLDER_JOIN_FILE + (if (options.holderAgain == true) " " + HOLDER_AGAIN_FLAG else "") else ""
        val run = ProxmoxLine.setupCommand(coordinator, vmids, options) + holder + " --line-file $LINE_FILE"
        return "systemctl stop $UNIT 2>/dev/null; systemctl reset-failed $UNIT 2>/dev/null; rm -f $LINE_FILE; " +
            "systemd-run --unit=$UNIT --collect /bin/bash -c '$run'"
    }

    /**
     * How far it has got: its step and error lines since `since`, the last
     * `fleetwright-part:` line of the step it is on, whether it runs, and
     * whether the line is there.
     */
    fun pollCommand(since: Long): String =
        "journalctl -u $UNIT --since @$since -o cat --no-pager | " +
            "awk '/^fleetwright-(step|error):/ {print} /^fleetwright-step:/ {p=0} /^fleetwright-part:/ {p=$0} END {if (p) print p}'; " +
            "echo \"state=$(systemctl is-active $UNIT)\"; test -f $LINE_FILE && echo line=ready"

    /** The line, read once and removed. */
    const val TAKE_LINE = "cat $LINE_FILE && rm -f $LINE_FILE"

    // A MACHINE OF ITS OWN (docs/proxmox.md): pve-setup.js's commands, which
    // test/pvesetup-in-apps.test.js holds equal.

    /** Where the pin and name it joins with are written; the script removes it. */
    const val HOLDER_JOIN_FILE = "/root/.fleetwright-holder-join"
    /** The script's flags for it, by themselves. */
    const val HOLDER_JOIN_FLAG = "--holder-join"
    const val HOLDER_AGAIN_FLAG = "--holder-again"
    /** The cluster's guests, to see whether it has one already. */
    const val HOLDER_FIND = "pvesh get /cluster/resources --type vm --output-format json"
    /**
     * THE MARK THE SETUP PUTS BEFORE ITS OWN MACHINE'S FLEET NAME on the
     * cluster: `holder-e3352d` is the VM fw-pve-holder-e3352d, and one made
     * before that is renamed so by the next run (holder-join.js,
     * HOLDER_VM_PREFIX). Its fleet name is the VM's without it.
     */
    const val HOLDER_VM_PREFIX = "fw-pve-"
    /** The node's first address, which the line will carry with port 8006. */
    const val ADDRESS_FIND = "hostname -I | awk '{print \$1}'"

    /**
     * WHAT THE NODE HAS TO CHOOSE FROM: its disk storages and its bridges, as
     * pve-setup.js's CHOICES_FIND asks, so the options are picked from a list
     * rather than typed blind. test/pve-choices-in-apps.test.js holds it equal.
     */
    const val CHOICES_FIND = "n=\"\$(hostname)\"; printf 'storage: '; pvesh get \"/nodes/\$n/storage\" --content images --enabled 1 --output-format json; echo; printf 'bridges: '; pvesh get \"/nodes/\$n/network\" --type any_bridge --output-format json; echo"

    data class Storage(val id: String, val type: String, val free: Long?, val shared: Boolean)
    data class Bridge(val name: String, val address: String?, val comment: String?)
    data class Choices(val storages: List<Storage> = emptyList(), val bridges: List<Bridge> = emptyList())

    /** [CHOICES_FIND]'s answer, read as pve-setup.js's choicesOf reads it. */
    fun choicesIn(out: String): Choices {
        fun line(key: String): List<org.json.JSONObject> {
            val row = out.lines().firstOrNull { it.startsWith("$key: ") }?.removePrefix("$key: ") ?: return emptyList()
            val a = runCatching { org.json.JSONArray(row) }.getOrNull() ?: return emptyList()
            return (0 until a.length()).mapNotNull { a.optJSONObject(it) }
        }
        fun number(o: org.json.JSONObject, k: String): Long? = if (o.has(k)) o.optString(k).toDoubleOrNull()?.toLong() else null
        val storages = line("storage").mapNotNull { s ->
            val id = s.optString("storage")
            if (!ProxmoxOptions.STORAGE.matches(id) || (number(s, "active") ?: 1L) == 0L) null
            else Storage(id, s.optString("type"), number(s, "avail"), number(s, "shared") == 1L)
        }.sortedBy { it.id }
        val bridges = line("bridges").mapNotNull { b ->
            val name = b.optString("iface")
            if (!ProxmoxOptions.BRIDGE.matches(name)) null
            else Bridge(
                name,
                listOf(b.optString("cidr"), b.optString("address")).firstOrNull { it.isNotEmpty() },
                b.optString("comments").trim().takeIf { it.isNotEmpty() }?.take(80),
            )
        }.sortedBy { it.name }
        return Choices(storages, bridges)
    }

    /** Its own machines in [HOLDER_FIND]'s answer: outside the pool, not templates, tagged `fleetwright-holder`. */
    fun holdersIn(out: String): List<String> {
        val all = runCatching { org.json.JSONArray(out.trim()) }.getOrNull() ?: return emptyList()
        return (0 until all.length()).mapNotNull { all.optJSONObject(it) }.filter { v ->
            v.optString("type") == "qemu" && v.optString("pool") != "fleetwright" && v.optInt("template", 0) != 1 &&
                v.optString("tags").split(';', ',', ' ').contains("fleetwright-holder")
        }.map { it.optString("name") }
    }

    /** The address the line will carry, from [ADDRESS_FIND]'s answer, or null. */
    fun lineAddressOf(out: String): String? {
        val ip = out.trim().split(Regex("\\s+")).firstOrNull().orEmpty()
        return if (ip.length in 2..45 && ip.all { it.isLetterOrDigit() && it.lowercaseChar() in "0123456789abcdef" || it == '.' || it == ':' }) "$ip:8006" else null
    }

    /** The file written root-only in one command: the JSON in base64, so nothing in it reaches the shell as words. */
    fun holderJoinCommand(hostId: String, pin: String, address: String, secret: String?): String {
        val join = org.json.JSONObject().put("hostId", hostId).put("pin", pin).put("address", address)
        if (secret != null) join.put("secret", secret)
        return "umask 077; printf %s ${Base64.getEncoder().encodeToString(join.toString().toByteArray())} | base64 -d >$HOLDER_JOIN_FILE"
    }

    /** What a poll said; [part] is how far into the step it is on, null when it said nothing of this step. */
    data class Progress(val steps: List<String>, val error: String?, val running: Boolean, val lineReady: Boolean, val part: Part? = null)

    /** [fill] in thousandths, or null when the script measured nothing, and what it is doing. pve-setup.js, partOf, reads it the same way. */
    data class Part(val fill: Int?, val text: String)

    fun progressOf(out: String): Progress {
        val lines = out.lines()
        val afterStep = lines.indexOfLast { it.startsWith("fleetwright-step: ") } + 1
        return Progress(
            steps = lines.filter { it.startsWith("fleetwright-step: ") }.map { it.removePrefix("fleetwright-step: ").trim() },
            error = lines.lastOrNull { it.startsWith("fleetwright-error: ") }?.removePrefix("fleetwright-error: ")?.trim(),
            running = lines.any { it == "state=active" || it == "state=activating" },
            lineReady = lines.any { it == "line=ready" },
            part = lines.drop(afterStep).lastOrNull { it.startsWith("fleetwright-part: ") }?.let(::partOf),
        )
    }

    /** One `fleetwright-part:` line, or null for one not shaped as the script writes it. */
    fun partOf(line: String): Part? {
        val m = Regex("^fleetwright-part: (-|\\d{1,4}) (.+)$").find(line.trim()) ?: return null
        val text = m.groupValues[2].replace(Regex("[\\u0000-\\u001f\\u007f]+"), " ").trim().take(160)
        return Part(if (m.groupValues[1] == "-") null else minOf(1000, m.groupValues[1].toInt()), text)
    }

    /** A step as the person reads it. */
    fun stepWords(step: String): String = when (step) {
        "pool" -> "The pool"
        "user" -> "The user and its roles"
        "token" -> "Its token"
        "fence" -> "The firewall group"
        "networks" -> "Lab and group networks"
        "image" -> "The machine image, which takes a few minutes"
        "holder" -> "Its own machine"
        "edge" -> "The edge router, which takes a few minutes"
        "line" -> "Saving the token"
        "done" -> "Done"
        else -> step
    }

    /** A key's fingerprint as `ssh-keygen -lf` prints it: SHA256 and unpadded base64. */
    fun fingerprint(key: PublicKey): String {
        val blob = Buffer.PlainBuffer().putPublicKey(key).compactData
        return "SHA256:" + Base64.getEncoder().withoutPadding().encodeToString(MessageDigest.getInstance("SHA-256").digest(blob))
    }

    /** Address and port, as typed: `host`, `host:port`, or `[v6]:port`. */
    fun hostAndPort(address: String): Pair<String, Int> {
        val a = address.trim()
        Regex("^\\[([^\\]]+)\\](?::(\\d+))?$").find(a)?.let { return it.groupValues[1] to (it.groupValues[2].toIntOrNull() ?: 22) }
        val i = a.lastIndexOf(':')
        return if (i > 0 && a.indexOf(':') == i) a.substring(0, i) to (a.substring(i + 1).toIntOrNull() ?: 22) else a to 22
    }

    /** The node's host key, without signing in: the first look. */
    suspend fun hostKey(address: String): Result<String> = withContext(Dispatchers.IO) {
        runCatching {
            val (host, port) = hostAndPort(address)
            var seen: String? = null
            val ssh = SSHClient(DefaultConfig())
            ssh.connectTimeout = 10_000
            ssh.addHostKeyVerifier(object : HostKeyVerifier {
                override fun verify(hostname: String, port: Int, key: PublicKey): Boolean {
                    seen = fingerprint(key)
                    return false
                }
                override fun findExistingAlgorithms(hostname: String, port: Int): List<String> = emptyList()
            })
            runCatching { ssh.connect(host, port) }
            runCatching { ssh.disconnect() }
            seen ?: error("$host:$port did not answer as an SSH server.")
        }
    }

    /**
     * The last line a command wrote to its error output that says something,
     * as one printable line of at most 200 characters, or null. Same as iOS.
     */
    fun lastSaid(err: String): String? =
        err.lines().map { line -> line.filter { it.code >= 32 && it.code != 127 }.trim() }.lastOrNull { it.isNotEmpty() }?.take(200)

    /**
     * Run one command as root on the node, with the key it must hold. Answers
     * the output and the exit status.
     */
    suspend fun run(address: String, fingerprint: String, password: String, command: String): Result<Pair<Int, String>> =
        runSaying(address, fingerprint, password, command).map { (status, out, _) -> status to out }

    /**
     * The same, with what the command wrote to its error output beside what
     * it printed. FOR A COMMAND WHOSE OWN WORDS ARE THE ONLY SIGN IT FAILED:
     * [CHOICES_FIND] ends in `echo`, so it exits 0 whatever `pvesh` said, and
     * the sheet read an empty answer as a node with nothing to list, while
     * the node had said why on its error output and nobody heard it. Same as iOS.
     */
    suspend fun runSaying(address: String, fingerprint: String, password: String, command: String): Result<Triple<Int, String, String>> = withContext(Dispatchers.IO) {
        runCatching {
            val (host, port) = hostAndPort(address)
            val ssh = SSHClient(DefaultConfig())
            ssh.connectTimeout = 10_000
            ssh.timeout = 60_000
            var other: String? = null
            ssh.addHostKeyVerifier(object : HostKeyVerifier {
                override fun verify(hostname: String, port: Int, key: PublicKey): Boolean {
                    val f = fingerprint(key)
                    if (f != fingerprint) other = f
                    return f == fingerprint
                }
                override fun findExistingAlgorithms(hostname: String, port: Int): List<String> = emptyList()
            })
            try {
                try {
                    ssh.connect(host, port)
                } catch (e: Exception) {
                    other?.let { error("$host answered with another key ($it) than the one you checked. Nothing was sent.") }
                    throw e
                }
                ssh.authPassword("root", password)
                ssh.startSession().use { session ->
                    val cmd = session.exec(command)
                    val out = IOUtils.readFully(cmd.inputStream).toString(Charsets.UTF_8.name())
                    // Kept apart from `out`, so a warning never lands inside a
                    // line the sheet parses.
                    val err = IOUtils.readFully(cmd.errorStream).toString(Charsets.UTF_8.name())
                    cmd.join(60, TimeUnit.SECONDS)
                    Triple(cmd.exitStatus ?: -1, out, err)
                }
            } finally {
                runCatching { ssh.disconnect() }
            }
        }
    }
}
