package network.thetech.fleetwright

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.InputChip
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

/**
 * The Machines tab: every machine in the fleet, and a way to add one.
 *
 * WHAT THIS SCREEN IS FOR. Somebody opens it because a machine might be
 * unwell, often at night, often from a notification. On this phone that meant
 * Settings, a panel in place of the session list, scrolled past the build
 * number, the coordinator URL, Siri, People and You to a card carrying six
 * buttons, channel chips and an inline reboot form, with the same machines
 * listed again under Hosts and again under the vault's Boxes. Now the list is
 * the whole screen and everything you can do about a machine is on its page.
 *
 * A MACHINE THAT NEEDS A LOOK IS A CARD; A HEALTHY ONE IS A ROW. Every machine
 * was the same card, so three healthy machines sat above the one that wanted
 * something. Now a card means a machine wants a look (needsALook) or cannot be
 * heard from (revoked, not reporting), and every healthy reporting machine and
 * every pool machine is a row (ListRow, Rows.kt), the same shape as a calm
 * session. Cards and rows are facts only (RHYTHM 1).
 *
 * @param opening a machine somebody asked to see from elsewhere: a
 *   notification about it, or the reassurance line naming it.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MachinesScreen(
    settings: Settings,
    admin: Boolean?,
    /** Keyed on, so switching view re-asks the fleet as the other person. */
    viewAsMember: Boolean,
    opening: String?,
    onOpened: () -> Unit,
    modifier: Modifier = Modifier,
    /** A hypervisor setup a notification was tapped for: its progress, by job. */
    resumingSetup: String? = null,
    onResumed: () -> Unit = {},
    /** A pool's notification, tapped: its page, or the reconnect from its button (PoolNotice). */
    poolTap: PoolTap? = null,
    onPoolTapped: () -> Unit = {},
) {
    val scope = rememberCoroutineScope()
    val reduced = Design.Motion.reduced()
    var fleetHosts by remember { mutableStateOf(listOf<Fleet.FleetHost>()) }
    var hosts by remember { mutableStateOf(listOf<Fleet.Host>()) }
    // The machines made on your pools, as the boxes holding them last saw.
    var poolMachines by remember { mutableStateOf(listOf<Fleet.VmMachine>()) }
    var showingPoolMachine by remember { mutableStateOf<String?>(null) }
    // The images a machine can come from, for keeping some ready.
    var poolImages by remember { mutableStateOf(listOf<Fleet.VmImage>()) }
    var keepingReady by remember { mutableStateOf(false) }
    // The pools' own machines waiting on you (HolderAskingCard).
    var waitingHolders by remember { mutableStateOf(listOf<HolderJoin.Waiting>()) }
    // HAS THE FIRST ANSWER ARRIVED? "No machines yet" before the fleet has
    // replied is a confident statement about a question nobody has asked.
    var loaded by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    var showing by remember { mutableStateOf<String?>(null) }
    var adding by remember { mutableStateOf(false) }
    // SAVEABLE, because a setup takes minutes and a phone turns: a rotation
    // that forgot these would close the progress on a job still running.
    var addingHypervisor by rememberSaveable { mutableStateOf(false) }
    var addingProxmox by rememberSaveable { mutableStateOf(false) }
    // THE ONE HYPERVISORS PAGE (HypervisorsScreen): every pool and cluster,
    // and the one way to add another.
    var listingHypervisors by rememberSaveable { mutableStateOf(false) }
    // Where Add a hypervisor found what it found, for the setup it opens.
    var hypervisorAt by rememberSaveable { mutableStateOf<String?>(null) }
    var proxmoxAt by rememberSaveable { mutableStateOf("") }
    // Opened from a cluster's page to turn its datacenter firewall on.
    var proxmoxFirewall by rememberSaveable { mutableStateOf(false) }
    /** The setup opened from a cluster's page to make its own machine: "make", "again", or "" for neither. */
    var proxmoxOwn by rememberSaveable { mutableStateOf("") }
    /** The setup opened from a cluster's page for its edge router: "make", "again", "again-block", or "" for neither. */
    var proxmoxEdge by rememberSaveable { mutableStateOf("") }
    var hypervisorJob by rememberSaveable { mutableStateOf<String?>(null) }
    // A pool whose policy is being changed, by address. Saveable for the same
    // reason; the job itself starts over after a rotation (HypervisorSheet).
    var policyFor by rememberSaveable { mutableStateOf<String?>(null) }
    // The pool whose own machine is to be made again, from that machine's
    // page: the policy sheet for it, opened with the switch on.
    var againFor by rememberSaveable { mutableStateOf<String?>(null) }
    // The pool whose edge router is to be rebuilt with the memory it needs,
    // from the pool's page: the policy sheet for it, sent as the pool stands.
    var fixEdgeFor by rememberSaveable { mutableStateOf<String?>(null) }
    // A pool whose page is open, by address (PoolPage, docs/manage.md).
    // Saveable for the same reason; its connection opens again after a turn.
    var managing by rememberSaveable { mutableStateOf<String?>(null) }
    // A pool whose servers are being reconnected, by address, and the
    // machine to try first: the one a push named. Saveable for the same
    // reason; the job itself starts over after a rotation (HypervisorSheet).
    var reconnectFor by rememberSaveable { mutableStateOf<String?>(null) }
    var reconnectVia by rememberSaveable { mutableStateOf<String?>(null) }
    // Whether that reconnect is for storage: from a storage's page, or a
    // storage-lost push's Reconnect (HypervisorSheet, `storage`).
    var reconnectStorage by rememberSaveable { mutableStateOf(false) }
    // A pool whose Xen Orchestra is having the reconnect watchdog added, by
    // the address it answers on. Saveable for the same reason.
    var watchdogFor by rememberSaveable { mutableStateOf<String?>(null) }
    // THE POOLS THIS PHONE KEEPS A TOKEN FOR, read again whenever a sheet that
    // could have added one closes. On this phone and nowhere else, so this is
    // the one place that can list them.
    val held = remember(addingHypervisor, policyFor, managing, reconnectFor) { XoHandoff.held(settings) }

    LaunchedEffect(resumingSetup) {
        if (resumingSetup != null) {
            hypervisorJob = resumingSetup
            addingHypervisor = true
            onResumed()
        }
    }

    // RECONNECT, TAPPED: straight to the reconnect, which opens the kept
    // sign-in behind a fingerprint or face. A body tap opens the pool's page,
    // when this phone holds the pool; one it does not hold has no page here,
    // and Machines is where the tap lands.
    LaunchedEffect(poolTap) {
        val tap = poolTap ?: return@LaunchedEffect
        if (tap.reconnect) {
            reconnectVia = tap.hostId
            reconnectFor = tap.address
            reconnectStorage = tap.storage
        } else if (held.any { it.address == tap.address }) {
            managing = tap.address
        }
        onPoolTapped()
    }

    suspend fun loadHosts() {
        if (!settings.configured) return
        // TWO ANSWERS, ONE WAIT. Enrolled is the membership (keys,
        // revocation); reporting is what each machine is saying now.
        coroutineScope {
            val reporting = async { runCatching { Fleet(settings).fleetHosts() } }
            val members = async { runCatching { Fleet(settings).enrolledHosts() } }
            val onPools = async { Fleet(settings).vmMachines() }
            val images = async { Fleet(settings).vmImages() }
            val asking = async { Fleet(settings).holders() }
            // A FAILED REQUEST IS NOT AN EMPTY FLEET: keep what was there.
            reporting.await().onSuccess { fleetHosts = it }
            members.await().onSuccess { hosts = it }
            onPools.await().onSuccess { poolMachines = it }
            images.await().onSuccess { poolImages = it }
            asking.await().onSuccess { waitingHolders = it }
        }
        loaded = true
    }

    LaunchedEffect(settings.configured, viewAsMember) { loadHosts() }
    // Push the page asked for, once this list knows the machine.
    LaunchedEffect(opening, loaded, fleetHosts, hosts) {
        val wanted = opening ?: return@LaunchedEffect
        if (fleetHosts.any { it.hostId == wanted } || hosts.any { it.hostId == wanted }) {
            showing = wanted
            onOpened()
        } else if (loaded) {
            onOpened()
        }
    }

    showing?.let { id ->
        MachinePage(
            settings = settings,
            hostId = id,
            reporting = fleetHosts.firstOrNull { it.hostId == id },
            member = hosts.firstOrNull { it.hostId == id },
            admin = admin,
            holdsHere = fleetHosts.firstOrNull { it.hostId == id }?.holds?.let { a -> held.any { it.address == a } } == true,
            onMakeAgain = { againFor = it },
            onMakeProxmoxAgain = { node -> showing = null; proxmoxAt = node; proxmoxFirewall = false; proxmoxEdge = ""; proxmoxOwn = "again"; addingProxmox = true },
            onDismiss = { showing = null },
            onChanged = { scope.launch { loadHosts() } },
        )
    }
    againFor?.let { pool ->
        key("again/$pool") {
            HypervisorSheet(settings, policyFor = pool, makeHolderAgain = true, onDismiss = { againFor = null })
        }
    }
    showingPoolMachine?.let { name ->
        VmMachinePage(settings, name, onDismiss = { showingPoolMachine = null; scope.launch { loadHosts() } })
    }
    if (keepingReady) VmStandbyScreen(settings, poolImages, onDismiss = { keepingReady = false; scope.launch { loadHosts() } })
    if (adding) AddMachineSheet(settings, onDismiss = { adding = false })
    if (listingHypervisors) {
        // EACH WAY OUT CLOSES THE LIST FIRST, so what it opens is the one
        // page on top, and Back from it lands on Machines.
        HypervisorsScreen(
            settings,
            held = held,
            onOpenPool = { listingHypervisors = false; managing = it },
            onAddXo = { listingHypervisors = false; hypervisorJob = null; hypervisorAt = it; addingHypervisor = true },
            onAddProxmox = { listingHypervisors = false; proxmoxAt = it; proxmoxFirewall = false; proxmoxOwn = ""; addingProxmox = true },
            onTurnOnFirewall = { listingHypervisors = false; proxmoxAt = it; proxmoxFirewall = true; proxmoxOwn = ""; addingProxmox = true },
            onMakeOwn = { node, again -> listingHypervisors = false; proxmoxAt = node; proxmoxFirewall = false; proxmoxEdge = ""; proxmoxOwn = if (again) "again" else "make"; addingProxmox = true },
            onMakeEdge = { node, again, blocks, pair -> listingHypervisors = false; proxmoxAt = node; proxmoxFirewall = false; proxmoxOwn = ""; proxmoxEdge = if (!again) "make" else listOfNotNull("again", if (blocks) "block" else null, if (pair) "pair" else null).joinToString("-"); addingProxmox = true },
            onDismiss = { listingHypervisors = false },
        )
    }
    if (addingProxmox) {
        ProxmoxSheet(
            settings,
            startNode = proxmoxAt,
            // LAID OVER THE REMEMBERED OPTIONS (ProxmoxOptions.over): the
            // false beside a make is what says the machine was asked for.
            startOptions = when {
                proxmoxFirewall -> ProxmoxOptions(firewall = true)
                proxmoxOwn == "again" -> ProxmoxOptions(holder = true, holderAgain = true)
                proxmoxOwn == "make" -> ProxmoxOptions(holder = true, holderAgain = false)
                proxmoxEdge == "make" -> ProxmoxOptions(edge = true, edgeAgain = false)
                // MADE AGAIN AS IT IS: dropping or not, one or two of them.
                proxmoxEdge.startsWith("again") -> proxmoxEdge.split("-").let { p -> ProxmoxOptions(edge = true, edgeBlock = "block" in p, edgePair = "pair" in p, edgeAgain = true) }
                else -> null
            },
            onDismiss = { addingProxmox = false; proxmoxAt = ""; proxmoxFirewall = false; proxmoxOwn = ""; proxmoxEdge = "" },
        )
    }
    if (addingHypervisor) {
        // KEYED ON THE JOB: a second notification, tapped while the sheet is
        // already open on another job, retargets it rather than leaving the
        // first job's state in a sheet whose argument quietly changed.
        key(hypervisorJob) {
            HypervisorSheet(settings, resumeJob = hypervisorJob, startAt = hypervisorAt.takeIf { hypervisorJob == null }, onDismiss = { addingHypervisor = false; hypervisorJob = null; hypervisorAt = null })
        }
    }
    managing?.let { address ->
        held.firstOrNull { it.address == address }?.let { pool ->
            key(address) {
                PoolPage(settings, pool, admin, onChangePolicy = { policyFor = address }, onDismiss = { managing = null }, onReconnect = { reconnectVia = null; reconnectStorage = false; reconnectFor = address }, onReconnectStorage = { reconnectVia = null; reconnectStorage = true; reconnectFor = address }, onAddWatchdog = { watchdogFor = address }, onFixEdge = { fixEdgeFor = address })
            }
        }
    }
    policyFor?.let { pool ->
        key(pool) {
            HypervisorSheet(settings, policyFor = pool, onDismiss = { policyFor = null })
        }
    }
    fixEdgeFor?.let { pool ->
        key("fix-edge/$pool") {
            HypervisorSheet(settings, policyFor = pool, fixEdge = true, onDismiss = { fixEdgeFor = null })
        }
    }
    reconnectFor?.let { pool ->
        key(pool, reconnectVia, reconnectStorage) {
            HypervisorSheet(settings, reconnectFor = pool, via = reconnectVia, storage = reconnectStorage, onDismiss = { reconnectFor = null; reconnectVia = null; reconnectStorage = false })
        }
    }
    watchdogFor?.let { pool ->
        key(pool) {
            XoWatchdogSheet(
                settings,
                xoAddress = pool,
                startPoolMaster = XoHandoff.poolMaster(settings, pool),
                readMasters = XoHandoff.masters(settings, pool),
                onDismiss = { watchdogFor = null },
            )
        }
    }

    // Enrolled, and not saying anything: membership with no report.
    val silent = hosts.filter { h -> fleetHosts.none { it.hostId == h.hostId } }

    PullToRefreshBox(
        isRefreshing = refreshing,
        onRefresh = {
            scope.launch {
                refreshing = true
                loadHosts()
                refreshing = false
            }
        },
        modifier = modifier,
    ) {
        // A MACHINE THAT NEEDS A LOOK IS A CARD; A HEALTHY ONE IS A ROW. The
        // ones needsALook picks first, then the rest, each in the order the
        // fleet sent them. No other sort.
        val forward = fleetHosts.filter { needsALook(it) }
        val calm = fleetHosts.filter { !needsALook(it) }
        // NO SPACING FROM THE LIST ITSELF. It put 16dp between every item,
        // which is right between cards and wrong between rows, which sit
        // together with a hairline; each item says its own.
        val gap = Modifier.padding(bottom = Design.Space.groupTight)
        LazyColumn(
            Modifier.padding(horizontal = Design.Space.page),
        ) {
            item { Spacer(gap.heightIn(min = Design.Space.hair)) }
            when {
                !settings.configured -> item {
                    Box(gap) { Hint("Sign in under You to see your machines.") }
                }
                !loaded -> item { Box(gap) { Hint("Loading…") } }
                // THE TITLE ALONE. The Add a machine row is right below it,
                // and a body saying how a machine joins was that row's job
                // said twice.
                fleetHosts.isEmpty() && hosts.isEmpty() -> item {
                    Text("No machines yet", gap, style = Design.Style.section, color = Design.Palette.ink.now)
                }
            }
            // FIRST, THE ONES ASKING. A pool's own machine that has asked to
            // join is a machine wanting something, and only you can answer.
            if (settings.configured && loaded) {
                items(waitingHolders, key = { "holder/" + it.hostId }) { waiting ->
                    Box(Modifier.animateItem(fadeInSpec = Design.Motion.change(), placementSpec = Design.Motion.settle(reduced), fadeOutSpec = Design.Motion.change()).then(gap)) {
                        HolderAskingCard(settings, waiting, onChanged = { loadHosts() })
                    }
                }
            }
            // THE CARDS: the reporting machines that need a look, then THE
            // MACHINES THAT ARE NOT SAYING ANYTHING. A box that has gone quiet
            // is still enrolled and still holds a key, which is what a
            // reinstalled box is refused for — so it needs its page, and it is
            // a card with the ring, because nobody can hear it and that is not
            // calm. One list of both, so each still arrives, leaves and moves.
            //
            // A machine that stops reporting moves to the silent cards, one
            // that needs a look leaves the rows and arrives as a card, because
            // the key says which it is, and one that joins arrives, rather than
            // the list becoming another.
            val cards: List<Any> = forward + silent
            items(cards, key = { if (it is Fleet.FleetHost) "card/" + it.hostId else "silent/" + (it as Fleet.Host).hostId }) { entry ->
                Box(Modifier.animateItem(fadeInSpec = Design.Motion.change(), placementSpec = Design.Motion.settle(reduced), fadeOutSpec = Design.Motion.change()).then(gap)) {
                    when (entry) {
                        is Fleet.FleetHost -> MachineCard(host = entry, onClick = { showing = entry.hostId })
                        is Fleet.Host -> SilentCard(host = entry, onClick = { showing = entry.hostId })
                    }
                }
            }
            // WHAT IS A ROW is a reporting machine with nothing to say for
            // itself. A machine nobody can hear is not calm, so it is a card
            // above (docs/psychology.md §7: "nothing is happening" and "I have
            // lost the ability to tell you" are different, and the list says
            // which).
            items(calm, key = { "row/" + it.hostId }) { host ->
                Box(Modifier.animateItem(fadeInSpec = Design.Motion.change(), placementSpec = Design.Motion.settle(reduced), fadeOutSpec = Design.Motion.change())) {
                    Column(if (host == calm.last()) gap else Modifier) {
                        // The list's separator, between two rows only.
                        if (host != calm.first()) RowHairline()
                        MachineRow(host = host, onClick = { showing = host.hostId })
                    }
                }
            }
            // THE MACHINES ON YOUR HYPERVISOR, each a way to its page: its
            // console, SSH, a restart, longer, a new size. Asked for: "Vm
            // console, settings, reboot, ssh". Drawn only when there is one.
            //
            // UNDER WHERE EACH IS: on your hypervisor, or a container on one
            // of your own machines (docs/api-engines.md). Two headings,
            // because "On your hypervisor" over a container on a machine you
            // enrolled would be untrue. Each is drawn only over machines of
            // its kind.
            if (poolMachines.isNotEmpty()) {
                val onBoxes = poolMachines.filter { it.onOwnBox }
                val onHypervisor = poolMachines.filter { !it.onSandbox }
                item {
                    Column(gap, verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
                        if (onHypervisor.isNotEmpty()) {
                            SectionHead("On your hypervisor")
                            PoolMachineRows(onHypervisor, onClick = { showingPoolMachine = it })
                        }
                        if (onBoxes.isNotEmpty()) {
                            SectionHead(SandboxWords.OWN_HEADER)
                            PoolMachineRows(onBoxes, onClick = { showingPoolMachine = it })
                        }
                    }
                }
            }
            // MACHINES KEPT READY, so a session starts in seconds. Asked for:
            // "standby vms to speed up session starts". Offered wherever an
            // image is, and only then.
            if (poolImages.isNotEmpty()) {
                item {
                    Column(gap.fillMaxWidth()) {
                        OpenRow("Keep machines ready") { keepingReady = true }
                    }
                }
            }
            if (settings.configured) {
                // ONE ROW, AFTER THE LIST. Adding a machine is something done
                // once per machine; the list is read every time. These ways on
                // (Keep machines ready, Add a machine, Hypervisors) are rows on
                // the page's ground, as on iOS: they were cards, and a card on
                // this list means a machine is asking.
                item {
                    Column(gap.fillMaxWidth()) {
                        OpenRow("Add a machine") { adding = true }
                        // ADMINS ONLY, drawn only for true: the verbs behind it
                        // refuse a member, and a member should not meet a row
                        // that only answers "needs an admin".
                        // EVERY HYPERVISOR, ON ONE PAGE: Xen Orchestra's pools
                        // and Proxmox VE's clusters, what the machines holding
                        // each saw, and the one way to add another. Asked for:
                        // "unify the two hypervisor pages". It replaces Add a
                        // hypervisor, Add Proxmox VE and the list of this
                        // phone's pools, three rows for one thing that showed
                        // no Proxmox cluster at all.
                        if (admin == true) {
                            RowHairline()
                            OpenRow("Hypervisors") { listingHypervisors = true }
                        }
                    }
                }
            }
            item { Spacer(Modifier.heightIn(min = Design.Space.group)) }
        }
    }
}

