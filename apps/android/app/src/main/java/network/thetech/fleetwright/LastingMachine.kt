package network.thetech.fleetwright

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

// A LASTING MACHINE (protocol 32, docs/hypervisors.md "A lasting machine"):
// a VM made from this phone on your own Proxmox VE cluster or Xen Orchestra
// pool, with nested virtualization on, that joins the fleet like a machine
// you set up yourself and stays until you remove it.
//
// WHERE IT SHOWS: a section on the hypervisor's page (LastingSection), the
// page that makes one (LastingMachinePage), and two facts on the machine's
// own page (LastingHostSection). The words are LastingWords, the same table
// on iOS (LastingMachineSheet.swift); test/lasting-in-apps.test.js holds the
// two equal.
//
// OFFERED ONLY WHERE IT WORKS (C-2): "Make a lasting machine" is drawn only
// when the fleet named a machine that can make one (`lastingBy`) and said
// nothing stands in the way (`lastingWhy` null). Everywhere else one line
// says why, in the place the button would be. Delete is drawn only where a
// machine can be asked to remove it. Nothing from an older coordinator draws
// no section.
//
// SIGNED HERE, FOR THE ONE MACHINE THE FLEET NAMED: a machine takes it only
// signed by you, on this phone, for that request, never under a delegation
// (intent-signature.js NEVER_DELEGATED_VERBS).
//
// MOTION: the list's rows crossfade when the fleet's answer changes; nothing
// else moves. Same as iOS.

/** Every sentence the feature says, the same on iOS. */
object LastingWords {
    const val HEADER = "Lasting machines"
    const val MAKE = "Make a lasting machine"
    const val NONE = "None yet. A lasting machine joins the fleet like a machine you set up yourself, can run microVMs, and stays until you remove it."
    const val HOW_TO_TURN_ON = "How to turn it on"
    const val SET_UP_TO_CHECK = "Set it up again to check"

    /** Why no lasting machine can be made here, in place of the button. */
    fun why(code: String?, kind: String, node: String?, box: String?): String? {
        val at = node ?: "its node"
        val who = box ?: "The machine managing it"
        return when (code) {
            "nested_off" -> "Nested virtualization is off at $at, so a machine here couldn’t run microVMs."
            "nested_unknown" ->
                if (kind == "proxmox") "This cluster was set up before Fleetwright checked for nested virtualization."
                else "Xen Orchestra didn’t say whether this pool’s hosts have hardware virtualization."
            "no_hvm" -> "A host in this pool has no hardware virtualization, so a machine here couldn’t run microVMs."
            "outdated" -> "$who needs updating before it can make lasting machines."
            "unreachable" -> "Can’t see this hypervisor right now: no machine managing it reached it on its last look."
            "no_image" -> "There is no machine image here to make one from. Set it up again to build one."
            else -> null
        }
    }

    /** One machine's line: its name, state and size. */
    fun row(name: String, state: String?, cpus: Int?, memoryGB: Int?, diskGB: Int?): String {
        val parts = mutableListOf(name)
        state?.let { parts.add(it) }
        cpus?.let { parts.add("$cpus CPUs") }
        memoryGB?.let { parts.add("$memoryGB GB") }
        diskGB?.let { parts.add("$diskGB GB disk") }
        return parts.joinToString(" · ")
    }

    /** Where its network is. */
    fun behind(behind: String?, network: String?, kind: String): String? = when (behind) {
        "edge" -> "Behind the edge router"
        "fence" -> if (kind == "proxmox") "Behind the cluster’s firewall" else "Fenced from the machines beside it"
        "chosen" -> network?.let { "On $network" }
        else -> null
    }

    const val JOINING = "Joining"
    const val NOT_JOINED = "Didn’t join, and its join token has run out. Delete it and make it again."
    const val NOT_IN_FLEET = "Not in the fleet"

    const val REMOVE = "Delete"
    fun removeTitle(name: String): String = "Delete $name?"
    fun removeMessage(address: String): String =
        "This deletes its VM on $address, disk and all, and takes it out of the fleet. Any session on it ends. This can’t be undone."
    const val CANCEL = "Cancel"

