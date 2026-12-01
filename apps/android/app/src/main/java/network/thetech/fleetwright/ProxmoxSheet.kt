package network.thetech.fleetwright

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.selection.selectable
import androidx.compose.material3.FilterChip
import androidx.compose.material3.RadioButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Switch
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * Add a Proxmox VE cluster, from this phone or by hand. docs/proxmox.md,
 * "From the phone" and "By hand". The same screen as iOS's AddProxmoxView,
 * in the same words.
 *
 * ONE WAY IN: the node's address and its root password, and Set it up.
 * Asked for: "the route through a machine and main direct route can be
 * combined". The phone tries the node itself first (ProxmoxSsh), so the
 * password goes nowhere but the node: it shows the node's key for the person
 * to check the first time, starts the setup as a unit of its own on the
 * node, and follows it. When the phone cannot reach the node, one of the
 * person's machines that can is asked instead, with the address and password
 * already filled in ([ProxmoxThroughSheet], `auto`), and the password sealed
 * to that machine alone. Either way the screen may close: the line is
 * collected when the app is next open ([ProxmoxDirectHandoff],
 * [ProxmoxThroughHandoff]).
 *
 * BY HAND: the same command in the node's own Shell, and the line it prints
 * pasted here. Either way the line is kept in the vault as
 * `hypervisor:<address>`, and the boxes this person approved pick it up
 * within ten minutes (src/fleet/host/pve-pools.js).
 */
