import SwiftUI

/// Starting a session, without asking anybody to name a thing they have not
/// done yet.
///
/// THE SHAPE, and it is the opposite of the obvious one:
///
///   ordinary form:  [ Name ________ ]  [ Start ]     <- stalls here
///   this one:       [ What is this about? ______ ]
///                   [ Title: suggested, editable ]
///                   [ Start ]
///
/// The brief is first because it is RECALL — you already know what you are
/// about to do. The title is composition, which is harder, so it is offered
/// rather than demanded. And Start is enabled from the first moment: leaving
/// everything blank is a perfectly good answer that gets you what the app did
/// before any of this existed.
///
/// docs/naming.md has the reasoning. The short version is that the blank name
/// field was the abandonment point, and every choice here is aimed at it.
/// What the sheet collected. Handed up rather than sent from here, so the
/// request outlives the sheet that described it.
struct StartRequest {
    let title: String?
    let brief: String?
    let mode: String?
    let host: String?
    /// WHAT IT WILL DO, by name. nil means the session comes up idle at an
    /// empty prompt and somebody has to drive it — which is what every session
    /// did before protocol v3, and what nothing said out loud.
    let profile: String?
    /// OR WHAT IT WILL DO, in words (protocol v7): its first message. Either
    /// this or `profile`, never both.
    var task: String? = nil
    /// WHAT IT MAY REACH, by name. nil grants nothing. The value never travels
    /// with this — the host resolves the name and the session fetches the value
    /// at runtime. See docs/trust.md.
    let secret: String?
    /// A NEW TEMPORARY MACHINE to start it on, by operating system, or nil for
    /// a machine the fleet already has. When set, `host`, `profile` and
    /// `secret` are nil: the machine does not exist yet, and a runner holds no
    /// task profiles or secrets of its own. `task` travels: it is how a
    /// machine minutes old is given its job.
    var platform: String? = nil
    /// How long that machine stays, in minutes. Only with `platform`.
    var minutes: Int? = nil
    /// Which GitHub image a runner boots (protocol 16), or nil for the
    /// newest, which is what the runner workflow does when nobody says.
    var runnerImage: String? = nil
    /// For platform "vm": the machine image on your hypervisor it is cloned
    /// from, and what to call it in a sentence.
    var template: String? = nil
    var imageLabel: String? = nil
    /// And the network of your pool it goes on, or nil for behind the edge
    /// router, where it reaches the internet and nothing private.
    var network: String? = nil
    /// And a group network beside it, to reach the other machines started
    /// in the same group; nil for none.
    var group: String? = nil
    /// THE MEMBER IT RUNS AS, by id, or nil for the person themselves
    /// (docs/members.md). With one set, `platform` is nil: a member's
    /// session is not sent to a temporary machine, which holds its owner's
    /// sign-in only.
    var member: String? = nil
    /// LEAVE TO START SESSIONS OF ITS OWN (protocol 26,
    /// docs/session-trees.md): the tree and its limits, signed into the start
    /// and its grant when it is sent (Fleet.start), or nil for none. Never
    /// toward a new machine.
    var spawn: SessionTrees.Ask? = nil
    /// CHECKPOINT COMMITS (protocol 35, docs/checkpoints.md): the branch its
    /// checkout is pushed to, how often, and whether a public repository is
    /// allowed, signed with the start; or nil for none. It travels to a new
    /// machine too, held with the start that machine is for.
    var checkpoint: Checkpoints.Ask? = nil
    /// THE ENGINE A SESSION OF YOUR OWN RUNS ON (protocol 25), as the line
    /// a start carries in `engines` (OwnEngine.line), or nil for Claude
    /// Code. Never with `member`: a member's session runs on its own list.
    var engines: String? = nil
}

/// The machines the New session sheet can ask for, by the operating system a
/// runner repository has a workflow for. The same four words and order as the
/// temporary-machine control in settings, and on Android.
struct NewMachineChoice: Hashable {
    let platform: String
    let label: String
}

/// The GitHub images a runner may boot, per operating system, newest first.
/// The first is what the workflow uses when nobody chooses, so it is offered
/// as the default rather than sent. The same lists as RUNNER_IMAGES in
/// src/fleet/protocol/intents.js, and the same words on Android.
struct RunnerImageChoice: Hashable {
    let image: String
    let label: String
}

let runnerImageChoices: [String: [RunnerImageChoice]] = [
    "macos": [
        RunnerImageChoice(image: "xcode-27", label: "macOS 27 with Xcode 27"),
        RunnerImageChoice(image: "xcode-27-xlarge", label: "macOS 27 with Xcode 27, larger machine (billed)"),
        RunnerImageChoice(image: "macos-26", label: "macOS 26 with Xcode 26"),
        RunnerImageChoice(image: "macos-26-xlarge", label: "macOS 26 with Xcode 26, larger machine (billed)"),
        RunnerImageChoice(image: "macos-15", label: "macOS 15"),
    ],
    "linux": [
        RunnerImageChoice(image: "ubuntu-26.04", label: "Ubuntu 26.04"),
        RunnerImageChoice(image: "ubuntu-24.04", label: "Ubuntu 24.04"),
    ],
    "android": [
        RunnerImageChoice(image: "ubuntu-26.04", label: "Ubuntu 26.04"),
        RunnerImageChoice(image: "ubuntu-24.04", label: "Ubuntu 24.04"),
    ],
    "windows": [
        RunnerImageChoice(image: "windows-2025", label: "Windows Server 2025"),
        RunnerImageChoice(image: "windows-2022", label: "Windows Server 2022"),
    ],
]

/// One of GitHub's larger runners, billed by the minute to the runner
/// repository's owner. The same rule as isLargerRunnerImage in
/// src/fleet/protocol/intents.js: GitHub names them by their suffix.
func isLargerRunnerImage(_ image: String) -> Bool {
    image.hasSuffix("-xlarge") || image.hasSuffix("-large")
}

let newMachineChoices: [NewMachineChoice] = [
    NewMachineChoice(platform: "linux", label: "New Linux machine"),
    NewMachineChoice(platform: "macos", label: "New macOS machine"),
    NewMachineChoice(platform: "windows", label: "New Windows machine"),
    NewMachineChoice(platform: "android", label: "New Android emulator"),
]

/// The picker's tag for a new machine. A prefix no host id can carry, since a
/// host id never contains a colon.
private let newMachineTag = "new:"
/// And for a new machine from one of your machine images, by its id.
private let vmImageTag = "vm:"

