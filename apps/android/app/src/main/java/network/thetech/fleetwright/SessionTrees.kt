package network.thetech.fleetwright

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AssistChip
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

/**
 * Sessions that start sessions (protocol 26, docs/session-trees.md): the
 * words, the numbers and the places a person meets them, in one file because
 * four screens say them. New session's Other sessions, the row a grant makes
 * under You › Delegations, "Started by" on a session's page, the fleet's
 * setting under You › Organization, and a machine's own setting on its page.
 * iOS says every one of these in SessionTrees.swift, and
 * test/session-trees-in-apps.test.js holds the two to the same words, to the
 * same choices, and to src/fleet/protocol/spawn.js.
 *
 * WHAT THE PHONE SIGNS. With Let it start sessions on, New session signs the
 * start with a new random `tree` and, beside it, a grant for that tree's
 * sessions: an ordinary delegation ([DeviceSigning.delegation]) with one more
 * signed key, `spawn`, naming the tree, how deep its sessions may go (three,
 * the most there is), how many a day, in which mode, and the engines the
 * fleet's admins set for them as this phone read it. The fleet starts a
 * session's children only under it, and the machine that takes each child
 * checks it again.
 *
 * DRAWN ONLY WHERE IT CAN DO SOMETHING (C-2), and never on a guess (C-5).
 */
object SessionTrees {
    /** The protocol a machine must speak to take part (`SPAWN_PROTOCOL`). */
    const val SPAWN_PROTOCOL = 26
    /** How many sessions a grant may start in a UTC day, as offered, and the one chosen first (`SPAWN_PER_DAY_CHOICES`). */
    val PER_DAY_CHOICES = listOf(5, 20, 50)
    const val PER_DAY_DEFAULT = 20
    /** How long a grant lasts, in days, as offered, and the one chosen first (`SPAWN_DAYS_CHOICES`). */
    val DAYS_CHOICES = listOf(1, 7)
    const val DAYS_DEFAULT = 1
    /** How deep a tree may go below the person's own session: the most the fleet allows (`SPAWN_MAX_DEPTH`). */
    const val MAX_DEPTH = 3
    /** What a grant for a tree covers, and nothing else (`SPAWN_VERBS`). */
    val VERBS = listOf("start", "peek", "stop")

    /**
     * What New session asked for, handed up with the start and signed when it
     * is sent ([Fleet.start]): the tree, how many a day and for how long, the
     * mode its sessions run in ("dangerous" only when the person picked
     * Permissions bypassed), the member they run as, if any, and the fleet's
     * setting as this phone read it, `""` when none is set.
     */
    data class Ask(val tree: String, val perDay: Int, val days: Int, val mode: String, val member: String?, val engines: String) {
        /** The signed `spawn` object. Its keys are sorted in the bytes by [IntentSigning.canonical]. */
        val spawn: Map<String, Any> get() = mapOf("depth" to MAX_DEPTH, "engines" to engines, "mode" to mode, "perDay" to perDay, "tree" to tree)
        /** The members the grant names: exactly the one it runs as, or none. */
        val members: List<String> get() = listOfNotNull(member)
        val lifetimeMs: Long get() = days * 24L * 3600 * 1000
    }

    /** A tree's id: 24 random base64url characters, 144 bits, inside `TREE_ID_RE`. */
    fun newTree(): String {
        val bytes = ByteArray(18).also { java.security.SecureRandom().nextBytes(it) }
        return java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }

    /**
     * An engines line as a member's is written (`claude-code,codex=<model>`),
     * read into its engines, each with the model after its first `=`. Null for
     * no line, or one with an empty part, which the fleet would not have sent.
     */
    fun engines(line: String?): List<EngineChoice>? {
        if (line.isNullOrEmpty()) return null
        return line.split(",").map { part ->
            val at = part.indexOf('=')
            val engine = if (at < 0) part else part.substring(0, at)
            if (engine.isEmpty()) return null
            EngineChoice(engine, if (at < 0) null else part.substring(at + 1).ifEmpty { null })
        }
    }

