import SwiftUI

/// Sessions that start sessions (protocol 26, docs/session-trees.md): the
/// words, the numbers and the three places a person meets them, in one file
/// because four screens say them. New session's Other sessions section, the
/// row a grant makes under You › Delegations, "Started by" on a session's
/// page, the fleet's setting under You › Organization, and a machine's own
/// setting on its page. Android says every one of these in SessionTrees.kt,
/// and test/session-trees-in-apps.test.js holds the two to the same words,
/// to the same choices, and to src/fleet/protocol/spawn.js.
///
/// WHAT THE PHONE SIGNS. With Let it start sessions on, New session signs
/// the start with a new random `tree` and, beside it, a grant for that
/// tree's sessions: an ordinary delegation (DeviceSigning.delegation) with
/// one more signed key, `spawn`, naming the tree, how deep its sessions may
/// go (three, the most there is), how many a day and in which mode. The
/// fleet starts a session's children only under it, and the machine that
/// takes each child checks it again.
///
/// DRAWN ONLY WHERE IT CAN DO SOMETHING (C-2), and never on a guess (C-5).
/// The toggle is offered for a Claude Code session, not toward a new
/// machine, toward a machine that says its sessions may start others, on a
/// fleet that answered `/api/spawning`. Anywhere else one sentence says why
/// not, or, where none applies, nothing is drawn. A machine that has not
/// said is "has not said", never "cannot".
enum SessionTrees {
    /// The protocol a machine must speak to take part (`SPAWN_PROTOCOL`).
    static let spawnProtocol = 26
    /// How many sessions a grant may start in a UTC day, as offered, and the
    /// one chosen first (`SPAWN_PER_DAY_CHOICES`).
    static let perDayChoices = [5, 20, 50]
    static let perDayDefault = 20
    /// How long a grant lasts, in days, as offered, and the one chosen first
    /// (`SPAWN_DAYS_CHOICES`). The fleet refuses one longer than a week.
    static let daysChoices = [1, 7]
    static let daysDefault = 1
    /// How deep a tree may go below the person's own session, which is the
    /// most the fleet allows (`SPAWN_MAX_DEPTH`): the phone asks for all of it.
    static let maxDepth = 3
    /// What a grant for a tree covers, and nothing else (`SPAWN_VERBS`).
    static let verbs = ["start", "peek", "stop"]

    // MARK: The words (ENGINES-BC 2.7 and 2.10, the same on Android)

    /// U1, U2.
    static let heading = "Other sessions"
    static let toggle = "Let it start sessions"
    /// U3: how long, and each choice by its number of days.
    static let forLabel = "For"
    static func days(_ n: Int) -> String { n == 7 ? "A week" : "A day" }
    /// U4: how many a day, and each choice.
    static let atMost = "At most"
    static func perDay(_ n: Int) -> String { "\(n) a day" }

    /// U5 and U5m: what turning it on lets the session do, whose sign-ins its
    /// sessions run on, and how it ends.
    static let footerOwn = "It may start sessions of its own, and they may start more — three deep at most — only on machines that run sessions in a container. They run as you, on your sign-ins, until the grant runs out or you revoke it under You › Delegations."
    static func footerMember(_ name: String) -> String {
        "It may start sessions of its own, and they may start more — three deep at most — only on machines that run sessions in a container. They run as \(name), on \(name)’s sign-ins, until the grant runs out or you revoke it under You › Delegations."
    }

    /// U6: the mode its sessions run in, which is the one the grant names.
    static let bypasses = "They bypass permission prompts, as this one does."
    static let asks = "They ask before acting, with permission prompts on."
    static func modeLine(dangerous: Bool) -> String { dangerous ? bypasses : asks }

    /// U7c: what they run on, which is the fleet's setting as this phone
    /// read it, signed into the grant (`spawn.engines`), so a later change
    /// to the setting does not reach them. `""` is none set: Claude Code
    /// with the model it picks. Replaces the contract's U7, which said an
    /// admin's later setting would.
    static func signedRunsOn(_ line: String) -> String {
        "Sessions it starts run on what admins set for them now, and keep to it if that changes: \(words(line) ?? unsetEngines)."
    }

