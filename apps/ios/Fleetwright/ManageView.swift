import SwiftUI

/// A pool this phone holds a token for, managed from here: its pools, hosts,
/// VMs and storage, each the same kind of row, and each a way to its page.
/// docs/manage.md, "The first slice".
///
/// WHERE IT IS. Machines → Hypervisors → the pool. That row was already the
/// pool's way in (it opened the policy), and a pool is a machine of a kind:
/// putting what is on it under the same tab, as one more page under the row
/// that names it, reads as part of Machines rather than as an app of its own.
/// Changing what the fleet may use there is a row on this page now, for an
/// admin, beside what it governs; and so is reconnecting its servers, when
/// Xen Orchestra shows none of the pool or not all of it (XOReconnect), and
/// adding the reconnect watchdog that does that by itself (AddWatchdogView).
/// Storage with a connection unplugged says so on its row, and its page
/// offers the same reconnect, which plugs storage in after the servers.
///
/// THE ROWS ARE THE MACHINES TAB'S ROWS (ListRow): a mark, the name, and one
/// line that leads with the state word in a tone that only agrees with it,
/// then the numbers behind how it is. They were a card of one shape each,
/// and a pool of forty VMs was forty control panels with nothing asking.
/// Where it is lives on its page (ComponentView, "Where"), and under a
/// heading that already says the kind. Rows sit on the page's ground with a
/// hairline between them (docs/design-system.md, "A card means something is
/// asking").
///
/// WHAT IS STILL A CARD is what wants something of the person: the first
/// line when the pool has stopped answering or this phone's access needs
/// setting up again (`statusAsks`), the edge routers when one reports
/// trouble (EdgeRoutersCard), and a router short of memory
/// (EdgeShortPrompt). Each wears the attention ring. Everything else,
/// including how current the page is on a good day, is on the ground.
///
/// THE FIRST LINE SAYS HOW CURRENT IT IS, in a row's words: Live while the
/// socket is open, Via a machine and when otherwise, and when it was last
/// updated when nothing is, because nothing watches a phone-direct pool while
/// the app is closed (PoolWatch). The why of each is in docs/manage.md, not
/// on every page.
///
/// MOTION: a row arriving, leaving or moving settles on the spring, and a
/// state word that changes crossfades, which is all that moves (MOTION 2).
/// Under Reduce Motion the row is simply in its new place.
struct PoolManageView: View {
    let settings: Settings
    let pool: XOSetupHandoff.Held

    @State private var watch: PoolWatch
    /// How the pool's edge routers are, as the machine reading them last did.
    /// `edgesAsked` is false until the fleet has been asked once, and nil
    /// after asking is no machine reading them, said as such.
    @State private var edges: Fleet.VMEdges?
    @State private var edgesAsked = false
    @State private var edgesFailed = false
    /// False for a coordinator from before it, which can tell nothing: no card.
    @State private var edgesKnown = true
    /// The component a row opened, by its id; the List pushes its page.
    @State private var opened: String?
    /// The routers' own page, opened from the routers' rows or their card.
    @State private var routersPage: Fleet.VMEdges?
    /// The pool master's addresses from the record this phone keeps, read
    /// once: empty when the record does not say, and then not a line.
    private let masters: [String]
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    init(settings: Settings, pool: XOSetupHandoff.Held) {
        self.settings = settings
        self.pool = pool
        masters = XOSetupHandoff.masters(of: pool.address)
        _watch = State(initialValue: PoolWatch(address: pool.address, fleet: Fleet(settings: settings)))
    }

