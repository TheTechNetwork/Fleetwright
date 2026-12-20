package network.thetech.fleetwright

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AssistChip
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp

/**
 * Checkpoint commits (protocol 35, docs/checkpoints.md): the words, the rules
 * and the one section a person meets them in, in one file because three
 * screens say them. New session's Checkpoints section, the line on a
 * session's page, and the sentence where a machine is ended. iOS says every
 * one of these in Checkpoints.swift, test/checkpoint-in-apps.test.js holds
 * the two to the same words and to src/fleet/protocol/checkpoint.js, and both
 * run test/fixtures/parity/checkpoint-line.json.
 *
 * WHAT IT IS. A session started with a checkpoint has its git checkout
 * committed and pushed to a branch of its own on an interval, by the machine
 * it runs on, and once more when it is stopped. It is how work on a machine
 * that ends is not lost with it.
 *
 * WHAT THE PHONE SIGNS. Three parameters of the start, with the rest of it:
 * the branch, the minutes between checkpoints, and whether a public
 * repository is allowed. Signed, so neither the fleet nor the session can
 * turn any of them on afterwards.
 *
 * DRAWN ONLY WHERE IT CAN DO SOMETHING (C-2), and never on a guess (C-5).
 * The section is offered on a fleet that speaks 35, toward a machine that
 * says it can push checkpoints, or a new machine that will be given a
 * repository token. Anywhere else one sentence says why not, or, on a fleet
 * too old to carry the setting, nothing is drawn: it would start the session
 * and drop the setting. A machine that has not said is "has not said", never
 * "cannot".
 */
object Checkpoints {
    /** The protocol the fleet and a machine must speak (`CHECKPOINT_PROTOCOL`). */
    const val SINCE = 35
    /** The minutes between checkpoints, as offered, and the one chosen first (inside `CHECKPOINT_MINUTES`). */
    val EVERY_CHOICES = listOf(5, 15, 30, 60)
    const val EVERY_DEFAULT = 15
    /** The longest a branch name may be (`CHECKPOINT_BRANCH_MAX`). */
    const val BRANCH_MAX = 100
    /**
     * The names no checkpoint goes to, whatever the repository calls its
     * default branch (`CHECKPOINT_BRANCH_RE`). The machine refuses the
     * default branch itself when it pushes, since only GitHub knows it.
     */
    val TAKEN = listOf("main", "master", "head", "gh-pages")
    /** The fields of a start that travel as numbers. */
    const val EVERY_PARAM = "checkpointEvery"

    private const val BRANCH_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/-"

    /**
     * What is wrong with a branch as typed, or null for one a checkpoint can
     * use. The same rule as `CHECKPOINT_BRANCH_RE`, written out, so a name
     * the fleet would refuse holds Start back here with the reason beside
     * the field, and the table both phones run says they agree with it.
     */
    fun branchProblem(typed: String): String? {
        val branch = typed.trim()
        if (branch.isEmpty()) return CheckpointWords.NAME_ONE
        val lower = branch.lowercase()
        if (lower in TAKEN) return CheckpointWords.NAME_ONE
        val first = branch.first()
        val ok = branch.length <= BRANCH_MAX &&
            branch.all { it in BRANCH_CHARS } &&
            first != '.' && first != '_' && first != '/' && first != '-' &&
            !lower.startsWith("refs/") &&
            !branch.contains("..") && !branch.contains("//") && !branch.contains("/.") &&
            !lower.contains(".lock/") && !lower.endsWith(".lock") &&
            !branch.endsWith("/") && !branch.endsWith(".")
        return if (ok) null else CheckpointWords.NOT_A_NAME
    }

    /** Whether New session draws the section, the one sentence that says why it does not, or nothing. */
    sealed class Offer {
        object Drawn : Offer()
        data class Says(val text: String) : Offer()
        object Hidden : Offer()
    }

    /** What a machine said that the rule reads, and nothing else of it. */
    data class Machine(
        val hostId: String,
        /** True can, false cannot, null has not said. */
        val checkpoints: Boolean? = null,
        /** Why it cannot, as the machine's word: `no-git` or `windows`. */
        val why: String? = null,
        /** The protocol it speaks, or null when it has not said. */
        val speaks: Int? = null,
    ) {
        constructor(host: Fleet.FleetHost) : this(host.hostId, host.checkpoints, host.checkpointsWhy, host.protocol)
    }