struct StartSheet: View {
    let settings: Settings
    let onStart: (StartRequest) -> Void
    /// The member this start is for, when the sheet was opened from that
    /// member's page: the button there already said whom, so As offers that
    /// member and nobody else.
    var asMember: Fleet.Member? = nil

    @Environment(\.dismiss) private var dismiss
    /// The members this person may start a session as, from the fleet's own
    /// list. Empty until it answers and when there are none, and then
    /// nothing asks As whom (C-2).
    @State private var startAs: [Fleet.Member] = []
    /// The member chosen under As, by id; empty is the person themselves.
    @State private var member = ""
    /// The engine a session of your own runs on, by id, and the model typed
    /// beside it (OwnEngine). Claude Code until somebody picks another.
    @State private var ownEngine = engineDefault
    @State private var ownModel = ""
    @State private var brief = ""
    @State private var task = ""
    @State private var title = ""
    @State private var kind: SessionKind?
    /// The permission mode this start asks for: "" is the box's own default
    /// and sends no mode at all, "safe" keeps permission prompts on, and
    /// "dangerous" bypasses them. The box default is selected first because
    /// only the box knows what it is, and a start that names no mode is never
    /// refused for it.
    @State private var permission = ""
    @State private var host = ""
    @State private var hosts: [String] = []
    /// The same machines as `hosts`, with what each last reported, so the
    /// permission choice can say what the box default is and offer bypassing
    /// only where the box allows it.
    @State private var offeredHosts: [Fleet.FleetHost] = []
    @State private var profiles: [Fleet.Profile] = []
    /// Distinct from `profiles.isEmpty`. A fleet with no profiles has ANSWERED;
    /// a fleet whose hosts are too old to know the verb has not, and the two
    /// deserve different screens — null is cannot-tell, empty is nothing.
    @State private var profilesAnswered = false
    @State private var profile = ""
    @State private var secrets: [Fleet.Secret] = []
    /// The same cannot-tell/nothing distinction as `profilesAnswered`: a fleet
    /// that holds no secrets has answered, a fleet too old to know the verb has
    /// not, and only the first should show a picker.
    @State private var secretsAnswered = false
    @State private var secret = ""
    @State private var suggesting = false
    @State private var error = ""
    /// Whether this fleet can start a machine for this person at all, from the
    /// snapshot. The new-machine choices are drawn from this and only this, so
    /// a fleet with no runner repository offers none (C-2).
    @State private var canStartMachine = false
    /// Whether a machine started now may be a larger one: allowed by whoever
    /// pays for the repository it starts from. The larger images are offered
    /// only then, since the fleet refuses them otherwise (C-2).
    @State private var largeRunners = false
    /// Whether this person has a Claude login kept for runners. A new machine
    /// started without one, and with no API key in the runner repository,
    /// refuses the session it was started for, so New session says so here.
    @State private var claude: ClaudeKept?
    @State private var machineMinutes = 60
    /// The image a new runner boots; empty is the newest, sent as nothing.
    @State private var runnerImage = ""
    /// The machine images on your own pools a new machine can come from, from
    /// the snapshot. Drawn from this and only this (C-2).
    @State private var images: [Fleet.VMImage] = []
    /// What is kept ready, so the image with one says so.
    @State private var standby: Fleet.VMStandby?
    /// The network a machine from your hypervisor goes on; empty is behind
    /// the edge router.
    @State private var vmNetwork = ""
    /// The group network it joins as well; empty is none.
    @State private var vmGroup = ""
    /// In a lab of its own: "open", "closed", or empty for none.
    @State private var vmLab = ""
    /// What sessions started by sessions run on, as the fleet's admins set
    /// it. Nil until the fleet answers and from one that does not, and then
    /// Other sessions is not drawn (SessionTrees.offer).
    @State private var spawning: Fleet.Spawning?
    /// Asking for it failed: cannot tell, which is said, never signed as
    /// "none set".
    @State private var spawningUnread = false
    /// Whether this phone's key is listed, so it can sign the grant.
    @State private var signs = false
    /// Let it start sessions, and for how long and how many a day.
    @State private var spawnOn = false
    @State private var spawnDays = SessionTrees.daysDefault
    @State private var spawnPerDay = SessionTrees.perDayDefault
    /// The protocol the fleet says it speaks, or nil when it has not said.
    /// Checkpoints are offered from 35 only: an older fleet would take the
    /// start and drop the setting (Checkpoints.offer).
    @State private var fleetSpeaks: Int?
    /// Checkpoints: minutes between them, where 0 is off, the branch they go
    /// to, and whether a public repository is allowed. Off until chosen.
    @State private var checkpointEvery = 0
    @State private var checkpointBranch = ""
    @State private var checkpointPublic = false

    /// Whom the session runs as, by id: the member this sheet was opened
    /// for, or the one chosen under As. Empty is the person themselves.
    private var chosenMember: String { asMember?.id ?? member }

    /// The members As offers: the one this sheet was opened for, or every
    /// one the fleet says this person may start as.
    private var asChoices: [Fleet.Member] { asMember.map { [$0] } ?? startAs }

    /// Choose whom it runs as. A member's session is not sent to a new
    /// machine, so one chosen under Where is put back to wherever fits.
    private func chooseAs(_ id: String) {
        member = id
        if !id.isEmpty, chosenPlatform != nil { host = "" }
    }

