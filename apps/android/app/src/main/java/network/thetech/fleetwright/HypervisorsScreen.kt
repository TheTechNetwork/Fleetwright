package network.thetech.fleetwright

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.OutlinedTextField
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Every hypervisor of yours, of either kind, on one page, and the one way to
 * add another. Asked for: "unify the two hypervisor pages". Machines had Add a
 * hypervisor, Add Proxmox VE and a list of the Xen Orchestra pools this phone
 * holds, and nothing anywhere for a Proxmox VE cluster, whose token lives in
 * the vault and on boxes alone. The same page as iOS (HypervisorsView.swift).
 *
 * Each row is the same shape (RHYTHM 1, ListRow): its address, one short
 * status from a fixed set (`HypervisorWords.status`), and which kind. The why,
 * the machines and the counts are on its page, not in the row (the copy review
 * of 2026-11-06, finding 59). One that no machine can use, or a cluster too
 * old for the fleet, is not a row: it is a card with the attention ring, above
 * the rows, because it is asking for something.
 *
 * A SANDBOX PROVIDER IS LISTED HERE TOO (docs/api-engines.md), because this
 * is the page of places a machine can be made. Its row is the same shape and
 * says what it is: the provider's name where a hypervisor has its address,
 * and "Sandbox provider" where one says its kind. Adding one is a row of its
 * own under Add a hypervisor: it is a key and a list of templates, and
 * nothing is found at an address.
 *
 * SO IS ONE OF YOUR OWN MACHINES THAT MAKES MACHINES (docs/api-engines.md,
 * "A machine on a box of your own"), by its own name and as "One of your
 * machines". Nothing here adds one or takes one away: its operator turns it
 * on, on that machine. While it has no image to offer, its row says why in
 * the machine's own sentence, where another row has its one status.
 */
