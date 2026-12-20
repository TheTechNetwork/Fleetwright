import LocalAuthentication
import SwiftUI

/// One machine, everything about it, on a page of its own.
///
/// WHY THIS EXISTS. The fleet screen was two lists of the same machines — a
/// "Hosts" section carrying fingerprints and a revoke swipe, and a "Fleet"
/// section carrying health — so every box appeared twice, four hundred points
/// apart, and neither entry was complete. Below them sat four controls per card:
/// Check, Reboot, a full-width channel picker and a sign-in link, on every
/// machine, whether or not anything was wanted.
///
/// Putting the controls behind a tap made it worse rather than better. A row
/// that grows inside a List jumps: the height changes with no transition to
/// carry it, and what appears is the same wall arriving all at once. That was
/// the right instinct applied in the wrong place — the answer to "this card is
/// doing too much" is not "do it on demand", it is that a machine is a SUBJECT
/// and deserves a page.
///
/// So the list says what each machine is, and this says everything you can do
/// about one. A push animates itself, the controls get room instead of a squeeze
/// between two other cards, and the fingerprint finally sits next to the machine
/// it identifies rather than in a second list of names.
///
/// IT OWNS ITS OWN STATE, deliberately. SettingsView holds one busy flag, one
/// result string and one reboot ceremony shared across every host — which is
/// why the answer had to be tagged with a hostId to be rendered in the right
/// row. Here there is one host, so there is one of each, and none of it can be
/// about a different machine.
struct HostView: View {
    let settings: Settings
    let hostId: String
    /// What the fleet last reported when this page opened.
    ///
    /// Passed in rather than fetched: the list already has it, and a page that
    /// starts blank to ask a question it was handed the answer to is the fault
    /// this whole change is about. It seeds the state below and is not read
    /// again.
    let initialHealth: Fleet.HostHealth?
    let initialState: String?
    let initialReason: String?
    /// The code beside the reason (Fleet.FleetHost.reasonCode), which gives
    /// the page its status word and puts the sentence under Details. Nil
    /// from an older coordinator, and for a silent or revoked machine, whose
    /// sentence this screen's list composed itself: then the sentence is
    /// the status line, as before.
    var initialReasonCode: String? = nil
    /// The membership record: fingerprint and whether it has been revoked.
    let enrolled: Fleet.Host?
    /// A pool's own machine, as the list last said (Fleet.FleetHost.holder).
    var initialHolder: Bool = false
    /// The pool it holds, as the list last said (Fleet.FleetHost.holds), and
    /// whether this phone holds that pool's token: Make it again is offered
    /// only with both, since the policy screen it opens starts from that
    /// record (C-2).
    var initialHolds: String? = nil
    /// What kind of place that is, `xo` or `proxmox` (Fleet.FleetHost.holdsKind),
    /// for the sentence that says which hypervisor it holds (describeHolder).
    var initialHoldsKind: String? = nil
    var holdsHere: Bool = false
    /// ONLY WHERE THEY WOULD DO SOMETHING (C-2). The coordinator refuses a
    /// member's channel, image, labels, update, upgrade and reboot on a
    /// machine that runs anybody's work but theirs, because each reaches that
    /// work, so those controls are not drawn there; what each is set to still
    /// is. As the list last said (Fleet.FleetHost.mayAdminister), and true
    /// where it could not tell.
    var mayAdminister: Bool = true
    /// Called when this page changes something the list should know about.
    var onChange: () async -> Void = {}

    @Environment(\.dismiss) private var dismiss
    /// WHAT THIS MACHINE IS SAYING NOW, and the reason it is state rather than
    /// a parameter.
    ///
    /// These were `let`s captured when the page was pushed, so nothing on it
    /// could ever change: Check answered, the reply appeared in the box at the
    /// bottom, and the summary above went on saying what it said when the page
    /// opened. "Apply update" could not appear no matter what the check found,
    /// because the value it is gated on was a constant. The page had to be left
    /// and re-entered to show its own answer.
    @State private var health: Fleet.HostHealth?
    @State private var state: String?
    @State private var reason: String?
    @State private var reasonCode: String?
    @State private var holder = false
    @State private var holds: String?
    @State private var holdsKind: String?
    /// Where this machine was made, when it is a lasting machine (protocol 32).
    @State private var lasting: Fleet.FleetHost.LastingPlace?
    /// WHETHER WHAT IT HOLDS IS A PROXMOX VE CLUSTER, as the fleet's list of
    /// hypervisors says (`kind`). Its own machine is made again by the
    /// cluster's setup run again over SSH, which needs no token on this phone,
    /// so it is offered where the Xen Orchestra one is not.
    @State private var holdsProxmox = false
    /// What the row to this machine's own page says, when it is a container
    /// on one of your own machines (docs/api-engines.md): read for a `vm-`
    /// machine, and nil until the fleet has said and for a machine on your
    /// own hypervisor.
    @State private var ownLink: String?
    @State private var busy = false
    @State private var result = ""
    @State private var channel: String?
    @State private var channelPinned = false
    /// Which image new sessions here run in, and whether that is the box's own
    /// environment talking. State for the same reason the channel is: the
    /// picker has to move when the host confirms, not fifteen seconds later.
    @State private var sandbox: Fleet.HostHealth.Sandbox?
    /// Every label this box carries, and the subset that can be taken off. Two
    /// lists rather than one flag per chip, because that is the shape the host
    /// sends and re-deriving it here is a second place to be wrong.
    @State private var labels: [String] = []
    @State private var setLabels: [String] = []
    /// Which service journals this box can read. Nil until a host says, and
    /// rendered as a sentence then rather than as three guesses.
    @State private var logs: [String]?
    /// What this box writes into every new session, in characters. See
    /// HostHealth.houseRules for the three states; the screen draws two of
    /// them and stays quiet for nil.
    @State private var houseRules: Int?
    /// The label being typed. Cleared when it lands, whether or not it worked —
    /// a field still holding a name that was refused looks like it can be
    /// pressed again.
    @State private var newLabel = ""
    @State private var rebootPin = ""
    /// Where in the ceremony this page is, so it can show one step rather than
    /// all of them.
    @State private var rebootStage: RebootStage = .idle
    private enum RebootStage { case idle, asking, confirming }
    /// Face ID was unavailable or declined, so the hostname is asked for the
    /// way the chat flow asks for it.
    @State private var needsTypedConfirmation = false
    /// What the machine said a reboot would cost, from its own step one.
    @State private var cost: Fleet.Reply.RebootCost?
    @State private var rebootConfirm = ""
    @State private var confirmingRevoke = false
    @State private var pin = ""
    /// The address being typed to pin as an admin here. Cleared when it is
    /// sent, as a label is.
    @State private var newAdmin = ""
    /// Whether the one explanation on this page, under Allowed from the app,
    /// is open. Closed by default: it is the mechanism, read once.
    @State private var howGrantsWork = false
    /// WHAT THE LAST CHECK SAID A PLAIN UPGRADE KEEPS BACK, and the plan
    /// for upgrading it. State of their own and not part of `health`: they
    /// come only from a Check's reply, and the fleet's snapshot that
    /// `reload()` puts into `health` after every action does not carry them,
    /// so held there they would vanish half a second after they arrived.
    /// Nil until a Check says, and after a held upgrade that went through,
    /// whose plan is spent.
    @State private var held: [Fleet.HostHealth.HeldPackage]?
    @State private var heldPlan: Fleet.HostHealth.HeldPlan?
    /// The confirmation, while it is open (HeldUpgradeConfirm).
    @State private var heldAsk: HeldAsk?