    /// What a grant signed with no engines line runs: the contract's unset behaviour.
    static let unsetEngines = "Claude Code with the model it picks"

    /// U7b: after U7c when the machine chosen has a setting of its own. A
    /// machine runs a child only on engines both the grant and its admins
    /// allow.
    static func machineAlsoAllows(_ machine: String) -> String {
        "On \(machine), only those its admins also allow."
    }

    /// When the fleet's setting could not be read: cannot tell (C-5), so no
    /// grant is signed and no toggle offered.
    static let cannotRead = "What sessions it starts would run on could not be read, so it cannot start sessions now."

    /// U8a to U8e: why the toggle is not offered. One at most is said.
    static func noContainer(_ machine: String) -> String {
        "\(machine) runs sessions without a container, so they cannot start others."
    }
    static func tooOld(_ machine: String) -> String {
        "\(machine) is too old for its sessions to start others. Update fleetwright on it."
    }
    static func notSaid(_ machine: String) -> String {
        "\(machine) has not said whether its sessions can start others."
    }
    static let claudeCodeOnly = "Only a Claude Code session can start other sessions."
    static let noMachine = "No machine this could land on lets its sessions start others."
    /// U9: the sentence every grant this phone makes uses before its key is
    /// listed (Fleet.allowMCP), said here in place of the toggle. Where to
    /// list it is You › GitHub, which lists it on signing in and has a button
    /// that asks again: this said "under Runners", a heading that is gone
    /// (test/helpers/key-listing-words.js).
    static let notListed = "This phone signs once its key is listed. Signing in to GitHub under You › GitHub lists it, and if this phone is signed in already, List this phone’s key there asks again and says why when it cannot."

    /// U10 and U11: a grant's row under You › Delegations.
    static let delegationName = "A session starting sessions"
    static func delegationRest(session: String?, perDay: Int, depth: Int) -> String {
        let limits = "\(perDay) a day, \(depth) deep"
        guard let session, !session.isEmpty else { return limits }
        return "\(session) · \(limits)"
    }

    /// U12: on the page of a session another session started. Nil for one
    /// nothing started, and for a parent the phone cannot read.
    static func startedBy(_ treeParent: String?) -> String? {
        guard let treeParent, let slash = treeParent.firstIndex(of: "/") else { return nil }
        let machine = String(treeParent[..<slash])
        let name = String(treeParent[treeParent.index(after: slash)...])
        guard !machine.isEmpty, !name.isEmpty else { return nil }
        return "Started by \(name) on \(machine)."
    }

    /// U13 and M1: the row, the page and the machine's section.
    static let title = "Sessions started by sessions"
    /// U14: the fleet's setting as a sentence. A set line says that a change
    /// reaches only leave given after it, since each grant signs the line it
    /// was given with (`spawn.engines`); the fleet's own `text` from before
    /// that said less, so the page says this one.
    static func fleetSays(_ line: String?) -> String {
        guard let words = words(line) else {
            return "No admin has set this, so sessions started by sessions run on Claude Code with the model it picks."
        }
        return "Sessions started by sessions run on \(words). A change applies to leave given after it."
    }
    /// U14b.
    static let machinesWin = "A machine’s admins may set their own on the machine’s page, and it wins on that machine."
    /// U15 and its helper line, U16, U17.
    static let field = "Engines, in order"
    static let fieldHelp = "Written as a member’s engines are: claude-code, codex or opencode, each with its model after =, joined by commas."
    static let save = "Save"
    static let useDefault = "Use the default"
    static let adminSets = "An admin sets this."

    /// M2 to M4: a machine's own setting, by what the machine said. `""` is
    /// not set there; nil is a machine that did not say or cannot read it,
    /// which is never said as "not set" (C-5).
    static func machineSays(_ spawnEngines: String?) -> String {
        guard let spawnEngines else { return "This machine has not said what sessions started by sessions run on here." }
        guard !spawnEngines.isEmpty else { return "Not set on this machine, so the fleet’s setting applies." }
        return "Sessions started by sessions that land on this machine run only on \(words(spawnEngines) ?? spawnEngines), as its admins set."
    }
    /// M5.
    static let useFleets = "Use the fleet’s setting"

