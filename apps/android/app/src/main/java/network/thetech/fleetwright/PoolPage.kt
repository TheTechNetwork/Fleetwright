package network.thetech.fleetwright

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.snap
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.launch

/**
 * A pool this phone holds a token for, managed from here: its pools, hosts,
 * VMs and storage, each the same kind of row, and each a way to its page.
 * docs/manage.md, "The first slice". iOS's PoolManageView, in the same order
 * and the same words.
 *
 * WHERE IT IS. Machines → Hypervisors → the pool. That row was already the
 * pool's way in (it opened the policy), and a pool is a machine of a kind:
 * putting what is on it under the same tab, as one more page under the row
 * that names it, reads as part of Machines rather than as an app of its own.
 * Changing what the fleet may use is a row on this page now, for an admin,
 * beside what it governs.
 *
 * RECONNECT ITS SERVERS is the row under it, for an admin, and only when the
 * page has something to say it from (XoReconnect.offered): read, directly or
 * through a machine, and showing no pool at all, or missing a pool name this
 * phone kept from setup. A page that has not loaded, or a pool that shows
 * every pool it had, offers nothing to reconnect (C-2, C-5).
 *
 * RECONNECT ITS STORAGE is on a storage's own page, for an admin, when the
 * page read some of its connections as unplugged (XoReconnect.storageOffered):
 * the same reconnect, opened for storage, which plugs storage in after the
 * servers. Its row says so first, in words ("not connected on 1 of 2
 * hosts"), to everyone.
 *
 * ADD THE RECONNECT WATCHDOG is the last row, for an admin, whatever the page
 * has read: it goes in through the pool master, not through Xen Orchestra,
 * so nothing here can tell whether it is needed. The script leaves one that
 * has it as it was, though its VM is still shut down and started again, which
 * the sheet says before it asks for anything (XoWatchdogSheet).
 *
 * THE ROWS ARE THE MACHINES TAB'S ROWS (ListRow): one shape (RHYTHM 1), the
 * name, then the state word in a tone that only agrees with it and what it
 * is. None is a card: nothing in them is asking anything. What is a card is
 * what asks: the status when it has stopped or needs setting up again, the
 * routers when one is in trouble, and a router short of memory.
 *
 * THE FIRST LINE SAYS HOW CURRENT IT IS, in a row's words: Live while the
 * socket is open, Via a machine and when otherwise, and when it was last
 * updated when nothing is (PoolWatch). The why of each is in docs/manage.md,
 * not on every page.
 *
 * MOTION: a section that gains or loses a row settles to its new height on
 * the spring, and a state word that changes crossfades, which is all that
 * moves (MOTION 2). Under reduced motion the height simply changes.
 */