    /**
     * The rule, from what the fleet and the machines said.
     *
     * [fleetSpeaks]: the protocol the fleet says it speaks, or null when it
     * did not say. Below 35 it would take the start and drop the setting, so
     * nothing is offered and nothing is said of it. [newPlatform]: the
     * operating system of a machine that does not exist yet, or null. It has
     * said nothing; what is known is that a Windows runner is given no
     * repository token. [chosen]: the machine picked under Where, or null
     * while the fleet picks. [reachable]: the machines it could land on.
     */
    fun offer(fleetSpeaks: Int?, newPlatform: String?, chosen: Machine?, reachable: List<Machine>): Offer {
        if (fleetSpeaks == null || fleetSpeaks < SINCE) return Offer.Hidden
        if (newPlatform != null) return if (newPlatform == "windows") Offer.Says(CheckpointWords.NEW_WINDOWS) else Offer.Drawn
        if (chosen != null) {
            return when {
                chosen.checkpoints == true -> Offer.Drawn
                chosen.checkpoints == false -> Offer.Says(CheckpointWords.cannot(chosen.hostId, chosen.why))
                chosen.speaks != null && chosen.speaks < SINCE -> Offer.Says(CheckpointWords.tooOld(chosen.hostId))
                else -> Offer.Says(CheckpointWords.notSaid(chosen.hostId))
            }
        }
        if (reachable.any { it.checkpoints == true }) return Offer.Drawn
        return if (reachable.isEmpty()) Offer.Hidden else Offer.Says(CheckpointWords.NO_MACHINE)
    }

    /**
     * What New session asked for, handed up with the start and signed when
     * it is sent ([Fleet.start]), or carried beside a new machine and signed
     * into the grant for the start it becomes ([HELD_START_KEYS]).
     */
    data class Ask(val branch: String, val every: Int, val allowPublic: Boolean) {
        /**
         * The three parameters as a held start carries them, all words. The
         * interval always travels, so what was chosen is what is signed, and
         * the switch only when it is on: absent is no.
         */
        val params: Map<String, String>
            get() = buildMap {
                put("checkpointBranch", branch)
                put(EVERY_PARAM, every.toString())
                if (allowPublic) put("checkpointPublic", "yes")
            }
    }

    /**
     * What a session's machine said of its checkpoints, as the fleet passes
     * it on (`checkpointSession`). [at] is when the machine last tried, in
     * epoch milliseconds, and [ok] how it went: true pushed or nothing to
     * push, false refused or failed, null still waiting for a checkout.
     * [pushedAt] and [commit] are the last one that landed, and [text] the
     * machine's own sentence about its last try.
     */
    data class Said(
        val branch: String? = null,
        val every: Int? = null,
        val allowPublic: Boolean? = null,
        val repo: String? = null,
        val at: Long? = null,
        val ok: Boolean? = null,
        val pushedAt: Long? = null,
        val commit: String? = null,
        val text: String? = null,
    )

    /**
     * How long ago, in whole units and plain words: the same on both phones
     * whatever the phone's language is set to, so the table can hold them to
     * it. A time ahead of this phone's clock is "just now".
     */
    fun ago(then: Long, now: Long): String {
        val minutes = (maxOf(0L, now - then) / 60_000L).toInt()
        if (minutes < 1) return "just now"
        if (minutes < 60) return if (minutes == 1) "1 minute ago" else "$minutes minutes ago"
        val hours = minutes / 60
        if (hours < 48) return if (hours == 1) "1 hour ago" else "$hours hours ago"
        return "${hours / 24} days ago"
    }

    /**
     * The line on a session's page, or null for a session with no
     * checkpoints, which is not "none pushed" and draws nothing.
     *
     * NEVER A PUSH IT DOES NOT KNOW OF (C-5): "pushed" is said only with the
     * time and the commit the machine recorded; a try that failed is said in
     * the machine's own sentence, with the last one that landed after it;
     * and before any, "Nothing pushed yet".
     */
    fun line(s: Said, now: Long): String? {
        val branch = s.branch?.takeIf { it.isNotEmpty() } ?: return null
        val open = if (s.allowPublic == true) " A public repository is allowed." else ""
        val lastPushed = s.pushedAt?.let { " Last pushed ${ago(it, now)}." }.orEmpty()
        if (s.at != null && s.ok == false) {
            val why = s.text?.takeIf { it.isNotEmpty() } ?: "The machine did not say why."
            return "Checkpoint not pushed: $why$lastPushed$open"
        }
        if (s.pushedAt != null && s.commit != null && s.commit.length >= 7) {
            val place = s.repo?.takeIf { it.isNotEmpty() }?.let { " in $it" }.orEmpty()
            return "Checkpoint pushed ${ago(s.pushedAt, now)} to $branch$place (${s.commit.take(7)}).$open"
        }
        // STILL WAITING, in the machine's words: no checkout to push yet.
        if (s.at != null && s.ok == null && !s.text.isNullOrEmpty()) return "${s.text}$open"
        return "Checkpoints to $branch every ${s.every ?: EVERY_DEFAULT} minutes. Nothing pushed yet.$open"
    }
}