    // MARK: Engines lines

    /// An engines line as a member's is written (`claude-code,codex=<model>`),
    /// read into its engines, each with the model after its first `=`. Nil
    /// for no line, or one with an empty part, which the fleet would not have
    /// sent.
    static func engines(_ line: String?) -> [EngineChoice]? {
        guard let line, !line.isEmpty else { return nil }
        var out: [EngineChoice] = []
        for part in line.split(separator: ",", omittingEmptySubsequences: false) {
            let piece = String(part)
            if let eq = piece.firstIndex(of: "=") {
                let engine = String(piece[..<eq])
                let model = String(piece[piece.index(after: eq)...])
                guard !engine.isEmpty else { return nil }
                out.append(EngineChoice(engine: engine, model: model.isEmpty ? nil : model))
            } else {
                guard !piece.isEmpty else { return nil }
                out.append(EngineChoice(engine: piece, model: nil))
            }
        }
        return out
    }

    /// `{words}` in U7, U7b, U14 and M2: each engine by name, with its model
    /// in brackets when it has one, joined by ", then " (engineListWords, as
    /// `enginesWords` in src/fleet/protocol/engines.js). Nil for no line.
    static func words(_ line: String?) -> String? {
        engines(line).map(engineListWords)
    }

    // MARK: What New session offers

    /// Whether New session draws the toggle, the one sentence that says why
    /// it does not, or nothing.
    enum Offer: Equatable {
        case drawn
        case says(String)
        case nothing
    }

    /// The rule, from what the fleet and the machines said.
    ///
    /// - answered: `/api/spawning` answered. A fleet that did not is one
    ///   that cannot do this, and nothing is said of it.
    /// - unread: asking it failed, which is cannot tell: wherever the toggle
    ///   would have been drawn, `cannotRead` is said instead, because the
    ///   grant signs what the setting is.
    /// - claudeCode: the session runs Claude Code: its own engine, or the
    ///   first of its member's.
    /// - newMachine: it goes to a machine that does not exist yet, which has
    ///   said nothing.
    /// - chosen: the machine picked under Where, or nil while the fleet picks.
    /// - reachable: the machines it could land on.
    static func offer(answered: Bool, unread: Bool = false, claudeCode: Bool, newMachine: Bool,
                      chosen: Fleet.FleetHost?, reachable: [Fleet.FleetHost]) -> Offer {
        let machines = offerByMachine(answered: answered || unread, claudeCode: claudeCode, newMachine: newMachine,
                                      chosen: chosen, reachable: reachable)
        return machines == .drawn && unread ? .says(cannotRead) : machines
    }

    private static func offerByMachine(answered: Bool, claudeCode: Bool, newMachine: Bool,
                                       chosen: Fleet.FleetHost?, reachable: [Fleet.FleetHost]) -> Offer {
        guard answered, !newMachine else { return .nothing }
        guard claudeCode else { return .says(claudeCodeOnly) }
        if let chosen {
            let health = chosen.health
            if health?.startsSessions == true { return .drawn }
            if health?.startsSessions == false { return .says(noContainer(chosen.hostId)) }
            if let spoke = health?.`protocol`, spoke < spawnProtocol { return .says(tooOld(chosen.hostId)) }
            return .says(notSaid(chosen.hostId))
        }
        if reachable.contains(where: { $0.health?.startsSessions == true }) { return .drawn }
        return reachable.isEmpty ? .nothing : .says(noMachine)
    }

    /// What New session asked for, handed up with the start and signed when
    /// it is sent (Fleet.start): the tree, how many a day and for how long,
    /// the mode its sessions run in, and the member they run as, if any.
    struct Ask: Hashable {
        let tree: String
        let perDay: Int
        let days: Int
        /// "dangerous" only when the person picked Permissions bypassed;
        /// "safe" otherwise.
        let mode: String
        let member: String?
        /// The fleet's setting as this phone read it from `/api/spawning`,
        /// `""` when none is set. Signed, so the machine that takes a child
        /// holds it to this, whatever the fleet sends later.
        let engines: String