@Composable
internal fun PoolPage(
    settings: Settings,
    pool: XoHandoff.Held,
    admin: Boolean?,
    onChangePolicy: () -> Unit,
    onDismiss: () -> Unit,
    onReconnect: () -> Unit = {},
    /** The reconnect opened for storage, from a storage's page. Null offers no button (C-2). */
    onReconnectStorage: (() -> Unit)? = null,
    onAddWatchdog: () -> Unit = {},
    /** The policy sheet for this pool, sent as the pool stands, to rebuild a router short of memory (HypervisorSheet, `fixEdge`). No default: a button that went nowhere would be worse than none (C-2). */
    onFixEdge: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val watch = remember(pool.address) { PoolWatch(settings, pool.address, scope) }
    // The pool master's addresses from the record this phone keeps, read
    // once: empty when the record does not say, and then not a line.
    val masters = remember(pool.address) { XoHandoff.masters(settings, pool.address) }
    var showing by remember { mutableStateOf<String?>(null) }
    // The routers' own page, and Add a hypervisor again for a pool whose
    // access this phone can only get by setting it up again.
    var showingEdges by remember { mutableStateOf(false) }
    var settingUp by remember { mutableStateOf(false) }
    val reduced = Design.Motion.reduced()

    LaunchedEffect(watch) { watch.start() }
    // THE APP STOPPING IS THE SOCKET CLOSING, said as such, rather than a
    // connection the system cuts later and the screen reports as lost.
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(lifecycle, watch) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP) watch.stop()
            if (event == Lifecycle.Event.ON_START) scope.launch { watch.start() }
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            watch.stop()
        }
    }

    // THE ROUTERS, every half minute while the page is open: the machine
    // reading them does so on the same beat. Null until the fleet was asked.
    var edges by remember { mutableStateOf<Fleet.VmEdges?>(null) }
    var edgesAsked by remember { mutableStateOf(false) }
    var edgesFailed by remember { mutableStateOf(false) }
    var edgesKnown by remember { mutableStateOf(true) }
    LaunchedEffect(pool.address) {
        while (true) {
            Fleet(settings).vmEdges()
                .onSuccess { all ->
                    edgesKnown = all != null
                    edges = all?.firstOrNull { it.address == pool.address }
                    edgesFailed = false
                }
                .onFailure { edgesFailed = true }
            edgesAsked = true
            kotlinx.coroutines.delay(30_000)
        }
    }

    FullScreen(pool.address, onDismiss) {
        StatusCard(watch, masters, onSetUpAgain = if (admin == true) ({ settingUp = true }) else null)
        if (edgesAsked && edgesKnown) EdgeCard(edges, empty = if (edgesFailed) Manage.Words.edgeUnasked else Manage.Words.edgeNobody) { showingEdges = true }
        // A ROUTER SHORT OF MEMORY, said directly under the card, with the
        // one button that rebuilds it. An admin's, like the row at the foot
        // that changes the policy: it is that same sheet, sent as the pool
        // stands, and the verb refuses a member. Anybody else reads the
        // sentence and is offered nothing (C-2). Same as iOS.
        if (edgesAsked && edgesKnown) EdgeShortPrompt(edges, onFix = if (admin == true) onFixEdge else null)
        if (watch.phase == PoolWatch.Phase.Live && watch.snapshot.isEmpty) Hint(Manage.Words.seesNothing)
        for (kind in Manage.Kind.values()) {
            val rows = watch.snapshot.list(kind)
            // A heading over nothing promises what the pool does not have.
            if (rows.isNotEmpty()) {
                SectionHead(Manage.Words.heading(kind))
                // ROWS ON THE PAGE'S GROUND, one hairline between: nothing
                // here is asking anything, so nothing is a card (Rows.kt).
                Column(Modifier.animateContentSize(animationSpec = Design.Motion.settle<IntSize>(reduced) ?: snap())) {
                    rows.forEachIndexed { i, c ->
                        if (i > 0) RowHairline()
                        ComponentRow(c, watch.snapshot) { showing = c.id }
                    }
                }
            }
        }
        // AN ADMIN'S, as it was on Machines: changing the policy takes an
        // admin sign-in and the verb refuses a member.
        val seen = watch.snapshot.list(Manage.Kind.POOL).map { it.name }
        val reconnect = XoReconnect.offered(admin, watch.phase == PoolWatch.Phase.Live, seen, pool.pools)
        if (admin == true) {
            Column(Modifier.fillMaxWidth()) {
                OpenRow(Manage.Words.changePolicy) { onChangePolicy() }
                if (reconnect) {
                    RowHairline()
                    OpenRow(Manage.Words.reconnectServers) { onReconnect() }
                }
                RowHairline()
                OpenRow(Manage.Words.addWatchdog) { onAddWatchdog() }
            }
        }
    }
    showing?.let { id -> ComponentPage(watch, id, admin, onReconnectStorage, onDismiss = { showing = null }) }
    edges?.takeIf { showingEdges }?.let { e -> EdgePage(e, onDismiss = { showingEdges = false }) }
    if (settingUp) HypervisorSheet(settings, startAt = pool.address, onDismiss = { settingUp = false })
}