/**
 * Whether a reporting machine comes forward as a card rather than a row.
 *
 * ONE PREDICATE, THE SAME NAME AND THE SAME CASES ON BOTH PHONES
 * (MachinesView.swift), so the two lists cannot drift on which machine is news.
 * It is true exactly when the machine's card, as drawn today, would say
 * something wants a look: the ring (MachineCard) or any line in the attention
 * or bad tone (HealthLines). The cases:
 *
 *   1. not healthy                  ring
 *   2. an update waiting            ring, and the running line in attention
 *   3. nobody can start a session   ring, and the who-can-start line in attention
 *   4. a dead credential            the signed-out line in bad
 *   5. OS updates waiting           the "OS: …" line in attention
 *   6. a reboot required            the "reboot required" line in attention
 *   7. a packaged box's release sentence in attention: Android only, because
 *      only this card draws that line (HealthLines)
 *
 * It chooses card or row and nothing else: cards come first, then rows, each in
 * the order the fleet sent them. A machine that is not reporting is never
 * asked: it is always a card (SilentCard), because nobody can hear it.
 */
private fun needsALook(host: Fleet.FleetHost): Boolean =
    host.state != "healthy" ||
        host.appPending ||
        whoCanStartIsFault(host.claudeAccounts, host) ||
        host.credential?.isDead == true ||
        host.systemUpdates != null ||
        host.rebootRequired ||
        host.release?.let { it.message != null && (it.available != null || !it.configured) } == true