    var body: some View {
        List {
            statusCard
                .fleetRow()
            if edgesAsked && edgesKnown {
                edgeCard
                    .fleetRow()
                edgeShort
            }
            if watch.phase == .live && watch.snapshot.isEmpty {
                Text(Manage.Words.seesNothing)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fleetRow()
            }
            ForEach(Manage.Kind.allCases, id: \.self) { kind in
                section(kind)
            }
            // WHAT CAN BE DONE TO THE POOL, at the foot: each a row that
            // opens its setup, its words in the accent and no card around
            // it, because none of them is asking anything.
            //
            // WHEN XEN ORCHESTRA SHOWS NONE OF THE POOL, or not all of what
            // setup named, reconnecting its servers usually brings it back.
            // An admin's, like the row under it: it takes the admin sign-in.
            // Offered only once the page has loaded and shows that, and from
            // the machine that read it when one did (C-2).
            if settings.showsAdmin, Manage.offersReconnect(loaded: watch.phase == .live, held: pool.pools, in: watch.snapshot) {
                NavigationLink {
                    AddHypervisorView(settings: settings, reconnectFor: pool.address, via: watch.via)
                } label: {
                    Label(Manage.Words.reconnectServers, systemImage: "arrow.triangle.2.circlepath")
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.accent)
                        .frame(minHeight: 44)
                }
                .fleetRow()
            }
            // ADDING THE RECONNECT WATCHDOG, so the pool comes back by itself
            // next time: an admin's, because it takes the pool master's root
            // password. Offered whether or not the page has loaded, since it
            // goes in through the pool master and not through Xen
            // Orchestra, and whatever this page shows, because nothing this
            // phone can read says whether the watchdog is already there.
            if settings.showsAdmin, XOSetupKey.isAddress(pool.address) {
                NavigationLink {
                    AddWatchdogView(settings: settings, xoAddress: pool.address)
                } label: {
                    Label(WatchdogWords.title, systemImage: "arrow.clockwise.circle")
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.accent)
                        .frame(minHeight: 44)
                }
                .fleetRow()
            }
            // AN ADMIN'S, as it was on Machines: changing the policy takes an
            // admin sign-in and the verb refuses a member.
            if settings.showsAdmin {
                NavigationLink {
                    AddHypervisorView(settings: settings, policyFor: pool.address)
                } label: {
                    Label(Manage.Words.changePolicy, systemImage: "slider.horizontal.3")
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.accent)
                        .frame(minHeight: 44)
                }
                .fleetRow()
            }
        }
        .listStyle(.plain)
        .listRowSpacing(Design.Space.groupTight)
        .fleetPage()
        .navigationTitle(pool.address)
        .navigationDestination(item: $opened) { id in
            ComponentView(watch: watch, id: id, settings: settings)
        }
        .edgeRoutersPage($routersPage)
        .animation(Design.Motion.settle(reduceMotion), value: watch.revision)
        .refreshable { await watch.again() }
        .task { await watch.start() }
        // THE ROUTERS, every half minute while the page is open: the machine
        // reading them does so on the same beat.
        .task {
            while !Task.isCancelled {
                await loadEdges()
                try? await Task.sleep(for: .seconds(30))
            }
        }
        // THE APP LEAVING IS THE SOCKET CLOSING, said as such, rather than a
        // connection the system cuts later and the screen reports as lost.
        .onChange(of: scenePhase) { _, now in
            if now == .background {
                watch.stop()
            } else if now == .active {
                Task { await watch.start() }
            }
        }
    }

    // MARK: The edge routers

    private func loadEdges() async {
        do {
            let all = try await Fleet(settings: settings).vmEdges()
            edgesKnown = all != nil
            edges = all?.first { $0.address == pool.address }
            edgesFailed = false
        } catch {
            edgesFailed = true
        }
        edgesAsked = true
    }

    /// The pool's routers on the card both hypervisor pages share
    /// (EdgeRoutersCard), in the same place: second, under how current the
    /// page is. Before any machine has read them, what is known is said.
    private var edgeCard: some View {
        EdgeRoutersCard(edges: edges, empty: edgesFailed ? Manage.Words.edgeUnasked : Manage.Words.edgeNobody,
                        open: { routersPage = $0 })
    }

    /// A ROUTER SHORT OF MEMORY, said directly under the card, with the one
    /// button that rebuilds it. An admin's, like the row at the foot that
    /// changes the policy: it is that same screen, sent as the pool stands
    /// (AddHypervisorView, `fixEdge`), and the verb refuses a member. Anybody
    /// else reads the sentence and is offered nothing (C-2).
    @ViewBuilder
    private var edgeShort: some View {
        let short = edges?.routers.filter { $0.short } ?? []
        if !short.isEmpty {
            EdgeShortPrompt(short: short, offers: settings.showsAdmin) {
                AddHypervisorView(settings: settings, policyFor: pool.address, fixEdge: true)
            }
            .fleetRow()
        }
    }

    // MARK: How current it is

    /// HOW CURRENT IT IS, the page's first line. A card with the attention
    /// ring only when it asks something of the person: the pool stopped
    /// answering, or this phone's access needs setting up again. A page that
    /// is live, or being read, says so on the ground like any other line.
    @ViewBuilder
    private var statusCard: some View {
        if statusAsks {
            status.fleetCard(radius: Design.Radius.cardSmall, ring: Design.Palette.attention.opacity(0.55))
        } else {
            status.frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// The two states here that want something of the person: a stop, and
    /// access only setting the pool up again can give.
    private var statusAsks: Bool {
        if case .stopped = watch.phase { return true }
        return watch.needsSetup
    }

    private var status: some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            Text(statusLine)
                .fleetType(.body)
                .foregroundStyle(statusTone)
                .contentTransition(.opacity)
                .animation(Design.Motion.change, value: statusLine)
            if case .stopped = watch.phase {
                Text(watch.lookedLine)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            } else if watch.fromSaved, let at = watch.lookedAt {
                // THE PAGE BELOW IS FROM LAST TIME, said with its time, so a
                // row drawn before the pool answers is never taken for now (C-5).
                Text(Manage.Words.savedPage(at.formatted(date: .omitted, time: .shortened)))
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
            if let user = watch.user {
                Text(Manage.Words.limitedUser(user))
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
            // WHERE THE POOL MASTER ANSWERS, as setup saw it, so a master
            // that stops answering on one address has its others to hand.
            // Only when the record says (C-5); offering one of them to Xen
            // Orchestra as a second server is designed and not built.
            if !masters.isEmpty {
                Text(Manage.Words.poolMaster(masters))
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .textSelection(.enabled)
            }
            if canLookAgain {
                Button(Manage.Words.lookAgain) { Task { await watch.start() } }
                    .buttonStyle(.fleetQuiet)
                    .frame(minHeight: 44)
            }
            // THE REMEDY AS A BUTTON (§6): access this phone can only get by
            // setting the pool up again is offered as that, to an admin,
            // rather than as an instruction inside the sentence.
            if watch.needsSetup, settings.showsAdmin {
                NavigationLink {
                    AddHypervisorView(settings: settings, startAt: pool.address)
                } label: {
                    Text(Manage.Words.setUpAgain)
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.accent)
                        .frame(minHeight: 44, alignment: .leading)
                }
            }
        }
    }

    private var statusLine: String {
        switch watch.phase {
        case .live: return watch.currentLine
        case .connecting: return Manage.Words.connecting(pool.address)
        case .relaying: return Manage.Words.askingFleet(pool.address)
        case let .stopped(why, _): return why
        case .idle: return watch.lookedLine
        }
    }

    /// A stop is the one state here that wants something of the person.
    private var statusTone: Color {
        if case .stopped = watch.phase { return Design.Palette.attention }
        return Design.Palette.ink
    }

    /// Only where looking again could change the answer (C-2).
    private var canLookAgain: Bool {
        switch watch.phase {
        case .idle: return true
        case let .stopped(_, retry): return retry
        case .live, .connecting, .relaying: return false
        }
    }

    // MARK: The rows

    /// A kind, under its heading, drawn only when there is one: a heading
    /// over nothing promises what the pool does not have. Its rows are one
    /// List row, with a hairline between each, as the Machines tab's are.
    @ViewBuilder
    private func section(_ kind: Manage.Kind) -> some View {
        let rows = watch.snapshot.list(kind)
        if !rows.isEmpty {
            SectionHead(Manage.Words.heading(kind))
                .accessibilityAddTraits(.isHeader)
                .padding(.top, Design.Space.insideTight)
                .fleetRow()
            VStack(spacing: 0) {
                ForEach(rows) { c in
                    if c.id != rows.first?.id { RowHairline() }
                    row(c)
                }
            }
            .fleetRow()
        }
    }

    /// One component as a row: its state word first where it has one (a VM,
    /// a host), then its numbers; a pool or a storage repository, which has
    /// no state, leads with its numbers. What it is and where is the heading's
    /// and its page's. VoiceOver reads all three, as the card did.
    ///
    /// A STORAGE REPOSITORY WITH A CONNECTION UNPLUGGED leads with that, in
    /// the attention tone and under a warning mark, so the row that differs
    /// is the one that is different (RHYTHM 1). Plugged in everywhere, or
    /// not known, it reads as it always did: no claim either way (C-5).
    private func row(_ c: Manage.Component) -> some View {
        let s = watch.snapshot
        let unplugged = Manage.storageState(c, in: s)
        let word = Manage.stateWords(c) ?? unplugged
        let tone = unplugged != nil ? Design.Palette.attention : word == nil ? Design.Palette.inkDim : manageTone(c.state)
        return ListRow(mark: manageMark(c, unplugged: unplugged != nil), tone: tone,
                       name: c.name, state: word ?? Manage.numbers(c, in: s),
                       rest: word == nil ? "" : Manage.numbers(c, in: s),
                       spoken: [c.name, word, Manage.what(c, in: s), Manage.numbers(c, in: s)].compactMap { $0 }.joined(separator: ", "),
                       action: { opened = c.id })
            .accessibilityHint("Opens its page")
    }
}