    /**
     * `{words}`: each engine by name, with its model in brackets when it has
     * one, joined by ", then " ([engineListWords], as `enginesWords` in
     * src/fleet/protocol/engines.js). Null for no line.
     */
    fun words(line: String?): String? = engines(line)?.let { engineListWords(it) }

    /** Whether New session draws the toggle, the one sentence that says why it does not, or nothing. */
    sealed class Offer {
        object Drawn : Offer()
        data class Says(val text: String) : Offer()
        object Hidden : Offer()
    }

    /**
     * The rule, from what the fleet and the machines said. [answered]: the
     * fleet answered `/api/spawning`; one that did not cannot do this, and
     * nothing is said of it. [unread]: asking it failed, which is cannot tell,
     * and wherever the toggle would have been drawn [SessionTreesWords.CANNOT_READ]
     * is said instead, because the grant signs what the setting is.
     * [claudeCode]: the session runs Claude Code, its own engine or the first
     * of its member's. [chosen]: the machine picked under Where, or null while
     * the fleet picks. [reachable]: the machines it could land on.
     */
    fun offer(
        answered: Boolean,
        unread: Boolean = false,
        claudeCode: Boolean,
        newMachine: Boolean,
        chosen: Fleet.FleetHost?,
        reachable: List<Fleet.FleetHost>,
    ): Offer {
        val machines = offerByMachine(answered || unread, claudeCode, newMachine, chosen, reachable)
        return if (machines == Offer.Drawn && unread) Offer.Says(SessionTreesWords.CANNOT_READ) else machines
    }

    private fun offerByMachine(
        answered: Boolean,
        claudeCode: Boolean,
        newMachine: Boolean,
        chosen: Fleet.FleetHost?,
        reachable: List<Fleet.FleetHost>,
    ): Offer {
        if (!answered || newMachine) return Offer.Hidden
        if (!claudeCode) return Offer.Says(SessionTreesWords.CLAUDE_CODE_ONLY)
        if (chosen != null) {
            return when {
                chosen.startsSessions == true -> Offer.Drawn
                chosen.startsSessions == false -> Offer.Says(SessionTreesWords.noContainer(chosen.hostId))
                (chosen.protocol ?: SPAWN_PROTOCOL) < SPAWN_PROTOCOL -> Offer.Says(SessionTreesWords.tooOld(chosen.hostId))
                else -> Offer.Says(SessionTreesWords.notSaid(chosen.hostId))
            }
        }
        if (reachable.any { it.startsSessions == true }) return Offer.Drawn
        return if (reachable.isEmpty()) Offer.Hidden else Offer.Says(SessionTreesWords.NO_MACHINE)
    }
}

/** The words, the same on iOS (SessionTrees.swift), ENGINES-BC 2.7 and 2.10. */
object SessionTreesWords {
    /** U1, U2. */
    const val HEADING = "Other sessions"
    const val TOGGLE = "Let it start sessions"
    /** U3: how long, and each choice by its number of days. */
    const val FOR = "For"
    fun days(n: Int): String = if (n == 7) "A week" else "A day"
    /** U4: how many a day, and each choice. */
    const val AT_MOST = "At most"
    fun perDay(n: Int): String = "$n a day"

    /** U5 and U5m: what turning it on lets the session do, whose sign-ins its sessions run on, and how it ends. */
    const val FOOTER_OWN = "It may start sessions of its own, and they may start more — three deep at most — only on machines that run sessions in a container. They run as you, on your sign-ins, until the grant runs out or you revoke it under You › Delegations."
    fun footerMember(name: String): String =
        "It may start sessions of its own, and they may start more — three deep at most — only on machines that run sessions in a container. They run as $name, on $name’s sign-ins, until the grant runs out or you revoke it under You › Delegations."

    /** U6: the mode its sessions run in, which is the one the grant names. */
    const val BYPASSES = "They bypass permission prompts, as this one does."
    const val ASKS = "They ask before acting, with permission prompts on."
    fun modeLine(dangerous: Boolean): String = if (dangerous) BYPASSES else ASKS

