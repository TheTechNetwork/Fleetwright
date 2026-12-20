package network.thetech.fleetwright

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

/**
 * Sites reached: which sites a machine's sessions asked its proxy for
 * (protocol 30, docs/egress.md "What is recorded"), and one site's page.
 * Every word and every choice is [EgressSites] in Egress.kt; this file draws
 * them. iOS draws the same in EgressSites.swift.
 *
 * WHAT IT IS FOR. A machine that limits its sessions, or watches them
 * (observe), can say which sites a limit refused, or would. That is what an
 * operator reads before turning the limit on, and what a person reads when a
 * session cannot reach something. So the page leads with how many were
 * blocked or would be, and lists those first: every row the same shape, the
 * ones that are trouble first, in the palette's refusal tone with the word
 * beside it.
 *
 * A SITE IS ALLOWED HERE ONLY WHERE THE MACHINE WOULD TAKE IT (C-2, protocol
 * 31, [EgressAllow]): on a site's page, for the person's own sessions or,
 * where they run the machine, for everybody's, each asked once more before
 * it is sent and signed on this phone. A machine too old to be asked says,
 * under Allowing it, how it is allowed on the machine itself.
 */
@Composable
internal fun SitesPage(
    machine: String,
    mode: String?,
    seen: EgressSeen?,
    onDismiss: () -> Unit,
    administers: Boolean = false,
    session: String? = null,
    /** What the machine says of allowing a site from a phone, and the fleet to ask it with; without both nothing is offered. */
    allow: EgressAllow.Machine? = null,
    fleet: Fleet? = null,
) {
    var opened by rememberSaveable { mutableStateOf<String?>(null) }
    // The site opened, and whether it is in this person's own entry, which
    // is what a site allowed for their sessions reaches.
    val people = seen?.people.orEmpty().sortedBy { if (it.you == true) 0 else 1 }
    people.firstNotNullOfOrNull { p -> p.sites.firstOrNull { it.id == opened }?.let { it to (p.you == true) } }?.let { (site, yours) ->
        SitePage(site, mode, machine, yours, allow, fleet) { opened = null }
        return
    }
    FullScreen(title = EgressSites.TITLE, onDismiss = onDismiss) {
        Text(
            EgressSites.header(machine, mode, seen, session, administers),
            style = Design.Style.body,
            color = Design.Palette.ink.now,
        )
        seen?.readAt?.let { Hint(EgressSites.asOf(relative(it).toString())) }
        if (seen != null && seen.recording != false) {
            for (person in seen.people) {
                val sites = EgressSites.ordered(mode, person.sites.filter { session == null || session in it.sessions })
                if (sites.isEmpty()) continue
                SectionHead(EgressSites.groupTitle(person))
                // A LIST OF THINGS, so rows on the ground with a hairline
                // between (Rows.kt), not a card.
                Column(Modifier.fillMaxWidth()) {
                    sites.forEachIndexed { i, site ->
                        if (i > 0) RowHairline()
                        val status = EgressSites.status(mode, site)
                        ListRow(
                            mark = mark(status),
                            tone = tone(status),
                            name = EgressSites.siteTitle(site),
                            state = EgressSites.statusWord(status),
                            rest = EgressSites.rowRest(mode, site),
                            onOpen = { opened = site.id },
                            spoken = "${EgressSites.siteTitle(site)}, ${EgressSites.rowLine(mode, site)}",
                            // A site's name is its identity: read whole, never cut.
                            wraps = true,
                        )
                    }
                }
                person.more?.takeIf { it > 0 }?.let { Hint(EgressSites.moreKept(it, machine)) }
                person.overflow?.takeIf { it > 0 }?.let { Hint(EgressSites.notKept(it)) }
            }
        }
        // WHAT A PHONE ALLOWED HERE, each with Stop allowing where this
        // person may ([EgressAllow.mayStop]): the one place a site allowed and
        // not asked for since is still found. Only on the machine's list.
        if (session == null && allow != null && fleet != null && EgressAllow.askable(mode, allow)) {
            val rows = EgressAllow.rows(allow.allowed)
            if (rows.isNotEmpty()) {
                SectionHead(EgressAllow.ALLOWED_TITLE)
                Column(Modifier.fillMaxWidth()) {
                    rows.forEachIndexed { i, r ->
                        if (i > 0) RowHairline()
                        Column(Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                            Text(r.site, style = Design.Style.body, color = Design.Palette.ink.now)
                            Hint(r.line)
                            if (EgressAllow.mayStop(r, allow)) EgressAllowControl(fleet, machine, r.site, r.kind, r.scope, add = false)
                        }
                    }
                }
                allow.allowed?.people.orEmpty().mapNotNull { it.more }.sum().takeIf { it > 0 }?.let { Hint(EgressAllow.moreAllowed(it)) }
            }
        }
        Disclosure(EgressSites.HOW_MADE, EgressSites.HOW_MADE_SAYS)
    }
}

