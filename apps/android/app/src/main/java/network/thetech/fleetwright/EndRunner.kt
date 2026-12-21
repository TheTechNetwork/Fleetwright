package network.thetech.fleetwright

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.launch

/**
 * Ending one of your runners before its minutes run out, on its own page.
 *
 * A runner is a GitHub Actions job that joined the fleet and waits out its
 * minutes. Somebody who started one they turned out not to need paid for it
 * until the timer ended; this cancels the run, with the same GitHub sign-in
 * that started it (Fleet.endRunner says which of the two ways, and why in
 * that order). EndRunner.swift is the same on iOS, word for word, which
 * test/end-runner-in-apps.test.js holds them to.
 *
 * OFFERED ONLY WHERE IT WOULD BE TAKEN (C-2): a runner (`gha-`, enrolled as
 * temporary), still enrolled, and this person's own. A machine from a
 * hypervisor ends from its pool page, and a permanent one is removed, not
 * ended; neither is offered this.
 *
 * ASKED IS NOT ENDED (C-5). The answer says GitHub was asked and when the
 * machine goes, and the row is not taken off Machines here: the fleet drops
 * it when the runner leaves.
 */
object EndRunnerWords {
    const val BUTTON = "End it now"
    const val WORKING = "Ending…"
    fun spoken(host: String) = "End $host now"
    fun spokenWorking(host: String) = "Ending $host"
    fun title(host: String) = "End $host now?"
    /** What is lost, said before it is: the confirmation's whole job. */
    const val LOSS = "The machine is destroyed, every session on it ends, and anything on it you have not collected is lost."
    const val ASKED = "Asked GitHub to cancel this machine. It goes within about a minute, then leaves Machines."
    const val NOT_RUNNING = "GitHub says this machine's run is no longer running. It leaves Machines once the fleet sees it go."
    const val REFUSED = "Your fleet would not end this machine."
    const val NO_RUN = "Your fleet did not name a run on GitHub, so nothing was cancelled."

    /** owner/repo, in the shape the coordinator keeps one (intents.js REPO_RE). */
    private val REPO = Regex("^[A-Za-z0-9][A-Za-z0-9-]{0,38}/(?!\\.{1,2}$)[A-Za-z0-9._-]{1,100}$")

    /** A GitHub Actions run id: digits and nothing else. */
    private val RUN = Regex("^[0-9]{1,20}$")

    fun isRepo(s: String): Boolean = REPO.matches(s)

    fun isRun(s: String): Boolean = RUN.matches(s)

    /**
     * Whether this page offers End it now: a runner, enrolled and not
     * revoked, whose owner is the person signed in. The coordinator names the
     * owner to a member only for their own, and to an admin for every one, so
     * it is compared, never taken as present-means-mine.
     */
    fun offered(host: Fleet.Host?, hostId: String, signedInAs: String): Boolean {
        if (host == null || host.hostId != hostId || !hostId.startsWith("gha-")) return false
        if (!host.ephemeral || host.revoked) return false
        val owner = host.owner?.trim()?.lowercase().orEmpty()
        if (owner.isEmpty()) return false
        return owner == signedInAs.trim().lowercase()
    }
}

/**
 * The control, its question, and the answer under it. It owns its own busy
 * flag, so a second press cannot send a second cancel while one is out.
 */
@Composable
fun EndRunnerControl(settings: Settings, hostId: String) {
    val scope = rememberCoroutineScope()
    var asking by remember(hostId) { mutableStateOf(false) }
    var busy by remember(hostId) { mutableStateOf(false) }
    var message by remember(hostId) { mutableStateOf("") }
    var failed by remember(hostId) { mutableStateOf(false) }
    // Whether a session on this machine pushes checkpoints, from the fleet's
    // own list. False until it answers and when it cannot be read, and then
    // the question says what it always did.
    var checkpointing by remember(hostId) { mutableStateOf(false) }
    LaunchedEffect(hostId) {
        checkpointing = runCatching { Fleet(settings).list() }.getOrNull()?.sessions.orEmpty()
            .any { it.hostId == hostId && !it.checkpointBranch.isNullOrEmpty() }
    }

    /**
     * Ask, and say what came back: the fleet's or GitHub's sentence, and this
     * file's only where neither gave one.
     */
    fun end() {
        scope.launch {
            busy = true
            message = ""
            val r = runCatching { Fleet(settings).endRunner(hostId) }
            r.onSuccess {
                failed = !it.ok
                message = it.text.ifBlank { if (it.ok) EndRunnerWords.ASKED else EndRunnerWords.REFUSED }
            }.onFailure {
                failed = true
                message = it.message ?: EndRunnerWords.REFUSED
            }
            busy = false
        }
    }

    if (asking) {
        AlertDialog(
            onDismissRequest = { asking = false },
            title = { Text(EndRunnerWords.title(hostId)) },
            // WITH A SESSION THAT PUSHES CHECKPOINTS HERE, what ending the
            // machine costs it, and the one thing that saves it.
            text = { Text(if (checkpointing) "${EndRunnerWords.LOSS} ${CheckpointWords.ENDING_LOSES}" else EndRunnerWords.LOSS) },
            confirmButton = {
                QuietButton(EndRunnerWords.BUTTON, onClick = { asking = false; end() }, destructive = true)
            },
            dismissButton = {
                QuietButton("Cancel", onClick = { asking = false })
            },
        )
    }

    QuietButton(
        if (busy) EndRunnerWords.WORKING else EndRunnerWords.BUTTON,
        onClick = { asking = true },
        enabled = !busy,
        destructive = true,
        modifier = Modifier
            .semantics { contentDescription = if (busy) EndRunnerWords.spokenWorking(hostId) else EndRunnerWords.spoken(hostId) },
    )
    // THE ANSWER ARRIVES AS A CHANGE, a crossfade, which Reduce Motion keeps
    // (docs/design-system.md, Motion). The same as iOS.
    AnimatedVisibility(
        visible = message.isNotBlank(),
        enter = fadeIn(Design.Motion.change()),
        exit = fadeOut(Design.Motion.change()),
    ) {
        Hint(message, if (failed) Design.Palette.bad.now else Design.Palette.ink.now)
    }
}