@Composable
internal fun HypervisorsScreen(
    settings: Settings,
    /** This phone's own pools: their pages read them phone-direct. */
    held: List<XoHandoff.Held>,
    onOpenPool: (String) -> Unit,
    /** Xen Orchestra's setup, with the address it was found at, if any. */
    onAddXo: (String?) -> Unit,
    /** Proxmox VE's setup, with the node it was found at, if any. */
    onAddProxmox: (String) -> Unit,
    /** The same setup with the datacenter firewall already on, for a cluster where it is off. */
    onTurnOnFirewall: (String) -> Unit,
    /** The same setup making the cluster its own machine, or making it again ([again]). */
    onMakeOwn: (String, Boolean) -> Unit = { node, _ -> onAddProxmox(node) },
    /** The same setup making the cluster an edge router, or making it again ([again]) the way it is ([blocks]). */
    onMakeEdge: (String, Boolean, Boolean, Boolean) -> Unit = { node, _, _, _ -> onAddProxmox(node) },
    onDismiss: () -> Unit,
) {
    var fleet by remember { mutableStateOf<List<Fleet.Hypervisor>?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var open by remember { mutableStateOf<HypervisorRow?>(null) }
    var choosing by remember { mutableStateOf(false) }
    // The sandbox provider's own page, open: its key and templates.
    var renting by remember { mutableStateOf(false) }
    var adding by remember { mutableStateOf("") }
    var finding by remember { mutableStateOf(false) }
    // Nothing answered as either: said above the two rows.
    var unknown by remember { mutableStateOf<String?>(null) }
    // Machines too old to check for Proxmox VE, named once, quietly.
    var note by remember { mutableStateOf<String?>(null) }
    // What answered last ("xo" or "pve"), so its row says so.
    var marked by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    // WHICH KIND, FOUND RATHER THAN ASKED. Asked for: "Instead of ask which
    // kind detect don't ask question you can find the answer to". The fleet's
    // machines look (`xoprobe`, which says whether Xen Orchestra answered and
    // whether Proxmox VE's API did), and so does this phone, at Proxmox VE's
    // port, because a node is often on a network only the phone reaches. Both
    // kinds are rows under the field the whole time: the one that answered is
    // marked and its setup opens; when nothing answers as either, the line
    // above the rows says so and the person picks. Same as iOS.
    fun find() {
        val at = adding.trim()
        if (at.isEmpty() || finding) return
        finding = true
        unknown = null
        note = null
        marked = null
        scope.launch {
            val (probes, phoneSees) = coroutineScope {
                val asked = async { runCatching { Fleet(settings).xoprobe(at).probes }.getOrNull() ?: emptyList() }
                val opens = async { HypervisorAddress.pveAnswers(at) }
                asked.await() to opens.await()
            }
            finding = false
            // THE ONE THAT ANSWERED is remembered first, so its row says so
            // when this screen is next open; the same test decides both.
            marked = if (probes.any { it.xo == true }) "xo" else if (probes.any { it.pve == true } || phoneSees) "pve" else null
            when {
                probes.any { it.xo == true } -> { choosing = false; onAddXo(at) }
                probes.any { it.pve == true } || phoneSees -> { choosing = false; onAddProxmox(HypervisorAddress.node(at)) }
                // A MACHINE THAT NEVER LOOKED is named, in one quiet line under
                // the answer, rather than counted among the ones that found nothing.
                else -> {
                    val didNotLook = probes.filter { it.pveLooked != true && it.through != "phone" }.map { it.hostId }
                    unknown = HypervisorWords.notFound(at)
                    note = if (didNotLook.isEmpty()) null else HypervisorWords.needsUpdate(didNotLook)
                }
            }
        }
    }

    LaunchedEffect(Unit) {
        // A FAILED ASK IS NOT "NONE": what was listed stays, and the page says
        // the fleet did not answer.
        Fleet(settings).hypervisors()
            .onSuccess { fleet = it; failed = false }
            .onFailure { failed = true }
        loaded = true
    }

    val rows = hypervisorRows(fleet, held)

    open?.let { row ->
        HypervisorPage(
            settings,
            row,
            onSetUpAgain = { open = null; onAddProxmox(HypervisorAddress.node(row.address)) },
            onTurnOnFirewall = { open = null; onTurnOnFirewall(HypervisorAddress.node(row.address)) },
            onMakeOwn = { again -> open = null; onMakeOwn(HypervisorAddress.node(row.address), again) },
            onMakeEdge = { again, blocks, pair -> open = null; onMakeEdge(HypervisorAddress.node(row.address), again, blocks, pair) },
            onDismiss = { open = null },
        )
        return
    }
    if (renting) {
        SandboxProviderScreen(settings, onDismiss = { renting = false })
        return
    }
    if (choosing) {
        FullScreen(title = "Add a hypervisor", onDismiss = { choosing = false }) {
            OutlinedTextField(
                value = adding,
                onValueChange = { adding = it; unknown = null; note = null },
                enabled = !finding,
                label = { Text("Host name or address") },
                singleLine = true,
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go),
                keyboardActions = KeyboardActions(onGo = { find() }),
                colors = fleetFieldColors(),
                modifier = Modifier.fillMaxWidth(),
            )
            PrimaryButton(if (finding) "Checking…" else "Find it", onClick = { find() }, enabled = adding.isNotBlank() && !finding)
            Hint(HypervisorWords.FIND_FOOTER)
            unknown?.let { Hint(it, Design.Palette.attention.now) }
            note?.let { Hint(it) }
            SectionHead("Which hypervisor is it")
            // TWO ROWS ON THE GROUND, a hairline between: a choice of which
            // setup to open is not something asking, so it is not a card.
            Column(Modifier.fillMaxWidth()) {
                ChoiceRow("Xen Orchestra", HypervisorWords.XO_CHOICE) { choosing = false; onAddXo(adding.trim()) }
                // THE ONE THAT ANSWERED says so under its row, quietly, in the ok colour.
                if (marked == "xo") Hint(HypervisorWords.FOUND_HERE, Design.Palette.ok.now)
                RowHairline()
                ChoiceRow("Proxmox VE", HypervisorWords.PVE_CHOICE) { choosing = false; onAddProxmox(HypervisorAddress.node(adding.trim())) }
                if (marked == "pve") Hint(HypervisorWords.FOUND_HERE, Design.Palette.ok.now)
            }
        }
        return
    }

    FullScreen(title = "Hypervisors", onDismiss = onDismiss) {
        when {
            !loaded -> Hint("Checking…")
            rows.isEmpty() -> {
                // THE TITLE KEEPS §7: a fleet that did not answer is not a fleet with
                // no hypervisors, and the title says which.
                SectionHead(if (failed) "Couldn't load hypervisors" else "No hypervisors yet")
                Hint(if (failed) HypervisorWords.FLEET_SILENT_EMPTY else HypervisorWords.NONE)
            }
        }
        if (loaded && failed && rows.isNotEmpty()) Hint(HypervisorWords.FLEET_SILENT, Design.Palette.attention.now)
        // ONLY WHAT IS ASKING IS A CARD (docs/design-system.md, "A card means
        // something is asking"). Every hypervisor was a card of one shape,
        // so a calm list of five was five panels and the one no machine can
        // use differed by a ring. Now the ones that want something (no
        // machine can use it, or a cluster too old for the fleet, or one of
        // your own machines that says why it has no image) are cards with
        // the attention ring, above, and the rest are rows (Rows.kt) on the
        // page's ground, as Machines draws its machines.
        val (asking, calm) = rows.partition { HypervisorWords.wantsSomething(it.fleet, it.onPhone) || it.ownProblem != null }
        val openRow: (HypervisorRow) -> Unit = { row -> if (row.onPhone) onOpenPool(row.address) else open = row }
        asking.forEach { row ->
            Column(
                Modifier
                    .fillMaxWidth()
                    .fleetCard(radius = Design.Radius.cardSmall, ring = Design.Palette.attention.now)
                    .clickable(onClickLabel = "Opens its page", role = Role.Button) { openRow(row) }
                    .heightIn(min = 48.dp)
                    .padding(Design.Space.groupTight),
                verticalArrangement = Arrangement.spacedBy(Design.Space.hair),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(row.title, style = Design.Style.bodyStrong, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
                    Text(row.kindName, style = Design.Style.label, color = Design.Palette.inkDim.now)
                }
                // ONE STATUS, never colour alone: the word changes with the
                // colour. `answered` keeps §7: a pool the fleet did not list
                // is waiting for a machine only when the fleet actually
                // answered, and Unknown when it did not.
                //
                // ONE OF YOUR OWN MACHINES WITH NO IMAGE YET says why, and
                // that sentence is its status: "Ready" over a machine that
                // is still building its image would be a claim nothing is
                // behind (C-5). Same as iOS.
                val problem = row.ownProblem
                if (problem != null) {
                    Text(problem, style = Design.Style.label, color = Design.Palette.attention.now)
                } else {
                    Text(
                        HypervisorWords.status(row.fleet, row.onPhone, answered = fleet != null),
                        style = Design.Style.label,
                        color = Design.Palette.attention.now,
                    )
                }
                lookedLine(settings, row)?.let { Text(it, style = Design.Style.label, color = Design.Palette.inkDim.now) }
            }
        }
        if (calm.isNotEmpty()) {
            Column(Modifier.fillMaxWidth()) {
                calm.forEachIndexed { i, row ->
                    if (i > 0) RowHairline()
                    val status = HypervisorWords.status(row.fleet, row.onPhone, answered = fleet != null)
                    // The console's marks: `+` ready, `?` not known yet,
                    // `.` waiting quietly for a machine to pick it up.
                    val (mark, tone) = when (status) {
                        HypervisorWords.READY -> "+" to Design.Palette.ok.now
                        HypervisorWords.WAITING -> "." to Design.Palette.inkDim.now
                        else -> "?" to Design.Palette.unsure.now
                    }
                    ListRow(
                        mark = mark,
                        tone = tone,
                        name = row.title,
                        state = status,
                        rest = listOfNotNull(row.kindName, lookedLine(settings, row)).joinToString(" · "),
                        onOpen = { openRow(row) },
                    )
                }
            }
        }
        // ONE WAY TO ADD, after the list, which is read every time; AND A
        // SANDBOX PROVIDER, which is a key and its templates rather than an
        // address to look at. The same row opens the kept one, to replace or
        // forget it. Two rows that open something, a hairline between.
        Column(Modifier.fillMaxWidth().padding(top = Design.Space.insideTight)) {
            OpenRow("Add a hypervisor") { choosing = true }
            RowHairline()
            OpenRow("Add a sandbox provider") { renting = true }
        }
    }
}