    /**
     * U7c: what they run on, which is the fleet's setting as this phone read
     * it, signed into the grant, so a later change to the setting does not
     * reach them. `""` is none set. Replaces the contract's U7.
     */
    fun signedRunsOn(line: String): String =
        "Sessions it starts run on what admins set for them now, and keep to it if that changes: ${SessionTrees.words(line) ?: UNSET_ENGINES}."

    /** What a grant signed with no engines line runs: the contract's unset behaviour. */
    const val UNSET_ENGINES = "Claude Code with the model it picks"

    /** U7b: after U7c when the machine chosen has a setting of its own: it runs only what both allow. */
    fun machineAlsoAllows(machine: String): String = "On $machine, only those its admins also allow."

    /** When the fleet's setting could not be read: cannot tell (C-5), so no grant is signed and no toggle offered. */
    const val CANNOT_READ = "What sessions it starts would run on could not be read, so it cannot start sessions now."

    /** U8a to U8e: why the toggle is not offered. One at most is said. */
    fun noContainer(machine: String): String = "$machine runs sessions without a container, so they cannot start others."
    fun tooOld(machine: String): String = "$machine is too old for its sessions to start others. Update fleetwright on it."
    fun notSaid(machine: String): String = "$machine has not said whether its sessions can start others."
    const val CLAUDE_CODE_ONLY = "Only a Claude Code session can start other sessions."
    const val NO_MACHINE = "No machine this could land on lets its sessions start others."
    /**
     * U9: the sentence every grant this phone makes uses before its key is
     * listed ([Fleet.allowMcp]). Where to list it is You › GitHub, which lists
     * it on signing in and has a button that asks again: this said "under
     * Runners", a heading that is gone (test/helpers/key-listing-words.js).
     */
    const val NOT_LISTED = "This phone signs once its key is listed. Signing in to GitHub under You › GitHub lists it, and if this phone is signed in already, List this phone’s key there asks again and says why when it cannot."

    /** U10 and U11: a grant's row under You › Delegations. */
    const val DELEGATION_NAME = "A session starting sessions"
    fun delegationRest(session: String?, perDay: Int, depth: Int): String {
        val limits = "$perDay a day, $depth deep"
        return if (session.isNullOrEmpty()) limits else "$session · $limits"
    }

    /** U12: on the page of a session another session started. Null for one nothing started, and for a parent it cannot read. */
    fun startedBy(treeParent: String?): String? {
        val at = treeParent?.indexOf('/') ?: return null
        if (at <= 0 || at == treeParent.length - 1) return null
        return "Started by ${treeParent.substring(at + 1)} on ${treeParent.substring(0, at)}."
    }

    /** U13 and M1: the row, the page and the machine's section. */
    const val TITLE = "Sessions started by sessions"
    /**
     * U14: the fleet's setting as a sentence. A set line says that a change
     * reaches only leave given after it, since each grant signs the line it
     * was given with (`spawn.engines`); the fleet's own `text` from before
     * that said less, so the page says this one.
     */
    fun fleetSays(line: String?): String {
        val words = SessionTrees.words(line)
            ?: return "No admin has set this, so sessions started by sessions run on Claude Code with the model it picks."
        return "Sessions started by sessions run on $words. A change applies to leave given after it."
    }
    /** U14b. */
    const val MACHINES_WIN = "A machine’s admins may set their own on the machine’s page, and it wins on that machine."
    /** U15 and its helper line, U16, U17. */
    const val FIELD = "Engines, in order"
    const val FIELD_HELP = "Written as a member’s engines are: claude-code, codex or opencode, each with its model after =, joined by commas."
    const val SAVE = "Save"
    const val USE_DEFAULT = "Use the default"
    const val ADMIN_SETS = "An admin sets this."
    /** The page's own when the fleet did not answer it. */
    const val NOT_ANSWERED = "Your fleet did not answer. It may need an update."

    /**
     * M2 to M4: a machine's own setting, by what the machine said. `""` is not
     * set there; null is a machine that did not say or cannot read it, which
     * is never said as "not set" (C-5).
     */
    fun machineSays(spawnEngines: String?): String = when {
        spawnEngines == null -> "This machine has not said what sessions started by sessions run on here."
        spawnEngines.isEmpty() -> "Not set on this machine, so the fleet’s setting applies."
        else -> "Sessions started by sessions that land on this machine run only on ${SessionTrees.words(spawnEngines) ?: spawnEngines}, as its admins set."
    }
    /** M5. */
    const val USE_FLEETS = "Use the fleet’s setting"
}