/**
 * A reporting machine that needs nothing (needsALook is false), as a row
 * (ListRow, Rows.kt): its id in monospace, "healthy" in the ok tone, then what
 * it runs (describeRunning, the line its card drew). The mark is `+`, the
 * console's glyph for healthy.
 *
 * WHO CAN START A SESSION HERE is not on the row. On a calm machine that line
 * is news but not a fault ("2 people · eli@example.com · max"), and a row has
 * one line; it is on the machine's page (HealthLines there), where it always
 * was. When it IS a fault, needsALook makes the machine a card, and the card
 * draws it in the attention tone as before. The same as iOS.
 *
 * A POOL'S OWN MACHINE SAYS SO, AND WHICH HYPERVISOR, first on the line
 * (holderRowWords): "healthy · holds Proxmox VE at 10.69.10.10:8006 ·
 * main-956". Its who-can-start line is where a holder said what it was, and
 * the row has none, so a calm holder read like any other machine while one
 * that wanted a look, being a card, said "Manages this pool". The same shape
 * as every row, whichever hypervisor; what it runs follows, and is what gives
 * way when the line is too long. The same as iOS (reportingRow).
 */
@Composable
private fun MachineRow(host: Fleet.FleetHost, onClick: () -> Unit) {
    ListRow(
        mark = "+",
        tone = Design.Palette.ok.now,
        name = host.hostId,
        monospacedName = true,
        state = "healthy",
        rest = if (host.holder) listOf(holderRowWords(host), describeRunning(host)).filter { it.isNotBlank() }.joinToString(" · ") else describeRunning(host),
        onOpen = onClick,
    )
}

/**
 * The machines on your hypervisor or on your own machines, as rows with a hairline between each: the name, then the state in
 * words and the line the card drew. Each was a card of the same shape as every
 * machine's, and nothing on it was asking anything.
 *
 * The mark agrees with the tone the card's state word wore: running is `+` in
 * ok, the console's healthy; anything else is `!` in attention, as its word was.
 */
@Composable
private fun PoolMachineRows(machines: List<Fleet.VmMachine>, onClick: (String) -> Unit) {
    Column {
        machines.forEach { m ->
            if (m != machines.first()) RowHairline()
            ListRow(
                mark = if (m.state == "Running") "+" else "!",
                tone = if (m.state == "Running") Design.Palette.ok.now else Design.Palette.attention.now,
                name = m.name,
                state = vmStateWords(m.state),
                // A container says which of your machines it is on, where one
                // on your hypervisor says its address.
                rest = listOfNotNull(if (m.standby) "kept ready" else m.image, if (m.onOwnBox) "on ${m.providerName}" else m.ip, m.until?.let { "ends ${relative(it)}" }).joinToString(" · "),
                onOpen = { onClick(m.name) },
            )
        }
    }
}


/**
 * One machine, facts only. The whole card is the way in: Role.Button and 48dp
 * at least, so TalkBack says it can be activated and a thumb can hit it.
 */
@Composable
private fun MachineCard(host: Fleet.FleetHost, onClick: () -> Unit) {
    // A machine that wants something wears the attention ring: not healthy, an
    // update waiting, or nobody able to start a session on it.
    val wants = host.state != "healthy" || host.appPending || whoCanStartIsFault(host.claudeAccounts, host)
    Column(
        Modifier
            .fillMaxWidth()
            .fleetCard(radius = Design.Radius.cardSmall, ring = if (wants) Design.Palette.attention.now else Design.Palette.ring.now)
            .clickable(role = Role.Button, onClick = onClick)
            .heightIn(min = 48.dp)
            .padding(Design.Space.groupTight),
        verticalArrangement = Arrangement.spacedBy(Design.Space.hair),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(host.hostId, style = Design.Style.bodyStrong, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now)
            Text("  ›", style = Design.Style.bodyStrong, color = Design.Palette.inkDim.now)
            Spacer(Modifier.weight(1f))
            // Colour reinforces the word; it never carries the meaning alone.
            Text(
                host.state ?: "unknown",
                style = Design.Style.label,
                color = if (host.state == "healthy") Design.Palette.ok.now else Design.Palette.attention.now,
            )
        }
        // ONLY WHEN IT IS NEWS. "reporting normally" under "healthy" is the
        // same fact twice. THE WORD, NOT THE SENTENCE: the fleet's code for
        // the reason becomes the row's one to three words (ReasonWords.host),
        // and the sentence is the page's, under Details. A coordinator too
        // old to send a code leaves the sentence here, as before
        // (FleetHost.reasonRow).
        host.reasonRow?.takeIf { it.isNotBlank() && host.state != "healthy" }?.let {
            Text(it, style = Design.Style.label, color = Design.Palette.inkDim.now)
        }
        HealthLines(host)
    }
}

/**
 * An enrolled machine that is not reporting, revoked or gone quiet: a card with
 * the attention ring, because nobody can hear it, and that is not calm.
 */
@Composable
private fun SilentCard(host: Fleet.Host, onClick: () -> Unit) {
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
            Text(host.hostId, style = Design.Style.bodyStrong, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now)
            Text("  ›", style = Design.Style.bodyStrong, color = Design.Palette.inkDim.now)
            Spacer(Modifier.weight(1f))
            Text(if (host.revoked) "revoked" else "not reporting", style = Design.Style.label, color = Design.Palette.attention.now)
        }
        // "never connected" is a box that enrolled and never came up; "last
        // seen" is one that went away, a reinstall usually.
        Text(
            host.lastSeenAt?.let { "last seen " + relative(it) } ?: "never connected",
            style = Design.Style.label,
            color = Design.Palette.inkDim.now,
        )
    }
}

/** What this box says about itself, as lines. Shared by the card and the page. */
@Composable
private fun HealthLines(host: Fleet.FleetHost) {
    // WHO CAN START A SESSION HERE, AND AS WHOM. Zero is the real fault and the
    // only thing worth colouring; null is an older host and says nothing.
    host.claudeAccounts?.takeIf { whoCanStartIsNews(it, host.state) }?.let { accounts ->
        Text(
            describeWhoCanStart(accounts, host),
            style = Design.Style.micro,
            color = if (whoCanStartIsFault(accounts, host)) Design.Palette.attention.now else Design.Palette.inkDim.now,
        )
    }
    // THE SECOND WAY TO BE SIGNED OUT: the credential file a session is
    // actually handed. Shown only when it is DEAD.
    host.credential?.takeIf { it.isDead }?.let { credential ->
        Text(
            credential.summary ?: "Sessions started here will come up signed out.",
            style = Design.Style.micro,
            color = Design.Palette.bad.now,
        )
    }
    Text(
        describeRunning(host),
        style = Design.Style.micro,
        color = if (host.appPending) Design.Palette.attention.now else Design.Palette.inkDim.now,
    )
    host.systemUpdates?.let {
        Text("OS: $it", style = Design.Style.micro, color = Design.Palette.attention.now)
    }
    // A PACKAGED BOX'S ANSWER: the host's own sentence, verbatim.
    host.release?.message?.let { message ->
        Text(
            message,
            style = Design.Style.micro,
            color = if (host.release.available != null || !host.release.configured) Design.Palette.attention.now
            else Design.Palette.inkDim.now,
        )
    }
    if (host.rebootRequired) {
        Text("reboot required", style = Design.Style.micro, color = Design.Palette.attention.now)
    }
}

/**
 * One machine, everything about it, on a page of its own.
 *
 * WHY THIS EXISTS. Android split a machine three ways: Check, Apply, Upgrade,
 * Reboot, Credentials, Settings and the channel chips on its card in the
 * settings panel; image, labels, house rules and logs in a dialog behind the
 * card's "Settings" button; and Revoke, Readmit and Replace key on a second
 * card for the same machine further down. This is iOS's HostView, in the same
 * order: what is wrong first, then its logs, then what can be done, then how
 * it is set up, and the dangerous things last.
 */
