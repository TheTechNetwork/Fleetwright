import Network
import SwiftUI

/// Every hypervisor of yours, of either kind, on one page, and the one way to
/// add another. Asked for: "unify the two hypervisor pages". The Machines tab
/// had "Add a hypervisor", "Add Proxmox VE" and a list of the Xen Orchestra
/// pools this phone holds, and nothing anywhere for a Proxmox VE cluster,
/// whose token lives in the vault and on the boxes alone. A cluster the boxes
/// could not use was invisible for hours that way.
///
/// WHAT THIS PAGE IS FOR: is each hypervisor usable, and if not, why. So each
/// row is the same shape (RHYTHM 1): its address, one short status from a
/// fixed set (`HypervisorWords.status`), and which kind it is. The why, the
/// machines and the counts are on its page, not in the row (the copy review
/// of 2026-11-06, finding 59).
///
/// A CARD MEANS IT IS ASKING (docs/design-system.md). A hypervisor no machine
/// can use, one waiting for a machine the fleet said it has none of, a
/// cluster too old for the fleet (`HypervisorWords.wantsSomething`), and one
/// of your own machines that says why it has no image yet (`ownProblem`): each
/// is a card with the attention ring, above the rest. Every other one is a
/// row (ListRow) on the page's ground with a hairline between. It was a card
/// of one shape for every hypervisor, the usable as heavy as the broken.
///
/// A SANDBOX PROVIDER IS LISTED HERE TOO (docs/api-engines.md), because this
/// is the page of places a machine can be made. Its row is the same shape
/// and says what it is: the provider's name where a hypervisor has its
/// address, and "Sandbox provider" where one says its kind. Adding one is a
/// row of its own under Add a hypervisor: it is a key and a list of
/// templates, and nothing is found at an address.
///
/// SO IS ONE OF YOUR OWN MACHINES THAT MAKES MACHINES (docs/api-engines.md,
/// "A machine on a box of your own"), by its own name and as "One of your
/// machines". Nothing here adds one or takes one away: its operator turns
/// it on, on that machine. While it has no image to offer, its row says why
/// in the machine's own sentence, where another row has its one status.
struct HypervisorsView: View {
    let settings: Settings

    /// The Xen Orchestra pools this phone holds a token for: their pages read
    /// the pool phone-direct with it.
    @State private var held: [XOSetupHandoff.Held] = []
    /// What the fleet says: nil before the first answer, and after one from a
    /// coordinator too old to send the list.
    @State private var fleet: [Fleet.Hypervisor]?
    @State private var loaded = false
    @State private var failed = false
    /// The hypervisor a row or a card opened; the List pushes its page.
    @State private var showing: Row?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// One row per hypervisor: the fleet's, and this phone's pools the fleet
    /// does not list (no machine holds their token yet).
    private var rows: [Row] {
        var all = (fleet ?? []).filter { !$0.onSandbox }.map { h in Row(address: h.address, proxmox: h.onProxmox, fleet: h, onPhone: !h.onProxmox && held.contains { $0.address == h.address }) }
        for pool in held where !all.contains(where: { !$0.proxmox && $0.address == pool.address }) {
            all.append(Row(address: pool.address, proxmox: false, fleet: nil, onPhone: true))
        }
        // A SANDBOX PROVIDER IS NEVER A POOL OF THIS PHONE'S, whatever its
        // address reads as, so it joins the list after the pools are
        // matched: its page is what the fleet saw and nothing else.
        all += (fleet ?? []).filter(\.onSandbox).map { h in Row(address: h.address, proxmox: false, fleet: h, onPhone: false) }
        return all.sorted { ($0.order, $0.address) < ($1.order, $1.address) }
    }

    struct Row: Identifiable, Hashable {
        let address: String
        let proxmox: Bool
        let fleet: Fleet.Hypervisor?
        let onPhone: Bool
        var id: String { "\(sandbox ? "sandbox" : proxmox ? "proxmox" : "xo") \(address)" }

        /// A sandbox provider, which only the fleet reports: a phone holds
        /// no pool of one.
        var sandbox: Bool { fleet?.onSandbox == true }
        /// One of your own machines that makes machines, which the fleet
        /// lists as a place of the same kind and which is no provider.
        var ownBox: Bool { fleet?.onOwnBox == true }
        /// Xen Orchestra pools first, then clusters, then providers.
        var order: Int { sandbox ? 2 : proxmox ? 1 : 0 }
        /// What the row is called: a hypervisor by its address, a provider
        /// by its name, since "e2b" is nobody's address.
        var title: String { sandbox ? (fleet?.provider ?? address) : address }
        /// Which kind it is, in the words a person knows it by.
        var kindName: String { ownBox ? SandboxWords.ownKind : sandbox ? SandboxWords.kind : proxmox ? "Proxmox VE" : "Xen Orchestra" }
        /// WHY ONE OF YOUR OWN MACHINES HAS NO IMAGE TO OFFER, in that
        /// machine's words: it is building one, the build failed, or its hub
        /// did not answer. It says so while it is reached as well, so this
        /// does not ask whether it was. Nil for every other row, whose
        /// machines' reasons are on its page under Details.
        var ownProblem: String? {
            guard ownBox else { return nil }
            return fleet?.boxes.compactMap { $0.problem }.first { !$0.isEmpty }
        }
        /// WHETHER IT IS ASKING FOR A LOOK, which makes it a card with the
        /// attention ring on the list and on its page: nothing of the
        /// fleet's can use it (`wantsSomething`), or one of your own
        /// machines says why it has no image yet.
        var asksForALook: Bool {
            HypervisorWords.wantsSomething(fleet, onPhone: onPhone) || ownProblem != nil
        }
    }