    // The page that makes one.
    const val SHEET_TITLE = "New lasting machine"
    const val NAME_LABEL = "Name"
    const val NAME_HINT = "Its name in the fleet and its host name: lowercase letters, digits and dashes."
    const val NAME_BAD = "Lowercase letters, digits and dashes, up to 31, not starting or ending with a dash, and not starting holder-, vm- or gha-."
    const val IMAGE = "Image"
    const val CPUS = "CPUs"
    const val MEMORY = "Memory"
    const val DISK = "Disk"
    fun diskFixed(gb: Int?): String =
        gb?.let { "The disk is the image’s $gb GB. Set the cluster up again to choose a larger one." }
            ?: "The disk is the image’s own size. Set the cluster up again to choose a larger one."
    const val NETWORK = "Network"
    const val NETWORK_DEFAULT = "Reaches the internet and nothing private"
    const val NOTE_PROXMOX = "It uses the node’s own CPU type, so it can’t move live to a node with a different CPU."
    const val NOTE_XO = "Experimental on XCP-ng: nested virtualization may not work, and it can’t move live to another host. Whether it can run microVMs shows once it joins."
    const val FOOTER = "It stays until you remove it, and uses this hypervisor’s CPU, memory and disk the whole time."
    fun makeButton(name: String): String = if (name.isEmpty()) "Make it" else "Make $name"
    const val MAKING = "Making…"

    // Turning nested virtualization on at a node.
    const val TURN_ON_TITLE = "Nested virtualization"
    const val TURN_ON_LEAD = "Run these in the node’s Shell, then restart the node. Every VM on it stops while it restarts, this cluster’s own machine and edge router included. Then set the cluster up again, which measures it again."
    fun turnOnCommands(vendor: String?): List<String> {
        val module = if (vendor == "amd") "kvm_amd" else "kvm_intel"
        return listOf(
            "echo \"options $module nested=1\" > /etc/modprobe.d/fleetwright-nested.conf",
            "grep -r nested /etc/modprobe.d",
            "cat /sys/module/$module/parameters/nested",
        )
    }
    const val TURN_ON_AFTER = "The second command shows any other file that turns it off. The last should print Y after the restart."

    // The machine's own page.
    const val FACT_LASTING = "Lasting machine"
    fun lastingWhere(kind: String, address: String): String {
        val place = if (kind == "proxmox") "Proxmox VE" else "Xen Orchestra"
        return "On $place at $address, and stays until you remove it."
    }
    const val REMOVE_THIS = "Delete this machine"
    fun revokeKeepsVm(address: String): String = "Its VM on $address stays; delete it from that hypervisor’s page."

    // Whether a machine can run microVMs, as it measured from inside.
    const val FACT_MICROVMS = "MicroVMs"
    const val CAN_RUN = "Can run them"
    const val CANT_RUN = "Can’t run them"
    const val NOT_CHECKED = "Not checked yet"
    fun kvmWhy(code: String?): String? = when (code) {
        "no_cpu" -> "The hypervisor doesn’t pass virtualization through to this machine."
        "no_module" -> "Its kernel has no KVM."
        "no_access" -> "Fleetwright can’t open /dev/kvm here. Update Fleetwright on it, or run: sudo usermod -aG kvm fleetwright, then restart it."
        "no_vm" -> "KVM is there but refused to start a virtual machine."
        "platform" -> "A Mac has no KVM."
        else -> null
    }

    /** The sizes offered, as the fleet allows them (protocol/lasting.js LASTING_LIMITS). */
    val CPU_CHOICES = listOf(2, 4, 8)
    val MEMORY_CHOICES = listOf(4, 8, 16, 32)
    val DISK_CHOICES = listOf(32, 64, 128)

    /** How long a join token lasts, after which a machine that has not joined will not. */
    const val JOIN_WINDOW_MS = 3_600_000.0
}

/** A name a lasting machine may have: the protocol's own rule (protocol/lasting.js LASTING_NAME_RE), the same on iOS. */
object LastingName {
    val RULE = Regex("^(?!(?:holder|vm|gha)-)[a-z0-9](?:[a-z0-9-]{0,29}[a-z0-9])?\$")
    fun ok(name: String): Boolean = RULE.matches(name)
}

/** Whole GB from bytes, or null. */
private fun gigabytes(bytes: Double?): Int? = bytes?.takeIf { it > 0 }?.let { Math.round(it / 1_073_741_824.0).toInt() }

/**
 * What the section knows and has open, held by the hypervisor's page so the
 * pages it opens outlive a recomposition of the section.
 */
class LastingState {
    var now by mutableStateOf<Fleet.Hypervisor?>(null)
    var images by mutableStateOf<List<Fleet.VmImage>>(emptyList())
    var removing by mutableStateOf<Fleet.LastingMachine?>(null)
    var making by mutableStateOf(false)
    var howTo by mutableStateOf(false)
    var busy by mutableStateOf(false)
    var result by mutableStateOf("")
    var tick by mutableStateOf(0)
}

