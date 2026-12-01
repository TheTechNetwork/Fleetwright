import SwiftUI

/// The Machines tab: every machine in the fleet, and a way to add one.
///
/// WHAT THIS SCREEN IS FOR. Somebody opens it because a machine might be
/// unwell, often at night, often from a notification. It used to open on the
/// coordinator URL and a section called "Add a machine" holding the pin, the
/// runner repository, this phone's GitHub sign-in, the vault and runner
/// tokens, all permanently drawn, all above the list it was opened to read.
/// Setup lives under You now; this screen carries the list and one row.
///
/// A MACHINE THAT NEEDS A LOOK IS A CARD; A HEALTHY ONE IS A ROW. Every
/// machine was the same card, so on a phone three healthy machines sat above
/// the one that wanted something. Now a card means a machine wants a look
/// (needsALook) or cannot be heard from (revoked, not reporting), and every
/// healthy reporting machine and every pool machine is a row (ListRow,
/// Rows.swift), the same shape as a calm session. Cards and
/// rows are facts only (RHYTHM 1). Tap either for its page, where everything
/// you can do about it lives.
struct MachinesView: View {
    let settings: Settings
    /// A machine somebody asked to see from elsewhere: a notification about
    /// it, or the reassurance line naming it. Pushed once the list has it.
    @Binding var opening: String?
    /// A pool somebody asked to see from a notification: its page, or the
    /// reconnect for it. Pushed as soon as it is asked for.
    @Binding var openingPool: PoolAsk?

    @State private var fleetHosts: [Fleet.FleetHost] = []
    @State private var hosts: [Fleet.Host] = []
    /// HAS THE FIRST ANSWER ARRIVED? Every list starts empty, and "No machines
    /// yet" before the fleet has replied is a confident statement about a
    /// question nobody has asked.
    @State private var loaded = false
    /// The machine whose page is showing.
    @State private var showing: String?
    /// The pool machine whose page is showing, by name.
    @State private var showingMachine: String?
    /// The pool page, or the reconnect, a notification opened.
    @State private var showingPool: PoolAsk?
    /// The pools this phone holds a token for (XOSetupHandoff), read when
    /// the list is, not on every redraw: each is a Keychain read.
    @State private var hypervisors: [XOSetupHandoff.Held] = []
    /// The machines made on your pools, as the boxes holding them last saw.
    @State private var poolMachines: [Fleet.VMMachine] = []
    /// The images a machine can come from, for keeping some ready.
    @State private var poolImages: [Fleet.VMImage] = []
    /// The pools' own machines waiting on you (HoldersAskingView).
    @State private var waitingHolders: [HolderJoin.Waiting] = []
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// Enrolled, and not saying anything: membership with no report.
    private var silent: [Fleet.Host] {
        hosts.filter { h in !fleetHosts.contains { $0.hostId == h.hostId } }
    }

