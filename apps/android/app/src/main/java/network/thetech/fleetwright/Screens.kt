package network.thetech.fleetwright

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties

/**
 * A screen of its own, over the tab it was opened from.
 *
 * EVERY SECONDARY SCREEN WAS AN AlertDialog: a narrow card with a scroll inside
 * it, a single "Done" in the corner, and a keyboard that covered whichever
 * field was at its foot. A machine's page, Credentials, Devices and the rest
 * are pages, so they get the whole screen, a title, and room for the IME.
 *
 * `bottomBar` is pinned under the scrolling page, for a page whose bottom edge
 * is the point of it (a session's, where the reply sits under the thumb). The
 * page scrolls above it and never under it. It is drawn to the screen's edge,
 * so it keeps clear of the navigation bar itself; empty, the page is inset
 * from that bar exactly as before.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FullScreen(
    title: String,
    onDismiss: () -> Unit,
    /** What the top bar's button says: "Done", or "Cancel" on a page nothing has been done on yet. */
    dismissLabel: String = "Done",
    bottomBar: @Composable () -> Unit = {},
    content: @Composable ColumnScope.() -> Unit,
) {
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Scaffold(
            modifier = Modifier.fillMaxSize(),
            containerColor = Design.Palette.bg.now,
            topBar = {
                TopAppBar(
                    title = { Text(title) },
                    actions = { TextButton(onClick = onDismiss) { Text(dismissLabel) } },
                )
            },
            bottomBar = bottomBar,
        ) { padding ->
            Column(
                Modifier
                    .padding(padding)
                    .imePadding()
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = Design.Space.page, vertical = Design.Space.groupTight),
                verticalArrangement = Arrangement.spacedBy(Design.Space.inside),
                content = content,
            )
        }
    }
}

/** A section's heading, in the design's section style. */
@Composable
fun SectionHead(text: String) {
    Text(text, style = Design.Style.section, color = Design.Palette.ink.now, modifier = Modifier.padding(top = Design.Space.insideTight))
}

// ONE DESIGN FOR EVERY PAGE. docs/design-system.md, "Every page is one of
// three kinds". Asked for: "all pages need to be on same design cant have
// multiple design". Material's own buttons drew two more kinds beside the
// design's: an outlined one on almost every page, and a filled one in
// Material's primary. These are the two a page has now, the same two as iOS
// (Page.swift), and the field colours that go with them.

/**
 * The one filled button on a page: the brand blue at the row radius, white
 * words, the full width and 48dp whatever the type size.
 *
 * It began as the dock's button on a session's page, where ink on the
 * `inner` surface (1.13:1 from the page) read as switched off in the first
 * picture of it on a phone. `accentDeep` is the colour docs/design-system.md
 * keeps for a fill; white on it is 5.20:1 in both themes. Not Material's own
 * filled button: its `primary` is the lifted tint in dark, and white on that
 * is 3.3:1. One per page, for its next step. Disabled, while an action is in
 * flight, it is the same button at half strength, as on iOS.
 */
@Composable
fun PrimaryButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    TextButton(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(Design.Radius.row),
        colors = ButtonDefaults.textButtonColors(
            containerColor = Design.Palette.accentDeep.now,
            contentColor = Design.Palette.onAccent.now,
            disabledContainerColor = Design.Palette.accentDeep.now.copy(alpha = 0.5f),
            disabledContentColor = Design.Palette.onAccent.now.copy(alpha = 0.5f),
        ),
        modifier = modifier.fillMaxWidth().heightIn(min = 48.dp),
    ) { Text(text, style = Design.Style.bodyStrong) }
}

/**
 * Every other button: its words in the accent, which means "you can tap
 * this", or in `bad` for one that destroys something; no fill and no border,
 * and 48dp of target. It replaces Material's OutlinedButton, which drew a
 * box around every action on every page.
 */
@Composable
fun QuietButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, destructive: Boolean = false) {
    val tone = if (destructive) Design.Palette.bad.now else Design.Palette.accent.now
    TextButton(
        onClick = onClick,
        enabled = enabled,
        colors = ButtonDefaults.textButtonColors(contentColor = tone, disabledContentColor = tone.copy(alpha = 0.4f)),
        modifier = modifier.heightIn(min = 48.dp),
    ) { Text(text, style = Design.Style.body) }
}

/**
 * A text field's colours: the `inner` surface as its ground, the ring as its
 * edge at rest and the accent when it has the keyboard, so a field on a page
 * whose rows have no fill still reads as somewhere to type. The same ground
 * as iOS (Page.swift, fleetField).
 */
