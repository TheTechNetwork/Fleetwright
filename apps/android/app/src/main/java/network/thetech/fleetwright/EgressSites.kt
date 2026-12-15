package network.thetech.fleetwright

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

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
 * NOTHING HERE ALLOWS A SITE (C-2): that is the next round. A site no list
 * allows says, under Allowing it, how it is allowed today, on the machine.
 */
@Composable
internal fun SitesPage(
    machine: String,
    mode: String?,
    seen: EgressSeen?,
    onDismiss: () -> Unit,
    administers: Boolean = false,
    session: String? = null,
) {
    var opened by rememberSaveable { mutableStateOf<String?>(null) }
    val all = seen?.people.orEmpty().flatMap { it.sites }
    all.firstOrNull { it.id == opened }?.let { site ->
        SitePage(site, mode) { opened = null }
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
                        )
                    }
                }
                person.more?.takeIf { it > 0 }?.let { Hint(EgressSites.moreKept(it, machine)) }
                person.overflow?.takeIf { it > 0 }?.let { Hint(EgressSites.notKept(it)) }
            }
        }
        Disclosure(EgressSites.HOW_MADE, EgressSites.HOW_MADE_SAYS)
    }
}

/**
 * One site: its status and the one reason, what was recorded of it, and,
 * for a site no list allows, how it is allowed today.
 */
@Composable
private fun SitePage(site: EgressSeen.Site, mode: String?, onDismiss: () -> Unit) {
    val status = EgressSites.status(mode, site)
    FullScreen(title = EgressSites.siteTitle(site), onDismiss = onDismiss) {
        Fact(EgressSites.STATUS, EgressSites.statusWord(status), tone(status))
        EgressSites.reason(mode, site)?.let { Hint(it) }
        Fact(EgressSites.FIRST_ASKED, site.first?.let { relative(it).toString() } ?: EgressSites.UNKNOWN)
        Fact(EgressSites.LAST_ASKED, site.last?.let { relative(it).toString() } ?: EgressSites.UNKNOWN)
        Fact(EgressSites.LET_THROUGH, site.n?.let(EgressSites::times) ?: EgressSites.UNKNOWN)
        Fact(EgressSites.BLOCKED_TIMES, site.refused?.let(EgressSites::times) ?: EgressSites.UNKNOWN)
        if (site.sessions.isNotEmpty()) Fact(EgressSites.SESSIONS, site.sessions.joinToString(", "))
        if (EgressSites.unlisted(mode, site)) {
            Disclosure(
                EgressSites.ALLOWING,
                if (site.kind == "http") EgressSites.allowPlainOnMachine(site.host) else EgressSites.allowOnMachine(site.host),
            )
        }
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