@Composable
private fun StatusCard(watch: PoolWatch, masters: List<String>, onSetUpAgain: (() -> Unit)?) {
    val scope = rememberCoroutineScope()
    val phase = watch.phase
    val line = when (phase) {
        PoolWatch.Phase.Live -> watch.currentLine
        PoolWatch.Phase.Connecting -> Manage.Words.connecting(watch.address)
        PoolWatch.Phase.Relaying -> Manage.Words.askingFleet(watch.address)
        is PoolWatch.Phase.Stopped -> phase.why
        PoolWatch.Phase.Idle -> watch.lookedLine
    }
    // A stop is the one state here that wants something of the person.
    val tone = if (phase is PoolWatch.Phase.Stopped) Design.Palette.attention.now else Design.Palette.ink.now
    // Only where looking again could change the answer (C-2).
    val canLookAgain = phase == PoolWatch.Phase.Idle || (phase is PoolWatch.Phase.Stopped && phase.retry)
    // A CARD ONLY WHILE IT IS ASKING: a stop, or access that only setting
    // it up again can get. Otherwise how current the page is is its first
    // line on the ground, the way a machine's page opens with its state.
    val asking = phase is PoolWatch.Phase.Stopped || (watch.needsSetup && onSetUpAgain != null)
    Column(
        if (asking) {
            Modifier.fillMaxWidth().fleetCard(radius = Design.Radius.cardSmall, ring = Design.Palette.attention.now).padding(Design.Space.groupTight)
        } else {
            Modifier.fillMaxWidth()
        },
        verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
    ) {
        AnimatedContent(
            targetState = line,
            transitionSpec = { fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change()) },
            label = "pool status",
        ) { words ->
            Text(words, style = Design.Style.body, color = tone)
        }
        if (phase is PoolWatch.Phase.Stopped) {
            Text(watch.lookedLine, style = Design.Style.label, color = Design.Palette.inkDim.now)
        } else if (watch.fromSaved) {
            // THE PAGE BELOW IS FROM LAST TIME, said with its time, so a row
            // drawn before the pool answers is never taken for now (C-5).
            watch.lookedAt?.let { at ->
                val time = java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(at))
                Text(Manage.Words.savedPage(time), style = Design.Style.label, color = Design.Palette.inkDim.now)
            }
        }
        watch.user?.let { Text(Manage.Words.limitedUser(it), style = Design.Style.label, color = Design.Palette.inkDim.now) }
        // WHERE THE POOL MASTER ANSWERS, as setup saw it, so a master that
        // stops answering on one address has its others to hand. Only when
        // the record says (C-5); offering one of them to Xen Orchestra as a
        // second server is designed and not built.
        if (masters.isNotEmpty()) {
            SelectionContainer {
                Text(Manage.Words.poolMaster(masters), style = Design.Style.label, color = Design.Palette.inkDim.now)
            }
        }
        if (canLookAgain) {
            QuietButton(Manage.Words.lookAgain, onClick = { scope.launch { watch.start() } })
        }
        // THE REMEDY AS A BUTTON (§6): access this phone can only get by
        // setting the pool up again is offered as that, to an admin, rather
        // than as an instruction inside the sentence. The page's one step.
        if (watch.needsSetup && onSetUpAgain != null) {
            PrimaryButton(Manage.Words.setUpAgain, onClick = onSetUpAgain)
        }
    }
}

/**
 * THE EDGE ROUTERS CARD, ONE FOR BOTH KINDS OF HYPERVISOR: a Xen Orchestra
 * pool's page and a Proxmox VE cluster's page show this same card in the same
 * place, second, under the card that says how current the page is. Asked for,
 * on seeing the two side by side: "Two completely dif UIs". Same as iOS
 * (EdgeRoutersCard).
 *
 * THE CARD IS THE VERDICT, AND THE PAGE IS THE REST (docs/reviews/copy-2026-11-06.md,
 * "The rule to adopt"): one word per router, its DNS beneath, and the whole
 * card the way in to EdgePage for the numbers, the log and what was refused.
 * Before any machine has read them, [empty] says what is known, never that
 * they are fine (C-5). [note] is what the hypervisor itself says of them,
 * which only Proxmox VE does; trouble is set in the attention tone.
 */
@Composable
internal fun EdgeCard(e: Fleet.VmEdges?, empty: String, note: Pair<String, Boolean>? = null, onOpen: () -> Unit) {
    val noteLine: @Composable () -> Unit = {
        note?.let { (text, trouble) ->
            Text(text, style = Design.Style.label, color = if (trouble) Design.Palette.attention.now else Design.Palette.inkDim.now)
        }
    }
    // NOTHING READ, OR NONE THERE: the heading and what is known, on the
    // page's ground. Nothing here can be opened, and nothing is asking.
    if (e == null || e.routers.isEmpty()) {
        Column(
            Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
        ) {
            Text(Manage.Words.edgeHeading, style = Design.Style.section, color = Design.Palette.ink.now, modifier = Modifier.semantics { heading() })
            noteLine()
            Text(empty, style = Design.Style.label, color = Design.Palette.inkDim.now)
        }
        return
    }
    // A CARD ONLY WHEN A ROUTER IS IN TROUBLE (docs/design-system.md, "A card
    // means something is asking"): one nobody reached, one whose way out is
    // down, or what the hypervisor says of them in the attention tone. Then
    // it wears the attention ring, and the whole card is the way in, as it
    // was. Calm routers are rows on the ground, each the way in to the same
    // page, the way a machine is on Machines.
    val trouble = note?.second == true || e.routers.any { Manage.Words.edgeStatus(it.reached, it.problem, it.gateway, it.role).second }
    if (trouble) {
        Column(
            Modifier
                .fillMaxWidth()
                .fleetCard(radius = Design.Radius.cardSmall, ring = Design.Palette.attention.now)
                .clickable(onClickLabel = "Opens the routers’ page", role = Role.Button, onClick = onOpen)
                .heightIn(min = 48.dp)
                .padding(Design.Space.groupTight),
            verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
        ) {
            Text(Manage.Words.edgeHeading, style = Design.Style.section, color = Design.Palette.ink.now, modifier = Modifier.semantics { heading() })
            Text(Manage.Words.edgeRead(e.hostId, relative(e.at).toString()), style = Design.Style.label, color = Design.Palette.inkDim.now)
            noteLine()
            e.routers.forEach { r -> RouterSummary(r) }
        }
        return
    }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
        Text(Manage.Words.edgeHeading, style = Design.Style.section, color = Design.Palette.ink.now, modifier = Modifier.semantics { heading() })
        Text(Manage.Words.edgeRead(e.hostId, relative(e.at).toString()), style = Design.Style.label, color = Design.Palette.inkDim.now)
        noteLine()
        Column(Modifier.fillMaxWidth()) {
            e.routers.forEachIndexed { i, r ->
                if (i > 0) RowHairline()
                RouterRow(r, onOpen)
            }
        }
    }
}

