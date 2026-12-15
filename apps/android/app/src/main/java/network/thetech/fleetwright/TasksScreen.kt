package network.thetech.fleetwright

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * Tasks: work that outlives a session (docs/tasks.md).
 *
 * A TASK IS A RECORD ABOVE SESSIONS: a title, a brief, one assignee, a
 * branch, the session that holds its lock, what came back, and every change
 * of hands. This screen is the fleet's list of them for this person, and the
 * fleet decides which those are: the ones they made, and the ones assigned
 * to a member they act for.
 *
 * THE ONES THAT CAME BACK ARE FIRST, because those are asking a question:
 * accept this, or reopen it. With them come the ones waiting for a member
 * to be chosen (docs/routing.md), which ask one too. Then the ones being
 * worked on, then the open ones. Every row is the same shape, and what
 * state a task is in is said in words on its row; the ones asking also take
 * the attention colour, which the design system keeps for whatever is asking.
 *
 * FINISHED TASKS ARE NOT ASKED FOR UNTIL SOMEBODY OPENS Finished. A fleet
 * keeps 500 tasks with their briefs and results, and a list that opened on
 * all of them would bury the three that need a person under everything
 * already settled. So the screen asks a state at a time, and says "No
 * unfinished tasks" when those three come back empty: it has not asked
 * about the finished ones and makes no claim about them (C-5).
 *
 * The same words as iOS (TasksView.swift), held equal by
 * test/tasks-in-apps.test.js.
 */
@Composable
internal fun TasksScreen(settings: Settings, onDismiss: () -> Unit, onStart: (StartRequest) -> Unit = {}) {
    // Three states, each said: asking (neither set), answered, and failed
    // with the reason. `asked` is bumped by Try again and by every change,
    // which runs the load again.
    var failed by remember { mutableStateOf<String?>(null) }
    var answered by remember { mutableStateOf(false) }
    var asked by remember { mutableIntStateOf(0) }
    // The unfinished tasks, in the order they are drawn: returned, working, open.
    var tasks by remember { mutableStateOf(listOf<Fleet.OrgTask>()) }
    // Everybody, for an assignee's name and for whom a new task may go to.
    // Empty when the fleet did not say, and then a row shows the id.
    var members by remember { mutableStateOf(listOf<Fleet.Member>()) }
    var you by remember { mutableStateOf<Fleet.Standing?>(null) }
    // Done and cancelled, asked for when Finished is opened. Null until they
    // answer, and after a failure, which `finishedFailed` then says.
    var finishedOpen by remember { mutableStateOf(false) }
    var finished by remember { mutableStateOf<List<Fleet.OrgTask>?>(null) }
    var finishedFailed by remember { mutableStateOf<String?>(null) }
    // The task whose page is open, by id, and the one just made, which the
    // list behind its page may not have yet.
    var opened by remember { mutableStateOf<String?>(null) }
    var made by remember { mutableStateOf<Fleet.OrgTask?>(null) }
    var adding by remember { mutableStateOf(false) }
    // This person's fleet address, so a question put to them says "you".
    val me = remember { taskMe(settings) }

    LaunchedEffect(asked) {
        failed = null
        val fleet = Fleet(settings)
        val unfinished = mutableListOf<Fleet.OrgTask>()
        // RETURNED, THEN WORKING, THEN OPEN: the order they are drawn in. One
        // state that did not answer fails the whole list, because two thirds
        // of a list drawn as the list would hide the tasks that are waiting
        // on somebody (C-5).
        for (state in TASK_UNFINISHED_STATES) {
            val got = fleet.tasks(state).getOrElse {
                failed = it.message ?: "no answer"
                return@LaunchedEffect
            }
            // Only an answer that carries the list is one: a fleet older
            // than tasks answers without it, and that is not "none".
            val list = got.tasks
            if (got.ok == false || list == null) {
                failed = got.text ?: "Your fleet did not send its tasks. It may need an update."
                return@LaunchedEffect
            }
            unfinished += list
        }
        // THE ONES ASKING SOMETHING COME FORWARD, in the order they were
        // asked for: what came back, then the open ones waiting for a member
        // to be chosen. The rest keep their order under them.
        tasks = unfinished.filter { taskAsks(it) } + unfinished.filterNot { taskAsks(it) }
        answered = true
        // NAMES ARE THE ORGANIZATION'S. Without them every row still says
        // whose it is, by id.
        fleet.members().onSuccess { org ->
            if (org.ok != false) {
                members = org.members.orEmpty()
                you = org.you
            }
        }
    }

    LaunchedEffect(finishedOpen, asked) {
        if (!finishedOpen) return@LaunchedEffect
        finishedFailed = null
        val fleet = Fleet(settings)
        val list = mutableListOf<Fleet.OrgTask>()
        for (state in TASK_FINISHED_STATES) {
            val got = fleet.tasks(state).getOrElse {
                finished = null
                finishedFailed = it.message ?: "no answer"
                return@LaunchedEffect
            }
            val part = got.tasks
            if (got.ok == false || part == null) {
                finished = null
                finishedFailed = got.text ?: "Your fleet did not send its tasks. It may need an update."
                return@LaunchedEffect
            }
            list += part
        }
        finished = list
    }

    // THE PAGE OF THE TASK THAT WAS TAPPED, seeded with what the list has,
    // which the page then asks the fleet about itself.
    opened?.let { id ->
        TaskPage(
            settings = settings,
            id = id,
            seed = (tasks + finished.orEmpty()).firstOrNull { it.id == id } ?: made?.takeIf { it.id == id },
            members = members,
            you = you,
            onDismiss = { opened = null },
            onChanged = { asked++ },
            onStart = onStart,
        )
    }
    if (adding) {
        TaskForm(
            settings = settings,
            existing = null,
            members = members,
            you = you,
            onDismiss = { adding = false },
            // THE NEW TASK'S PAGE, in place of the form that made it: closing
            // it is the list, and never a filled form that would make the
            // same task twice.
            onSaved = { reply ->
                adding = false
                made = reply.task
                opened = reply.task?.id
                asked++
            },
        )
    }

    FullScreen(title = "Tasks", onDismiss = onDismiss) {
        val why = failed
        when {
            why != null -> {
                // The result, then the reason smaller under it, as the
                // Organization says it: the reason is there to be copied.
                Hint("Could not load the tasks.", color = Design.Palette.bad.now)
                SelectionContainer { Hint(why) }
                QuietButton(text = "Try again", onClick = { asked++ })
            }
            !answered -> Hint("Loading…")
            else -> {
                if (tasks.isEmpty()) Hint("No unfinished tasks. New task makes one.")
                // THE ONES ASKING ARE CARDS, first (the list is already in
                // that order), and the rest are rows with a hairline between.
                TaskList(tasks, members, me) { opened = it }
                OpenRow("New task") { adding = true }

                // DONE AND CANCELLED, behind one row, asked for when it is opened.
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clickable(
                            role = Role.Button,
                            onClickLabel = if (finishedOpen) "Hide finished tasks" else "Show finished tasks",
                        ) { finishedOpen = !finishedOpen },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("Finished", style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
                    Text(if (finishedOpen) "Hide" else "Show", style = Design.Style.label, color = Design.Palette.inkDim.now)
                }
                if (finishedOpen) {
                    val done = finished
                    val finishedWhy = finishedFailed
                    when {
                        finishedWhy != null -> {
                            Hint("Could not load the finished tasks.", color = Design.Palette.bad.now)
                            SelectionContainer { Hint(finishedWhy) }
                            QuietButton(text = "Try again", onClick = { asked++ })
                        }
                        done == null -> Hint("Loading…")
                        else -> {
                            if (done.isEmpty()) Hint("No finished tasks.")
                            TaskList(done, members, me) { opened = it }
                        }
                    }
                }
            }
        }
    }
}