/**
 * HOW CURRENT ITS PAGE WILL BE, for a pool this phone reads itself: nothing
 * watches a pool while the app is closed, so the row says when this phone
 * last read it. Null for anything else.
 */
private fun lookedLine(settings: Settings, row: HypervisorRow): String? =
    if (row.onPhone) Manage.lastLooked(settings, row.address)?.let { HypervisorWords.updated(relative(it).toString()) } ?: HypervisorWords.NEVER_OPENED else null

/** One row: the fleet's word on a hypervisor, and whether this phone holds its pool. */
internal data class HypervisorRow(val address: String, val proxmox: Boolean, val fleet: Fleet.Hypervisor?, val onPhone: Boolean) {
    /** A sandbox provider, which only the fleet reports: a phone holds no pool of one. */
    val sandbox: Boolean get() = fleet?.onSandbox == true

    /** One of your own machines that makes machines, which the fleet lists as a place of the same kind and which is no provider. */
    val ownBox: Boolean get() = fleet?.onOwnBox == true

    /** Xen Orchestra pools first, then clusters, then providers. */
    val order: Int get() = if (sandbox) 2 else if (proxmox) 1 else 0

    /** What the row is called: a hypervisor by its address, a provider by its name, since "e2b" is nobody's address. */
    val title: String get() = if (sandbox) fleet?.provider ?: address else address