@Composable
private fun MachinePage(
    settings: Settings,
    hostId: String,
    reporting: Fleet.FleetHost?,
    member: Fleet.Host?,
    admin: Boolean?,
    /**
     * Whether this phone holds the token of the pool this machine holds
     * ([Fleet.FleetHost.holds]): Make it again is offered only then, since
     * the policy sheet it opens starts from that record (C-2).
     */
    holdsHere: Boolean = false,
    /** Opens the pool's policy with Make it again on, for the pool named. */
    onMakeAgain: (String) -> Unit = {},
    /** Opens a Proxmox VE cluster's setup with its own machine made again, for the node named. */
    onMakeProxmoxAgain: (String) -> Unit = {},
    onDismiss: () -> Unit,
    onChanged: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    // SEEDED FROM WHAT THE LIST ALREADY HAS, and moved by what each action
    // answers: a page that opened blank to ask a question it was handed the
    // answer to is the fault the fleet screen was rebuilt for.
    var host by remember(hostId) { mutableStateOf(reporting) }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    var variant by remember(hostId) { mutableStateOf(reporting?.sandboxVariant) }
    var pinned by remember(hostId) { mutableStateOf(reporting?.sandboxPinned ?: false) }
    var labels by remember(hostId) { mutableStateOf(reporting?.labels ?: emptyList()) }
    var setLabels by remember(hostId) { mutableStateOf(reporting?.setLabels ?: emptyList()) }
    var newLabel by remember { mutableStateOf("") }
    // The address being typed to pin as an admin here. Cleared when it is
    // sent, as a label is.
    var newAdmin by remember { mutableStateOf("") }
    var rebooting by remember { mutableStateOf(false) }
    var rebootPin by remember { mutableStateOf("") }
    var rebootConfirm by remember { mutableStateOf("") }
    var confirmingRevoke by remember { mutableStateOf(false) }
    // WHETHER WHAT IT HOLDS IS A PROXMOX VE CLUSTER, as the fleet's list of
    // hypervisors says (`kind`), for Make it again where the Xen Orchestra
    // one is not offered. Same as iOS.
    var holdsProxmox by remember(hostId) { mutableStateOf(false) }
    LaunchedEffect(hostId, reporting?.holds, holdsHere, admin) {
        val a = reporting?.holds
        if (reporting?.holder == true && a != null && !holdsHere && admin == true) {
            holdsProxmox = Fleet(settings).hypervisors().getOrNull()?.any { it.address == a && it.kind == "proxmox" } == true
        }
    }
    var pin by remember { mutableStateOf("") }
    var poolPage by remember { mutableStateOf(false) }
    // What the row to this machine's own page says, when it is a container
    // on one of your own machines (docs/api-engines.md): read for a `vm-`
    // machine, and null until the fleet has said and for a machine on your
    // own hypervisor.
    var ownLink by remember(hostId) { mutableStateOf<String?>(null) }
    LaunchedEffect(hostId) {
        if (hostId.startsWith("vm-")) {
            ownLink = Fleet(settings).vmMachines().getOrNull()?.firstOrNull { it.name == hostId && it.onOwnBox }
                ?.let { SandboxWords.ownHostLink(it.providerName) }
        }
    }
    // What the Proxmox VE machines it made showed as they booted (BootLogs.kt).
    var bootPage by remember { mutableStateOf(false) }
    // Which sites this machine's sessions reached (EgressSites.kt).
    var sitesPage by remember { mutableStateOf(false) }
    // Whether the one explanation on this page, under the grants, is open.
    // Closed by default: it is the mechanism, read once.
    var howGrantsWork by remember { mutableStateOf(false) }
    // WHAT APT KEEPS BACK, from the last Check (HeldPackages.kt). Kept here
    // and not on the machine, because the snapshot a reload reads carries
    // neither, and a reload after any action would otherwise take the line
    // away. Null until a Check says, and null is said as nothing.
    var held by remember(hostId) { mutableStateOf<List<Fleet.HeldPackage>?>(null) }
    var heldPlan by remember(hostId) { mutableStateOf<Fleet.HeldPlan?>(null) }
    // The plan the confirmation is showing, and the host's sentence when it
    // was reopened because the plan had changed. Null is closed.
    var confirmingHeld by remember { mutableStateOf<Fleet.HeldPlan?>(null) }
    var heldSaid by remember { mutableStateOf<String?>(null) }

    /** Re-read this machine from the fleet. A failure keeps what was there. */
    suspend fun reload() {
        runCatching { Fleet(settings).fleetHosts() }.getOrNull()
            ?.firstOrNull { it.hostId == hostId }
            ?.let { now ->
                host = now
                now.sandboxVariant?.let { variant = it; pinned = now.sandboxPinned }
                labels = now.labels
                setLabels = now.setLabels
            }
    }

    /** One action, one place the busy flag and the answer are set. */
    fun run(work: suspend (Fleet) -> Fleet.Reply) {
        scope.launch {
            busy = true
            val r = try {
                work(Fleet(settings))
            } catch (e: Exception) {
                result = e.message ?: "that did not work"
                null
            }
            // EVERYTHING ELSE THIS MACHINE SAYS, re-read once the action has
            // landed: the reply is authoritative about what it changed and
            // silent about the rest.
            reload()
            if (r != null) {
                result = r.text.said()
                // BELIEVE THE REPLY, AFTER the refresh rather than before it —
                // the refresh is what would otherwise overwrite it. The host
                // pushes a health frame after a mutating verb, and the fleet's
                // snapshot races it; losing that race shows the value somebody
                // just changed away from.
                r.sandboxVariant?.let { variant = it; pinned = r.sandboxPinned }
                r.setLabels?.let { set ->
                    val derived = labels.filter { it !in setLabels }
                    labels = (derived + set).distinct().sorted()
                    setLabels = set.sorted()
                }
                r.channel?.let { now -> host = host?.let { it.copy(channel = now, channelPinned = r.channelPinned) } }
                // What the machine turned off, as `boxengines` answered it.
                r.enginesOff?.let { now -> host = host?.let { it.copy(enginesOff = now) } }
                r.apiProvidersOff?.let { now -> host = host?.let { it.copy(apiProvidersOff = now) } }
                // And what its sessions' sessions run on, for the same reason.
                r.spawnEngines?.let { now -> host = host?.let { it.copy(spawnEngines = now) } }
                r.waiting?.let { w ->
                    host = host?.let { withWaiting(it, w) }
                    // A Check answers these afresh, null included.
                    held = w.held
                    heldPlan = w.heldPlan
                }
            }
            busy = false
            onChanged()
        }
    }

    /**
     * Upgrade the held packages, as the plan the person just confirmed.
     *
     * THE PLAN CHANGED: the host refused, ran nothing, and sent the plan as it
     * is now beside its sentence. The confirmation stays open and shows that
     * plan under that sentence, for the person to decide again; a yes to the
     * old plan is never turned into a yes to the new one. Anything else
     * closes it, and the reply is said on the page as every action's is.
     * Done, the line goes until the next Check says what is still held.
     */
    fun upgradeHeld(plan: Fleet.HeldPlan) {
        run { fleet ->
            val r = try {
                fleet.upgrade(hostId, held = plan.id)
            } catch (e: Exception) {
                confirmingHeld = null
                throw e
            }
            val now = if (r.ok) null else (r.heldPlan ?: r.waiting?.heldPlan)
            if (now != null && now.id != plan.id) {
                heldPlan = now
                heldSaid = r.text.said().ifEmpty { null }
                confirmingHeld = now
            } else {
                confirmingHeld = null
                heldSaid = null
                if (r.ok) {
                    held = null
                    heldPlan = null
                }
            }
            r
        }
    }

    fun addLabel() {
        val wanted = newLabel.trim()
        if (wanted.isEmpty()) return
        // CLEARED THE MOMENT IT LEAVES, whether or not it worked.
        newLabel = ""
        run { it.labels(hostId, add = wanted) }
    }

    confirmingHeld?.let { plan ->
        HeldConfirmPage(
            plan = plan,
            said = heldSaid,
            busy = busy,
            onConfirm = { upgradeHeld(plan) },
            onDismiss = {
                confirmingHeld = null
                heldSaid = null
            },
        )
    }
    if (poolPage) VmMachinePage(settings, hostId, onDismiss = { poolPage = false })
    if (bootPage) BootLogsPage(settings, hostId, onDismiss = { bootPage = false })
    if (sitesPage) {
        val h = host
        SitesPage(
            hostId, h?.egress, h?.egressSeen, onDismiss = { sitesPage = false }, administers = h?.administers != false,
            // Allow (protocol 31), where the machine has said what is allowed.
            allow = EgressAllow.machine(h), fleet = Fleet(settings),
        )
    }
    if (confirmingRevoke) {
        AlertDialog(
            onDismissRequest = { confirmingRevoke = false },
            title = { Text("Remove $hostId?") },
            text = {
                Text(
                    "It is disconnected immediately, and its sessions keep running without it. " +
                        "Getting it back means a new pairing code, typed on it." +
                        (host?.lasting?.let { " " + LastingWords.revokeKeepsVm(it.address) } ?: ""),
                )
            },
            confirmButton = {
                QuietButton("Remove", destructive = true, onClick = {
                    confirmingRevoke = false
                    run { it.revokeHost(hostId) }
                })
            },
            dismissButton = { QuietButton("Cancel", onClick = { confirmingRevoke = false }) },
        )
    }

    FullScreen(title = hostId, onDismiss = onDismiss) {
        val h = host
        // WHAT IT IS SAYING, FIRST.
        Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
            val state = h?.state ?: if (member?.revoked == true) "revoked" else "not reporting"
            Text(
                state,
                style = Design.Style.bodyStrong,
                color = if (state == "healthy") Design.Palette.ok.now else Design.Palette.attention.now,
            )
            // The reason names the one remedy for a reinstall; a revoked
            // machine's remedy is the button below, and the state word above
            // already says revoked. Same words as iOS (MachinesView).
            val reason = h?.reason ?: if (member?.revoked == true) {
                "Not connected since it was revoked."
            } else {
                "Not connected. If you reinstalled it, use New pairing code."
            }
            // THE WORD AS THE STATUS LINE (ReasonWords.host) and the fleet's
            // sentence under Details: the sentence is the mechanism, which
            // this page says once, behind a disclosure (docs/design-system.md,
            // Words). With no code, from an older coordinator or for a silent
            // or revoked machine whose sentence this screen composed, the
            // sentence is the line, as before. Same as iOS (HostView).
            if (reason.isNotBlank() && state != "healthy") {
                val word = h?.reasonWord
                if (word != null) {
                    Hint(word)
                    Details(reason)
                } else {
                    Hint(reason)
                }
            }
            if (h != null) HealthLines(h)
            // WHAT IT RUNS (docs/engines.md): "Runs: Claude Code, Codex". A
            // machine that says nothing about engines runs Claude Code alone
            // and is said to; one that has reported nothing at all gets no
            // line. Same words as iOS (HostView).
            h?.let { machineRunsLine(it) }?.let { Hint(it) }
            // AND THE API PROVIDERS ITS OPERATOR TURNED ON
            // (docs/api-engines.md), by name, under what it runs. A machine
            // that names none gets no line: that is every machine until
            // somebody with a shell on it says otherwise.
            machineApiProvidersLine(h?.apiProviders)?.let { Hint(it) }
            // A MAC HAS NO SANDBOX, said where the box says so and says it is
            // a Mac, as a fact about the machine and not a fault: dim, and
            // with no way on, because nothing set on a Mac gives it one. Who
            // may start sessions here is the whole of what changes. Same words
            // as iOS (MacWords).
            h?.macSandboxLine?.let { Hint(it) }
            // THE GAP, in the attention colour: the one line that says the
            // machine is not running what it holds. Same sentence as iOS, held
            // equal by test/restart-waiting.test.js.
            h?.restartWaitingFor?.let { waiting ->
                Hint("$waiting is installed and not yet running. A restart applies it.", color = Design.Palette.attention.now)
            }
            // ROOT'S HALF, in the same colour and for the same reason. What
            // still works comes first, so it reads as one command and not a
            // broken machine. Same sentence as iOS.
            if (h?.rootHalfBehind == true) {
                Hint(
                    "The update helper is out of date. Updates still apply; Check for updates shows the fix.",
                    color = Design.Palette.attention.now,
                )
            }
        }

        // THE POOL IT HOLDS, and the one thing done to a pool's own machine
        // from the pool's side: Make it again, which removes it, disk and
        // all, and makes a new one from the newest build, which asks to join.
        // It lived on the policy sheet alone, a page away from the machine it
        // replaces. Asked for: "Holder should also allow to rebuild from that
        // page". Offered only where it does something (C-2): the fleet said
        // which pool this machine holds, this phone holds that pool's token,
        // and this person is the admin a policy change takes (PoolPage, the
        // same rule). It opens that sheet, which does the rest by itself after
        // the same sign-in as any policy change: no Apply to scroll to. Asked
        // for: "Recreate the holder from the holder page less clicks". The
        // same as iOS (HostView).
        val holds = h?.holds
        if (h?.holder == true && holds != null && holdsHere && admin == true) {
            SectionHead(holds)
            OpenRow(HOLDER_AGAIN_TITLE) { onMakeAgain(holds) }
            Hint(HOLDER_AGAIN_LINE)
        }
        // A PROXMOX VE CLUSTER'S OWN MACHINE, made again the way the cluster's
        // page does it: its setup, run again over SSH with the machine of its
        // own made again, which needs the node's sign-in and no token on this
        // phone. Asked for: "the make it again from the holder page on xen
        // doesnt exist on holder on proxmox". The admin's. Same as iOS.
        if (h?.holder == true && holds != null && !holdsHere && holdsProxmox && admin == true) {
            SectionHead(holds)
            OpenRow(HOLDER_AGAIN_TITLE) { onMakeProxmoxAgain(HypervisorAddress.node(holds)) }
            Hint(HOLDER_AGAIN_LINE)
        }

        // WHETHER THIS PERSON MAY CHANGE THE MACHINE AT ALL (C-2, C-5): its
        // releases, image, labels, update, upgrade and reboot are the admin's
        // everywhere and a member's only on a machine that acts for them
        // alone, and the coordinator refuses the rest after the tap. Only an
        // explicit false hides them; null is a coordinator too old to say, and
        // draws them as before.
        val administers = h?.administers != false
        // AND THEN THE MACHINE'S OWN RULE for update, upgrade, reboot, the
        // channel and the image, when it pins its admins and this person is
        // not one, or nobody pinned can sign (C-2). A machine that pins
        // nobody, or cannot pin, leaves the coordinator's rule alone, as
        // before. Labels are the coordinator's alone and stay on
        // `administers`. Same rule as iOS's `mayActOnBox`.
        val actsOnBox = administers && h?.boxWideAllowed != false

        // PAGES THROUGH THIS MACHINE (docs/browse.md): the names its owner
        // listed and the web, where its owner turned either on. Only for
        // somebody who administers it, because the coordinator opens it for
        // nobody else, and only where it opens something (C-2). A session's
        // own ports are opened from the session's sheet. The same as iOS.
        var browsingPages by remember { mutableStateOf(false) }
        val opens = h?.browse
        if (administers && opens != null && (opens.web || opens.hosts.isNotEmpty())) {
            SectionHead(BrowseWords.PAGES_HEAD)
            OpenRow(BrowseWords.BROWSE) { browsingPages = true }
            Hint(BrowseWords.opensLine(opens.web, opens.hosts))
        }
        if (browsingPages) {
            BrowsePage(settings, hostId, null) { browsingPages = false }
        }

        if (h != null) {
            SectionHead("Software")
            if (!administers) {
                Hint("Only an admin can change this machine.")
            }
            // CHECK ALWAYS; APPLY ONLY WHEN THERE IS SOMETHING TO APPLY. Apply
            // asks for the restart only where the box says it restarts itself
            // (Fleet.FleetHost.restartsToApply); elsewhere it installs, and the
            // top of the page says what is not yet running. A box that sends
            // no platform is asked as it always was.
            Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
                QuietButton("Check", enabled = !busy, onClick = { run { it.updates(hostId) } })
                if (h.appPending && actsOnBox) {
                    QuietButton("Apply update", enabled = !busy, onClick = { run { it.update(hostId, restart = h.restartsToApply) } })
                }
            }
            // WHAT THE LAST UPDATE DID NOT FINISH, in the host's words: the
            // session image it could not pull, the root repair and why it
            // stopped, in the installer's own words where it gave them
            // (src/core/migrate.js, healStopped), with a command only where
            // running it would help. It stays until an update finishes the
            // step. Attention, not error: the box works, and part of what was
            // asked for is still waiting. SELECTABLE, as it is on iOS: the
            // reason names paths and the command is typed on the box, and a
            // sentence that could not be copied had to be retyped from a phone.
            h.updateIncomplete?.let { SelectionContainer { Hint(it, color = Design.Palette.attention.now) } }
            if (administers) {
                // ONLY WHERE IT WOULD WORK. Null is cannot tell (an older host) and
                // keeps the button; the box's own refusal explains. Not on a
                // box that says system upgrades are not done from the fleet
                // there (a Mac), which the coordinator refuses unsent.
                if (h.systemPending && h.grantUpgrades != false && !h.systemUpgradesUnavailable && actsOnBox) {
                    QuietButton("Apply system upgrade", enabled = !busy, onClick = { run { it.upgrade(hostId, apply = true) } })
                }
                // WHAT APPLY SYSTEM UPGRADE LEAVES, said where it is offered,
                // so the count above is not a promise the button cannot keep
                // (C-5). Nothing where the host could not tell. Upgrading them
                // is offered only with a plan to show and where the machine
                // takes upgrades from the app (C-2): the plan arrives in the
                // same reply as the grants, so true is the machine saying yes.
                HeldWords.line(held)?.let { Hint(it) }
                val plan = heldPlan
                if (plan != null && h.grantUpgrades == true && !h.systemUpgradesUnavailable && actsOnBox) {
                    QuietButton(HeldWords.BUTTON, enabled = !busy, onClick = {
                        heldSaid = null
                        confirmingHeld = plan
                    })
                }
                // WHAT THIS MACHINE ALLOWS FROM THE APP, said only when it is
                // off: the allowed case is the ordinary one and not news. Said
                // HERE AND ONLY HERE, with the line that turns it on; the
                // reboot grant used to be said again, command and all, under
                // This machine, the same fact twice on one page. Same words as
                // iOS, held equal by test/grants-in-apps.test.js. Not said to
                // somebody who could not act on it: the line is typed on the
                // machine. The mechanism (a root-owned rule, sudo fleetwright
                // grant) is the one explanation on this page, behind How this
                // works.
                //
                // ON A MAC, NEITHER IS A GRANT. Nothing typed on a Mac turns
                // either on from here, so the grant's line would send somebody
                // to a terminal for nothing: the row says it is not available
                // on macOS, in place of the grant and its line, and is said
                // here once, as Off is. A box that says unavailable and not
                // that it is a Mac (none does today) loses the button and is
                // not called a Mac. Same words as iOS (MacWords).
                if (h.systemUpgradesUnavailable) {
                    if (h.onMac) Hint("System upgrades: ${MacWords.NOT_AVAILABLE}")
                } else {
                    h.grantUpgrades?.let { allowed ->
                        if (!allowed) {
                            Hint("System upgrades: Off")
                            GrantOff("To turn it on, run this on the machine:", grantLine("upgrades"))
                        }
                    }
                }
                if (h.rebootUnavailable) {
                    if (h.onMac) Hint("Reboot: ${MacWords.NOT_AVAILABLE}")
                } else {
                    h.grantReboot?.let { allowed ->
                        if (!allowed) {
                            Hint("Reboot: Off")
                            GrantOff("To turn it on, run this on the machine:", grantLine("reboot"))
                        }
                    }
                }
                // The mechanism, for a grant that is off and drawn as one.
                val upgradesOff = h.grantUpgrades == false && !h.systemUpgradesUnavailable
                val rebootOff = h.grantReboot == false && !h.rebootUnavailable
                if (upgradesOff || rebootOff) {
                    QuietButton("How this works", onClick = { howGrantsWork = !howGrantsWork })
                    AnimatedVisibility(
                        visible = howGrantsWork,
                        enter = fadeIn(Design.Motion.change()),
                        exit = fadeOut(Design.Motion.change()),
                    ) {
                        Hint("Each one is a root-owned rule on the machine, set by somebody with a shell there. Nothing on a phone can change it; sudo fleetwright grant does, and sessions keep running.")
                    }
                }
            }

            // WHO THIS MACHINE TAKES ITS UPDATES AND REBOOTS FROM, beside the
            // buttons it decides, when it pins its own admins
            // (src/fleet/host/pinned-admins.js). Drawn only where it pins
            // somebody, or cannot read its record, and for somebody the
            // coordinator lets administer it at all. NO "PIN ME": the first
            // admin is pinned on the machine by whoever runs it, never from a
            // phone. A pinned admin adds and removes the others here; the last
            // one is removed only on the machine, so its Remove is not drawn.
            // While nobody pinned can sign (`left`), the machine's state is all
            // there is to say: a Pin or Remove from here would be refused, and
            // nobody is promised they can be added. Same words as iOS, held
            // equal by test/pinned-admins-in-apps.test.js.
            val admins = h.admins
            if (administers && admins != null && admins.count != 0) {
                SectionHead("This machine’s admins")
                // WHAT IS WRONG, when something is: a record the machine cannot
                // read, or nobody pinned who can sign. The coordinator's words.
                admins.problem?.let { Hint(it, color = Design.Palette.attention.now) }
                admins.left?.let { Hint(it, color = Design.Palette.attention.now) }
                if (admins.you == true && admins.left == null) {
                    val pinned = admins.pinned ?: emptyList()
                    pinned.forEach { email ->
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text(email, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
                            if (pinned.size > 1) {
                                QuietButton(
                                    "Remove",
                                    enabled = !busy,
                                    destructive = true,
                                    onClick = { run { it.pinAdmin(hostId, email, add = false) } },
                                    modifier = Modifier.semantics { contentDescription = "Remove $email" },
                                )
                            }
                        }
                    }
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        OutlinedTextField(
                            value = newAdmin,
                            onValueChange = { newAdmin = it },
                            label = { Text("Email address") },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(
                                capitalization = KeyboardCapitalization.None,
                                autoCorrectEnabled = false,
                                keyboardType = KeyboardType.Email,
                                imeAction = ImeAction.Done,
                            ),
                            colors = fleetFieldColors(),
                            modifier = Modifier.weight(1f),
                        )
                        Spacer(Modifier.width(Design.Space.insideTight))
                        QuietButton(
                            "Add",
                            enabled = !busy && "@" in newAdmin,
                            onClick = {
                                val email = newAdmin.trim()
                                newAdmin = ""
                                run { it.pinAdmin(hostId, email, add = true) }
                            },
                        )
                    }
                    Hint("Only these people can update or reboot this machine. The last one is removed on the machine itself.")
                } else if (admins.left == null && admins.count != null) {
                    Hint("Only this machine’s admins can change it, and you are not one of them.")
                }
            }

            // WHAT IT LOGGED, near the top. At night the order somebody asks is
            // what is it saying, what did it write down, and what can I do.
            SectionHead("Logs")
            val logs = h.logs
            when {
                // NULL IS CANNOT TELL (§7): this page has not been told which
                // of the three journals exist here. One word, never "none".
                logs == null -> Hint("Unknown")
                logs.isEmpty() -> Hint("No logs here")
                else -> {
                    logs.filter { it != "boot" }.forEach { source ->
                        QuietButton(logName(source), onClick = { run { it.logs(hostId, service = source) } }, enabled = !busy)
                    }
                    // WHAT THE MACHINES IT MADE SHOWED AS THEY BOOTED, a page of
                    // its own: a list to pick the machine that did not join
                    // from. Only where the box says it keeps them. A row that
                    // opens a page, as iOS's is. Same as iOS.
                    if ("boot" in logs) OpenRow(BootWords.TITLE) { bootPage = true }
                }
            }
            Hint("The last 40 lines. A session's own output is on its page, as Output.")
        }

        if (result.isNotBlank()) Quoted(result)

        SectionHead("Identity")
        // NO "SIGN IN TO CLAUDE" HERE ANY MORE. It signed a person in on this
        // machine for this machine, which then held its own refresh token; a
        // person's login is kept in their vault and this machine is given it
        // once they approve it, below (docs/vault.md).
        member?.fingerprint?.takeIf { it.isNotBlank() }?.let { fp ->
            // NEXT TO THE MACHINE IT IDENTIFIES, to be compared with what the
            // box itself prints.
            Text("Key", style = Design.Style.label, color = Design.Palette.inkDim.now)
            SelectionContainer {
                Text(fp, style = Design.Style.label, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now)
            }
        }
        // MAY THIS BOX HOLD YOUR CREDENTIALS, beside the Key it is decided by.
        if (member != null && !member.revoked && !member.ephemeral) VaultApproval(settings, member)

        if (h != null) {
            // THE UPDATE CHANNEL. Null on a host that predates the verb, which
            // is NOT "stable": an app that guessed would label a box wrongly.
            h.channel?.let { current ->
                SectionHead("Releases")
                if (h.channelPinned) {
                    Hint("$current, fixed on this machine")
                } else if (!actsOnBox) {
                    Hint(current)
                } else {
                    Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
                        listOf("stable" to "Stable", "rolling" to "Rolling").forEach { (value, label) ->
                            FilterChip(
                                selected = current == value,
                                enabled = !busy && current != value,
                                onClick = { run { it.channel(hostId, to = value) } },
                                label = { Text(label) },
                                modifier = Modifier.heightIn(min = 48.dp),
                            )
                        }
                    }
                }
                Hint("Stable takes published releases. Rolling takes the newest build of main, on every merge.")
            }

            // NO SESSION IMAGE ON A MACHINE WITH NO SANDBOX, by its own word
            // (`platform.sandbox` "unavailable", a Mac): it runs sessions in no
            // container, so there is no image to choose, and the hub refuses the
            // choice. The sandbox line at the top says why. A box that sends no
            // platform is drawn as it always was.
            if (!h.sandboxUnavailable) {
                SectionHead("Session image")
                val v = variant
                when {
                    // NULL IS CANNOT TELL (§7). A control defaulted to "no browser"
                    // would tell somebody their machine has no Chromium when it
                    // might. One word, never "none".
                    v == null -> Hint("Unknown")
                    // FOUR IMAGES FROM PROTOCOL 25 (SESSION_IMAGES): with a
                    // browser, with engines, with both, or neither. Anything
                    // else is a custom image, said by its name.
                    pinned || sessionImageWord(v) == null -> Text(
                        (if (pinned) "Fixed on this machine: " else "Custom image: ") + h.sandboxImage.orEmpty(),
                        style = Design.Style.label,
                        fontFamily = FontFamily.Monospace,
                        color = Design.Palette.inkDim.now,
                    )
                    // The answer without the choice, for somebody who may not make it.
                    !actsOnBox -> Hint(sessionImageWord(v).orEmpty())
                    // The two with engines only where the machine takes them.
                    else -> SessionImageChoice(v, h.protocol, busy) { value -> run { it.sandbox(hostId, to = value) } }
                }
                Hint("Browser includes Chromium. Running sessions keep the image they started in.")
            }

            // WHAT ITS SESSIONS CAN REACH ON THE INTERNET (docs/egress.md),
            // after the image they run in: limited to a list, open, or no
            // sandbox, and Unknown with the update that fixes it where the
            // machine has not said, never Open (C-5). On every machine with a
            // report, a Mac included. Nothing to change here yet, so no
            // control (C-2). Same words as iOS (Egress.kt).
            MachineEgressSection(egress = h.egress, why = h.egressWhy, seen = h.egressSeen, onSites = { sitesPage = true })
            // THE MACHINE'S OWN NETWORK (protocol 33), only where the machine
            // says and its sessions go through a proxy (C-5); the switch only
            // for whoever may turn it, which is who the machine takes it
            // from (C-2). The machine's answer is the page's, as for any
            // other change here. Same words as iOS (Egress.kt).
            h.egressLan?.takeIf { EgressLan.shownOn(h.egress, it) }?.let { on ->
                MachineLanRow(hostId, on, mayTurn = actsOnBox, busy = busy) { to -> run { it.egressLan(hostId, to) } }
            }

            // WHAT RUNS HERE, ENGINE BY ENGINE (docs/engines.md): the image
            // decides what can run and the machine's own setting may turn
            // some off. Drawn on every machine, a Mac included, where each
            // other engine needs sessions in a container. Its one button,
            // the image with engines, only where this person may switch the
            // image and the machine takes it (C-2); its switches only for
            // whoever may change the machine. Same words as iOS.
            SectionHead(MachineEngineWords.TITLE)
            val imageSwitchable = actsOnBox && !pinned && !h.sandboxUnavailable &&
                imageWithEngines(variant) != null && (h.protocol ?: 0) >= ENGINES_PROTOCOL
            MachineEngines(
                host = h,
                variant = variant,
                imageSwitchable = imageSwitchable,
                actsOnBox = actsOnBox,
                busy = busy,
                setEnginesOff = { line -> run { it.boxEngines(hostId, engines = line) } },
                setProvidersOff = { line -> run { it.boxEngines(hostId, providers = line) } },
                useImage = { to -> run { it.sandbox(hostId, to = to) } },
            )

            // WHAT SESSIONS STARTED BY SESSIONS RUN ON HERE, after Engines,
            // on a machine that says its sessions may start others (C-2):
            // elsewhere the setting could change nothing. The field is for
            // whoever may act on the machine, which is who it takes
            // `boxengines` from (SessionTrees.kt). Same words as iOS.
            if (h.startsSessions == true) {
                SessionTreesMachineSection(
                    spawnEngines = h.spawnEngines,
                    mayAct = actsOnBox,
                    busy = busy,
                    set = { line -> run { it.boxEngines(hostId, spawnEngines = line) } },
                )
            }

            SectionHead("Labels")
            if (labels.isEmpty()) Hint("No labels")
            labels.forEach { label ->
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
                    // REMOVE APPEARS ON EXACTLY THE ONES IT WORKS FOR. The host
                    // refuses to drop a label the machine derives itself, and
                    // the coordinator any label from somebody who does not
                    // administer the machine.
                    if (label in setLabels) {
                        if (administers) {
                            InputChip(
                                selected = false,
                                enabled = !busy,
                                onClick = { run { it.labels(hostId, remove = label) } },
                                label = { Text(label) },
                                trailingIcon = { Text("✕", Modifier.semantics { contentDescription = "Remove $label" }) },
                                modifier = Modifier.heightIn(min = 48.dp),
                            )
                        } else {
                            InputChip(selected = false, enabled = false, onClick = {}, label = { Text(label) })
                        }
                    } else {
                        InputChip(selected = false, enabled = false, onClick = {}, label = { Text(label) })
                        Hint("automatic")
                    }
                }
            }
            if (administers) Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                OutlinedTextField(
                    value = newLabel,
                    onValueChange = { newLabel = it },
                    label = { Text("Add a label") },
                    singleLine = true,
                    // A LABEL IS COMPARED FOR EQUALITY by the scheduler, so a
                    // capitalised one could never be matched.
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None,
                        autoCorrectEnabled = false,
                        imeAction = ImeAction.Done,
                    ),
                    colors = fleetFieldColors(),
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(Design.Space.insideTight))
                QuietButton("Add", onClick = { addLabel() }, enabled = !busy && newLabel.isNotBlank())
            }
            Hint("Sessions asked for with a label run on machines that have it.")

            // WHAT THIS BOX PUTS INTO EVERY SESSION, and what it costs. NULL
            // DRAWS NOTHING: the normal case and an older host. Same words as
            // iOS, held equal by test/house-rules-shown.test.js.
            h.houseRules?.let { houseRules ->
                SectionHead("House rules")
                if (houseRules == 0) {
                    Hint("The house rules file is not being used.", color = Design.Palette.attention.now)
                } else {
                    Hint("$houseRules characters, added to every new session.")
                }
                Hint("Edit it on the machine. New sessions pick it up.")
            }
        }

        // WHETHER IT CAN RUN MICROVMS, and for a lasting machine where it is
        // and its Delete (LastingMachine.kt). Same as iOS.
        LastingHostSection(settings, hostId, host?.lasting, host?.platform) { said ->
            result = said
            onChanged()
        }

        SectionHead("This machine")
        // A MACHINE FROM YOUR HYPERVISOR is worked from its page there:
        // console, SSH, a restart, longer, a new size. This page is the
        // fleet's view of it; that one is the pool's.
        if (hostId.startsWith("vm-")) {
            // A CONTAINER ON ONE OF YOUR OWN MACHINES HAS NO CONSOLE, ADDRESS
            // OR SIZE, so the row does not promise them (C-2): it names the
            // machine it is on instead.
            OpenRow(ownLink ?: "On your hypervisor: console, SSH, size and end") { poolPage = true }
        }
        // YOUR OWN RUNNER ENDS HERE, before its minutes run out: GitHub is
        // asked to cancel its run, and it asks first (EndRunner.kt). Only a
        // runner of the person signed in, still enrolled (C-2). The same as
        // iOS (HostView).
        if (EndRunnerWords.offered(member, hostId, settings.signedInAs)) {
            EndRunnerControl(settings, hostId)
        }
        // NOR FOR ONE THE COORDINATOR REFUSES: a reboot's first step names
        // every session on the machine, whoever's, and its second ends them.
        // AND NOT WHERE THE MACHINE PINS ITS ADMINS AND THIS PERSON IS NOT ONE.
        // NOR WHERE THE MACHINE REFUSES IT, and nothing in its place: Software
        // above already says Reboot: Off with the one line that changes it,
        // and saying it here again was the same fact twice on one page. Held
        // by test/grants-in-apps.test.js. NOR ON A MAC, whose row under
        // Software says it is not available on macOS, for the same reason.
        if (h != null && actsOnBox && h.grantReboot != false && !h.rebootUnavailable) {
            if (!rebooting) {
                QuietButton("Reboot", enabled = !busy, destructive = true, onClick = { rebooting = true; rebootPin = ""; rebootConfirm = "" })
            } else {
                // TWO STEPS, and the second asks for the hostname typed out. The
                // pin is issued by the BOX: a coordinator that could mint it
                // could reboot the fleet.
                Hint("Every session on this machine ends.")
                QuietButton("Ask $hostId for a PIN", enabled = !busy, onClick = { run { it.reboot(hostId) } })
                OutlinedTextField(
                    value = rebootPin,
                    onValueChange = { rebootPin = it },
                    singleLine = true,
                    label = { Text("PIN from $hostId") },
                    colors = fleetFieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = rebootConfirm,
                    onValueChange = { rebootConfirm = it },
                    singleLine = true,
                    label = { Text("Type $hostId to confirm") },
                    colors = fleetFieldColors(),
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
                    QuietButton(
                        "Reboot",
                        enabled = rebootPin.isNotBlank() && rebootConfirm == hostId && !busy,
                        destructive = true,
                        onClick = {
                            run { it.reboot(hostId, rebootPin, rebootConfirm) }
                            rebooting = false
                        },
                    )
                    QuietButton("Cancel", onClick = { rebooting = false })
                }
            }
        }
        if (member != null) {
            // AN ADMIN'S, AND DRAWN FOR AN ADMIN. The coordinator refuses it to
            // anybody else, and the refusal used to arrive after the dialog.
            if (!member.revoked && admin == true) {
                QuietButton("Remove this machine", enabled = !busy, destructive = true, onClick = { confirmingRevoke = true })
            }
            // THE TWO CASES AN UNBOUND PIN IS REFUSED FOR, each with its own
            // pin bound to this machine: Let it back in for a revoked one, a
            // New pairing code for one that was reinstalled
            // (test/bound-pin.test.js).
            QuietButton(
                if (member.revoked) "Let it back in" else "New pairing code",
                enabled = !busy,
                onClick = {
                    scope.launch {
                        busy = true
                        pin = runCatching { Fleet(settings).mintHostPin(hostId = hostId, readmit = member.revoked) }
                            .map { it.code }
                            .getOrElse { result = it.message ?: "could not make a pairing code"; "" }
                        busy = false
                    }
                },
            )
            if (pin.isNotBlank()) {
                SelectionContainer {
                    Text(
                        if (pin.length == 6) "${pin.take(3)} ${pin.takeLast(3)}" else pin,
                        style = Design.Style.title,
                        fontFamily = FontFamily.Monospace,
                        color = Design.Palette.ink.now,
                    )
                }
                // NAMED, because a bound pin is refused anywhere else and the
                // refusal arrives on the machine rather than here.
                Hint("Run on $hostId: fleetwright-sidecar enrol $pin", color = Design.Palette.attention.now)
            }
        }
    }
}