    /// UPDATE, UPGRADE, REBOOT, THE CHANNEL AND THE IMAGE ONLY WHERE THE
    /// MACHINE WILL TAKE THEM FROM THIS PERSON (C-2): the coordinator's rule
    /// (mayAdminister), and then the machine's own, when it pins its admins
    /// and this person is not one, or nobody pinned can sign
    /// (HostHealth.boxWideAllowed). A machine that pins nobody, or cannot pin,
    /// leaves the first rule alone, as before. Labels are the coordinator's
    /// alone and stay on mayAdminister.
    private var mayActOnBox: Bool { mayAdminister && (health?.boxWideAllowed ?? true) }

    private var fleet: Fleet { Fleet(settings: settings) }

    var body: some View {
        List {
            Section {
                summary
            }

            // THE POOL IT HOLDS, and the one thing done to a pool's own
            // machine from the pool's side: Make it again, which removes it,
            // disk and all, and makes a new one from the newest build, which
            // asks to join. It lived on the policy screen alone, a page away
            // from the machine it replaces. Asked for: "Holder should also
            // allow to rebuild from that page". Offered only where it does
            // something (C-2): the fleet said which pool this machine holds,
            // this phone holds that pool's token, and this person is the
            // admin a policy change takes (ManageView, the same rule). It
            // opens that screen, which does the rest by itself after the same
            // sign-in as any policy change: no Apply to scroll to. Asked for:
            // "Recreate the holder from the holder page less clicks".
            if holder, let holds, holdsHere, settings.showsAdmin {
                Section {
                    NavigationLink {
                        AddHypervisorView(settings: settings, policyFor: holds, makeHolderAgain: true)
                    } label: {
                        VStack(alignment: .leading, spacing: Design.Space.hair) {
                            Text(holderAgainTitle).fleetType(.body)
                            Text(holderAgainLine).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                        }
                        .frame(minHeight: 44)
                    }
                } header: {
                    SectionHead(holds)
                }
            }

            // A PROXMOX VE CLUSTER'S OWN MACHINE, made again the way the
            // cluster's page does it: its setup, run again over SSH with the
            // machine of its own made again, which needs the node's sign-in
            // and no token on this phone. Asked for: "the make it again from
            // the holder page on xen doesnt exist on holder on proxmox". The
            // admin's, as on Xen Orchestra.
            if holder, let holds, !holdsHere, holdsProxmox, settings.showsAdmin {
                Section {
                    NavigationLink {
                        AddProxmoxView(settings: settings, startNode: HypervisorAddress.node(holds), startOptions: ProxmoxOptions(holder: true, holderAgain: true))
                    } label: {
                        VStack(alignment: .leading, spacing: Design.Space.hair) {
                            Text(holderAgainTitle).fleetType(.body)
                            Text(holderAgainLine).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                        }
                        .frame(minHeight: 44)
                    }
                } header: {
                    SectionHead(holds)
                }
            }

            // PAGES THROUGH THIS MACHINE: see pagesSection.
            pagesSection

            Section {
                Button("Check for updates") { run { try await fleet.updates(host: hostId) } }
                    .buttonStyle(.fleetQuiet)
                // THE RESTART RIDES ONLY WHERE THE BOX RESTARTS ITSELF
                // (`platform.selfRestart`, HostHealth.restartsToApply).
                // Anywhere else it is a hub that stops and does not come
                // back, so the update installs without it, and "is installed
                // and not yet running. A restart applies it." above says what
                // is left. A box that says nothing about its platform is an
                // older one, and is asked as before.
                if mayActOnBox && health?.updates?.appUpdatePending == true {
                    Button("Apply update") { run { try await fleet.update(host: hostId, restart: health?.restartsToApply != false) } }
                        .buttonStyle(.fleetPrimary)
                }
                // ONLY WHERE IT WOULD WORK. A box that has not granted the
                // upgrade refuses it with a paragraph; the button that earns
                // that paragraph is the fault C-2 names. Nil is cannot tell
                // (an older host) and keeps the button — the refusal explains.
                // A Mac says upgrades are not available at all, and the
                // coordinator refuses one unsent; Allowed from the app says so.
                if mayActOnBox && health?.updates?.systemPending == true && health?.updates?.grants?.upgrades != false && health?.upgradesUnavailable != true {
                    Button("Apply system upgrade") { run { try await fleet.upgrade(host: hostId, apply: true) } }
                        .buttonStyle(.fleetQuiet)
                }
                // WHAT THAT UPGRADE LEAVES, from the last Check
                // (HeldPackages.swift). Said to anybody who can see the
                // page, since it explains a count they can see; offered only
                // with a plan to show and a machine that takes upgrades from
                // the app (C-2). Nil held says nothing: cannot tell is not
                // none.
                if let names = HeldWords.held(held) {
                    Text(HeldWords.line(names))
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fixedSize(horizontal: false, vertical: true)
                    if mayActOnBox, let plan = heldPlan, health?.updates?.grants?.upgrades == true, health?.upgradesUnavailable != true {
                        Button(HeldWords.button) { heldAsk = HeldAsk(id: UUID(), plan: plan, note: nil) }
                            .buttonStyle(.fleetQuiet)
                    }
                }
                // WHAT THE LAST UPDATE DID NOT FINISH, in the host's words:
                // the session image it could not pull, the root repair and
                // why it stopped, in the installer's own words where it gave
                // them (src/core/migrate.js, healStopped), with a command only
                // where running it would help. This used to be a sentence in a
                // reply that had already scrolled away under a flag that said
                // ok; now it stays until an update finishes the step.
                // Attention, not error: the box works, and part of what was
                // asked for is still waiting. Selectable, because the reason
                // names paths and the command is typed on the box. Same rule
                // as Android.
                if let incomplete = health?.updates?.incomplete {
                    Text(incomplete)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.attention)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                }
                // Said once, at the top, so the settings further down read as
                // answers and not as controls that went missing.
                if !mayAdminister {
                    Text("Only an admin can change this machine.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
            } header: {
                SectionHead("Software")
            }

            // BESIDE THE BUTTONS IT DECIDES, so a missing Apply update reads
            // as this machine's rule and not as a fault.
            adminsSection

            allowedSection

            // WHAT IT LOGGED, THIRD. At night the order somebody asks is what
            // is it saying, what did it write down, and what can I do; this
            // was section nine of ten, under Labels and House rules.
            logsSection

            Section {
                // NO "SIGN IN TO CLAUDE" HERE ANY MORE. It signed a person in on
                // this machine for this machine, which then held its own refresh
                // token; a person's login is kept in their vault and this
                // machine is given it once they approve it, below
                // (docs/vault.md).
                if let fingerprint = enrolled?.fingerprint, !fingerprint.isEmpty {
                    // NEXT TO THE MACHINE IT IDENTIFIES. It lived in a separate
                    // list of names, which is the one place it cannot do its
                    // job: two machines claiming one name is exactly when you
                    // need to see which key is which, beside everything else
                    // that machine is saying.
                    LabeledContent("Key") {
                        Text(fingerprint)
                            .fleetType(.labelMono)
                            .foregroundStyle(Design.Palette.inkDim)
                            .textSelection(.enabled)
                    }
                }
                // MAY THIS BOX HOLD YOUR CREDENTIALS, beside the Key it is
                // decided by. It was five levels deep under Add a machine, with
                // the fingerprint shown apart from this row.
                if let member = enrolled, !member.isRevoked, member.ephemeral != true {
                    VaultApproval(settings: settings, host: member)
                }
            } header: {
                SectionHead("Identity")
            }

            // HOW IT IS SET UP, after what is wrong with it. Each of these is
            // decided once and read rarely.
            channelSection

            // NOT ON A BOX WITH NO SANDBOX: a Mac's hub refuses `sandbox`,
            // since no session there runs in an image, so a picker would be
            // a dead control (C-2). The summary already says why.
            if health?.sandboxUnavailable != true {
                sandboxSection
            }

            // WHAT ITS SESSIONS CAN REACH, under the image they run in.
            egressSection

            // WHICH ENGINES IT RUNS, under the image that decides it.
            enginesSection
            sessionTreesSection

            labelsSection

            houseRulesSection

            // WHETHER IT CAN RUN MICROVMS, and for a lasting machine where it
            // is and its Delete (LastingMachineSheet.swift).
            LastingHostSection(settings: settings, hostId: hostId, lasting: lasting, platform: health?.platform) { said in
                result = said
                Task { await onChange() }
            }

            dangerSection

            if !result.isBlank {
                Section {
                    // THE BOX'S OWN WORDS, on an inner surface: this is quoted
                    // from somewhere else and should not look like something
                    // this screen said.
                    //
                    // `isBlank`, not `isEmpty`: a journal that answers with
                    // whitespace is a box saying nothing, and a card drawn
                    // around nothing is the empty rectangle this app shipped
                    // once already. See String.isBlank.
                    Text(result)
                        .fleetType(.labelMono)
                        .foregroundStyle(Design.Palette.ink)
                        .textSelection(.enabled)
                }
                .listRowBackground(Design.Palette.inner)
            }
        }
        .fleetPage()
        .navigationTitle(hostId)
        .navigationBarTitleDisplayMode(.inline)
        .disabled(busy)
        // AFTER `.disabled(busy)`, so the confirmation, open while the
        // machine answers, keeps its Cancel; Upgrade is held off by
        // `sending` instead.
        .sheet(item: $heldAsk) { ask in
            HeldUpgradeConfirm(plan: ask.plan, note: ask.note, sending: busy) { upgradeHeld(ask.plan) }
        }
        .task {
            health = initialHealth
            state = initialState
            reason = initialReason
            reasonCode = initialReasonCode
            holder = initialHolder
            holds = initialHolds
            holdsKind = initialHoldsKind
            if initialHolder, let a = initialHolds, !holdsHere, settings.showsAdmin {
                holdsProxmox = (try? await fleet.hypervisors())?.contains { $0.address == a && $0.kind == "proxmox" } ?? false
            }
            channel = initialHealth?.channel
            channelPinned = initialHealth?.channelPinned ?? false
            sandbox = initialHealth?.sandbox
            labels = initialHealth?.labels ?? []
            setLabels = initialHealth?.setLabels ?? []
            logs = initialHealth?.logs
            houseRules = initialHealth?.houseRules
        }
    }

    // MARK: - the parts
    //
    // Split up because this screen's body grew past what the Swift type checker
    // will spend on one expression — the failure names a line nobody edited, and
    // it only happens on CI, which is the only machine that builds for a device.

    @ViewBuilder private var summary: some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            HStack(alignment: .firstTextBaseline) {
                Text(state ?? "unknown")
                    .fleetType(.bodyStrong)
                    .foregroundStyle(state == "healthy" ? Design.Palette.ok : Design.Palette.attention)
                Spacer(minLength: 0)
            }
            // Only when it is news. "reporting normally" under the word
            // "healthy" is the same fact twice. THE WORD AS THE STATUS LINE
            // (ReasonWords.host) and the fleet's sentence under Details: the
            // sentence is the mechanism, which this page says once, behind a
            // disclosure (docs/design-system.md, Words). With no code, from
            // an older coordinator or for a machine the list composed the
            // sentence for, the sentence is the line, as before.
            if let reason, !reason.isEmpty, state != "healthy" {
                if let word = ReasonWords.host(reasonCode) {
                    Text(word).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                    DisclosureGroup("Details") {
                        Text(reason).fleetType(.label).foregroundStyle(Design.Palette.inkDim).textSelection(.enabled)
                    }
                    .fleetType(.label)
                    .frame(minHeight: 44)
                } else {
                    Text(reason).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
            }
            if let accounts = health?.claudeAccounts, whoCanStartIsNews(accounts, state: state) {
                let runner = enrolled?.ephemeral == true
                Text(describeWhoCanStart(accounts, account: health?.account, runnerAuth: health?.runnerAuth, runner: runner, holder: holder,
                                         holds: holds, holdsKind: holdsKind))
                    .fleetType(.label)
                    .foregroundStyle(whoCanStartIsFault(accounts, runnerAuth: health?.runnerAuth, runner: runner, holder: holder)
                                     ? Design.Palette.attention : Design.Palette.inkDim)
            }
            // A MAC HAS NO SANDBOX, said under who can start, since it is the
            // other half of that answer: only its admins can (hosts.js
            // runsSessionsFor). Dim, not attention: nothing on the Mac is
            // wrong and nothing set there changes it, so no fix is named
            // (scheduler.js NOT_CONTAINED, `platform`). Only where the box
            // says it is a Mac; anything else is drawn as before.
            if health?.macWithoutSandbox == true {
                Text(MacWords.noSandbox)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
            }
            // WHAT IT RUNS (docs/engines.md): "Runs: Claude Code, Codex". A
            // machine that says nothing about engines runs Claude Code
            // alone and is said to; one that has reported nothing at all
            // gets no line. NOT ON ONE THAT SPEAKS 25: its Engines section
            // says it row by row, and says Unknown where this line would
            // say Claude Code for a machine that could not tell.
            if health?.reportsEngineSettings != true {
                if let runs = machineRunsLine(health) {
                    Text(runs).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
                // AND THE API PROVIDERS ITS OPERATOR TURNED ON
                // (docs/api-engines.md), by name, under what it runs. A
                // machine that names none gets no line: that is every
                // machine until somebody with a shell on it says otherwise.
                if let keys = machineApiProvidersLine(health?.apiProviders) {
                    Text(keys)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            if let version = health?.version?.head, !version.isEmpty {
                Text(version).fleetType(.labelMono).foregroundStyle(Design.Palette.inkDim)
            }
            if let waiting = health?.version?.restartWaitingFor {
                // The gap, in the attention colour: this is the one line on the
                // page that says the machine is not running what it holds.
                Text("\(waiting) is installed and not yet running. A restart applies it.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.attention)
            }
            if health?.version?.rootHalfBehind == true {
                // ROOT'S HALF, in the same colour and for the same reason: a
                // fact about this machine that the fleet could only learn from
                // a journal. What still works comes first, so it reads as one
                // command and not a broken machine; Check carries the command
                // itself, with the real path, because the host knows it and
                // this screen does not.
                Text("The update helper is out of date. Updates still apply; Check for updates shows the fix.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.attention)
            }
        }
        .padding(.vertical, Design.Space.hair)
    }

    @ViewBuilder private var channelSection: some View {
        Section {
            if channelPinned {
                // Said as an answer rather than offered as a choice, because
                // the box's environment is forcing it and a picker that refuses
                // is worse than a sentence.
                LabeledContent("Channel") {
                    Text("\(channel ?? "stable"), fixed on this machine").fleetType(.label)
                }
            } else if let now = channel, !mayActOnBox {
                LabeledContent("Channel") { Text(now).fleetType(.label) }
            } else if let now = channel {
                Picker("Channel", selection: Binding(
                    get: { now },
                    set: { pick in run { try await fleet.channel(host: hostId, to: pick) } }
                )) {
                    Text("Stable").tag("stable")
                    Text("Rolling").tag("rolling")
                }
                .pickerStyle(.segmented)
            }
        } header: {
            SectionHead("Releases")
        } footer: {
            Text("Stable takes published releases. Rolling takes the newest build of main, on every merge.")
        }
    }

    /// WHICH IMAGE A SESSION HERE GETS. A segmented control, the same shape
    /// as the channel above it, because it is the same kind of question and
    /// answering it differently would make two identical decisions look like
    /// different ones. Four images on a machine that speaks 25, the two
    /// without engines on an older one, which refuses the others (C-2).
    @ViewBuilder private var sandboxSection: some View {
        Section {
            if let now = sandbox {
                if now.pinned == true || sessionImageName(now.variant) == nil {
                    // AN ANSWER, NOT A CHOICE. Either the box's environment
                    // names the image, or it is on one that is none of the
                    // published ones, and in both cases a picker would have
                    // to show a segment for a state it cannot switch to, or
                    // silently round the box to one it is not on.
                    LabeledContent("Image") {
                        Text(now.pinned == true ? "Fixed on this machine" : "Custom image")
                            .fleetType(.label)
                    }
                    if let image = now.image, !image.isEmpty {
                        Text(image)
                            .fleetType(.labelMono)
                            .foregroundStyle(Design.Palette.inkDim)
                            .textSelection(.enabled)
                    }
                } else if !mayActOnBox {
                    LabeledContent("Image") {
                        Text(sessionImageName(now.variant) ?? "").fleetType(.label)
                    }
                } else {
                    // SEGMENTED WHERE THE WORDS FIT, a menu where they do not:
                    // four segments at a large text size cut "Browser and
                    // engines" to a few letters, and a choice nobody can read
                    // is not one.
                    ViewThatFits(in: .horizontal) {
                        imagePicker(now).pickerStyle(.segmented)
                        imagePicker(now).pickerStyle(.menu)
                    }
                }
            } else {
                // NIL IS CANNOT TELL (§7). A host older than this verb sends
                // nothing, and a control defaulted to "No browser" would tell
                // somebody their machine has no Chromium when it might. One
                // word, as a value: never "none".
                LabeledContent("Image") {
                    Text("Unknown").fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
            }
        } header: {
            SectionHead("Session image")
        } footer: {
            Text("Browser includes Chromium. Running sessions keep the image they started in.")
        }
    }

    /// WHAT ITS SESSIONS CAN REACH ON THE INTERNET (Egress.swift), for
    /// every machine that reports, a Mac with no sandbox included: "No
    /// sandbox" is an answer, and one too old to say is Unknown, never open
    /// (C-5). Nothing for a machine with no report at all, whose page says
    /// it cannot be heard from.
    @ViewBuilder private var egressSection: some View {
        if let health {
            MachineEgressSection(egress: health.egress, why: health.egressWhy,
                                 machine: hostId, seen: health.egressSeen, administers: mayAdminister,
                                 allow: EgressAllow.Machine(speaks: health.`protocol`, allowed: health.egressAllowed, runs: mayActOnBox),
                                 lan: health.egressLan, mayTurnLan: mayActOnBox,
                                 settings: settings)
        }
    }

    /// The image picker itself, drawn as segments or as a menu by whichever
    /// fits (sandboxSection).
    private func imagePicker(_ now: Fleet.HostHealth.Sandbox) -> some View {
        Picker("Image", selection: Binding(
            get: { now.variant ?? "minimal" },
            set: { pick in run { try await fleet.sandbox(host: hostId, to: pick) } }
        )) {
            ForEach(sessionImagesOffered(health)) { image in
                Text(image.says).tag(image.variant)
            }
        }
    }

    /// The image with engines this person may switch this machine to, or nil
    /// where Use the image with engines is not offered (C-2): the picker's
    /// own rule, on a machine whose image is one of the two without engines
    /// and not fixed on the machine.
    private var enginesImageOffer: String? {
        guard mayActOnBox, health?.sandboxUnavailable != true, let now = sandbox, now.pinned != true else { return nil }
        return imageWithEngines(now.variant)
    }

    /// WHICH ENGINES IT RUNS, AND WHY NOT, on a machine that speaks 25
    /// (MachineEngines.swift). An older machine has no section: its summary
    /// says "Runs:" as it did. The switch is drawn for whoever may act on the
    /// machine, which is who it takes `boxengines` from.
    @ViewBuilder private var enginesSection: some View {
        if let health, health.reportsEngineSettings {
            MachineEnginesSection(
                health: health,
                mayAct: mayActOnBox,
                enginesImage: enginesImageOffer,
                busy: busy,
                useImage: { to in run { try await fleet.sandbox(host: hostId, to: to) } },
                turn: { engines, providers in
                    run { try await fleet.boxEngines(host: hostId, enginesOff: engines, providersOff: providers) }
                }
            )
        }
    }

    /// WHAT SESSIONS STARTED BY SESSIONS RUN ON HERE, after Engines, on a
    /// machine that says its sessions may start others (C-2): elsewhere the
    /// setting could change nothing. The field is for whoever may act on the
    /// machine, which is who it takes `boxengines` from (SessionTrees.swift).
    @ViewBuilder private var sessionTreesSection: some View {
        if let health, health.startsSessions == true {
            SessionTreesMachineSection(
                spawnEngines: health.spawnEngines,
                mayAct: mayActOnBox,
                busy: busy,
                set: { line in run { try await fleet.boxEngines(host: hostId, spawnEngines: line) } }
            )
        }
    }

    /// WHAT WORK AIMED AT PART OF THE FLEET WILL FIND HERE.
    ///
    /// Remove appears on exactly the labels it works for. `arm64` and `gpu`
    /// look identical in the list the host sends, and the host refuses to drop
    /// one of them — so a swipe on every row would be a control that does
    /// nothing on half of them, discoverable only by trying it.
    @ViewBuilder private var labelsSection: some View {
        Section {
            if labels.isEmpty {
                Text("No labels")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
            ForEach(labels, id: \.self) { label in
                HStack {
                    Text(label).fleetType(.label).foregroundStyle(Design.Palette.ink)
                    Spacer(minLength: 0)
                    if !setLabels.contains(label) {
                        // WHY IT CANNOT COME OFF, next to it. Without this the
                        // only difference between the two kinds is a missing
                        // swipe, which reads as a bug.
                        Text("automatic")
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                    }
                }
                .swipeActions(edge: .trailing) {
                    if setLabels.contains(label), mayAdminister {
                        Button("Remove", role: .destructive) {
                            run { try await fleet.labels(host: hostId, remove: label) }
                        }
                    }
                }
            }
            if mayAdminister {
                HStack {
                    TextField("Add a label", text: $newLabel)
                        // A LABEL IS COMPARED FOR EQUALITY by the scheduler, so iOS
                        // capitalising it would store one that can never be matched
                        // — which looks exactly like tags being broken.
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .fleetType(.label)
                        .onSubmit(addLabel)
                        .fleetField()
                    Button("Add", action: addLabel)
                        .buttonStyle(.fleetQuiet)
                        .disabled(newLabel.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        } header: {
            SectionHead("Labels")
        } footer: {
            Text("Sessions asked for with a label run on machines that have it.")
        }
    }

    /// WHAT THIS BOX PUTS INTO EVERY SESSION, and what it costs.
    ///
    /// A box can hold a file that becomes `~/.claude/CLAUDE.md` inside every
    /// new session. Nothing about it crosses the wire and no screen can set
    /// it (putting the file there needs a shell there), so all this can do is
    /// report it: the size, because rules are read on every turn and the size
    /// is the running cost; or that a file is there and not being used, which
    /// is the one state worth attention.
    ///
    /// NIL DRAWS NOTHING. It is the normal case (no file) and also an older
    /// host, and a line reading "no house rules" on every machine that has
    /// never heard of them would be a line about a feature nobody is using.
    /// The screen makes no claim rather than a wrong one.
    @ViewBuilder private var houseRulesSection: some View {
        if let houseRules {
            Section {
                if houseRules == 0 {
                    Text("The house rules file is not being used.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.attention)
                } else {
                    Text("\(houseRules) characters, added to every new session.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
            } header: {
                SectionHead("House rules")
            } footer: {
                Text("Edit it on the machine. New sessions pick it up.")
            }
        }
    }

    /// THE JOURNAL, FROM THE PHONE. This is the half of "sign-in status and
    /// logs on the app" that stayed unbuilt for a week while the roadmap said
    /// done: the client call existed on both phones and no screen made it.
    ///
    /// One button per journal THIS box can read, which the host says in its
    /// health frame. A box that is a host and not a coordinator gets two
    /// buttons, not three with one that answers "no log entries" — that
    /// answer reads as a broken service rather than an absent one, and the
    /// chat surface has filtered the same way since the verb shipped.
    ///
    /// The answer lands in the box at the bottom like every other reply here:
    /// it is the host's own words, and forty lines of journal is what a
    /// person reads on a phone at night to find out why something stopped.
    @ViewBuilder private var logsSection: some View {
        Section {
            if let logs {
                if logs.isEmpty {
                    Text("No logs here")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
                ForEach(logs.filter { $0 != "boot" }, id: \.self) { source in
                    Button(logName(source)) { run { try await fleet.logs(host: hostId, service: source) } }
                        .buttonStyle(.fleetQuiet)
                }
                // WHAT THE MACHINES IT MADE SHOWED AS THEY BOOTED, a page of
                // its own rather than forty lines in the box below: it is a
                // list to pick the machine that did not join from
                // (BootLogsView). Only where the box says it keeps them.
                if logs.contains("boot") {
                    NavigationLink(BootWords.title) { BootLogsView(fleet: fleet, hostId: hostId) }
                }
            } else {
                // NIL IS CANNOT TELL (§7). A host older than this field still
                // answers the verb, but this screen has not been told which of
                // the three journals exist here, and three buttons where one
                // is dead is the thing the field was added to prevent. One
                // word, never "none".
                Text("Unknown")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
        } header: {
            SectionHead("Logs")
        } footer: {
            Text("The last 40 lines. A session's own output is on its page, as Output.")
        }
    }

    /// What a journal is called on a button. The host's own words for each,
    /// from LOG_SOURCES in logs.js, so a person who has read the CLI's answer
    /// recognises the same service here.
    private func logName(_ source: String) -> String {
        switch source {
        case "hub": return "The session manager"
        case "coordinator": return "The fleet coordinator"
        case "sidecar": return "Fleetwright host"
        default: return source
        }
    }

    private func addLabel() {
        let wanted = newLabel.trimmingCharacters(in: .whitespaces)
        guard !wanted.isEmpty else { return }
        // CLEARED THE MOMENT IT LEAVES, whether or not it works. A field still
        // holding a name that was refused looks like it can be pressed again,
        // and the reason it was refused is in the box at the bottom.
        newLabel = ""
        run { try await fleet.labels(host: hostId, add: wanted) }
    }

    /// The one line on the machine that turns a grant on. The app never runs
    /// it: it is shown to be typed by somebody with a shell there.
    private func grantLine(_ name: String) -> String { "sudo fleetwright grant \(name) on" }

    /// A grant that is off: the fact, then the line, selectable so it can be
    /// copied into a terminal. Dim, not attention — this is an answer, not a
    /// fault; the machine is doing what somebody decided. Drawn once per
    /// grant, under its row in Allowed from the app, and nowhere else.
    @ViewBuilder private func grantOff(_ fact: String, line: String) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            Text(fact).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
            Text(line)
                .fleetType(.labelMono)
                .foregroundStyle(Design.Palette.ink)
                .textSelection(.enabled)
        }
        .padding(.vertical, Design.Space.hair)
    }

    /// WHO THIS MACHINE TAKES ITS UPDATES AND REBOOTS FROM, when it pins its
    /// own admins (src/fleet/host/pinned-admins.js). Drawn only where it pins
    /// somebody, or cannot read its record: a machine that pins nobody takes
    /// the fleet's word as it always has, and has nothing to say here. Not
    /// for somebody the coordinator would not let administer it anyway; the
    /// Software section already told them.
    ///
    /// NO "PIN ME". The first admin is pinned on the machine itself, by
    /// whoever runs it, because anything a phone sends arrives through the
    /// coordinator. A pinned admin adds and removes the others from here, and
    /// the last one is removed only on the machine, so its Remove is not
    /// drawn. While nobody pinned can sign (`left`), the machine's state is
    /// all there is to say: a Pin or Remove from here would be refused, and
    /// nobody is promised they can be added. Same words as Android, held
    /// equal by test/pinned-admins-in-apps.test.js.
    @ViewBuilder private var pagesSection: some View {
        // PAGES THROUGH THIS MACHINE (docs/browse.md): the names its owner
        // listed and the web, where its owner turned either on. Only for
        // somebody who administers it, because the coordinator opens it
        // for nobody else, and only where it opens something (C-2). A
        // session's own ports are opened from the session's page.
        if mayAdminister, let opens = health?.browse, opens.web == true || !(opens.hosts ?? []).isEmpty {
            Section {
                NavigationLink {
                    BrowseView(settings: settings, host: hostId, session: nil)
                } label: {
                    VStack(alignment: .leading, spacing: Design.Space.hair) {
                        Text(BrowseWords.browse).fleetType(.body)
                        Text(BrowseWords.opensLine(web: opens.web == true, hosts: opens.hosts ?? []))
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(minHeight: 44)
                }
            } header: {
                SectionHead(BrowseWords.pagesHead)
            }
        }
    }

    @ViewBuilder private var adminsSection: some View {
        if mayAdminister, let admins = health?.admins, admins.count != 0 {
            Section {
                // WHAT IS WRONG, when something is: a record the machine cannot
                // read, or nobody pinned who can sign. The coordinator's words.
                if let problem = admins.problem {
                    Text(problem).fleetType(.label).foregroundStyle(Design.Palette.attention)
                }
                if let left = admins.left {
                    Text(left).fleetType(.label).foregroundStyle(Design.Palette.attention)
                }
                if admins.you == true && admins.left == nil {
                    let pinned = admins.pinned ?? []
                    ForEach(pinned, id: \.self) { email in
                        HStack {
                            Text(email).fleetType(.label).foregroundStyle(Design.Palette.ink)
                            Spacer(minLength: 0)
                            if pinned.count > 1 {
                                Button("Remove", role: .destructive) {
                                    run { try await fleet.pinAdmin(host: hostId, email: email, add: false) }
                                }
                                .buttonStyle(.fleetQuiet)
                                .accessibilityLabel("Remove \(email)")
                                .disabled(busy)
                            }
                        }
                    }
                    HStack {
                        TextField("Email address", text: $newAdmin)
                            .keyboardType(.emailAddress)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .fleetType(.label)
                            .fleetField()
                        Button("Add") {
                            let email = newAdmin.trimmingCharacters(in: .whitespacesAndNewlines)
                            newAdmin = ""
                            run { try await fleet.pinAdmin(host: hostId, email: email, add: true) }
                        }
                        .buttonStyle(.fleetQuiet)
                        .disabled(busy || !newAdmin.contains("@"))
                    }
                    Text("Only these people can update or reboot this machine. The last one is removed on the machine itself.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                } else if admins.left == nil && admins.count != nil {
                    Text("Only this machine’s admins can change it, and you are not one of them.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
            } header: {
                SectionHead("This machine’s admins")
            }
        }
    }

    /// WHAT THIS MACHINE ALLOWS FROM THE APP, said before a button is pressed.
    ///
    /// Two rows, the same shape, one per grant, and only when the host said —
    /// an older host sends nothing and gets no section, because "Off"
    /// invented from silence would send somebody to a terminal for nothing.
    /// A grant that is off carries the line that turns it on, HERE AND ONLY
    /// HERE: the reboot grant used to be said again, command and all, under
    /// This machine, which was the same fact twice on one page. The mechanism
    /// (a root-owned rule, sudo fleetwright grant) is the one explanation on
    /// this page, behind How this works.
    ///
    /// A MAC SAYS "Not available on macOS." in a row's place, and no line:
    /// a grant there turns on nothing, so the line was a dead end with a
    /// command in it. Its section is drawn when the Mac says so even with no
    /// grants, and How this works only beside a grant it explains. A box that
    /// says nothing about its platform, or says Linux, is drawn as before.
    @ViewBuilder private var allowedSection: some View {
        if health?.updates?.grants != nil || macSaysNotFromHere {
            Section {
                upgradesAllowedRow
                rebootAllowedRow
                if health?.updates?.grants != nil && !(health?.upgradesUnavailable == true && health?.rebootUnavailable == true) {
                    DisclosureGroup("How this works", isExpanded: $howGrantsWork) {
                        Text("Each one is a root-owned rule on the machine, set by somebody with a shell there. Nothing on a phone can change it; sudo fleetwright grant does, and sessions keep running.")
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                    }
                    .fleetType(.label)
                }
            } header: {
                SectionHead("Allowed from the app")
            }
        }
    }

    /// A Mac that says a system upgrade or a reboot is not available from
    /// the fleet, which is a row to draw whether or not it sent grants.
    private var macSaysNotFromHere: Bool {
        health?.platform?.isMac == true && (health?.upgradesUnavailable == true || health?.rebootUnavailable == true)
    }

    /// System upgrades: not available, on a Mac that says so; else the grant
    /// as the box said it, with the line that turns it on when it is off.
    /// Unavailable on a box that does not say it is a Mac draws nothing: no
    /// such box exists under the contract, and these words are a Mac's.
    @ViewBuilder private var upgradesAllowedRow: some View {
        if health?.upgradesUnavailable == true {
            if health?.platform?.isMac == true {
                LabeledContent("System upgrades") { Text(MacWords.notOnMacOS).fleetType(.label) }
            }
        } else if let upgrades = health?.updates?.grants?.upgrades {
            LabeledContent("System upgrades") {
                Text(upgrades ? "On" : "Off").fleetType(.label)
            }
            if !upgrades { grantOff("To turn it on, run this on the machine:", line: grantLine("upgrades")) }
        }
    }

    /// Reboot, the same way.
    @ViewBuilder private var rebootAllowedRow: some View {
        if health?.rebootUnavailable == true {
            if health?.platform?.isMac == true {
                LabeledContent("Reboot") { Text(MacWords.notOnMacOS).fleetType(.label) }
            }
        } else if let reboot = health?.updates?.grants?.reboot {
            LabeledContent("Reboot") {
                Text(reboot ? "On" : "Off").fleetType(.label)
            }
            if !reboot { grantOff("To turn it on, run this on the machine:", line: grantLine("reboot")) }
        }
    }

    @ViewBuilder private var dangerSection: some View {
        Section {
            // A MACHINE FROM YOUR HYPERVISOR is worked from its page there:
            // console, SSH, a restart, longer, a new size. This page is the
            // fleet's view of it; that one is the pool's.
            if hostId.hasPrefix("vm-") {
                NavigationLink {
                    VMMachineView(settings: settings, name: hostId)
                } label: {
                    // A CONTAINER ON ONE OF YOUR OWN MACHINES HAS NO CONSOLE,
                    // ADDRESS OR SIZE, so the row does not promise them
                    // (C-2): it names the machine it is on instead.
                    Text(ownLink ?? "On your hypervisor: console, SSH, size and end")
                        .frame(minHeight: 44)
                }
                .task {
                    ownLink = (try? await fleet.vmMachines())?.first { $0.name == hostId && $0.onOwnBox }
                        .map { SandboxWords.ownHostLink($0.providerName) }
                }
            }
            // YOUR OWN RUNNER ENDS HERE, before its minutes run out: GitHub
            // is asked to cancel its run, and it asks first (EndRunner.swift).
            // Only a runner of the person signed in, still enrolled (C-2).
            if EndRunnerWords.offered(enrolled, hostId: hostId, signedInAs: settings.signedInAs) {
                EndRunnerControl(settings: settings, hostId: hostId)
            }
            // ONE STEP AT A TIME, AND ONLY THE ONE YOU ARE ON.
            //
            // This showed all three at once — a Reboot button, a PIN field, a
            // "type the hostname" field and a second Reboot button, every one of
            // them visible and most of them inert — while the box's own reply at
            // the bottom of the page said "Step 2 of 3". Four controls for a
            // sequence, with nothing saying which one was live.
            //
            // The ceremony itself is right and stays: three confirmations that
            // are different IN KIND, because tapping yes three times is one
            // decision made three times. What changes is that the screen shows
            // one of them at a time, and that the third is asked in the way a
            // phone can ask it.
            switch rebootStage {
            case .idle:
                if !mayActOnBox {
                    // Nothing: a reboot ends everybody's sessions here, which
                    // is why it is not this person's, and the Software or
                    // Pinned admins section already said so.
                    EmptyView()
                } else if health?.updates?.grants?.reboot == false {
                    // NO BUTTON FOR A THING THE MACHINE REFUSES, and nothing
                    // in its place: the grant is a root-owned rule nothing on
                    // a phone can write, and Allowed from the app above
                    // already says Reboot: Off with the one line that changes
                    // it. Saying it here again was the same fact twice on one
                    // page. Held by test/grants-in-apps.test.js.
                    EmptyView()
                } else if health?.rebootUnavailable == true {
                    // NOR FOR ONE IT CANNOT DO FROM HERE: a Mac, which
                    // FileVault leaves at its unlock screen after a reboot
                    // nobody is there for. The coordinator refuses it unsent
                    // (`platform_unavailable`), and Allowed from the app says
                    // "Not available on macOS." Held by
                    // test/mac-box-ios-in-apps.test.js.
                    EmptyView()
                } else {
                    Button("Reboot", role: .destructive) {
                        rebootStage = .asking
                        Task { await askToReboot() }
                    }
                    .buttonStyle(.fleetQuiet)
                }
            case .asking:
                Text("Asking \(hostId) for a PIN…")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            case .confirming:
                // WHAT IT WILL COST, said before it is asked for. The count is
                // the reason there is a pin at all, so it goes above the field
                // rather than in a paragraph at the bottom of the page.
                Text(cost?.sessions == 1
                     ? "1 session is running on \(hostId). It will not survive."
                     : "\(cost?.sessions ?? 0) sessions are running on \(hostId). They will not survive.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.attention)
                // THE PIN COMES FROM THE BOX, and that is what it is for: it
                // proves this confirmation followed a question THAT machine
                // answered, within two minutes, and it cannot be typed in
                // advance or replayed.
                TextField("PIN from \(hostId)", text: $rebootPin)
                    .fleetType(.labelMono)
                    .keyboardType(.numberPad)
                    .fleetField()
                if needsTypedConfirmation {
                    TextField("Type \(hostId) to confirm", text: $rebootConfirm)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .fleetField()
                    Button("Reboot \(hostId)", role: .destructive) {
                        Task { await sendReboot(confirm: rebootConfirm) }
                    }
                    .buttonStyle(.fleetQuiet)
                    .disabled(rebootConfirm != hostId || rebootPin.isEmpty)
                } else {
                    Button("Confirm reboot", role: .destructive) {
                        Task { await confirmReboot() }
                    }
                    .buttonStyle(.fleetQuiet)
                    .disabled(rebootPin.isEmpty)
                }
                Button("Cancel") {
                    rebootStage = .idle
                    rebootPin = ""
                }
                .buttonStyle(.fleetQuiet)
            }
            // AN ADMIN'S, AND DRAWN FOR AN ADMIN. The coordinator refuses it to
            // anybody else, and the refusal used to arrive after the
            // confirmation dialog.
            if enrolled?.isRevoked == false && settings.showsAdmin {
                Button("Remove this machine", role: .destructive) { confirmingRevoke = true }
                    .buttonStyle(.fleetQuiet)
            }
            if !pin.isEmpty {
                LabeledContent("Pairing code") { Text(pin).fleetType(.labelMono).textSelection(.enabled) }
                // NAMED, because a bound pin is refused anywhere else and the
                // refusal arrives on the machine rather than here.
                Text("Run on \(hostId): fleetwright-sidecar enrol \(pin)")
                    .fleetType(.micro)
                    .foregroundStyle(Design.Palette.attention)
            }
            // LET IT BACK IN for a revoked machine, A NEW PAIRING CODE for one
            // that was reinstalled: two different refusals from the
            // coordinator, two remedies, and the wrong word would send
            // somebody to a code it declines (test/bound-pin.test.js).
            Button(enrolled?.isRevoked == true ? "Let it back in" : "New pairing code") {
                Task {
                    busy = true
                    defer { busy = false }
                    do { pin = try await fleet.mintHostPin(hostId: hostId, readmit: enrolled?.isRevoked == true).code }
                    catch { result = error.localizedDescription }
                }
            }
            .buttonStyle(.fleetQuiet)
        } header: {
            SectionHead("This machine")
        }
        .alert("Remove \(hostId)?", isPresented: $confirmingRevoke) {
            Button("Cancel", role: .cancel) {}
            Button("Remove", role: .destructive) {
                Task {
                    busy = true
                    defer { busy = false }
                    // The refusal reaches the screen. Discarding it is how a 403
                    // reads as "the host came back".
                    //
                    // AND THE SCREEN HAS TO STILL BE THERE TO REACH. This set
                    // `result` and then dismissed unconditionally, which is the
                    // same bug wearing its own fix. A 403 does not throw —
                    // Fleet.send special-cases 401 and nothing else — so
                    //
                    //     Removing machines and other people's devices needs an
                    //     admin credential on this fleet.
                    //
                    // decoded perfectly, landed in `result`, and went away with
                    // the page half a frame later. What a person saw was the
                    // sheet closing and the machine still in the list, which is
                    // word for word the report the comment above is about.
                    //
                    // Closing is right when it WORKED: the machine is gone and
                    // its page should go with it. Nothing else is, and `ok`
                    // missing altogether is not a yes — the page stays, and the
                    // answer stays with it.
                    //
                    // Android never had this: its revoke leaves you on the
                    // panel and prints the same text below the button.
                    do {
                        let reply = try await fleet.revokeHost(hostId)
                        result = reply.text ?? ""
                        await onChange()
                        if reply.ok == true { dismiss() }
                    } catch {
                        result = error.localizedDescription
                        await onChange()
                    }
                }
            }
        } message: {
            Text("It is disconnected immediately, and its sessions keep running without it. "
                 + "Getting it back means a new pairing code, typed on it."
                 + (lasting.map { " " + LastingWords.revokeKeepsVm($0.address) } ?? ""))
        }
    }

    /// Step one: ask the machine what a reboot would cost.
    ///
    /// AN EMPTY HOST GOES STRAIGHT TO THE FINGERPRINT. Nothing is lost — the
    /// box goes away and comes back — so the host issues no pin, and the one
    /// question left is whether the person holding the phone meant it. Three
    /// confirmations for that is a ritual people learn to rush, and rushing is
    /// the habit they bring to the reboot that DOES cost something.
    private func askToReboot() async {
        busy = true
        do {
            let reply = try await fleet.reboot(host: hostId)
            result = reply.text ?? ""
            cost = reply.reboot
            busy = false
            // THE HOST DECIDES, not the app. It knows what is running; the app
            // asks for as much as the host says the loss is worth.
            if reply.reboot?.pinRequired == false {
                await confirmReboot()
            } else {
                rebootStage = .confirming
            }
        } catch {
            result = error.localizedDescription
            busy = false
            rebootStage = .idle
        }
    }

    /// Step three, asked in the way a phone can ask it.
    ///
    /// THE CHAT CEREMONY TYPES THE HOSTNAME, and reboot.js says exactly why:
    /// it is "the step that makes wrong box impossible, which is the mistake
    /// actually worth preventing". That reasoning is about a command line,
    /// where `/reboot` could mean any machine in the fleet.
    ///
    /// ON THIS SCREEN THE WRONG BOX IS ALREADY IMPOSSIBLE. You navigated to
    /// this machine, its name is in the title bar, the PIN came from it, and
    /// the confirmation names it. What retyping a name visible one line above
    /// proves is that somebody can copy — not that they meant it.
    ///
    /// So the question the phone should ask is the one it is uniquely good at:
    /// is the person holding it the person who owns it. Face ID answers that,
    /// instantly, and cannot be produced by a pocket.
    ///
    /// THE PIN IS UNTOUCHED. It is the half that carries the security property
    /// — the box issued it, a coordinator cannot mint it, it expires and cannot
    /// be replayed — and no amount of biometrics replaces it.
    ///
    /// AND IT FALLS BACK RATHER THAN LOCKING SOMEBODY OUT. A device with no
    /// biometrics, a failed scan, a person wearing a mask: the hostname field
    /// comes back, because "we could not identify you" must not mean "you
    /// cannot reboot your own machine".
    private func confirmReboot() async {
        let context = LAContext()
        context.localizedFallbackTitle = "Type the hostname instead"
        var problem: NSError?
        let canAsk = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &problem)
        if canAsk {
            do {
                let ok = try await context.evaluatePolicy(
                    .deviceOwnerAuthentication,
                    localizedReason: "Reboot \(hostId). Every session running on it will end.",
                )
                if !ok { return }
            } catch {
                // Cancelled, or no match. Not an error worth a red box: the
                // person declined, and declining is a valid answer to
                // "did you mean this".
                needsTypedConfirmation = true
                return
            }
        } else {
            needsTypedConfirmation = true
            return
        }
        await sendReboot(confirm: hostId)
    }

    /// The reboot itself, once something has vouched for the person.
    private func sendReboot(confirm: String) async {
        busy = true
        defer { busy = false }
        do {
            result = try await fleet.reboot(host: hostId, pin: rebootPin, confirm: confirm).text ?? ""
        } catch {
            result = error.localizedDescription
        }
        rebootStage = .idle
        rebootPin = ""
        rebootConfirm = ""
        needsTypedConfirmation = false
        await reload()
        await onChange()
    }

    /// Re-read this host from the fleet snapshot.
    ///
    /// One request, and it keeps what it had if the request fails: a page that
    /// blanks because the network blinked is the fault the list was just fixed
    /// for.
    private func reload() async {
        guard let hosts = try? await fleet.fleetHosts() else { return }
        guard let mine = hosts.first(where: { $0.hostId == hostId }) else { return }
        health = mine.health
        state = mine.state
        reason = mine.reason
        reasonCode = mine.reasonCode
        holder = mine.holder == true
        lasting = mine.lasting
        if let now = mine.health?.channel { channel = now }
        channelPinned = mine.health?.channelPinned ?? channelPinned
        // KEPT IF THE SNAPSHOT DOES NOT CARRY IT, rather than cleared. A host
        // that has not sent a frame since this page opened, or one older than
        // these verbs, would otherwise blank a picker and a list the person is
        // looking at — the same fault the guards above exist for.
        if let now = mine.health?.sandbox { sandbox = now }
        if let now = mine.health?.labels { labels = now }
        if let now = mine.health?.setLabels { setLabels = now }
        if let now = mine.health?.logs { logs = now }
        if let now = mine.health?.houseRules { houseRules = now }
    }


    /// What a reply's `waiting` says is held back, taken whole: a reply that
    /// speaks about the system replaces both, nil included, since nil from
    /// it is cannot tell and an older answer would be a claim. A plan this
    /// phone cannot show exactly is no plan (HeldPlan.isWhole). A crossfade,
    /// because the line arriving or going is the page saying something new.
    private func takeHeld(_ w: Fleet.HostHealth.Waiting) {
        guard let system = w.system else { return }
        withAnimation(Design.Motion.change) {
            held = system.held
            heldPlan = system.heldPlan?.isWhole == true ? system.heldPlan : nil
        }
    }

    /// Yes, to the plan the person was shown: its id, and nothing else.
    ///
    /// THE REPLY IS SHOWN WHATEVER IT SAYS, as every action's is (`run`).
    /// When the machine refused because apt's answer changed, it sends the
    /// plan as it is now (beside its text, or in `waiting`), and the
    /// confirmation, still open, shows that plan with the machine's sentence
    /// first, for the person to decide again. Any other answer, and a
    /// request that never got one, closes it. When it went through, the
    /// plan is spent and the line goes with it until the next Check.
    private func upgradeHeld(_ plan: Fleet.HostHealth.HeldPlan) {
        guard let id = plan.id else { return }
        run {
            let reply: Fleet.Reply
            do {
                reply = try await fleet.upgradeHeld(host: hostId, plan: id)
            } catch {
                heldAsk = nil
                throw error
            }
            if reply.ok != true,
               let now = reply.heldPlan ?? reply.waiting?.system?.heldPlan,
               now.isWhole, now.id != id {
                heldPlan = now
                // On the page still open, in place; if the person closed
                // it meanwhile, Upgrade held packages… offers this plan.
                if let open = heldAsk { heldAsk = HeldAsk(id: open.id, plan: now, note: reply.text) }
            } else {
                heldAsk = nil
                if reply.ok == true {
                    withAnimation(Design.Motion.change) {
                        held = nil
                        heldPlan = nil
                    }
                }
            }
            return reply
        }
    }

    /// One action, one place the busy flag and the answer are set.
    private func run(_ work: @escaping () async throws -> Fleet.Reply) {
        Task {
            busy = true
            defer { busy = false }
            do {
                let reply = try await work()
                result = reply.text ?? ""
                // BELIEVE THE REPLY. The host pushes a health frame after a
                // mutating verb, but the list's own refresh races it, and losing
                // that race shows the value somebody just changed away from.
                if let now = reply.channel { channel = now; channelPinned = reply.channelPinned ?? false }
                // AND THE ANSWER LANDS ON THE PAGE THAT ASKED FOR IT. A check
                // that reports an update in a text box while the summary above
                // it still says "update status unknown" is a screen arguing
                // with itself — and the button that would act on it is gated on
                // the half that did not move.
                if let w = reply.waiting { health = health?.withUpdates(w) }
                // What it holds back, which `health` does not carry.
                if let w = reply.waiting { takeHeld(w) }
                if let now = reply.sandbox { sandbox = now; health = health?.withSandbox(now) }
                // AND WHAT THE MACHINE'S OWN SETTING TURNS OFF, so a switch
                // that moved stays moved while the page asks for the rest.
                if reply.enginesOff != nil || reply.apiProvidersOff != nil {
                    health = health?.withEngineSettings(enginesOff: reply.enginesOff, apiProvidersOff: reply.apiProvidersOff)
                }
                // AND WHAT ITS SESSIONS' SESSIONS RUN ON, for the same reason.
                if let now = reply.spawnEngines { health?.spawnEngines = now }
                // BOTH LISTS MOVE TOGETHER. The reply says which labels are SET
                // here; the full list is that plus everything the machine
                // derives, which is what this page already has minus the ones
                // it knows are removable. Recomputing it keeps a chip from
                // lingering after a Remove, or from missing after an Add, for
                // the fifteen seconds until the next health frame.
                if let set = reply.setLabels {
                    let derived = labels.filter { !setLabels.contains($0) }
                    labels = Array(Set(derived).union(set)).sorted()
                    setLabels = set.sorted()
                    health = health?.withLabels(all: labels, set: setLabels)
                }
            } catch {
                result = error.localizedDescription
            }
            // EVERYTHING ELSE THIS MACHINE SAYS, once the action has landed.
            // The reply is authoritative about updates and silent about the
            // rest — accounts, credential, version, whether it is still
            // healthy — so the page re-reads itself rather than waiting to be
            // left and re-entered.
            await reload()
            await onChange()
        }
    }
}