    /** Which kind it is, in the words a person knows it by. */
    val kindName: String get() = if (ownBox) SandboxWords.OWN_KIND else if (sandbox) SandboxWords.KIND else if (proxmox) "Proxmox VE" else "Xen Orchestra"

    /**
     * WHY ONE OF YOUR OWN MACHINES HAS NO IMAGE TO OFFER, in that machine's
     * words: it is building one, the build failed, or its hub did not
     * answer. It says so while it is reached as well, so this does not ask
     * whether it was. Null for every other row, whose machines' reasons are
     * on its page under Details.
     */
    val ownProblem: String?
        get() = if (ownBox) fleet?.boxes?.firstNotNullOfOrNull { box -> box.problem?.takeIf { it.isNotBlank() } } else null
}

/** The fleet's hypervisors, and this phone's pools the fleet does not list (no machine holds their token yet). */
internal fun hypervisorRows(fleet: List<Fleet.Hypervisor>?, held: List<XoHandoff.Held>): List<HypervisorRow> {
    val all = (fleet ?: emptyList()).filter { !it.onSandbox }.map { h ->
        HypervisorRow(h.address, h.onProxmox, h, !h.onProxmox && held.any { it.address == h.address })
    }.toMutableList()
    for (pool in held) if (all.none { !it.proxmox && it.address == pool.address }) all.add(HypervisorRow(pool.address, false, null, true))
    // A SANDBOX PROVIDER IS NEVER A POOL OF THIS PHONE'S, whatever its
    // address reads as, so it joins the list after the pools are matched:
    // its page is what the fleet saw and nothing else.
    for (h in fleet ?: emptyList()) if (h.onSandbox) all.add(HypervisorRow(h.address, false, h, false))
    return all.sortedWith(compareBy({ it.order }, { it.address }))
}

@Composable
private fun ChoiceRow(title: String, line: String, onClick: () -> Unit) {
    Column(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(role = Role.Button, onClick = onClick).padding(vertical = Design.Space.insideTight),
        verticalArrangement = Arrangement.spacedBy(Design.Space.hair),
    ) {
        Text(title, style = Design.Style.bodyStrong, color = Design.Palette.ink.now)
        Text(line, style = Design.Style.label, color = Design.Palette.inkDim.now)
    }
}

/**
 * One hypervisor the fleet reports: a Proxmox VE cluster, or a Xen Orchestra
 * pool this phone does not hold.
 *
 * THE SAME PAGE AS A POOL'S (PoolPage), part for part, because the two side by
 * side were "Two completely dif UIs": how it is first, the edge routers second
 * drawn by the very function a pool's page uses (EdgeCard), then what it is
 * made of under a heading, then what can be done in one section at the foot.
 * What differs is only what the hypervisor has: a cluster has machines that
 * reach it and its own machine where a pool has hosts and VMs. Same as iOS.
 *
 * MOTION: the router words crossfade on the card, which is all that moves.
 *
 * A SANDBOX PROVIDER'S PAGE IS THE SAME ONE WITH LESS ON IT: the sentence,
 * how many templates and machines, and each machine of yours that was given
 * its key with whether it reached the provider. It has no pools, no version,
 * no edge router and no machine of its own, and nothing here sets one up: its
 * key is replaced where it was added.
 *
 * ONE OF YOUR OWN MACHINES HAS THAT SHORT PAGE TOO, with images where a
 * provider has templates and one line saying whose switch it is. It offers
 * nothing: there is no key to replace or forget, and this app cannot turn it
 * on or off.
 */