/**
 * New session's Other sessions, after Permissions: the toggle, how long and
 * how many a day, and what its sessions will be; or the one sentence that
 * says why it is not offered. StartSheet decides the offer and holds the
 * choices, so the start it hands up carries them.
 */
@Composable
internal fun SessionTreesStartSection(
    offer: SessionTrees.Offer,
    signs: Boolean,
    on: Boolean,
    onToggle: (Boolean) -> Unit,
    days: Int,
    onDays: (Int) -> Unit,
    perDay: Int,
    onPerDay: (Int) -> Unit,
    memberName: String?,
    dangerous: Boolean,
    fleetLine: String,
    machineWithOwn: String?,
) {
    when (offer) {
        SessionTrees.Offer.Hidden -> Unit
        is SessionTrees.Offer.Says -> {
            SectionHead(SessionTreesWords.HEADING)
            Hint(offer.text)
        }
        SessionTrees.Offer.Drawn -> {
            SectionHead(SessionTreesWords.HEADING)
            if (!signs) Hint(SessionTreesWords.NOT_LISTED) else SessionTreesToggle(
                on, onToggle, days, onDays, perDay, onPerDay, memberName, dangerous, fleetLine, machineWithOwn,
            )
        }
    }
}

/** The toggle, its two choices while it is on, and what its sessions will be. */
@Composable
private fun SessionTreesToggle(
    on: Boolean,
    onToggle: (Boolean) -> Unit,
    days: Int,
    onDays: (Int) -> Unit,
    perDay: Int,
    onPerDay: (Int) -> Unit,
    memberName: String?,
    dangerous: Boolean,
    fleetLine: String,
    machineWithOwn: String?,
) {
    // TalkBack reads the row as one: the words and the switch's own on or off.
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .toggleable(value = on, role = Role.Switch, onValueChange = onToggle),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
    ) {
        Text(SessionTreesWords.TOGGLE, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
        Switch(checked = on, onCheckedChange = null)
    }
    if (on) {
        Text(SessionTreesWords.FOR, style = Design.Style.label, color = Design.Palette.inkDim.now)
        SessionTrees.DAYS_CHOICES.forEach { n ->
            val says = SessionTreesWords.days(n)
            AssistChip(onClick = { onDays(n) }, label = { Text(if (days == n) "$says ✓" else says) })
        }
        Text(SessionTreesWords.AT_MOST, style = Design.Style.label, color = Design.Palette.inkDim.now)
        SessionTrees.PER_DAY_CHOICES.forEach { n ->
            val says = SessionTreesWords.perDay(n)
            AssistChip(onClick = { onPerDay(n) }, label = { Text(if (perDay == n) "$says ✓" else says) })
        }
    }
    Hint(memberName?.let { SessionTreesWords.footerMember(it) } ?: SessionTreesWords.FOOTER_OWN)
    Hint(SessionTreesWords.modeLine(dangerous))
    Hint(SessionTreesWords.signedRunsOn(fleetLine))
    machineWithOwn?.let { Hint(SessionTreesWords.machineAlsoAllows(it)) }
}

/**
 * The fleet's setting for what sessions started by sessions run on, a page of
 * its own: the sentence for everybody, and for an admin the field, Save and
 * Use the default. A refusal is shown in the fleet's own sentence.
 */