@Composable
internal fun ProxmoxSheet(
    settings: Settings,
    startNode: String = "",
    /** Options to open with, over the remembered ones: the cluster's page asks for the firewall on. */
    startOptions: ProxmoxOptions? = null,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val known = remember { context.getSharedPreferences("proxmox-host-keys", android.content.Context.MODE_PRIVATE) }
    var line by rememberSaveable { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var kept by rememberSaveable { mutableStateOf(false) }
    var result by rememberSaveable { mutableStateOf("") }
    var failed by remember { mutableStateOf(false) }
    val parsed = remember(line) { ProxmoxLine.parse(line) }

    // FROM THIS PHONE. The password is never saveable: it goes when the
    // screen does.
    // The node's address when Add a hypervisor or a cluster's page passed
    // one, else the last one typed here, remembered beside the options.
    // Asked for: "the proxmox page doesn't store its settings everytime I
    // rerun I need to reconfigure things". The password never is.
    var node by rememberSaveable { mutableStateOf(startNode.ifBlank { known.getString("node", null) ?: "" }) }
    // THE VM IDS the fleet's image and machines take, FROM-TO, or empty for
    // the cluster's next free ones, remembered for next time. Asked for:
    // "vmid range user deserves a choice".
    var vmids by remember { mutableStateOf(known.getString("vmids", "") ?: "") }
    val trimmedVmids = vmids.trim().replace('–', '-')
    val vmidsOk = trimmedVmids.isEmpty() || ProxmoxLine.isVmids(trimmedVmids)
    // EVERY OTHER OPTION, remembered for next time as the numbers are, and
    // what a cluster's page asks for laid over them rather than in their place.
    var options by remember {
        val remembered = ProxmoxOptions.load(known.getString("options", null))
        mutableStateOf(startOptions?.over(remembered) ?: remembered)
    }
    var optionsOpen by remember { mutableStateOf(startOptions != null) }
    var password by remember { mutableStateOf("") }
    /** The key the node answered with, waiting on the person's word, or null. */
    var offered by remember { mutableStateOf<String?>(null) }
    /** The key the person checked, which every connection holds the node to. */
    var trusted by remember { mutableStateOf<String?>(null) }
    var since by remember { mutableStateOf<Long?>(null) }
    var progress by remember { mutableStateOf<ProxmoxSsh.Progress?>(null) }
    var sshText by remember { mutableStateOf("") }
    var sshBusy by remember { mutableStateOf(false) }
    /** WHAT THE NODE HAS TO CHOOSE FROM, once read; null before, and the fields are typed in. */
    var choices by remember { mutableStateOf<ProxmoxSsh.Choices?>(null) }
    var choicesBusy by remember { mutableStateOf(false) }
    var choicesText by remember { mutableStateOf("") }
    /** The phone could not reach the node: a machine that can does it. */
    var through by rememberSaveable { mutableStateOf(false) }
    val coordinatorOk = Regex("^https://[A-Za-z0-9.:/_-]+$").matches(settings.coordinatorUrl)

    /** Keep a line, from either path, and say what happens next. */
    suspend fun keep(record: ProxmoxLine.Record) {
        busy = true
        PhoneVault(settings).keepHypervisor(Fleet(settings), record.address, record.json).fold(
            onSuccess = {
                // KEPT HERE TOO, for the console in the app (ProxmoxKept).
                ProxmoxKept.keep(settings, record)
                kept = true
                failed = false
                line = ""
                // WHAT HAPPENS NEXT, AND WHEN: saved, not "added", a claim about
                // the cluster nobody has checked (C-5).
                result = "Saved. Within 10 minutes it appears under New session › Where, as Proxmox at ${record.address}."
            },
            onFailure = {
                failed = true
                result = it.message ?: "Couldn’t save it."
            },
        )
        busy = false
    }

    /** A line a run set up and this phone kept in the vault, said as a line kept by hand is. */
    fun keptThrough(address: String) {
        kept = true
        failed = false
        line = ""
        result = "Saved. Within 10 minutes it appears under New session › Where, as Proxmox at $address."
    }

    // A RUN THIS PHONE STARTED and has not collected, followed again when
    // the screen is opened.
    LaunchedEffect(Unit) {
        val run = ProxmoxDirectHandoff.pending(settings).firstOrNull()
        if (node.isBlank() && since == null && run != null) {
            node = run.address
            trusted = run.fingerprint
            since = run.since
        }
    }

    // FOLLOWING THE RUN through the same look a launch takes
    // (ProxmoxDirectHandoff), every three seconds, so the two never both
    // take its line. A look that fails is said and tried again; the run on
    // the node does not depend on this phone.
    LaunchedEffect(since) {
        if (since == null) return@LaunchedEffect
        val at = node.trim()
        while (since != null && !kept) {
            val looked = ProxmoxDirectHandoff.look(settings, at)
            if (looked == null) {
                if (!ProxmoxDirectHandoff.isPending(settings, at)) {
                    since = null
                    sshText = "No setup running on $at."
                    break
                }
            } else {
                looked.fold(
                    onSuccess = { (p, outcome) ->
                        if (p != null) progress = p
                        sshText = ""
                        when (outcome) {
                            is ProxmoxDirectHandoff.Outcome.Kept -> { keptThrough(outcome.address); since = null }
                            is ProxmoxDirectHandoff.Outcome.Failed -> { sshText = outcome.text; since = null }
                            null -> {}
                        }
                    },
                    onFailure = { sshText = "Reconnecting…" },
                )
            }
            if (since != null) delay(3_000)
        }
    }

    /**
     * PHONE FIRST: the node's key asked for, which is also whether this phone
     * reaches it at all. A node it cannot reach goes to a machine that can. A
     * key checked before goes straight on; any other key is shown to be
     * checked, and nothing is sent until it is.
     */
    /**
     * WHAT THE NODE HAS TO CHOOSE FROM, over the SSH the setup starts on: its
     * key checked as Start checks it, then one read-only command. A key not
     * checked before is offered below and asked again after. Same as iOS.
     */
    suspend fun readChoices() {
        choicesBusy = true
        choicesText = ""
        val at = node.trim()
        if (trusted == null) {
            val answered = ProxmoxSsh.hostKey(at).getOrElse { e ->
                choicesText = ProxmoxWords.choicesFailed(e.message ?: "")
                choicesBusy = false
                return
            }
            if (known.getString(at, null) != answered) {
                offered = answered
                choicesText = ProxmoxWords.CHOICES_KEY
                choicesBusy = false
                return
            }
            trusted = answered
        }
        val key = trusted ?: run { choicesBusy = false; return }
        ProxmoxSsh.runSaying(at, key, password, ProxmoxSsh.CHOICES_FIND).fold(
            onSuccess = { (status, out, err) ->
                val read = ProxmoxSsh.choicesIn(out)
                // THE NODE'S OWN WORDS when it listed nothing: "The node listed
                // no storage or bridges" was said of a node whose pvesh had
                // refused, with the refusal thrown away. Same as iOS.
                val said = ProxmoxSsh.lastSaid(err)
                choicesText = ""
                if (status == 0 && (read.storages.isNotEmpty() || read.bridges.isNotEmpty())) choices = read
                else if (said != null) choicesText = ProxmoxWords.choicesSaid(said)
                else choicesText = ProxmoxWords.CHOICES_NONE
            },
            onFailure = { e -> choicesText = ProxmoxWords.choicesFailed(e.message ?: "") },
        )
        choicesBusy = false
    }

    suspend fun start() {
        sshBusy = true
        sshText = ""
        val at = node.trim()
        if (trusted == null) {
            val answered = ProxmoxSsh.hostKey(at).getOrElse { e ->
                if (coordinatorOk) {
                    through = true
                } else {
                    sshText = "Couldn’t reach $at (${e.message}). Set it up by hand below."
                }
                sshBusy = false
                return
            }
            val remembered = known.getString(at, null)
            if (remembered == answered) {
                trusted = answered
            } else {
                if (remembered != null) sshText = "The node answered with another key than the one checked before. Check it again before going on."
                offered = answered
                sshBusy = false
                return
            }
        }
        val key = trusted ?: run { sshBusy = false; return }
        ProxmoxSsh.run(at, key, password, ProxmoxSsh.NOW).mapCatching { (_, out) -> out.trim().toLong() }.fold(
            onSuccess = { now ->
                // ITS OWN MACHINE, when wanted and there is none to keep: a
                // pin for the address the line will carry, and a secret it
                // asks to join with, written where the script reads them.
                var holderJoin = false
                var replaced = emptyList<String>()
                if (options.holder) {
                    val there = ProxmoxSsh.run(at, key, password, ProxmoxSsh.HOLDER_FIND).getOrNull()?.second?.let(ProxmoxSsh::holdersIn).orEmpty()
                    if (there.isEmpty() || options.holderAgain == true) {
                        if (options.holderAgain == true) replaced = there
                        val address = ProxmoxSsh.run(at, key, password, ProxmoxSsh.ADDRESS_FIND).getOrNull()?.second?.let(ProxmoxSsh::lineAddressOf)
                        if (address == null) {
                            sshText = "The node didn’t say its address, which its own machine is made for. Nothing was started."
                            sshBusy = false
                            return
                        }
                        val (pin, hostId) = Fleet(settings).holderPin(address).getOrElse {
                            sshText = it.message ?: "Your fleet gave no pin for the cluster’s own machine."
                            sshBusy = false
                            return
                        }
                        val secret = HolderJoin.newSecret(settings, HolderJoin.PROXMOX_SETUP)
                        val wrote = ProxmoxSsh.run(at, key, password, ProxmoxSsh.holderJoinCommand(hostId, pin, address, secret)).getOrNull()?.first
                        if (wrote != 0) {
                            sshText = "The pin for its own machine couldn’t be written on the node. Nothing was started."
                            sshBusy = false
                            return
                        }
                        holderJoin = true
                    }
                }
                ProxmoxSsh.run(at, key, password, ProxmoxSsh.startCommand(settings.coordinatorUrl, trimmedVmids, options, holderJoin)).fold(
                    onSuccess = { (status, out) ->
                        if (status == 0) {
                            // THE ONE MADE AGAIN goes from the fleet too, by the
                            // name the fleet gave it, so it does not stay listed:
                            // its VM's name without the setup's mark, whichever
                            // name the VM had (`fw-pve-holder-…`, or the bare one
                            // from before), and nothing for a name somebody gave it.
                            replaced.map { it.removePrefix(ProxmoxSsh.HOLDER_VM_PREFIX) }
                                .filter { Regex("^holder-[0-9a-f]{6}$").matches(it) }.forEach { Fleet(settings).revokeHost(it) }
                            ProxmoxDirectHandoff.started(settings, at, key, now, password)
                            since = now
                        } else {
                            sshText = "The node would not start the setup: ${out.trim().take(300)}"
                        }
                    },
                    onFailure = { sshText = it.message ?: "The setup could not be started." },
                )
            },
            onFailure = { sshText = signInWords(it) },
        )
        sshBusy = false
    }

    // WHEN THIS PHONE CANNOT REACH THE NODE, one of the person's machines
    // that can does it (ProxmoxThrough), with what was typed here already
    // filled in. Drawn in this screen's place, and back to it when closed.
    if (through) {
        ProxmoxThroughSheet(
            settings,
            node,
            password = password,
            vmids = trimmedVmids,
            options = options,
            auto = true,
            // KEPT BY THE MACHINE'S HAND-OFF (ProxmoxThroughHandoff), said
            // here as a line kept by hand is.
            kept = { address ->
                keptThrough(address)
                through = false
            },
            onDismiss = { through = false },
        )
        return
    }

    FullScreen(title = "Add Proxmox VE", onDismiss = { password = ""; onDismiss() }) {
        SectionHead("Set it up")
        OutlinedTextField(
            value = node,
            onValueChange = {
                node = it; offered = null; trusted = null; choices = null; choicesText = ""
                if (it.isNotBlank()) known.edit().putString("node", it.trim()).apply()
            },
            enabled = since == null && !kept,
            label = { Text("The node's address") },
            placeholder = { Text("10.0.0.5") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = password,
            onValueChange = { password = it },
            enabled = since == null && !kept,
            label = { Text("Its root password") },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Password),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = vmids,
            onValueChange = { vmids = it; known.edit().putString("vmids", it.trim()).apply() },
            enabled = since == null && !kept,
            label = { Text("VM IDs, such as 9000-9099 (optional)") },
            placeholder = { Text("9000-9099") },
            singleLine = true,
            isError = !vmidsOk,
            keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, keyboardType = KeyboardType.Ascii),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        if (!vmidsOk) Hint("Two numbers from 100 up with a dash between, the first no larger, such as 9000-9099.", color = Design.Palette.bad.now)
        ProxmoxOptionsBlock(
            options, enabled = since == null && !kept, open = optionsOpen, onOpen = { optionsOpen = it },
            choices = choices, choicesBusy = choicesBusy, choicesText = choicesText,
            onReadChoices = if (node.isNotBlank() && password.isNotEmpty() && since == null) ({ scope.launch { readChoices() } }) else null,
        ) {
            options = it
            known.edit().putString("options", it.saved()).apply()
        }
        val waiting = offered
        when {
            !coordinatorOk -> Hint("Can’t set this up from the phone. Use By hand below.", color = Design.Palette.bad.now)
            waiting != null -> {
                // THE ONE THING TO CHECK, said once and plainly.
                Hint("The node answered with this key. On its console: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub", color = Design.Palette.ink.now)
                SelectionContainer { Text(waiting, style = Design.Style.label, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now) }
                PrimaryButton("It matches", onClick = {
                    known.edit().putString(node.trim(), waiting).apply()
                    trusted = waiting
                    offered = null
                    scope.launch { start() }
                })
            }
            since == null && !kept && node.isNotBlank() && password.isNotEmpty() && vmidsOk && options.problem == null -> PrimaryButton(
                if (sshBusy) "Reaching the node…" else "Set it up",
                enabled = !sshBusy,
                onClick = { scope.launch { start() } },
            )
        }
        progress?.let { p ->
            p.steps.forEach { Hint(ProxmoxSsh.stepWords(it), color = Design.Palette.ink.now) }
            // HOW FAR INTO THE STEP IT IS ON, when the script says: the
            // image's download and build are most of the wait. A bar only
            // for what it measured.
            val part = p.part
            if (part != null && p.running) {
                part.fill?.let { fill ->
                    LinearProgressIndicator(
                        progress = { fill / 1000f },
                        color = Design.Palette.active.now,
                        trackColor = Design.Palette.track.now,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
                Hint(part.text)
            }
            if (since != null) Hint("Running on the node. You can close this screen.")
        }
        if (sshText.isNotBlank()) Hint(sshText, color = if (since != null) Design.Palette.inkDim.now else Design.Palette.bad.now)
        // THE RESULT IN ONE SENTENCE. The route (the phone first, a machine
        // when it cannot reach the node) and the password's custody are in
        // the header comment and docs/proxmox.md.
        Hint("Needs Proxmox VE 9 or newer. Your password goes only to the node.")

        SectionHead("Or by hand, on the node")
        // SELECTABLE, so a long press copies it whole.
        SelectionContainer {
            Text(ProxmoxLine.setupCommand(settings.coordinatorUrl, trimmedVmids), style = Design.Style.label, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now)
        }
        Hint("Run it in Datacenter › node › Shell, then paste what it prints.")
        OutlinedTextField(
            value = line,
            onValueChange = { line = it },
            enabled = !busy && !kept,
            placeholder = { Text("fleetwright-pve:1:…") },
            textStyle = Design.Style.label.copy(fontFamily = FontFamily.Monospace),
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        if (parsed != null) {
            Column {
                Text(parsed.address, style = Design.Style.bodyStrong, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now)
                Hint("Pool ${parsed.pool}, ${parsed.trustWords}")
            }
        } else if (line.isNotBlank()) {
            // SAID AS SOON AS IT IS NOT ONE, so a half-copied line is found
            // before Add, not after.
            Hint("That is not the whole line the setup printed. It starts with fleetwright-pve:1: and is one long line.", color = Design.Palette.bad.now)
        }
        // DRAWN ONLY WHEN THERE IS A LINE TO KEEP (C-2).
        if (parsed != null && !kept) {
            // Quiet: Set it up above is the page's one filled step, and this
            // is the other road to the same place.
            QuietButton(if (busy) "Adding…" else "Add the cluster", onClick = { scope.launch { keep(parsed) } }, enabled = !busy)
        }
        if (result.isNotBlank()) {
            Hint(result, color = if (failed) Design.Palette.bad.now else Design.Palette.ink.now)
            if (kept) OpenRow("Done") { password = ""; onDismiss() }
        }
    }
}

/** A failed sign-in in words: the password, or the network, not a stack trace. */
private fun signInWords(e: Throwable): String {
    val m = e.message ?: ""
    return when {
        m.contains("Exhausted available authentication", ignoreCase = true) || m.contains("auth", ignoreCase = true) && m.contains("fail", ignoreCase = true) ->
            "The node refused that password for root. Root may also have password sign-in turned off in its sshd."
        else -> m.ifBlank { "The node did not answer." }
    }
}

/**
 * The line `fleetwright-pve-setup` prints, read the way the boxes read it
 * (src/fleet/host/pve-pools.js, `parseConnection` and `recordOf`), so a line
 * this phone keeps is one they take. test/pve-pools.test.js holds the prefix,
 * the command and the shapes to the JavaScript.
 */
internal object ProxmoxLine {
    const val PREFIX = "fleetwright-pve:1:"
    const val SCRIPT_URL = "https://raw.githubusercontent.com/TheTechNetwork/Fleetwright/main/install/fleetwright-pve-setup"
    /** The command for the node, naming this phone's fleet, which a closed lab answers names for and lets HTTPS reach. */
    fun setupCommand(coordinator: String): String = "curl -fsSLo /root/fleetwright-pve-setup $SCRIPT_URL && bash /root/fleetwright-pve-setup --coordinator $coordinator"

    /** The same, with the range of machine numbers the person gave, when it is one (`--vmids`, pve-setup.js VMIDS_RE). */
    fun setupCommand(coordinator: String, vmids: String, options: ProxmoxOptions = ProxmoxOptions()): String =
        setupCommand(coordinator) + (if (isVmids(vmids)) " --vmids $vmids" else "") + options.args

    /** FROM-TO, two numbers Proxmox numbers machines with, the first no larger. */
    fun isVmids(s: String): Boolean {
        val m = Regex("^([1-9][0-9]{2,8})-([1-9][0-9]{2,8})$").find(s) ?: return false
        return m.groupValues[1].toLong() <= m.groupValues[2].toLong()
    }

    data class Record(val address: String, val pool: String, val trust: String, val json: String) {
        val trustWords: String get() = if (trust == "public") "trusted by its public certificate" else "trusted by its own CA"
    }

    private val TOKEN = Regex("^[A-Za-z0-9._-]{1,64}@[A-Za-z0-9._-]{1,64}![A-Za-z0-9._-]{1,64}=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
    private val POOL = Regex("^[A-Za-z0-9_-]{1,40}$")
    private val ADDRESS = Regex("^(?:\\[[0-9A-Fa-f:.]{2,45}\\]|[A-Za-z0-9][A-Za-z0-9.-]{0,252})(?::\\d{1,5})?$")

    fun parse(raw: String): Record? {
        // A LINE PASTED FROM A TERMINAL may carry spaces or a break where it
        // wrapped; none belongs in it, so none is kept.
        val s = raw.filterNot { it.isWhitespace() }
        if (!s.startsWith(PREFIX)) return null
        return runCatching {
            val json = String(java.util.Base64.getUrlDecoder().decode(s.removePrefix(PREFIX)), Charsets.UTF_8)
            val o = JSONObject(json)
            if (o.optString("kind") != "proxmox") return null
            val address = o.optString("address")
            val token = o.optString("token")
            val pool = o.optString("pool")
            if (!ADDRESS.matches(address) || !TOKEN.matches(token) || !POOL.matches(pool)) return null
            // HOW TO TRUST THE CLUSTER, or no record: a CA, or a public certificate.
            val trust = when {
                o.optString("ca").startsWith("-----BEGIN CERTIFICATE-----") -> "ca"
                o.optString("trust") == "public" -> "public"
                else -> return null
            }
            Record(address, pool, trust, json)
        }.getOrNull()
    }
}

/** The options' words, the same on iOS (AddProxmoxView.swift, ProxmoxWords). */
internal object ProxmoxWords {
    const val SYSTEMS_HINT = "Each system chosen becomes an image a session's machine can be made from. One already on the cluster is kept, and built again only when asked."
    const val FIREWALL_HINT = "Blocks traffic into the nodes except the web interface, SSH and cluster traffic."
    const val HOLDER_HINT = "A machine on the cluster that stays up and manages it for your fleet, so it doesn’t depend on this phone or a laptop being awake. You approve it once it joins."
    const val EDGE_HINT = "Filters what the cluster’s machines do for threats: the names they look up, and what its threat rules match. Needs about 4 GB free on the node while it’s built."
    // WHAT THE NODE HAS TO CHOOSE FROM (ProxmoxSsh.CHOICES_FIND), the same on iOS.
    const val CHOICES_READ = "List the node’s storage and bridges"
    const val CHOICES_READING = "Reading the node…"
    const val CHOICES_KEY = "Check the node’s key below, then list them again."
    const val CHOICES_NONE = "The node listed no storage or bridges. Type them in, or leave them empty."
    fun choicesFailed(why: String) = "Couldn’t read the node: $why"
    fun choicesSaid(said: String) = "The node didn’t list them: $said. Type them in, or leave them empty."
    const val STORAGE_AUTO = "Found by itself"
    const val BRIDGE_AUTO = "vmbr0"
    fun storage(s: ProxmoxSsh.Storage): String =
        "${s.id} · ${s.type}${if (s.shared) ", shared" else ""}" + (s.free?.let { " · " + bytes(it) + " free" } ?: "")
    /** Decimal units, as iOS's ByteCountFormatter says a disk's size. */
    private fun bytes(n: Long): String = when {
        n >= 1_000_000_000_000 -> String.format(java.util.Locale.ROOT, "%.1f TB", n / 1e12)
        n >= 1_000_000_000 -> "${n / 1_000_000_000} GB"
        else -> "${n / 1_000_000} MB"
    }
    fun bridge(b: ProxmoxSsh.Bridge): String = listOfNotNull(b.name, b.address, b.comment).joinToString(" · ")
    const val EDGE_BLOCK = "Drop what the threat rules match"
    const val EDGE_BLOCK_HINT = "Otherwise it logs it and lets it through."
    const val EDGE_PAIR = "Two edge routers"
    const val EDGE_PAIR_HINT = "One carries the machines while the other restarts or updates."
    // WHAT ITS MACHINES MAY DO FROM CHAT, a Xen Orchestra pool's words. Same as iOS.
    const val GRANTS_HEADER = "Machines made here"
    const val GRANTS_UPDATES = "Update their system from the app"
    const val GRANTS_UPDATES_HINT = "Sessions keep running while it updates."
    const val GRANTS_REBOOT = "Reboot from the app"
    const val GRANTS_REBOOT_HINT = "A reboot ends every session on that machine."
    const val GRANTS_FOOTER = "Applies to new VMs and its own machine when made. Existing ones keep their setting."
    const val HOLDER_NEEDS_IMAGE = "It’s made from the cluster’s Debian image, so one has to be there already."
}

/**
 * EVERY OPTION THE SETUP TAKES, as this phone sets them. Asked for:
 * "Everything should be in app". The script's defaults are the defaults here,
 * and only what differs from them is passed, so a run with nothing changed is
 * the run it always was. The bounds and the flags are pve-setup.js's
 * (pveOptionsOf, optionArgs), the same as iOS (ProxmoxOptions).
 */
internal data class ProxmoxOptions(
    val firewall: Boolean = false,
    /** "keep" the image there, "rebuild" it, or "none" built at all. */
    val image: String = "keep",
    val channel: String = "stable",
    val storage: String = "",
    val bridge: String = "",
    val expireDays: Int = 365,
    val groups: Int = 2,
    val labsOpen: Int = 1,
    val labsClosed: Int = 1,
    /**
     * Which systems the setup builds an image of, by the script's keys
     * (`--images`, its `pinned` table), in the catalogue's order. Debian 13
     * alone is every run before there was a choice, and options saved then.
     */
    val systems: List<String> = listOf("debian-13"),
    /** A MACHINE OF ITS OWN on the cluster (docs/proxmox.md); options saved before there was a choice read as yes. */
    val holder: Boolean = true,
    /** The one there removed and made again, asked for from the cluster's page; never kept for the next run. */
    val holderAgain: Boolean? = null,
    /** AN EDGE ROUTER on the cluster (docs/proxmox.md, "The edge router"); options saved before there was a choice read as yes. */
    val edge: Boolean = true,
    /** It drops what the threat rules match, rather than logging it. */
    val edgeBlock: Boolean = false,
    /** The one there made again, asked for from the cluster's page; never kept for the next run. */
    val edgeAgain: Boolean? = null,
    /** TWO OF THEM, sharing the gateway (docs/proxmox.md, "Two of them"). */
    val edgePair: Boolean = false,
    /**
     * WHAT ITS MACHINES MAY DO FROM CHAT (src/core/grants.js): null is unsaid,
     * and each machine keeps its image's answer, as every run did before there
     * was a choice. Both are set together, the way the script takes them.
     */
    val machineUpdates: Boolean? = null,
    val machineReboot: Boolean? = null,
) {
    /**
     * WHAT A CLUSTER'S PAGE ASKS FOR, laid over the [remembered] options.
     * Every button there opened the page with options that set one or two
     * things, used in place of the remembered ones and saved in their place:
     * storage, bridge, labs, systems, channel, lifetime, groups and grants
     * went back to the defaults, and the run used the defaults too. Only
     * what was asked for is laid: the firewall when asked on, and its own
     * machine or the edge router when asked for.
     *
     * [holder], [edge], [edgeBlock] and [edgePair] are plain Booleans whose
     * defaults cannot be told from not asked (iOS has nil for that), so the
     * ask is read from what MachinesScreen sets beside them: [holderAgain] or
     * [edgeAgain] not null, false to make one and true to make it again. Made
     * again, the router's [edgeBlock] and [edgePair] are the start's whole,
     * false included: they say how the one there is, so a remembered
     * blocking router does not remake a logging one as blocking. Those
     * are the only fields its buttons set. A false is null once laid, which
     * is how the switches and the run read "not again", and neither is saved.
     */
    fun over(remembered: ProxmoxOptions): ProxmoxOptions {
        var o = remembered
        if (firewall) o = o.copy(firewall = true)
        holderAgain?.let { again -> o = o.copy(holder = holder, holderAgain = again.takeIf { it }) }
        edgeAgain?.let { again ->
            o = o.copy(edge = edge, edgeAgain = again.takeIf { it })
            if (again) o = o.copy(edgeBlock = edgeBlock, edgePair = edgePair)
        }
        return o
    }

    /** One answer changed, and the other said too, so both go to the script. Same as iOS. */
    fun withGrants(updates: Boolean? = null, reboot: Boolean? = null) =
        copy(machineUpdates = updates ?: machineUpdates ?: false, machineReboot = reboot ?: machineReboot ?: false)

    /** The script's `--grants`, when both were said: pve-setup.js grantsArg. */
    val grantsArg: String?
        get() {
            val u = machineUpdates ?: return null
            val r = machineReboot ?: return null
            return when {
                u && r -> "upgrades,reboot"
                u -> "upgrades"
                r -> "reboot"
                else -> "none"
            }
        }

    private val trimmedStorage get() = storage.trim()

    fun builds(key: String) = key in systems

    /** One system on or off, the list kept in the catalogue's order. */
    fun withSystem(key: String, on: Boolean) =
        copy(systems = SYSTEMS.map { it.first }.filter { if (it == key) on else it in systems })

    /** Passed only when it is not Debian 13 alone, and never with no image. */
    private val imagesArg: List<String>? get() = if (image == "none" || systems == listOf("debian-13")) null else systems
    private val trimmedBridge get() = bridge.trim()

    /** What is wrong with them, in the script's own words, or null. */
    val problem: String?
        get() = when {
            trimmedStorage.isNotEmpty() && !STORAGE.matches(trimmedStorage) -> "The storage is not a Proxmox VE storage id, such as local-lvm."
            trimmedBridge.isNotEmpty() && !BRIDGE.matches(trimmedBridge) -> "The bridge is not a bridge's name, such as vmbr0."
            labsOpen + labsClosed > 4 -> "Four labs at most, open and closed together."
            image != "none" && systems.isEmpty() -> "Choose at least one system to build, or Do not build one."
            else -> null
        }

    /** The flags for the script, each only when it differs from its default. */
    val args: String
        get() {
            if (problem != null) return ""
            val a = StringBuilder()
            if (firewall) a.append(" --enable-firewall")
            if (image == "rebuild") a.append(" --rebuild-image")
            if (image == "none") a.append(" --no-image")
            imagesArg?.let { a.append(" --images ${it.joinToString(",")}") }
            if (channel == "rolling") a.append(" --channel rolling")
            if (trimmedStorage.isNotEmpty()) a.append(" --storage $trimmedStorage")
            if (trimmedBridge.isNotEmpty()) a.append(" --bridge $trimmedBridge")
            if (expireDays != 365) a.append(" --expire-days $expireDays")
            if (groups != 2) a.append(" --groups $groups")
            if (labsOpen != 1) a.append(" --labs-open $labsOpen")
            if (labsClosed != 1) a.append(" --labs-closed $labsClosed")
            if (edge) a.append(if (edgeBlock) " --edge-block" else " --edge")
            if (edge && edgeAgain == true) a.append(" --edge-again")
            if (edge && edgePair) a.append(" --edge-pair")
            grantsArg?.let { a.append(" --grants $it") }
            return a.toString()
        }

    /** The same for the route through a machine, sealed with the password. */
    fun payload(): JSONObject {
        val p = JSONObject()
        if (problem != null) return p
        if (firewall) p.put("firewall", true)
        if (image == "rebuild") p.put("rebuildImage", true)
        if (image == "none") p.put("noImage", true)
        imagesArg?.let { p.put("images", JSONArray(it)) }
        if (channel == "rolling") p.put("channel", "rolling")
        if (trimmedStorage.isNotEmpty()) p.put("storage", trimmedStorage)
        if (trimmedBridge.isNotEmpty()) p.put("bridge", trimmedBridge)
        if (expireDays != 365) p.put("expireDays", expireDays)
        if (groups != 2) p.put("groups", groups)
        if (labsOpen != 1) p.put("labsOpen", labsOpen)
        if (labsClosed != 1) p.put("labsClosed", labsClosed)
        // ITS OWN MACHINE'S PIN is asked for by the machine running the
        // setup, and its secret added by the screen that sends this.
        if (edge) {
            p.put("edge", true)
            if (edgeBlock) p.put("edgeBlock", true)
            if (edgeAgain == true) p.put("edgeAgain", true)
            if (edgePair) p.put("edgePair", true)
        }
        if (holder) {
            p.put("holder", true)
            if (holderAgain == true) p.put("holderAgain", true)
        }
        val u = machineUpdates
        val r = machineReboot
        if (u != null && r != null) p.put("grants", JSONObject().put("upgrades", u).put("reboot", r))
        return p
    }

    /** Remembered for the next run, as the machine numbers are. */
    fun saved(): String = JSONObject()
        .put("firewall", firewall).put("image", image).put("channel", channel).put("storage", storage).put("bridge", bridge)
        .put("expireDays", expireDays).put("groups", groups).put("labsOpen", labsOpen).put("labsClosed", labsClosed)
        .put("systems", JSONArray(systems)).put("holder", holder).put("edge", edge).put("edgeBlock", edgeBlock).put("edgePair", edgePair)
        .apply { machineUpdates?.let { put("machineUpdates", it) }; machineReboot?.let { put("machineReboot", it) } }
        .toString()

    companion object {
        val STORAGE = Regex("^[A-Za-z][A-Za-z0-9_.-]{0,63}$")
        val BRIDGE = Regex("^[A-Za-z0-9_.-]{1,15}$")
        val LIFETIMES = listOf(30, 90, 180, 365, 730)

        /** Every system the setup can build, in its own order: the catalogue Xen Orchestra pools build from too (src/fleet/host/vm-image.js, IMAGES). */
        val SYSTEMS = listOf(
            "debian-13" to "Debian 13",
            "ubuntu-24.04" to "Ubuntu 24.04 LTS",
            "ubuntu-26.04" to "Ubuntu 26.04 LTS",
        )

        fun load(text: String?): ProxmoxOptions = runCatching {
            val o = JSONObject(text ?: "")
            ProxmoxOptions(
                firewall = o.optBoolean("firewall", false),
                image = o.optString("image", "keep").takeIf { it in listOf("keep", "rebuild", "none") } ?: "keep",
                channel = o.optString("channel", "stable").takeIf { it in listOf("stable", "rolling") } ?: "stable",
                storage = o.optString("storage", ""),
                bridge = o.optString("bridge", ""),
                expireDays = o.optInt("expireDays", 365).takeIf { it in LIFETIMES } ?: 365,
                groups = o.optInt("groups", 2).coerceIn(0, 4),
                labsOpen = o.optInt("labsOpen", 1).coerceIn(0, 4),
                labsClosed = o.optInt("labsClosed", 1).coerceIn(0, 4),
                systems = o.optJSONArray("systems")?.let { a ->
                    val kept = (0 until a.length()).map { a.optString(it) }.toSet()
                    SYSTEMS.map { it.first }.filter { it in kept }
                } ?: listOf("debian-13"),
                holder = o.optBoolean("holder", true),
                edge = o.optBoolean("edge", true),
                edgeBlock = o.optBoolean("edgeBlock", false),
                edgePair = o.optBoolean("edgePair", false),
                machineUpdates = if (o.has("machineUpdates")) o.optBoolean("machineUpdates") else null,
                machineReboot = if (o.has("machineReboot")) o.optBoolean("machineReboot") else null,
            )
        }.getOrDefault(ProxmoxOptions())
    }
}

/** One choice of several, 48dp tall, its radio button saying which is chosen. */
@Composable
private fun PickRow(label: String, selected: Boolean, enabled: Boolean, onPick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).selectable(selected = selected, enabled = enabled, role = Role.RadioButton, onClick = onPick),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected = selected, onClick = null, enabled = enabled)
        Text(label, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
    }
}

/** Every option, folded away until opened: the defaults are what most nodes want, and each says what it changes. */
@Composable
internal fun ProxmoxOptionsBlock(
    options: ProxmoxOptions,
    enabled: Boolean,
    open: Boolean,
    onOpen: (Boolean) -> Unit,
    choices: ProxmoxSsh.Choices? = null,
    choicesBusy: Boolean = false,
    choicesText: String = "",
    onReadChoices: (() -> Unit)? = null,
    onChange: (ProxmoxOptions) -> Unit,
) {
    OpenRow(if (open) "Options ▾" else "Options") { onOpen(!open) }
    if (!open) return
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("Turn on the datacenter firewall", style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
        Switch(checked = options.firewall, onCheckedChange = { onChange(options.copy(firewall = it)) }, enabled = enabled)
    }
    Hint(ProxmoxWords.FIREWALL_HINT)
    Hint("Machine images", Design.Palette.ink.now)
    Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
        listOf("keep" to "Keep what is there", "rebuild" to "Build them again", "none" to "Do not build one").forEach { (k, label) ->
            FilterChip(selected = options.image == k, onClick = { onChange(options.copy(image = k)) }, enabled = enabled, label = { Text(label) })
        }
    }
    if (options.image != "none") {
        ProxmoxOptions.SYSTEMS.forEach { (key, name) ->
            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(name, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
                Switch(checked = options.builds(key), onCheckedChange = { onChange(options.withSystem(key, it)) }, enabled = enabled)
            }
        }
        Hint(ProxmoxWords.SYSTEMS_HINT)
    }
    Hint("Updates for its machines", Design.Palette.ink.now)
    Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
        listOf("stable" to "Stable", "rolling" to "Rolling").forEach { (k, label) ->
            FilterChip(selected = options.channel == k, onClick = { onChange(options.copy(channel = k)) }, enabled = enabled, label = { Text(label) })
        }
    }
    // PICKED FROM WHAT THE NODE HAS, once it is read; typed in only when it
    // could not be. Same as iOS.
    if (choices != null && choices.storages.isNotEmpty()) {
        Hint("Storage", Design.Palette.ink.now)
        PickRow(ProxmoxWords.STORAGE_AUTO, options.storage.isEmpty(), enabled) { onChange(options.copy(storage = "")) }
        choices.storages.forEach { s -> PickRow(ProxmoxWords.storage(s), options.storage == s.id, enabled) { onChange(options.copy(storage = s.id)) } }
    } else {
        OutlinedTextField(
            value = options.storage, onValueChange = { onChange(options.copy(storage = it)) }, enabled = enabled,
            label = { Text("Storage (found by itself when empty)") }, singleLine = true,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Ascii),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
    }
    if (choices != null && choices.bridges.isNotEmpty()) {
        Hint("Bridge", Design.Palette.ink.now)
        PickRow(ProxmoxWords.BRIDGE_AUTO, options.bridge.isEmpty(), enabled) { onChange(options.copy(bridge = "")) }
        choices.bridges.forEach { b -> PickRow(ProxmoxWords.bridge(b), options.bridge == b.name, enabled) { onChange(options.copy(bridge = b.name)) } }
    } else {
        OutlinedTextField(
            value = options.bridge, onValueChange = { onChange(options.copy(bridge = it)) }, enabled = enabled,
            label = { Text("Bridge (vmbr0 when empty)") }, singleLine = true,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Ascii),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
    }
    if (choices == null && onReadChoices != null) {
        OpenRow(if (choicesBusy) ProxmoxWords.CHOICES_READING else ProxmoxWords.CHOICES_READ) { if (!choicesBusy) onReadChoices() }
        if (choicesText.isNotEmpty()) Hint(choicesText)
    }
    Hint("Access expires after", Design.Palette.ink.now)
    Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
        ProxmoxOptions.LIFETIMES.forEach { d ->
            FilterChip(selected = options.expireDays == d, onClick = { onChange(options.copy(expireDays = d)) }, enabled = enabled, label = { Text("$d days") })
        }
    }
    CountRow("Group networks", options.groups, enabled) { onChange(options.copy(groups = it)) }
    CountRow("Open labs", options.labsOpen, enabled) { onChange(options.copy(labsOpen = it)) }
    CountRow("Closed labs", options.labsClosed, enabled) { onChange(options.copy(labsClosed = it)) }
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("An edge router", style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
        Switch(checked = options.edge, onCheckedChange = { onChange(options.copy(edge = it, edgeAgain = if (it) options.edgeAgain else null)) }, enabled = enabled)
    }
    Hint(ProxmoxWords.EDGE_HINT)
    if (options.edge) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(ProxmoxWords.EDGE_BLOCK, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
            Switch(checked = options.edgeBlock, onCheckedChange = { onChange(options.copy(edgeBlock = it)) }, enabled = enabled)
        }
        Hint(ProxmoxWords.EDGE_BLOCK_HINT)
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(ProxmoxWords.EDGE_PAIR, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
            Switch(checked = options.edgePair, onCheckedChange = { onChange(options.copy(edgePair = it)) }, enabled = enabled)
        }
        Hint(ProxmoxWords.EDGE_PAIR_HINT)
        if (options.edgeAgain != null) {
            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(HypervisorWords.MAKE_EDGE_AGAIN, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
                Switch(checked = options.edgeAgain == true, onCheckedChange = { onChange(options.copy(edgeAgain = it)) }, enabled = enabled)
            }
            Hint(HypervisorWords.MAKE_EDGE_AGAIN_FOOTER)
        }
    }
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("A machine of its own", style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
        Switch(checked = options.holder, onCheckedChange = { onChange(options.copy(holder = it, holderAgain = if (it) options.holderAgain else null)) }, enabled = enabled)
    }
    Hint(ProxmoxWords.HOLDER_HINT)
    if (options.holder && options.image == "none") Hint(ProxmoxWords.HOLDER_NEEDS_IMAGE)
    // MADE AGAIN only when the cluster's page asked; on here so it can still
    // be turned off before Set it up.
    if (options.holder && options.holderAgain != null) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(HypervisorWords.MAKE_OWN_AGAIN, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
            Switch(checked = options.holderAgain == true, onCheckedChange = { onChange(options.copy(holderAgain = it)) }, enabled = enabled)
        }
        Hint(HypervisorWords.MAKE_OWN_AGAIN_FOOTER)
    }
    // WHAT ITS MACHINES MAY DO FROM CHAT, in a Xen Orchestra pool's words:
    // updates and reboot, put in the line every box reads, and in its own
    // machine. Asked for: "no way to allow updates and reboots for proxmox
    // vms those exist in xen". Same as iOS.
    Text(ProxmoxWords.GRANTS_HEADER, style = Design.Style.bodyStrong, color = Design.Palette.ink.now, modifier = Modifier.padding(top = Design.Space.insideTight))
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(ProxmoxWords.GRANTS_UPDATES, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
        Switch(checked = options.machineUpdates == true, onCheckedChange = { onChange(options.withGrants(updates = it)) }, enabled = enabled)
    }
    Hint(ProxmoxWords.GRANTS_UPDATES_HINT)
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(ProxmoxWords.GRANTS_REBOOT, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
        Switch(checked = options.machineReboot == true, onCheckedChange = { onChange(options.withGrants(reboot = it)) }, enabled = enabled)
    }
    Hint(ProxmoxWords.GRANTS_REBOOT_HINT)
    Hint(ProxmoxWords.GRANTS_FOOTER)
    options.problem?.let { Hint(it, Design.Palette.bad.now) }
}

/** A count from 0 to 4, with a step down and up. */
@Composable
private fun CountRow(label: String, value: Int, enabled: Boolean, onChange: (Int) -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text("$label: $value", style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
        QuietButton("−", onClick = { onChange(value - 1) }, enabled = enabled && value > 0)
        QuietButton("+", onClick = { onChange(value + 1) }, enabled = enabled && value < 4)
    }
}