/**
 * A machine as a check just found it. The reply is the freshest thing anybody
 * has about this box: it was computed a moment ago because somebody pressed a
 * button, while the snapshot is a cache the host refreshes every fifteen
 * minutes.
 */
private fun withWaiting(host: Fleet.FleetHost, w: Fleet.Waiting): Fleet.FleetHost = host.copy(
    behind = if (w.appKind == "checkout") w.appBehind else null,
    // `systemText` is a sentence either way — "No system packages are
    // waiting." is a fine answer and a bad value for a field whose emptiness
    // hides a button.
    systemUpdates = if (w.systemPending) w.systemText else null,
    release = if (w.appKind == "release") {
        // Only a host new enough to send `waiting` gets here, and those always
        // send `configured` beside it.
        Fleet.Release(available = w.appAvailable, configured = w.appConfigured ?: true, message = w.appText)
    } else {
        null
    },
    appPendingReported = w.appPending,
    // A Check reads the same record the frame does, so what it says replaces
    // what the frame said, null included.
    updateIncomplete = w.incomplete,
    // Carried over when the reply does not say: an older host's check must not
    // clear what its frame reported.
    grantUpgrades = w.grantUpgrades ?: host.grantUpgrades,
    grantReboot = w.grantReboot ?: host.grantReboot,
)