/// A row's mark, a shape that agrees with its state word so the state is
/// never the colour alone: a pool and a storage repository by what they are,
/// a VM or a host by how it is, and a question mark where that is not known.
/// A storage repository with a connection unplugged wears the warning mark
/// its words are said beside.
func manageMark(_ c: Manage.Component, unplugged: Bool = false) -> String {
    switch c.kind {
    case .pool: return "square.stack.3d.up"
    case .sr: return unplugged ? "exclamationmark.triangle" : "externaldrive"
    case .vm, .host:
        switch c.state {
        case .running?: return "checkmark.circle"
        case .maintenance?: return "wrench.and.screwdriver"
        case .stopped?: return "stop.circle"
        case .suspended?, .paused?: return "pause.circle"
        case nil: return "questionmark.circle"
        }
    }
}

/// The tone a state word is set in. It agrees with the word and never carries
/// it: running is well, maintenance mode is something somebody chose and
/// should not forget, stopped is quiet, and not knowing is its own colour.
/// Not `idle` for stopped: as text on a card it does not clear AA.
func manageTone(_ state: Manage.State?) -> Color {
    switch state {
    case .running?: return Design.Palette.ok
    case .maintenance?: return Design.Palette.attention
    case nil: return Design.Palette.unsure
    case .stopped?, .suspended?, .paused?: return Design.Palette.inkDim
    }
}

/// One component's page: what it is, how it is, and what it can do, in that
/// order, the same three parts every row has. A `Form`, restyled in place like
/// a machine's page (docs/design-system.md §4): it is a list of facts and
/// controls, and the platform's list is a good one.
///
/// WHAT IT CAN DO IS WHAT THE SERVER LISTS (C-2), in the order Manage.offered
/// gives, and each is confirmed by what it costs to undo: one tap, a question
/// naming what it interrupts, or the name typed back.
struct ComponentView: View {
    let watch: PoolWatch
    let id: String
    /// For the console from away, which opens the fleet's socket as this phone.
    let settings: Settings

