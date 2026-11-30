package network.thetech.fleetwright

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.font.FontFamily

/**
 * What happened while the app was closed. A notification wakes this phone;
 * this is the rest of it.
 *
 * Reached from the session list, beside the bin, because it is news about
 * sessions and machines. It was the last section of the settings panel, which
 * is the last place anybody looks for news.
 */
@Composable
fun ActivitySheet(settings: Settings, onDismiss: () -> Unit) {
    var events by remember { mutableStateOf<List<Fleet.Event>>(emptyList()) }
    var loaded by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        events = Fleet(settings).events()
        loaded = true
    }
    val runs = runsOf(events)
    // THE EVENT WHOSE PAGE IS OPEN, by its place in the list as it was drawn.
    var open by remember { mutableStateOf<Int?>(null) }

    // AN EVENT'S PAGE: the label, what it was about and who, and the fleet's
    // own sentence, quoted. The sentence is the record ("eli@example.com
    // asked for start reviewer-3 on deb132"), so it is said once, here, and
    // not on the row (docs/design-system.md, Words).
    open?.let { index ->
        runs.getOrNull(index)?.let { (e, count) ->
            FullScreen(title = ReasonWords.activity(e.event, e.verb), onDismiss = { open = null }) {
                describeEventSubject(e)?.let {
                    Text(it, style = Design.Style.label, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now)
                }
                Hint(describeEventWho(e, settings.signedInAs))
                if (count > 1) Hint("×$count")
                e.text?.takeIf { it.isNotBlank() }?.let { Quoted(it) }
            }
        }
    }

    FullScreen(title = "Recent activity", onDismiss = onDismiss) {
        if (events.isEmpty()) Hint(if (loaded) "Nothing recorded yet." else "Loading…")
        // NEWEST FIRST HERE, and consecutive repeats collapsed to one row and a
        // count: nine lines reading "asked for connect" is one fact.
        // A LIST OF THINGS: each event is a row (ListRow), the label and its
        // subject on it, who and when after, and the fleet's sentence on its
        // page. The fleet's `text` is its log line, and a screen that printed
        // it per row was the log again (docs/design-system.md, Words). Nothing
        // here asks anything, so nothing is a card.
        Column {
            runs.forEachIndexed { i, (e, count) ->
                // The list's separator, between two rows only.
                if (i > 0) RowHairline()
                val label = ReasonWords.activity(e.event, e.verb)
                val words = listOfNotNull(describeEventSubject(e), describeEventWho(e, settings.signedInAs))
                ListRow(
                    mark = ".",
                    tone = Design.Palette.inkDim.now,
                    name = if (count > 1) "$label ×$count" else label,
                    state = words.first(),
                    rest = words.drop(1).joinToString(" · "),
                    onOpen = { open = i },
                )
            }
        }
    }
}

/** Newest first, consecutive identical events as one with a count. */
private fun runsOf(events: List<Fleet.Event>): List<Pair<Fleet.Event, Int>> {
    val out = mutableListOf<Pair<Fleet.Event, Int>>()
    for (e in events.reversed()) {
        val last = out.lastOrNull()?.first
        if (last != null && last.event == e.event && last.name == e.name && last.hostId == e.hostId && last.actor == e.actor) {
            out[out.size - 1] = last to out[out.size - 1].second + 1
        } else {
            out.add(e to 1)
        }
    }
    return out
}

/**
 * What the event is about: its `name` (a session, a pool's address), else its
 * machine, or null for news about the fleet as a whole. "coordinator" is not
 * a machine (describeEventWho says the same). The label beside it is
 * [ReasonWords.activity], which knows every kind the coordinator records and
 * shows the kind itself for one it does not (C-5).
 */
private fun describeEventSubject(e: Fleet.Event): String? =
    e.name?.takeIf { it.isNotBlank() } ?: e.hostId?.takeIf { it.isNotBlank() && it != "coordinator" }

/**
 * "on deb132 · 20 minutes ago", and who asked when it was not you. The machine
 * only where the row's subject was something else (a session, a pool): where
 * the machine is the subject it is already on the row.
 */
private fun describeEventWho(e: Fleet.Event, me: String): String {
    val parts = mutableListOf<String>()
    // "on coordinator" IS NOT A PLACE. It is where everything happens.
    if (!e.name.isNullOrBlank()) e.hostId?.takeIf { it.isNotBlank() && it != "coordinator" }?.let { parts.add("on $it") }
    // NULL ACTOR IS THE FLEET ACTING ON ITS OWN, and your own name is not news.
    val actor = e.actor?.takeIf { it.isNotBlank() }
    if (actor == null) parts.add("the fleet") else if (actor != me) parts.add(actor)
    parts.add(relative(e.at).toString())
    return parts.joinToString(" · ")
}