    var body: some View {
        List {
            if !settings.configured {
                ContentUnavailableView {
                    Label("Not signed in", systemImage: "server.rack")
                } description: {
                    Text("Sign in under You to see your machines.")
                }
                .fleetRow()
            } else if !loaded {
                Text("Loading…")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fleetRow()
            } else if fleetHosts.isEmpty && hosts.isEmpty {
                // THE TITLE ALONE. The Add a machine row is right below it,
                // and a body saying how a machine joins was that row's job
                // said twice.
                ContentUnavailableView {
                    Label("No machines yet", systemImage: "server.rack")
                }
                .fleetRow()
            }

            // THE POOLS' OWN MACHINES WAITING ON YOU, first: one that asks to
            // join is a machine wanting something, and only you can answer.
            if settings.configured && loaded {
                HoldersAskingView(settings: settings, waiting: waitingHolders, reload: { await loadHosts() })
            }

            // A MACHINE THAT NEEDS A LOOK IS A CARD; A HEALTHY ONE IS A ROW.
            // Every machine was the same card, so three healthy machines sat
            // above the one that wanted something, each as heavy as it. Now
            // the ones needsALook picks are cards, first, in the order the
            // fleet sent them, and the rest are rows under them in the same
            // order. No other sort.
            ForEach(fleetHosts.filter { needsALook($0) }) { host in
                Button { showing = host.hostId } label: { reportingCard(host) }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens its page")
                    .fleetRow()
            }

            // THE MACHINES THAT ARE NOT SAYING ANYTHING, as cards. A box that
            // has gone quiet is still enrolled, the coordinator still holds its
            // key, and that key is exactly what a reinstalled box is refused
            // for — so it needs a page, to be re-keyed or removed. A card of
            // the same shape, on purpose: the ring and the words "not
            // reporting" already say it is different.
            ForEach(silent) { host in
                Button { showing = host.hostId } label: { silentCard(host) }
                    .buttonStyle(.plain)
                    .accessibilityHint("Opens its page")
                    .fleetRow()
            }

            // WHAT IS A ROW is a reporting machine with nothing to say for
            // itself. A machine nobody can hear is not calm, so it is a card
            // above (docs/psychology.md §7: "nothing is happening" and "I have
            // lost the ability to tell you" are different, and the list says
            // which). The rows are one List row, so they sit together with a
            // hairline between each and none of the card spacing the List puts
            // between its own rows.
            let calm = fleetHosts.filter { !needsALook($0) }
            if !calm.isEmpty {
                VStack(spacing: 0) {
                    ForEach(calm) { host in
                        if host.id != calm.first?.id { RowHairline() }
                        reportingRow(host)
                    }
                }
                .fleetRow()
            }

            // THE MACHINES ON YOUR HYPERVISOR, each a way to its page: its
            // console, SSH, a restart, longer, a new size. Asked for: "Vm
            // console, settings, reboot, ssh". Drawn only when there is one.
            if !poolMachines.isEmpty {
                poolMachineRows
            }
            // MACHINES KEPT READY, so a session starts in seconds. Asked for:
            // "standby vms to speed up session starts". Offered wherever an
            // image is, and only then.
            if !poolImages.isEmpty {
                NavigationLink {
                    VMStandbyView(settings: settings, images: poolImages)
                } label: {
                    Label("Keep machines ready", systemImage: "bolt.horizontal")
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.accent)
                        .frame(minHeight: 44)
                }
                .fleetRow()
            }

            if settings.configured {
                // ONE ROW, AFTER THE LIST. Adding a machine is something done
                // once per machine; the list is read every time. These three
                // ways on (Keep machines ready, Add a machine, Hypervisors) are
                // rows with their words in the accent, as on the hypervisors'
                // page: they were cards, and a card on this list means a
                // machine is asking.
                NavigationLink {
                    AddMachineView(settings: settings)
                } label: {
                    Label("Add a machine", systemImage: "plus")
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.accent)
                        .frame(minHeight: 44)
                }
                .fleetRow()
            }