/**
 * Adding a machine, by the three routes there are. Setup a route depends on
 * lives under You, once.
 *
 * THE STANDALONE TEMPORARY MACHINE IS GONE. It started a machine with nothing
 * on it, which spent Actions minutes until the person came back to start a
 * session, and it explained itself in different words from New session's,
 * which does the same thing with the work already attached.
 */
@Composable
private fun AddMachineSheet(settings: Settings, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var ephemeralPin by remember { mutableStateOf(false) }
    var pin by remember { mutableStateOf("") }
    // THE ONE LINE THAT INSTALLS A BOX AND JOINS IT with the pin in hand, or
    // empty when this coordinator publishes no installer.
    var pinInstall by remember { mutableStateOf("") }
    // THE ACCOUNT THE NEW MACHINE RUNS AS, as typed, and as the reply says the
    // pin carries it (null for none). Dropped is an account asked for that an
    // older coordinator did not carry (Fleet.MintedPin).
    var runAs by remember { mutableStateOf("") }
    var pinRunAs by remember { mutableStateOf<String?>(null) }
    var accountDropped by remember { mutableStateOf(false) }
    val runAsWrong = runAsProblem(runAs)
    var result by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var runnerRepo by remember { mutableStateOf<String?>(null) }
    var runnersAnswered by remember { mutableStateOf(false) }
    var showRunnerTokens by remember { mutableStateOf(false) }
    var showTemporary by remember { mutableStateOf(false) }
    // THE JOIN TOKENS WAITING, or null when this fleet offers none (C-2: an
    // older fleet draws no section at all). Asked again whenever the sheet
    // that makes one closes, so a token just made is listed.
    var waitingJoins by remember { mutableStateOf<List<Fleet.WaitingJoin>?>(null) }
    var joinsAsked by remember { mutableIntStateOf(0) }
    var showJoin by remember { mutableStateOf(false) }
    var joinResult by remember { mutableStateOf("") }
    LaunchedEffect(joinsAsked) { waitingJoins = Fleet(settings).joinTokens() }

    LaunchedEffect(Unit) {
        // NULL INSIDE A SUCCESS IS THE ANSWER "no runner repository"; a failed
        // request leaves the section undrawn rather than claiming either.
        Fleet(settings).runners().onSuccess {
            runnerRepo = it
            runnersAnswered = true
        }
    }

    if (showRunnerTokens) RunnerTokensSheet(settings = settings, onDismiss = { showRunnerTokens = false })
    if (showTemporary) TemporaryMachinesSheet(settings, onDismiss = { showTemporary = false })
    if (showJoin) JoinTokenSheet(settings, onDismiss = { showJoin = false; joinsAsked += 1 })

    FullScreen(title = "Add a machine", onDismiss = onDismiss) {
        SectionHead("A machine you have")
        // WHICH MACHINES, before the step, so nobody mints a code for one
        // the installer will not take. Same words as iOS (MacWords).
        Hint(MacWords.ADD_A_MACHINE)
        // TEMPORARY IS A PROPERTY OF THE PIN, not of the machine.
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.heightIn(min = 48.dp)) {
            Switch(checked = ephemeralPin, onCheckedChange = { ephemeralPin = it }, enabled = !busy)
            Spacer(Modifier.width(Design.Space.insideTight))
            Text("Temporary machine (CI runner)", style = Design.Style.body, color = Design.Palette.ink.now)
        }
        if (ephemeralPin) {
            Hint("Removed the moment it disconnects. Never chosen for work automatically.")
        }
        // WHICH ACCOUNT ON THE MACHINE its sessions run as, named here so the
        // install line carries it (FLEETWRIGHT_USER) and nobody has to know
        // the variable. Optional: blank is whoever runs the line, as before.
        // Checked as it is typed against the coordinator's own rule (the
        // pattern and the names it refuses), so a name it would refuse is not
        // sent to find out; the installer checks it again on the machine,
        // where it can tell whether the account exists.
        OutlinedTextField(
            value = runAs,
            onValueChange = { runAs = it },
            label = { Text("Account on the machine") },
            placeholder = { Text("The account that installs it") },
            singleLine = true,
            enabled = !busy,
            isError = runAsWrong != null,
            keyboardOptions = KeyboardOptions(
                capitalization = KeyboardCapitalization.None,
                autoCorrectEnabled = false,
                keyboardType = KeyboardType.Ascii,
            ),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        Text(
            "Optional. Name a standard account made for this machine, and sessions there run as it instead of as you. It must already exist there.",
            style = Design.Style.label,
            color = Design.Palette.inkDim.now,
        )
        runAsWrong?.let { Hint(it, color = Design.Palette.bad.now) }
        // THE PAGE'S ONE STEP: a code to type on the machine. Waits while the
        // account would be refused.
        PrimaryButton(
            "New pairing code",
            enabled = !busy && runAsWrong == null,
            onClick = {
                scope.launch {
                    busy = true
                    pinInstall = ""
                    pinRunAs = null
                    accountDropped = false
                    result = ""
                    pin = runCatching { Fleet(settings).mintHostPin(ephemeralPin, runAs = runAs) }
                        .onSuccess {
                            pinRunAs = it.runAs
                            accountDropped = it.accountDropped
                            // NOT THE LINE FOR A DROPPED ACCOUNT: it would
                            // install the machine as whoever pastes it, which
                            // is not what was asked for.
                            pinInstall = (if (it.accountDropped) null else it.install) ?: ""
                        }
                        .map { it.code }
                        .getOrElse { result = it.message ?: "could not make a pairing code"; "" }
                    busy = false
                }
            },
        )
        if (pin.isNotBlank()) {
            // 123 456 — read down a phone, typed into a terminal.
            SelectionContainer {
                Text(
                    if (pin.length == 6) "${pin.take(3)} ${pin.takeLast(3)}" else pin,
                    style = Design.Style.title,
                    fontFamily = FontFamily.Monospace,
                    color = Design.Palette.ink.now,
                )
            }
            if (pinInstall.isNotBlank()) {
                // THE ACCOUNT AS THE REPLY SAYS THE PIN CARRIES IT, not as it
                // was typed: what the line below will name.
                pinRunAs?.let { account ->
                    Text("Runs as $account", style = Design.Style.label, color = Design.Palette.inkDim.now)
                }
                // THE LINE IS THE PRODUCT. On a fresh machine this is the whole join.
                Hint("On a fresh machine, as root — installs it and joins it:")
                SelectionContainer {
                    Text(pinInstall, style = Design.Style.label, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now)
                }
                Text(
                    "Already installed: fleetwright-sidecar enrol $pin\nGood for ten minutes, once.",
                    style = Design.Style.label,
                    fontFamily = FontFamily.Monospace,
                    color = Design.Palette.inkDim.now,
                )
                // ENROL DOES NOT MOVE A MACHINE. Only the installer changes
                // the account a machine runs as, so one already installed
                // keeps its own, whatever this pin names.
                if (pinRunAs != null) {
                    Text(
                        "Already installed, it keeps the account it runs as now.",
                        style = Design.Style.label,
                        color = Design.Palette.inkDim.now,
                    )
                }
            } else {
                Text(
                    "On that machine: fleetwright-sidecar enrol $pin\nGood for ten minutes, once.",
                    style = Design.Style.label,
                    fontFamily = FontFamily.Monospace,
                    color = Design.Palette.ink.now,
                )
                // NO INSTALL LINE, AND WHY. An account asked for and not
                // carried means a coordinator older than the field: its line
                // would run the machine as whoever pastes it, so it is not
                // shown, and the way to get one back is said.
                if (accountDropped) {
                    Hint(
                        "Account not set: your fleet needs an update. Leave it blank to get the install command.",
                        color = Design.Palette.attention.now,
                    )
                }
            }
        }
        if (result.isNotBlank()) Hint(result, color = Design.Palette.bad.now)
        Hint("A pairing code works once, for ten minutes, typed on the machine.")

        // SET UP A MACHINE LATER, beside the pin it stands in for: the same
        // machine, joining with nobody there. Only where this fleet answers
        // the list (C-2).
        waitingJoins?.let { waiting ->
            SectionHead(JoinToken.SECTION)
            OpenRow(JoinToken.OPEN) { showJoin = true }
            if (waiting.isEmpty()) {
                Hint(JoinToken.NONE_WAITING)
            } else {
                Hint(JoinToken.WAITING)
                waiting.forEach { join ->
                    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(join.hostId, style = Design.Style.body, color = Design.Palette.ink.now)
                            Text(JoinToken.until(joinWhen(join.expiresAt)), style = Design.Style.label, color = Design.Palette.inkDim.now)
                        }
                        QuietButton(
                            JoinToken.CANCEL,
                            destructive = true,
                            onClick = {
                                scope.launch {
                                    joinResult = Fleet(settings).cancelJoinToken(join.id) ?: ""
                                    joinsAsked += 1
                                }
                            },
                            modifier = Modifier.semantics { contentDescription = "${JoinToken.CANCEL} ${join.hostId}" },
                        )
                    }
                }
            }
            if (joinResult.isNotBlank()) Hint(joinResult, color = Design.Palette.bad.now)
            Hint(JoinToken.EXPLAIN)
        }

        if (runnersAnswered) {
            SectionHead("A machine for a while")
            val repo = runnerRepo
            if (repo != null) {
                // SAID ONCE, IN THE WORDS NEW SESSION USES.
                Hint(
                    "Under New session, pick a new machine in Where. It comes from $repo and is ready in a few minutes.",
                    color = Design.Palette.ink.now,
                )
            } else {
                Hint("Set up temporary machines under You first.")
            }
            OpenRow("Temporary machines") { showTemporary = true }
        }

        SectionHead("A repository's workflow")
        OpenRow("Runner tokens") { showRunnerTokens = true }
        Hint("Only a workflow you start yourself needs one, for its repository.")
    }
}