/**
 * Tasks in a list. A task that is asking (it came back with a result to
 * judge, or it waits for a member to be chosen) is a card with the attention
 * ring, and every other is a row (ListRow) with a hairline between, so a
 * thing that looks different on this list is different. Each opens its
 * page, by id.
 */
@Composable
private fun TaskList(list: List<Fleet.OrgTask>, roster: List<Fleet.Member>, me: String, onOpen: (String) -> Unit) {
    val calm = list.filterNot { taskAsks(it) }
    list.filter { taskAsks(it) }.forEach { task -> TaskCard(task, roster, me) { onOpen(task.id) } }
    Column {
        calm.forEachIndexed { i, task ->
            // The list's separator, between two rows only.
            if (i > 0) RowHairline()
            ListRow(
                mark = when (task.state) {
                    "working" -> ">"
                    "open" -> "."
                    "done" -> "+"
                    "cancelled" -> "o"
                    else -> "?"
                },
                tone = if (task.state == "working") Design.Palette.active.now else Design.Palette.inkDim.now,
                name = task.title ?: task.id,
                state = taskStateWords(task, me),
                rest = taskRowFacts(task, roster),
                onOpen = { onOpen(task.id) },
            )
        }
    }
}

/**
 * A task that is asking, as a card: the title, its id and whose it is, and
 * its state in words, in the attention colour, the words saying the same
 * thing to somebody who cannot see the colour. The whole card is the way to
 * its page, where the answers are: 48dp at least and a button to TalkBack.
 * [me] is this person's fleet address, so a question put to them says "you".
 */
@Composable
private fun TaskCard(task: Fleet.OrgTask, roster: List<Fleet.Member>, me: String, onClick: () -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .fleetCard(radius = Design.Radius.cardSmall, ring = Design.Palette.attention.now)
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 48.dp)
            .padding(Design.Space.groupTight),
        verticalArrangement = Arrangement.spacedBy(Design.Space.hair),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(task.title ?: task.id, style = Design.Style.bodyStrong, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
            Text(" ›", style = Design.Style.bodyStrong, color = Design.Palette.inkDim.now)
        }
        Text(taskRowFacts(task, roster), style = Design.Style.label, color = Design.Palette.inkDim.now)
        // A CHANGE OF STATE IS NEWS, and reads as a change: the words
        // crossfade, which is the one movement animations-off keeps.
        AnimatedContent(
            targetState = taskStateWords(task, me),
            transitionSpec = { fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change()) },
            label = "task state",
        ) { words ->
            Text(
                words,
                style = Design.Style.label,
                color = if (taskAsks(task)) Design.Palette.attention.now else Design.Palette.inkDim.now,
            )
        }
    }
}

/**
 * One fact about a task: its name, and the value under it. Stacked and not
 * side by side, so a long name wraps on a narrow screen and never pushes its
 * own label off the row.
 */
@Composable
private fun TaskFact(label: String, value: String) {
    Column(Modifier.fillMaxWidth()) {
        Text(label, style = Design.Style.label, color = Design.Palette.inkDim.now)
        Text(value, style = Design.Style.body, color = Design.Palette.ink.now)
    }
}

/**
 * One choice of several: the name, the role under it, and a radio button on
 * the one chosen, 48dp tall and said to TalkBack as a choice of several.
 */
@Composable
private fun TaskChoice(name: String, role: String?, selected: Boolean, onPick: () -> Unit) {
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
 * One member the fleet is choosing among, as a button: the name, the role
 * under it, the full width and 48dp tall. Drawn as the page's other actions
 * are, so it reads as something to press, and the name takes the button's
 * own colour, which is the one the design keeps for what can be pressed.
 * Pressing it is the answer, and TalkBack is told so.
 */
@Composable
private fun TaskCandidate(name: String, role: String?, enabled: Boolean, onPick: () -> Unit) {
    val says = if (role.isNullOrBlank()) "Choose $name" else "Choose $name, $role"
    // AN ANSWER ROW, the shape a session's card gives its answers: the inner
    // surface with the ring's edge, the row radius, the full width and 48dp
    // whatever the label's length.
    Row(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(Design.Radius.row))
            .clickable(enabled = enabled, role = Role.Button, onClick = onPick)
            .background(Design.Palette.inner.now)
            .border(1.dp, Design.Palette.ring.now, RoundedCornerShape(Design.Radius.row))
            .heightIn(min = 48.dp)
            .padding(horizontal = Design.Space.inside, vertical = Design.Space.hair)
            .semantics { contentDescription = says },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(name, style = Design.Style.body, color = if (enabled) Design.Palette.accent.now else Design.Palette.inkDim.now)
            if (!role.isNullOrBlank()) Text(role, style = Design.Style.label, color = Design.Palette.inkDim.now)
        }
    }
}

/**
 * A field's count, once it is worth saying. Over the limit it takes the
 * error colour, and the line itself says how far over: never the colour alone.
 */
@Composable
private fun TaskCount(line: String?, over: Boolean) {
    if (line != null) {
        Text(line, style = Design.Style.micro, color = if (over) Design.Palette.bad.now else Design.Palette.inkDim.now)
    }
}

/**
 * One task: what it is, where it stands, and what this person may do next.
 *
 * THE PAGE ASKS THE TASK'S OWN ROUTE THE MOMENT IT OPENS, whatever the list
 * handed it, because only that route says whether the task can be started
 * now (`start`) and Start is drawn from that answer and nothing else (C-2).
 * Opened from a session, it has only the id and asks for everything.
 *
 * EVERY ACTION IS DRAWN ONLY WHERE THE FLEET WOULD TAKE IT (docs/tasks.md,
 * the table of changes): Start with something to sign, Reassign on an open
 * task nobody holds, Release with a lock to end, Accept on a task that came
 * back, Reopen on one that came back or is done, Cancel and Edit until it is
 * finished. A refusal is still possible, since somebody else can act first,
 * and then the fleet's own sentence is what the page shows.
 *
 * HOW IT WAS ROUTED IS THE FLEET'S SENTENCE (docs/routing.md), under whose
 * it is. While the fleet waits for a person to say which member, the members
 * it is choosing among are buttons under the task's head, before the brief,
 * because that is the question the page is asking. Route it is drawn only
 * for an open task nobody holds, with no member, that is not already waiting
 * and whose own routing is not off.
 *
 * WHAT A SESSION SAID IS SHOWN AS WHAT A SESSION SAID. The branch is what
 * sessions are told, never a link: nothing checks that it exists. The result
 * is the session's own account, and the page says so under it.
 */
