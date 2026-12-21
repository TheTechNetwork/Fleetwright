package network.thetech.fleetwright

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.ui.Alignment
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.material3.AssistChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * What the sheet collected. Handed up rather than sent from here, so the
 * request outlives the dialog that described it.
 */
data class StartRequest(
    val title: String?,
    val brief: String?,
    val mode: String?,
    val host: String?,
    /**
     * WHAT IT WILL DO, by name. Null means the session comes up idle at an
     * empty prompt and somebody has to drive it — which is what every session
     * did before protocol v3, and what nothing said out loud.
     */
    val profile: String? = null,
    /** OR WHAT IT WILL DO, in words (protocol v7): its first message. Either this or `profile`. */
    val task: String? = null,
    /**
     * WHAT IT MAY REACH, by name. Null grants nothing. The value never travels
     * with this — the host resolves the name and the session fetches the value
     * at runtime over the broker. See docs/trust.md.
     */
    val secret: String? = null,
    /**
     * A NEW TEMPORARY MACHINE to start it on, by operating system, or null for
     * a machine the fleet already has. When set, `host`, `profile` and
     * `secret` are null: the machine does not exist yet, and a runner holds no
     * task profiles or secrets of its own. `task` travels: it is how a machine
     * minutes old is given its job.
     */
    val platform: String? = null,
    /** How long that machine stays, in minutes. Only with `platform`. */
    val minutes: Int? = null,
    /** Which GitHub image a runner boots (protocol 16), or null for the newest, which the workflow uses when nobody says. */
    val runnerImage: String? = null,
    /**
     * For platform "vm": the machine image on your hypervisor it is cloned
     * from, and what to call it in a sentence.
     */
    val template: String? = null,
    val imageLabel: String? = null,
    /**
     * And the network of your pool it goes on, or null for behind the edge
     * router, where it reaches the internet and nothing private.
     */
    val network: String? = null,
    /** And a group network beside it, to reach the other machines started in the same group; null for none. */
    val group: String? = null,
    /**
     * THE MEMBER IT RUNS AS, by id, or null for the person themselves
     * (docs/members.md). With one set, `platform` is null: a member's
     * session is not sent to a temporary machine, which holds its owner's
     * sign-in only.
     */
    val member: String? = null,
    /**
     * THE PERSON'S OWN ENGINE (protocol 25, docs/engines.md), as the one
     * line a start carries it in (`codex=<model>`), or null for Claude Code.
     * Never with `member`: a member's session runs on the member's engines.
     */
    val engines: String? = null,
    /**
     * LEAVE TO START SESSIONS OF ITS OWN (protocol 26,
     * docs/session-trees.md): the tree and its limits, signed into the start
     * and its grant when it is sent ([Fleet.start]), or null for none. Never
     * toward a new machine.
     */
    val spawn: SessionTrees.Ask? = null,
    /**
     * CHECKPOINT COMMITS (protocol 35, docs/checkpoints.md): the branch its
     * checkout is pushed to, how often, and whether a public repository is
     * allowed, signed with the start; or null for none. It travels to a new
     * machine too, held with the start that machine is for.
     */
    val checkpoint: Checkpoints.Ask? = null,
    /**
     * A START ON A TASK (docs/tasks.md): `start`'s own parameters as the
     * fleet gave them on the task's page, where the person read the words in
     * them. When set they are what is signed and sent, whole and unchanged,
     * and nothing else here but `host` goes with them: a start put together
     * from the fields above would be one the task's page never showed.
     * `task` holds the same words, so whatever asks whether this start has
     * something to do is answered truly; it is never what is sent.
     */
    val onTask: Map<String, String>? = null,
)

/**
 * The machines the New session sheet can ask for, by the operating system a
 * runner repository has a workflow for. The same four words and order as the
 * temporary-machine control in settings, and on iOS.
 */
data class NewMachineChoice(val platform: String, val label: String)

/**
 * The GitHub images a runner may boot, per operating system, newest first.
 * The first is what the workflow uses when nobody chooses, so it is offered
 * as the default rather than sent. The same lists as RUNNER_IMAGES in
 * src/fleet/protocol/intents.js, and the same words on iOS.
 */
data class RunnerImageChoice(val image: String, val label: String)

val runnerImageChoices = mapOf(
    "macos" to listOf(
        RunnerImageChoice("xcode-27", "macOS 27 with Xcode 27"),
        RunnerImageChoice("xcode-27-xlarge", "macOS 27 with Xcode 27, larger machine (billed)"),
        RunnerImageChoice("macos-26", "macOS 26 with Xcode 26"),
        RunnerImageChoice("macos-26-xlarge", "macOS 26 with Xcode 26, larger machine (billed)"),
        RunnerImageChoice("macos-15", "macOS 15"),
    ),
    "linux" to listOf(RunnerImageChoice("ubuntu-26.04", "Ubuntu 26.04"), RunnerImageChoice("ubuntu-24.04", "Ubuntu 24.04")),
    "android" to listOf(RunnerImageChoice("ubuntu-26.04", "Ubuntu 26.04"), RunnerImageChoice("ubuntu-24.04", "Ubuntu 24.04")),
    "windows" to listOf(RunnerImageChoice("windows-2025", "Windows Server 2025"), RunnerImageChoice("windows-2022", "Windows Server 2022")),
)

/**
 * One of GitHub's larger runners, billed by the minute to the runner
 * repository's owner. The same rule as isLargerRunnerImage in
 * src/fleet/protocol/intents.js: GitHub names them by their suffix.
 */
fun isLargerRunnerImage(image: String): Boolean = image.endsWith("-xlarge") || image.endsWith("-large")

val newMachineChoices = listOf(
    NewMachineChoice("linux", "New Linux machine"),
    NewMachineChoice("macos", "New macOS machine"),
    NewMachineChoice("windows", "New Windows machine"),
    NewMachineChoice("android", "New Android emulator"),
)

/**
 * Starting a session without asking anybody to name a thing they have not done.
 *
 *   ordinary form:  [ Name ______ ] [ Start ]     <- stalls here
 *   this one:       [ What is this about? ____ ]
 *                   [ Title: suggested, editable ]
 *                   [ Start ]
 *
 * The brief comes first because it is recall — you already know what you are
 * about to do. The title is composition, which is harder, so it is offered
 * rather than demanded. Start is enabled from the first moment: leaving both
 * blank is a perfectly good answer and gets exactly what the app did before.
 */