/**
 * A calm router as a row (Rows.kt): its name, the one word for it, and its
 * DNS after that, opening the routers' page. `+` for one that answers, `?`
 * for one nothing has asked yet; one in trouble is never drawn here, it is
 * on the card above.
 */
@Composable
private fun RouterRow(r: Fleet.VmEdges.Router, onOpen: () -> Unit) {
    val (word, _) = Manage.Words.edgeStatus(r.reached, r.problem, r.gateway, r.role)
    val unknown = r.reached == null
    ListRow(
        mark = if (unknown) "?" else "+",
        tone = if (unknown) Design.Palette.unsure.now else Design.Palette.ok.now,
        name = r.name,
        state = word,
        rest = Manage.Words.edgeDnsLine(r.reached, r.dns, r.answered, r.blocked)?.first ?: "",
        onOpen = onOpen,
    )
}

/**
 * AN EDGE ROUTER WITH LESS MEMORY THAN IT NEEDS, ON EITHER KIND OF
 * HYPERVISOR: its own card directly under the Edge routers card, because that
 * card is one tap through to the routers' page and a button inside it would
 * be a tap inside a tap. Asked for, once a router with 2 GiB had crashed in
 * use: "prompt users to one click fix". Same as iOS (EdgeShortPrompt).
 *
 * ONE SENTENCE PER SHORT ROUTER, in the attention tone the card sets trouble
 * in, and the card wears that tone's ring: it is the one card on the page
 * asking for something (docs/design-system.md, "One card at a time wears a
 * tone"). The sentence names the router and both sizes, so it reads the same
 * with the colour gone. Nothing is drawn while no router is short, and a
 * router whose memory was not read is not short (C-5).
 *
 * THEN ONE BUTTON, AND WHAT IT COSTS UNDER IT, only where pressing it can
 * work ([onFix] is null elsewhere, C-2): the page that draws this says who
 * that is and where the button goes.
 */
@Composable
internal fun EdgeShortPrompt(e: Fleet.VmEdges?, onFix: (() -> Unit)?) {
    val short = e?.routers?.filter { it.short } ?: emptyList()
    if (short.isEmpty()) return
    Column(
        Modifier
            .fillMaxWidth()
            .fleetCard(radius = Design.Radius.cardSmall, ring = Design.Palette.attention.now.copy(alpha = 0.55f))
            .padding(Design.Space.groupTight),
        verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
    ) {
        short.forEach { r ->
            val memory = r.memory
            val needs = r.needs
            if (memory != null && needs != null) Text(Manage.Words.edgeShort(r.name, memory, needs), style = Design.Style.body, color = Design.Palette.attention.now)
        }
        // ONE BUTTON FOR A PAIR TOO: one Apply rebuilds whichever of the two
        // is short, so it is named for the larger of what they need.
        val needs = short.mapNotNull { it.needs }.maxOrNull()
        if (onFix != null && needs != null) {
            // Quiet: the card's ring already brings it forward, and the
            // pool's page may be offering its one filled step above it.
            QuietButton(Manage.Words.edgeFix(needs), onClick = onFix)
            Text(HypervisorWords.MAKE_EDGE_AGAIN_FOOTER, style = Design.Style.label, color = Design.Palette.inkDim.now)
        }
    }
}

/** One router on the card: its name, the one word for it on the right, and its DNS under that. What is wrong is the one thing in the attention tone, and the word carries it without the colour. */
@Composable
private fun RouterSummary(r: Fleet.VmEdges.Router) {
    val (word, trouble) = Manage.Words.edgeStatus(r.reached, r.problem, r.gateway, r.role)
    Column(Modifier.semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(r.name, style = Design.Style.bodyStrong, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
            AnimatedContent(
                targetState = word,
                transitionSpec = { fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change()) },
                label = "router status",
            ) { w ->
                Text(w, style = Design.Style.label, color = if (trouble) Design.Palette.attention.now else Design.Palette.ink.now)
            }
        }
        Manage.Words.edgeDnsLine(r.reached, r.dns, r.answered, r.blocked)?.let { (dns, bad) ->
            Text(dns, style = Design.Style.label, color = if (bad) Design.Palette.attention.now else Design.Palette.inkDim.now)
        }
    }
}