    /// One choice under As: the name, the role under it, and a mark on the
    /// one chosen, said to VoiceOver as well as drawn.
    private func asRow(id: String, name: String, role: String?) -> some View {
        Button { chooseAs(id) } label: {
            HStack(spacing: Design.Space.insideTight) {
                VStack(alignment: .leading, spacing: Design.Space.hair) {
                    Text(name)
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.ink)
                    if let role, !role.isEmpty {
                        Text(role)
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                    }
                }
                Spacer(minLength: 0)
                if chosenMember == id {
                    Image(systemName: "checkmark")
                        .foregroundStyle(Design.Palette.accent)
                        .accessibilityLabel("Chosen")
                }
            }
            .contentShape(Rectangle())
            .frame(minHeight: 44)
        }
    }

    /// Under As, for the member chosen: whose sign-ins it runs on, and, when
    /// a machine is chosen that does not run the member's first engine,
    /// which engines the session will have there (engineStartNote). Said
    /// before the start and never a block: your fleet decides, and its own
    /// sentence is what comes back.
    @ViewBuilder private func asFooter(_ chosen: Fleet.Member) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            Text("Runs on \(chosen.name)'s sign-ins, on a machine its custodians approved.")
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
            if let machine = offeredHosts.first(where: { $0.hostId == host }),
               let note = engineStartNote(member: chosen, host: machine) {
                Text(note)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.attention)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    /// The operating system when a new machine is chosen, else nil: "vm" for
    /// one from your hypervisor.
    private var chosenPlatform: String? {
        if host.hasPrefix(vmImageTag) { return vmLab.isEmpty ? "vm" : "lab" }
        return host.hasPrefix(newMachineTag) ? String(host.dropFirst(newMachineTag.count)) : nil
    }

    /// What a lab gives the machine, in two sentences: alone, and what it
    /// reaches. Where the lab lives (an interface on Xen Orchestra's edge
    /// router, or a network a Proxmox VE cluster's firewall holds:
    /// docs/proxmox.md, "Labs and groups") is the same answer for the person
    /// starting a session, so it is not said here. The same words as Android.
    static func labFooter(open: Bool) -> String {
        open
            ? "Alone on its own network. Reaches the internet only."
            : "Alone on its own network. Reaches only Fleetwright and Claude."
    }

    /// The machine image chosen, when it is one from your hypervisor.
    private var chosenImage: Fleet.VMImage? {
        guard host.hasPrefix(vmImageTag) else { return nil }
        let id = String(host.dropFirst(vmImageTag.count))
        return images.first { $0.template == id }
    }

    private var kinds: [SessionKind] { SessionKinds.all() }

    /// The machines this start could land on, as the snapshot has them: the
    /// one chosen, or every one offered while the fleet picks. None for a new
    /// machine, which has not reported anything yet.
    private var reachableHosts: [Fleet.FleetHost] {
        if chosenPlatform != nil { return [] }
        return host.isEmpty ? offeredHosts : offeredHosts.filter { $0.hostId == host }
    }

    /// Whether New session asks which engine: a session of your own, on a
    /// machine the fleet already has (OwnEngine). A member's session runs on
    /// the member's list, and a new machine has said nothing yet.
    private var asksEngine: Bool {
        chosenMember.isEmpty && chosenPlatform == nil && !offeredHosts.isEmpty
    }

    /// What the Engine row offers toward the machine chosen, or wherever fits.
    private var ownOffer: OwnEngine.Offer {
        OwnEngine.offer(engine: ownEngine, chosen: host.isEmpty ? nil : host, hosts: offeredHosts)
    }

    /// The engine the start goes with: the one picked while it is offered,
    /// and Claude Code where the row is not asked or it is not offered.
    private var ownEngineSent: String { asksEngine ? ownOffer.sent : engineDefault }

    /// What keeps it from going as it stands: OpenCode with no model, or a
    /// model that would not read as one.
    private var ownProblem: String? { OwnEngine.problem(engine: ownEngineSent, model: ownModel) }

    /// Whether Start can be pressed: not for an engine that cannot be sent
    /// as it stands. Toward a machine that does not run it, Start is not
    /// drawn at all (`ownOffer.notRun`).
    private var ownStartable: Bool { !asksEngine || ownProblem == nil }

    /// What the box default is, when every machine this could land on says
    /// the same thing: "asks" or "bypassed". Nil otherwise, and then nothing
    /// on this sheet says which way the default goes (C-5).
    private var boxPermissions: String? {
        let said = Set(reachableHosts.map { $0.health?.permissions ?? "" })
        guard said.count == 1, let only = said.first, only == "asks" || only == "bypassed" else { return nil }
        return only
    }

    /// Whether this start may ask to bypass permissions: only when every
    /// machine it could land on has said it bypasses them. A machine set to
    /// ask refuses the start (C-2), and one that has not said, because its
    /// host is too old to or the list did not load, may be set to ask with no
    /// refusal to stop it, so cannot tell is not taken as allowed (C-5). No
    /// machine to judge, a new one or a kind's host that is not offered, is
    /// the same. The box default covers all of these.
    private var bypassAllowed: Bool {
        !reachableHosts.isEmpty && reachableHosts.allSatisfy { $0.health?.permissions == "bypassed" }
    }

    /// Somebody reached for "Permissions bypassed" and it was not there: a kind
    /// saved with it on a machine that does not allow it, or the choice taken
    /// away under them when the machine changed. Only then does the footer
    /// say how to get it; a person who never asked is not told why a choice
    /// they did not want is missing.
    @State private var askedBypass = false

    /// What to do about it, said once and only to somebody who asked. Which
    /// machine refused, or has not said, is the machine's page's business.
    static let bypassAsk = "To skip permission prompts, pick a machine that allows it."

    private var boxDefaultLabel: String {
        switch boxPermissions ?? "" {
        case "asks": return "Machine's setting (asks first)"
        case "bypassed": return "Machine's setting (no prompts)"
        default: return "Machine's setting"
        }
    }

    /// The sentence under the choice. The selected one still has to say what
    /// it does, and the machine's setting says it only when the machine has
    /// said (C-5).
    private var permissionLine: String {
        let line: String
        switch permission {
        case "safe":
            line = "Asks before each tool, on any machine."
        case "dangerous":
            line = "Runs each tool without asking."
        default:
            switch boxPermissions ?? "" {
            case "asks": line = "Asks before each tool."
            case "bypassed": line = "Runs each tool without asking."
            default: line = "Runs the way the machine is set."
            }
        }
        return askedBypass && !bypassAllowed ? line + " " + Self.bypassAsk : line
    }

    private var taskIsEmpty: Bool { task.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    /// Whether the session runs Claude Code: a session of your own on the
    /// engine sent, or a member's whose first engine is.
    private var runsClaudeCode: Bool {
        if chosenMember.isEmpty { return ownEngineSent == engineDefault }
        let first = asChoices.first(where: { $0.id == chosenMember })?.engines?.first?.engine
        return (first ?? engineDefault) == engineDefault
    }

    /// Whether Other sessions offers the toggle, says why not, or is not
    /// drawn (SessionTrees.offer).
    private var spawnOffer: SessionTrees.Offer {
        SessionTrees.offer(answered: spawning != nil, unread: spawningUnread, claudeCode: runsClaudeCode, newMachine: chosenPlatform != nil,
                           chosen: host.isEmpty ? nil : offeredHosts.first(where: { $0.hostId == host }),
                           reachable: reachableHosts)
    }

    /// Whether Checkpoints is offered, says why not, or is not drawn
    /// (Checkpoints.offer). A member's session is never sent to a new
    /// machine, so the platform chosen counts only for your own.
    private var checkpointOffer: Checkpoints.Offer {
        Checkpoints.offer(fleetSpeaks: fleetSpeaks, newPlatform: chosenMember.isEmpty ? chosenPlatform : nil,
                          chosen: host.isEmpty ? nil : offeredHosts.first(where: { $0.hostId == host }).map { Checkpoints.Machine($0) },
                          reachable: reachableHosts.map { Checkpoints.Machine($0) })
    }

    /// The checkpoint the start goes with: only while the section is drawn
    /// and on, and only with a branch that can be used.
    private var checkpointSent: Checkpoints.Ask? {
        guard checkpointOffer == .drawn, checkpointEvery > 0, Checkpoints.branchProblem(checkpointBranch) == nil else { return nil }
        return Checkpoints.Ask(branch: checkpointBranch.trimmingCharacters(in: .whitespacesAndNewlines),
                               every: checkpointEvery, allowPublic: checkpointPublic)
    }

    /// Whether Start can be pressed on checkpoints' account: not while they
    /// are on with no branch to go to, which the section says in words.
    /// Starting without them would be starting something else.
    private var checkpointStartable: Bool {
        checkpointOffer != .drawn || checkpointEvery == 0 || Checkpoints.branchProblem(checkpointBranch) == nil
    }

    /// The permission mode the start is sent with, which its sessions take:
    /// bypassed only when picked and allowed.
    private var modeSent: String? {
        permission == "safe" || (permission == "dangerous" && bypassAllowed) ? permission : nil
    }

    /// What the machine chosen under Where says its sessions reach, said
    /// under the permission mode (EgressWords.startLine). Nil while the
    /// fleet picks, since the machine is not known yet, and toward a new
    /// machine or one from a hypervisor, which has said nothing (C-5).
    private var internetLine: String? {
        guard !host.isEmpty, let machine = offeredHosts.first(where: { $0.hostId == host }) else { return nil }
        return EgressWords.startLine(machine.health?.egress, machine: machine.hostId)
    }

    /// The chosen machine, when it has a setting of its own for its
    /// sessions' sessions, which narrows the grant's there (U7b).
    private var machineWithOwnSpawn: String? {
        guard !host.isEmpty, let line = offeredHosts.first(where: { $0.hostId == host })?.health?.spawnEngines,
              !line.isEmpty else { return nil }
        return host
    }

    /// The Engine row: Claude Code, Codex with a model if one is named, or
    /// OpenCode with the model it needs, signed into the start as `engines`.
    /// Where no machine it could land on has said what it runs, Claude Code
    /// alone, and the sentence that says why (C-5). Under OpenCode's model,
    /// whose account each way of writing it runs on; then what keeps it from
    /// going as it stands, and a machine chosen that does not run it, in the
    /// attention tone because Start is held back for them. As on Android.
    @ViewBuilder private var engineSection: some View {
        let offer = ownOffer
        let sent = ownEngineSent
        Section {
            if offer.unsaid {
                LabeledContent(OwnEngine.heading) {
                    Text(engineName(engineDefault)).fleetType(.label)
                }
            } else {
                Picker(OwnEngine.heading, selection: $ownEngine) {
                    ForEach(offer.engines, id: \.self) { id in Text(engineName(id)).tag(id) }
                }
                if sent != engineDefault {
                    // OpenCode's model also says whose account pays, so it is
                    // required and the field shows the shape it takes.
                    LabeledContent("Model") {
                        TextField(sent == "opencode" ? "provider/<model>" : "Optional", text: $ownModel)
                            .multilineTextAlignment(.trailing)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .accessibilityLabel("Model for \(engineName(sent))")
                    }
                }
            }
        } header: {
            SectionHead(OwnEngine.heading)
        } footer: {
            VStack(alignment: .leading, spacing: Design.Space.hair) {
                if offer.unsaid {
                    Text(OwnEngine.notSaid)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
                if sent == "opencode" {
                    Text(OwnEngine.openCodeModel)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
                ForEach([ownProblem, offer.notRun].compactMap { $0 }, id: \.self) { says in
                    Text(says)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.attention)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
        }
        // A CHANGE OF STATE MOVES: the model field arriving, and the lines
        // under the row saying something new.
        .animation(Design.Motion.change, value: sent)
        .animation(Design.Motion.change, value: offer)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("What is this about?", text: $brief, axis: .vertical)
                        .lineLimit(2...5)
                        .fleetField()
                        .onChange(of: brief) { _, _ in scheduleSuggestion() }
                } header: {
                    SectionHead("About")
                } footer: {
                    // Said plainly, because "we will generate a name" reads as
                    // "we will send this somewhere" unless it does not.
                    Text(Naming.canSuggest
                         ? "A title is suggested on this device. Nothing here is sent anywhere to name it."
                         : "Optional. Helps you recognise this session later.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }

                Section {
                    HStack {
                        TextField("Optional", text: $title)
                            // A title the person has touched is theirs. Compared
                            // against the last suggestion rather than using a
                            // plain "did it change" flag, because setting the
                            // field programmatically also changes it — and that
                            // would mark their own suggestion as edited and stop
                            // every later one.
                            .onChange(of: title) { _, now in
                                if now != lastSuggested { titleIsUntouched = false }
                            }
                            .fleetField()
                        if suggesting { ProgressView().controlSize(.small) }
                    }
                    // Only offered when there is something to work from and a
                    // model to do it. A button that explains why it is disabled
                    // is better than one that is simply absent, but a button
                    // that cannot work at all is worse than either.
                    if Naming.canSuggest, !suggestionSource.isEmpty {
                        // Explicitly asking overrides the "they edited it"
                        // guard: they know they edited it, they are asking anyway.
                        Button("Suggest again") { Task { titleIsUntouched = true; await suggest() } }
                            .buttonStyle(.fleetQuiet)
                            .disabled(suggesting)
                    }
                } header: {
                    SectionHead("Title")
                }

                // WHAT IT WILL DO, and it is above Kind and Where because it
                // is the question that decides whether starting is worth doing
                // at all. A session with nothing to do comes up idle: correct,
                // sometimes wanted, and never what somebody expects from a
                // button labelled Start.
                //
                // THE WORDS FIRST, always offered: since protocol v7 a session
                // can be handed its job in words, and a new machine can be
                // handed it in no other way. A profile a host has written
                // down is the alternative, offered only once the fleet has
                // ANSWERED that it has some — an empty picker while the
                // request is in flight offers "Nothing yet" as the fleet's
                // answer.
                Section {
                    TextField("What should it do?", text: $task, axis: .vertical)
                        .lineLimit(3...8)
                        .fleetField()
                        // Two first messages is one too many, and the host
                        // refuses the pair, so writing one clears the other.
                        .onChange(of: task) { _, now in
                            if !now.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { profile = "" }
                            scheduleSuggestion()
                        }
                    if profilesAnswered, !profiles.isEmpty, chosenPlatform == nil, taskIsEmpty {
                        Picker("Or a saved task", selection: $profile) {
                            Text("None").tag("")
                            ForEach(profiles) { p in
                                // The summary, not the name, because the name is
                                // a filename and the summary is the sentence
                                // somebody wrote to be recognised by.
                                Text(p.summary.isEmpty ? p.name : p.summary).tag(p.name)
                            }
                        }
                        // Where it can run is decided by where the file IS. A
                        // profile picked on a fleet where only one box has it
                        // pins the host, because `start` elsewhere is refused —
                        // and a refusal a person cannot act on is worse than a
                        // picker that moved on its own and says so.
                        .onChange(of: profile) { _, now in
                            let owners = Set(profiles.filter { $0.name == now }.compactMap(\.hostId))
                            if owners.count == 1, let only = owners.first { host = only }
                        }
                    }
                } header: {
                    SectionHead("Task")
                } footer: {
                    Text(!taskIsEmpty
                         ? "It starts with these words and gets to work. Say what to do, where, and what to report back: nothing can be added once it is going."
                         : profile.isEmpty
                            ? "Leave it empty and it starts idle, waiting for you."
                            : "It starts with this as its first message.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }

                // WHAT IT MAY REACH, and optional. Shown only once the fleet has
                // answered and only when a box actually holds a secret — an empty
                // picker would offer a control for a capability nobody set up.
                // Names only: the value stays on the host, and this app never
                // sees it.
                if secretsAnswered, !secrets.isEmpty, chosenPlatform == nil {
                    Section {
                        Picker("Secret", selection: $secret) {
                            Text("None").tag("")
                            ForEach(secrets) { s in
                                Text(s.name).tag(s.name)
                            }
                        }
                        // Pins the host the same way a profile does: a secret
                        // lives on one box, and `start --secret` elsewhere is
                        // refused, so a single-owner name fixes where it runs.
                        .onChange(of: secret) { _, now in
                            let owners = Set(secrets.filter { $0.name == now }.compactMap(\.hostId))
                            if owners.count == 1, let only = owners.first { host = only }
                        }
                    } header: {
                        SectionHead("Secret")
                    } footer: {
                        // Where the value lives (on the machine, never here) is
                        // the comment above this section's, not the footer's.
                        Text(secret.isEmpty
                             ? "Optional. The session can use this secret."
                             : "The session can use this secret.")
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                    }
                }

                if !kinds.isEmpty {
                    Section {
                        Picker("Kind", selection: $kind) {
                            Text("None").tag(SessionKind?.none)
                            ForEach(kinds) { k in Text(k.displayName).tag(SessionKind?.some(k)) }
                        }
                        // A kind that names a host fills the picker below, and
                        // the picker stays editable: the kind is a default, not
                        // a decision made last month that cannot be revisited.
                        .onChange(of: kind) { _, now in
                            if let kindHost = now?.host, !kindHost.isEmpty { host = kindHost }
                            // A kind that saved a mode fills that too. One that
                            // saved none leaves the choice where it is, which
                            // is the machine's setting unless somebody moved
                            // it. One that saved a bypass no machine here
                            // allows is the asking that earns the footer's
                            // hint.
                            if let kindMode = now?.mode, kindMode == "safe" || (kindMode == "dangerous" && bypassAllowed) {
                                permission = kindMode
                            } else if now?.mode == "dangerous" {
                                askedBypass = true
                            }
                            // And a kind that names a task fills that too, on
                            // the same terms — but only if the fleet still has
                            // it. A kind naming a profile somebody deleted would
                            // otherwise pre-fill a start that is refused.
                            if taskIsEmpty, let kindProfile = now?.profile, profiles.contains(where: { $0.name == kindProfile }) {
                                profile = kindProfile
                            }
                        }
                    } header: {
                        SectionHead("Kind")
                    }
                }

                // AS WHOM, above Where because it decides where: a member's
                // session runs on that member's sign-ins and goes where its
                // custodians approved. Asked only of somebody the fleet says
                // may start as a member, and Yourself is first and chosen.
                if !asChoices.isEmpty {
                    Section {
                        if asMember == nil { asRow(id: "", name: "Yourself", role: nil) }
                        ForEach(asChoices) { choice in
                            asRow(id: choice.id, name: choice.name, role: choice.role)
                        }
                    } header: {
                        SectionHead("As")
                    } footer: {
                        if let chosen = asChoices.first(where: { $0.id == chosenMember }) {
                            asFooter(chosen)
                        }
                    }
                }

                // Only shown when there is a choice to make. One host is not a
                // decision, and a picker with one entry is furniture. A fleet
                // that can start a machine always has a choice: here, or a new
                // one.
                if hosts.count > 1 || canStartMachine || !images.isEmpty {
                    Section {
                        Picker("Host", selection: $host) {
                            Text("Wherever fits").tag("")
                            ForEach(hosts, id: \.self) { h in Text(h).tag(h) }
                            // A NEW MACHINE IS FOR A PERSON'S OWN SESSION. One
                            // started as a member goes to a machine that member's
                            // custodians approved, so with a member chosen none of
                            // these is offered (C-2).
                            if chosenMember.isEmpty {
                                // FROM YOUR OWN HYPERVISOR, first among the new
                                // machines: up in a minute or two, and billed to
                                // nobody. Asked for: "Still can't run sessions on it".
                                //
                                // AN IMAGE ON ONE OF YOUR OWN MACHINES is
                                // among them, said by that machine's name
                                // (`sandboxLabel`): none is ever kept ready,
                                // so only the others can say "ready now".
                                ForEach(images) { image in
                                    Text(standby?.template == image.template && (standby?.ready ?? 0) > 0 ? "\(image.label), ready now" : image.sandboxLabel ?? image.label)
                                        .tag(vmImageTag + image.template)
                                }
                                if canStartMachine {
                                    ForEach(newMachineChoices, id: \.platform) { choice in
                                        Text(choice.label).tag(newMachineTag + choice.platform)
                                    }
                                }
                            }
                        }
                        // A machine that does not exist yet has nothing to do
                        // a profile or a secret with, so choosing one clears
                        // both rather than leaving a start that is refused.
                        .onChange(of: host) { _, now in
                            if now.hasPrefix(newMachineTag) || now.hasPrefix(vmImageTag) { profile = ""; secret = "" }
                            vmNetwork = ""
                            vmGroup = ""
                            vmLab = ""
                            runnerImage = ""
                        }
                        // WHICH IMAGE, for a runner. The newest first and
                        // preselected; only it has Xcode 27 and the iPhone
                        // Duo simulator on macOS.
                        if let platform = chosenPlatform,
                           let choices = runnerImageChoices[platform]?.filter({ largeRunners || !isLargerRunnerImage($0.image) }),
                           choices.count > 1 {
                            Picker("Image", selection: $runnerImage) {
                                ForEach(Array(choices.enumerated()), id: \.element) { index, choice in
                                    Text(index == 0 ? "\(choice.label) (newest)" : choice.label)
                                        .tag(index == 0 ? "" : choice.image)
                                }
                            }
                        }
                        // WHERE IT GOES ON YOUR POOL, offered only when the
                        // pool has a network besides the uplink. Behind the
                        // edge router is the default and the safe one: a
                        // network of yours puts the machine beside your own.
                        // The default is named by what it gives the machine,
                        // not by the router or firewall that gives it: that is
                        // the pool page's word.
                        if vmLab.isEmpty, let networks = chosenImage?.networks, !networks.isEmpty {
                            Picker("Network", selection: $vmNetwork) {
                                Text("Default (internet only)").tag("")
                                ForEach(networks) { network in Text(network.name).tag(network.id) }
                            }
                        }
                        // WITH THE OTHERS IN A GROUP, offered only when the
                        // pool has a group network. Asked for: "the 3 VMs need
                        // to reach each other". Start each of them here with
                        // the same group, and they do.
                        if vmLab.isEmpty, let groups = chosenImage?.groups, !groups.isEmpty {
                            Picker("Work with others on", selection: $vmGroup) {
                                Text("No group").tag("")
                                ForEach(groups) { group in Text(group.name).tag(group.id) }
                            }
                        }
                        // IN A LAB OF ITS OWN, offered only when the pool has
                        // labs on its edge router, and each kind only while one
                        // of that kind is free (C-2). docs/hypervisors.md, "Labs".
                        if let image = chosenImage, !(image.labs ?? []).isEmpty {
                            let open = image.freeLab(open: true) != nil
                            let closed = image.freeLab(open: false) != nil
                            if open || closed {
                                Picker("In a lab", selection: $vmLab) {
                                    Text("No lab").tag("")
                                    if open { Text("Open: reaches the internet").tag("open") }
                                    if closed { Text("Closed: only Fleetwright and Claude").tag("closed") }
                                }
                                .onChange(of: vmLab) { _, now in
                                    if !now.isEmpty { vmNetwork = ""; vmGroup = "" }
                                }
                            } else {
                                Text("Every lab on this pool is in use. One is free again when its machine ends.")
                                    .fleetType(.label)
                                    .foregroundStyle(Design.Palette.inkDim)
                            }
                        }
                        if chosenPlatform != nil {
                            // Five-minute steps between the protocol's bounds.
                            // The one minutes control in the app, now that the
                            // standalone request under settings is gone.
                            Stepper("For \(machineMinutes) minutes", value: $machineMinutes, in: 5...350, step: 5)
                        }
                    } header: {
                        SectionHead("Where")
                    } footer: {
                        // HOW LONG, AND WHAT HAPPENS AT THE END: the two facts
                        // somebody choosing a new machine needs. Whether the
                        // session starts idle is the Task footer's sentence,
                        // and no link is promised: a runner's credential cannot
                        // open Remote Control.
                        if chosenPlatform == "lab" {
                            Text(Self.labFooter(open: vmLab == "open"))
                                .fleetType(.label)
                                .foregroundStyle(Design.Palette.inkDim)
                        } else if let own = chosenImage, own.onOwnBox {
                            // A CONTAINER ON ONE OF YOUR OWN MACHINES, said
                            // as one before it is made: which machine, and
                            // that it ends with everything on it.
                            Text(SandboxWords.ownMachine(own.whereWord))
                                .fleetType(.label)
                                .foregroundStyle(Design.Palette.inkDim)
                        } else if chosenPlatform == "vm" {
                            Text("Ready in about 2 minutes. Deleted with its files when time runs out.")
                                .fleetType(.label)
                                .foregroundStyle(Design.Palette.inkDim)
                        } else if chosenPlatform != nil {
                            Text("Ready in a few minutes. Deleted with its files when time runs out.")
                                .fleetType(.label)
                                .foregroundStyle(Design.Palette.inkDim)
                            // SAID OUT LOUD, as docs/runner-central.md says it:
                            // the Windows runner is written and not yet proven,
                            // and offering it without that is a claim.
                            if chosenPlatform == "windows" {
                                Text("Windows machines are new and may not work yet.")
                                    .fleetType(.label)
                                    .foregroundStyle(Design.Palette.attention)
                            }
                        }
                    }
                }

                // WHICH ENGINE, for a session of your own, after Where
                // because what is offered depends on it (OwnEngine).
                // Drawn when there is a choice, or a reason there is none.
                if asksEngine && ownOffer.drawn { engineSection }

                // HOW IT RUNS, after Where because the answer depends on it.
                // The machine's own setting comes first and is selected: it
                // sends no mode, so the operator's setting decides, and it is
                // named from what the machine reported, or not at all when it
                // has not (C-5). Bypassing is offered only where every machine
                // this could land on has said it bypasses, because a machine
                // set to ask refuses it (C-2) and one that has not said may be
                // set to ask (C-5). Why it is missing is said only to somebody
                // who reached for it (askedBypass).
                Section {
                    Picker("Permissions", selection: $permission) {
                        Text(boxDefaultLabel).tag("")
                        Text("Permission prompts on").tag("safe")
                        if bypassAllowed {
                            Text("Permissions bypassed").tag("dangerous")
                        }
                    }
                    // A choice that vanished cannot stay chosen, and losing it
                    // is the asking that earns the footer's hint.
                    .onChange(of: bypassAllowed) { _, allowed in
                        if !allowed, permission == "dangerous" {
                            permission = ""
                            askedBypass = true
                        }
                    }
                } header: {
                    SectionHead("Permissions")
                } footer: {
                    VStack(alignment: .leading, spacing: Design.Space.hair) {
                        Text(permissionLine)
                        // WHAT IT WILL REACH ON THE INTERNET, beside how it
                        // runs, once a machine is chosen (Egress.swift).
                        if let internet = internetLine {
                            Text(internet)
                                .animation(Design.Motion.change, value: internet)
                        }
                    }
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
                }

                // OTHER SESSIONS, after Permissions because the mode chosen
                // there is the one its sessions run in. Drawn only where it
                // can do something; elsewhere the one sentence that says why
                // (SessionTrees.offer).
                SessionTreesStartSection(
                    offer: spawnOffer,
                    signs: signs,
                    on: $spawnOn,
                    days: $spawnDays,
                    perDay: $spawnPerDay,
                    memberName: chosenMember.isEmpty ? nil : (asChoices.first(where: { $0.id == chosenMember })?.name ?? chosenMember),
                    dangerous: modeSent == "dangerous",
                    fleetLine: spawning?.engines ?? "",
                    machineWithOwn: machineWithOwnSpawn
                )

                // CHECKPOINTS, after what the session may do and before what
                // a new machine needs: its checkout pushed to a branch of its
                // own on an interval. Drawn only where the fleet and the
                // machine can do it; elsewhere the one sentence that says
                // why (Checkpoints.offer).
                CheckpointStartSection(
                    offer: checkpointOffer,
                    every: $checkpointEvery,
                    branch: $checkpointBranch,
                    allowPublic: $checkpointPublic
                )

                // ASKED WHERE IT MATTERS. A runner fetches its owner's Claude
                // login when it joins; with none kept it falls back to the
                // runner repository's API key, and with neither it refuses the
                // session. Nothing said so until after the machine had booted.
                //
                // ASKED FOR EVERY NEW MACHINE, one on one of your own machines
                // included: it is handed your sign-in when it joins, as a VM
                // on your hypervisor is, so with none kept its session can't
                // start, and this says so.
                if chosenPlatform != nil, claude == .missing || claude == .needsGitHub {
                    Section {
                        // "May not" for a runner, which can fall back on the
                        // runner repository's API key; "can't" for a machine
                        // from an image, which has nothing to fall back on.
                        // The fallback itself is Set up Claude's to explain.
                        Text(chosenImage != nil
                             ? "Set up Claude first, or this session can't start."
                             : "Set up Claude first, or this session may not start.")
                            .fleetType(.bodySmall)
                            .foregroundStyle(Design.Palette.attention)
                        // Quiet here: Start is this page's one filled button.
                        ClaudeSetup(settings: settings, primary: false) { claude = .kept }
                    } header: {
                        SectionHead("Claude")
                    }
                }

                if !error.isEmpty {
                    Section {
                        Text(error).foregroundStyle(Design.Palette.bad).fleetType(.bodySmall)
                    }
                }
            }
            // The design's page rather than the system's grouped grey: the
            // sheet is part of the same app as the list behind it, which is not
            // what two different greys say.
            .fleetPage()
            .task {
                // Only the machines a start would reach (C-2): not one that is
                // offline, not one that is degraded, and never a pool's own
                // machine, which runs no sessions. A start named at any of them
                // is refused, and a picker that offers a refusal is the bug
                // this replaced. Asked for: "Should the pool's own machine ever
                // run sessions? No". A coordinator too old to say takesSessions
                // leaves it nil, and then healthy is the rule placement used.
                // Loaded here rather than passed in so the sheet works from
                // every place that presents it, App Intents included.
                let fleet = Fleet(settings: settings)
                offeredHosts = ((try? await fleet.fleetHosts()) ?? [])
                    .filter { $0.holder != true && ($0.takesSessions ?? ($0.state == "healthy")) }
                hosts = offeredHosts.map(\.hostId)
                // WHOM THIS PERSON MAY START AS, from the fleet's own list.
                // A failure offers nobody, and the start is their own.
                if asMember == nil, let org = try? await fleet.members(), org.ok != false {
                    let allowed = org.you?.startAs ?? []
                    startAs = (org.members ?? []).filter { allowed.contains($0.id) }
                }
                // A THROW IS NOT AN EMPTY FLEET. Hosts too old to know the verb
                // refuse it by name, and so does a coordinator that has not been
                // updated — treating either as "no profiles" would quietly hide
                // a picker that should exist. Unanswered means no section at all.
                if let found = try? await fleet.profiles() {
                    profiles = found
                    profilesAnswered = true
                }
                // Same rule as profiles: a throw is "cannot tell", not "none",
                // so an old fleet shows no secret picker rather than a wrong one.
                if let found = try? await fleet.secrets() {
                    secrets = found
                    secretsAnswered = true
                }
                // Whether a new machine can be offered: the snapshot names a
                // runner repository for this person. A failure offers none,
                // which is the safe way round for a control that spends money.
                let runnersNow = try? await fleet.runnersNow()
                canStartMachine = runnersNow != nil
                largeRunners = runnersNow?.large == true
                images = (try? await fleet.vmImages()) ?? []
                // WHAT SESSIONS STARTED BY SESSIONS RUN ON, which the grant
                // signs. A fleet older than 26 answers nothing, and Other
                // sessions is not drawn; a failure to ask is cannot tell,
                // and says so in place of the toggle.
                do {
                    spawning = try await fleet.spawning()
                    spawningUnread = false
                } catch {
                    spawning = nil
                    spawningUnread = true
                }
                signs = DeviceSigning(settings: settings).signs
                // WHAT THE FLEET SPEAKS, for whether a checkpoint can be
                // asked for at all. A failure is cannot tell, and then it is
                // not offered (C-5).
                fleetSpeaks = try? await fleet.speaks()
                standby = try? await fleet.vmStandby()
                if canStartMachine || !images.isEmpty { claude = await claudeKept(settings) }
            }
            .navigationTitle("New session")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Label("Cancel", systemImage: "xmark") }
                }
            }
            // START IS THE PAGE'S ONE FILLED BUTTON, under the thumb at the
            // bottom edge as a session's page docks its reply, and always in
            // view however long the form runs. It was a prominent glass
            // button in the toolbar: a second kind of filled button beside
            // the design's, and the only one.
            .safeAreaInset(edge: .bottom, spacing: 0) {
                // Never disabled on account of an empty title or brief.
                // Both are optional and the whole point is that this is
                // answerable without them.
                //
                // No busy state, because there is nothing to be busy for:
                // this closes on tap and the work happens behind it.
                //
                // NOT DRAWN TOWARD A MACHINE THAT DOES NOT RUN THE ENGINE
                // PICKED, which would refuse it, and not pressable for one
                // that cannot be sent as it stands (ownStartable): the Engine
                // row says which, in the sentence under it. As on Android.
                if !asksEngine || ownOffer.notRun == nil {
                    Button { start() } label: { Label("Start", systemImage: "play.fill") }
                        .buttonStyle(.fleetPrimary)
                        .disabled(!settings.configured || !ownStartable)
                        // NOR WHILE CHECKPOINTS ARE ON WITH NO BRANCH TO GO
                        // TO, which their section says in words. Disabling
                        // only ever adds: either one holds the button.
                        .disabled(!checkpointStartable)
                        .padding(.horizontal, Design.Space.groupTight)
                        .padding(.vertical, Design.Space.inside)
                        .background(Design.Palette.bg)
                        // The edge between the form and the button: the list's
                        // hairline, not a card's border.
                        .overlay(alignment: .top) { RowHairline() }
                }
            }
        }
    }

    /// Suggest once the typing stops, not on every keystroke.
    ///
    /// A suggestion that changes under the cursor while somebody is still
    /// writing is worse than none: they stop to read it, lose the sentence, and
    /// the feature has cost them the thing it was meant to save.
    @State private var suggestTask: Task<Void, Never>?
    private func scheduleSuggestion() {
        guard Naming.canSuggest, titleIsUntouched else { return }
        suggestTask?.cancel()
        suggestTask = Task {
            try? await Task.sleep(for: .milliseconds(700))
            guard !Task.isCancelled else { return }
            await suggest()
        }
    }

    /// A title the person has edited is never overwritten. Tracked rather than
    /// compared, because "equal to the last suggestion" is false the moment
    /// they change one character back.
    @State private var titleIsUntouched = true
    @State private var lastSuggested = ""

    /// What a title is suggested from: the brief when there is one, else the
    /// task, which says what the session is about just as well.
    private var suggestionSource: String { brief.trimmingCharacters(in: .whitespaces).isEmpty ? task : brief }

    private func suggest() async {
        let source = suggestionSource
        guard !source.trimmingCharacters(in: .whitespaces).isEmpty else { return }
        suggesting = true
        let suggested = await Naming.suggest(for: source)
        suggesting = false
        // The text may have moved on while the model was thinking. Applying a
        // title for text that is no longer there is worse than applying none.
        guard source == suggestionSource, titleIsUntouched else { return }
        lastSuggested = suggested
        title = suggested
    }


    /// Hand it up and close. Nobody waits.
    ///
    /// This used to await the whole start — a container, a fresh volume,
    /// credentials and the Remote Control check, up to a minute — with the
    /// sheet open the entire time. Two attempts at fixing that were wrong in
    /// the same direction: a greyed-out button that read as a hang, then a
    /// spinner that explained the wait. EXPLAINING A WAIT IS STILL A WAIT.
    ///
    /// Nobody needs to be present for it, so the request goes up to the view
    /// that outlives this sheet, and the answer comes back as a notification.
    private func start() {
        var finalTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        if let prefix = kind?.titlePrefix, !prefix.isEmpty, !finalTitle.isEmpty {
            finalTitle = "\(prefix): \(finalTitle)"
        }
        let trimmedBrief = brief.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedTask = task.trimmingCharacters(in: .whitespacesAndNewlines)
        // A member's session is never sent to a new machine.
        let platform = chosenMember.isEmpty ? chosenPlatform : nil
        onStart(StartRequest(
            title: finalTitle.isEmpty ? nil : finalTitle,
            brief: trimmedBrief.isEmpty ? nil : trimmedBrief,
            // NO MODE FOR THE BOX DEFAULT, so the box's own setting decides,
            // and never a bypass the box would refuse.
            mode: modeSent,
            host: host.isEmpty || platform != nil ? nil : host,
            profile: profile.isEmpty || platform != nil || !trimmedTask.isEmpty ? nil : profile,
            task: trimmedTask.isEmpty ? nil : trimmedTask,
            secret: secret.isEmpty || platform != nil ? nil : secret,
            platform: platform,
            minutes: platform == nil ? nil : machineMinutes,
            runnerImage: platform == nil || runnerImage.isEmpty ? nil : runnerImage,
            template: chosenImage?.template,
            imageLabel: chosenImage.map { $0.sandboxLabel ?? $0.label },
            // A LAB rides in `network`: the first free one of the kind asked.
            network: chosenImage == nil ? nil
                : !vmLab.isEmpty ? chosenImage?.freeLab(open: vmLab == "open")?.id
                : vmNetwork.isEmpty ? nil : vmNetwork,
            group: chosenImage == nil || vmGroup.isEmpty || !vmLab.isEmpty ? nil : vmGroup,
            member: chosenMember.isEmpty ? nil : chosenMember,
            // LEAVE TO START SESSIONS, only while it is offered and on: a
            // new tree, the limits chosen, the mode this session runs in when
            // bypassing was picked, else prompts on, and the fleet's setting
            // as it was read, which the grant signs.
            spawn: spawnOn && signs && spawnOffer == .drawn && platform == nil
                ? spawning.map { read in
                    SessionTrees.Ask(tree: SessionTrees.newTree(), perDay: spawnPerDay, days: spawnDays,
                                     mode: modeSent == "dangerous" ? "dangerous" : "safe",
                                     member: chosenMember.isEmpty ? nil : chosenMember, engines: read.engines ?? "")
                }
                : nil,
            // CHECKPOINTS, only while the section is drawn and on.
            checkpoint: checkpointSent,
            // YOUR OWN SESSION'S ENGINE, and only when the row was asked:
            // never with a member and never toward a new machine.
            engines: asksEngine ? OwnEngine.line(engine: ownEngineSent, model: ownModel) : nil
        ))
        dismiss()
    }
}