@Composable
fun StartSheet(
    settings: Settings,
    preselectedKindId: String? = null,
    /**
     * The member this start is for, when the sheet was opened from that
     * member's page: the button there already said whom, so As offers that
     * member and nobody else.
     */
    asMember: Fleet.Member? = null,
    onDismiss: () -> Unit,
    onStart: (StartRequest) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val kinds = remember { SessionKinds.all(context) }

    // The members this person may start a session as, from the fleet's own
    // list. Empty until it answers and when there are none, and then nothing
    // asks As whom (C-2).
    var startAs by remember { mutableStateOf(listOf<Fleet.Member>()) }
    // The member chosen under As, by id; empty is the person themselves.
    var member by remember { mutableStateOf("") }
    // Whom the session runs as: the member this sheet was opened for, or the
    // one chosen under As. Empty is the person themselves.
    val chosenMember = asMember?.id ?: member
    // The members As offers: the one this sheet was opened for, or every one
    // the fleet says this person may start as.
    val asChoices = asMember?.let { listOf(it) } ?: startAs

    var brief by remember { mutableStateOf("") }
    var task by remember { mutableStateOf("") }
    var title by remember { mutableStateOf("") }
    var lastSuggested by remember { mutableStateOf("") }
    var titleUntouched by remember { mutableStateOf(true) }
    var kind by remember {
        mutableStateOf(preselectedKindId?.let { id -> kinds.firstOrNull { it.id == id } })
    }
    // The permission mode this start asks for: "" is the box's own default
    // and sends no mode at all, "safe" keeps permission prompts on, and
    // "dangerous" bypasses them. The box default is selected first because
    // only the box knows what it is, and a start that names no mode is never
    // refused for it. A shortcut's kind is applied here, before the first
    // frame, so the sheet does not open on one choice and jump to another.
    // Only prompts on: bypassing is not offered until the machines have said
    // they allow it, which they have not before the first frame, and where
    // they do the box default already bypasses.
    var permission by remember {
        mutableStateOf(kind?.mode?.takeIf { it == "safe" }.orEmpty())
    }
    // Somebody reached for "Permissions bypassed" and it was not there: a
    // shortcut's kind saved with it, a kind chosen with it on a machine that
    // does not allow it, or the choice taken away under them when the machine
    // changed. Only then does the line under the choices say how to get it; a
    // person who never asked is not told why a choice they did not want is
    // missing. The same rule as iOS's askedBypass.
    var askedBypass by remember { mutableStateOf(kind?.mode == "dangerous") }
    var host by remember { mutableStateOf("") }
    var hosts by remember { mutableStateOf(listOf<String>()) }
    // The same machines as `hosts`, with what each last reported, so the
    // permission choice can say what the box default is and offer bypassing
    // only where the box allows it.
    var offeredHosts by remember { mutableStateOf(listOf<Fleet.FleetHost>()) }
    // NULL UNTIL THE FLEET ANSWERS, and that is the whole reason it is nullable
    // rather than an empty list. Rendering a picker while the request is in
    // flight offers "Nothing yet" as if it were the fleet's answer, and
    // somebody taps Start.
    var profiles by remember { mutableStateOf<List<Fleet.Profile>?>(null) }
    var profile by remember { mutableStateOf("") }
    // Nullable for the same reason as profiles: null is nobody-answered (a host
    // too old to know the verb), empty is this fleet holds none — and only the
    // second should show a picker.
    var secrets by remember { mutableStateOf<List<Fleet.Secret>?>(null) }
    var secret by remember { mutableStateOf("") }
    var error by remember { mutableStateOf("") }
    // Whether this fleet can start a machine for this person at all, from the
    // snapshot. The new-machine choices are drawn from this and only this, so
    // a fleet with no runner repository offers none (C-2).
    var canStartMachine by remember { mutableStateOf(false) }
    // Whether a machine started now may be a larger one: allowed by whoever
    // pays for the repository it starts from. The larger images are offered
    // only then, since the fleet refuses them otherwise (C-2).
    var largeRunners by remember { mutableStateOf(false) }
    /**
     * Whether a Claude login is kept for this person's runners. A new machine
     * started without one, and with no API key in the runner repository,
     * refuses the session it was started for, so this sheet says so.
     */
    var claude by remember { mutableStateOf<ClaudeKept?>(null) }
    // The operating system when a new machine is chosen, else empty: "vm"
    // for one from your hypervisor, with the image in `template`.
    var platform by remember { mutableStateOf("") }
    var template by remember { mutableStateOf("") }
    // The network a machine from your hypervisor goes on; empty is behind the edge router.
    var vmNetwork by remember { mutableStateOf("") }
    // The group network it joins as well; empty is none.
    var vmGroup by remember { mutableStateOf("") }
    // In a lab of its own: "open", "closed", or empty for none.
    var vmLab by remember { mutableStateOf("") }
    // The machine images on your own pools a new machine can come from, from
    // the snapshot. Drawn from this and only this (C-2).
    var images by remember { mutableStateOf<List<Fleet.VmImage>>(emptyList()) }
    // What is kept ready, so the image with one says so.
    var standby by remember { mutableStateOf<Fleet.VmStandby?>(null) }
    var machineMinutes by remember { mutableIntStateOf(60) }
    // The image a new runner boots; empty is the newest, sent as nothing.
    var runnerImage by remember { mutableStateOf("") }
    // THE ENGINE A PERSON'S OWN SESSION RUNS ON, and its model: Claude Code
    // unless they choose another (protocol 25). A member's session runs on
    // the member's engines, and asks nothing here.
    var ownEngine by remember { mutableStateOf(ENGINE_DEFAULT) }
    var ownModel by remember { mutableStateOf("") }
    // WHAT SESSIONS STARTED BY SESSIONS RUN ON, as the fleet's admins set
    // it, which the grant signs. Null until the fleet answers and from one
    // that does not, and then Other sessions is not drawn; a failure to ask
    // is cannot tell, said in place of the toggle (SessionTrees.offer).
    var spawning by remember { mutableStateOf<Fleet.Spawning?>(null) }
    var spawningUnread by remember { mutableStateOf(false) }
    // Whether this phone's key is listed, so it can sign the grant.
    var signs by remember { mutableStateOf(false) }
    // Let it start sessions, and for how long and how many a day.
    var spawnOn by remember { mutableStateOf(false) }
    var spawnDays by remember { mutableIntStateOf(SessionTrees.DAYS_DEFAULT) }
    var spawnPerDay by remember { mutableIntStateOf(SessionTrees.PER_DAY_DEFAULT) }
    // The protocol the fleet says it speaks, or null when it has not said.
    // Checkpoints are offered from 35 only: an older fleet would take the
    // start and drop the setting (Checkpoints.offer).
    var fleetSpeaks by remember { mutableStateOf<Int?>(null) }
    // Checkpoints: minutes between them, where 0 is off, the branch they go
    // to, and whether a public repository is allowed. Off until chosen.
    var checkpointEvery by remember { mutableIntStateOf(0) }
    var checkpointBranch by remember { mutableStateOf("") }
    var checkpointPublic by remember { mutableStateOf(false) }

    // Suggest once the typing stops, not on every keystroke. A suggestion that
    // changes under the cursor while somebody is still writing makes them stop
    // to read it, lose the sentence, and costs them the thing it was meant to
    // save. Restarted by LaunchedEffect's key rather than by cancelling a job
    // by hand, which is the same debounce with less to get wrong.
    // From the brief when there is one, else the task, which says what the
    // session is about just as well.
    val suggestionSource = brief.ifBlank { task }
    LaunchedEffect(suggestionSource) {
        if (!titleUntouched || suggestionSource.isBlank()) return@LaunchedEffect
        delay(700)
        val suggested = Naming.suggest(suggestionSource)
        // The text may have moved on. Applying a title for text that is no
        // longer there is worse than applying none.
        if (titleUntouched) {
            lastSuggested = suggested
            title = suggested
        }
    }

    LaunchedEffect(Unit) {
        // Only the machines a start would reach (C-2): not one that is
        // offline, not one that is degraded, and never a pool's own machine,
        // which runs no sessions. A start named at any of them is refused,
        // and a picker that offers a refusal is the bug this replaced. Asked
        // for: "Should the pool's own machine ever run sessions? No". A
        // coordinator too old to say takesSessions leaves it null, and then
        // healthy is the rule placement used. Loaded here so the sheet works
        // from every entry point, launcher shortcuts included.
        offeredHosts = Fleet(settings).fleetHosts()
            .filter { !it.holder && (it.takesSessions ?: (it.state == "healthy")) }
        hosts = offeredHosts.map { it.hostId }
        // WHOM THIS PERSON MAY START AS, from the fleet's own list. A failure
        // offers nobody, and the start is their own.
        if (asMember == null) {
            Fleet(settings).members().onSuccess { org ->
                val allowed = org.you?.startAs.orEmpty()
                if (org.ok != false) startAs = org.members.orEmpty().filter { it.id in allowed }
            }
        }
        // Nullable all the way through: Fleet.profiles() answers null when
        // nobody could say — an old coordinator, or hosts that refuse the verb
        // by name — and that is not the same as a fleet with no profiles.
        profiles = Fleet(settings).profiles()
        // Same nullable rule: null is "nobody answered", so an old fleet shows
        // no secret picker rather than a wrong one.
        secrets = Fleet(settings).secrets()
        // Whether a new machine can be offered. A failure offers none, which
        // is the safe way round for a control that spends money.
        val runnersNow = Fleet(settings).runnersNow().getOrNull()
        canStartMachine = runnersNow != null
        largeRunners = runnersNow?.large == true
        images = Fleet(settings).vmImages().getOrDefault(emptyList())
        standby = Fleet(settings).vmStandby().getOrNull()
        Fleet(settings).spawning()
            .onSuccess {
                spawning = it
                spawningUnread = false
            }
            .onFailure {
                spawning = null
                spawningUnread = true
            }
        signs = DeviceSigning(settings).signs
        // WHAT THE FLEET SPEAKS, for whether a checkpoint can be asked for
        // at all. A failure is cannot tell, and then it is not offered (C-5).
        fleetSpeaks = Fleet(settings).speaks().getOrNull()
        if (canStartMachine || images.isNotEmpty()) claude = claudeKept(settings)
    }

    // The machines this start could land on, as the snapshot has them: the
    // one chosen, or every one offered while the fleet picks. None for a new
    // machine, which has not reported anything yet.
    val reachableHosts = when {
        platform.isNotEmpty() -> emptyList<Fleet.FleetHost>()
        host.isEmpty() -> offeredHosts
        else -> offeredHosts.filter { it.hostId == host }
    }
    // What the box default is, when every machine this could land on says the
    // same thing. Null otherwise, and then nothing on this sheet says which
    // way the default goes (C-5).
    val boxPermissions = reachableHosts.map { it.permissions.orEmpty() }.toSet().singleOrNull()
        ?.takeIf { it == "asks" || it == "bypassed" }
    // Whether this start may ask to bypass permissions: only when every
    // machine it could land on has said it bypasses them. A machine set to ask
    // refuses the start (C-2), and one that has not said, because its host is
    // too old to or the list did not load, may be set to ask with no refusal
    // to stop it, so cannot tell is not taken as allowed (C-5). No machine to
    // judge, a new one or a kind's host that is not offered, is the same. The
    // box default covers all of these.
    val bypassAllowed = reachableHosts.isNotEmpty() && reachableHosts.all { it.permissions == "bypassed" }
    // A choice that vanished cannot stay chosen, and losing it is the asking
    // that earns the hint.
    LaunchedEffect(bypassAllowed) {
        if (!bypassAllowed && permission == "dangerous") {
            permission = ""
            askedBypass = true
        }
    }

    // THE PERSON'S OWN ENGINE (docs/engines.md), asked only of a session
    // that is their own and on a machine the fleet already has: a member's
    // runs on the member's engines, and a new machine has said nothing yet.
    val ownSession = chosenMember.isEmpty() && platform.isEmpty()
    val chosenHost = if (host.isEmpty()) null else offeredHosts.firstOrNull { it.hostId == host }
    // UNSAID: the machine chosen has not said what it runs, or with
    // Wherever fits, no machine it could land on has. Then only Claude Code,
    // which every machine runs, is offered (C-5).
    val enginesUnsaid = if (host.isNotEmpty()) chosenHost?.engines == null else offeredHosts.none { it.engines != null }
    // The engines offered: Claude Code, and each one a machine this could
    // land on runs for a person's own session. Choosing a machine after
    // one of them says so where it does not run it.
    val engineChoices = if (enginesUnsaid) {
        listOf(ENGINE_DEFAULT)
    } else {
        ENGINE_IDS.filter { id -> offeredHosts.any { it.engines != null && runsOwnEngine(it, id) } }
    }
    val engineNow = ownEngine.takeIf { it in engineChoices } ?: ENGINE_DEFAULT
    // NO START WHERE IT WOULD NOT RUN: the machine chosen does not run the
    // engine chosen, and a start there would be refused or run on another.
    val engineNotRun = chosenHost?.takeIf { ownSession && it.engines != null && !runsOwnEngine(it, engineNow) }
        ?.let { OwnEngineWords.notRun(it.hostId, engineNow) }
    val engineProblem = if (ownSession) ownEngineProblem(engineNow, ownModel) else null

    // OTHER SESSIONS: offered for a Claude Code session (its own engine, or a
    // member's whose first engine is), not toward a new machine, toward a
    // machine that says its sessions may start others (SessionTrees.offer).
    val runsClaudeCode = if (chosenMember.isEmpty()) {
        !ownSession || engineNow == ENGINE_DEFAULT
    } else {
        (asChoices.firstOrNull { it.id == chosenMember }?.engines?.firstOrNull()?.engine ?: ENGINE_DEFAULT) == ENGINE_DEFAULT
    }
    val spawnOffer = SessionTrees.offer(
        answered = spawning != null,
        unread = spawningUnread,
        claudeCode = runsClaudeCode,
        newMachine = platform.isNotEmpty(),
        chosen = chosenHost,
        reachable = reachableHosts,
    )
    // CHECKPOINTS: offered on a fleet that speaks 35, toward a machine that
    // says it can push them or a new one that will be given a repository
    // token (Checkpoints.offer). A member's session is never sent to a new
    // machine, so the platform chosen counts only for your own.
    val checkpointOffer = Checkpoints.offer(
        fleetSpeaks = fleetSpeaks,
        newPlatform = platform.takeIf { it.isNotEmpty() && chosenMember.isEmpty() },
        chosen = chosenHost?.let { Checkpoints.Machine(it) },
        reachable = reachableHosts.map { Checkpoints.Machine(it) },
    )
    // The checkpoint the start goes with: only while the section is drawn
    // and on, and only with a branch that can be used. While they are on
    // with no branch to go to, Start is held and the section says why:
    // starting without them would be starting something else.
    val checkpointOn = checkpointOffer == Checkpoints.Offer.Drawn && checkpointEvery > 0
    val checkpointProblem = if (checkpointOn) Checkpoints.branchProblem(checkpointBranch) else null
    val checkpointSent = if (checkpointOn && checkpointProblem == null) {
        Checkpoints.Ask(branch = checkpointBranch.trim(), every = checkpointEvery, allowPublic = checkpointPublic)
    } else {
        null
    }
    // WHAT HOLDS START: an engine that cannot be sent as it stands, or
    // checkpoints on with no branch to go to. Each says so in its own
    // section; either one holds the button.
    val startHeldBy = engineProblem ?: checkpointProblem
    // The mode the start is sent with, which its sessions take: bypassed only when picked and allowed.
    val modeSent = permission.takeIf { it == "safe" || (it == "dangerous" && bypassAllowed) }

    // A SETTINGS PAGE, NOT A DIALOG: fields, pickers and a sentence each,
    // which wanted the whole screen and room for the keyboard. Start is the
    // page's one filled button; Cancel and Done leave without starting.
    FullScreen(title = "New session", onDismiss = { onDismiss() }) {
        OutlinedTextField(
            value = brief,
            onValueChange = { brief = it },
            label = { Text("What is this about?") },
            supportingText = { Text("Optional. Helps you recognise this session later.") },
            minLines = 2,
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = title,
            onValueChange = {
                title = it
                // Compared against the last suggestion rather than a
                // plain did-it-change flag: setting the field
                // programmatically also changes it, which would mark our
                // own suggestion as edited and stop every later one.
                if (it != lastSuggested) titleUntouched = false
            },
            label = { Text("Title") },
            singleLine = true,
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        // WHAT IT WILL DO, and it is above Kind and Where because it
        // is the question that decides whether starting is worth doing
        // at all. A session with nothing to do comes up idle: correct,
        // sometimes wanted, and never what somebody expects from a
        // button labelled Start.
        //
        // THE WORDS FIRST, always offered: since protocol v7 a session
        // can be handed its job in words, and a new machine in no other
        // way. A profile a host has written down is the alternative,
        // offered once the fleet has answered that it has some. Writing
        // a task clears a chosen profile: two first messages is one too
        // many, and the host refuses the pair.
        val offered = profiles.orEmpty()
        Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
            OutlinedTextField(
                value = task,
                onValueChange = {
                    task = it
                    if (it.isNotBlank()) profile = ""
                },
                label = { Text("What should it do?") },
                minLines = 3,
                colors = fleetFieldColors(),
                modifier = Modifier.fillMaxWidth(),
            )
            if (offered.isNotEmpty() && platform.isEmpty() && task.isBlank()) {
                Text("Or a saved task", style = Design.Style.label, color = Design.Palette.inkDim.now)
                AssistChip(
                    onClick = { profile = "" },
                    label = { Text(if (profile.isEmpty()) "None \u2713" else "None") },
                )
                offered.forEach { p ->
                    AssistChip(
                        onClick = {
                            profile = if (profile == p.name) "" else p.name
                            // Where it can run is decided by where the
                            // file IS. A profile only one box has pins
                            // the host, because `start` elsewhere is
                            // refused — and a refusal a person cannot
                            // act on is worse than a picker that moved
                            // on its own.
                            val owners = offered.filter { it.name == profile }.mapNotNull { it.hostId }.toSet()
                            if (owners.size == 1) host = owners.first()
                        },
                        // The summary, not the name: the name is a
                        // filename and the summary is the sentence
                        // somebody wrote to be recognised by.
                        label = {
                            val shown = p.summary.ifBlank { p.name }
                            Text(if (profile == p.name) "$shown \u2713" else shown)
                        },
                    )
                }
            }
            Text(
                when {
                    task.isNotBlank() ->
                        "It starts with these words and gets to work. Say what to do, where, and what to report back: nothing can be added once it is going."
                    profile.isEmpty() -> "Leave it empty and it starts idle, waiting for you."
                    else -> "It starts with this as its first message."
                },
                style = MaterialTheme.typography.bodySmall,
            )
        }
        // WHAT IT MAY REACH, optional. Shown only when a box actually
        // holds a secret — an empty picker offers a control for a
        // capability nobody set up. Names only: the value stays on the
        // host and this app never sees it.
        val secretsOffered = secrets.orEmpty()
        if (secretsOffered.isNotEmpty() && platform.isEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                SectionHead("Secret")
                AssistChip(
                    onClick = { secret = "" },
                    label = { Text(if (secret.isEmpty()) "None ✓" else "None") },
                )
                secretsOffered.forEach { s ->
                    AssistChip(
                        onClick = {
                            secret = if (secret == s.name) "" else s.name
                            // Pins the host like a profile: a secret is
                            // on one box, and `start --secret` elsewhere
                            // is refused.
                            val owners = secretsOffered.filter { it.name == secret }.mapNotNull { it.hostId }.toSet()
                            if (owners.size == 1) host = owners.first()
                        },
                        label = { Text(if (secret == s.name) "${s.name} ✓" else s.name) },
                    )
                }
                // Where the value lives (on the machine, never here) is
                // the comment above this section's, not the line's.
                Text(
                    if (secret.isEmpty()) "Optional. The session can use this secret." else "The session can use this secret.",
                    style = MaterialTheme.typography.bodySmall,
                )
            }
        }
        if (kinds.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                SectionHead("Kind")
                kinds.forEach { k ->
                    AssistChip(
                        onClick = {
                            kind = if (kind?.id == k.id) null else k
                            // A kind that names a host or a task fills
                            // both pickers, and they stay editable: a
                            // kind is a default, not a decision made
                            // last month that cannot be revisited.
                            kind?.let { chosen ->
                                if (chosen.host.isNotBlank()) host = chosen.host
                                // A kind that saved a mode fills that
                                // too. One that saved none leaves the
                                // choice where it is, which is the
                                // machine's setting unless somebody
                                // moved it. One that saved a bypass no
                                // machine here allows is the asking
                                // that earns the hint.
                                chosen.mode?.takeIf { it == "safe" || (it == "dangerous" && bypassAllowed) }?.let { permission = it }
                                if (chosen.mode == "dangerous" && !bypassAllowed) askedBypass = true
                                // Only if the fleet still has it — a
                                // kind naming a deleted profile would
                                // otherwise pre-fill a refused start.
                                if (task.isBlank() && offered.any { it.name == chosen.profile }) profile = chosen.profile
                            }
                        },
                        label = { Text(if (kind?.id == k.id) "${k.displayName} ✓" else k.displayName) },
                    )
                }
            }
        }
        // AS WHOM, above Where because it decides where: a member's
        // session runs on that member's sign-ins and goes where its
        // custodians approved. Asked only of somebody the fleet says
        // may start as a member, and Yourself is first and chosen.
        if (asChoices.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                SectionHead("As")
                if (asMember == null) {
                    AsRow(name = "Yourself", role = null, selected = chosenMember.isEmpty()) { member = "" }
                }
                asChoices.forEach { choice ->
                    AsRow(name = choice.name, role = choice.role, selected = chosenMember == choice.id) {
                        member = choice.id
                        // A member's session is not sent to a new
                        // machine, so one chosen under Where is put
                        // back to wherever fits.
                        platform = ""
                        template = ""
                    }
                }
                asChoices.firstOrNull { it.id == chosenMember }?.let { chosen ->
                    Text(
                        "Runs on ${chosen.name}'s sign-ins, on a machine its custodians approved.",
                        style = MaterialTheme.typography.bodySmall,
                    )
                    // WHEN A MACHINE IS CHOSEN THAT DOES NOT RUN THE
                    // MEMBER'S FIRST ENGINE, which engines the
                    // session will have there (engineStartNote).
                    // Said before the start and never a block: your
                    // fleet decides, and its own sentence is what
                    // comes back.
                    offeredHosts.firstOrNull { it.hostId == host }?.let { machine -> engineStartNote(chosen, machine) }?.let { note ->
                        Text(note, style = MaterialTheme.typography.bodySmall, color = Design.Palette.attention.now)
                    }
                }
            }
        }
        // THE ENGINE, under As because it is the person's own: a
        // member's session runs on the member's engines. Drawn where
        // there is a choice, and where the machines have not said what
        // they run, with Claude Code alone and that sentence (C-5). A
        // fleet where nothing runs another engine draws nothing here, as
        // before.
        if (ownSession && offeredHosts.isNotEmpty() && (enginesUnsaid || engineChoices.size > 1)) {
            Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                SectionHead(OwnEngineWords.TITLE)
                if (enginesUnsaid) {
                    Text(engineName(ENGINE_DEFAULT), style = Design.Style.body, color = Design.Palette.ink.now)
                    Hint(OwnEngineWords.UNSAID)
                } else {
                    engineChoices.forEach { id ->
                        AssistChip(
                            onClick = { ownEngine = id },
                            label = { Text(if (engineNow == id) "${engineName(id)} ✓" else engineName(id)) },
                        )
                    }
                    // A MODEL FOR THE TWO THAT TAKE ONE: optional for Codex,
                    // required for OpenCode, whose model says whose account
                    // pays.
                    if (engineNow != ENGINE_DEFAULT) {
                        OutlinedTextField(
                            value = ownModel,
                            onValueChange = { ownModel = it },
                            label = { Text("Model") },
                            placeholder = { Text(if (engineNow == "opencode") "provider/<model>" else "Optional") },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
                            colors = fleetFieldColors(),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        if (engineNow == "opencode") Hint(OwnEngineWords.OPENCODE_MODEL)
                    }
                    engineProblem?.let { Hint(it, color = Design.Palette.attention.now) }
                    engineNotRun?.let { Hint(it, color = Design.Palette.attention.now) }
                }
            }
        }
        // Only when there is a choice. One host is not a decision,
        // and a picker with one entry is furniture. A fleet that can
        // start a machine always has a choice: here, or a new one.
        if (hosts.size > 1 || canStartMachine || images.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                SectionHead("Where")
                AssistChip(
                    onClick = { host = ""; platform = ""; template = "" },
                    label = { Text(if (host.isEmpty() && platform.isEmpty()) "Wherever fits \u2713" else "Wherever fits") },
                )
                hosts.forEach { h ->
                    AssistChip(
                        onClick = { host = if (host == h) "" else h; platform = ""; template = "" },
                        label = { Text(if (host == h) "$h \u2713" else h) },
                    )
                }
                // A NEW MACHINE IS FOR A PERSON'S OWN SESSION. One
                // started as a member goes to a machine that member's
                // custodians approved, so with a member chosen none
                // of these is offered (C-2).
                //
                // FROM YOUR OWN HYPERVISOR, first among the new
                // machines: up in a minute or two, and billed to
                // nobody. Asked for: "Still can't run sessions on it".
                //
                // AN IMAGE ON ONE OF YOUR OWN MACHINES is among them,
                // said by that machine's name (`sandboxLabel`): none is
                // ever kept ready, so only the others can say "ready
                // now".
                (if (chosenMember.isEmpty()) images else emptyList()).forEach { image ->
                    AssistChip(
                        onClick = {
                            vmNetwork = ""
                            vmGroup = ""
                            vmLab = ""
                            if (template == image.template) {
                                template = ""
                                platform = ""
                            } else {
                                template = image.template
                                platform = "vm"
                                host = ""
                                profile = ""
                                secret = ""
                            }
                        },
                        label = {
                            val ready = standby?.template == image.template && (standby?.ready ?: 0) > 0
                            val name = if (ready) "${image.label}, ready now" else image.sandboxLabel ?: image.label
                            Text(if (template == image.template) "$name \u2713" else name)
                        },
                    )
                }
                if (canStartMachine) {
                    newMachineChoices.forEach { choice ->
                        // Not offered with a member chosen, for the
                        // reason the machine images above are not.
                        if (chosenMember.isEmpty()) {
                            AssistChip(
                                onClick = {
                                    template = ""
                                    runnerImage = ""
                                    platform = if (platform == choice.platform) "" else choice.platform
                                    // A machine that does not exist yet has
                                    // nothing to do a host, a profile or a
                                    // secret with, so choosing one clears
                                    // all three rather than leaving a start
                                    // that is refused.
                                    if (platform.isNotEmpty()) { host = ""; profile = ""; secret = "" }
                                },
                                label = { Text(if (platform == choice.platform) "${choice.label} \u2713" else choice.label) },
                            )
                        }
                    }
                }
                // WHERE IT GOES ON YOUR POOL, offered only when the
                // pool has a network besides the uplink. Behind the
                // edge router is the default and the safe one: a
                // network of yours puts the machine beside your own.
                val networks = images.firstOrNull { it.template == template }?.networks.takeIf { platform == "vm" && vmLab.isEmpty() }
                if (!networks.isNullOrEmpty()) {
                    Text("Network", style = Design.Style.label, color = Design.Palette.inkDim.now)
                    AssistChip(
                        onClick = { vmNetwork = "" },
                        // The default is named by what it gives the
                        // machine, not by the router or firewall that
                        // gives it: that is the pool page's word. The
                        // same words as iOS.
                        label = { Text(if (vmNetwork.isEmpty()) "Default (internet only) \u2713" else "Default (internet only)") },
                    )
                    networks.forEach { n ->
                        AssistChip(
                            onClick = { vmNetwork = if (vmNetwork == n.id) "" else n.id },
                            label = { Text(if (vmNetwork == n.id) "${n.name} \u2713" else n.name) },
                        )
                    }
                }
                // WITH THE OTHERS IN A GROUP, offered only when the
                // pool has a group network. Asked for: "the 3 VMs need
                // to reach each other". Start each of them here with
                // the same group, and they do.
                val groups = images.firstOrNull { it.template == template }?.groups.takeIf { platform == "vm" && vmLab.isEmpty() }
                if (!groups.isNullOrEmpty()) {
                    Text("Work with others on", style = Design.Style.label, color = Design.Palette.inkDim.now)
                    AssistChip(
                        onClick = { vmGroup = "" },
                        label = { Text(if (vmGroup.isEmpty()) "No group \u2713" else "No group") },
                    )
                    groups.forEach { g ->
                        AssistChip(
                            onClick = { vmGroup = if (vmGroup == g.id) "" else g.id },
                            label = { Text(if (vmGroup == g.id) "${g.name} \u2713" else g.name) },
                        )
                    }
                }
                // IN A LAB OF ITS OWN, offered only when the pool has
                // labs on its edge router, and each kind only while
                // one of that kind is free (C-2). docs/hypervisors.md, "Labs".
                val image = images.firstOrNull { it.template == template }.takeIf { platform == "vm" }
                if (image != null && !image.labs.isNullOrEmpty()) {
                    val open = image.freeLab(open = true) != null
                    val closed = image.freeLab(open = false) != null
                    if (open || closed) {
                        Text("In a lab", style = Design.Style.label, color = Design.Palette.inkDim.now)
                        AssistChip(
                            onClick = { vmLab = "" },
                            label = { Text(if (vmLab.isEmpty()) "No lab \u2713" else "No lab") },
                        )
                        if (open) {
                            AssistChip(
                                onClick = { vmLab = if (vmLab == "open") "" else "open"; vmNetwork = ""; vmGroup = "" },
                                label = { Text(if (vmLab == "open") "Open: reaches the internet \u2713" else "Open: reaches the internet") },
                            )
                        }
                        if (closed) {
                            AssistChip(
                                onClick = { vmLab = if (vmLab == "closed") "" else "closed"; vmNetwork = ""; vmGroup = "" },
                                label = { Text(if (vmLab == "closed") "Closed: only Fleetwright and Claude \u2713" else "Closed: only Fleetwright and Claude") },
                            )
                        }
                    } else {
                        Text("Every lab on this pool is in use. One is free again when its machine ends.", style = MaterialTheme.typography.bodySmall)
                    }
                }
                // WHICH IMAGE, for a runner. The newest first and
                // preselected; only it has Xcode 27 and the iPhone
                // Duo simulator on macOS.
                val imageChoices = runnerImageChoices[platform].orEmpty().filter { largeRunners || !isLargerRunnerImage(it.image) }
                if (imageChoices.size > 1) {
                    Text("Image", style = Design.Style.label, color = Design.Palette.inkDim.now)
                    imageChoices.forEachIndexed { index, choice ->
                        val value = if (index == 0) "" else choice.image
                        val name = if (index == 0) "${choice.label} (newest)" else choice.label
                        AssistChip(
                            onClick = { runnerImage = value },
                            label = { Text(if (runnerImage == value) "$name \u2713" else name) },
                        )
                    }
                }
                // The image chosen, when it is one on one of your own
                // machines: a container there, which is said as one.
                val own = images.firstOrNull { it.template == template }?.takeIf { platform == "vm" && it.onOwnBox }
                if (platform.isNotEmpty()) {
                    // Five-minute steps between the protocol's bounds,
                    // the same as iOS: a stepper cannot ask for 4 or 351.
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
                    ) {
                        QuietButton(text = "Less", enabled = machineMinutes > 5, onClick = { machineMinutes -= 5 })
                        Text("For $machineMinutes minutes", style = MaterialTheme.typography.bodyMedium)
                        QuietButton(text = "More", enabled = machineMinutes < 350, onClick = { machineMinutes += 5 })
                    }
                    // HOW LONG, AND WHAT HAPPENS AT THE END: the two
                    // facts somebody choosing a new machine needs.
                    // Whether the session starts idle is the Task
                    // line's sentence, and no link is promised: a
                    // runner's credential cannot open Remote Control.
                    // A lab says what it gives the machine, in the same
                    // words as iOS, wherever the lab lives.
                    if (platform == "vm" && vmLab.isNotEmpty()) {
                        Text(
                            if (vmLab == "open") "Alone on its own network. Reaches the internet only."
                            else "Alone on its own network. Reaches only Fleetwright and Claude.",
                            style = MaterialTheme.typography.bodySmall,
                        )
                    } else if (own != null) {
                        // A CONTAINER ON ONE OF YOUR OWN MACHINES, said
                        // as one before it is made: which machine, and
                        // that it ends with everything on it.
                        Text(SandboxWords.ownMachine(own.whereWord), style = MaterialTheme.typography.bodySmall)
                    } else if (platform == "vm") {
                        Text("Ready in about 2 minutes. Deleted with its files when time runs out.", style = MaterialTheme.typography.bodySmall)
                    } else {
                        Text("Ready in a few minutes. Deleted with its files when time runs out.", style = MaterialTheme.typography.bodySmall)
                    }
                    // SAID OUT LOUD, as docs/runner-central.md says it:
                    // the Windows runner is written and not yet proven.
                    if (platform == "windows") {
                        Text(
                            "Windows machines are new and may not work yet.",
                            style = Design.Style.bodySmall,
                            color = Design.Palette.attention.now,
                        )
                    }
                }
            }
        }
        // HOW IT RUNS, after Where because the answer depends on it.
        // The machine's own setting comes first and is selected: it
        // sends no mode, so the operator's setting decides, and it is
        // named from what the machine reported, or not at all when it
        // has not (C-5). Bypassing is offered only where every machine
        // this could land on has said it bypasses, because a machine
        // set to ask refuses it (C-2) and one that has not said may be
        // set to ask (C-5). Why it is missing is said only to somebody
        // who reached for it (askedBypass).
        Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
            SectionHead("Permissions")
            val boxDefault = when (boxPermissions) {
                "asks" -> "Machine's setting (asks first)"
                "bypassed" -> "Machine's setting (no prompts)"
                else -> "Machine's setting"
            }
            AssistChip(
                onClick = { permission = "" },
                label = { Text(if (permission.isEmpty()) "$boxDefault \u2713" else boxDefault) },
            )
            AssistChip(
                onClick = { permission = "safe" },
                label = { Text(if (permission == "safe") "Permission prompts on \u2713" else "Permission prompts on") },
            )
            if (bypassAllowed) {
                AssistChip(
                    onClick = { permission = "dangerous" },
                    label = { Text(if (permission == "dangerous") "Permissions bypassed \u2713" else "Permissions bypassed") },
                )
            }
            Text(
                permissionLine(permission, boxPermissions, askedBypass && !bypassAllowed),
                style = MaterialTheme.typography.bodySmall,
            )
            // WHAT IT WILL REACH ON THE INTERNET, beside how it runs, as the
            // machine chosen under Where says (docs/egress.md): Unknown where
            // it has not said, never open (C-5). Nothing while the fleet
            // places it or toward a new machine, where nobody can say yet
            // which machine that is. Same words as iOS (Egress.kt).
            if (host.isNotEmpty() && platform.isEmpty()) {
                Hint(EgressWords.startLine(host, chosenHost?.egress))
            }
        }
        // OTHER SESSIONS, after Permissions because the mode chosen there is
        // the one its sessions run in. Drawn only where it can do something;
        // elsewhere the one sentence that says why (SessionTrees.offer).
        SessionTreesStartSection(
            offer = spawnOffer,
            signs = signs,
            on = spawnOn,
            onToggle = { spawnOn = it },
            days = spawnDays,
            onDays = { spawnDays = it },
            perDay = spawnPerDay,
            onPerDay = { spawnPerDay = it },
            memberName = chosenMember.ifEmpty { null }?.let { id -> asChoices.firstOrNull { it.id == id }?.name ?: id },
            dangerous = modeSent == "dangerous",
            fleetLine = spawning?.engines.orEmpty(),
            machineWithOwn = chosenHost?.takeIf { !it.spawnEngines.isNullOrEmpty() }?.hostId,
        )
        // CHECKPOINTS, after what the session may do and before what a new
        // machine needs: its checkout pushed to a branch of its own on an
        // interval. Drawn only where the fleet and the machine can do it;
        // elsewhere the one sentence that says why (Checkpoints.offer).
        CheckpointStartSection(
            offer = checkpointOffer,
            every = checkpointEvery,
            onEvery = { checkpointEvery = it },
            branch = checkpointBranch,
            onBranch = { checkpointBranch = it },
            allowPublic = checkpointPublic,
            onPublic = { checkpointPublic = it },
        )
        // ASKED WHERE IT MATTERS: a runner fetches its owner's Claude
        // login when it joins, and nothing said so until after it had.
        //
        // ASKED FOR EVERY NEW MACHINE, one on one of your own machines
        // included: it is handed your sign-in when it joins, as a VM on
        // your hypervisor is, so with none kept its session can't start,
        // and this says so.
        if (platform.isNotEmpty() && (claude == ClaudeKept.Missing || claude == ClaudeKept.NeedsGitHub)) {
            SectionHead("Claude")
            // "May not" for a runner, which can fall back on the runner
            // repository's API key; "can't" for a machine from an image,
            // which has nothing to fall back on. The fallback itself is Set
            // up Claude's to explain.
            Text(
                if (platform == "vm") "Set up Claude first, or this session can't start."
                else "Set up Claude first, or this session may not start.",
                style = Design.Style.bodySmall,
                color = Design.Palette.attention.now,
            )
            ClaudeSetup(settings, onKept = { claude = ClaudeKept.Kept })
        }
        if (error.isNotBlank()) {
            Text(error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
        // Never disabled for an empty title or brief. Both are optional and
        // the whole point is that this is answerable without them.
        // Hand it up and close. Nobody waits.
        //
        // This used to await the whole start — a container, a fresh volume,
        // credentials and the Remote Control check, up to a minute — with
        // the dialog open throughout. Explaining that wait was still a
        // wait; nobody needs to be present for it.
        //
        // NOT OFFERED ON A MACHINE THAT DOES NOT RUN THE ENGINE CHOSEN
        // (C-2): the sentence under Engine says so, and choosing another
        // machine or engine brings it back. Held, not hidden, while
        // OpenCode has no model.
        if (engineNotRun == null) PrimaryButton(
            text = "Start",
            enabled = settings.configured && startHeldBy == null,
            onClick = {
                var finalTitle = title.trim()
                val prefix = kind?.titlePrefix.orEmpty()
                if (prefix.isNotBlank() && finalTitle.isNotBlank()) finalTitle = "$prefix: $finalTitle"
                onStart(
                    StartRequest(
                        title = finalTitle.ifBlank { null },
                        brief = brief.trim().ifBlank { null },
                        // NO MODE FOR THE BOX DEFAULT, so the box's own
                        // setting decides, and never a bypass the box
                        // would refuse.
                        mode = modeSent,
                        host = host.ifBlank { null }.takeIf { platform.isEmpty() },
                        profile = profile.ifBlank { null }.takeIf { platform.isEmpty() && task.isBlank() },
                        task = task.trim().ifBlank { null },
                        secret = secret.ifBlank { null }.takeIf { platform.isEmpty() },
                        // A LAB is the same machine in a lab: platform `lab`.
                        platform = (if (platform == "vm" && vmLab.isNotEmpty()) "lab" else platform).ifBlank { null },
                        minutes = machineMinutes.takeIf { platform.isNotEmpty() },
                        runnerImage = runnerImage.ifBlank { null }.takeIf { runnerImageChoices.containsKey(platform) },
                        template = template.ifBlank { null }.takeIf { platform == "vm" },
                        imageLabel = images.firstOrNull { it.template == template }?.let { it.sandboxLabel ?: it.label }.takeIf { platform == "vm" },
                        // A LAB rides in `network`: the first free one of the kind asked.
                        network = if (vmLab.isNotEmpty()) {
                            images.firstOrNull { it.template == template }?.freeLab(open = vmLab == "open")?.id.takeIf { platform == "vm" }
                        } else {
                            vmNetwork.ifBlank { null }.takeIf { platform == "vm" }
                        },
                        group = vmGroup.ifBlank { null }.takeIf { platform == "vm" && vmLab.isEmpty() },
                        member = chosenMember.ifBlank { null },
                        engines = if (ownSession) ownEnginesLine(engineNow, ownModel) else null,
                        // LEAVE TO START SESSIONS, only while it is offered and
                        // on: a new tree, the limits chosen, the mode this
                        // session runs in when bypassing was picked, else
                        // prompts on, and the fleet's setting as it was read,
                        // which the grant signs.
                        spawn = spawning?.takeIf { spawnOn && signs && spawnOffer == SessionTrees.Offer.Drawn && platform.isEmpty() }?.let { read ->
                            SessionTrees.Ask(
                                tree = SessionTrees.newTree(),
                                perDay = spawnPerDay,
                                days = spawnDays,
                                mode = if (modeSent == "dangerous") "dangerous" else "safe",
                                member = chosenMember.ifBlank { null },
                                engines = read.engines.orEmpty(),
                            )
                        },
                        // CHECKPOINTS, only while the section is drawn and on.
                        checkpoint = checkpointSent,
                    ),
                )
                onDismiss()
            },
        )
        QuietButton(text = "Cancel", onClick = onDismiss)
    }
}

