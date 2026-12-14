package network.thetech.fleetwright

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier

/**
 * What the Proxmox VE machines a box made printed as they booted, kept by that
 * box (src/fleet/host/pve-console.js, docs/proxmox.md "A machine that does not
 * join"). Asked for: "add some troubleshooting for VMs that dont join as we
 * cant ssh and get the logs".
 *
 * WHAT THIS PAGE IS FOR: the machine that never joined, which nothing else
 * reaches. One row per machine, newest first, with the one word for how its
 * join went; the one that did not say it joined wears the attention colour,
 * and its row opens what its screen showed. Same as iOS (BootLogsView.swift).
 */
@Composable
internal fun BootLogsPage(settings: Settings, hostId: String, onDismiss: () -> Unit) {
    var machines by remember { mutableStateOf<List<Fleet.BootMachine>?>(null) }
    var failed by remember { mutableStateOf<String?>(null) }
    var showing by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(hostId) {
        val r = runCatching { Fleet(settings).logs(hostId, service = "boot") }
        r.onSuccess { reply ->
            if (!reply.ok || reply.boot == null) failed = reply.text.takeIf { it.isNotBlank() } ?: BootWords.COULD_NOT
            else machines = reply.boot
        }.onFailure { failed = it.message ?: BootWords.COULD_NOT }
    }
    showing?.let { name ->
        BootLogPage(settings, hostId, name) { showing = null }
        return
    }
    FullScreen(title = BootWords.TITLE, onDismiss = onDismiss) {
        val list = machines
        when {
            failed != null -> Hint(failed ?: "", color = Design.Palette.attention.now)
            list == null -> Hint(BootWords.READING)
            list.isEmpty() -> Hint(BootWords.NONE)
            // A LIST OF THINGS, so rows on the ground with a hairline between
            // (Rows.kt), not a card: none of them is asking anything of you.
            // The one that did not join says so in words and in the attention
            // tone, and opens what its screen showed.
            else -> Column(Modifier.fillMaxWidth()) {
                list.forEachIndexed { i, m ->
                    if (i > 0) RowHairline()
                    BootRow(m) { showing = m.name }
                }
            }
        }
        Hint(BootWords.FOOTER)
    }
}

@Composable
private fun BootRow(m: Fleet.BootMachine, onClick: () -> Unit) {
    val (word, trouble) = BootWords.state(m.joined, m.reading, m.build)
    // The console's glyphs: `!` wants a look, `>` still at work, `+` joined.
    val (mark, tone) = when {
        trouble -> "!" to Design.Palette.attention.now
        m.reading && !m.joined -> ">" to Design.Palette.active.now
        else -> "+" to Design.Palette.ok.now
    }
    ListRow(
        mark = mark,
        tone = tone,
        name = m.name,
        state = word,
        rest = listOfNotNull(m.address, m.at?.let { relative(it).toString() }).joinToString(" · "),
        onOpen = onClick,
    )
}

/**
 * One machine's boot, as the box kept it: the box's sentence on how the join
 * went, then what the screen showed, monospaced and selectable, because it
 * names addresses and errors that get searched for.
 */
@Composable
private fun BootLogPage(settings: Settings, hostId: String, machine: String, onDismiss: () -> Unit) {
    var text by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(hostId, machine) {
        text = runCatching { Fleet(settings).logs(hostId, service = "boot", machine = machine, lines = 200) }
            .fold({ r -> r.text.takeIf { it.isNotBlank() } ?: BootWords.COULD_NOT }, { it.message ?: BootWords.COULD_NOT })
    }
    FullScreen(title = machine, onDismiss = onDismiss) {
        val t = text
        if (t == null) Hint(BootWords.READING) else Quoted(t)
    }
}

/** The page's words, the same on iOS (BootLogsView.swift); test/boot-logs-in-apps.test.js holds the two equal. */
object BootWords {
    const val TITLE = "Machines it made"
    const val NONE = "It has made no Proxmox VE machine since it last started."
    const val READING = "Reading…"
    const val COULD_NOT = "Couldn’t read what this machine kept."
    const val FOOTER = "What each Proxmox VE machine it made showed on its screen while it booted, kept for a day."
    const val JOINED = "Joined"
    const val STILL_READING = "Booting"
    const val NOT_JOINED = "Didn’t join"
    const val BUILD_STOPPED = "Build stopped"

    /** One word for how its join went. Not joined is the one that wants something, and it is said as that; an image build that stopped never joins anything, and wants a look as much. */
    fun state(joined: Boolean, reading: Boolean, build: Boolean = false): Pair<String, Boolean> = when {
        build -> BUILD_STOPPED to true
        joined -> JOINED to false
        reading -> STILL_READING to false
        else -> NOT_JOINED to true
    }
}
