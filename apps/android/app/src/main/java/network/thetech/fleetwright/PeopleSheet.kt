package network.thetech.fleetwright

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * Who is allowed into this fleet, and the screen that lets somebody in.
 *
 * Adding a person used to mean editing `FLEETWRIGHT_AUTH_ALLOW` in
 * `wrangler.toml`, committing, and waiting for a deploy — a CODE CHANGE PER
 * PERSON, by the one person who could already do everything. The iOS app has
 * had this screen since invitations shipped; this app rendered the same fleet
 * with no way to let anybody into it, while the roadmap said both phones had
 * it.
 *
 * WHAT AN INVITATION IS, said on the screen because it is the thing people get
 * wrong about invitations: permission to attempt a sign-in, not a credential.
 * There is no link to send and nothing to leak — the person signs in with
 * Google as themselves, and the coordinator checks the verified address
 * against this list. So "invite" here means "add an address", and the only
 * thing to send them is the app.
 *
 * ADMIN ONLY, in every direction including reading: a list of who has been
 * invited is a list of colleagues. The screen does not check that itself — it
 * asks, and shows the refusal, which is the pattern the host list uses and the
 * one that keeps the app from having a second opinion about who is allowed
 * to do what.
 *
 * Matches the iOS screen field for field.
 */
@Composable
fun PeopleSheet(settings: Settings, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var invites by remember { mutableStateOf(listOf<Fleet.Invite>()) }
    var email by remember { mutableStateOf("") }
    var note by remember { mutableStateOf("") }
    var result by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var loaded by remember { mutableStateOf(false) }

    suspend fun load() {
        busy = true
        try {
            invites = Fleet(settings).invites()
        } catch (e: Exception) {
            // The refusal reaches the screen rather than an empty list. A
            // member asking this gets "needs an admin credential", which is
            // an answer; an empty list is a lie.
            result = e.message ?: "could not reach your fleet"
        }
        busy = false
        loaded = true
    }

    LaunchedEffect(Unit) { load() }

    // THE INVITATION WHOSE PAGE IS OPEN, by address. Looked up in the list as
    // it is now, so one withdrawn from its page closes it.
    var open by remember { mutableStateOf<String?>(null) }

    // AN INVITATION'S PAGE: who, what for, who invited them and when, and the
    // one thing to do about it.
    open?.let { address ->
        invites.firstOrNull { it.email == address }?.let { invite ->
            FullScreen(title = invite.email, onDismiss = { open = null }) {
                invite.note?.let { Hint(it) }
                Hint(describeInvite(invite))
                QuietButton(
                    text = "Withdraw",
                    enabled = !busy,
                    destructive = true,
                    onClick = {
                        scope.launch {
                            busy = true
                            result = Fleet(settings).uninvite(invite.email).text
                            load()
                        }
                    },
                )
                // SAID BEFORE IT MATTERS. Withdrawing stops a future sign-in
                // and does nothing to a phone already signed in — a smaller
                // action than the word suggests, and the gap is exactly where
                // somebody would assume otherwise.
                Hint(WITHDRAW_SENTENCE)
                if (result.isNotBlank()) Hint(result)
            }
        }
    }

    FullScreen(title = "People", onDismiss = onDismiss) {
        SectionHead("Invite somebody")
        OutlinedTextField(
            value = email,
            onValueChange = { email = it },
            placeholder = { Text("their@email.com") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Email,
                capitalization = KeyboardCapitalization.None,
                autoCorrectEnabled = false,
            ),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        // Optional, and worth having: six months later "who is
        // e6591050@gmail.com" is a real question, and the answer is
        // cheapest to record now.
        OutlinedTextField(
            value = note,
            onValueChange = { note = it },
            placeholder = { Text("what they are here for (optional)") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        Hint(
            "They sign in as themselves with Google — there is no link to send and nothing to leak. "
                + "Send them the app. They will bring their own Claude, GitHub and Cloudflare accounts, "
                + "and see only the sessions they start.",
        )
        // THE PAGE'S ONE STEP FORWARD.
        PrimaryButton(
            text = "Invite",
            enabled = !busy && email.contains("@"),
            onClick = {
                scope.launch {
                    busy = true
                    val reply = Fleet(settings).invite(email.trim(), note)
                    result = reply.text
                    if (reply.ok) {
                        email = ""
                        note = ""
                    }
                    load()
                }
            },
        )

        SectionHead("Invited")
        if (invites.isEmpty() && loaded) {
            Hint(
                "Nobody invited yet. The people in this deployment's own allow list are not shown here — "
                    + "they were set when it was deployed.",
            )
        }
        // A LIST OF THINGS: each invitation a row (ListRow) opening its page,
        // where Withdraw is. Nobody invited is asking anything yet, so none is
        // a card.
        Column {
            invites.forEachIndexed { i, invite ->
                // The list's separator, between two rows only.
                if (i > 0) RowHairline()
                val words = listOfNotNull(describeInvite(invite).takeIf { it.isNotBlank() }, invite.note?.takeIf { it.isNotBlank() })
                ListRow(
                    mark = ".",
                    tone = Design.Palette.inkDim.now,
                    name = invite.email,
                    state = words.firstOrNull() ?: "",
                    rest = words.drop(1).joinToString(" · "),
                    onOpen = { open = invite.email },
                )
            }
        }
        Hint(WITHDRAW_SENTENCE)

        if (result.isNotBlank()) Hint(result)
    }
}

/**
 * What withdrawing does and does not do, said under the list and on each
 * invitation's page, before the tap.
 */
private const val WITHDRAW_SENTENCE = "Withdrawing stops them signing in again. A phone they have already signed in on keeps " +
    "working until you revoke it under Devices."

/**
 * "invited by you · 3 Mar 2026" — who and roughly when, which is what somebody
 * scanning this list is actually asking.
 */
private fun describeInvite(invite: Fleet.Invite): String {
    val parts = mutableListOf<String>()
    invite.invitedBy?.let { parts.add("invited by $it") }
    invite.at?.takeIf { it > 0 }?.let { parts.add(DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(it))) }
    return parts.joinToString(" · ")
}