@Composable
internal fun TaskPage(
    settings: Settings,
    id: String,
    /** What the list behind this page has of the task, or null when it was opened with only an id. */
    seed: Fleet.OrgTask? = null,
    members: List<Fleet.Member> = emptyList(),
    you: Fleet.Standing? = null,
    onDismiss: () -> Unit,
    /** Told when the task changed, so the list behind this page asks again. */
    onChanged: () -> Unit = {},
    /** A start on this task, handed to whoever sends starts. */
    onStart: (StartRequest) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val fleet = remember { Fleet(settings) }
    // This person's fleet address, so a question put to them says "you".
    val me = remember { taskMe(settings) }
    // The task as the fleet last sent it. Null until it answers, when the
    // page was opened with only an id, and after the fleet says there is no
    // such task for this person.
    var task by remember { mutableStateOf(seed) }
    // What to sign to start a session on it, exactly as the fleet sent it.
    // Null when nobody can start it now, and until the fleet has answered.
    var start by remember { mutableStateOf<Map<String, String>?>(null) }
    var loadFailed by remember { mutableStateOf<String?>(null) }
    var roster by remember { mutableStateOf(members) }
    var standing by remember { mutableStateOf(you) }
    // The session that holds the lock, when this phone's own list has it.
    var lockSession by remember { mutableStateOf<Fleet.Session?>(null) }
    var hosts by remember { mutableStateOf(listOf<Fleet.FleetHost>()) }
    var asked by remember { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    var failed by remember { mutableStateOf(false) }
    // Release and Cancel are each waiting on their question.
    var confirmingRelease by remember { mutableStateOf(false) }
    var confirmingCancel by remember { mutableStateOf(false) }
    var starting by remember { mutableStateOf(false) }
    var reassigning by remember { mutableStateOf(false) }
    var reopening by remember { mutableStateOf(false) }
    var editing by remember { mutableStateOf(false) }
    // The lock's session, opened on its own sheet, and its workspace from there.
    var inspecting by remember { mutableStateOf<Fleet.Session?>(null) }
    var browsing by remember { mutableStateOf<Fleet.Session?>(null) }

    // THE ANSWER TO A START SENT FROM THIS PAGE, while the page is open
    // (PageStarts). Known as this task's by the `taskId` in the parameters
    // the fleet gave and the person signed.
    val started = PageStarts.last?.takeIf { it.request.onTask?.get("taskId") == id }
    // The lock, or its absence, is the fleet's to say: the task is asked
    // for again when the start is sent and when it is answered.
    LaunchedEffect(started?.text) { if (started != null && started.text.isNotBlank()) asked++ }
    // Leaving the page drops the answer, so it is not drawn here long after.
    DisposableEffect(id) {
        onDispose { if (PageStarts.last?.request?.onTask?.get("taskId") == id) PageStarts.last = null }
    }

    LaunchedEffect(id, asked) {
        val got = fleet.task(id).getOrElse {
            // NOT REACHED. What the list had stays, said as that, and Start
            // goes: it is drawn only from an answer.
            start = null
            loadFailed = it.message ?: "no answer"
            return@LaunchedEffect
        }
        // THE FLEET SAYS THERE IS NO SUCH TASK FOR THIS PERSON, in its own
        // sentence. Whatever the list handed this page is dropped with it: a
        // task somebody may not see is not drawn from memory.
        val now = got.task
        if (got.ok == false || now == null) {
            task = null
            start = null
            loadFailed = got.text ?: "Your fleet did not send this task. It may need an update."
            return@LaunchedEffect
        }
        task = now
        start = got.start
        loadFailed = null
        if (standing == null) {
            fleet.members().onSuccess { org ->
                if (org.ok != false) {
                    roster = org.members.orEmpty()
                    standing = org.you
                }
            }
        }
        // WHETHER THIS PHONE CAN OPEN THE SESSION THAT HOLDS THE LOCK: only
        // if the fleet lists that session, on that machine, for this person.
        val lock = now.lock
        val name = lock?.session
        val found = if (lock == null || name.isNullOrBlank()) {
            null
        } else {
            runCatching { fleet.list() }.getOrNull()?.sessions?.firstOrNull { it.name == name && it.hostId == lock.hostId }
        }
        lockSession = found
        // What the session's sheet reads off its machine: whether Resume is
        // kept from it.
        if (found != null && hosts.isEmpty()) hosts = fleet.fleetHosts()
    }

    /**
     * What the fleet answered a change with. Its sentence is the line on the
     * page either way, and a refusal's is all there is: the page adds nothing
     * of its own to an answer that came.
     */
    fun answered(r: Fleet.TaskReply) {
        failed = r.ok != true
        result = r.text ?: if (r.ok == true) "Saved." else "Your fleet refused that."
        val now = r.task
        if (r.ok == true && now != null) {
            task = now
            start = r.start
            if (now.lock?.session.isNullOrBlank()) lockSession = null
            onChanged()
        }
    }

    /**
     * Ask for the task to be routed now, or, with a member, answer which one
     * it goes to. Either way what the fleet said is the page's line.
     */
    fun sendRoute(member: String?) {
        scope.launch {
            busy = true
            result = ""
            fleet.routeTask(id, member)
                .onSuccess { answered(it) }
                .onFailure {
                    failed = true
                    result = it.message ?: "that did not work"
                }
            busy = false
        }
    }

    /** Release, accept or cancel, and show what the fleet said. */
    fun act(action: String) {
        scope.launch {
            busy = true
            result = ""
            fleet.actOnTask(id, action)
                .onSuccess { answered(it) }
                .onFailure {
                    failed = true
                    result = it.message ?: "that did not work"
                }
            busy = false
        }
    }

    val shown = task
    val signable = start
    if (starting && signable != null) {
        TaskStartPage(
            settings = settings,
            taskId = id,
            start = signable,
            assigneeName = taskMemberName(signable["member"], roster) ?: "its assignee",
            onDismiss = { starting = false },
            // HANDED UP, NOT SENT FROM HERE: a start waits out its machine,
            // and a job scoped to a page that has closed is one that may not
            // finish. Its answer is a line on this page, as it is on iOS
            // (PageStarts).
            onStart = { host ->
                starting = false
                onStart(StartRequest(title = null, brief = null, mode = null, host = host, task = signable["task"], onTask = signable))
            },
        )
    }
    if (reassigning && shown != null) {
        TaskReassignPage(
            settings = settings,
            task = shown,
            members = roster,
            you = standing,
            onDismiss = { reassigning = false },
            onDone = {
                reassigning = false
                answered(it)
            },
        )
    }
    if (reopening) {
        TaskReopenPage(
            settings = settings,
            taskId = id,
            onDismiss = { reopening = false },
            onDone = {
                reopening = false
                answered(it)
            },
        )
    }
    if (editing && shown != null) {
        TaskForm(
            settings = settings,
            existing = shown,
            members = roster,
            you = standing,
            onDismiss = { editing = false },
            onSaved = {
                editing = false
                answered(it)
            },
        )
    }
    // RELEASE ASKS FIRST, and says what it does not do: the lock ends, the
    // session carries on until somebody stops it.
    if (confirmingRelease) {
        AlertDialog(
            onDismissRequest = { confirmingRelease = false },
            title = { Text("Release $id?") },
            text = { Text("Ends the lock, so another session can be started on it. This does not stop the session that holds it.") },
            confirmButton = {
                QuietButton(text = "Release", onClick = {
                    confirmingRelease = false
                    act("release")
                })
            },
            dismissButton = { QuietButton(text = "Cancel", onClick = { confirmingRelease = false }) },
        )
    }
    // CANCEL ASKS FIRST. Its own dismissal is "Keep it", since a dialog
    // offering Cancel task beside Cancel says nothing.
    if (confirmingCancel) {
        AlertDialog(
            onDismissRequest = { confirmingCancel = false },
            title = { Text("Cancel $id?") },
            text = { Text("Closes the task. A session still working on it is not stopped.") },
            confirmButton = {
                QuietButton(text = "Cancel task", destructive = true, onClick = {
                    confirmingCancel = false
                    act("cancel")
                })
            },
            dismissButton = { QuietButton(text = "Keep it", onClick = { confirmingCancel = false }) },
        )
    }
    inspecting?.let { session ->
        SessionSheet(
            fleet = fleet,
            initial = session,
            resumeKept = hosts.firstOrNull { it.hostId == session.hostId }?.resumeKept,
            machineEgress = hosts.firstOrNull { it.hostId == session.hostId }?.egress,
            machineSeen = hosts.firstOrNull { it.hostId == session.hostId }?.egressSeen,
            machineAllow = EgressAllow.machine(hosts.firstOrNull { it.hostId == session.hostId }),
            onDismiss = { inspecting = null },
            onChanged = { asked++ },
            onFiles = { browsing = session },
        )
    }
    browsing?.let { session ->
        FilesSheet(
            fleet = fleet,
            session = session.name,
            // The host explicitly: a session lives on ONE box.
            host = session.hostId,
            onDismiss = { browsing = null },
        )
    }

    FullScreen(title = "Task $id", onDismiss = onDismiss) {
        val why = loadFailed
        if (shown == null) {
            if (why != null) {
                Hint("Could not load this task.", color = Design.Palette.bad.now)
                SelectionContainer { Hint(why) }
                QuietButton(text = "Try again", onClick = { asked++ })
            } else {
                Hint("Loading…")
            }
        } else {
            Text(shown.title ?: shown.id, style = Design.Style.title, color = Design.Palette.ink.now)
            // THE STATE, IN WORDS, under the title and before anything else.
            // A change crossfades (animations-off keeps that one).
            AnimatedContent(
                targetState = taskStateWords(shown, me),
                transitionSpec = { fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change()) },
                label = "task state",
            ) { words ->
                Text(
                    words,
                    style = Design.Style.body,
                    color = if (taskAsks(shown)) Design.Palette.attention.now else Design.Palette.ink.now,
                )
            }
            TaskFact("Assigned to", taskMemberName(shown.assignee, roster) ?: "Nobody")
            // HOW IT CAME TO BE WHOSE IT IS, or why it is nobody's: the
            // fleet's last routing decision, in the fleet's own sentence.
            shown.route?.let { route -> TaskFact("Routing", routeWords(route, roster)) }
            shown.workType?.takeIf { it.isNotBlank() }?.let { TaskFact("Kind of work", it) }
            shown.parent?.takeIf { it.isNotBlank() }?.let { TaskFact("Delegated from", it) }
            // WHAT ITS SESSIONS ARE TOLD, never a link and never a fact: a
            // session's workspace is its own, and nothing looks for the
            // branch (docs/tasks.md, "The branch").
            shown.branch?.takeIf { it.isNotBlank() }?.let { branch ->
                SelectionContainer { Hint(taskBranchLine(branch, shown.repo)) }
            }
            // THE FLEET WAS NOT REACHED JUST NOW, so this is the task as the
            // list last had it, and the page says so instead of passing an
            // old record off as the present one (C-5).
            if (why != null) {
                Hint("Could not reach your fleet. This is the task as the list last had it.", color = Design.Palette.bad.now)
                SelectionContainer { Hint(why) }
                QuietButton(text = "Try again", onClick = { asked++ })
            }

            // WHICH MEMBER, while the fleet waits for a person to say: the
            // ones it is choosing among, each a button with the member's
            // name and its role under it, and Somebody else, which opens the
            // Reassign picker for anybody the list does not have. Offered
            // where Reassign is, on an open task nobody holds, since an
            // answer is an assignment by hand (C-2). A PRESS IS THE ANSWER:
            // Reassign can change it again, so it asks nothing first.
            val route = shown.route
            if (route != null && route.how == "waiting" && shown.assignee.isNullOrBlank() && shown.lock == null && shown.state == "open") {
                // THE PAGE'S QUESTION, as a card with the attention ring: the
                // one thing on it asking this person something.
                Column(
                    Modifier
                        .fillMaxWidth()
                        .fleetCard(radius = Design.Radius.cardSmall, ring = Design.Palette.attention.now)
                        .padding(Design.Space.groupTight),
                    verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
                ) {
                    SectionHead("Choose a member")
                    route.candidates.forEach { candidate ->
                        TaskCandidate(
                            name = taskMemberName(candidate, roster) ?: candidate,
                            role = roster.firstOrNull { it.id == candidate }?.role,
                            enabled = !busy,
                        ) { sendRoute(candidate) }
                    }
                    OpenRow("Somebody else") { reassigning = true }
                }
            }

            // THE BRIEF, in a frame of its own that scrolls: 2400 bytes of
            // it would otherwise push the result and every action off the
            // screen.
            shown.brief?.takeIf { it.isNotBlank() }?.let { brief ->
                SectionHead("Brief")
                SelectionContainer {
                    Text(
                        brief,
                        style = Design.Style.label,
                        color = Design.Palette.ink.now,
                        modifier = Modifier.fillMaxWidth().heightIn(max = 240.dp).verticalScroll(rememberScrollState()),
                    )
                }
            }

            // THE LOCK: which session holds the task, on which machine,
            // since when and started by whom. A MACHINE THAT IS NOT CONNECTED
            // IS CANNOT TELL, which the page says as "unknown"
            // (docs/design-system.md, Words) and keeps the lock: the fleet
            // does, too, and Release is how a person overrides it. Back at its prompt with no result is said as
            // that, and never as a result.
            shown.lock?.let { lock ->
                SectionHead("Session")
                val name = lock.session
                val session = lockSession
                if (name.isNullOrBlank()) {
                    Text(
                        "A session is starting on ${lock.hostId ?: "a machine"}. The machine has not answered yet.",
                        style = Design.Style.bodySmall,
                        color = Design.Palette.ink.now,
                    )
                } else if (session != null) {
                    // THE SESSION'S OWN SHEET, when this phone's list has the
                    // session. The fleet lists a person only what they may
                    // see, so a session it left out is named here and opens
                    // nothing.
                    OpenRow(taskSessionPlace(name, lock.hostId)) { inspecting = session }
                } else {
                    SelectionContainer {
                        Text(taskSessionPlace(name, lock.hostId), style = Design.Style.body, color = Design.Palette.ink.now)
                    }
                }
                taskLockSince(lock)?.let { Hint(it) }
                if (lock.connected == false) {
                    Hint(
                        "${lock.hostId ?: "Its machine"} is not connected, so whether the session is still working is unknown.",
                        color = Design.Palette.attention.now,
                    )
                }
                if (lock.readyAt != null) {
                    Text(
                        "The session is back at its prompt and wrote no result.",
                        style = Design.Style.bodySmall,
                        color = Design.Palette.ink.now,
                    )
                }
                // WHY IT STOPPED, when its engine said and the turn did not
                // simply end (docs/engines.md): at a limit with no engine
                // left, say, which is why the task has not come back.
                lock.stopped?.let { stopped ->
                    engineTurnWords(stopped.engine, stopped.reason, resetsAt = stopped.resetsAt)?.let { why ->
                        Hint(why, color = Design.Palette.attention.now)
                    }
                }
            }

            // WHAT CAME BACK, as the session wrote it.
            shown.result?.let { returned ->
                SectionHead("Result")
                Text(taskOutcomeWord(returned.outcome), style = Design.Style.bodyStrong, color = Design.Palette.ink.now)
                SelectionContainer {
                    Text(
                        returned.summary,
                        style = Design.Style.label,
                        color = Design.Palette.ink.now,
                        modifier = Modifier.fillMaxWidth().heightIn(max = 320.dp).verticalScroll(rememberScrollState()),
                    )
                }
                if (returned.truncated) Hint("Cut at 4000 bytes. The rest is in RESULT.md in the session's workspace.")
                taskResultFrom(returned)?.let { Text(it, style = Design.Style.micro, color = Design.Palette.inkDim.now) }
                Hint("This is the session's own account. Nothing checked it.")
            }

            // In the order it happened: the brief, what came back, and then
            // why that was not the end of it.
            shown.note?.takeIf { it.isNotBlank() }?.let { note ->
                SectionHead("Why it was reopened")
                SelectionContainer { Text(note, style = Design.Style.label, color = Design.Palette.ink.now) }
                Hint("The next session is told this.")
            }

            // START, only with something to sign: the fleet sends `start`
            // when the task is open, assigned and unlocked, and null otherwise.
            // The page's one step forward while it can be started: Start,
            // Route it and Accept the result are never offered together.
            start?.let {
                PrimaryButton(onClick = { starting = true }, enabled = !busy,
                    text = "Start a session",
                )
            }
            // THE START'S ANSWER, ON THIS PAGE, as iOS draws it: the
            // fleet's sentence, or for a start that waits for approval or
            // stopped at a budget what can be done about it from here
            // (RefusedStartCard). Drawn whether or not the task can still
            // be started, since a start that was taken locks it.
            val refused = started?.refused
            if (refused != null) {
                RefusedStartCard(settings, refused) { onStart(refused.request) }
            } else if (started != null && started.text.isNotBlank()) {
                SelectionContainer { Hint(started.text) }
            }
            // REASSIGN, only on an open task nobody holds: work in flight is
            // released or comes back first.
            if (shown.lock == null && shown.state == "open") {
                OpenRow("Reassign") { reassigning = true }
            }
            // ROUTE IT, only where the fleet would route one: an open task
            // nobody holds, with no member, that is not already waiting on a
            // person, and whose own routing is not off, which the fleet
            // refuses whatever its setting is. Edit is where that is turned
            // back on. Whether the fleet's own routing is on is its to say.
            if (shown.lock == null && shown.state == "open" && shown.assignee.isNullOrBlank() && shown.route?.how != "waiting" && shown.routing != "off") {
                PrimaryButton(onClick = { sendRoute(null) }, enabled = !busy,
                    text = "Route it",
                )
            }
            // ACCEPT is a person's judgement of a result, so it is offered
            // only where there is one waiting.
            if (shown.state == "returned") {
                PrimaryButton(onClick = { act("accept") }, enabled = !busy,
                    text = "Accept the result",
                )
            }
            if (shown.state == "returned" || shown.state == "done") {
                OpenRow("Reopen") { reopening = true }
            }
            if (shown.lock != null) {
                QuietButton(onClick = { confirmingRelease = true }, enabled = !busy,
                    text = "Release",
                )
            }
            if (shown.state != "done" && shown.state != "cancelled") {
                OpenRow("Edit") { editing = true }
                QuietButton(onClick = { confirmingCancel = true }, enabled = !busy, destructive = true,
                    text = "Cancel task",
                )
            }
            if (result.isNotBlank()) {
                SelectionContainer {
                    Hint(result, color = if (failed) Design.Palette.bad.now else Design.Palette.ink.now)
                }
            }

            // EVERY CHANGE OF HANDS, oldest first, each a sentence with when
            // and who.
            if (shown.handoffs.isNotEmpty()) {
                SectionHead("History")
                shown.handoffs.forEachIndexed { i, handoff ->
                    if (i > 0) RowHairline()
                    Column(Modifier.fillMaxWidth()) {
                        Text(taskHandoffWords(handoff, roster), style = Design.Style.bodySmall, color = Design.Palette.ink.now)
                        Text(taskHandoffWho(handoff), style = Design.Style.micro, color = Design.Palette.inkDim.now)
                    }
                }
            }
        }
    }
}

