package network.thetech.fleetwright

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import kotlinx.coroutines.launch

/**
 * Whether this person's Claude login is kept for their runners and the boxes
 * they approve: the vault's Claude row, which a runner fetches when it joins
 * (src/fleet/minter/claude.js). The same four answers as iOS (ClaudeSetup.swift).
 *
 * FOUR, NOT TWO. "Not kept" only when the vault answered without a Claude row.
 * With no GitHub sign-in on this phone the vault cannot be asked, which is a
 * step to take rather than a fact; a vault that did not answer is cannot tell,
 * which draws nothing.
 */
internal enum class ClaudeKept { Kept, Missing, NeedsGitHub, CannotTell }

internal suspend fun claudeKept(settings: Settings): ClaudeKept {
    if (!settings.configured) return ClaudeKept.CannotTell
    if (!PhoneGitHub(settings).signedIn) return ClaudeKept.NeedsGitHub
    val contents = runCatching { PhoneVault(settings).list(Fleet(settings)) }.getOrNull() ?: return ClaudeKept.CannotTell
    return if (contents.items.any { it.name == "claude" }) ClaudeKept.Kept else ClaudeKept.Missing
}

/**
 * Keep a Claude login for your runners, in the order it has to happen: this
 * phone's GitHub sign-in first, because the minter keeps the login under that
 * account, then the token.
 *
 * WRITTEN BECAUSE NOTHING ASKED. A runner started from New session joined with
 * no Claude login and refused the session it was started for; the only place to
 * keep one was a field deep under Credentials. This is that field where it is
 * needed: on Sessions after sign-in, and in New session for a new machine. The
 * same words as iOS, held equal by test/claude-setup-in-apps.test.js.
 *
 * FOR A MEMBER, when one is given (docs/members.md): the same rows, kept in
 * that member's vault by one of its custodians and never in this person's
 * own. The sentences name the member, because "my Claude login" over
 * somebody else's vault would be a claim about the wrong one.
 *
 * @param primary whether its next step is the page's one filled button: true
 *   on Set up Claude, where these steps are the page, and false where they sit
 *   inside a page whose own next step is something else (Credentials, New
 *   session), which keeps every step quiet.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun ClaudeSetup(settings: Settings, member: Fleet.Member? = null, primary: Boolean = false, onKept: () -> Unit = {}) {
    val scope = rememberCoroutineScope()
    val phone = remember { PhoneGitHub(settings) }
    val uri = LocalUriHandler.current
    // Bumped when the GitHub sign-in changes, so this redraws into its next step.
    var generation by remember { mutableIntStateOf(0) }
    var draft by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    var failed by remember { mutableStateOf(false) }
    // Machines that could run `claude setup-token` for this person. Empty until
    // asked and on a fleet with none connected, which leaves only the paste
    // field: nothing is offered that could not happen.
    var machines by remember { mutableStateOf(emptyList<String>()) }
    var machine by remember { mutableStateOf("") }
    // The sign-in page the chosen machine started, once it has.
    var page by remember { mutableStateOf<String?>(null) }
    var pageHost by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    // The save button's words: whose login it is. The same on iOS.
    val saveLabel = member?.let { "Save ${it.name}'s Claude login" } ?: "Save my Claude login"

    Column(verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
        val signedIn = remember(generation) { phone.signedIn }
        if (!signedIn) {
            Hint("Sign in to GitHub first.")
            PhoneGitHubSignIn(settings, onChanged = { generation++ })
        } else {
            LaunchedEffect(Unit) {
                machines = Fleet(settings).fleetHosts().filter { it.state != "offline" }.map { it.hostId }.sorted()
                if (machine.isBlank()) machine = machines.firstOrNull().orEmpty()
            }
            Hint(
                member?.let { "Sessions started as ${it.name} run on the Claude sign-in saved here. Add it once." }
                    ?: "Sessions run on your Claude subscription. Add it once.",
            )
            val opened = page
            if (opened != null) {
                // A MACHINE IS MAKING IT. The page opened by itself; the button
                // is for coming back to it. Numbered, because the person leaves
                // the app in the middle and has to know what they are coming
                // back to do.
                QuietButton(text = "1. Open the sign-in page", onClick = { uri.openUri(opened) })
                Hint("2. Sign in to Claude, copy the code the page shows, and paste it here.")
                OutlinedTextField(
                    value = code,
                    onValueChange = { code = it.trim() },
                    label = { Text("Code from the sign-in page") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Password,
                    ),
                    colors = fleetFieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                val saveFromMachine: () -> Unit = {
                    scope.launch {
                        busy = true
                        val sending = code
                        code = ""
                        val r = phone.keepFromMachine(Fleet(settings), pageHost, sending, member?.id)
                        failed = r.isFailure
                        result = r.getOrElse { it.message ?: "$pageHost did not sign you in." }
                        if (r.isSuccess) {
                            page = null
                            onKept()
                        }
                        busy = false
                    }
                }
                val saveFromMachineLabel = if (busy) "Saving…" else if (member == null) "3. Save my Claude login" else "3. $saveLabel"
                // STEP 3 IS WHERE THIS PAGE GOES NEXT.
                if (primary) {
                    PrimaryButton(text = saveFromMachineLabel, enabled = !busy && code.isNotBlank(), onClick = saveFromMachine)
                } else {
                    QuietButton(text = saveFromMachineLabel, enabled = !busy && code.isNotBlank(), onClick = saveFromMachine)
                }
                QuietButton(text = "Cancel", onClick = { page = null; code = "" })
            } else {
                // WRITTEN BECAUSE IT WAS ASKED FOR: "If a host is available why
                // not offer to run it, return the link, open the page, capture
                // the token?" The field below wanted the output of a command run
                // on a computer, from somebody holding a phone.
                if (machines.isNotEmpty()) {
                    if (machines.size > 1) {
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
                            machines.forEach { m ->
                                FilterChip(selected = m == machine, onClick = { machine = m }, label = { Text(m) })
                            }
                        }
                    }
                    val makeIt: () -> Unit = {
                        scope.launch {
                            busy = true
                            result = ""
                            val reply = Fleet(settings).setupToken(machine, kind = "login")
                            val url = reply.url
                            if (reply.ok && url != null) {
                                page = url
                                pageHost = machine
                                code = ""
                                runCatching { uri.openUri(url) }
                            } else {
                                failed = true
                                result = reply.text.ifBlank { "$machine did not start a sign-in." }
                            }
                            busy = false
                        }
                    }
                    val makeItLabel = if (busy) "Starting…" else "Make it on $machine"
                    // A MACHINE MAKING IT IS THE WAY FORWARD where there is one.
                    if (primary) {
                        PrimaryButton(text = makeItLabel, enabled = !busy && machine.isNotBlank(), onClick = makeIt)
                    } else {
                        QuietButton(text = makeItLabel, enabled = !busy && machine.isNotBlank(), onClick = makeIt)
                    }
                    Hint("Works with Remote Control. $machine keeps no copy.")
                }
                // THE LIMIT IS SAID ONCE. With a machine offered, the line
                // above says which kind works with Remote Control, so this one
                // does not say it again; with none, this is the only path and
                // the only place to say it.
                Hint(
                    if (machines.isEmpty()) {
                        "Paste a token from claude setup-token. It cannot open Remote Control."
                    } else {
                        "Or paste a token from claude setup-token."
                    },
                )
                OutlinedTextField(
                    value = draft,
                    onValueChange = { draft = it.trim() },
                    label = { Text("Token from claude setup-token") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Password,
                    ),
                    colors = fleetFieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                val savePasted: () -> Unit = {
                    scope.launch {
                        busy = true
                        val r = if (member != null) {
                            PhoneVault(settings).keepClaude(Fleet(settings), draft, null, member.id)
                        } else {
                            phone.depositClaudeLogin(Fleet(settings), draft)
                        }
                        failed = r.isFailure
                        result = r.getOrElse { it.message ?: "Your fleet did not save it." }
                        if (r.isSuccess) {
                            draft = ""
                            onKept()
                        }
                        busy = false
                    }
                }
                val savePastedLabel = if (busy) "Saving…" else saveLabel
                // The paste is the way forward only where no machine can make
                // it; beside a machine that can, it is the other way, and quiet.
                if (primary && machines.isEmpty()) {
                    PrimaryButton(text = savePastedLabel, enabled = !busy && draft.isNotBlank(), onClick = savePasted)
                } else {
                    QuietButton(text = savePastedLabel, enabled = !busy && draft.isNotBlank(), onClick = savePasted)
                }
            }
        }
        if (result.isNotBlank()) {
            Hint(result, color = if (failed) Design.Palette.bad.now else Design.Palette.ink.now)
        }
    }
}

/** The onboarding ask, on Sessions, until the login is kept or put off. */
@Composable
internal fun ClaudeSetupCard(onSetUp: () -> Unit, onPutOff: () -> Unit) {
    // A CARD, BECAUSE IT IS ASKING: sessions cannot start until it is
    // answered. So it wears the attention ring, the one tone a card on the
    // Sessions list spends, and carries its own two answers.
    Column(
        Modifier
            .fillMaxWidth()
            .fleetCard(radius = Design.Radius.cardSmall, ring = Design.Palette.attention.now)
            .padding(Design.Space.groupTight),
        verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
    ) {
        Text("Finish setting up", style = Design.Style.bodyStrong, color = Design.Palette.ink.now)
        Text(
            "Add your Claude account so sessions can start.",
            style = Design.Style.bodySmall,
            color = Design.Palette.inkDim.now,
        )
        Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
            QuietButton(text = "Set up Claude", onClick = onSetUp)
            QuietButton(text = "Not now", onClick = onPutOff)
        }
    }
}

/** The same steps as a page of their own, opened from the card. */
@Composable
internal fun ClaudeSetupScreen(settings: Settings, onDismiss: () -> Unit) {
    FullScreen(title = "Set up Claude", onDismiss = onDismiss) {
        SectionHead("Claude for your sessions")
        ClaudeSetup(settings, primary = true, onKept = onDismiss)
    }
}