/** When a join token stops working, in this phone's own date and time words. */
private fun joinWhen(ms: Long): String =
    java.time.format.DateTimeFormatter.ofLocalizedDateTime(java.time.format.FormatStyle.MEDIUM, java.time.format.FormatStyle.SHORT)
        .withZone(java.time.ZoneId.systemDefault())
        .format(java.time.Instant.ofEpochMilli(ms))

/**
 * Set up a machine later: a join token for one new machine (JoinToken).
 *
 * ONE FORM, THEN ONE RESULT. The name the machine will join as, how long the
 * token works, and the account it runs as where a pin would take one; then
 * the sentence that says what holding it allows, the install command and the
 * same command as cloud-init, each with Copy, and when it stops working.
 *
 * THE WARNING IS THE FIRST THING IN THE RESULT, above what to copy, because
 * it is what a person needs to know before they paste the token anywhere.
 * The same sentence on the iPhone (JoinTokenView.swift).
 *
 * The button is offered only for a request the fleet will take (C-2): a name
 * in the coordinator's pattern, and an account runAsProblem takes, or none.
 */
@Composable
private fun JoinTokenSheet(settings: Settings, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var name by remember { mutableStateOf("") }
    var hours by remember { mutableIntStateOf(JoinToken.DEFAULT_HOURS) }
    var runAs by remember { mutableStateOf("") }
    var making by remember { mutableStateOf(false) }
    var made by remember { mutableStateOf<Fleet.MadeJoin?>(null) }
    var problem by remember { mutableStateOf("") }
    // Which Copy was pressed last, so that button says it worked.
    var copied by remember { mutableStateOf<String?>(null) }
    val nameWrong = JoinToken.nameProblem(name)
    val runAsWrong = runAsProblem(runAs)

    /** Words above a command, the command, and its Copy. */
    @Composable
    fun Copyable(label: String?, text: String, copy: String, copying: String = text) {
        label?.let { Hint(it) }
        SelectionContainer {
            Text(text, style = Design.Style.label, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now)
        }
        QuietButton(
            if (copied == copy) JoinToken.COPIED else copy,
            onClick = {
                context.getSystemService(android.content.ClipboardManager::class.java)
                    ?.setPrimaryClip(android.content.ClipData.newPlainText(copy, copying))
                copied = copy
            },
            modifier = Modifier.semantics { contentDescription = copy },
        )
    }

    FullScreen(title = JoinToken.SECTION, onDismiss = onDismiss) {
        OutlinedTextField(
            value = name,
            onValueChange = { name = it },
            label = { Text(JoinToken.NAME_LABEL) },
            placeholder = { Text(JoinToken.NAME_PROMPT) },
            singleLine = true,
            enabled = !making,
            isError = nameWrong != null,
            keyboardOptions = KeyboardOptions(
                capitalization = KeyboardCapitalization.None,
                autoCorrectEnabled = false,
                keyboardType = KeyboardType.Ascii,
            ),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        nameWrong?.let { Hint(it, color = Design.Palette.bad.now) }
        Text(JoinToken.LIFE_LABEL, style = Design.Style.label, color = Design.Palette.ink.now)
        JoinToken.LIVES.forEach { life ->
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    .selectable(selected = hours == life.hours, enabled = !making, role = Role.RadioButton, onClick = { hours = life.hours }),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                RadioButton(selected = hours == life.hours, onClick = null, enabled = !making)
                Text(life.words, style = Design.Style.body, color = Design.Palette.ink.now)
            }
        }
        OutlinedTextField(
            value = runAs,
            onValueChange = { runAs = it },
            label = { Text(JoinToken.ACCOUNT_LABEL) },
            placeholder = { Text(JoinToken.ACCOUNT_PROMPT) },
            singleLine = true,
            enabled = !making,
            isError = runAsWrong != null,
            keyboardOptions = KeyboardOptions(
                capitalization = KeyboardCapitalization.None,
                autoCorrectEnabled = false,
                keyboardType = KeyboardType.Ascii,
            ),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        runAsWrong?.let { Hint(it, color = Design.Palette.bad.now) }
        PrimaryButton(
            JoinToken.MAKE,
            enabled = !making && JoinToken.canMake(name) && runAsWrong == null,
            onClick = {
                scope.launch {
                    making = true
                    problem = ""
                    copied = null
                    runCatching { Fleet(settings).makeJoinToken(name, hours, runAs) }
                        .onSuccess { made = it; name = "" }
                        .onFailure { problem = it.message ?: "Could not make a join token." }
                    making = false
                }
            },
        )
        if (problem.isNotBlank()) Hint(problem, color = Design.Palette.bad.now)
        Hint(JoinToken.EXPLAIN)

        made?.let { join ->
            SectionHead(join.hostId)
            Text(JoinToken.warning(join.hostId, joinWhen(join.expiresAt)), style = Design.Style.body, color = Design.Palette.ink.now)
            val install = join.install
            if (install != null) {
                Copyable(JoinToken.INSTALL_LABEL, install, JoinToken.COPY_INSTALL)
                join.cloudInit?.let { Copyable(JoinToken.CLOUD_LABEL, it, JoinToken.COPY_CLOUD) }
            } else {
                // NO INSTALL COMMAND from this fleet: the token by itself, for
                // a machine that is installed already.
                Copyable(null, JoinToken.noInstall(join.token), JoinToken.COPY_TOKEN, copying = join.token)
            }
            Hint(JoinToken.SHOWN_ONCE)
        }
    }
}

/**
 * The account names the coordinator takes for a machine to run as: a letter
 * or underscore, then letters, digits, dot, dash and underscore, 32 at most.
 * A copy of RUN_AS_PATTERN in src/fleet/coordinator/enrollment.js, held equal
 * by test/run-as-android-in-apps.test.js. Every character it allows is inert
 * in a shell, which is why the install line carries the name unquoted.
 */
private val RUN_AS_PATTERN = Regex("""^[A-Za-z_][A-Za-z0-9_.-]{0,31}$""")

/**
 * Why the account typed under Add a machine would be refused, or null when it
 * would not be (blank included: no account). The coordinator's checks, in
 * the phone's shorter words, so New pairing code waits instead of asking
 * for a refusal. Trimmed first, as it is sent. The names are refused in any
 * case: root (and toor, its BSD twin) would give every session the whole
 * machine, and fleetwright-sidecar is the account kept apart from sessions
 * so they cannot reach the machine's key.
 */
private fun runAsProblem(typed: String): String? {
    val name = typed.trim()
    if (name.isEmpty()) return null
    if (!RUN_AS_PATTERN.matches(name)) return "Letters, digits, dot, dash and underscore, starting with a letter or underscore, up to 32."
    return when (name.lowercase()) {
        "root", "toor" -> "Not root. Name an account sessions can run as."
        "fleetwright-sidecar" -> "That account is Fleetwright's own. Name another."
        else -> null
    }
}

/**
 * What a journal is called on a button. The host's own words for each, from
 * LOG_SOURCES in logs.js, so a person who has read the CLI's answer recognises
 * the same service here.
 */
private fun logName(source: String): String = when (source) {
    "hub" -> "The session manager"
    "coordinator" -> "The fleet coordinator"
    "sidecar" -> "Fleetwright host"
    else -> source
}
