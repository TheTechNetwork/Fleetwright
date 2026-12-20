package network.thetech.fleetwright

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextAlign
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Date

/**
 * One session, everything about it, on a page of its own. The Android half
 * of iOS's SessionView, in the same order and the same words. It is called a
 * sheet because it was one, an AlertDialog; the name is older than the
 * layout, and MainActivity and TasksScreen open it by that name.
 *
 * WHY THIS EXISTS. The card carries the question and its answers and a line
 * of context, and Peek dropped one frozen copy of the pane into the status box
 * at the top of the list, where the next refresh wiped it. docs/plan.md calls
 * the session screen "the one state the product exists for"; this is where the
 * pane is WATCHED rather than glanced at.
 *
 * THE PAGE IS ITS SCREEN, WITH THE REPLY UNDER THE THUMB. As a dialog it was a
 * narrow card with a scroll inside it: the question and its answers above the
 * pane they were about, so a person answered before they had read, a section
 * headed Actions under that, and Close in the corner. Now it is a page
 * (FullScreen), the pane is its body, and the bottom edge holds the way to
 * reply: the question and its answers when it is asking, Remote Control when
 * it runs and is not, Resume when it is stopped, and nothing at all when there
 * is nothing to reply to. Read first, then decide, and the decision is in the
 * same place every time (docs/psychology.md, §1).
 *
 * TOP TO BOTTOM. The state sentence, in the title size; the facts under it;
 * the engine; the pane; the page's own actions on one line with no heading;
 * the result. Then the dock, under the scrolling page and never taller than
 * 360dp: past that its own content scrolls, so a question with many answers
 * cannot cover the screen it is about.
 *
 * THE PANE IS WATCHED, AND THEN IT STOPS BEING WATCHED. `peek` is pinned:
 * every tick is a routed round trip down one host's single socket and a
 * capture-pane fork on the box running the session. Ten looks three seconds
 * apart while somebody is deciding, nine ten seconds apart, then a button.
 * A page left open must not poll a production host forever; closing it
 * cancels the effect, which is the whole of the mechanism.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SessionSheet(
    fleet: Fleet,
    initial: Fleet.Session,
    /** Why Resume is not offered, as the list last read the session's machine (Fleet.FleetHost.resumeKept), or null where it is. */
    resumeKept: String? = null,
    /**
     * What the session's machine says its sessions reach on the internet now
     * (Fleet.FleetHost.egress), as the list last read it, or null where it
     * has not said, and then the page draws no internet line (Egress.kt).
     */
    machineEgress: String? = null,
    /**
     * The sites the session's machine says its sessions reached (protocol
     * 30, [EgressSites]), as the list last read it: the session's line counts
     * its own. Null where the machine has not said, and then no line.
     */
    machineSeen: EgressSeen? = null,
    /**
     * What the session's machine says of allowing a site from a phone
     * (protocol 31, [EgressAllow]): the sites page its line opens offers
     * Allow from it. Null offers nothing.
     */
    machineAllow: EgressAllow.Machine? = null,
    onDismiss: () -> Unit,
    onChanged: () -> Unit,
    /** Its workspace. Here and not on the card, where it sat beside the same row of actions twice. */
    onFiles: () -> Unit = {},
    /**
     * A port in the session, on this phone (docs/browse.md). Null where the
     * session's machine does not open its sessions' ports, and then the
     * button is not drawn (C-2).
     */
    onOpenPort: (() -> Unit)? = null,
    /**
     * The task this session is work on, opened by id (docs/tasks.md). Null
     * where this page was itself opened from that task's page, and then
     * the way back is Done and no button is drawn.
     */
    onTask: ((String) -> Unit)? = null,
) {
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    // Seeded from what the list already has: a page that opened blank to
    // ask a question it was handed the answer to is the fault the fleet
    // screen was rebuilt for.
    var session by remember { mutableStateOf(initial) }
    // The machine's Sites reached, for this session alone (EgressSites.kt).
    var sitesOpen by remember { mutableStateOf(false) }
    if (sitesOpen) {
        session.hostId?.let { machine ->
            SitesPage(machine, machineEgress, machineSeen, onDismiss = { sitesOpen = false }, session = session.name, allow = machineAllow, fleet = fleet)
        }
    }
    var pane by remember { mutableStateOf<String?>(null) }
    var paneAt by remember { mutableStateOf<Long?>(null) }
    var watchEnded by remember { mutableStateOf(false) }
    // Bumped by the look-again button; the effect keyed on it restarts.
    var watchGeneration by remember { mutableIntStateOf(0) }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    var confirmingForget by remember { mutableStateOf(false) }
    // What is being written to the session (SendWords, the dock's field).
    // Kept on the page and nowhere else: not in a draft file, not in the
    // Outbox. It goes when the fleet takes it, or with the page.
    var message by remember { mutableStateOf("") }
    // Whether to stop the session before the message goes in. Off each time.
    var interruptFirst by remember { mutableStateOf(false) }
    // A send is on its way, so its button says so.
    var sending by remember { mutableStateOf(false) }

    suspend fun peek() {
        try {
            pane = fleet.peek(session.name, session.hostId).text
            paneAt = System.currentTimeMillis()
        } catch (e: Exception) {
            // Keeps the last picture and says so, rather than blanking a
            // screen somebody is reading.
            result = e.message ?: "could not read the screen"
        }
    }

    /** The session as the fleet sees it now, so a Stop moves the sentence. */
    suspend fun reload() {
        try {
            fleet.status(session.name).sessions.firstOrNull { it.name == session.name }?.let { session = it }
        } catch (_: Exception) {
        }
    }

    /** One action, one place the busy flag and the answer are set. */
    fun act(nothingSaid: String = "", work: suspend (Fleet) -> Fleet.Reply) {
        scope.launch {
            busy = true
            result = try {
                work(fleet).text.said(nothingSaid)
            } catch (e: Exception) {
                e.message ?: "that did not work"
            }
            busy = false
            reload()
            onChanged()
        }
    }

    // BACK IN FRONT: the picture on this page is from before the pocket. One
    // fresh look and the short watch again, as if the page had just opened; a
    // page left open all afternoon still stops. The session's own sentence is
    // reloaded too, so a Stop or an answer from the other phone moves it. The
    // first resume is the opening, which the effect below already covers.
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var resumes by remember { mutableIntStateOf(0) }
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_RESUME) resumes++ }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(resumes) {
        if (resumes > 1) {
            reload()
            watchGeneration += 1
        }
    }

    // THE SCHEDULE, IN ONE PLACE. Cancelled when the page leaves
    // composition, restarted when the generation changes.
    LaunchedEffect(watchGeneration, session.isRunning) {
        watchEnded = false
        if (!session.isRunning) return@LaunchedEffect
        repeat(QUICK_LOOKS) { peek(); delay(QUICK_INTERVAL_MS) }
        repeat(SLOW_LOOKS) { peek(); delay(SLOW_INTERVAL_MS) }
        watchEnded = true
    }

    if (confirmingForget) {
        AlertDialog(
            onDismissRequest = { confirmingForget = false },
            title = { Text("Forget ${session.label}?") },
            // IT CAN BE UNDONE, for seven days, and this said it could not. The
            // bin keeps a forgotten session and says so.
            text = { Text("It stays in the bin for seven days, where Restore brings it back. After that its conversation and workspace are deleted.") },
            confirmButton = {
                TextButton(onClick = { confirmingForget = false; act { it.forget(session.name, session.hostId) } }) { Text("Move to bin") }
            },
            dismissButton = { TextButton(onClick = { confirmingForget = false }) { Text("Cancel") } },
        )
    }

    val prompt = session.prompt
    // Read once into a local: `session` is delegated state, so the compiler
    // cannot smart-cast its members and a null check would not carry into a
    // click.
    val rcUrl = session.rcUrl?.takeIf { it.isNotBlank() }
    // WHETHER A MESSAGE CAN BE SENT FROM HERE, which is whether the field is
    // drawn at all (C-2). The fleet's word and nothing this phone works out:
    // `maySend` is true only when the session's machine speaks 34 and the
    // session is this person's. And never while it asks something: a
    // question is answered, not typed past, and the machine would only put
    // the message in line behind it.
    val canSend = session.isRunning && prompt == null && session.maySend == true
    // Whether it is mid-turn, as far as this phone was told. Not known is
    // not working, and then nothing here says it is (C-5).
    val isWorking = session.midTurn == true && !session.isWaitingOnYou
    // Whether Send will interrupt: the switch is on, and still applies.
    val willInterrupt = interruptFirst && isWorking && session.interruptible == true
    // What is worth saying under the field, each only when it is known.
    val sendLines = buildList {
        if (taskBytes(message) > SendWords.MAX_BYTES) add(SendWords.TOO_LONG)
        if (isWorking) add(if (willInterrupt) SendWords.INTERRUPTING else SendWords.WORKING)
        SendWords.waiting(session.queuedMessages)?.let { add(it) }
    }

    /**
     * Send what is in the field. Cleared only when the fleet took it: a
     * refusal, or a send that never reached the fleet, leaves the words
     * where they are to be sent again or changed.
     */
    fun send() {
        val text = message
        val interrupt = willInterrupt
        scope.launch {
            busy = true
            sending = true
            val reply = fleet.sendMessage(session.name, text, interrupt, session.hostId)
            // NO CODE AND NOT OK IS NO ANSWER FROM THE FLEET: it was not
            // reached, and a message is never held to be sent later.
            result = if (reply.ok || reply.code != null) reply.text.said() else "${reply.text.said()} ${SendWords.KEPT}".trim()
            if (reply.ok) {
                message = ""
                interruptFirst = false
            }
            sending = false
            busy = false
            reload()
            onChanged()
        }
    }

    // Whether there is anything to reply with: the same cases as the dock
    // below, so the dock is drawn exactly when it has something in it.
    val hasDock = prompt != null || canSend || (session.isRunning && rcUrl != null) || (!session.isRunning && session.resumable)

    FullScreen(
        title = session.label,
        onDismiss = onDismiss,
        // THE PAGE, in the order it is read; the dock under it follows.
        content = {
            // THE STATE SENTENCE, FIRST AND IN THE TITLE SIZE: the answer to "what
            // is it doing" before anything else on the page. On the ground, no
            // card.
            Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                Text(
                    session.stateSentence,
                    style = Design.Style.title,
                    color = if (session.isWaitingOnYou) Design.Palette.attention.now else Design.Palette.ink.now,
                )
                if (session.label != session.name) {
                    Text(session.name, style = Design.Style.micro, fontFamily = FontFamily.Monospace, color = Design.Palette.inkDim.now)
                }
                Text(
                    listOfNotNull(
                        session.hostId?.let { "on $it" },
                        session.workspace?.let { "· $it" },
                        session.age?.let { "· $it" },
                        (session.asMember ?: session.account?.takeIf { it != "shared" })?.let { "· $it" },
                        session.contextLine?.let { "· $it" },
                    ).joinToString(" "),
                    style = Design.Style.micro,
                    color = Design.Palette.inkDim.now,
                )
                // WORKING VERSUS WAITING, AND WHAT IT COST, under the facts above
                // and in the same quiet type: they answer "how is it going" for
                // somebody who opened this page, and the list's rows stay one
                // shape. Each line is absent when the host could not say, never
                // drawn as zero.
                session.timeLine()?.let { Text(it, style = Design.Style.micro, color = Design.Palette.inkDim.now) }
                session.spentLine()?.let { Text(it, style = Design.Style.micro, color = Design.Palette.inkDim.now) }
                // WHERE ITS WORK GOES BEFORE IT STOPS, and whether the last push
                // landed. A failed one is said in words and in the error colour,
                // never in colour alone.
                session.archiveLine?.let { line ->
                    SelectionContainer {
                        Text(
                            line,
                            style = Design.Style.micro,
                            color = if (session.archiveOk == false) Design.Palette.bad.now else Design.Palette.inkDim.now,
                        )
                    }
                }
                // ITS CHECKPOINT COMMITS (protocol 35): where they go and how
                // the last one went. One that was not pushed is said in words,
                // the machine's own, and in the error colour, never in colour
                // alone.
                session.checkpointLine()?.let { line ->
                    SelectionContainer {
                        Text(
                            line,
                            style = Design.Style.micro,
                            color = if (session.checkpointOk == false) Design.Palette.bad.now else Design.Palette.inkDim.now,
                        )
                    }
                }
                // WHICH SESSION STARTED IT, for one a session started
                // (protocol 26, docs/session-trees.md). Nothing for any other.
                SessionTreesWords.startedBy(session.treeParent)?.let {
                    Text(it, style = Design.Style.micro, color = Design.Palette.inkDim.now)
                }
                // WHAT IT STARTED WITH ON THE INTERNET (docs/egress.md), and
                // which way it goes when it restarts where its machine has
                // changed since. Only where the machine says at all; a
                // session the machine's record predates is Unknown (C-5).
                // Same words as iOS (Egress.kt).
                EgressWords.sessionLine(session.egress, machineEgress)?.let {
                    Text(it, style = Design.Style.micro, color = Design.Palette.inkDim.now)
                }
                // THE SITES IT ASKED FOR, and how many a limit refused or
                // would, opening the machine's list for this session alone.
                // Only where the machine records and this person's entry is
                // there to count from; never zero for not known (C-5).
                if (session.hostId != null) {
                    EgressSites.sessionLine(machineEgress, machineSeen, session.name)?.let {
                        Text(
                            it,
                            style = Design.Style.micro,
                            color = Design.Palette.inkDim.now,
                            modifier = Modifier.heightIn(min = 48.dp).clickable(role = Role.Button) { sitesOpen = true },
                        )
                    }
                }
            }
            // THE TASK THIS SESSION IS WORK ON, and the way to it: the brief it
            // was given, whose it is, and what came back (docs/tasks.md). Drawn
            // only for a session its box says was started on one.
            val taskId = session.taskId
            if (taskId != null && onTask != null) {
                QuietButton(
                    "Task $taskId",
                    onClick = { onTask(taskId) },
                )
            }
            // THE ENGINE IT IS ON, of the ones its member names: which one, each
            // move to the next with why, and how its last turn ended
            // (docs/engines.md). Only for a session whose machine named its
            // engines. One that named none is Claude Code, as before, and gets no
            // heading: nothing is not "no engine".
            SessionEngineLines(session)

            // THE PANE IS THE BODY OF THE PAGE. A small heading with whether it
            // is live on the same line: Live while it is watched, when it was last
            // read once it is not, and the button that reads it again.
            Row(verticalAlignment = Alignment.CenterVertically) {
                PageHead("On its screen")
                Spacer(Modifier.weight(1f))
                paneAt?.let { at ->
                    val time = DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(at))
                    Text(
                        if (watchEnded) "Updated $time" else "Live",
                        style = Design.Style.label,
                        color = Design.Palette.inkDim.now,
                    )
                    if (watchEnded) TextButton(onClick = { watchGeneration += 1 }, modifier = Modifier.heightIn(min = 48.dp)) { Text("Look again") }
                }
            }
            Column(
                Modifier
                    .fillMaxWidth()
                    .background(Design.Palette.inner.now, RoundedCornerShape(Design.Radius.row))
                    .padding(Design.Space.inside),
            ) {
                val screen = pane
                when {
                    screen != null && screen.isBlank() -> Text(
                        "Nothing is on ${session.label}'s screen right now.",
                        style = Design.Style.bodySmall,
                        color = Design.Palette.inkDim.now,
                    )
                    // MONOSPACED, UNWRAPPED, SCROLLED SIDEWAYS. A pane is drawn
                    // for a terminal of 70 to 100 columns and its box-drawing
                    // borders must never reflow: a wrapped pane is not a smaller
                    // picture of the same thing, it is a different picture.
                    // softWrap = false is the whole of that rule.
                    screen != null -> Text(
                        screen,
                        style = Design.Style.label,
                        fontFamily = FontFamily.Monospace,
                        softWrap = false,
                        color = Design.Palette.ink.now,
                        modifier = Modifier.horizontalScroll(rememberScrollState()),
                    )
                    session.isRunning -> Text("Reading the screen…", style = Design.Style.bodySmall, color = Design.Palette.inkDim.now)
                    // No screen to read: the dock and the line under this say what
                    // there is to do about it, and promise nothing this one does not.
                    else -> Text("Not running.", style = Design.Style.bodySmall, color = Design.Palette.inkDim.now)
                }
            }

            // THE PAGE'S OWN ACTIONS, ON ONE LINE AND WITH NO HEADING. They were
            // a run headed Actions, with Stop first beside Files as if the two
            // weighed the same. Stop (or Forget) now stands apart at the trailing
            // end, and the rest wrap rather than clip with the type turned up.
            Row(verticalAlignment = Alignment.CenterVertically) {
                FlowRow(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
                    // THE WORKSPACE, on running and stopped sessions alike:
                    // "collect what it produced" is a thing to do after.
                    TextButton(onClick = onFiles, enabled = !busy, modifier = Modifier.heightIn(min = 48.dp)) { Text("Files") }
                    // WHAT THE SESSION IS SERVING, a dev server usually, through
                    // its own machine. Only while it runs: nothing listens in a
                    // stopped one.
                    if (session.isRunning && onOpenPort != null) {
                        TextButton(onClick = onOpenPort, enabled = !busy, modifier = Modifier.heightIn(min = 48.dp)) { Text(BrowseWords.OPEN_PORT) }
                    }
                    // What it SAID, as against what it looks like: the container's
                    // output outlives the pane.
                    TextButton(
                        onClick = {
                            act(nothingSaid = "No output yet.") {
                                it.logs(host = session.hostId, session = session.name)
                            }
                        },
                        enabled = !busy,
                        modifier = Modifier.heightIn(min = 48.dp),
                    ) { Text("Output") }
                }
                if (session.isRunning) {
                    TextButton(onClick = { act { it.stop(session.name, session.hostId) } }, enabled = !busy, modifier = Modifier.heightIn(min = 48.dp)) { Text("Stop") }
                } else {
                    TextButton(onClick = { confirmingForget = true }, enabled = !busy, modifier = Modifier.heightIn(min = 48.dp)) { Text("Forget", color = Design.Palette.bad.now) }
                }
            }

            if (result.isNotBlank()) {
                PageHead("Result")
                Text(
                    result,
                    style = Design.Style.label,
                    fontFamily = FontFamily.Monospace,
                    color = Design.Palette.ink.now,
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(Design.Palette.inner.now, RoundedCornerShape(Design.Radius.row))
                        .padding(Design.Space.inside),
                )
            }
        },
        bottomBar = {
            if (hasDock) {
                Column(Modifier.fillMaxWidth().background(Design.Palette.bg.now)) {
                    // The edge between the page and its dock, in the palette's
                    // ring colour: a separator, not a card border.
                    Box(Modifier.fillMaxWidth().height(1.dp).background(Design.Palette.ring.now))
                    // THE WAY TO REPLY, AND NOTHING ELSE. The bar sits on the
                    // bottom edge, so the navigation bar's inset is its to
                    // keep clear; the Scaffold insets only the page above it.
                    Column(
                        Modifier
                            .fillMaxWidth()
                            .navigationBarsPadding()
                            .heightIn(max = 360.dp)
                            .verticalScroll(rememberScrollState())
                            .padding(horizontal = Design.Space.groupTight, vertical = Design.Space.inside),
                        verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
                    ) {
                        if (prompt != null) {
                            // THE ASK CARD, the one thing on the page that
                            // wears a tone: the question as loud as on the
                            // list's card, its answers in the same rows as
                            // there, and Remote Control for anything they
                            // cannot say.
                            Column(
                                Modifier
                                    .fillMaxWidth()
                                    .fleetCard(radius = Design.Radius.cardSmall, ring = Design.Palette.attention.now)
                                    .padding(Design.Space.groupTight),
                                verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
                            ) {
                                if (prompt.options.isNotEmpty()) {
                                    prompt.question?.let { Text(it, style = Design.Style.title, color = Design.Palette.ink.now) }
                                    // THE SAME ROWS AS ON THE LIST'S CARD. They
                                    // were outlined buttons here, plainer than
                                    // there, on the page somebody came to in
                                    // order to decide. 48dp whatever the label.
                                    prompt.options.forEach { option ->
                                        Row(
                                            Modifier
                                                .fillMaxWidth()
                                                .clip(RoundedCornerShape(Design.Radius.row))
                                                .clickable(enabled = !busy, role = Role.Button) {
                                                    act { it.answer(session.name, option.index, prompt.id, session.hostId) }
                                                }
                                                .background(Design.Palette.inner.now)
                                                .border(1.dp, Design.Palette.ring.now, RoundedCornerShape(Design.Radius.row))
                                                .heightIn(min = 48.dp)
                                                .padding(horizontal = Design.Space.inside),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
                                        ) {
                                            // The ordinal, because an ordinal is what
                                            // is sent: the label never leaves the box.
                                            Text(
                                                "${option.index}",
                                                Modifier
                                                    .background(Design.Palette.track.now, RoundedCornerShape(Design.Radius.chip))
                                                    .padding(horizontal = Design.Space.insideTight),
                                                style = Design.Style.label,
                                                fontFamily = FontFamily.Monospace,
                                                color = Design.Palette.inkDim.now,
                                            )
                                            Text(option.label, style = Design.Style.bodySmall, color = Design.Palette.ink.now)
                                        }
                                    }
                                } else {
                                    // A QUESTION THIS APP CANNOT SHOW: a
                                    // permission dialog names a command, and
                                    // without the fleet switch its words do not
                                    // leave the machine. The one action is the
                                    // button under it, where the question can be
                                    // read and answered.
                                    Text(
                                        "It's asking something this app can't show.",
                                        style = Design.Style.bodySmall,
                                        color = Design.Palette.inkDim.now,
                                    )
                                }
                                if (rcUrl != null) {
                                    TextButton(
                                        onClick = { uriHandler.openUri(rcUrl) },
                                        modifier = Modifier.heightIn(min = 48.dp),
                                    ) { Text("Continue in Remote Control") }
                                }
                            }
                        } else if (canSend) {
                            // A MESSAGE FOR THE SESSION: a labelled field that
                            // grows to five lines, what Send will do while it
                            // works, and Send as the dock's one filled button.
                            // What became of the words is its machine's own
                            // sentence, shown where every reply on this page is.
                            OutlinedTextField(
                                value = message,
                                onValueChange = { message = it },
                                label = { Text(SendWords.FIELD) },
                                placeholder = { Text(SendWords.PLACEHOLDER) },
                                enabled = !busy,
                                minLines = 1,
                                maxLines = 5,
                                colors = fleetFieldColors(),
                                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                            )
                            // OFFERED ONLY WHERE PRESSING IT DOES SOMETHING
                            // (C-2): while it works, and only when its machine
                            // says an interrupt would stop it. The row is the
                            // control: one target, read with its words.
                            if (isWorking && session.interruptible == true) {
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .heightIn(min = 48.dp)
                                        .toggleable(value = interruptFirst, enabled = !busy, role = Role.Switch, onValueChange = { interruptFirst = it }),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(SendWords.INTERRUPT, style = Design.Style.bodySmall, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
                                    Switch(checked = interruptFirst, enabled = !busy, onCheckedChange = null)
                                }
                            }
                            sendLines.forEach { line ->
                                Text(line, style = Design.Style.label, color = Design.Palette.inkDim.now)
                            }
                            PrimaryButton(
                                if (sending) SendWords.SENDING else SendWords.SEND,
                                onClick = { send() },
                                enabled = !busy && SendWords.sendable(message),
                            )
                            // Remote Control stays, quieter: it is still where
                            // a person reads the whole conversation and answers
                            // what this app cannot show.
                            if (rcUrl != null) {
                                TextButton(
                                    onClick = { uriHandler.openUri(rcUrl) },
                                    modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                                ) { Text("Continue in Remote Control") }
                            }
                        } else if (session.isRunning && rcUrl != null) {
                            // THE ONLY WAY TO SAY ANYTHING to a session that is
                            // not asking a question the option list can carry,
                            // where this person may not send it a message.
                            PrimaryButton("Continue in Remote Control", onClick = { uriHandler.openUri(rcUrl) })
                            Text(
                                "Opens this session in Claude, where you can type to it.",
                                style = Design.Style.micro,
                                color = Design.Palette.inkDim.now,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        } else if (session.isRunning) {
                            // Running with no link to it: nothing on this phone
                            // can reply, and hasDock draws no dock.
                        } else if (session.resumable && resumeKept != null) {
                            // The reason, where the fleet would refuse the button (C-2).
                            Text(resumeKept, style = Design.Style.bodySmall, color = Design.Palette.inkDim.now)
                        } else if (session.resumable) {
                            PrimaryButton("Resume", onClick = { act { it.resume(session.name, "summary", session.hostId) } }, enabled = !busy)
                        }
                    }
                }
            }
        },
    )
}

/** A heading over a part of the page, small and quiet: the page has one subject, and these only say where in it you are. */
@Composable
private fun PageHead(text: String) {
    Text(text, style = Design.Style.label, color = Design.Palette.inkDim.now)
}

/** Ten looks three seconds apart, then nine ten seconds apart: two minutes of watching, and then a button. */
private const val QUICK_LOOKS = 10
private const val QUICK_INTERVAL_MS = 3_000L
private const val SLOW_LOOKS = 9
private const val SLOW_INTERVAL_MS = 10_000L