        /// The signed `spawn` object. Its keys are sorted in the bytes by
        /// IntentSigning.canonical, as spawn.js `spawnShape` reads them.
        var spawn: [String: Any] {
            ["depth": SessionTrees.maxDepth, "engines": engines, "mode": mode, "perDay": perDay, "tree": tree]
        }
        /// The members the grant names: exactly the one it runs as, or none.
        var members: [String] { member.map { [$0] } ?? [] }
        var lifetime: TimeInterval { TimeInterval(days) * 24 * 3600 }
    }

    /// A tree's id: 24 random base64url characters, which is 144 bits and
    /// inside `TREE_ID_RE`. Never reused, so never derived from anything.
    static func newTree() -> String {
        let alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        var random = SystemRandomNumberGenerator()
        return String((0..<24).map { _ in alphabet[Int(random.next(upperBound: UInt64(alphabet.count)))] })
    }
}

// MARK: - New session

/// New session's Other sessions section, after Permissions: the toggle,
/// how long and how many a day, and what its sessions will be; or the one
/// sentence that says why it is not offered. StartSheet decides the offer
/// and holds the choices, so the start it hands up carries them.
struct SessionTreesStartSection: View {
    let offer: SessionTrees.Offer
    /// This phone's key is listed, so it can sign the grant.
    let signs: Bool
    @Binding var on: Bool
    @Binding var days: Int
    @Binding var perDay: Int
    /// The member it runs as, by name, or nil for the person.
    let memberName: String?
    let dangerous: Bool
    /// The fleet's setting as read, which the grant signs, and the chosen
    /// machine when it has a setting of its own.
    let fleetLine: String
    let machineWithOwn: String?