@Composable
private fun HypervisorPage(settings: Settings, row: HypervisorRow, onSetUpAgain: () -> Unit, onTurnOnFirewall: () -> Unit, onMakeOwn: (Boolean) -> Unit, onMakeEdge: (Boolean, Boolean, Boolean) -> Unit, onDismiss: () -> Unit) {
    // HOW ITS EDGE ROUTERS ARE, as the machine reading them last did
    // (src/fleet/host/edge-watch.js, docs/proxmox.md "Watching it"), every
    // half minute while the page is open: the same report a Xen Orchestra
    // pool's card shows, found by the address. A cluster that says it has
    // none is not asked. Same as iOS.
    val edge = row.fleet?.edge
    // A provider has no edge router to read, so none is asked after.
    val asks = !row.sandbox && !(row.proxmox && edge != null && !edge.there)
    var edges by remember { mutableStateOf<Fleet.VmEdges?>(null) }
    var edgesAsked by remember { mutableStateOf(false) }
    var edgesFailed by remember { mutableStateOf(false) }
    var showingEdge by remember { mutableStateOf(false) }
    LaunchedEffect(row.address, asks) {
        if (!asks) return@LaunchedEffect
        while (true) {
            Fleet(settings).vmEdges()
                .onSuccess { all -> edges = all?.firstOrNull { it.address == row.address }; edgesFailed = false }
                .onFailure { edgesFailed = true }
            edgesAsked = true
            kotlinx.coroutines.delay(30_000)
        }
    }
    edges?.takeIf { showingEdge }?.let {
        EdgePage(it) { showingEdge = false }
        return
    }
    FullScreen(title = row.title, onDismiss = onDismiss) {
        // HOW IT IS: the verdict in a sentence, in its tone, as the page's
        // first line, and the facts the machines could tell under it, the
        // way a pool's page has who it signed in as and where its master
        // answers. On the page's ground: a page of one thing opens with its
        // state, not with a card around it.
        Column(
            Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
        ) {
            // ONE OF YOUR OWN MACHINES WITH NO IMAGE YET: its own sentence
            // on why, reached or not, where the verdict would be. "Ready. It
            // makes machines" is not so until it has an image (C-5).
            val problem = row.ownProblem
            if (problem != null) {
                SelectionContainer { Text(problem, style = Design.Style.body, color = Design.Palette.attention.now) }
            } else {
                val answer = HypervisorWords.answer(row.fleet)
                AnimatedContent(
                    targetState = answer,
                    transitionSpec = { fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change()) },
                    label = "hypervisor status",
                ) { words ->
                    Text(words, style = Design.Style.body, color = if (HypervisorWords.wantsSomething(row.fleet, row.onPhone)) Design.Palette.attention.now else Design.Palette.ink.now)
                }
            }
            row.fleet?.let { f -> HypervisorWords.facts(f).forEach { Text(it, style = Design.Style.label, color = Design.Palette.inkDim.now) } }
            // WHOSE SWITCH IT IS, for one of your own machines: no screen
            // here turns it on or off, so the page says who does and where.
            if (row.ownBox) Text(SandboxWords.ownSwitch(row.fleet?.provider), style = Design.Style.label, color = Design.Palette.inkDim.now)
            if (!row.proxmox && !row.sandbox && !row.onPhone) Text(HypervisorWords.XO_ELSEWHERE, style = Design.Style.label, color = Design.Palette.inkDim.now)
        }
        // THE EDGE ROUTERS, on a pool's card. A cluster says whether it has
        // routers and how they run, so its card is drawn from that, reading
        // or not; a pool here says nothing of them, so its card is drawn only
        // once a machine has read some. Unsaid by an older box: no card.
        if (row.proxmox && edge != null) {
            if (edge.there) {
                EdgeCard(
                    edges,
                    empty = if (!edgesAsked) HypervisorWords.CHECKING else if (edgesFailed) HypervisorWords.EDGE_UNCHECKED else HypervisorWords.EDGE_NO_READING,
                    note = HypervisorWords.edgeThere(edge.running, edge.blocks, edge.pair) to !edge.running,
                ) { showingEdge = true }
            } else {
                EdgeCard(null, empty = HypervisorWords.EDGE_NONE) {}
            }
        } else if (edges?.routers?.isNotEmpty() == true) {
            EdgeCard(edges, empty = "") { showingEdge = true }
        }
        // A ROUTER SHORT OF MEMORY, said directly under the card
        // (EdgeShortPrompt). The button is drawn where this page already
        // offers to make the router again, a cluster that says its router is
        // there, and goes to that same setup with the same options. A Xen
        // Orchestra pool read from here is one this phone has no token for,
        // so there is nothing a button could send: the sentence alone (C-2).
        // Same as iOS.
        EdgeShortPrompt(edges, onFix = if (row.proxmox && edge != null && edge.there) ({ onMakeEdge(true, edge.blocks, edge.pair) }) else null)
        // THE MACHINES THAT CHECKED IT, one row each on the ground with a
        // hairline between, under their heading as a pool's hosts are: the
        // name, the one word beside it, and the machine's own words on why
        // under Details. Nothing here opens, and nothing asks.
        SectionHead(HypervisorWords.MACHINES_HEADER)
        val boxes = row.fleet?.boxes ?: emptyList()
        if (boxes.isEmpty()) Hint(HypervisorWords.NO_BOX)
        boxes.forEachIndexed { i, box ->
            if (i > 0) RowHairline()
            Column(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(vertical = Design.Space.insideTight),
                verticalArrangement = Arrangement.spacedBy(Design.Space.hair),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(box.hostId, style = Design.Style.bodyStrong, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
                    Text(
                        HypervisorWords.reach(box.reachable),
                        style = Design.Style.label,
                        color = when (box.reachable) {
                            true -> Design.Palette.ok.now
                            false -> Design.Palette.attention.now
                            null -> Design.Palette.inkDim.now
                        },
                    )
                }
                // THE MACHINE'S OWN WORDS on why, under Details: the row's
                // verdict is the word beside the name, and the sentence is
                // the mechanism (docs/design-system.md, Words). Same as iOS.
                // One of your own machines says it at the head of this page
                // instead, in the open, so it is not said twice.
                if (!row.ownBox) box.problem?.takeIf { it.isNotBlank() }?.let { Details(it) }
            }
        }
        // ITS OWN MACHINE (docs/proxmox.md), a line under its heading.
        // Unsaid by an older box, so nothing is drawn. Same as iOS.
        val own = row.fleet?.holder
        if (row.proxmox && own != null) {
            SectionHead(HypervisorWords.OWN_HEADER)
            Column(Modifier.fillMaxWidth().heightIn(min = 48.dp)) {
                if (own.name != null) {
                    Text(HypervisorWords.ownThere(own.name, own.running), style = Design.Style.body, color = if (own.running) Design.Palette.ink.now else Design.Palette.attention.now)
                } else {
                    Text(HypervisorWords.OWN_NONE, style = Design.Style.body, color = Design.Palette.inkDim.now)
                }
            }
        }
        // WHAT CAN BE DONE, in one section at the foot as on a pool's page,
        // with what each costs under it where it costs something. All of
        // them are the same setup with the address filled in and an option
        // already on, so each is a row that opens it, a hairline between.
        if (row.proxmox) {
            Column(Modifier.fillMaxWidth().padding(top = Design.Space.insideTight)) {
                if (edge != null) {
                    ActionRow(
                        if (edge.there) HypervisorWords.MAKE_EDGE_AGAIN else HypervisorWords.MAKE_EDGE,
                        if (edge.there) HypervisorWords.MAKE_EDGE_AGAIN_FOOTER else null,
                    ) { onMakeEdge(edge.there, edge.blocks, edge.pair) }
                    RowHairline()
                }
                if (own != null) {
                    ActionRow(
                        if (own.name != null) HypervisorWords.MAKE_OWN_AGAIN else HypervisorWords.MAKE_OWN,
                        if (own.name != null) HypervisorWords.MAKE_OWN_AGAIN_FOOTER else null,
                    ) { onMakeOwn(own.name != null) }
                    RowHairline()
                }
                // THE FIREWALL, where it is off.
                if (row.fleet?.fenced == false) {
                    ActionRow(HypervisorWords.TURN_ON_FIREWALL, null, onTurnOnFirewall)
                    RowHairline()
                }
                // THE SAME SETUP, again: it finds what it made, keeps the
                // image, and issues new access.
                ActionRow(HypervisorWords.SET_UP_AGAIN, HypervisorWords.AGAIN_FOOTER, onSetUpAgain)
            }
        }
    }
}