/** The words, the same on iOS (Checkpoints.swift). */
object CheckpointWords {
    const val HEADING = "Checkpoints"
    const val PICKER_LABEL = "Checkpoint"
    const val OFF = "Off"
    fun every(minutes: Int): String = if (minutes == 60) "Every hour" else "Every $minutes minutes"
    const val BRANCH_LABEL = "Branch"
    /** The field's example, shown while it is empty. Never sent. */
    const val BRANCH_EXAMPLE = "cloud-work"
    /** What turning it on does, under the section. */
    const val WHAT = "Commits what changed in the session’s checkout and pushes it to this branch on GitHub, and once more when the session is stopped. Never to main or the repository’s default branch. Files that look like credentials are left out."
    /** Why Start is held back: no branch yet, or one of the names never used. */
    const val NAME_ONE = "Name a branch of its own. Not main, master or gh-pages."
    /** And for a name git or GitHub would not take. */
    const val NOT_A_NAME = "That is not a branch name a checkpoint can use. Use letters, digits, dots, dashes, underscores and slashes, starting with a letter or digit."
    /** The switch, and what each position means. */
    const val PUBLIC_TOGGLE = "Allow a public repository"
    const val PUBLIC_OFF = "A public repository is refused, and nothing is pushed to one."
    const val PUBLIC_ON = "Anyone can read what is pushed to a public repository."

    /** Why the section is not offered. One at most is said. */
    fun cannot(machine: String, why: String?): String = when (why) {
        "no-git" -> "$machine has no git installed, so it cannot push checkpoints."
        "windows" -> "$machine is a Windows machine, which is given no repository tokens yet, so it cannot push checkpoints."
        else -> "$machine cannot push checkpoints."
    }
    fun tooOld(machine: String): String = "$machine is too old to push checkpoints. Update fleetwright on it."
    fun notSaid(machine: String): String = "$machine has not said whether it can push checkpoints."
    const val NO_MACHINE = "No machine this could land on can push checkpoints."
    const val NEW_WINDOWS = "A new Windows machine is given no repository tokens yet, so it cannot push checkpoints."

    /** Where a machine is ended while a session on it has checkpoints. */
    const val ENDING_LOSES = "Work since a session’s last checkpoint may be lost when this machine ends. Stop the session first to push one more."
}

/**
 * New session's Checkpoints section, after Other sessions: how often, the
 * branch, and whether a public repository is allowed; or the one sentence
 * that says why it is not offered. StartSheet decides the offer and holds
 * the choices, so the start it hands up carries them. [every] is the minutes
 * between checkpoints, where 0 is off.
 */
@Composable
internal fun CheckpointStartSection(
    offer: Checkpoints.Offer,
    every: Int,
    onEvery: (Int) -> Unit,
    branch: String,
    onBranch: (String) -> Unit,
    allowPublic: Boolean,
    onPublic: (Boolean) -> Unit,
) {
    when (offer) {
        Checkpoints.Offer.Hidden -> Unit
        is Checkpoints.Offer.Says -> {
            SectionHead(CheckpointWords.HEADING)
            Hint(offer.text)
        }
        Checkpoints.Offer.Drawn -> {
            SectionHead(CheckpointWords.HEADING)
            // ONE OF SEVERAL, as Permissions is chosen on this sheet: the one
            // chosen carries a tick, said in words and not in colour.
            AssistChip(onClick = { onEvery(0) }, label = { Text(if (every == 0) "${CheckpointWords.OFF} \u2713" else CheckpointWords.OFF) })
            Checkpoints.EVERY_CHOICES.forEach { n ->
                val says = CheckpointWords.every(n)
                AssistChip(onClick = { onEvery(n) }, label = { Text(if (every == n) "$says \u2713" else says) })
            }
            if (every > 0) {
                val problem = Checkpoints.branchProblem(branch)
                // A LABEL THAT STAYS, not a placeholder standing in for one:
                // the example goes when typing starts, the word does not.
                OutlinedTextField(
                    value = branch,
                    onValueChange = onBranch,
                    label = { Text(CheckpointWords.BRANCH_LABEL) },
                    placeholder = { Text(CheckpointWords.BRANCH_EXAMPLE) },
                    singleLine = true,
                    isError = problem != null && branch.isNotBlank(),
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Ascii,
                    ),
                    colors = fleetFieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                // WHAT HOLDS START BACK, in the attention tone and in words,
                // first because it is what to do next.
                if (problem != null) Hint(problem, color = Design.Palette.attention.now)
                // TalkBack reads the row as one: the words and the switch's own on or off.
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .toggleable(value = allowPublic, role = Role.Switch, onValueChange = onPublic),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
                ) {
                    Text(CheckpointWords.PUBLIC_TOGGLE, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
                    Switch(checked = allowPublic, onCheckedChange = null)
                }
                Hint(if (allowPublic) CheckpointWords.PUBLIC_ON else CheckpointWords.PUBLIC_OFF)
                Hint(CheckpointWords.WHAT)
            }
        }
    }
}