/**
 * What a session on this task will be told, shown before it is signed.
 *
 * THE WORDS ARE THE FLEET'S AND THE PHONE SIGNS EXACTLY THEM (docs/tasks.md,
 * "Starting on a task"). So they are on the screen first, whole, and the
 * button under them says what pressing it does. Where it runs is a choice
 * beside the start, never part of what is signed, and is asked only when
 * there is more than one machine to choose from.
 */
@Composable
private fun TaskStartPage(
    settings: Settings,
    taskId: String,
    /** `start`'s own parameters, as the fleet sent them. */
    start: Map<String, String>,
    assigneeName: String,
    onDismiss: () -> Unit,
    /** Sends the start: the machine chosen, or null for wherever fits. */
    onStart: (String?) -> Unit,
) {
    var hosts by remember { mutableStateOf(listOf<String>()) }
    var host by remember { mutableStateOf("") }

    LaunchedEffect(Unit) {
        // Only the machines a start would reach, as New session offers them:
        // none offline, none degraded, never a pool's own machine.
        hosts = Fleet(settings).fleetHosts()
            .filter { !it.holder && (it.takesSessions ?: (it.state == "healthy")) }
            .map { it.hostId }
    }

    FullScreen(title = "Start $taskId", onDismiss = onDismiss) {
        SectionHead("What the session is told")
        SelectionContainer {
            Text(
                start["task"].orEmpty(),
                style = Design.Style.label,
                color = Design.Palette.ink.now,
                modifier = Modifier.fillMaxWidth().heightIn(max = 320.dp).verticalScroll(rememberScrollState()),
            )
        }
        Hint("Your phone signs these words. The session gets them after $assigneeName's instructions.")

        TaskFact("As", assigneeName)
        start["taskBranch"]?.takeIf { it.isNotBlank() }?.let { branch ->
            Hint(taskBranchLine(branch, start["taskRepo"]))
        }
        Hint("Runs on $assigneeName's sign-ins, on a machine its custodians approved.")

        // Only when there is a choice to make. One machine is not a
        // decision, and a picker with one entry is furniture.
        if (hosts.size > 1) {
            Text("Machine", style = Design.Style.label, color = Design.Palette.inkDim.now)
            TaskChoice("Wherever fits", role = null, selected = host.isEmpty()) { host = "" }
            hosts.forEach { h -> TaskChoice(h, role = null, selected = host == h) { host = h } }
        }

        PrimaryButton(
            enabled = settings.configured,
            onClick = { onStart(host.ifBlank { null }) },
            text = "Sign and start",
        )
    }
}