@Composable
fun fleetFieldColors() = OutlinedTextFieldDefaults.colors(
    focusedContainerColor = Design.Palette.inner.now,
    unfocusedContainerColor = Design.Palette.inner.now,
    disabledContainerColor = Design.Palette.inner.now,
    focusedBorderColor = Design.Palette.accent.now,
    unfocusedBorderColor = Design.Palette.ring.now,
    errorContainerColor = Design.Palette.inner.now,
)

/** A sentence under a section, in the dim body style. */
@Composable
fun Hint(text: String, color: androidx.compose.ui.graphics.Color = Design.Palette.inkDim.now) {
    Text(text, style = Design.Style.bodySmall, color = color)
}

/**
 * A row that opens something: the label, a chevron, and 48dp of target
 * whatever the type size. Role.Button, so TalkBack says it can be activated.
 */
@Composable
fun OpenRow(label: String, value: String? = null, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clickable(role = Role.Button, onClick = onClick),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
        value?.let { Text(it, style = Design.Style.label, color = Design.Palette.inkDim.now) }
        Text("  ›", style = Design.Style.body, color = Design.Palette.inkDim.now)
    }
}

/** A machine's or a coordinator's own words: quoted, monospaced, on the inner surface. */
@Composable
fun Quoted(text: String) {
    SelectionContainer {
        Text(
            text,
            style = Design.Style.label,
            fontFamily = FontFamily.Monospace,
            color = Design.Palette.ink.now,
            modifier = Modifier
                .fillMaxWidth()
                .background(Design.Palette.inner.now)
                .padding(Design.Space.insideTight),
        )
    }
}

/**
 * "2 people · eli@example.com · max", or the fault when it is nobody.
 *
 * The org is dropped when it is only the address again — Google and Anthropic
 * both name a personal organisation that way, so on a single-person account it
 * is guaranteed noise.
 */
/**
 * What a pool's own machine is, in place of who can start sessions on it,
 * when the fleet has not said which pool it holds: to anybody but the pool's
 * owner, from a holder that has not reported yet, and from a coordinator too
 * old to say. Cannot tell, so it names nothing (C-5). The same words on both
 * phones (test/holder-sessions-in-apps.test.js).
 */
const val HOLDER_LINE = "Manages this pool. Runs no sessions."

/**
 * WHICH HYPERVISOR a pool's own machine holds, as the fleet said it (`holds`
 * and `holdsKind`, core.js holdsFor): "Proxmox VE at 10.69.10.10:8006". One
 * owner's two, one for Xen Orchestra and one for a Proxmox VE cluster, both
 * said "Manages this pool", and the owner asked "Which holder is for which
 * hypervisor?". The address alone where the kind was not said, by a
 * coordinator from before it; null where the address was not, which is cannot
 * tell. The same words as iOS (FleetView.swift, holderHolds).
 */
fun holderHolds(address: String?, kind: String?): String? {
    if (address.isNullOrBlank()) return null
    return when (kind) {
        "xo" -> "Xen Orchestra at $address"
        "proxmox" -> "Proxmox VE at $address"
        else -> address
    }
}

/**
 * A pool's own machine on its card and its page, where another machine says
 * who can start a session on it: "Holds Proxmox VE at 10.69.10.10:8006. Runs
 * no sessions.", or HOLDER_LINE where the fleet did not say which.
 */
fun describeHolder(host: Fleet.FleetHost): String =
    holderHolds(host.holds, host.holdsKind)?.let { "Holds $it. Runs no sessions." } ?: HOLDER_LINE

/**
 * The same fact on a calm machine's row, which has one line under its name and
 * draws no who-can-start line: it leads that line, before what the machine
 * runs. Without it a calm holder's row read like any other machine's, and only
 * one that wanted a look, and so was a card, said it was a holder at all.
 */
fun holderRowWords(host: Fleet.FleetHost): String =
    holderHolds(host.holds, host.holdsKind)?.let { "holds $it" } ?: "runs no sessions"

/**
 * Make it again, offered on a pool's own machine's page: what it does, said
 * before the policy screen it opens. The sign-in it may ask for is that
 * screen's to say. The same words on both phones
 * (test/holder-sessions-in-apps.test.js).
 */
const val HOLDER_AGAIN_TITLE = "Make it again"
const val HOLDER_AGAIN_LINE = "Replaces this machine with a fresh one. Its disk is erased."

/**
 * Whether the who-can-start line adds anything. A box degraded with nobody's
 * account on it already says so in the fleet's reason above the line, and the
 * line said it a second time in other words.
 */
fun whoCanStartIsNews(accounts: Int, state: String?): Boolean = !(accounts == 0 && state == "degraded")

/**
 * Whether that line is a fault: nobody can start a session here. A runner with
 * its owner's login or its repository's key can, and one that has not heard
 * back yet cannot be judged.
 */