    var body: some View {
        List {
            if !loaded {
                Text("Checking…")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fleetRow()
            } else if rows.isEmpty {
                ContentUnavailableView {
                    // THE TITLE KEEPS §7: a fleet that did not answer is not a fleet with
                    // no hypervisors, and the title says which.
                    Label(failed ? "Couldn't load hypervisors" : "No hypervisors yet", systemImage: "square.stack.3d.up")
                } description: {
                    Text(failed ? HypervisorWords.fleetSilentEmpty : HypervisorWords.none)
                }
                .fleetRow()
            }
            if loaded && failed && !rows.isEmpty {
                Text(HypervisorWords.fleetSilent)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.attention)
                    .fleetRow()
            }
            // WHAT IS ASKING FIRST, a card each, in the list's order.
            ForEach(rows.filter(\.asksForALook)) { row in
                Button { showing = row } label: { card(row) }
                    .buttonStyle(.plain)
                    .fleetCard(radius: Design.Radius.cardSmall, ring: Design.Palette.attention.opacity(0.55))
                    .fleetRow()
            }
            // THEN THE CALM ONES, as rows: one List row, a hairline between.
            let calm = rows.filter { !$0.asksForALook }
            if !calm.isEmpty {
                VStack(spacing: 0) {
                    ForEach(calm) { row in
                        if row.id != calm.first?.id { RowHairline() }
                        calmRow(row)
                    }
                }
                .fleetRow()
            }
            // ONE WAY TO ADD, after the list, which is read every time: a
            // row that opens the setup, its words in the accent.
            NavigationLink {
                AddHypervisorChoiceView(settings: settings)
            } label: {
                Label("Add a hypervisor", systemImage: "plus")
                    .fleetType(.body)
                    .foregroundStyle(Design.Palette.accent)
                    .frame(minHeight: 44)
            }
            .fleetRow()
            // AND A SANDBOX PROVIDER, which is a key and its templates
            // rather than an address to look at. The same row opens the
            // kept one, to replace or forget it.
            NavigationLink {
                SandboxProviderView(settings: settings)
            } label: {
                Label("Add a sandbox provider", systemImage: "plus")
                    .fleetType(.body)
                    .foregroundStyle(Design.Palette.accent)
                    .frame(minHeight: 44)
            }
            .fleetRow()
        }
        .listStyle(.plain)
        .listRowSpacing(Design.Space.groupTight)
        .fleetPage()
        .navigationTitle("Hypervisors")
        .navigationDestination(item: $showing) { row in page(row) }
        .refreshable { await load() }
        .task { await load() }
    }

    /// A calm hypervisor as a row: its name, its one status first in words,
    /// then which kind it is and, for a pool this phone reads itself, when it
    /// last did. The mark agrees with the word: a tick for Ready, a question
    /// mark for Unknown, an hourglass for anything still on its way.
    private func calmRow(_ row: Row) -> some View {
        let status = HypervisorWords.status(row.fleet, onPhone: row.onPhone, answered: fleet != nil)
        let mark: String
        let tone: Color
        switch status {
        case HypervisorWords.ready:
            mark = "checkmark.circle"
            tone = Design.Palette.ok
        case HypervisorWords.unknown:
            mark = "questionmark.circle"
            tone = Design.Palette.unsure
        default:
            mark = "hourglass"
            tone = Design.Palette.inkDim
        }
        return ListRow(mark: mark, tone: tone, name: row.title, state: status,
                       rest: ([row.kindName] + (row.onPhone ? [lookedLine(row)] : [])).joined(separator: " · "),
                       action: { showing = row })
            .accessibilityHint("Opens its page")
    }

    /// HOW CURRENT ITS PAGE WILL BE, for a pool this phone reads itself:
    /// nothing watches a pool while the app is closed, so the row says when
    /// this phone last read it rather than letting the page's first frame
    /// pass for now.
    private func lookedLine(_ row: Row) -> String {
        Manage.lastLooked(row.address).map { HypervisorWords.updated(relativeTime($0.timeIntervalSince1970 * 1000)) }
            ?? HypervisorWords.neverOpened
    }

    @ViewBuilder private func page(_ row: Row) -> some View {
        // A POOL THIS PHONE HOLDS opens its own page, which reads the pool
        // with the token kept here; everything else opens what the fleet saw.
        if row.onPhone, let pool = held.first(where: { $0.address == row.address }) {
            PoolManageView(settings: settings, pool: pool)
        } else {
            HypervisorPageView(settings: settings, row: row)
        }
    }

    /// A hypervisor that is asking, as a card: its name and a way in, its
    /// kind, then its status in the attention tone.
    private func card(_ row: Row) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
                Text(row.title)
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
                Image(systemName: "chevron.right")
                    .fleetType(.micro)
                    .foregroundStyle(Design.Palette.inkDim)
                    .accessibilityHidden(true)
                Spacer(minLength: 0)
                Text(row.kindName)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
            // ONE STATUS, never colour alone: the word changes with the colour.
            // `answered` keeps §7: a pool the fleet did not list is waiting for
            // a machine only when the fleet actually answered, and Unknown
            // when it did not.
            //
            // ONE OF YOUR OWN MACHINES WITH NO IMAGE YET says why, and that
            // sentence is its status: "Ready" over a machine that is still
            // building its image would be a claim nothing is behind (C-5).
            if let problem = row.ownProblem {
                Text(problem)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.attention)
            } else {
                Text(HypervisorWords.status(row.fleet, onPhone: row.onPhone, answered: fleet != nil))
                    .fleetType(.label)
                    .foregroundStyle(HypervisorWords.wantsSomething(row.fleet, onPhone: row.onPhone) ? Design.Palette.attention : Design.Palette.inkDim)
            }
            // HOW CURRENT ITS PAGE WILL BE, as on a row (`lookedLine`).
            if row.onPhone {
                Text(lookedLine(row))
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
        }
        .frame(minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens its page")
    }

    @MainActor
    private func load() async {
        held = XOSetupHandoff.heldPools()
        do {
            let got = try await Fleet(settings: settings).hypervisors()
            withAnimation(Design.Motion.settle(reduceMotion)) {
                fleet = got
                failed = false
                loaded = true
            }
        } catch {
            // A FAILED ASK IS NOT "NONE": what was listed stays, and the page
            // says the fleet did not answer.
            withAnimation(Design.Motion.settle(reduceMotion)) {
                failed = true
                loaded = true
            }
        }
    }
}