/**
 * Hand an open task to somebody else, or to nobody, with a note for the
 * record. A reassignment is a change of hands and the task's history keeps
 * it, with who did it and what they wrote.
 *
 * WHO IS OFFERED IS WHO THE FLEET WILL TAKE from this person (C-2): the
 * members they manage and the ones they may start a session as, and Nobody.
 */
@Composable
private fun TaskReassignPage(
    settings: Settings,
    task: Fleet.OrgTask,
    members: List<Fleet.Member>,
    you: Fleet.Standing?,
    onDismiss: () -> Unit,
    onDone: (Fleet.TaskReply) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var assignee by remember { mutableStateOf(task.assignee.orEmpty()) }
    var note by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    val noteBytes = taskBytes(note.trim())

    FullScreen(title = "Reassign ${task.id}", onDismiss = onDismiss) {
        SectionHead("Assign to")
        TaskChoice("Nobody", role = null, selected = assignee.isEmpty()) { assignee = "" }
        taskAssignable(members, you).forEach { member ->
            TaskChoice(member.name, role = member.role, selected = assignee == member.id) { assignee = member.id }
        }

        OutlinedTextField(
            value = note,
            onValueChange = { note = it },
            label = { Text("Note") },
            placeholder = { Text("Why, for the task's history") },
            minLines = 2,
            modifier = Modifier.fillMaxWidth(),
            colors = fleetFieldColors(),
        )
        TaskCount(taskCountLine(noteBytes, TASK_NOTE_LIMIT, "bytes"), over = noteBytes > TASK_NOTE_LIMIT)

        PrimaryButton(
            enabled = !busy && assignee != task.assignee.orEmpty() && noteBytes <= TASK_NOTE_LIMIT,
            onClick = {
                scope.launch {
                    busy = true
                    result = ""
                    // An empty assignee is nobody, which the fleet reads as that.
                    val fields = JSONObject().put("assignee", assignee)
                    if (note.isNotBlank()) fields.put("note", note.trim())
                    Fleet(settings).changeTask(task.id, fields)
                        .onSuccess { r ->
                            if (r.ok == true) {
                                onDone(r)
                            } else {
                                result = r.text ?: "Your fleet refused that."
                            }
                        }
                        .onFailure { result = it.message ?: "that did not work" }
                    busy = false
                }
            },
            text = if (busy) "Reassigning…" else "Reassign",
        )
        if (result.isNotBlank()) {
            SelectionContainer { Hint(result, color = Design.Palette.bad.now) }
        }
    }
}