    @State private var busy = false
    @State private var message = ""
    @State private var failed = false
    @State private var asking: Asking?
    @State private var typing: Asking?
    @State private var cpus = 1
    @State private var memoryGiB = 1
    /// What each disk is to grow to, by its id, once a person has moved it.
    @State private var growTo: [String: Int] = [:]
    @State private var sized = false
    /// Reconnect its storage was tapped: the reconnect is pushed.
    @State private var reconnectingStorage = false

    /// What is waiting on a yes.
    private struct Asking: Identifiable {
        let id = UUID()
        let title: String
        let name: String
        let button: String
        let run: Run
    }

    private enum Run {
        case action(Manage.Action)
        case resize(Int, Int)
        case grow(Manage.Disk, Int)
    }

    var body: some View {
        Form {
            if let c = watch.snapshot.components[id] {
                whatSection(c)
                howSection(c)
                consoleSection(c)
                doSection(c)
            } else {
                Text(Manage.Words.gone)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
        }
        .fleetPage()
        .navigationTitle(watch.snapshot.components[id]?.name ?? "")
        .task(id: id) { takeSize() }
        // THE SAME RECONNECT AS THE POOL'S PAGE OPENS for its servers, from
        // the machine that read this page when one did, told it was asked
        // for storage, so a machine that can reconnect only servers is not
        // sent the sign-in from here (XOReconnect.storageRefusal).
        .navigationDestination(isPresented: $reconnectingStorage) {
            AddHypervisorView(settings: settings, reconnectFor: watch.address, via: watch.via, storage: true)
        }
        .confirmationDialog(asking?.title ?? "", isPresented: Binding(get: { asking != nil }, set: { if !$0 { asking = nil } }),
                            titleVisibility: .visible, presenting: asking) { ask in
            Button(ask.button) { Task { await perform(ask.run) } }
            Button("Cancel", role: .cancel) {}
        }
        .sheet(item: $typing) { ask in
            TypedConfirm(title: ask.title, name: ask.name, button: ask.button) {
                Task { await perform(ask.run) }
            }
        }
    }

    // MARK: What it is

    @ViewBuilder
    private func whatSection(_ c: Manage.Component) -> some View {
        Section {
            fact("Kind", Manage.Words.kindTitle(c.kind))
            fact("Where", Manage.what(c, in: watch.snapshot))
            if c.kind == .vm || c.kind == .host {
                fact("Address", c.address ?? "Unknown")
            }
        } header: {
            SectionHead(Manage.Words.whatItIs)
        }
    }

    // MARK: How it is

    @ViewBuilder
    private func howSection(_ c: Manage.Component) -> some View {
        Section {
            if let word = Manage.stateWords(c) {
                fact("State", word, tone: manageTone(c.state))
            } else if let unplugged = Manage.storageState(c, in: watch.snapshot) {
                fact("State", unplugged, tone: Design.Palette.attention)
            }
            Text(Manage.numbers(c, in: watch.snapshot))
                .fleetType(.label)
                .foregroundStyle(Design.Palette.ink)
                .frame(minHeight: 44, alignment: .leading)
            if c.kind == .vm {
                ForEach(watch.snapshot.attachedDisks(c.id)) { d in
                    fact(d.name, Manage.diskLine(d, in: watch.snapshot))
                }
            }
        } header: {
            SectionHead(Manage.Words.howItIs)
        }
    }

    // MARK: Its screen

    /// THE CONSOLE, for a running VM. Read through one of your machines, it
    /// opens through one too (ConsoleTunnel), the TLS still this phone's.
    @ViewBuilder
    private func consoleSection(_ c: Manage.Component) -> some View {
        if c.kind == .vm, c.state == .running, !c.holder, watch.phase == .live {
            Section {
                NavigationLink(Manage.Words.console) {
                    VMConsoleView(address: watch.address, vm: c.id, name: c.name, settings: settings, away: watch.via != nil)
                }
                .frame(minHeight: 44)
            }
        }
    }

    // MARK: What it can do

    @ViewBuilder
    private func doSection(_ c: Manage.Component) -> some View {
        let methods = watch.methods
        let offered = Manage.offered(c, methods: methods)
        let resize = Manage.canResize(c, methods: methods)
        let needsStopped = Manage.resizeNeedsStopped(c, methods: methods)
        let grow = Manage.growMethod(c, methods: methods)
        let disks = grow == nil ? [] : watch.snapshot.attachedDisks(c.id).filter { $0.size != nil }
        // RECONNECT ITS STORAGE, for an admin, while the page as loaded shows
        // a connection of it unplugged (C-2): the reconnect takes the admin
        // sign-in, and this page's token could not plug anything in. A quiet
        // button, as every action on a page of one thing is; the reconnect
        // it opens has the one filled button.
        let storageFix = settings.showsAdmin && Manage.offersStorageReconnect(c, loaded: watch.phase == .live, in: watch.snapshot)
        Section {
            if storageFix {
                Button(Manage.Words.reconnectStorage) { reconnectingStorage = true }
                    .buttonStyle(.fleetQuiet)
                    .frame(minHeight: 44)
            } else if watch.phase != .live {
                note(Manage.Words.notConnected)
            } else if c.holder {
                note(Manage.Words.holder(c.name))
            } else if methods == nil {
                note(Manage.Words.methodsUnknown)
            } else if offered.isEmpty && !resize && !needsStopped && disks.isEmpty {
                note(Manage.Words.nothingOffered)
            } else {
                ForEach(offered) { a in
                    Button(a.label, role: a.cost == .destructive ? ButtonRole.destructive : nil) { tap(a, c) }
                        .buttonStyle(.fleetQuiet)
                        .disabled(busy)
                        .frame(minHeight: 44)
                }
                if resize {
                    resizeRows(c)
                } else if needsStopped {
                    note(Manage.Words.tuneNeedsStopped)
                }
                ForEach(disks) { d in
                    growRow(d)
                }
            }
            if !message.isBlank {
                Text(message)
                    .fleetType(.label)
                    .foregroundStyle(failed ? Design.Palette.bad : Design.Palette.ink)
                    .textSelection(.enabled)
            }
        } header: {
            SectionHead(Manage.Words.whatItCanDo)
        }
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .fleetType(.label)
            .foregroundStyle(Design.Palette.inkDim)
    }

    /// vCPUs and memory, for a stopped VM. One tap: a size can be set back.
    @ViewBuilder
    private func resizeRows(_ c: Manage.Component) -> some View {
        Stepper("\(cpus) vCPU\(cpus == 1 ? "" : "s")", value: $cpus, in: 1...64)
            .disabled(busy)
            .frame(minHeight: 44)
        Stepper("\(memoryGiB) GiB of memory", value: $memoryGiB, in: 1...512)
            .disabled(busy)
            .frame(minHeight: 44)
        Button(Manage.Words.resizeButton(cpus: cpus, memoryGiB: memoryGiB)) {
            Task { await perform(.resize(cpus, memoryGiB)) }
        }
        .buttonStyle(.fleetQuiet)
        .disabled(busy || unchanged(c))
        .frame(minHeight: 44)
    }

    /// A disk's size, to grow from where it is: a disk is never shrunk here,
    /// so the stepper starts one GiB above it.
    @ViewBuilder
    private func growRow(_ d: Manage.Disk) -> some View {
        let least = smallestGrowth(d)
        let to = Binding(get: { max(growTo[d.id] ?? least, least) }, set: { growTo[d.id] = $0 })
        Stepper("\(d.name): \(to.wrappedValue) GiB", value: to, in: least...max(least, 16_384))
            .disabled(busy)
            .frame(minHeight: 44)
        Button(Manage.Words.growButton(d.name, toGiB: to.wrappedValue)) {
            let ask = Manage.growConfirmation(d, toGiB: to.wrappedValue)
            if case let .ask(title, button) = ask {
                asking = Asking(title: title, name: d.name, button: button, run: .grow(d, to.wrappedValue))
            }
        }
        .buttonStyle(.fleetQuiet)
        .disabled(busy)
        .frame(minHeight: 44)
    }

    private func smallestGrowth(_ d: Manage.Disk) -> Int {
        let bytes = d.size ?? 0
        return Int((bytes + Manage.gib - 1) / Manage.gib) + 1
    }

    private func unchanged(_ c: Manage.Component) -> Bool {
        cpus == c.cpus && Int64(memoryGiB) * Manage.gib == c.memory
    }

    /// The size steppers start from what the VM has, once.
    private func takeSize() {
        guard !sized, let c = watch.snapshot.components[id] else { return }
        sized = true
        if let n = c.cpus { cpus = max(1, n) }
        if let bytes = c.memory { memoryGiB = max(1, Int((Double(bytes) / Double(Manage.gib)).rounded())) }
    }

    // MARK: Asking and doing

    /// One tap, a question, or the name typed back, by what it costs.
    private func tap(_ a: Manage.Action, _ c: Manage.Component) {
        switch Manage.confirmation(a, for: c, in: watch.snapshot) {
        case .none:
            Task { await perform(.action(a)) }
        case let .ask(title, button):
            asking = Asking(title: title, name: c.name, button: button, run: .action(a))
        case let .typeName(title, name, button):
            typing = Asking(title: title, name: name, button: button, run: .action(a))
        }
    }

    @MainActor
    private func perform(_ run: Run) async {
        guard let c = watch.snapshot.components[id] else { return }
        busy = true
        defer { busy = false }
        message = ""
        let result: (ok: Bool, text: String)
        switch run {
        case let .action(a):
            result = await watch.run(a.method, Manage.params(a, for: c, now: Date()), done: Manage.done(a, for: c))
        case let .resize(n, gib):
            result = await watch.run("vm.set", Manage.resizeParams(c, cpus: n, memoryGiB: gib),
                                     done: Manage.resized(c, cpus: n, memoryGiB: gib))
        case let .grow(d, gib):
            guard let method = Manage.growMethod(c, methods: watch.methods) else { return }
            result = await watch.run(method, Manage.growParams(d, toGiB: gib), done: Manage.grown(d, toGiB: gib))
        }
        failed = !result.ok
        message = result.text
    }

    // MARK: Words

    private func fact(_ label: String, _ value: String, tone: Color = Design.Palette.ink) -> some View {
        LabeledContent {
            Text(value).fleetType(.label).foregroundStyle(tone).multilineTextAlignment(.trailing)
        } label: {
            Text(label).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
        }
        .frame(minHeight: 44)
    }

}

/// A destructive action, asked as its name typed back: forcing a VM off or to
/// restart, or deleting one. In a list of many VMs the wrong one is the mistake
/// worth preventing, and typing the name is what makes it impossible. The
/// button stays off until the name matches.
struct TypedConfirm: View {
    let title: String
    let name: String
    let button: String
    let onConfirm: () -> Void