/**
 * One site: its status and the one reason, what was recorded of it, and,
 * for a site no list allows, Allow where the machine would take it, or how
 * it is allowed on the machine where it would not.
 */
@Composable
private fun SitePage(
    site: EgressSeen.Site,
    mode: String?,
    machine: String,
    yours: Boolean,
    allow: EgressAllow.Machine?,
    fleet: Fleet?,
    onDismiss: () -> Unit,
) {
    val status = EgressSites.status(mode, site)
    FullScreen(title = EgressSites.siteTitle(site), onDismiss = onDismiss) {
        Fact(EgressSites.STATUS, EgressSites.statusWord(status), tone(status))
        (EgressSites.reason(mode, site) ?: if (status == EgressSites.Status.ALLOWED) EgressAllow.reason(site, yours) else null)?.let { Hint(it) }
        Fact(EgressSites.FIRST_ASKED, site.first?.let { relative(it).toString() } ?: EgressSites.UNKNOWN)
        Fact(EgressSites.LAST_ASKED, site.last?.let { relative(it).toString() } ?: EgressSites.UNKNOWN)
        Fact(EgressSites.LET_THROUGH, site.n?.let(EgressSites::times) ?: EgressSites.UNKNOWN)
        Fact(EgressSites.BLOCKED_TIMES, site.refused?.let(EgressSites::times) ?: EgressSites.UNKNOWN)
        if (site.sessions.isNotEmpty()) Fact(EgressSites.SESSIONS, site.sessions.joinToString(", "))
        // ALLOW, WHERE THE MACHINE WOULD TAKE IT, for whom this person may
        // ([EgressAllow.scopes]); STOP ALLOWING, for what a phone allowed that
        // is theirs to take off ([EgressAllow.removable]).
        val scopes = allow?.let { EgressAllow.scopes(mode, it, site, yours) }.orEmpty()
        val stop = allow?.let { EgressAllow.removable(mode, it, site, yours) }
        if (fleet != null && scopes.isNotEmpty()) {
            SectionHead(EgressSites.ALLOWING)
            for (scope in scopes) EgressAllowControl(fleet, machine, site.host, EgressAllow.kind(site), scope, add = true)
            Hint(EgressAllow.SOON)
        } else if (fleet != null && stop != null) {
            EgressAllowControl(fleet, machine, site.host, EgressAllow.kind(site), stop, add = false)
        } else if (EgressSites.unlisted(mode, site) && !(allow?.let { EgressAllow.askable(mode, it) } ?: false)) {
            // A machine that cannot be asked: how it is allowed there.
            val how = if (site.kind == "http") EgressSites.allowPlainOnMachine(site.host) else EgressSites.allowOnMachine(site.host)
            Disclosure(
                EgressSites.ALLOWING,
                if (machine.isNotEmpty() && (allow?.speaks ?: 0) < EgressAllow.SINCE) "${EgressAllow.tooOld(machine)} $how" else how,
            )
        }
    }
}

/**
 * One Allow or Stop allowing: its button, the question before it is sent,
 * and the machine's answer under it. It owns its busy flag, so a second
 * press cannot send a second request while one is out ([EndRunnerControl]'s
 * shape). What the machine says is shown as it said it (C-5). The same as
 * iOS's EgressAllowControl.
 */