/**
 * Reopen a task that came back or is done, and say why.
 *
 * THE NOTE IS NOT OPTIONAL, because it is not for the record: it is what the
 * next session is told, after the brief. A task reopened without one would
 * send that session back to the same brief with no idea what was wrong the
 * first time. So the button waits for a note, and nothing is sent without
 * one.
 */
@Composable
private fun TaskReopenPage(
    settings: Settings,
    taskId: String,
    onDismiss: () -> Unit,
    onDone: (Fleet.TaskReply) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var note by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    val noteBytes = taskBytes(note.trim())

    FullScreen(title = "Reopen $taskId", onDismiss = onDismiss) {
        OutlinedTextField(
            value = note,
            onValueChange = { note = it },
            label = { Text("Note") },
            placeholder = { Text("What is wrong, or what is left") },
            minLines = 3,
            modifier = Modifier.fillMaxWidth(),
            colors = fleetFieldColors(),
        )
        TaskCount(taskCountLine(noteBytes, TASK_NOTE_LIMIT, "bytes"), over = noteBytes > TASK_NOTE_LIMIT)
        Hint("Say why. The note is what the next session is told.")

        PrimaryButton(
            enabled = !busy && note.isNotBlank() && noteBytes <= TASK_NOTE_LIMIT,
            onClick = {
                val said = note.trim()
                // NEVER WITHOUT A NOTE, whatever called this.
                if (said.isNotEmpty()) {
                    scope.launch {
                        busy = true
                        result = ""
                        Fleet(settings).actOnTask(taskId, "reopen", said)
                            .onSuccess { r ->
                                if (r.ok == true) {
                                    onDone(r)
                                } else {
                                    result = r.text ?: "Your fleet refused that."
                                }
                            }
                            .onFailure { result = it.message ?: "that did not work" }
                        busy = false
                    }
                }
            },
            text = if (busy) "Reopening…" else "Reopen",
        )
        if (result.isNotBlank()) {
            SelectionContainer { Hint(result, color = Design.Palette.bad.now) }
        }
    }
}

/**
 * Make a task, or change what one says.
 *
 * THE BRIEF IS ALL THE SESSION GETS, and it is short on purpose: 2400 bytes,
 * counted as the fleet counts them, in UTF-8. The count is said once it
 * matters, from four fifths of the limit, and Save waits while a field is
 * over: a brief the fleet would refuse is not sent to find that out.
 *
 * WHOSE IT IS, when it is made, is chosen from the members this person may
 * hand work to, or Nobody, or left to the fleet (docs/routing.md). After
 * that it changes hands under Reassign, which is refused while a session
 * holds the task, so Edit does not offer it.
 *
 * LET THE FLEET CHOOSE asks how, once it is picked: as the fleet is set,
 * which sends nothing about routing, or this task's own mode. Edit has the
 * task's own mode as a choice of its own, with Off beside the other two.
 *
 * NOBODY MEANS NOBODY. A fleet whose routing is on routes every task made
 * with no member, so a task made for Nobody is sent with its own routing
 * off, which holds whatever the fleet is set to, and the form says what that
 * means under the choice.
 */