/**
 * One choice under As: the name, the role under it, and a radio button on
 * the one chosen, 48dp tall and said to TalkBack as a choice of several.
 */
@Composable
private fun AsRow(name: String, role: String?, selected: Boolean, onPick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).selectable(selected = selected, enabled = true, role = Role.RadioButton, onClick = onPick),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected = selected, onClick = null)
        Column(Modifier.weight(1f)) {
            Text(name, style = Design.Style.body, color = Design.Palette.ink.now)
            if (!role.isNullOrBlank()) Text(role, style = Design.Style.label, color = Design.Palette.inkDim.now)
        }
    }
}

/**
 * The sentence under the permission choice, the same words as the iOS sheet.
 * The selected choice still has to say what it does, and the machine's setting
 * says it only when the machine has said (C-5). What to do about a bypass that
 * is not offered is added only for somebody who reached for it; which machine
 * refused, or has not said, is the machine's page's business.
 */
private fun permissionLine(permission: String, boxPermissions: String?, askedBypass: Boolean): String {
    val line = when (permission) {
        "safe" -> "Asks before each tool, on any machine."
        "dangerous" -> "Runs each tool without asking."
        else -> when (boxPermissions) {
            "asks" -> "Asks before each tool."
            "bypassed" -> "Runs each tool without asking."
            else -> "Runs the way the machine is set."
        }
    }
    return if (askedBypass) "$line To skip permission prompts, pick a machine that allows it." else line
}