    @State private var typed = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text(title)
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.ink)
                    TextField(name, text: $typed)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .frame(minHeight: 44)
                        .fleetField()
                } footer: {
                    Text(Manage.Words.typePrompt(name))
                }
                Section {
                    Button(button, role: .destructive) {
                        onConfirm()
                        dismiss()
                    }
                    .disabled(typed.trimmingCharacters(in: .whitespaces) != name)
                    .buttonStyle(.fleetQuiet)
                    .frame(minHeight: 44)
                }
            }
            .fleetPage()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Label("Cancel", systemImage: "xmark") }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

/// THE EDGE ROUTERS, ONE VIEW FOR BOTH KINDS OF HYPERVISOR: a Xen Orchestra
/// pool's page and a Proxmox VE cluster's page show this same section in the
/// same place, second, under the line that says how current the page is.
/// Asked for, on seeing the two side by side: "Two completely dif UIs".
///
/// THE SECTION IS THE VERDICT, AND THE PAGE IS THE REST (docs/reviews/copy-2026-11-06.md,
/// "The rule to adopt"): one word per router, its DNS beside it, and a tap
/// through to EdgeRoutersView for the numbers, the log and what was
/// refused. Before any machine has read them, `empty` says what is known,
/// never that they are fine (C-5). `note` is what the hypervisor itself says
/// of them, which only Proxmox VE does: running or off, and whether they drop
/// what their rules match; trouble is set in the attention tone.
///
/// A CARD ONLY WHEN A ROUTER REPORTS TROUBLE (`asks`): one unreached, no way
/// out, names not answering, or the hypervisor saying they are off. It wears
/// the attention ring and opens the routers' page whole. Calm routers are
/// rows (ListRow) under the heading, each opening that same page; it was one
/// card on every page whether anything was wrong or not. A router short of
/// memory is not counted here: EdgeShortPrompt is its card, directly under,
/// and two rings for one router would be one too many.
struct EdgeRoutersCard: View {
    let edges: Fleet.VMEdges?
    var note: (text: String, trouble: Bool)? = nil
    let empty: String
    /// Opens the routers' own page. The page drawing this pushes it
    /// (`edgeRoutersPage`), because a row cannot push from inside a List.
    let open: (Fleet.VMEdges) -> Void