@Composable
private fun TaskForm(
    settings: Settings,
    existing: Fleet.OrgTask?,
    members: List<Fleet.Member>,
    you: Fleet.Standing?,
    onDismiss: () -> Unit,
    onSaved: (Fleet.TaskReply) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val creating = existing == null
    var title by remember { mutableStateOf(existing?.title.orEmpty()) }
    var brief by remember { mutableStateOf(existing?.brief.orEmpty()) }
    var assignee by remember { mutableStateOf("") }
    // The task's own routing mode, or empty to follow the fleet's setting.
    var routing by remember { mutableStateOf(existing?.routing.orEmpty()) }
    var repo by remember { mutableStateOf(existing?.repo.orEmpty()) }
    var workType by remember { mutableStateOf(existing?.workType.orEmpty()) }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    // Counted as the fleet counts: a title in characters, a brief in bytes.
    val titleCount = title.trim().length
    val briefBytes = taskBytes(brief.trim())
    val plain = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false)

    FullScreen(title = existing?.let { "Edit ${it.id}" } ?: "New task", onDismiss = onDismiss) {
        OutlinedTextField(
            value = title,
            onValueChange = { title = it },
            label = { Text("Title") },
            placeholder = { Text("One line that says what it is") },
            modifier = Modifier.fillMaxWidth(),
            colors = fleetFieldColors(),
        )
        TaskCount(taskCountLine(titleCount, TASK_TITLE_LIMIT, "characters"), over = titleCount > TASK_TITLE_LIMIT)

        OutlinedTextField(
            value = brief,
            onValueChange = { brief = it },
            label = { Text("Brief") },
            placeholder = { Text("What to do, where, and what to bring back") },
            minLines = 5,
            modifier = Modifier.fillMaxWidth(),
            colors = fleetFieldColors(),
        )
        TaskCount(taskCountLine(briefBytes, TASK_BRIEF_LIMIT, "bytes"), over = briefBytes > TASK_BRIEF_LIMIT)
        Hint("It is all the session gets.")

        if (creating) {
            Text("Assignee", style = Design.Style.label, color = Design.Palette.inkDim.now)
            TaskChoice("Nobody", role = null, selected = assignee.isEmpty()) { assignee = "" }
            // WHAT NOBODY MEANS, while it is the choice: the task is sent
            // with its own routing off.
            if (assignee.isEmpty()) Hint("It stays with nobody until somebody assigns it or changes its routing.")
            TaskChoice("Let the fleet choose", role = null, selected = assignee == TASK_FLEET_CHOOSES) { assignee = TASK_FLEET_CHOOSES }
            // HOW, only once the fleet is to choose. Off is not here: a task
            // nobody is to be chosen for is Nobody.
            if (assignee == TASK_FLEET_CHOOSES) {
                Text("How", style = Design.Style.label, color = Design.Palette.inkDim.now)
                TaskChoice(ROUTING_AS_FLEET, role = null, selected = routing.isEmpty()) { routing = "" }
                TaskChoice(routingModeName("manual"), role = null, selected = routing == "manual") { routing = "manual" }
                TaskChoice(routingModeName("auto"), role = null, selected = routing == "auto") { routing = "auto" }
            }
            taskAssignable(members, you).forEach { member ->
                TaskChoice(member.name, role = member.role, selected = assignee == member.id) { assignee = member.id }
            }
        } else {
            // THE TASK'S OWN MODE, which holds for this task whatever the
            // fleet's is. Changing it routes nothing by itself.
            Text("Routing", style = Design.Style.label, color = Design.Palette.inkDim.now)
            TaskChoice(ROUTING_AS_FLEET, role = null, selected = routing.isEmpty()) { routing = "" }
            ROUTING_MODES.forEach { mode ->
                TaskChoice(routingModeName(mode), role = null, selected = routing == mode) { routing = mode }
            }
            // A mode from a newer fleet stays what it is (C-5).
            if (routing.isNotEmpty() && routing !in ROUTING_MODES) {
                TaskChoice(routing, role = null, selected = true) { }
            }
            Hint("This task’s own setting, used when it is routed.")
        }

        OutlinedTextField(
            value = repo,
            onValueChange = { repo = it.trim() },
            label = { Text("Repository") },
            placeholder = { Text("owner/repo") },
            singleLine = true,
            keyboardOptions = plain,
            modifier = Modifier.fillMaxWidth(),
            colors = fleetFieldColors(),
        )
        OutlinedTextField(
            value = workType,
            onValueChange = { workType = it.trim() },
            label = { Text("Kind of work") },
            placeholder = { Text("Optional") },
            singleLine = true,
            keyboardOptions = plain,
            modifier = Modifier.fillMaxWidth(),
            colors = fleetFieldColors(),
        )
        Hint("Both optional. A kind of work is a short word, like backend or review.")

        PrimaryButton(
            enabled = !busy && title.isNotBlank() && brief.isNotBlank() && titleCount <= TASK_TITLE_LIMIT && briefBytes <= TASK_BRIEF_LIMIT,
            onClick = {
                scope.launch {
                    busy = true
                    result = ""
                    val fields = JSONObject()
                        .put("title", title.trim())
                        .put("brief", brief.trim())
                        // Sent empty as well as filled: on a change, empty is
                        // how a repository or a kind of work is taken off again.
                        .put("repo", repo.trim())
                        .put("workType", workType.trim().lowercase())
                    val fleet = Fleet(settings)
                    val sent = if (existing != null) {
                        // Sent empty as well as set: empty is how a task
                        // follows the fleet's setting again.
                        fields.put("routing", routing)
                        fleet.changeTask(existing.id, fields)
                    } else {
                        // WHAT IS SENT ABOUT ROUTING, by whose it is to be.
                        // The fleet choosing: the mode that was named, and
                        // nothing for "As your fleet is set". Nobody: off,
                        // always, so the task stays with nobody on a fleet
                        // whose routing is on; a fleet from before routing
                        // passes the field over. A member: the member, and
                        // no mode.
                        if (assignee == TASK_FLEET_CHOOSES) {
                            if (routing.isNotEmpty()) fields.put("routing", routing)
                        } else if (assignee.isEmpty()) {
                            fields.put("routing", "off")
                        } else {
                            fields.put("assignee", assignee)
                        }
                        fleet.createTask(fields)
                    }
                    sent
                        .onSuccess { r ->
                            if (r.ok == true && r.task != null) {
                                onSaved(r)
                            } else {
                                result = r.text ?: "Your fleet refused that."
                            }
                        }
                        .onFailure { result = it.message ?: "that did not work" }
                    busy = false
                }
            },
            text = if (busy) "Saving…" else if (creating) "Make the task" else "Save",
        )
        if (result.isNotBlank()) {
            SelectionContainer { Hint(result, color = Design.Palette.bad.now) }
        }
    }
}

/**
 * The states the Tasks screen opens on, in the order it draws them, and the
 * two it asks for only under Finished.
 */
val TASK_UNFINISHED_STATES = listOf("returned", "working", "open")
val TASK_FINISHED_STATES = listOf("done", "cancelled")

/**
 * What the fleet takes of each field (src/fleet/protocol/tasks.js): a title
 * in characters, a brief and a note in bytes of UTF-8. The same numbers as
 * iOS, held to the fleet's by test/tasks-in-apps.test.js.
 */
const val TASK_TITLE_LIMIT = 120
const val TASK_BRIEF_LIMIT = 2400
const val TASK_NOTE_LIMIT = 300

/** A text's size as the fleet measures a brief and a note: bytes of UTF-8. */
fun taskBytes(text: String): Int = text.toByteArray(Charsets.UTF_8).size

/**
 * The count under a field, or null while there is room to spare: it is said
 * from four fifths of the limit, and past the limit it says by how much.
 */
fun taskCountLine(count: Int, limit: Int, unit: String): String? = when {
    count * 5 < limit * 4 -> null
    count > limit -> "$count of $limit $unit, ${count - limit} too many"
    else -> "$count of $limit $unit"
}

/**
 * A task's state, in words. The same sentences on both phones.
 *
 * AN OUTCOME OR A STATE THIS BUILD HAS NEVER MET IS SHOWN AS ITSELF, and a
 * task that came back with no result attached says only that it came back:
 * nothing is put in the place of an answer the fleet did not send (C-5).
 *
 * A TASK WAITING FOR A MEMBER TO BE CHOSEN says who is being asked: "you",
 * when the fleet asked this person ([me], their fleet address), and nobody
 * by name otherwise, since anybody who could assign it can answer.
 */