/**
 * The section on a hypervisor's page: its lasting machines, and the one way
 * to make another, or why there is none. Drawn inside the page's column; the
 * pages it opens are full-screen dialogs over it.
 */
@Composable
fun LastingSection(settings: Settings, start: Fleet.Hypervisor, state: LastingState, onSetUpAgain: () -> Unit) {
    val scope = rememberCoroutineScope()
    val h = state.now ?: start
    LaunchedEffect(start.kind, start.address, state.tick) {
        Fleet(settings).hypervisors().onSuccess { all -> all?.firstOrNull { it.kind == start.kind && it.address == start.address }?.let { state.now = it } }
        Fleet(settings).vmImages().onSuccess { state.images = it }
    }
    // NOTHING FROM AN OLDER COORDINATOR: no section (C-5). A list from a box
    // that could say, or only why none can be made (every box managing it
    // too old to say draws that line and no list).
    if (h.lasting == null && h.lastingWhy == null) return
    val by = h.lastingBy
    if (state.making && by != null) {
        LastingMachinePage(
            settings, h, by, state.images.filter { it.address == h.address && (it.kind ?: "xo") == h.kind && it.nested == "yes" },
            onDone = { said -> state.result = said; state.making = false; state.tick++ },
            onDismiss = { state.making = false },
        )
    }
    if (state.howTo) NestedHowToPage(h.nested?.vendor) { state.howTo = false }
    state.removing?.let { m ->
        AlertDialog(
            onDismissRequest = { state.removing = null },
            title = { Text(LastingWords.removeTitle(m.name)) },
            text = { Text(LastingWords.removeMessage(h.address)) },
            confirmButton = {
                QuietButton(LastingWords.REMOVE, destructive = true, onClick = {
                    state.removing = null
                    val asked = h.lastingBy ?: return@QuietButton
                    state.busy = true
                    scope.launch {
                        state.result = runCatching { Fleet(settings).removeLasting(asked, m.name) }
                            .fold({ it.text.ifBlank { it.title } }, { it.message ?: ReasonWords.REFUSED })
                        state.busy = false
                        state.tick++
                    }
                })
            },
            dismissButton = { QuietButton(LastingWords.CANCEL, onClick = { state.removing = null }) },
        )
    }
    SectionHead(LastingWords.HEADER)
    h.lasting?.let { machines ->
        AnimatedContent(
            targetState = machines,
            transitionSpec = { fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change()) },
            label = "lasting machines",
        ) { list ->
            Column(Modifier.fillMaxWidth()) {
                if (list.isEmpty()) {
                    Column(Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Hint(LastingWords.NONE) }
                }
                list.forEachIndexed { i, m ->
                    if (i > 0) RowHairline()
                    Column(
                        Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = Design.Space.insideTight),
                        verticalArrangement = Arrangement.spacedBy(Design.Space.hair),
                    ) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                LastingWords.row(m.name, m.state, m.cpus, gigabytes(m.memory), gigabytes(m.disk)),
                                style = Design.Style.body,
                                color = Design.Palette.ink.now,
                                modifier = Modifier.weight(1f),
                            )
                            // DELETE WHERE A MACHINE CAN BE ASKED (C-2).
                            if (h.lastingBy != null) {
                                QuietButton(LastingWords.REMOVE, onClick = { state.removing = m }, modifier = Modifier.heightIn(min = 48.dp), enabled = !state.busy, destructive = true)
                            }
                        }
                        LastingWords.behind(m.behind, m.network, h.kind)?.let { Text(it, style = Design.Style.label, color = Design.Palette.inkDim.now) }
                        joinedLine(m)?.let { (text, asks) ->
                            Text(text, style = Design.Style.label, color = if (asks) Design.Palette.attention.now else Design.Palette.inkDim.now)
                        }
                    }
                }
            }
        }
    }
    // MAKE ONE, or the line that says why not, with its one way forward.
    val why = LastingWords.why(h.lastingWhy, h.kind, h.nested?.node, h.boxes.firstOrNull()?.hostId)
    if (why != null) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
            Text(why, style = Design.Style.label, color = Design.Palette.inkDim.now)
            if (h.onProxmox && h.lastingWhy == "nested_off") {
                QuietButton(LastingWords.HOW_TO_TURN_ON, onClick = { state.howTo = true }, modifier = Modifier.heightIn(min = 48.dp))
            }
            if (h.onProxmox && (h.lastingWhy == "nested_unknown" || h.lastingWhy == "no_image")) {
                QuietButton(LastingWords.SET_UP_TO_CHECK, onClick = onSetUpAgain, modifier = Modifier.heightIn(min = 48.dp))
            }
        }
    } else if (by != null && h.lastingWhy == null) {
        QuietButton(LastingWords.MAKE, onClick = { state.making = true }, modifier = Modifier.heightIn(min = 48.dp))
    }
    if (state.result.isNotBlank()) SelectionContainer { Text(state.result, style = Design.Style.label, color = Design.Palette.ink.now) }
}

