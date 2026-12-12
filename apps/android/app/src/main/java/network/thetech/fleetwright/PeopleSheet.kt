package network.thetech.fleetwright

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.snap
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.text.KeyboardActions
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
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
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
    // WHO MAY SIGN IN BESIDES THEM, and the fleet's name (FleetSettingsWords):
    // null until the fleet has said, and from a coordinator older than them;
    // why it could not be loaded, when it could not.
    var fleetSettings by remember { mutableStateOf<Fleet.FleetSettings?>(null) }
    var fleetSettingsFailed by remember { mutableStateOf<String?>(null) }

    suspend fun loadSettings() {
        try {
            fleetSettings = Fleet(settings).fleetSettings()
            fleetSettingsFailed = null
        } catch (e: Exception) {
            fleetSettingsFailed = e.message ?: "could not reach your fleet"
        }
    }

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
    LaunchedEffect(Unit) { loadSettings() }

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
            // The list the deployment set is shown below once the fleet has
            // said it; until then, and from a fleet older than that, this
            // says where it is.
            Hint(
                if (fleetSettings != null) FleetSettingsWords.INVITED_NONE
                else "Nobody invited yet. The people in this deployment's own allow list are not shown here — " +
                    "they were set when it was deployed.",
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

        FleetSettingsSections(settings, fleetSettings, fleetSettingsFailed) { fleetSettings = it }
    }
}

/**
 * Who may sign in to this fleet, and what it is called: on People, for its
 * admins, under the invitations.
 *
 * BOTH USED TO BE THE DEPLOYMENT'S. `FLEETWRIGHT_AUTH_ALLOW` and
 * `FLEETWRIGHT_NAME` were one value for the coordinator, set by whoever
 * deployed it, and a coordinator that holds several fleets cannot read them
 * that way: every fleet would admit the first one's people. So a fleet there
 * keeps its own, and its admins change them (CONTRACT-T §3.3; the
 * coordinator's fleet-settings.js). The fleet that existed first copied the
 * deployment's once, the first time it was one of several, and from then on
 * nothing reads the deployment's for it: this screen is the only place left to
 * add a colleague's domain.
 *
 * A CHANGE IS OFFERED ONLY WHERE THE FLEET TAKES ONE (C-2). `from: fleet` is a
 * fleet that keeps its own, and the list and the name are changed here.
 * `from: environment` is a coordinator with one fleet, which reads the
 * deployment's and refuses a change from anywhere else, so both are shown and
 * the sentence under each says where it is changed. Anything else is a value
 * this build does not know, and is shown with neither.
 *
 * COULD NOT LOAD IS NOT NOBODY (C-5). A failed read says so, with the fleet's
 * reason; an older coordinator with no such route has nothing to show and the
 * sections are not drawn.
 *
 * The same words on iOS (FleetSettings.swift), held together by
 * test/helpers/fleet-settings-words.js.
 */
object FleetSettingsWords {
    const val ALLOW_HEAD = "Who may sign in"
    const val NAME_HEAD = "This fleet's name"
    const val EMPTY = "Nobody is on the list. Only the people invited can sign in."
    const val ENTRY_PLACEHOLDER = "@example.com or someone@example.com"
    const val ADD = "Add to the list"
    const val REMOVE = "Remove"
    const val SAVE_NAME = "Save the name"
    const val COULD_NOT_LOAD = "Could not load who may sign in."
    const val INVITED_NONE = "Nobody invited yet."
    const val ALLOW_FLEET = "A whole address lets in one person, and @example.com everybody at that domain. " +
        "The people invited above can sign in whatever this list says."
    const val ALLOW_ENVIRONMENT = "This list is FLEETWRIGHT_AUTH_ALLOW where this fleet is deployed, and is changed there."
    const val NAME_FLEET = "What an invitation calls this fleet."
    const val NAME_ENVIRONMENT = "What an invitation calls this fleet. It is FLEETWRIGHT_NAME where this fleet is deployed, " +
        "and is changed there."

    /** The longest name the fleet takes (MAX_FLEET_NAME). */
    const val NAME_MAX = 60

    /** The sentence under the list, by where it is kept; none for a value this build does not know. */
    fun allowFooter(from: String?): String? = when (from) {
        "fleet" -> ALLOW_FLEET
        "environment" -> ALLOW_ENVIRONMENT
        else -> null
    }

    /** The sentence under the name, the same way. */
    fun nameFooter(from: String?): String? = when (from) {
        "fleet" -> NAME_FLEET
        "environment" -> NAME_ENVIRONMENT
        else -> null
    }

    /** An entry as the fleet keeps it: trimmed and in lower case. */
    fun entry(typed: String): String = typed.trim().lowercase()