@Composable
private fun EgressAllowControl(fleet: Fleet, machine: String, site: String, kind: String, scope: EgressAllow.Scope, add: Boolean) {
    val launcher = rememberCoroutineScope()
    val key = "$machine|$site|$kind|${scope.word}|$add"
    var asking by remember(key) { mutableStateOf(false) }
    var busy by remember(key) { mutableStateOf(false) }
    var message by remember(key) { mutableStateOf("") }
    var failed by remember(key) { mutableStateOf(false) }
    var done by remember(key) { mutableStateOf(false) }
    val label = if (add) {
        if (scope == EgressAllow.Scope.ME) EgressAllow.FOR_ME else EgressAllow.forEveryone(machine)
    } else {
        if (scope == EgressAllow.Scope.ME) EgressAllow.STOP_MINE else EgressAllow.STOP_EVERYONE
    }

    fun send() {
        launcher.launch {
            busy = true
            message = ""
            val r = runCatching { fleet.egressAllow(machine, site, kind, scope.word, add) }
            r.onSuccess {
                failed = !it.ok
                message = it.text.ifBlank { it.title }
                if (it.ok) done = true
            }.onFailure {
                failed = true
                message = it.message ?: ReasonWords.REFUSED
            }
            busy = false
        }
    }

    if (asking) {
        AlertDialog(
            onDismissRequest = { asking = false },
            title = { Text(if (add) EgressAllow.askTitle(site) else EgressAllow.stopTitle(site)) },
            text = {
                Text(
                    if (!add) EgressAllow.stopSays(site, machine)
                    else if (scope == EgressAllow.Scope.ME) EgressAllow.askMe(site, machine, plain = kind == "http")
                    else EgressAllow.askEveryone(site, machine, plain = kind == "http"),
                )
            },
            confirmButton = {
                QuietButton(if (add) EgressAllow.ALLOW else EgressAllow.STOP, onClick = { asking = false; send() }, destructive = !add)
            },
            dismissButton = { QuietButton("Cancel", onClick = { asking = false }) },
        )
    }
    if (!done) {
        val shown = if (busy) EgressAllow.asking(machine) else label
        // WHICH SITE, TO TALKBACK. On the list of what a phone allowed every
        // row has a Stop allowing, and a person moving from button to button
        // heard "Stop allowing for everyone" for each with nothing to say
        // which. The words on screen sit under the site's name; the spoken
        // ones carry it. The same as iOS.
        QuietButton(
            shown,
            onClick = { asking = true },
            enabled = !busy,
            destructive = !add,
            modifier = Modifier.semantics { contentDescription = "$shown, $site" },
        )
    }
    // THE ANSWER ARRIVES AS A CHANGE, a crossfade, which Reduce Motion keeps.
    AnimatedVisibility(visible = message.isNotBlank(), enter = fadeIn(Design.Motion.change()), exit = fadeOut(Design.Motion.change())) {
        Hint(message, if (failed) Design.Palette.bad.now else Design.Palette.ink.now)
    }
}

/** A label and its value on one line, the value wrapping under itself. */
@Composable
private fun Fact(label: String, value: String, tone: Color = Design.Palette.ink.now) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
        Text(label, style = Design.Style.body, color = Design.Palette.inkDim.now, modifier = Modifier.weight(1f))
        Text(value, style = Design.Style.bodySmall, color = tone, textAlign = TextAlign.End, modifier = Modifier.weight(1f))
    }
}

/**
 * A titled sentence behind a text button at the 48dp target, the way
 * [Details] opens one, with its own title: How this list is made, Allowing
 * it. Selectable, because it names a setting and a path that get copied.
 */
@Composable
private fun Disclosure(title: String, text: String) {
    var open by rememberSaveable(title) { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth()) {
        TextButton(onClick = { open = !open }, modifier = Modifier.heightIn(min = 48.dp)) { Text(title) }
        if (open) SelectionContainer { Text(text, style = Design.Style.bodySmall, color = Design.Palette.inkDim.now) }
    }
}

/**
 * THE REFUSAL TONE FOR WHAT WAS REFUSED, AND ONLY THAT: `bad` is the
 * palette's "refused". What a limit would refuse is ink, a step up from what
 * was let through, which recedes; Unknown is the palette's "we cannot say".
 * Never the tone alone: the word is beside it. The same as iOS.
 */
@Composable
private fun tone(s: EgressSites.Status): Color = when (s) {
    EgressSites.Status.BLOCKED -> Design.Palette.bad.now
    EgressSites.Status.WOULD_BLOCK -> Design.Palette.ink.now
    EgressSites.Status.ALLOWED -> Design.Palette.inkDim.now
    EgressSites.Status.UNKNOWN -> Design.Palette.unsure.now
}

/** The console's glyphs: `x` refused, `!` would be, `+` let through, `?` cannot say. */
private fun mark(s: EgressSites.Status): String = when (s) {
    EgressSites.Status.BLOCKED -> "x"
    EgressSites.Status.WOULD_BLOCK -> "!"
    EgressSites.Status.ALLOWED -> "+"
    EgressSites.Status.UNKNOWN -> "?"
}
