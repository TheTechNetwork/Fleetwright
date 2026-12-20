import SwiftUI

/// Checkpoint commits (protocol 35, docs/checkpoints.md): the words, the
/// rules and the one section a person meets them in, in one file because
/// three screens say them. New session's Checkpoints section, the line on a
/// session's page, and the sentence where a machine is ended. Android says
/// every one of these in Checkpoints.kt, test/checkpoint-in-apps.test.js
/// holds the two to the same words and to src/fleet/protocol/checkpoint.js,
/// and both run test/fixtures/parity/checkpoint-line.json.
///
/// WHAT IT IS. A session started with a checkpoint has its git checkout
/// committed and pushed to a branch of its own on an interval, by the
/// machine it runs on, and once more when it is stopped. It is how work on a
/// machine that ends is not lost with it.
///
/// WHAT THE PHONE SIGNS. Three parameters of the start, with the rest of it:
/// the branch, the minutes between checkpoints, and whether a public
/// repository is allowed. Signed, so neither the fleet nor the session can
/// turn any of them on afterwards.
///
/// DRAWN ONLY WHERE IT CAN DO SOMETHING (C-2), and never on a guess (C-5).
/// The section is offered on a fleet that speaks 35, toward a machine that
/// says it can push checkpoints, or a new machine that will be given a
/// repository token. Anywhere else one sentence says why not, or, on a fleet
/// too old to carry the setting, nothing is drawn: it would start the
/// session and drop the setting. A machine that has not said is "has not
/// said", never "cannot".
enum Checkpoints {
    /// The protocol the fleet and a machine must speak (`CHECKPOINT_PROTOCOL`).
    static let since = 35
    /// The minutes between checkpoints, as offered, and the one chosen first
    /// (inside `CHECKPOINT_MINUTES`, whose default is the same).
    static let everyChoices = [5, 15, 30, 60]
    static let everyDefault = 15
    /// The longest a branch name may be (`CHECKPOINT_BRANCH_MAX`).
    static let branchMax = 100
    /// The names no checkpoint goes to, whatever the repository calls its
    /// default branch (`CHECKPOINT_BRANCH_RE`). The machine refuses the
    /// default branch itself when it pushes, since only GitHub knows it.
    static let taken = ["main", "master", "head", "gh-pages"]

    // MARK: The words (the same on Android)

    static let heading = "Checkpoints"
    static let pickerLabel = "Checkpoint"
    static let off = "Off"
    static func every(_ minutes: Int) -> String { minutes == 60 ? "Every hour" : "Every \(minutes) minutes" }
    static let branchLabel = "Branch"
    /// The field's example, shown while it is empty. Never sent.
    static let branchExample = "cloud-work"
    /// What turning it on does, under the section.
    static let what = "Commits what changed in the session’s checkout and pushes it to this branch on GitHub, and once more when the session is stopped. Never to main or the repository’s default branch. Files that look like credentials are left out."
    /// Why Start is held back: no branch yet, or one of the names never used.
    static let nameOne = "Name a branch of its own. Not main, master or gh-pages."
    /// And for a name git or GitHub would not take.
    static let notAName = "That is not a branch name a checkpoint can use. Use letters, digits, dots, dashes, underscores and slashes, starting with a letter or digit."
    /// The switch, and what each position means.
    static let publicToggle = "Allow a public repository"
    static let publicOff = "A public repository is refused, and nothing is pushed to one."
    static let publicOn = "Anyone can read what is pushed to a public repository."

    /// Why the section is not offered. One at most is said.
    static func cannot(_ machine: String, why: String?) -> String {
        switch why {
        case "no-git": return "\(machine) has no git installed, so it cannot push checkpoints."
        case "windows": return "\(machine) is a Windows machine, which is given no repository tokens yet, so it cannot push checkpoints."
        default: return "\(machine) cannot push checkpoints."
        }
    }
    static func tooOld(_ machine: String) -> String {
        "\(machine) is too old to push checkpoints. Update fleetwright on it."
    }
    static func notSaid(_ machine: String) -> String {
        "\(machine) has not said whether it can push checkpoints."
    }
    static let noMachine = "No machine this could land on can push checkpoints."
    static let newWindows = "A new Windows machine is given no repository tokens yet, so it cannot push checkpoints."

    /// Where a machine is ended while a session on it has checkpoints.
    static let endingLoses = "Work since a session’s last checkpoint may be lost when this machine ends. Stop the session first to push one more."

    // MARK: The branch