/** The routers' own page: everything the machine read of them, which the card says in one word per router. The only place the numbers are, so the card stays a verdict. */
@Composable
internal fun EdgePage(e: Fleet.VmEdges, onDismiss: () -> Unit) {
    FullScreen(Manage.Words.edgeHeading, onDismiss) {
        EdgeReport(e)
    }
}

/** What the machine read: when, each router in full, and what they logged lately. */
@Composable
private fun EdgeReport(e: Fleet.VmEdges) {
    Column(verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
        Text(Manage.Words.edgeRead(e.hostId, relative(e.at).toString()), style = Design.Style.label, color = Design.Palette.inkDim.now)
        if (e.listening == false) Text(Manage.Words.edgeNotListening, style = Design.Style.label, color = Design.Palette.attention.now)
        // Each router on the ground with a hairline between: this page is
        // the numbers, and nothing on it is asking.
        e.routers.forEachIndexed { i, r ->
            if (i > 0) RowHairline()
            Column(Modifier.fillMaxWidth().padding(vertical = Design.Space.insideTight)) {
                RouterRows(r)
            }
        }
        if (e.events.isNotEmpty()) {
            Column(
                Modifier.fillMaxWidth().padding(top = Design.Space.insideTight),
                verticalArrangement = Arrangement.spacedBy(Design.Space.hair),
            ) {
                Text(Manage.Words.edgeEvents, style = Design.Style.section, color = Design.Palette.ink.now, modifier = Modifier.semantics { heading() })
                // Newest first, eight of them: what changed last is read first.
                val fmt = java.text.DateFormat.getTimeInstance(java.text.DateFormat.MEDIUM)
                e.events.takeLast(8).reversed().forEach { ev ->
                    Text(
                        "${fmt.format(java.util.Date(ev.at))}  ${ev.router}  ${ev.text}",
                        style = Design.Style.label,
                        fontFamily = FontFamily.Monospace,
                        color = if (ev.kind == "carp") Design.Palette.ink.now else Design.Palette.inkDim.now,
                    )
                }
            }
        }
    }
}

/** One router: its name, then each thing known of it. What is wrong is the one thing in the attention tone. */
@Composable
private fun RouterRows(r: Fleet.VmEdges.Router) {
    Column(Modifier.semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
        Text(r.name, style = Design.Style.bodyStrong, color = Design.Palette.ink.now)
        // SHORT OF MEMORY FIRST, whatever else was read of it: it is why a
        // router that answers now may not later.
        val memory = r.memory
        val needs = r.needs
        if (r.short && memory != null && needs != null) Text(Manage.Words.edgeShort(r.name, memory, needs), style = Design.Style.label, color = Design.Palette.attention.now)
        val problem = r.problem
        // THE VERDICT ON THE ROW, THE SENTENCE UNDER DETAILS. Not reached is the word in the attention tone; not asked is Unknown, never a sentence
        // naming what did not answer (docs/design-system.md, Words, §7). The machine's own words on why open beneath, for whoever is troubleshooting.
        when {
            r.reached == false && problem != null -> {
                Text(Manage.Words.edgeUnreached, style = Design.Style.label, color = Design.Palette.attention.now)
                Details(problem)
            }
            r.reached == null && problem != null -> {
                Text(Manage.Words.edgeUnknown, style = Design.Style.label, color = Design.Palette.inkDim.now)
                Details(problem)
            }
            else -> {
                Manage.Words.edgeRole(r.role)?.let { Text(it, style = Design.Style.label, color = Design.Palette.ink.now) }
                // The way out first: it is what the machines behind the router have or have not, and the one line read when something is wrong. Names, leases and the log follow, in that order.
                Text(Manage.Words.edgeWayOut(r.gateway, r.delay, r.loss), style = Design.Style.label, color = if (r.gateway == false) Design.Palette.attention.now else Design.Palette.ink.now)
                // Names by count where the router keeps one (edge-router.js, MEASURED): what it answered and what the lists refused; the flag alone before that, and not answering is still the news.
                val answered = r.answered
                if (r.dns != false && answered != null) {
                    Text(Manage.Words.edgeNames(answered, r.blocked ?: 0, r.since?.let { relative(it).toString() }), style = Design.Style.label, color = Design.Palette.ink.now)
                } else {
                    Text(Manage.Words.edgeDns(r.dns), style = Design.Style.label, color = if (r.dns == false) Design.Palette.attention.now else Design.Palette.ink.now)
                }
                r.topBlocked?.takeIf { it.isNotEmpty() }?.let { Text(Manage.Words.edgeRefused(it), style = Design.Style.micro, color = Design.Palette.inkDim.now) }
                // Always, null included: a count not read is Unknown, and a line that vanished read as nothing to say (C-5).
                Text(Manage.Words.edgeLeases(r.leases), style = Design.Style.label, color = Design.Palette.inkDim.now)
            }
        }
        Text(Manage.Words.edgeHeard(r.heardAt?.let { relative(it).toString() }), style = Design.Style.micro, color = Design.Palette.inkDim.now)
    }
}

