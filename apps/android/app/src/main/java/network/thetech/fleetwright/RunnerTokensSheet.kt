package network.thetech.fleetwright

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.text.input.KeyboardCapitalization
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * The tokens a repository's workflow uses to join runners to this fleet as
 * you, and the screen that mints and revokes them.
 *
 * WHY A SCREEN. A runner token lives in a GitHub secret and is spent on every
 * run started by hand — the reusable half of runner central, kept beside the
 * single-use ticket the fleet mints when it dispatches a run itself. It has
 * been minted with curl since it shipped, which docs/runner-central.md showed
 * and the parity test recorded as a gap rather than a decision.
 *
 * WHAT A TOKEN IS, said on the screen because it is the thing people get
 * wrong: it authenticates nothing. It answers "whose runner is this" after
 * GitHub has already proved the job is real, and a leaked one attributes a
 * machine to you — it cannot call the API as you or admit a host by itself.
 *
 * SHOWN ONCE. The coordinator keeps a hash, so the value on this screen is
 * the only copy there will ever be. Matches the iOS screen field for field.
 */
@Composable
fun RunnerTokensSheet(settings: Settings, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var tokens by remember { mutableStateOf(listOf<Fleet.Client>()) }
    var name by remember { mutableStateOf("") }
    // The secret just minted, and the id it belongs to. Gone with the sheet;
    // nothing else holds it.
    var minted by remember { mutableStateOf<Pair<String, String>?>(null) }
    var result by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var loaded by remember { mutableStateOf(false) }
    var confirming by remember { mutableStateOf<Fleet.Client?>(null) }

    suspend fun load() {
        busy = true
        try {
            tokens = Fleet(settings).runnerTokens()
        } catch (e: Exception) {
            // The refusal reaches the screen rather than an empty list: an
            // empty list is a lie about a request that did not happen.
            result = e.message ?: "could not reach your fleet"
        }
        busy = false
        loaded = true
    }

    LaunchedEffect(Unit) { load() }

    confirming?.let { token ->
        AlertDialog(
            onDismissRequest = { confirming = null },
            title = { Text("Revoke ${token.name ?: "this token"}?") },
            text = {
                Text("The next run that presents it is refused. Put a new one in the repository's secret to let it back in.")
            },
            confirmButton = {
                QuietButton("Revoke", destructive = true, onClick = {
                    confirming = null
                    scope.launch {
                        busy = true
                        result = Fleet(settings).revokeRunnerToken(token.id).text
                        if (minted?.first == token.id) minted = null
                        load()
                    }
                })
            },
            dismissButton = { QuietButton("Cancel", onClick = { confirming = null }) },
        )
    }

    // A PAGE, NOT A DIALOG (docs/design-system.md, one design for every
    // page): a field, a list and a paragraph were a narrow card with a scroll
    // inside it. The revoke question above stays a dialog: one action, one
    // sentence.
    FullScreen(title = "Runner tokens", onDismiss = onDismiss) {
        SectionHead("Mint a token for a repository")
        OutlinedTextField(
            value = name,
            onValueChange = { name = it },
            placeholder = { Text("owner/repo") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(
                capitalization = KeyboardCapitalization.None,
                autoCorrectEnabled = false,
            ),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        PrimaryButton(
            "Mint a token",
            enabled = !busy && name.isNotBlank(),
            onClick = {
                scope.launch {
                    busy = true
                    try {
                        minted = Fleet(settings).mintRunnerToken(name.trim())
                        name = ""
                        result = ""
                    } catch (e: Exception) {
                        result = e.message ?: "could not mint a runner token"
                    }
                    load()
                }
            },
        )
        minted?.let { (_, token) ->
            // MONOSPACE, because the next thing that happens to it is
            // a paste into a repository secret. Said where, rather than
            // leaving the value to explain itself.
            Quoted(token)
            Hint("Shown once. Put it in the repository's FLEETWRIGHT_RUNNER_TOKEN secret.", Design.Palette.attention.now)
        }
        Hint(
            "A workflow started by hand presents this to join a runner to the fleet as you. It cannot "
                + "call the API and cannot admit a machine on its own — GitHub proves the job is real first.",
        )

        SectionHead("Tokens")
        if (tokens.isEmpty() && loaded) {
            Hint(
                "No runner tokens. A run not started by hand carries a single-use ticket instead, "
                    + "and needs none of these.",
            )
        }
        // A token has no page of its own to open, so it is not a ListRow:
        // a row on the ground, its name and what somebody deciding what to
        // revoke is asking, with Revoke beside it and a hairline between.
        Column {
            tokens.forEachIndexed { i, token ->
                if (i > 0) RowHairline()
                Row(
                    Modifier.fillMaxWidth().padding(vertical = Design.Space.insideTight),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Design.Space.hair / 2)) {
                        Text(token.name ?: "unnamed", style = Design.Style.bodyStrong, color = Design.Palette.ink.now)
                        Text(describeToken(token), style = Design.Style.micro, color = Design.Palette.inkDim.now)
                    }
                    QuietButton("Revoke", onClick = { confirming = token }, enabled = !busy, destructive = true)
                }
            }
        }
        // SAID BEFORE IT MATTERS: revoking is refused at the next
        // enrolment, and a runner already in the fleet stays until its
        // job ends.
        Hint(
            "Revoking stops the next run from joining. A runner already joined keeps working "
                + "until its job ends.",
        )

        if (result.isNotBlank()) {
            Text(result, style = Design.Style.bodySmall, color = Design.Palette.ink.now)
        }
    }
}

/**
 * "you@example.com · minted 3 Mar 2026 · never used", which is what somebody
 * deciding what to revoke is asking. NEVER USED AND USED LONG AGO MUST LOOK
 * DIFFERENT.
 */
private fun describeToken(token: Fleet.Client): String {
    val dates = DateFormat.getDateInstance(DateFormat.MEDIUM)
    val parts = mutableListOf<String>()
    token.email?.let { parts.add(it) }
    token.createdAt?.takeIf { it > 0 }?.let { parts.add("minted " + dates.format(Date(it))) }
    val seen = token.lastSeenAt
    parts.add(if (seen != null && seen > 0) "last run " + dates.format(Date(seen)) else "never used")
    return parts.joinToString(" · ")
}