/** One thing the page can do: the label and a chevron, and what it costs under them when it costs something, all one 48dp target. */
@Composable
private fun ActionRow(label: String, cost: String?, onClick: () -> Unit) {
    Column(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(vertical = Design.Space.insideTight),
        verticalArrangement = Arrangement.spacedBy(Design.Space.hair),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(label, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
            Text("  ›", style = Design.Style.body, color = Design.Palette.inkDim.now)
        }
        cost?.let { Text(it, style = Design.Style.label, color = Design.Palette.inkDim.now) }
    }
}

/**
 * The page's words, the same on iOS (HypervisorsView.swift); test/hypervisors-in-apps.test.js holds them equal.
 *
 * THREE LEVELS, from the copy review of 2026-11-06: a row says a verdict in a
 * word or three, a page says the result in a sentence and offers at most one
 * action, and the mechanism is not on this screen at all. §7 of
 * docs/psychology.md survives as a word: "cannot tell" is `Unknown` or `Not
 * checked`, never a sentence naming what did not answer, and never "none".
 */
object HypervisorWords {
    const val NONE = "Add one. Machines that can reach it make machines on it for your sessions."
    const val FLEET_SILENT = "Your fleet didn't answer. Only pools on this phone are shown."
    const val FLEET_SILENT_EMPTY = "Your fleet didn't answer, and this phone has no pool of its own."
    const val NO_BOX = "None yet"
    const val MACHINES_HEADER = "Machines"
    const val SET_UP_AGAIN = "Set it up again"
    const val TURN_ON_FIREWALL = "Turn on the datacenter firewall"
    const val AGAIN_FOOTER = "Keeps what it made; the old access stops working."
    // ITS OWN MACHINE, the same words on iOS (HypervisorsView.swift).
    const val OWN_HEADER = "Its own machine"
    const val OWN_NONE = "None. Your machines with its access manage it while they’re on."
    const val MAKE_OWN = "Make its own machine"
    const val MAKE_OWN_AGAIN = "Make its own machine again"
    const val MAKE_OWN_AGAIN_FOOTER = "Replaces it with a fresh one. Its disk is erased."
    const val EDGE_NONE = "None. Its machines are behind the cluster’s firewall alone."
    const val MAKE_EDGE = "Make the edge router"
    const val MAKE_EDGE_AGAIN = "Make the edge router again"
    const val MAKE_EDGE_AGAIN_FOOTER = "Builds a fresh one. Machines have no internet access while it starts."
    // HOW IT IS, read by the cluster's own machine (docs/proxmox.md, "Watching it").
    const val EDGE_NO_READING = "No reading yet. The cluster’s own machine reads it once it’s up and approved."
    const val EDGE_UNCHECKED = "Couldn’t check the edge router."
    fun edgeThere(running: Boolean, blocks: Boolean, pair: Boolean = false): String =
        if (pair) (if (running) (if (blocks) "Two running, dropping what their threat rules match" else "Two running, logging what their threat rules match") else "Both off. Setting it up again starts them.")
        else if (running) (if (blocks) "Running, dropping what its threat rules match" else "Running, logging what its threat rules match") else "Off. Setting it up again starts it."
    fun ownThere(name: String, running: Boolean): String = if (running) "$name, running" else "$name, off. Setting it up again starts it."
    const val XO_ELSEWHERE = "Its page opens on the phone that set it up."
    const val XO_CHOICE = "A pool of XCP-ng hosts, through Xen Orchestra."
    const val PVE_CHOICE = "A Proxmox VE 9 node or cluster, set up over SSH."
    const val FIND_FOOTER = "Fleetwright checks what answers there and opens the right setup."
    const val FOUND_HERE = "Found at this address"
    const val NEVER_OPENED = "Never opened"