fun taskStateWords(task: Fleet.OrgTask, me: String = ""): String = when (task.state) {
    "returned" -> when (val outcome = task.result?.outcome) {
        "done" -> "Came back: done"
        "blocked" -> "Came back: blocked"
        "failed" -> "Came back: failed"
        "unstated" -> "Came back, outcome not stated"
        null -> "Came back"
        else -> "Came back: $outcome"
    }
    "working" -> {
        val session = task.lock?.session
        val host = task.lock?.hostId
        if (session.isNullOrBlank() || host.isNullOrBlank()) "Working" else "Working, $session on $host"
    }
    "open" -> {
        // A start has been sent and its machine has not answered yet.
        val host = task.lock?.hostId
        when {
            !host.isNullOrBlank() -> "Open, a session is starting on $host"
            taskWaitsForMember(task) ->
                if (me.isNotEmpty() && task.route?.asked?.lowercase() == me) {
                    "Open, waiting for you to choose a member"
                } else {
                    "Open, waiting for a member to be chosen"
                }
            task.assignee.isNullOrBlank() -> "Open, assigned to nobody"
            else -> "Open"
        }
    }
    "done" -> "Done"
    "cancelled" -> "Cancelled"
    else -> task.state
}

/**
 * What a result's first line said of the work, as a word. The session wrote
 * it; "Outcome not stated" is a first line that began with none of DONE,
 * BLOCKED or FAILED.
 */
fun taskOutcomeWord(outcome: String?): String = when (outcome) {
    "done" -> "Done"
    "blocked" -> "Blocked"
    "failed" -> "Failed"
    "unstated" -> "Outcome not stated"
    null -> "Outcome not sent"
    else -> outcome
}

/**
 * A member's name for an id: the name the organization gives it, the id
 * itself where the list does not have it, and null for nobody. A name is
 * never made up for an id this phone cannot place (C-5).
 */
fun taskMemberName(id: String?, roster: List<Fleet.Member>): String? {
    if (id.isNullOrBlank()) return null
    return roster.firstOrNull { it.id == id }?.name ?: id
}

/** The line under a row's title: the task's id, and whose it is. */
fun taskRowFacts(task: Fleet.OrgTask, roster: List<Fleet.Member>): String {
    val name = taskMemberName(task.assignee, roster) ?: return task.id
    return "${task.id} · $name"
}

/** The branch, said as what its sessions are told. */
fun taskBranchLine(branch: String, repo: String?): String {
    val place = if (repo.isNullOrBlank()) "" else " in $repo"
    return "Sessions are told to work on $branch$place; nothing checks that it exists."
}

/** "cc-x on deb132", or as much of it as there is. */
fun taskSessionPlace(session: String?, host: String?): String = when {
    session.isNullOrBlank() -> host.orEmpty()
    host.isNullOrBlank() -> session
    else -> "$session on $host"
}

/** A time the fleet sent, as a date and a time, or null when it sent none. */
fun taskTime(at: Long?): String? {
    if (at == null || at <= 0) return null
    return java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.MEDIUM, java.text.DateFormat.SHORT).format(java.util.Date(at))
}

/** Since when the lock has been held, and who started it. */
fun taskLockSince(lock: Fleet.OrgTask.Lock): String? {
    val by = lock.by.orEmpty()
    val since = taskTime(lock.at) ?: return if (by.isEmpty()) null else "Started by $by."
    return if (by.isEmpty()) "Since $since." else "Since $since, started by $by."
}

/** Which session a result came from, and when. */
fun taskResultFrom(returned: Fleet.OrgTask.Returned): String? {
    val place = taskSessionPlace(returned.session, returned.hostId)
    val at = taskTime(returned.at).orEmpty()
    if (place.isEmpty()) return at.ifEmpty { null }
    return if (at.isEmpty()) "From $place" else "From $place, $at"
}

/**
 * One change of hands as a sentence. Who did it and when are the line under
 * it ([taskHandoffWho]). A kind this build has never met is shown as itself.
 */
fun taskHandoffWords(handoff: Fleet.OrgTask.Handoff, roster: List<Fleet.Member>): String {
    val to = taskMemberName(handoff.to, roster) ?: "nobody"
    val from = taskMemberName(handoff.from, roster) ?: "nobody"
    val said = handoff.note.orEmpty()
    val note = if (said.isEmpty()) "" else ": $said"
    val place = taskSessionPlace(handoff.session, handoff.hostId)
    val fromPlace = if (place.isEmpty()) "" else " from $place"
    return when (handoff.kind) {
        "created" -> {
            val parent = handoff.task.orEmpty()
            "Made, assigned to $to" + if (parent.isEmpty()) "" else ", delegated from $parent"
        }
        "assigned" -> "Reassigned from $from to $to$note"
        "started" -> if (place.isEmpty()) "A session started as $to" else "$place started as $to"
        // The note on a return is the outcome the result's first line gave.
        "returned" -> "Came back$fromPlace" + if (said.isEmpty()) "" else ": " + taskOutcomeWord(said).lowercase()
        "released" -> "Released$fromPlace$note"
        "accepted" -> "Accepted$note"
        "reopened" -> "Reopened$note"
        "cancelled" -> "Cancelled$note"
        "delegated" -> "Delegated ${handoff.task ?: "a task"} to $to"
        // Its session moved to the member's next engine: here `from` and
        // `to` are engines and the note is why the first one stopped.
        "engine" -> engineMoveWords(handoff.from, handoff.to, handoff.note)
        // A routing decision: the note is how it was decided, and `to` is
        // whom it chose, when it chose somebody (docs/routing.md).
        "routed" -> routedHandoffWords(handoff.note, taskMemberName(handoff.to, roster))
        else -> handoff.kind ?: "A change with no name"
    }
}

/** When a change of hands happened and who made it. */
fun taskHandoffWho(handoff: Fleet.OrgTask.Handoff): String =
    listOfNotNull(taskTime(handoff.at), handoff.by).filter { it.isNotEmpty() }.joinToString(" · ")

/**
 * Whom this person may hand a task to: the members they manage and the ones
 * they may start a session as, in the organization's order. The fleet
 * refuses anybody else, so nobody else is offered (C-2).
 */
fun taskAssignable(members: List<Fleet.Member>, you: Fleet.Standing?): List<Fleet.Member> {
    val allowed = (you?.manages.orEmpty() + you?.startAs.orEmpty()).toSet()
    return members.filter { it.id in allowed }
}

/** The name a notification gives a task's page among the pages under You: "task:t12". */
const val TASK_PAGE_PREFIX = "task:"

private val TASK_PAGE_ID = Regex("[A-Za-z0-9]{1,24}")

/**
 * The task a page name asks for, or null when it names something else.
 *
 * THE ID CAME FROM A NOTIFICATION'S EXTRAS, which any app can send this one,
 * and ends up in a request's path. So it is held to what a task's id is: a
 * few letters and digits, and nothing that could name another path.
 */
fun taskPageId(page: String?): String? {
    if (page == null || !page.startsWith(TASK_PAGE_PREFIX)) return null
    return page.removePrefix(TASK_PAGE_PREFIX).takeIf { TASK_PAGE_ID.matches(it) }
}

/** This person's fleet address, as the fleet writes whom it asked. */
fun taskMe(settings: Settings): String = settings.signedInAs.trim().lowercase()

/**
 * The row under You: how many tasks have come back and are waiting on
 * somebody. Null when none have, and then the row says nothing beside its
 * name: calm recedes.
 */
fun describeTasks(returned: Int): String? = if (returned == 0) null else "$returned came back"