@Composable
internal fun SessionTreesOrgScreen(settings: Settings, isAdmin: Boolean, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var asked by remember { mutableIntStateOf(0) }
    var failed by remember { mutableStateOf<String?>(null) }
    var now by remember { mutableStateOf<Fleet.Spawning?>(null) }
    var draft by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    var refused by remember { mutableStateOf(false) }

    LaunchedEffect(asked) {
        failed = null
        val got = Fleet(settings).spawning().getOrElse {
            failed = it.message ?: "no answer"
            return@LaunchedEffect
        }
        if (got == null) {
            failed = SessionTreesWords.NOT_ANSWERED
            return@LaunchedEffect
        }
        now = got
        draft = got.engines.orEmpty()
    }

    fun save(line: String?) {
        busy = true
        scope.launch {
            Fleet(settings).setSpawning(line)
                .onSuccess { got ->
                    refused = !got.ok
                    result = if (got.ok) "" else got.text.orEmpty()
                    if (got.ok) {
                        now = got
                        draft = got.engines.orEmpty()
                    }
                }
                .onFailure {
                    refused = true
                    result = it.message ?: "no answer"
                }
            busy = false
        }
    }

    FullScreen(title = SessionTreesWords.TITLE, onDismiss = onDismiss) {
        val why = failed
        val current = now
        when {
            why != null -> {
                SelectionContainer { Hint(why, color = Design.Palette.bad.now) }
                QuietButton(text = "Try again", onClick = { asked++ })
            }
            current == null -> Hint("Loading…")
            else -> {
                Text(SessionTreesWords.fleetSays(current.engines), style = Design.Style.body, color = Design.Palette.ink.now)
                Hint(SessionTreesWords.MACHINES_WIN)
                if (!isAdmin) Hint(SessionTreesWords.ADMIN_SETS)
                // AN ADMIN'S CONTROLS, and nobody else's (C-2): the line, Save,
                // and Use the default only while something is set.
                if (isAdmin) {
                    SectionHead(SessionTreesWords.FIELD)
                    OutlinedTextField(
                        value = draft,
                        onValueChange = { draft = it },
                        label = { Text(SessionTreesWords.FIELD) },
                        placeholder = { Text("claude-code") },
                        supportingText = { Text(SessionTreesWords.FIELD_HELP) },
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
                        colors = fleetFieldColors(),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    val line = draft.trim()
                    PrimaryButton(
                        text = SessionTreesWords.SAVE,
                        enabled = !busy && line.isNotEmpty() && line != current.engines.orEmpty(),
                        onClick = { save(line) },
                    )
                    if (current.engines != null) {
                        QuietButton(text = SessionTreesWords.USE_DEFAULT, enabled = !busy, onClick = { save(null) })
                    }
                    if (result.isNotBlank()) {
                        SelectionContainer {
                            Hint(result, color = if (refused) Design.Palette.bad.now else Design.Palette.ink.now)
                        }
                    }
                }
            }
        }
    }
}

/**
 * A machine's own setting for what sessions started by sessions run on when
 * they land on it, after its Engines section. Drawn by the machine's page
 * only for a machine that says its sessions may start others (C-2). The
 * field, Save and Use the fleet's setting are for whoever may change the
 * machine's settings, by the rule that draws its engine switches; the
 * answer's own sentence is the page's result line.
 */
@Composable
internal fun SessionTreesMachineSection(spawnEngines: String?, mayAct: Boolean, busy: Boolean, set: (String) -> Unit) {
    var draft by remember(spawnEngines) { mutableStateOf(spawnEngines.orEmpty()) }
    SectionHead(SessionTreesWords.TITLE)
    Text(
        SessionTreesWords.machineSays(spawnEngines),
        style = Design.Style.bodySmall,
        color = if (spawnEngines == null) Design.Palette.inkDim.now else Design.Palette.ink.now,
    )
    if (mayAct) {
        OutlinedTextField(
            value = draft,
            onValueChange = { draft = it },
            label = { Text(SessionTreesWords.FIELD) },
            placeholder = { Text("claude-code") },
            supportingText = { Text(SessionTreesWords.FIELD_HELP) },
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        val line = draft.trim()
        // QUIET, NOT FILLED: the machine page's one filled button is Apply
        // update, its next step when one is waiting.
        QuietButton(
            text = SessionTreesWords.SAVE,
            enabled = !busy && line.isNotEmpty() && line != spawnEngines.orEmpty(),
            onClick = { set(line) },
        )
        if (!spawnEngines.isNullOrEmpty()) {
            QuietButton(text = SessionTreesWords.USE_FLEETS, enabled = !busy, onClick = { set("") })
        }
    }
}