    /**
     * Whether Add would send something the list does not already hold. The
     * fleet checks the shape and says what is wrong; this only keeps the
     * button from sending nothing new.
     */
    fun mayAdd(typed: String, allow: List<String>): Boolean {
        val e = entry(typed)
        return e.contains("@") && !e.contains(" ") && e !in allow
    }

    /** Whether Save would send a name the fleet takes and does not already have. */
    fun maySave(typed: String, current: String?): Boolean {
        val n = typed.trim()
        return n.isNotEmpty() && n.length <= NAME_MAX && n != current
    }
}

/** The two sections, drawn on People under the invitations. */
@Composable
private fun FleetSettingsSections(
    settings: Settings,
    shown: Fleet.FleetSettings?,
    failed: String?,
    onShown: (Fleet.FleetSettings) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val reduced = Design.Motion.reduced()
    var entry by remember { mutableStateOf("") }
    // The name being typed, or null while it is the fleet's own.
    var draft by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var allowSaid by remember { mutableStateOf("") }
    var nameSaid by remember { mutableStateOf("") }

    if (shown == null) {
        if (failed != null) {
            SectionHead(FleetSettingsWords.ALLOW_HEAD)
            Hint(FleetSettingsWords.COULD_NOT_LOAD, Design.Palette.ink.now)
            Hint(failed)
        }
        return
    }

    /** Send the whole list; what the fleet keeps comes back and is shown. */
    fun setAllow(allow: List<String>, then: () -> Unit = {}) {
        scope.launch {
            busy = true
            val reply = Fleet(settings).setSignInAllow(allow)
            reply.settings?.let { onShown(it); then() }
            allowSaid = reply.text
            busy = false
        }
    }

    SectionHead(FleetSettingsWords.ALLOW_HEAD)
    Column(
        Modifier.fillMaxWidth().animateContentSize(animationSpec = Design.Motion.settle<IntSize>(reduced) ?: snap()),
        verticalArrangement = Arrangement.spacedBy(Design.Space.hair),
    ) {
        if (shown.allow.isEmpty()) Hint(FleetSettingsWords.EMPTY)
        shown.allow.forEach { e ->
            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    e,
                    style = Design.Style.label,
                    fontFamily = FontFamily.Monospace,
                    color = Design.Palette.ink.now,
                    modifier = Modifier.weight(1f),
                )
                if (shown.changeable) {
                    QuietButton(
                        text = FleetSettingsWords.REMOVE,
                        enabled = !busy,
                        destructive = true,
                        modifier = Modifier.semantics { contentDescription = "${FleetSettingsWords.REMOVE} $e" },
                        onClick = { setAllow(shown.allow.filter { it != e }) },
                    )
                }
            }
        }
    }
    if (shown.changeable) {
        val add = {
            val e = FleetSettingsWords.entry(entry)
            setAllow(shown.allow + e) { entry = "" }
        }
        OutlinedTextField(
            value = entry,
            onValueChange = { entry = it },
            placeholder = { Text(FleetSettingsWords.ENTRY_PLACEHOLDER) },
            singleLine = true,
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Email,
                capitalization = KeyboardCapitalization.None,
                autoCorrectEnabled = false,
                imeAction = ImeAction.Done,
            ),
            keyboardActions = KeyboardActions(onDone = { if (!busy && FleetSettingsWords.mayAdd(entry, shown.allow)) add() }),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        QuietButton(
            text = FleetSettingsWords.ADD,
            enabled = !busy && FleetSettingsWords.mayAdd(entry, shown.allow),
            onClick = add,
        )
    }
    if (allowSaid.isNotBlank()) Hint(allowSaid, Design.Palette.ink.now)
    FleetSettingsWords.allowFooter(shown.from)?.let { Hint(it) }

    SectionHead(FleetSettingsWords.NAME_HEAD)
    if (shown.changeable) {
        OutlinedTextField(
            value = draft ?: shown.name.orEmpty(),
            onValueChange = { draft = it },
            label = { Text(FleetSettingsWords.NAME_HEAD) },
            singleLine = true,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words, imeAction = ImeAction.Done),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        QuietButton(
            text = FleetSettingsWords.SAVE_NAME,
            enabled = !busy && FleetSettingsWords.maySave(draft.orEmpty(), shown.name),
            onClick = {
                val typed = draft.orEmpty().trim()
                scope.launch {
                    busy = true
                    val reply = Fleet(settings).setFleetName(typed)
                    reply.settings?.let {
                        onShown(it)
                        draft = null
                    }
                    nameSaid = reply.text
                    busy = false
                }
            },
        )
    } else {
        shown.name?.takeIf { it.isNotBlank() }?.let { Text(it, style = Design.Style.body, color = Design.Palette.ink.now) }
    }
    if (nameSaid.isNotBlank()) Hint(nameSaid, Design.Palette.ink.now)
    FleetSettingsWords.nameFooter(shown.from)?.let { Hint(it) }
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