    /** THE ROW'S ONE STATUS, from a fixed set. Trouble is the three that wear the attention colour (`wantsSomething`); the rest are calm. */
    const val READY = "Ready"
    const val CANT_REACH = "Can't reach"
    const val WAITING = "Waiting for a machine"
    const val NEEDS_PVE9 = "Needs Proxmox VE 9"
    const val CHECKING = "Checking"
    const val UNKNOWN = "Unknown"

    /** When this phone last read a pool it holds, for the row. */
    fun updated(time: String) = "Updated $time"

    /** Nothing answered as either kind: the one line above the two rows. */
    fun notFound(address: String) =
        "Couldn't tell what's at $address. Pick one."

    /** Some machines never checked for Proxmox VE: their Fleetwright is older than that check. Named once, quietly, under the answer. */
    fun needsUpdate(machines: List<String>): String =
        "${machines.joinToString(", ")} ${if (machines.size == 1) "needs" else "need"} an update to check for Proxmox VE."

    /** One machine's word on the page: null is "has not checked", never "no". */
    fun reach(reachable: Boolean?): String = when (reachable) {
        true -> "Reached"
        false -> "Can't reach"
        null -> "Not checked"
    }

    /**
     * The row's status. `answered` is whether the fleet sent its list at all: a
     * pool of this phone's the fleet did not list is waiting for a machine only
     * when the fleet said so by leaving it out (§7).
     */
    fun status(h: Fleet.Hypervisor?, onPhone: Boolean, answered: Boolean): String {
        if (h == null) return if (answered && onPhone) WAITING else UNKNOWN
        if (h.boxes.isEmpty()) return WAITING
        if (h.boxes.any { it.reachable == true }) return if (h.onProxmox && h.supported == false) NEEDS_PVE9 else READY
        if (h.boxes.any { it.reachable == false }) return CANT_REACH
        return CHECKING
    }