/// One hypervisor the fleet reports: a Proxmox VE cluster, or a Xen
/// Orchestra pool this phone does not hold.
///
/// THE SAME PAGE AS A POOL'S (PoolManageView), part for part, because the
/// two side by side were "Two completely dif UIs": how it is first, the edge
/// routers second in the very section a pool's page has (EdgeRoutersCard),
/// then what it is made of under a heading, then what can be done at the
/// foot. What differs is only what the hypervisor has: a cluster has machines
/// that reach it and its own machine where a pool has hosts and VMs.
///
/// ONE CARD AT MOST, AND ONLY FOR WHAT IS ASKING: the verdict, when nothing
/// can use the hypervisor (the same test that rings its card on the list),
/// a router in trouble or short of memory. Everything else is on the page's
/// ground: the machines that checked it as lines with a hairline between,
/// its own machine as a line, and what can be done as rows that open their
/// setup, words in the accent. They were each a card of one shape.
///
/// MOTION: the router words and the verdict crossfade, which is all that moves.
///
/// A SANDBOX PROVIDER'S PAGE IS THE SAME ONE WITH LESS ON IT: the sentence,
/// how many templates and machines, and each machine of yours that was
/// given its key with whether it reached the provider. It has no pools, no
/// version, no edge router and no machine of its own, and nothing here sets
/// one up: its key is replaced where it was added.
///
/// ONE OF YOUR OWN MACHINES HAS THAT SHORT PAGE TOO, with images where a
/// provider has templates and one line saying whose switch it is. It offers
/// nothing: there is no key to replace or forget, and this app cannot turn
/// it on or off.
struct HypervisorPageView: View {
    let settings: Settings
    let row: HypervisorsView.Row
    /// HOW ITS EDGE ROUTERS ARE, as the machine reading them last did
    /// (src/fleet/host/edge-watch.js, docs/proxmox.md "Watching it"): the
    /// same report a Xen Orchestra pool's card shows, found by the address.
    /// Nil before asking and when no machine reads them, said apart by
    /// `edgesAsked`.
    @State private var edges: Fleet.VMEdges?
    @State private var edgesAsked = false
    @State private var edgesFailed = false
    /// The routers' own page, opened from their rows or their card.
    @State private var routersPage: Fleet.VMEdges?