    /// Whether anything here is asking for a look.
    private var asks: Bool {
        if note?.trouble == true { return true }
        return edges?.routers.contains(where: edgeSaysTrouble) ?? false
    }

    var body: some View {
        if let e = edges, !e.routers.isEmpty {
            if asks {
                Button { open(e) } label: { summary(e) }
                    .buttonStyle(.plain)
                    .fleetCard(radius: Design.Radius.cardSmall, ring: Design.Palette.attention.opacity(0.55))
            } else {
                rows(e)
            }
        } else if note?.trouble == true {
            nothingRead
                .fleetCard(radius: Design.Radius.cardSmall, ring: Design.Palette.attention.opacity(0.55))
        } else {
            nothingRead
        }
    }

    /// Before any machine has read them: the heading, what the hypervisor
    /// says, and what is known.
    private var nothingRead: some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            heading
            noteLine
            Text(empty)
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var heading: some View {
        SectionHead(Manage.Words.edgeHeading)
            .accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder
    private var noteLine: some View {
        if let note {
            Text(note.text)
                .fleetType(.label)
                .foregroundStyle(note.trouble ? Design.Palette.attention : Design.Palette.inkDim)
        }
    }

    /// Calm routers: who read them and when, then one row per router, its
    /// word first in the ok tone (or Unknown, in the not-sure tone, where it
    /// was never asked), its DNS after it. Each opens the routers' page.
    private func rows(_ e: Fleet.VMEdges) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            heading
            Text(Manage.Words.edgeRead(e.hostId, relativeTime(e.at)))
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
            noteLine
            VStack(spacing: 0) {
                ForEach(e.routers, id: \.name) { r in
                    if r.name != e.routers.first?.name { RowHairline() }
                    let status = Manage.Words.edgeStatus(reached: r.reached, problem: r.problem, gateway: r.gateway, role: r.role)
                    let unsure = r.reached == nil && r.problem != nil
                    ListRow(mark: unsure ? "questionmark.circle" : "checkmark.circle",
                            tone: unsure ? Design.Palette.unsure : Design.Palette.ok,
                            name: r.name, state: status.word,
                            rest: Manage.Words.edgeDnsLine(reached: r.reached, dns: r.dns, answered: r.answered, blocked: r.blocked)?.word ?? "",
                            action: { open(e) })
                        .accessibilityHint("Opens the routers’ page")
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// A router in trouble: the whole section is one card, one line per
    /// router, its name, the one word for it on the right, and its DNS under
    /// that. What is wrong is the one thing set in the attention tone, and
    /// the word carries it without the colour.
    private func summary(_ e: Fleet.VMEdges) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
                heading
                Spacer(minLength: 0)
                Image(systemName: "chevron.right")
                    .fleetType(.micro)
                    .foregroundStyle(Design.Palette.inkDim)
                    .accessibilityHidden(true)
            }
            Text(Manage.Words.edgeRead(e.hostId, relativeTime(e.at)))
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
            noteLine
            ForEach(e.routers, id: \.name) { r in
                let status = Manage.Words.edgeStatus(reached: r.reached, problem: r.problem, gateway: r.gateway, role: r.role)
                VStack(alignment: .leading, spacing: Design.Space.hair) {
                    HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
                        Text(r.name)
                            .fleetType(.bodyStrong)
                            .foregroundStyle(Design.Palette.ink)
                        Spacer(minLength: 0)
                        Text(status.word)
                            .fleetType(.label)
                            .foregroundStyle(status.trouble ? Design.Palette.attention : Design.Palette.ink)
                            .contentTransition(.opacity)
                            .animation(Design.Motion.change, value: status.word)
                    }
                    if let dns = Manage.Words.edgeDnsLine(reached: r.reached, dns: r.dns, answered: r.answered, blocked: r.blocked) {
                        Text(dns.word)
                            .fleetType(.label)
                            .foregroundStyle(dns.trouble ? Design.Palette.attention : Design.Palette.inkDim)
                    }
                }
                .accessibilityElement(children: .combine)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(minHeight: 44, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityHint("Opens the routers’ page")
    }
}

/// What a router's own words say is wrong with it, as the section above sets
/// them in the attention tone: unreached, no way out, or names not answering.
private func edgeSaysTrouble(_ r: Fleet.VMEdges.Router) -> Bool {
    if Manage.Words.edgeStatus(reached: r.reached, problem: r.problem, gateway: r.gateway, role: r.role).trouble { return true }
    return Manage.Words.edgeDnsLine(reached: r.reached, dns: r.dns, answered: r.answered, blocked: r.blocked)?.trouble == true
}

extension View {
    /// The routers' own page, pushed by the List that draws EdgeRoutersCard
    /// when one of its rows, or its card, is tapped.
    func edgeRoutersPage(_ page: Binding<Fleet.VMEdges?>) -> some View {
        navigationDestination(item: page) { e in EdgeRoutersView(edges: e) }
    }
}

/// AN EDGE ROUTER WITH LESS MEMORY THAN IT NEEDS, ON EITHER KIND OF
/// HYPERVISOR: its own card directly under the Edge routers card, because
/// that card is one tap through to the routers' page and a button inside it
/// would be a tap inside a tap. Asked for, once a router with 2 GiB had
/// crashed in use: "prompt users to one click fix".
///
/// ONE SENTENCE PER SHORT ROUTER, in the attention tone the card sets trouble
/// in, and the card wears that tone's ring: it is the one card on the page
/// asking for something (docs/design-system.md, "One card at a time wears a
/// tone"). The sentence names the router and both sizes, so it reads the
/// same with the colour gone.
///
/// THEN ONE BUTTON, AND WHAT IT COSTS UNDER IT, only where pressing it can
/// work (`offers`, C-2): the page that draws this says who that is and where
/// the button goes. Elsewhere the sentence stands alone.
struct EdgeShortPrompt<Fix: View>: View {
    /// The routers that are short, each with both numbers read (Router.short).
    let short: [Fleet.VMEdges.Router]
    let offers: Bool
    let fix: () -> Fix

    init(short: [Fleet.VMEdges.Router], offers: Bool, @ViewBuilder fix: @escaping () -> Fix) {
        self.short = short
        self.offers = offers
        self.fix = fix
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            ForEach(short, id: \.name) { r in
                if let memory = r.memory, let needs = r.needs {
                    Text(Manage.Words.edgeShort(r.name, memory: memory, needs: needs))
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.attention)
                }
            }
            // ONE BUTTON FOR A PAIR TOO: one Apply rebuilds whichever of the
            // two is short, so it is named for the larger of what they need.
            if offers, let needs = short.compactMap({ $0.needs }).max() {
                NavigationLink {
                    fix()
                } label: {
                    Text(Manage.Words.edgeFix(needs: needs))
                        .fleetType(.body)
                        .frame(minHeight: 44, alignment: .leading)
                        .foregroundStyle(Design.Palette.accent)
                }
                Text(HypervisorWords.makeEdgeAgainFooter)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .fleetCard(radius: Design.Radius.cardSmall, ring: Design.Palette.attention.opacity(0.55))
    }
}

/// THE ROUTERS' OWN PAGE: everything the machine read of them, which the pool's
/// page says in one word per router. Which machine read them and when, the
/// log port, then each router in full, then what they logged lately. The
/// only place the numbers are, so the section stays a verdict.
///
/// A ROUTER IN TROUBLE IS A CARD with the attention ring, first; the rest are
/// on the page's ground with a hairline between them. Every router was a
/// card of one shape, the healthy one as heavy as the one that was down.
struct EdgeRoutersView: View {
    let edges: Fleet.VMEdges

    var body: some View {
        List {
            Text(Manage.Words.edgeRead(edges.hostId, relativeTime(edges.at)))
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
                .fleetRow()
            if edges.listening == false {
                Text(Manage.Words.edgeNotListening)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.attention)
                    .fleetRow()
            }
            ForEach(troubled, id: \.name) { r in
                routerRows(r)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .fleetCard(radius: Design.Radius.cardSmall, ring: Design.Palette.attention.opacity(0.55))
                    .fleetRow()
            }
            if !calm.isEmpty {
                VStack(spacing: 0) {
                    ForEach(calm, id: \.name) { r in
                        if r.name != calm.first?.name { RowHairline() }
                        routerRows(r)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.vertical, Design.Space.insideTight)
                    }
                }
                .fleetRow()
            }
            if !edges.events.isEmpty {
                VStack(alignment: .leading, spacing: Design.Space.hair) {
                    SectionHead(Manage.Words.edgeEvents)
                        .accessibilityAddTraits(.isHeader)
                    // NEWEST FIRST, eight of them: what changed last is what
                    // a person troubleshooting reads first.
                    ForEach(Array(edges.events.suffix(8).reversed().enumerated()), id: \.offset) { _, ev in
                        Text("\(Date(timeIntervalSince1970: ev.at / 1000).formatted(date: .omitted, time: .standard))  \(ev.router)  \(ev.text)")
                            .fleetType(.labelMono)
                            .foregroundStyle(ev.kind == "carp" ? Design.Palette.ink : Design.Palette.inkDim)
                            .textSelection(.enabled)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, Design.Space.insideTight)
                .fleetRow()
            }
        }
        .listStyle(.plain)
        .listRowSpacing(Design.Space.groupTight)
        .fleetPage()
        .navigationTitle(Manage.Words.edgeHeading)
    }

    /// Short of memory or saying something is wrong: asking for a look.
    private var troubled: [Fleet.VMEdges.Router] { edges.routers.filter { $0.short || edgeSaysTrouble($0) } }
    private var calm: [Fleet.VMEdges.Router] { edges.routers.filter { !($0.short || edgeSaysTrouble($0)) } }

    /// One router: its name, then each thing known of it, a line each. What
    /// is wrong is the one thing set in the attention tone.
    @ViewBuilder
    private func routerRows(_ r: Fleet.VMEdges.Router) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            Text(r.name)
                .fleetType(.bodyStrong)
                .foregroundStyle(Design.Palette.ink)
            // SHORT OF MEMORY FIRST, whatever else was read of it: it is why
            // a router that answers now may not later.
            if r.short, let memory = r.memory, let needs = r.needs {
                Text(Manage.Words.edgeShort(r.name, memory: memory, needs: needs))
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.attention)
            }
            // THE VERDICT ON THE ROW, THE SENTENCE UNDER DETAILS. Not
            // reached is the word in the attention tone; not asked is
            // Unknown, never a sentence naming what did not answer
            // (docs/design-system.md, Words, §7). The machine's own words
            // on why open beneath, for whoever is troubleshooting.
            if r.reached == false, let problem = r.problem {
                Text(Manage.Words.edgeUnreached)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.attention)
                DisclosureGroup(Manage.Words.details) {
                    Text(problem).fleetType(.label).foregroundStyle(Design.Palette.inkDim).textSelection(.enabled)
                }
                .fleetType(.label)
                .frame(minHeight: 44)
            } else if r.reached == nil, let problem = r.problem {
                Text(Manage.Words.edgeUnknown)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                DisclosureGroup(Manage.Words.details) {
                    Text(problem).fleetType(.label).foregroundStyle(Design.Palette.inkDim).textSelection(.enabled)
                }
                .fleetType(.label)
                .frame(minHeight: 44)
            } else {
                if let role = Manage.Words.edgeRole(r.role) {
                    Text(role).fleetType(.label).foregroundStyle(Design.Palette.ink)
                }
                // THE WAY OUT FIRST: it is what the machines behind the router
                // have or have not, and the one line read when something is
                // wrong. Names, leases and the log follow, in that order.
                Text(Manage.Words.edgeWayOut(r.gateway, ms: r.delay, loss: r.loss))
                    .fleetType(.label)
                    .foregroundStyle(r.gateway == false ? Design.Palette.attention : Design.Palette.ink)
                // NAMES BY COUNT where the router keeps one (edge-router.js,
                // MEASURED): what it answered and what the lists refused; the
                // flag alone before that, and not answering is still the news.
                if r.dns != false, let answered = r.answered {
                    Text(Manage.Words.edgeNames(answered, refused: r.blocked ?? 0, since: r.since.map { relativeTime($0) }))
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.ink)
                } else {
                    Text(Manage.Words.edgeDns(r.dns))
                        .fleetType(.label)
                        .foregroundStyle(r.dns == false ? Design.Palette.attention : Design.Palette.ink)
                }
                if let top = r.topBlocked, !top.isEmpty {
                    Text(Manage.Words.edgeRefused(top.map { ($0.name, $0.count) }))
                        .fleetType(.micro)
                        .foregroundStyle(Design.Palette.inkDim)
                }
                // ALWAYS, nil included: a count not read is Unknown, and a
                // line that vanished read as nothing to say (C-5).
                Text(Manage.Words.edgeLeases(r.leases)).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
            }
            Text(Manage.Words.edgeHeard(r.heardAt.map { relativeTime($0) }))
                .fleetType(.micro)
                .foregroundStyle(Design.Palette.inkDim)
        }
        .accessibilityElement(children: .combine)
        .padding(.top, Design.Space.hair)
    }
}