fun whoCanStartIsFault(accounts: Int?, host: Fleet.FleetHost): Boolean {
    if (accounts != 0 || host.holder) return false
    return when (host.runnerAuth) {
        "owner", "key" -> false
        "none" -> true
        else -> !host.ephemeral
    }
}

fun describeWhoCanStart(accounts: Int, host: Fleet.FleetHost): String {
    // A POOL'S OWN MACHINE RUNS NO SESSIONS, so nobody's account on it is not
    // a fault, and saying "sessions will not start" there was a false alarm.
    // It says which hypervisor it holds instead, where the fleet said.
    if (host.holder) return describeHolder(host)
    // A RUNNER IS ASKED A DIFFERENT QUESTION. Nobody links an account on a
    // GitHub job; its sessions run on the login its owner keeps for runners or
    // on the runner repository's key, and the host says which. This line said
    // a Claude account was missing on a runner whose sessions would start,
    // beside the word "healthy". The same words as iOS (FleetView.swift).
    if (accounts == 0) {
        when (host.runnerAuth) {
            "owner" -> return "Owner's Claude login"
            "key" -> return "Repository API key"
            "none" -> return "No Claude login or API key"
            // Cannot tell yet, which is not a fault (C-5).
            else -> if (host.ephemeral) return "Getting Claude login…"
        }
    }
    // THE ZERO CASE IS THE ONE FAULT HERE, and it is a row: the verdict, in the
    // attention colour its callers give it (whoCanStartIsFault). What it
    // means, that sessions cannot start until someone connects a Claude
    // account, is the machine page's sentence, not every row's.
    if (accounts == 0) return "No Claude account"
    val parts = mutableListOf("$accounts ${if (accounts == 1) "person" else "people"}")
    host.accountEmail?.takeIf { it.isNotBlank() }?.let { parts.add(it) }
    host.accountPlan?.takeIf { it.isNotBlank() }?.let { parts.add(it) }
    host.accountOrg?.takeIf { it.isNotBlank() && !it.startsWith(host.accountEmail ?: "\u0000") }?.let { parts.add(it) }
    return parts.joinToString(" · ")
}

/**
 * "0223f94 · 1 commit behind · rolling", or as much of it as is known: what is
 * it running, is that current, and what will it take next.
 */
fun describeRunning(host: Fleet.FleetHost): String {
    val parts = mutableListOf<String>()
    host.version?.takeIf { it.isNotBlank() }?.let { parts.add(it) }
    val behind = host.behind ?: 0
    when {
        // FIRST, because it is the one thing on this line somebody can act on
        // right now. A box can have nothing left to fetch and still be running
        // an old release.
        host.restartWaitingFor != null -> parts.add("${host.restartWaitingFor} installed, restart waiting")
        behind > 0 -> parts.add("$behind commit${if (behind == 1) "" else "s"} behind")
        host.release?.available != null -> parts.add("${host.release.available} waiting")
        // A migratable checkout counts no commits and names no release version.
        host.appPending -> parts.add("update waiting")
        // THE CODE IS CURRENT AND THE UPDATE IS NOT DONE: the host says which
        // part did not happen, on the machine's page. Same words as iOS.
        host.updateIncomplete != null -> parts.add("last update incomplete")
        // "UP TO DATE" IS A CLAIM. Not knowing is its own state and gets its
        // own words.
        !host.appStatusKnown -> parts.add("update status unknown")
        host.version != null -> parts.add("up to date")
    }
    // BESIDE THE BRANCH ABOVE, NOT INSTEAD OF IT. Same words as iOS, held equal
    // by test/root-half-shown.test.js.
    if (host.rootHalfBehind) parts.add("update helper out of date")
    host.channel?.takeIf { it.isNotBlank() }?.let {
        // Pinned is worth a word, because it is why the picker is missing.
        // Where it was fixed is the machine page's to say.
        parts.add(if (host.channelPinned) "$it (fixed)" else it)
    }
    return if (parts.isEmpty()) "version not reported" else parts.joinToString(" · ")
}

/** The one line on the box that turns a grant on. The app never runs it. */
fun grantLine(name: String): String = "sudo fleetwright grant $name on"

/**
 * A grant that is off: the fact, then the line, selectable so it can be copied
 * into a terminal. Dim, not a fault colour — the box is doing what somebody
 * decided.
 */
@Composable
fun GrantOff(fact: String, line: String) {
    Text(fact, style = Design.Style.bodySmall, color = Design.Palette.inkDim.now)
    SelectionContainer {
        Text(line, style = Design.Style.bodySmall, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now)
    }
}

/** Milliseconds since the epoch, as words. */
fun relative(at: Long): CharSequence =
    android.text.format.DateUtils.getRelativeTimeSpanString(
        at,
        System.currentTimeMillis(),
        android.text.format.DateUtils.MINUTE_IN_MILLIS,
    )