    var body: some View {
        switch offer {
        case .nothing:
            EmptyView()
        case .says(let why):
            Section {
                Text(why)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
            } header: {
                SectionHead(SessionTrees.heading)
            }
        case .drawn:
            Section {
                if signs {
                    Toggle(SessionTrees.toggle, isOn: $on)
                        .tint(Design.Palette.accent)
                        .frame(minHeight: 44)
                    if on {
                        Picker(SessionTrees.forLabel, selection: $days) {
                            ForEach(SessionTrees.daysChoices, id: \.self) { n in Text(SessionTrees.days(n)).tag(n) }
                        }
                        Picker(SessionTrees.atMost, selection: $perDay) {
                            ForEach(SessionTrees.perDayChoices, id: \.self) { n in Text(SessionTrees.perDay(n)).tag(n) }
                        }
                    }
                } else {
                    Text(SessionTrees.notListed)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } header: {
                SectionHead(SessionTrees.heading)
            } footer: {
                if signs {
                    VStack(alignment: .leading, spacing: Design.Space.hair) {
                        Text(memberName.map(SessionTrees.footerMember) ?? SessionTrees.footerOwn)
                        Text(SessionTrees.modeLine(dangerous: dangerous))
                        Text(SessionTrees.signedRunsOn(fleetLine))
                        if let machineWithOwn {
                            Text(SessionTrees.machineAlsoAllows(machineWithOwn))
                        }
                    }
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
            // A CHANGE OF STATE MOVES: the two pickers arriving with the toggle.
            .animation(Design.Motion.change, value: on)
        }
    }
}

// MARK: - You › Organization

/// The fleet's setting for what sessions started by sessions run on: the
/// sentence for everybody, and for an admin the field, Save and Use the
/// default. A refusal is shown in the fleet's own sentence.
struct SessionTreesOrgView: View {
    let settings: Settings
    let isAdmin: Bool

    private enum Load { case asking, answered, failed(String) }
    @State private var load = Load.asking
    @State private var now: Fleet.Spawning?
    @State private var draft = ""
    @State private var busy = false
    @State private var result = ""
    @State private var failed = false

    private var trimmed: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        Form {
            switch load {
            case .asking:
                Section {
                    Text("Loading…").fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
            case .failed(let why):
                Section {
                    Text(why)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.bad)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled)
                    Button("Try again") { Task { await reload() } }
                        .buttonStyle(.fleetQuiet)
                }
            case .answered:
                Section {
                    Text(SessionTrees.fleetSays(now?.engines))
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .animation(Design.Motion.change, value: now?.engines)
                    Text(SessionTrees.machinesWin)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fixedSize(horizontal: false, vertical: true)
                    if !isAdmin {
                        Text(SessionTrees.adminSets)
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                    }
                }
                if isAdmin { adminSection }
            }
        }
        .fleetPage()
        .navigationTitle(SessionTrees.title)
        .navigationBarTitleDisplayMode(.inline)
        .task { await reload() }
        .refreshable { await reload() }
    }

    /// AN ADMIN'S CONTROLS, and nobody else's (C-2): the line, Save, and
    /// Use the default only while something is set.
    @ViewBuilder private var adminSection: some View {
        Section {
            TextField("claude-code", text: $draft, axis: .vertical)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .fleetField()
                .accessibilityLabel(SessionTrees.field)
            Button(SessionTrees.save) { Task { await save(trimmed) } }
                .buttonStyle(.fleetPrimary)
                .disabled(busy || trimmed.isEmpty || trimmed == (now?.engines ?? ""))
            if now?.engines != nil {
                Button(SessionTrees.useDefault) { Task { await save(nil) } }
                    .buttonStyle(.fleetQuiet)
                    .disabled(busy)
            }
            if !result.isBlank {
                Text(result)
                    .fleetType(.label)
                    .foregroundStyle(failed ? Design.Palette.bad : Design.Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
        } header: {
            SectionHead(SessionTrees.field)
        } footer: {
            Text(SessionTrees.fieldHelp)
        }
    }

    @MainActor
    private func reload() async {
        do {
            guard let got = try await Fleet(settings: settings).spawning() else {
                load = .failed("Your fleet did not answer. It may need an update.")
                return
            }
            now = got
            draft = got.engines ?? ""
            load = .answered
        } catch {
            load = .failed(error.localizedDescription)
        }
    }

    @MainActor
    private func save(_ line: String?) async {
        busy = true
        defer { busy = false }
        do {
            let got = try await Fleet(settings: settings).setSpawning(engines: line)
            failed = got.ok != true
            result = failed ? (got.text ?? "") : ""
            if !failed {
                now = got
                draft = got.engines ?? ""
            }
        } catch {
            failed = true
            result = error.localizedDescription
        }
    }
}

// MARK: - A machine's page

/// A machine's own setting for what sessions started by sessions run on
/// when they land on it, after its Engines section. Drawn by HostView only
/// for a machine that says its sessions may start others (C-2). The field,
/// Save and Use the fleet's setting are for whoever may change the
/// machine's settings, by the rule that draws its engine switches; the
/// answer's own sentence is HostView's result line.
struct SessionTreesMachineSection: View {
    let spawnEngines: String?
    let mayAct: Bool
    let busy: Bool
    /// Sends the line: an engines line, or `""` for the fleet's setting.
    let set: (String) -> Void

    @State private var draft = ""

    private var trimmed: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        Section {
            Text(SessionTrees.machineSays(spawnEngines))
                .fleetType(.bodySmall)
                .foregroundStyle(spawnEngines == nil ? Design.Palette.inkDim : Design.Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .animation(Design.Motion.change, value: spawnEngines)
            if mayAct {
                TextField("claude-code", text: $draft, axis: .vertical)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .fleetField()
                    .accessibilityLabel(SessionTrees.field)
                Text(SessionTrees.fieldHelp)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
                // QUIET, NOT FILLED: the machine page's one filled button is
                // Apply update, its next step when one is waiting.
                Button(SessionTrees.save) { set(trimmed) }
                    .buttonStyle(.fleetQuiet)
                    .disabled(busy || trimmed.isEmpty || trimmed == (spawnEngines ?? ""))
                if let current = spawnEngines, !current.isEmpty {
                    Button(SessionTrees.useFleets) { set("") }
                        .buttonStyle(.fleetQuiet)
                        .disabled(busy)
                }
            }
        } header: {
            SectionHead(SessionTrees.title)
        }
        .onAppear { draft = spawnEngines ?? "" }
        .onChange(of: spawnEngines) { _, now in draft = now ?? "" }
    }
}