    /** The page's one sentence: the same verdict as the row, and the one fact that makes it so. */
    fun answer(h: Fleet.Hypervisor?): String {
        if (h == null) return "Unknown. Your fleet said nothing about it."
        if (h.boxes.isEmpty()) return "Waiting for a machine to pick it up."
        val reached = h.boxes.filter { it.reachable == true }.map { it.hostId }
        if (reached.isNotEmpty()) {
            if (h.onProxmox && h.supported == false) return "Needs Proxmox VE 9. No machine is made on it."
            return "Ready. ${reached.joinToString(", ")} ${if (reached.size == 1) "makes" else "make"} machines on it."
        }
        if (h.boxes.any { it.reachable == false }) return "Can't reach it. No machine got through."
        return "Checking. No machine has checked it yet."
    }

    /** Whether the row wears the attention ring: nothing of the fleet's can use it, or the cluster is too old. Checking is not trouble. */
    fun wantsSomething(h: Fleet.Hypervisor?, onPhone: Boolean): Boolean {
        if (h == null) return !onPhone
        if (h.boxes.isEmpty()) return true
        if (h.boxes.any { it.reachable == true }) return h.onProxmox && h.supported == false
        return h.boxes.any { it.reachable == false }
    }

    /** The facts the machines could tell, each said only when known, each a short line. Whether the cluster is new enough is the headline's, not repeated here. */
    fun facts(h: Fleet.Hypervisor): List<String> {
        val lines = mutableListOf<String>()
        h.version?.let { lines.add(if (h.onProxmox) "Proxmox VE $it" else "Version $it") }
        if (h.pools.isNotEmpty()) lines.add("${if (h.onProxmox) "Pool" else "Pools"}: ${h.pools.joinToString(", ")}")
        if (h.onProxmox) {
            when (h.fenced) {
                true -> lines.add("Datacenter firewall on")
                false -> lines.add("Datacenter firewall off: machines only on networks you chose")
                null -> {}
            }
        }
        // A provider has templates where a hypervisor has images, and so
        // has one of your own machines: what it makes a machine from is an
        // image it built, and nobody's template.
        h.images?.let { lines.add(if (h.onSandbox && !h.onOwnBox) SandboxWords.templates(it) else if (it == 1) "1 image" else "$it images") }
        h.machines?.let { lines.add(if (it == 1) "1 machine made on it" else "$it machines made on it") }
        return lines
    }
}

/** An address as Add a hypervisor reads it. The same as iOS (HypervisorAddress). */
internal object HypervisorAddress {
    /** The host, without a port, as the Proxmox VE setup takes it (it is what SSH is pointed at). */
    fun node(address: String): String = split(address).first

    fun split(address: String): Pair<String, Int?> {
        if (address.startsWith("[")) {
            val close = address.indexOf(']')
            if (close > 0) {
                val rest = address.substring(close + 1)
                return address.substring(1, close) to (if (rest.startsWith(":")) rest.drop(1).toIntOrNull() else null)
            }
        }
        val parts = address.split(":")
        if (parts.size == 2) parts[1].toIntOrNull()?.let { return parts[0] to it }
        return address to null
    }

    /**
     * WHETHER PROXMOX VE'S PORT TAKES A CONNECTION from this phone: a TCP
     * connection to 8006 (or the port the address names, unless it is 443,
     * Xen Orchestra's), closed as soon as it opens. Nothing is sent, so no
     * certificate is involved; the setup checks the node itself over SSH.
     */
    suspend fun pveAnswers(address: String): Boolean = withContext(Dispatchers.IO) {
        val (host, named) = split(address)
        val port = named?.takeIf { it != 443 } ?: 8006
        if (host.isBlank()) return@withContext false
        runCatching {
            java.net.Socket().use { it.connect(java.net.InetSocketAddress(host, port), 3_000) }
            true
        }.getOrDefault(false)
    }
}