            // EVERY HYPERVISOR, ON ONE PAGE: Xen Orchestra's pools and Proxmox
            // VE's clusters, what the machines holding each saw, and the one
            // way to add another. Asked for: "unify the two hypervisor pages".
            // It replaces Add a hypervisor, Add Proxmox VE and the list of
            // this phone's pools, which were three rows for one thing, and
            // showed no Proxmox cluster at all. For a known admin only (nil
            // is cannot tell and draws nothing): adding one makes a user and
            // a token on the hypervisor, the fleet's business. The stacked
            // squares are the mark the Dynamic Island uses for the same job.
            if settings.configured && settings.showsAdmin {
                NavigationLink {
                    HypervisorsView(settings: settings)
                } label: {
                    Label("Hypervisors", systemImage: "square.stack.3d.up")
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.accent)
                        .frame(minHeight: 44)
                }
                .fleetRow()
            }
        }
        .listStyle(.plain)
        .listRowSpacing(Design.Space.groupTight)
        .scrollContentBackground(.hidden)
        .background(Design.Palette.bg)
        .navigationTitle("Machines")
        .refreshable { await loadHosts() }
        .task(id: "\(settings.credential)|\(settings.viewAsMember)") { await loadHosts() }
        .onChange(of: opening) { _, _ in openAsked() }
        .onChange(of: openingPool) { _, _ in openPoolAsked() }
        .navigationDestination(item: $showing) { id in hostPage(id) }
        .navigationDestination(item: $showingPool) { ask in poolPage(ask) }
        .navigationDestination(item: $showingMachine) { name in
            VMMachineView(settings: settings, name: name)
                .id(name)
        }
        // Back from adding one, the new pool is listed. And a pool asked
        // for before this tab was first drawn is opened now.
        .onAppear {
            hypervisors = XOSetupHandoff.heldPools()
            openPoolAsked()
        }
    }

    /// The machines made for you, under where each is: on your hypervisor,
    /// rented from a sandbox provider, or a container on one of your own
    /// machines (docs/api-engines.md). Three headings, because "On your
    /// hypervisor" over a machine on somebody else's cloud would be untrue,
    /// and so would "At a sandbox provider" over one on a machine you
    /// enrolled. Each is drawn only over machines of its kind.
    @ViewBuilder private var poolMachineRows: some View {
        let rented = poolMachines.filter { $0.onSandbox && !$0.onOwnBox }
        let onBoxes = poolMachines.filter(\.onOwnBox)
        let onHypervisor = poolMachines.filter { !$0.onSandbox }
        if !onHypervisor.isEmpty {
            SectionHead("On your hypervisor")
                .accessibilityAddTraits(.isHeader)
                .padding(.top, Design.Space.insideTight)
                .fleetRow()
            poolMachineLinks(onHypervisor)
        }
        if !rented.isEmpty {
            SectionHead(SandboxWords.rentedHeader)
                .accessibilityAddTraits(.isHeader)
                .padding(.top, Design.Space.insideTight)
                .fleetRow()
            poolMachineLinks(rented)
        }
        if !onBoxes.isEmpty {
            SectionHead(SandboxWords.ownHeader)
                .accessibilityAddTraits(.isHeader)
                .padding(.top, Design.Space.insideTight)
                .fleetRow()
            poolMachineLinks(onBoxes)
        }
    }

    /// A pool machine is a row (ListRow): its name, then its state in words
    /// and the line its card drew. The rows under one heading are one List
    /// row, with a hairline between each. It was a card of the same shape as
    /// every machine's, and nothing on it was asking anything.
    ///
    /// The mark agrees with the tone the card's state word wore: running is
    /// `checkmark.circle` in ok; anything else is `exclamationmark.triangle`
    /// in attention, as its word was.
    private func poolMachineLinks(_ machines: [Fleet.VMMachine]) -> some View {
        VStack(spacing: 0) {
            ForEach(machines) { m in
                if m.id != machines.first?.id { RowHairline() }
                ListRow(mark: m.state == "Running" ? "checkmark.circle" : "exclamationmark.triangle",
                        tone: m.state == "Running" ? Design.Palette.ok : Design.Palette.attention,
                        name: m.name, state: vmStateWords(m.state), rest: poolMachineLine(m),
                        action: { showingMachine = m.name })
            }
        }
        .fleetRow()
    }

    /// A rented machine says whose cloud it is on, and a container which of
    /// your machines it is on, where one on your hypervisor says its address.
    /// Named first, so the line under it stays one the compiler reads at a
    /// glance.
    private func poolMachineLine(_ m: Fleet.VMMachine) -> String {
        let place: String? = m.onSandbox ? "on \(m.providerName)" : m.ip
        return [m.standby == true ? "kept ready" : m.image, place, m.until.map { "ends \(relativeTime($0))" }].compactMap { $0 }.joined(separator: " · ")
    }

    /// Push the page somebody asked for from elsewhere, once this list knows
    /// the machine. A name it does not know is simply not opened: the list is
    /// there, and the notification may be about a box that has since gone.
    private func openAsked() {
        guard let wanted = opening else { return }
        if fleetHosts.contains(where: { $0.hostId == wanted }) || hosts.contains(where: { $0.hostId == wanted }) {
            showing = wanted
            opening = nil
        } else if loaded {
            opening = nil
        }
    }

    /// Push the pool a notification asked for. Its reconnect needs no token
    /// on this phone, only the admin sign-in, so it always opens; its page
    /// opens only for a pool this phone holds a token for, because that is
    /// what the page reads it with, and otherwise the list is there.
    private func openPoolAsked() {
        guard let wanted = openingPool else { return }
        openingPool = nil
        hypervisors = XOSetupHandoff.heldPools()
        guard wanted.reconnect || hypervisors.contains(where: { $0.address == wanted.address }) else { return }
        showing = nil
        showingMachine = nil
        showingPool = wanted
    }

    @ViewBuilder private func poolPage(_ ask: PoolAsk) -> some View {
        if ask.reconnect {
            AddHypervisorView(settings: settings, reconnectFor: ask.address, via: ask.via, storage: ask.storage)
        } else if let pool = hypervisors.first(where: { $0.address == ask.address }) {
            PoolManageView(settings: settings, pool: pool)
                .id(ask.address)
        }
    }

    @ViewBuilder private func hostPage(_ id: String) -> some View {
        let reporting = fleetHosts.first { $0.hostId == id }
        let member = hosts.first { $0.hostId == id }
        // Nil health for a silent machine, not a guess: the page shows what a
        // machine reports, and this one reports nothing. Its membership record
        // is what there is, and it is what New pairing code, Let it back in
        // and Remove this machine act on. The reason names the one remedy for
        // a reinstall; a revoked machine's remedy is the button, and the
        // state word above already says revoked.
        HostView(
            settings: settings,
            hostId: id,
            initialHealth: reporting?.health,
            initialState: reporting?.state ?? (member?.isRevoked == true ? "revoked" : "not reporting"),
            initialReason: reporting?.reason ?? (member?.isRevoked == true
                ? "Not connected since it was revoked."
                : "Not connected. If you reinstalled it, use New pairing code."),
            initialReasonCode: reporting?.reasonCode,
            enrolled: member,
            initialHolder: reporting?.holder == true,
            initialHolds: reporting?.holds,
            initialHoldsKind: reporting?.holdsKind,
            holdsHere: reporting?.holds.map { a in hypervisors.contains { $0.address == a } } ?? false,
            mayAdminister: reporting?.mayAdminister ?? true,
            onChange: { await loadHosts() },
        )
        // A NEW PAGE FOR A NEW MACHINE. Beside the list, opening another
        // machine put its page where the last one was, and SwiftUI kept the
        // last one's state and did not ask again: the page loads once, so it
        // went on showing the first machine. Keyed on the machine, it is
        // built, and asked for, afresh. The same on Sessions (FleetView).
        .id(id)
    }

    private func reportingCard(_ host: Fleet.FleetHost) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
                // A hostname is compared character by character against a
                // terminal, at the weight a headline gets.
                Text(host.hostId)
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
                Image(systemName: "chevron.right")
                    .fleetType(.micro)
                    .foregroundStyle(Design.Palette.inkDim)
                    .accessibilityHidden(true)
                Spacer(minLength: 0)
                // Colour reinforces the word; it never carries the meaning alone.
                Text(host.state ?? "unknown")
                    .fleetType(.label)
                    .foregroundStyle(host.state == "healthy" ? Design.Palette.ok : Design.Palette.attention)
            }
            // ONLY WHEN IT IS NEWS. "reporting normally" under "healthy" is the
            // same fact twice. THE WORD, NOT THE SENTENCE: the fleet's code
            // for the reason becomes the row's one to three words
            // (ReasonWords.host), and the sentence is the page's, under
            // Details. A coordinator too old to send a code leaves the
            // sentence here, as before (FleetHost.reasonRow).
            if let reason = host.reasonRow, !reason.isEmpty, (host.state ?? "") != "healthy" {
                Text(reason).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
            }
            healthLines(for: host)
        }
        .contentShape(Rectangle())
        .fleetCard(radius: Design.Radius.cardSmall, ring: hostRing(host))
        .accessibilityElement(children: .combine)
    }

    /// An enrolled machine that is not reporting, revoked or gone quiet: a
    /// card with the attention ring, because nobody can hear it, and that is
    /// not calm.
    private func silentCard(_ host: Fleet.Host) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
                Text(host.hostId)
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
                Image(systemName: "chevron.right")
                    .fleetType(.micro)
                    .foregroundStyle(Design.Palette.inkDim)
                    .accessibilityHidden(true)
                Spacer(minLength: 0)
                Text(host.isRevoked ? "revoked" : "not reporting")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.attention)
            }
            Text(absence(host))
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
        }
        .contentShape(Rectangle())
        .fleetCard(radius: Design.Radius.cardSmall, ring: Design.Palette.attention.opacity(0.55))
        .accessibilityElement(children: .combine)
    }

    /// A reporting machine that needs nothing (needsALook is false), as a row:
    /// its id in monospace, "healthy" in the ok tone, then what it runs
    /// (describeRunning, the line its card drew). It opens the machine's page
    /// the way a card does, by setting `showing`.
    ///
    /// WHO CAN START A SESSION HERE is not on the row. On a calm machine that
    /// line is news but not a fault ("2 people · eli@example.com · max"), and
    /// a row has one line; it is on the machine's page (HostView), where it
    /// always was. When it IS a fault, needsALook makes the machine a card,
    /// and the card draws it in the attention tone as before.
    ///
    /// The mark is `checkmark.circle`: a shape that says healthy without the
    /// green.
    ///
    /// A POOL'S OWN MACHINE SAYS SO, AND WHICH HYPERVISOR, first on the line
    /// (holderRowWords): "healthy · holds Proxmox VE at 10.69.10.10:8006 ·
    /// main-956". Its who-can-start line is where a holder said what it was,
    /// and the row has none, so a calm holder read like any other machine
    /// while one that wanted a look, being a card, said "Manages this pool".
    /// The same shape as every row, whichever hypervisor; what it runs
    /// follows, and is what gives way when the line is too long.
    private func reportingRow(_ host: Fleet.FleetHost) -> some View {
        ListRow(mark: "checkmark.circle", tone: Design.Palette.ok, name: host.hostId, monospacedName: true,
                state: "healthy", rest: rowRest(host),
                action: { showing = host.hostId })
            .accessibilityHint("Opens its page")
    }

    /// The row's line after "healthy": what a holder holds, then what it runs.
    private func rowRest(_ host: Fleet.FleetHost) -> String {
        let running = describeRunning(host)
        guard host.holder == true else { return running }
        return [holderRowWords(holds: host.holds, kind: host.holdsKind), running]
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
    }

    /// What this box says about itself, as lines. A method rather than more of
    /// the card's body: the Swift type checker gives up on a body this size,
    /// and only on CI.
    @ViewBuilder
    private func healthLines(for host: Fleet.FleetHost) -> some View {
        // WHO CAN START A SESSION HERE, and as whom. Zero is the real fault and
        // the only thing worth colouring; nil is an older host and says nothing.
        if let accounts = host.health?.claudeAccounts, whoCanStartIsNews(accounts, state: host.state) {
            let auth = host.health?.runnerAuth
            let runner = host.ephemeral == true
            let holder = host.holder == true
            Text(describeWhoCanStart(accounts, account: host.health?.account, runnerAuth: auth, runner: runner, holder: holder,
                                     holds: host.holds, holdsKind: host.holdsKind))
                .fleetType(.micro)
                .foregroundStyle(whoCanStartIsFault(accounts, runnerAuth: auth, runner: runner, holder: holder)
                                 ? Design.Palette.attention : Design.Palette.inkDim)
        }
        // THE SECOND WAY TO BE SIGNED OUT: the credential file a session is
        // actually handed. Shown only when it is DEAD; an expired token that
        // can renew itself is the ordinary state of a box nobody has touched.
        if let credential = host.health?.credential, credential.isDead {
            Text(credential.summary ?? "Sessions started here will come up signed out.")
                .fleetType(.micro).foregroundStyle(Design.Palette.bad)
        }
        // Version, what it is behind, and which releases it takes: one line,
        // in the order somebody asks.
        Text(describeRunning(host))
            .fleetType(.micro)
            .foregroundStyle(host.updatePending ? Design.Palette.attention : Design.Palette.inkDim)
        if let system = host.health?.updates?.system, !system.isEmpty {
            Text("OS: \(system)").fleetType(.micro).foregroundStyle(Design.Palette.attention)
        }
        if host.health?.updates?.rebootRequired == true {
            Text("reboot required").fleetType(.micro).foregroundStyle(Design.Palette.attention)
        }
    }

    /// A machine that wants something wears the attention ring: not healthy,
    /// an update waiting, or nobody able to start a session on it. Calm
    /// recedes, trouble comes forward.
    private func hostRing(_ host: Fleet.FleetHost) -> Color {
        let unwell = (host.state ?? "unknown") != "healthy"
        let waiting = host.updatePending
        let unusable = whoCanStartIsFault(host.health?.claudeAccounts ?? 1, runnerAuth: host.health?.runnerAuth,
                                          runner: host.ephemeral == true, holder: host.holder == true)
        return unwell || waiting || unusable ? Design.Palette.attention.opacity(0.55) : Design.Palette.ring
    }

    /// Whether a reporting machine comes forward as a card rather than a row.
    ///
    /// ONE PREDICATE, THE SAME NAME AND THE SAME CASES ON BOTH PHONES
    /// (MachinesScreen.kt), so the two lists cannot drift on which machine is
    /// news. It is true exactly when the machine's card, as drawn today, would
    /// say something wants a look: the ring (hostRing) or any line in the
    /// attention or bad tone (healthLines). The cases:
    ///
    ///   1. not healthy                  ring
    ///   2. an update waiting            ring, and the running line in attention
    ///   3. nobody can start a session   ring, and the who-can-start line in attention
    ///   4. a dead credential            the signed-out line in bad
    ///   5. OS updates waiting           the "OS: …" line in attention
    ///   6. a reboot required            the "reboot required" line in attention
    ///
    /// Android has a seventh, a packaged box's release sentence when it is in
    /// attention, because only Android's card draws that line.
    ///
    /// It chooses card or row and nothing else: cards come first, then rows,
    /// each in the order the fleet sent them. A machine that is not reporting
    /// is never asked: it is always a card (silentCard), because nobody can
    /// hear it.
    private func needsALook(_ host: Fleet.FleetHost) -> Bool {
        if (host.state ?? "unknown") != "healthy" { return true }
        if host.updatePending { return true }
        if whoCanStartIsFault(host.health?.claudeAccounts ?? 1, runnerAuth: host.health?.runnerAuth,
                              runner: host.ephemeral == true, holder: host.holder == true) { return true }
        if host.health?.credential?.isDead == true { return true }
        if let system = host.health?.updates?.system, !system.isEmpty { return true }
        if host.health?.updates?.rebootRequired == true { return true }
        return false
    }

    /// "never connected" is a different fact from "last seen a while ago": one
    /// is a box that enrolled and never came up, the other one that went away.
    private func absence(_ host: Fleet.Host) -> String {
        if let seen = host.lastSeenAt, seen > 0 { return "last seen \(relativeTime(seen))" }
        return "never connected"
    }

    @MainActor
    private func loadHosts() async {
        guard settings.configured else { return }
        hypervisors = XOSetupHandoff.heldPools()
        // TWO ANSWERS, ONE WAIT: the cost is the slower of them, not the sum.
        // Enrolled is the membership (keys, revocation); reporting is what
        // each machine is saying now. Different questions.
        let fleet = Fleet(settings: settings)
        async let reporting = fleet.fleetHosts()
        async let enrolled = fleet.enrolledHosts()
        async let onPools = fleet.vmMachines()
        async let images = fleet.vmImages()
        async let asking = fleet.holders()
        // A FAILED REQUEST IS NOT AN EMPTY FLEET. A list that was right ten
        // seconds ago is a better answer than nothing, and the next refresh
        // corrects it.
        // A machine that stops reporting moves to the silent cards, one
        // that needs a look leaves the rows and arrives as a card, and one that
        // joins arrives, rather than the list becoming another list.
        let gotReporting = try? await reporting
        let gotEnrolled = try? await enrolled
        let gotPools = try? await onPools
        let gotImages = try? await images
        let gotAsking = try? await asking
        withAnimation(Design.Motion.settle(reduceMotion)) {
            if let got = gotReporting { fleetHosts = got }
            if let got = gotEnrolled { hosts = got }
            if let got = gotPools { poolMachines = got }
            if let got = gotImages { poolImages = got }
            if let got = gotAsking { waitingHolders = got }
        }
        loaded = true
        openAsked()
    }
}

/// Milliseconds since the epoch, as words: "2 hours ago".
func relativeTime(_ at: Double) -> String {
    let date = Date(timeIntervalSince1970: at / 1000)
    let f = RelativeDateTimeFormatter()
    f.unitsStyle = .full
    return f.localizedString(for: date, relativeTo: Date())
}

/// A pool a notification is about, and what to open for it: its page, or the
/// reconnect for its servers, starting from the machine that noticed; for
/// its storage when the push was about storage, so a machine that cannot
/// plug it in is refused rather than reconnecting the servers alone.
struct PoolAsk: Hashable {
    let address: String
    var reconnect = false
    var via: String? = nil
    var storage = false
}