/** Whether it joined, in words: nothing once it has; the attention colour when it will not. */
private fun joinedLine(m: Fleet.LastingMachine): Pair<String, Boolean>? = when (m.joined) {
    "yes" -> null
    "revoked" -> LastingWords.NOT_IN_FLEET to true
    "no" -> m.madeAt?.let { made ->
        if (System.currentTimeMillis() - made < LastingWords.JOIN_WINDOW_MS) LastingWords.JOINING to false else LastingWords.NOT_JOINED to true
    }
    else -> null
}

/** A choice of one, as a row of radio buttons each a 48dp target. */
@Composable
private fun <T> Choices(label: String, options: List<T>, chosen: T, words: (T) -> String, enabled: Boolean, choose: (T) -> Unit) {
    Text(label, style = Design.Style.label, color = Design.Palette.ink.now)
    options.forEach { option ->
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp)
                .selectable(selected = option == chosen, enabled = enabled, role = Role.RadioButton, onClick = { choose(option) }),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            RadioButton(selected = option == chosen, onClick = null, enabled = enabled)
            Text(words(option), style = Design.Style.body, color = Design.Palette.ink.now)
        }
    }
}

/** The page that makes one: its name, image, size and network, what it costs, and one button that names it. */
@Composable
fun LastingMachinePage(settings: Settings, hypervisor: Fleet.Hypervisor, host: String, images: List<Fleet.VmImage>, onDone: (String) -> Unit, onDismiss: () -> Unit) {
    var name by remember { mutableStateOf("") }
    var image by remember { mutableStateOf(images.firstOrNull()?.template ?: "") }
    var cpus by remember { mutableStateOf(4) }
    var memory by remember { mutableStateOf(8) }
    var disk by remember { mutableStateOf<Int?>(null) }
    var network by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var said by remember { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    val chosen = images.firstOrNull { it.template == image } ?: images.firstOrNull()
    val nameOk = LastingName.ok(name)
    FullScreen(title = LastingWords.SHEET_TITLE, onDismiss = onDismiss, dismissLabel = "Cancel") {
        OutlinedTextField(
            value = name,
            onValueChange = { name = it },
            label = { Text(LastingWords.NAME_LABEL) },
            singleLine = true,
            enabled = !busy,
            isError = name.isNotEmpty() && !nameOk,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        if (name.isEmpty() || nameOk) Hint(LastingWords.NAME_HINT) else Hint(LastingWords.NAME_BAD, color = Design.Palette.bad.now)
        Choices(LastingWords.IMAGE, images.map { it.template }, chosen?.template ?: "", { t -> images.firstOrNull { it.template == t }?.name ?: t }, !busy) { image = it }
        Choices(LastingWords.CPUS, LastingWords.CPU_CHOICES, cpus, { "$it" }, !busy) { cpus = it }
        Choices(LastingWords.MEMORY, LastingWords.MEMORY_CHOICES, memory, { "$it GB" }, !busy) { memory = it }
        if (hypervisor.diskResize == true) {
            val larger = LastingWords.DISK_CHOICES.filter { it > (chosen?.disk ?: 0) }
            Choices(LastingWords.DISK, listOf<Int?>(null) + larger, disk, { gb -> gb?.let { "$it GB" } ?: (chosen?.disk?.let { "$it GB" } ?: "The image’s") }, !busy) { disk = it }
        } else {
            Text(LastingWords.DISK, style = Design.Style.label, color = Design.Palette.ink.now)
            Hint(LastingWords.diskFixed(chosen?.disk))
        }
        val nets = chosen?.networks.orEmpty()
        if (nets.isNotEmpty()) {
            Choices(LastingWords.NETWORK, listOf("") + nets.map { it.id }, network, { id -> nets.firstOrNull { it.id == id }?.name ?: LastingWords.NETWORK_DEFAULT }, !busy) { network = it }
        }
        Hint(if (hypervisor.onProxmox) LastingWords.NOTE_PROXMOX else LastingWords.NOTE_XO)
        Hint(LastingWords.FOOTER)
        PrimaryButton(
            if (busy) LastingWords.MAKING else LastingWords.makeButton(name),
            onClick = {
                val picked = chosen ?: return@PrimaryButton
                busy = true
                scope.launch {
                    val reply = runCatching { Fleet(settings).makeLasting(host, name, picked.template, cpus, memory, disk, network.ifEmpty { null }) }
                    busy = false
                    reply.onSuccess { r ->
                        said = r.text.ifBlank { r.title }
                        if (r.ok) onDone(said)
                    }.onFailure { said = it.message ?: ReasonWords.REFUSED }
                }
            },
            enabled = nameOk && chosen != null && !busy,
            modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
        )
        if (said.isNotBlank()) SelectionContainer { Text(said, style = Design.Style.label, color = Design.Palette.ink.now) }
    }
}

/** How to turn nested virtualization on at a node: the commands, to copy. */
@Composable
fun NestedHowToPage(vendor: String?, onDismiss: () -> Unit) {
    FullScreen(title = LastingWords.TURN_ON_TITLE, onDismiss = onDismiss) {
        Text(LastingWords.TURN_ON_LEAD, style = Design.Style.body, color = Design.Palette.ink.now)
        SelectionContainer {
            Column(verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
                LastingWords.turnOnCommands(vendor).forEach { Text(it, style = Design.Style.label, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now, modifier = Modifier.heightIn(min = 48.dp)) }
            }
        }
        Hint(LastingWords.TURN_ON_AFTER)
    }
}

/**
 * On a machine's own page: whether it can run microVMs, and, for a lasting
 * machine, where it is and the way to remove it. Drawn only when there is
 * something to say.
 */
@Composable
fun LastingHostSection(settings: Settings, hostId: String, lasting: Fleet.LastingPlace?, platform: Fleet.Platform?, onRemoved: (String) -> Unit) {
    if (platform?.kvm == null && lasting == null) return
    var by by remember { mutableStateOf<String?>(null) }
    var confirming by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    LaunchedEffect(lasting) {
        if (lasting == null) return@LaunchedEffect
        Fleet(settings).hypervisors().onSuccess { all -> by = all?.firstOrNull { it.kind == lasting.kind && it.address == lasting.address }?.lastingBy }
    }
    if (confirming && lasting != null) {
        AlertDialog(
            onDismissRequest = { confirming = false },
            title = { Text(LastingWords.removeTitle(hostId)) },
            text = { Text(LastingWords.removeMessage(lasting.address)) },
            confirmButton = {
                QuietButton(LastingWords.REMOVE, destructive = true, onClick = {
                    confirming = false
                    val asked = by ?: return@QuietButton
                    busy = true
                    scope.launch {
                        val said = runCatching { Fleet(settings).removeLasting(asked, hostId) }
                            .fold({ it.text.ifBlank { it.title } }, { it.message ?: ReasonWords.REFUSED })
                        busy = false
                        onRemoved(said)
                    }
                })
            },
            dismissButton = { QuietButton(LastingWords.CANCEL, onClick = { confirming = false }) },
        )
    }
    SectionHead(if (lasting != null) LastingWords.FACT_LASTING else LastingWords.FACT_MICROVMS)
    lasting?.let {
        Text(LastingWords.FACT_LASTING, style = Design.Style.label, color = Design.Palette.inkDim.now)
        Text(LastingWords.lastingWhere(it.kind, it.address), style = Design.Style.body, color = Design.Palette.ink.now)
    }
    Text(LastingWords.FACT_MICROVMS, style = Design.Style.label, color = Design.Palette.inkDim.now)
    Text(
        when (platform?.kvm) {
            "available" -> LastingWords.CAN_RUN
            "unavailable" -> LastingWords.CANT_RUN
            else -> LastingWords.NOT_CHECKED
        },
        style = Design.Style.body,
        color = Design.Palette.ink.now,
    )
    if (platform?.kvm == "unavailable") LastingWords.kvmWhy(platform.kvmWhy)?.let { SelectionContainer { Hint(it) } }
    // DELETE, where a machine managing its hypervisor can be asked (C-2).
    if (lasting != null && by != null) {
        QuietButton(LastingWords.REMOVE_THIS, onClick = { confirming = true }, enabled = !busy, destructive = true, modifier = Modifier.heightIn(min = 48.dp))
    }
}