/**
 * One component, as every row on this page is: the same shape whatever it is,
 * and the one Machines and Sessions use (ListRow, Rows.kt). A VM or a host
 * leads with its state word, which crossfades when it changes, and says what
 * it is after it; a pool or a storage has no state, so what it is leads and
 * its numbers follow. The rest of the numbers are on its page.
 *
 * The marks are the console's: `+` running, `=` stopped, suspended or
 * paused, `!` in maintenance mode (somebody chose it and should not forget),
 * `?` not known. A pool or a storage, which has no state to mark, gets `.`
 * in the dim tone.
 *
 * A STORAGE NOT CONNECTED ON SOME OF ITS HOSTS has a state after all: the
 * words say how many ("not connected on 1 of 2 hosts"), lead the row as a
 * host's state does, and are set in the attention tone with `!`, so the row
 * reads the same with the colour gone. One whose connections are all plugged
 * in, or could not be read, is the row it always was (C-5).
 */
@Composable
private fun ComponentRow(c: Manage.Component, s: Manage.Snapshot, onClick: () -> Unit) {
    val word = Manage.stateWords(c)
    val unplugged = Manage.storageWords(c, s)
    val (mark, tone) = when {
        unplugged != null -> "!" to Design.Palette.attention.now
        word == null -> "." to Design.Palette.inkDim.now
        c.state == Manage.State.RUNNING -> "+" to manageTone(c.state)
        c.state == Manage.State.MAINTENANCE -> "!" to manageTone(c.state)
        c.state == null -> "?" to manageTone(c.state)
        else -> "=" to manageTone(c.state)
    }
    ListRow(
        mark = mark,
        tone = tone,
        name = c.name,
        state = word ?: unplugged ?: Manage.what(c, s),
        rest = if (word != null || unplugged != null) Manage.what(c, s) else Manage.numbers(c, s),
        onOpen = onClick,
    )
}

/**
 * The tone a state word is set in. It agrees with the word and never carries
 * it: running is well, maintenance mode is something somebody chose and
 * should not forget, stopped is quiet, and not knowing is its own colour. Not
 * `idle` for stopped: as text on a card it does not clear AA.
 */
@Composable
internal fun manageTone(state: Manage.State?): Color = when (state) {
    Manage.State.RUNNING -> Design.Palette.ok.now
    Manage.State.MAINTENANCE -> Design.Palette.attention.now
    null -> Design.Palette.unsure.now
    Manage.State.STOPPED, Manage.State.SUSPENDED, Manage.State.PAUSED -> Design.Palette.inkDim.now
}

/** What is waiting on a yes. */
private class Asking(val title: String, val name: String, val button: String, val run: Run)

private sealed interface Run {
    class Act(val action: Manage.Action) : Run
    class Resize(val cpus: Int, val memoryGib: Int) : Run
    class Grow(val disk: Manage.Disk, val toGib: Int) : Run
}

/**
 * One component's page: what it is, how it is, and what it can do, in that
 * order, the same three parts every row has. What it can do is what the
 * server lists (C-2), in the order Manage.offered gives, and each is
 * confirmed by what it costs to undo: one tap, a question naming what it
 * interrupts, or the name typed back.
 *
 * A storage with a connection unplugged says so as its state, and offers an
 * admin Reconnect its storage, a quiet button like every action here: it is
 * the reconnect a pool's servers get, opened for storage, through one of the
 * person's machines with the admin sign-in rather than through this page's
 * token, which cannot plug anything in.
 */
