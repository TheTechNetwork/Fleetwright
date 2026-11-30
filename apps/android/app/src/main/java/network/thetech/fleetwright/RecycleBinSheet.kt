package network.thetech.fleetwright

import androidx.compose.foundation.layout.Column
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.launch

/**
 * Sessions that were forgotten and are still recoverable.
 *
 * IT LIVES WITH SESSIONS, NOT WITH MACHINES. It was under each host's row in
 * settings, because that is where the volumes are — an implementation detail
 * leaking into the layout. A person forgetting a session is not thinking about
 * which box held it, and by three entries across two hosts the Fleet section
 * was unreadable.
 *
 * Reachable when EMPTY too, which is the other half: a safety net nobody can
 * find until they need it does not reassure anybody, and the app looked for a
 * while like it had no recycle bin at all.
 *
 * Matches the iOS screen field for field.
 */
@Composable
fun RecycleBinSheet(settings: Settings, hosts: List<Fleet.FleetHost>, onDismiss: () -> Unit, onChanged: () -> Unit) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    var purgeTarget by remember { mutableStateOf<Pair<String, String>?>(null) }

    // Flattened across hosts, soonest to go first: the deadline is what
    // somebody is deciding on, and which machine holds the volume is a detail
    // they can see but need not sort by.
    // AND WHETHER ITS MACHINE TAKES THE RESTORE FROM THIS PERSON: one that
    // pins its admins restores somebody else's work for those admins alone
    // (FleetHost.mayRestore).
    val items = hosts.flatMap { host -> host.bin.map { Triple(host.hostId, it, host.mayRestore(it, settings.signedInAs)) } }
        .sortedBy { it.second.expiresAt }

    // THE ITEM WHOSE PAGE IS OPEN, by machine and name. Looked up in the bin
    // as it is now, so an item restored or deleted from its page closes it.
    var open by remember { mutableStateOf<Pair<String, String>?>(null) }

    // A SENTENCE, SO A DIALOG: the one step here that cannot be undone asks
    // first, in the same words, with its two answers as quiet buttons.
    purgeTarget?.let { (targetHost, target) ->
        AlertDialog(
            onDismissRequest = { purgeTarget = null },
            title = { Text("Delete $target for good?") },
            text = {
                Text(
                    "The conversation and the workspace go with it. This is the only step here that "
                        + "cannot be undone — forgetting was reversible, this is not.",
                )
            },
            confirmButton = {
                QuietButton(
                    text = "Delete",
                    enabled = !busy,
                    destructive = true,
                    onClick = {
                        scope.launch {
                            busy = true
                            val reply = Fleet(settings).purge(target, targetHost)
                            result = if (!reply.ok) reply.text else "Deleted $target."
                            purgeTarget = null
                            busy = false
                            onChanged()
                        }
                    },
                )
            },
            dismissButton = { QuietButton(text = "Cancel", onClick = { purgeTarget = null }) },
        )
    }

    // AN ITEM'S PAGE: what it is, where, how long is left, and its two
    // actions. Restore is the step somebody came here for, so it is the one
    // filled button; Delete now is quiet, in the bad tone, and asks first.
    open?.let { (openHost, openName) ->
        items.firstOrNull { it.first == openHost && it.second.name == openName }?.let { (hostId, item, restorable) ->
            FullScreen(title = item.title ?: item.name, onDismiss = { open = null }) {
                Hint(listOfNotNull(item.title?.let { item.name }, "on $hostId", item.remaining).joinToString(" · "))
                // ONLY WHERE THE MACHINE TAKES IT FROM THIS PERSON (C-2).
                if (restorable) PrimaryButton(
                    text = "Restore",
                    enabled = !busy,
                    onClick = {
                        scope.launch {
                            busy = true
                            val reply = Fleet(settings).restore(item.name, hostId)
                            // THE APP WRITES ITS OWN SENTENCE. The host's
                            // reply is written for chat and ends in
                            // "/restore <name> brings it back" — correct
                            // there, nonsense here, where there is nothing to
                            // type and a button that already did it.
                            result = if (!reply.ok) reply.text else "Restored ${item.name}."
                            busy = false
                            onChanged()
                        }
                    },
                )
                QuietButton(text = "Delete now", enabled = !busy, destructive = true, onClick = { purgeTarget = hostId to item.name })
                if (result.isNotBlank()) Hint(result)
            }
        }
    }

    // A LIST OF THINGS: each forgotten session is a row (ListRow), soonest to
    // go first, opening its page. Nothing in the bin is asking anything, so
    // nothing here is a card.
    FullScreen(title = "Recycle bin", onDismiss = onDismiss) {
        if (items.isEmpty()) {
            // Says what the feature IS, to somebody who has never used it. An
            // empty screen that only says "empty" teaches nothing, and this is
            // the answer to a mistake people make at most once.
            Text("Nothing here.", style = Design.Style.body, color = Design.Palette.ink.now)
            Hint(
                "Forgetting a session puts it here for seven days rather than deleting it. Its "
                    + "conversation and workspace are kept, and restoring brings both back.",
            )
        }
        Column {
            items.forEachIndexed { i, (hostId, item, _) ->
                // The list's separator, between two rows only.
                if (i > 0) RowHairline()
                // The state leads line two: how long is left, then which
                // session and where.
                val words = listOfNotNull(item.remaining, item.title?.let { item.name }, "on $hostId")
                ListRow(
                    mark = "o",
                    tone = Design.Palette.inkDim.now,
                    name = item.title ?: item.name,
                    state = words.first(),
                    rest = words.drop(1).joinToString(" · "),
                    onOpen = { open = hostId to item.name },
                )
            }
        }
        if (result.isNotBlank()) Hint(result)
    }
}