    /// What is wrong with a branch as typed, or nil for one a checkpoint can
    /// use. The same rule as `CHECKPOINT_BRANCH_RE`, written out, so a name
    /// the fleet would refuse holds Start back here with the reason beside
    /// the field, and the table both phones run says they agree with it.
    static func branchProblem(_ typed: String) -> String? {
        let branch = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        if branch.isEmpty { return nameOne }
        let lower = branch.lowercased()
        if taken.contains(lower) { return nameOne }
        let allowed = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._/-")
        guard branch.count <= branchMax,
              branch.allSatisfy({ allowed.contains($0) }),
              let first = branch.first, first != ".", first != "_", first != "/", first != "-",
              !lower.hasPrefix("refs/"),
              !branch.contains(".."), !branch.contains("//"), !branch.contains("/."),
              !lower.contains(".lock/"), !lower.hasSuffix(".lock"),
              !branch.hasSuffix("/"), !branch.hasSuffix(".")
        else { return notAName }
        return nil
    }

    // MARK: What New session offers

    /// Whether New session draws the section, the one sentence that says why
    /// it does not, or nothing.
    enum Offer: Equatable {
        case drawn
        case says(String)
        case nothing
    }

    /// What a machine said that the rule reads, and nothing else of it, so
    /// the table both phones run can state a machine in four words.
    struct Machine: Equatable {
        let hostId: String
        /// True can, false cannot, nil has not said.
        var checkpoints: Bool? = nil
        /// Why it cannot, as the machine's word: `no-git` or `windows`.
        var why: String? = nil
        /// The protocol it speaks, or nil when it has not said.
        var speaks: Int? = nil

        init(hostId: String, checkpoints: Bool? = nil, why: String? = nil, speaks: Int? = nil) {
            self.hostId = hostId
            self.checkpoints = checkpoints
            self.why = why
            self.speaks = speaks
        }

        init(_ host: Fleet.FleetHost) {
            self.init(hostId: host.hostId, checkpoints: host.health?.checkpoints, why: host.health?.checkpointsWhy,
                      speaks: host.health?.`protocol`)
        }
    }

    /// The rule, from what the fleet and the machines said.
    ///
    /// - fleetSpeaks: the protocol the fleet says it speaks, or nil when it
    ///   did not say. Below 35 it would take the start and drop the setting,
    ///   so nothing is offered and nothing is said of it.
    /// - newPlatform: the operating system of a machine that does not exist
    ///   yet, or nil. It has said nothing; what is known is that a Windows
    ///   runner is given no repository token.
    /// - chosen: the machine picked under Where, or nil while the fleet picks.
    /// - reachable: the machines it could land on.
    static func offer(fleetSpeaks: Int?, newPlatform: String?, chosen: Machine?, reachable: [Machine]) -> Offer {
        guard let fleetSpeaks, fleetSpeaks >= since else { return .nothing }
        if let newPlatform { return newPlatform == "windows" ? .says(newWindows) : .drawn }
        if let chosen {
            if chosen.checkpoints == true { return .drawn }
            if chosen.checkpoints == false { return .says(cannot(chosen.hostId, why: chosen.why)) }
            if let spoke = chosen.speaks, spoke < since { return .says(tooOld(chosen.hostId)) }
            return .says(notSaid(chosen.hostId))
        }
        if reachable.contains(where: { $0.checkpoints == true }) { return .drawn }
        return reachable.isEmpty ? .nothing : .says(noMachine)
    }

    /// What New session asked for, handed up with the start and signed when
    /// it is sent (Fleet.start), or carried beside a new machine and signed
    /// into the grant for the start it becomes (Fleet.heldStartKeys).
    struct Ask: Hashable {
        let branch: String
        let every: Int
        let allowPublic: Bool

        /// The three parameters as a start carries them. The interval always
        /// travels, so what was chosen is what is signed, and the switch only
        /// when it is on: absent is no.
        var params: [String: String] {
            var out = ["checkpointBranch": branch, "checkpointEvery": String(every)]
            if allowPublic { out["checkpointPublic"] = "yes" }
            return out
        }
    }

    /// The parameter a start sends as a number (`checkpointEvery` is an int).
    static let numeric: Set<String> = ["checkpointEvery"]

    // MARK: A session's page

    /// What a session's machine said of its checkpoints, as the fleet passes
    /// it on (`checkpointSession`).
    struct Said: Equatable {
        var branch: String?
        var every: Int?
        var allowPublic: Bool?
        var repo: String?
        /// When the machine last tried, in epoch milliseconds, and how it
        /// went: true pushed or nothing to push, false refused or failed, nil
        /// still waiting for a checkout.
        var at: Double?
        var ok: Bool?
        /// When a checkpoint last landed, and the commit it was.
        var pushedAt: Double?
        var commit: String?
        /// The machine's own sentence about its last try.
        var text: String?
    }

    /// How long ago, in whole units and plain words: the same on both phones
    /// whatever the phone's language is set to, so the table can hold them
    /// to it. A time ahead of this phone's clock is "just now".
    static func ago(_ then: Double, now: Double) -> String {
        let minutes = Int(max(0, now - then) / 60_000)
        if minutes < 1 { return "just now" }
        if minutes < 60 { return minutes == 1 ? "1 minute ago" : "\(minutes) minutes ago" }
        let hours = minutes / 60
        if hours < 48 { return hours == 1 ? "1 hour ago" : "\(hours) hours ago" }
        return "\(hours / 24) days ago"
    }