@Composable
private fun ComponentPage(watch: PoolWatch, id: String, admin: Boolean?, onReconnectStorage: (() -> Unit)?, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf("") }
    var failed by remember { mutableStateOf(false) }
    var asking by remember { mutableStateOf<Asking?>(null) }
    var typing by remember { mutableStateOf<Asking?>(null) }
    var cpus by remember(id) { mutableStateOf(1) }
    var memoryGib by remember(id) { mutableStateOf(1) }
    var sized by remember(id) { mutableStateOf(false) }
    // What each disk is to grow to, by its id, once a person has moved it.
    val growTo = remember(id) { mutableStateMapOf<String, Int>() }
    var console by remember(id) { mutableStateOf(false) }
    val c = watch.snapshot.components[id]
    val reduced = Design.Motion.reduced()

    if (console && c != null) {
        ConsolePage(watch.settings, watch.address, c.id, c.name, away = watch.via != null) { console = false }
        return
    }

    // The size controls start from what the VM has, once.
    LaunchedEffect(id, c != null) {
        if (!sized && c != null) {
            c.cpus?.let { cpus = maxOf(1, it) }
            c.memory?.let { memoryGib = maxOf(1, Math.round(it.toDouble() / Manage.GIB).toInt()) }
            sized = true
        }
    }

    fun perform(run: Run) {
        val now = watch.snapshot.components[id] ?: return
        scope.launch {
            busy = true
            message = ""
            val (ok, text) = when (run) {
                is Run.Act -> watch.run(run.action.method, Manage.params(run.action, now, System.currentTimeMillis()), Manage.done(run.action, now))
                is Run.Resize -> watch.run("vm.set", Manage.resizeParams(now, run.cpus, run.memoryGib), Manage.resized(now, run.cpus, run.memoryGib))
                is Run.Grow -> {
                    val method = Manage.growMethod(now, watch.methods)
                    if (method == null) false to Manage.Words.nothingOffered
                    else watch.run(method, Manage.growParams(run.disk, run.toGib), Manage.grown(run.disk, run.toGib))
                }
            }
            failed = !ok
            message = text
            busy = false
        }
    }

    /** One tap, a question, or the name typed back, by what it costs. */
    fun tap(a: Manage.Action, on: Manage.Component) {
        when (val ask = Manage.confirmation(a, on, watch.snapshot)) {
            Manage.Confirmation.None -> perform(Run.Act(a))
            is Manage.Confirmation.Ask -> asking = Asking(ask.title, on.name, ask.button, Run.Act(a))
            is Manage.Confirmation.TypeName -> typing = Asking(ask.title, ask.name, ask.button, Run.Act(a))
        }
    }

    FullScreen(c?.name ?: "", onDismiss) {
        if (c == null) {
            Hint(Manage.Words.gone)
            return@FullScreen
        }
        val s = watch.snapshot

        // A PAGE OF ONE THING: its facts as rows on the ground, label and
        // value, a hairline between, then what it can do as quiet buttons.
        SectionHead(Manage.Words.whatItIs)
        Column(Modifier.fillMaxWidth()) {
            Fact("Kind", Manage.Words.kindTitle(c.kind))
            RowHairline()
            Fact("Where", Manage.what(c, s))
            if (c.kind == Manage.Kind.VM || c.kind == Manage.Kind.HOST) {
                RowHairline()
                Fact("Address", c.address ?: "Unknown")
            }
        }

        SectionHead(Manage.Words.howItIs)
        // A state that comes or goes while the page is open (a storage
        // plugged in again) settles to the new height (MOTION 2).
        Column(Modifier.fillMaxWidth().animateContentSize(animationSpec = Design.Motion.settle<IntSize>(reduced) ?: snap())) {
            Manage.stateWords(c)?.let {
                Fact("State", it, manageTone(c.state))
                RowHairline()
            }
            Manage.storageWords(c, s)?.let {
                Fact("State", it, Design.Palette.attention.now)
                RowHairline()
            }
            Text(
                Manage.numbers(c, s),
                style = Design.Style.label,
                color = Design.Palette.ink.now,
                modifier = Modifier.heightIn(min = 48.dp).padding(vertical = Design.Space.inside),
            )
            if (c.kind == Manage.Kind.VM) s.attachedDisks(c.id).forEach { d ->
                RowHairline()
                Fact(d.name, Manage.diskLine(d, s))
            }
        }

        // THE CONSOLE, for a running VM. Read through one of your machines,
        // it opens through one too (ConsoleTunnel), the TLS still this phone's.
        if (c.kind == Manage.Kind.VM && c.state == Manage.State.RUNNING && !c.holder && watch.phase == PoolWatch.Phase.Live) {
            OpenRow(Manage.Words.console) { console = true }
        }

        SectionHead(Manage.Words.whatItCanDo)
        val methods = watch.methods
        val offered = Manage.offered(c, methods)
        val resize = Manage.canResize(c, methods)
        val needsStopped = Manage.resizeNeedsStopped(c, methods)
        val grow = Manage.growMethod(c, methods)
        val disks = if (grow == null) emptyList() else s.attachedDisks(c.id).filter { it.size != null }
        val storageAsk = XoReconnect.storageOffered(admin, watch.phase == PoolWatch.Phase.Live, Manage.storageWords(c, s) != null)
        when {
            watch.phase != PoolWatch.Phase.Live -> Hint(Manage.Words.notConnected)
            c.holder -> Hint(Manage.Words.holder(c.name))
            // A storage has no actions of its own here: this is its one,
            // whatever this Xen Orchestra lists, because it is not sent on
            // this page's token.
            storageAsk && onReconnectStorage != null -> QuietButton(Manage.Words.reconnectStorage, onClick = onReconnectStorage)
            methods == null -> Hint(Manage.Words.methodsUnknown)
            offered.isEmpty() && !resize && !needsStopped && disks.isEmpty() -> Hint(Manage.Words.nothingOffered)
            else -> {
                offered.forEach { a ->
                    QuietButton(
                        a.label,
                        onClick = { tap(a, c) },
                        enabled = !busy,
                        destructive = a.cost == Manage.Cost.DESTRUCTIVE,
                    )
                }
                if (resize) {
                    // One tap: a size can be set back.
                    Counter("$cpus vCPU${if (cpus == 1) "" else "s"}", !busy, cpus > 1, cpus < 64, { cpus-- }, { cpus++ })
                    Counter("$memoryGib GiB of memory", !busy, memoryGib > 1, memoryGib < 512, { memoryGib-- }, { memoryGib++ })
                    QuietButton(
                        Manage.Words.resizeButton(cpus, memoryGib),
                        onClick = { perform(Run.Resize(cpus, memoryGib)) },
                        enabled = !busy && !(cpus == c.cpus && memoryGib.toLong() * Manage.GIB == c.memory),
                    )
                } else if (needsStopped) {
                    Hint(Manage.Words.tuneNeedsStopped)
                }
                // A disk is never shrunk here, so each starts one GiB above itself.
                disks.forEach { d ->
                    val least = (((d.size ?: 0L) + Manage.GIB - 1) / Manage.GIB).toInt() + 1
                    val to = maxOf(growTo[d.id] ?: least, least)
                    Counter("${d.name}: $to GiB", !busy, to > least, to < 16_384, { growTo[d.id] = to - 1 }, { growTo[d.id] = to + 1 })
                    QuietButton(
                        Manage.Words.growButton(d.name, to),
                        onClick = {
                            val ask = Manage.growConfirmation(d, to)
                            if (ask is Manage.Confirmation.Ask) asking = Asking(ask.title, d.name, ask.button, Run.Grow(d, to))
                        },
                        enabled = !busy,
                    )
                }
            }
        }
        if (message.isNotBlank()) Hint(message, if (failed) Design.Palette.bad.now else Design.Palette.ink.now)
    }

    asking?.let { ask ->
        AlertDialog(
            onDismissRequest = { asking = null },
            title = { Text(ask.title) },
            confirmButton = {
                QuietButton(ask.button, onClick = { asking = null; perform(ask.run) })
            },
            dismissButton = { QuietButton("Cancel", onClick = { asking = null }) },
        )
    }
    typing?.let { ask -> TypedConfirm(ask, onConfirm = { perform(ask.run) }, onDismiss = { typing = null }) }
}