    var body: some View {
        List {
            statusCard
                .fleetRow()
            if let card = edgeCard {
                card
                    .fleetRow()
                edgeShort
            }
            machines
            ownMachine
            actions
        }
        .listStyle(.plain)
        .listRowSpacing(Design.Space.groupTight)
        .fleetPage()
        .navigationTitle(row.title)
        .edgeRoutersPage($routersPage)
        .refreshable { await loadEdges() }
        // THE ROUTERS, every half minute while the page is open, as on a
        // pool's page: the machine reading them does so on the same beat.
        .task {
            while !Task.isCancelled {
                await loadEdges()
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }

    // MARK: How it is

    /// The verdict in a sentence, and the facts the machines could tell
    /// under it, the way a pool's page has who it signed in as and where its
    /// master answers. A card with the attention ring when it is asking (the
    /// list's own test, `wantsSomething`, or one of your own machines saying
    /// why it has no image); otherwise the page's first lines, on its ground.
    @ViewBuilder
    private var statusCard: some View {
        if row.asksForALook {
            status.fleetCard(radius: Design.Radius.cardSmall, ring: Design.Palette.attention.opacity(0.55))
        } else {
            status
        }
    }

    private var status: some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            // ONE OF YOUR OWN MACHINES WITH NO IMAGE YET: its own sentence
            // on why, reached or not, where the verdict would be. "Ready.
            // It makes machines" is not so until it has an image (C-5).
            if let problem = row.ownProblem {
                Text(problem)
                    .fleetType(.body)
                    .foregroundStyle(Design.Palette.attention)
                    .textSelection(.enabled)
            } else {
                Text(HypervisorWords.answer(row.fleet))
                    .fleetType(.body)
                    .foregroundStyle(HypervisorWords.wantsSomething(row.fleet, onPhone: row.onPhone) ? Design.Palette.attention : Design.Palette.ink)
                    .contentTransition(.opacity)
                    .animation(Design.Motion.change, value: HypervisorWords.answer(row.fleet))
            }
            ForEach(row.fleet.map(HypervisorWords.facts) ?? [], id: \.self) { line in
                Text(line)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
            // WHOSE SWITCH IT IS, for one of your own machines: no screen
            // here turns it on or off, so the page says who does and where.
            if row.ownBox {
                Text(SandboxWords.ownSwitch(row.fleet?.provider))
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
            if !row.proxmox && !row.sandbox && !row.onPhone {
                Text(HypervisorWords.xoElsewhere)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(minHeight: 44, alignment: .leading)
    }

    // MARK: The edge routers

    /// A cluster says whether it has routers and how they run, so its card is
    /// drawn from that, reading or not; a pool here says nothing of them, so
    /// its card is drawn only once a machine has read some. Unsaid by an
    /// older box, so nothing is drawn.
    private var edgeCard: EdgeRoutersCard? {
        if row.proxmox, let edge = row.fleet?.edge {
            switch edge {
            case let .there(running, blocks, pair):
                return EdgeRoutersCard(
                    edges: edges,
                    note: (HypervisorWords.edgeThere(running: running, blocks: blocks, pair: pair), !running),
                    empty: edgesAsked ? (edgesFailed ? HypervisorWords.edgeUnchecked : HypervisorWords.edgeNoReading) : HypervisorWords.checking,
                    open: { routersPage = $0 }
                )
            case .none:
                return EdgeRoutersCard(edges: nil, empty: HypervisorWords.edgeNone, open: { routersPage = $0 })
            }
        }
        if let e = edges, !e.routers.isEmpty { return EdgeRoutersCard(edges: e, empty: "", open: { routersPage = $0 }) }
        return nil
    }

    private var asksEdges: Bool {
        // A provider has no edge router to read, so none is asked after.
        if row.sandbox { return false }
        if row.proxmox, case .none? = row.fleet?.edge { return false }
        return true
    }

    /// A ROUTER SHORT OF MEMORY, said directly under the card (EdgeShortPrompt).
    /// The button is drawn where this page already offers to make the
    /// router again, a cluster that says its router is there, and goes to
    /// that same setup with the same options (`edgeAgain`). A Xen Orchestra
    /// pool read from here is one this phone has no token for, so there is
    /// nothing a button could send: the sentence alone (C-2).
    @ViewBuilder
    private var edgeShort: some View {
        let short = edges?.routers.filter { $0.short } ?? []
        if !short.isEmpty {
            if row.proxmox, case let .there(_, blocks, pair)? = row.fleet?.edge {
                EdgeShortPrompt(short: short, offers: true) {
                    edgeAgain(blocks: blocks, pair: pair)
                }
                .fleetRow()
            } else {
                EdgeShortPrompt(short: short, offers: false) { EmptyView() }
                    .fleetRow()
            }
        }
    }

    /// The setup that makes the cluster's edge router again as it is,
    /// dropping or not, one or two of them: where Make the edge router again
    /// goes, and the one button under a router short of memory.
    private func edgeAgain(blocks: Bool, pair: Bool) -> AddProxmoxView {
        AddProxmoxView(settings: settings, startNode: HypervisorAddress.node(row.address), startOptions: ProxmoxOptions(edge: true, edgeBlock: blocks ? true : nil, edgeAgain: true, edgePair: pair ? true : nil))
    }

    private func loadEdges() async {
        guard asksEdges else { return }
        do {
            edges = try await Fleet(settings: settings).vmEdges()?.first { $0.address == row.address }
            edgesFailed = false
        } catch {
            edgesFailed = true
        }
        edgesAsked = true
    }

    // MARK: What it is made of

    /// The machines that checked it, under their heading as a pool's hosts
    /// are: the name, the one word beside it, and the machine's own words on
    /// why under Details. One List row, a hairline between each: a machine
    /// here opens nothing, so it is a line of facts rather than a ListRow,
    /// and the verdict above is where a machine that cannot reach it is
    /// said to matter.
    @ViewBuilder
    private var machines: some View {
        SectionHead(HypervisorWords.machinesHeader)
            .accessibilityAddTraits(.isHeader)
            .padding(.top, Design.Space.insideTight)
            .fleetRow()
        let boxes = row.fleet?.boxes ?? []
        if boxes.isEmpty {
            Text(HypervisorWords.noBox)
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
                .fleetRow()
        }
        if !boxes.isEmpty {
            VStack(spacing: 0) {
                ForEach(boxes, id: \.hostId) { box in
                    if box.hostId != boxes.first?.hostId { RowHairline() }
                    boxLine(box)
                }
            }
            .fleetRow()
        }
    }

    private func boxLine(_ box: Fleet.Hypervisor.Box) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
                Text(box.hostId)
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
                Spacer(minLength: 0)
                Text(HypervisorWords.reach(box.reachable))
                    .fleetType(.label)
                    .foregroundStyle(box.reachable == true ? Design.Palette.ok : box.reachable == false ? Design.Palette.attention : Design.Palette.inkDim)
                    .contentTransition(.opacity)
                    .animation(Design.Motion.change, value: box.reachable)
            }
            // THE MACHINE'S OWN WORDS on why, under Details: the row's
            // verdict is the word beside the name, and the sentence is the
            // mechanism (docs/design-system.md, Words), selectable because
            // it names a path and a status, which is what gets searched for.
            // One of your own machines says it at the head of this page
            // instead, in the open, so it is not said twice.
            if !row.ownBox {
                if let why = box.problem, !why.isEmpty {
                    DisclosureGroup("Details") {
                        Text(why).fleetType(.label).foregroundStyle(Design.Palette.inkDim).textSelection(.enabled)
                    }
                    .fleetType(.label)
                    .frame(minHeight: 44)
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .padding(.vertical, Design.Space.insideTight)
    }

    /// ITS OWN MACHINE (docs/proxmox.md), a line under its heading: its name
    /// and whether it runs, or that there is none. Unsaid by an older box,
    /// so nothing is drawn.
    @ViewBuilder
    private var ownMachine: some View {
        if row.proxmox, let own = row.fleet?.holder {
            SectionHead(HypervisorWords.ownHeader)
                .accessibilityAddTraits(.isHeader)
                .padding(.top, Design.Space.insideTight)
                .fleetRow()
            Group {
                switch own {
                case let .there(name, running):
                    Text(HypervisorWords.ownThere(name, running: running))
                        .fleetType(.body)
                        .foregroundStyle(running ? Design.Palette.ink : Design.Palette.attention)
                case .none:
                    Text(HypervisorWords.ownNone)
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.inkDim)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .fleetRow()
        }
    }

    // MARK: What can be done

    /// Each its own row at the foot, as a pool's are, with what it costs
    /// under it where it costs something. All of them are the same setup
    /// with the address filled in and an option already on.
    @ViewBuilder
    private var actions: some View {
        if row.proxmox {
            let node = HypervisorAddress.node(row.address)
            if let edge = row.fleet?.edge {
                switch edge {
                case let .there(_, blocks, pair):
                    action(HypervisorWords.makeEdgeAgain, HypervisorWords.makeEdgeAgainFooter, "shield.lefthalf.filled") {
                        edgeAgain(blocks: blocks, pair: pair)
                    }
                case .none:
                    action(HypervisorWords.makeEdge, nil, "shield.lefthalf.filled") {
                        AddProxmoxView(settings: settings, startNode: node, startOptions: ProxmoxOptions(edge: true))
                    }
                }
            }
            if let own = row.fleet?.holder {
                switch own {
                case .there:
                    action(HypervisorWords.makeOwnAgain, HypervisorWords.makeOwnAgainFooter, "desktopcomputer") {
                        AddProxmoxView(settings: settings, startNode: node, startOptions: ProxmoxOptions(holder: true, holderAgain: true))
                    }
                case .none:
                    action(HypervisorWords.makeOwn, nil, "desktopcomputer") {
                        AddProxmoxView(settings: settings, startNode: node, startOptions: ProxmoxOptions(holder: true))
                    }
                }
            }
            // THE FIREWALL, where it is off: the same setup, with the address
            // filled in and the option already on.
            if row.fleet?.fenced == false {
                action(HypervisorWords.turnOnFirewall, nil, "lock.shield") {
                    AddProxmoxView(settings: settings, startNode: node, startOptions: ProxmoxOptions(firewall: true))
                }
            }
            // THE SAME SETUP, again: it finds what it made, keeps the image,
            // and issues new access.
            action(HypervisorWords.setUpAgain, HypervisorWords.againFooter, "arrow.triangle.2.circlepath") {
                AddProxmoxView(settings: settings, startNode: node)
            }
        }
    }

    private func action<Destination: View>(_ title: String, _ cost: String?, _ symbol: String, @ViewBuilder to destination: @escaping () -> Destination) -> some View {
        NavigationLink {
            destination()
        } label: {
            VStack(alignment: .leading, spacing: Design.Space.hair) {
                Label(title, systemImage: symbol)
                    .fleetType(.body)
                    .foregroundStyle(Design.Palette.accent)
                if let cost {
                    Text(cost)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
            }
            .frame(minHeight: 44, alignment: .leading)
        }
        .fleetRow()
    }

}

/// Add a hypervisor: its address, and the kind found from what answers there.
/// Asked for: "Instead of ask which kind detect don't ask question you can
/// find the answer to". The fleet's machines look (`xoprobe`, which says both
/// whether Xen Orchestra answered and whether Proxmox VE's API did), and so
/// does this phone, at Proxmox VE's port, because a node is often on a
/// network only the phone reaches. Both kinds are rows under the field the
/// whole time, so the page has the same shape whatever answers: the one that
/// did is marked and its setup opens with the address filled in; when nothing
/// answers as either, the line above the rows says so and the person picks.
struct AddHypervisorChoiceView: View {
    let settings: Settings

    @State private var address = ""
    @State private var finding = false
    /// What answered, which opens its setup.
    @State private var found: Found?
    /// What answered last, kept once the setup closes so its row still says so.
    @State private var marked: Found?
    /// Nothing answered as either: said above the rows.
    @State private var unknown: String?
    /// Machines too old to check for Proxmox VE, named once, quietly.
    @State private var note: String?

    enum Found: Hashable {
        case xo(String)
        case pve(String)
    }

    private var trimmed: String { address.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        List {
            Section {
                TextField("Host name or address", text: $address)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.URL)
                    .submitLabel(.go)
                    .onSubmit { Task { await find() } }
                    .onChange(of: address) { _, _ in
                        unknown = nil
                        note = nil
                    }
                    .frame(minHeight: 44)
                    .fleetField()
                // THE ONE STEP FORWARD on this page, so the one filled button.
                Button(finding ? "Checking…" : "Find it") { Task { await find() } }
                    .buttonStyle(.fleetPrimary)
                    .disabled(trimmed.isEmpty || finding)
                    .frame(minHeight: 44)
            } footer: {
                Text(HypervisorWords.findFooter)
            }
            Section {
                if let unknown {
                    Text(unknown).fleetType(.label).foregroundStyle(Design.Palette.attention)
                }
                if let note {
                    Text(note).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
                NavigationLink { AddHypervisorView(settings: settings, startAt: trimmed) } label: {
                    VStack(alignment: .leading, spacing: Design.Space.hair) {
                        Text("Xen Orchestra").fleetType(.bodyStrong)
                        Text(HypervisorWords.xoChoice).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                        if marked == .xo(trimmed) {
                            Text(HypervisorWords.foundHere).fleetType(.label).foregroundStyle(Design.Palette.ok)
                        }
                    }
                    .frame(minHeight: 44, alignment: .leading)
                }
                NavigationLink { AddProxmoxView(settings: settings, startNode: HypervisorAddress.node(trimmed)) } label: {
                    VStack(alignment: .leading, spacing: Design.Space.hair) {
                        Text("Proxmox VE").fleetType(.bodyStrong)
                        Text(HypervisorWords.pveChoice).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                        if marked == .pve(HypervisorAddress.node(trimmed)) {
                            Text(HypervisorWords.foundHere).fleetType(.label).foregroundStyle(Design.Palette.ok)
                        }
                    }
                    .frame(minHeight: 44, alignment: .leading)
                }
            } header: {
                SectionHead("Which hypervisor is it")
            }
        }
        .fleetPage()
        .navigationTitle("Add a hypervisor")
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(item: $found) { what in
            switch what {
            case .xo(let at): AddHypervisorView(settings: settings, startAt: at)
            case .pve(let at): AddProxmoxView(settings: settings, startNode: at)
            }
        }
    }

    @MainActor
    private func find() async {
        let at = trimmed
        guard !at.isEmpty, !finding else { return }
        finding = true
        unknown = nil
        note = nil
        marked = nil
        defer { finding = false }
        let fleet = Fleet(settings: settings)
        async let asked = try? fleet.xoprobe(address: at)
        async let opens = HypervisorAddress.pveAnswers(at)
        let probes = (await asked)?.probes ?? []
        let phoneSees = await opens
        if probes.contains(where: { $0.xo == true }) {
            found = .xo(at)
        } else if probes.contains(where: { $0.pve == true }) || phoneSees {
            found = .pve(HypervisorAddress.node(at))
        } else {
            // A MACHINE THAT NEVER LOOKED is named, in one quiet line under the
            // answer, rather than counted among the ones that found nothing.
            let didNotLook = probes.filter { $0.pveLooked != true && $0.through != "phone" }.map(\.hostId)
            unknown = HypervisorWords.notFound(at)
            note = didNotLook.isEmpty ? nil : HypervisorWords.needsUpdate(didNotLook)
        }
        marked = found
    }
}

/// An address as Add a hypervisor reads it.
enum HypervisorAddress {
    /// The host, without a port, as the Proxmox VE setup takes it (it is
    /// what SSH is pointed at).
    static func node(_ address: String) -> String {
        split(address).host
    }

    static func split(_ address: String) -> (host: String, port: UInt16?) {
        if address.hasPrefix("["), let close = address.firstIndex(of: "]") {
            let host = String(address[address.index(after: address.startIndex)..<close])
            let rest = address[address.index(after: close)...]
            return (host, rest.hasPrefix(":") ? UInt16(rest.dropFirst()) : nil)
        }
        let parts = address.split(separator: ":", omittingEmptySubsequences: false)
        if parts.count == 2, let port = UInt16(parts[1]) { return (String(parts[0]), port) }
        return (address, nil)
    }

    /// WHETHER PROXMOX VE'S PORT TAKES A CONNECTION from this phone: a TCP
    /// connection to 8006 (or the port the address names, unless it is 443,
    /// Xen Orchestra's), closed as soon as it opens. Nothing is sent, so no
    /// certificate is involved; the setup checks the node itself over SSH.
    static func pveAnswers(_ address: String) async -> Bool {
        let (host, named) = split(address)
        let port = named.flatMap { $0 == 443 ? nil : $0 } ?? 8006
        guard !host.isEmpty, let p = NWEndpoint.Port(rawValue: port) else { return false }
        let queue = DispatchQueue(label: "network.thetech.fleetwright.pve-port")
        let once = Once()
        let connection = NWConnection(host: NWEndpoint.Host(host), port: p, using: .tcp)
        return await withCheckedContinuation { continuation in
            let end: @Sendable (Bool) -> Void = { open in
                guard !once.done else { return }
                once.done = true
                connection.cancel()
                continuation.resume(returning: open)
            }
            connection.stateUpdateHandler = { state in
                switch state {
                case .ready: end(true)
                case .failed, .waiting, .cancelled: end(false)
                default: break
                }
            }
            connection.start(queue: queue)
            queue.asyncAfter(deadline: .now() + 3) { end(false) }
        }
    }

    private final class Once: @unchecked Sendable {
        var done = false
    }
}

/// The page's words, the same on Android (HypervisorsScreen.kt); a test
/// holds the two equal (test/hypervisors-in-apps.test.js).
///
/// THREE LEVELS, from the copy review of 2026-11-06: a row says a verdict in
/// a word or three, a page says the result in a sentence and offers at most
/// one action, and the mechanism is not on this screen at all. §7 of
/// docs/psychology.md survives as a word: "cannot tell" is `Unknown` or
/// `Not checked`, never a sentence naming what did not answer, and never
/// "none".
enum HypervisorWords {
    static let none = "Add one. Machines that can reach it make machines on it for your sessions."
    static let fleetSilent = "Your fleet didn't answer. Only pools on this phone are shown."
    static let fleetSilentEmpty = "Your fleet didn't answer, and this phone has no pool of its own."
    static let noBox = "None yet"
    static let machinesHeader = "Machines"
    static let setUpAgain = "Set it up again"
    static let turnOnFirewall = "Turn on the datacenter firewall"
    static let againFooter = "Keeps what it made; the old access stops working."
    // ITS OWN MACHINE, the same words on Android (HypervisorsScreen.kt).
    static let ownHeader = "Its own machine"
    static let ownNone = "None. Your machines with its access manage it while they’re on."
    static let makeOwn = "Make its own machine"
    static let makeOwnAgain = "Make its own machine again"
    static let makeOwnAgainFooter = "Replaces it with a fresh one. Its disk is erased."
    static let edgeNone = "None. Its machines are behind the cluster’s firewall alone."
    static let makeEdge = "Make the edge router"
    static let makeEdgeAgain = "Make the edge router again"
    static let makeEdgeAgainFooter = "Builds a fresh one. Machines have no internet access while it starts."
    // HOW IT IS, read by the cluster's own machine (docs/proxmox.md, "Watching it").
    static let edgeNoReading = "No reading yet. The cluster’s own machine reads it once it’s up and approved."
    static let edgeUnchecked = "Couldn’t check the edge router."
    static func edgeThere(running: Bool, blocks: Bool, pair: Bool = false) -> String {
        if pair {
            return running ? (blocks ? "Two running, dropping what their threat rules match" : "Two running, logging what their threat rules match") : "Both off. Setting it up again starts them."
        }
        return running ? (blocks ? "Running, dropping what its threat rules match" : "Running, logging what its threat rules match") : "Off. Setting it up again starts it."
    }
    static func ownThere(_ name: String, running: Bool) -> String { running ? "\(name), running" : "\(name), off. Setting it up again starts it." }
    static let xoElsewhere = "Its page opens on the phone that set it up."
    static let xoChoice = "A pool of XCP-ng hosts, through Xen Orchestra."
    static let pveChoice = "A Proxmox VE 9 node or cluster, set up over SSH."
    static let findFooter = "Fleetwright checks what answers there and opens the right setup."
    static let foundHere = "Found at this address"
    static let neverOpened = "Never opened"

    /// THE ROW'S ONE STATUS, from a fixed set. Trouble is the three that wear
    /// the attention colour (`wantsSomething`); the rest are calm.
    static let ready = "Ready"
    static let cantReach = "Can't reach"
    static let waiting = "Waiting for a machine"
    static let needsPve9 = "Needs Proxmox VE 9"
    static let checking = "Checking"
    static let unknown = "Unknown"

    /// When this phone last read a pool it holds, for the row.
    static func updated(_ when: String) -> String { "Updated \(when)" }

    /// Nothing answered as either kind: the one line above the two rows.
    static func notFound(_ address: String) -> String {
        "Couldn't tell what's at \(address). Pick one."
    }

    /// Some machines never checked for Proxmox VE: their Fleetwright is older
    /// than that check. Named once, quietly, under the answer.
    static func needsUpdate(_ machines: [String]) -> String {
        "\(machines.joined(separator: ", ")) \(machines.count == 1 ? "needs" : "need") an update to check for Proxmox VE."
    }

    /// One machine's word on the page: nil is "has not checked", never "no".
    static func reach(_ reachable: Bool?) -> String {
        switch reachable {
        case true?: return "Reached"
        case false?: return "Can't reach"
        case nil: return "Not checked"
        }
    }

    /// The row's status. `answered` is whether the fleet sent its list at
    /// all: a pool of this phone's the fleet did not list is waiting for a
    /// machine only when the fleet said so by leaving it out (§7).
    static func status(_ h: Fleet.Hypervisor?, onPhone: Bool, answered: Bool) -> String {
        guard let h else { return answered && onPhone ? waiting : unknown }
        if h.boxes.isEmpty { return waiting }
        if h.boxes.contains(where: { $0.reachable == true }) { return h.onProxmox && h.supported == false ? needsPve9 : ready }
        if h.boxes.contains(where: { $0.reachable == false }) { return cantReach }
        return checking
    }

    /// The page's one sentence: the same verdict as the row, and the one
    /// fact that makes it so.
    static func answer(_ h: Fleet.Hypervisor?) -> String {
        guard let h else { return "Unknown. Your fleet said nothing about it." }
        if h.boxes.isEmpty { return "Waiting for a machine to pick it up." }
        let reached = h.boxes.filter { $0.reachable == true }.map(\.hostId)
        if !reached.isEmpty {
            if h.onProxmox && h.supported == false { return "Needs Proxmox VE 9. No machine is made on it." }
            return "Ready. \(reached.joined(separator: ", ")) \(reached.count == 1 ? "makes" : "make") machines on it."
        }
        if h.boxes.contains(where: { $0.reachable == false }) { return "Can't reach it. No machine got through." }
        return "Checking. No machine has checked it yet."
    }

    /// Whether the row wears the attention ring: nothing of the fleet's can
    /// use it, or the cluster is too old. Checking is not trouble.
    static func wantsSomething(_ h: Fleet.Hypervisor?, onPhone: Bool) -> Bool {
        guard let h else { return !onPhone }
        if h.boxes.isEmpty { return true }
        if h.boxes.contains(where: { $0.reachable == true }) { return h.onProxmox && h.supported == false }
        return h.boxes.contains { $0.reachable == false }
    }

    /// The facts the machines could tell, each said only when known, each a
    /// short line. Whether the cluster is new enough is the headline's, not
    /// repeated here.
    static func facts(_ h: Fleet.Hypervisor) -> [String] {
        var lines: [String] = []
        if let v = h.version { lines.append(h.onProxmox ? "Proxmox VE \(v)" : "Version \(v)") }
        if let pools = h.pools, !pools.isEmpty { lines.append("\(h.onProxmox ? "Pool" : "Pools"): \(pools.joined(separator: ", "))") }
        if h.onProxmox {
            switch h.fenced {
            case true?: lines.append("Datacenter firewall on")
            case false?: lines.append("Datacenter firewall off: machines only on networks you chose")
            case nil: break
            }
        }
        // A provider has templates where a hypervisor has images, and so
        // has one of your own machines: what it makes a machine from is an
        // image it built, and nobody's template.
        if let n = h.images { lines.append(h.onSandbox && !h.onOwnBox ? SandboxWords.templates(n) : n == 1 ? "1 image" : "\(n) images") }
        if let n = h.machines { lines.append(n == 1 ? "1 machine made on it" : "\(n) machines made on it") }
        return lines
    }
}