    /// The line on a session's page, or nil for a session with no
    /// checkpoints, which is not "none pushed" and draws nothing.
    ///
    /// NEVER A PUSH IT DOES NOT KNOW OF (C-5): "pushed" is said only with the
    /// time and the commit the machine recorded; a try that failed is said
    /// in the machine's own sentence, with the last one that landed after
    /// it; and before any, "Nothing pushed yet".
    static func line(_ s: Said, now: Double) -> String? {
        guard let branch = s.branch, !branch.isEmpty else { return nil }
        let open = s.allowPublic == true ? " A public repository is allowed." : ""
        let lastPushed = s.pushedAt.map { " Last pushed \(ago($0, now: now))." } ?? ""
        if s.at != nil, s.ok == false {
            let why = s.text.flatMap { $0.isEmpty ? nil : $0 } ?? "The machine did not say why."
            return "Checkpoint not pushed: \(why)\(lastPushed)\(open)"
        }
        if let pushedAt = s.pushedAt, let commit = s.commit, commit.count >= 7 {
            let place = s.repo.flatMap { $0.isEmpty ? nil : " in \($0)" } ?? ""
            return "Checkpoint pushed \(ago(pushedAt, now: now)) to \(branch)\(place) (\(commit.prefix(7))).\(open)"
        }
        // STILL WAITING, in the machine's words: no checkout to push yet.
        if s.at != nil, s.ok == nil, let text = s.text, !text.isEmpty { return "\(text)\(open)" }
        return "Checkpoints to \(branch) every \(s.every ?? everyDefault) minutes. Nothing pushed yet.\(open)"
    }
}

// MARK: - New session

/// New session's Checkpoints section, after Other sessions: how often, the
/// branch, and whether a public repository is allowed; or the one sentence
/// that says why it is not offered. StartSheet decides the offer and holds
/// the choices, so the start it hands up carries them.
struct CheckpointStartSection: View {
    let offer: Checkpoints.Offer
    /// Minutes between checkpoints; 0 is off.
    @Binding var every: Int
    @Binding var branch: String
    @Binding var allowPublic: Bool
    /// Whether the Branch field has the keyboard: set by a tap anywhere in
    /// its row, so the row and not the line of text is what a finger hits.
    @FocusState private var typingBranch: Bool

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
                SectionHead(Checkpoints.heading)
            }
        case .drawn:
            Section {
                Picker(Checkpoints.pickerLabel, selection: $every) {
                    Text(Checkpoints.off).tag(0)
                    ForEach(Checkpoints.everyChoices, id: \.self) { n in Text(Checkpoints.every(n)).tag(n) }
                }
                if every > 0 {
                    // A VISIBLE LABEL, not a placeholder standing in for one:
                    // the example goes when typing starts, the word stays.
                    //
                    // THE FIELD IS 44PT TO A FINGER, AS ITS NEIGHBOURS ARE. A
                    // text field is as tall as its one line of text, 22pt at
                    // the default size, and a row does not pass a tap on to
                    // the field in it: `.frame(minHeight: 44)` on the row made
                    // the row tall and left the thing a person has to hit at
                    // 22. So the field wears the app's own field ground
                    // (`fleetField`, 44pt, as Repository and Kind of work do),
                    // a tap anywhere in the row puts the cursor in it, and
                    // VoiceOver is given the row as the one element, named
                    // Branch, that it types into.
                    LabeledContent(Checkpoints.branchLabel) {
                        TextField(Checkpoints.branchExample, text: $branch)
                            .multilineTextAlignment(.trailing)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.asciiCapable)
                            .focused($typingBranch)
                            .fleetField()
                    }
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                    .onTapGesture { typingBranch = true }
                    .accessibilityElement(children: .combine)
                    .accessibilityLabel(Checkpoints.branchLabel)
                    .accessibilityAction { typingBranch = true }
                    Toggle(Checkpoints.publicToggle, isOn: $allowPublic)
                        .tint(Design.Palette.accent)
                        .frame(minHeight: 44)
                }
            } header: {
                SectionHead(Checkpoints.heading)
            } footer: {
                if every > 0 {
                    VStack(alignment: .leading, spacing: Design.Space.hair) {
                        // WHAT HOLDS START BACK, in the attention tone and in
                        // words, first because it is what to do next.
                        if let problem = Checkpoints.branchProblem(branch) {
                            Text(problem).foregroundStyle(Design.Palette.attention)
                        }
                        Text(Checkpoints.what)
                        Text(allowPublic ? Checkpoints.publicOn : Checkpoints.publicOff)
                    }
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
            // A CHANGE OF STATE MOVES: the field and the switch arriving
            // with the choice, and the sentence under the switch changing.
            .animation(Design.Motion.change, value: every > 0)
            .animation(Design.Motion.change, value: allowPublic)
        }
    }
}