/**
 * A destructive action, asked as its name typed back: forcing a VM off or to
 * restart, or deleting one. In a list of many VMs the wrong one is the mistake
 * worth preventing, and typing the name is what makes it impossible. The
 * button stays off until the name matches.
 *
 * A PAGE, NOT A DIALOG: it has a field, and a dialog's field sat under the
 * keyboard (Screens.kt, FullScreen). The question one tap answers stays a
 * dialog above.
 */
@Composable
private fun TypedConfirm(ask: Asking, onConfirm: () -> Unit, onDismiss: () -> Unit) {
    var typed by remember(ask) { mutableStateOf("") }
    val matches = typed.trim() == ask.name
    FullScreen(title = ask.title, onDismiss = onDismiss) {
        OutlinedTextField(
            value = typed,
            onValueChange = { typed = it },
            singleLine = true,
            label = { Text(Manage.Words.typePrompt(ask.name)) },
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
            QuietButton(ask.button, onClick = { onDismiss(); onConfirm() }, enabled = matches, destructive = true)
            QuietButton("Cancel", onClick = onDismiss)
        }
    }
}

@Composable
private fun Fact(label: String, value: String, tone: Color = Design.Palette.ink.now) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(label, style = Design.Style.label, color = Design.Palette.inkDim.now, modifier = Modifier.weight(1f))
        Text(value, style = Design.Style.label, color = tone, textAlign = TextAlign.End, modifier = Modifier.weight(2f))
    }
}

/** A number with a less and a more, each 48dp. */
@Composable
private fun Counter(label: String, enabled: Boolean, canLess: Boolean, canMore: Boolean, onLess: () -> Unit, onMore: () -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(label, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
        QuietButton("−", onClick = onLess, enabled = enabled && canLess, modifier = Modifier.semantics { contentDescription = "Less" })
        QuietButton("+", onClick = onMore, enabled = enabled && canMore, modifier = Modifier.semantics { contentDescription = "More" })
    }
}
