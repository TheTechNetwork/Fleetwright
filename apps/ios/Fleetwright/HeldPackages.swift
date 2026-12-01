import SwiftUI

/// PACKAGES A PLAIN UPGRADE KEEPS BACK, said and offered on a machine's page.
///
/// WHAT WAS SEEN. A Raspberry Pi showed "1 package can be upgraded" and
/// Apply system upgrade never installed it. The count is apt's list of what
/// is upgradable, which includes what apt keeps back; the apply is
/// `apt-get upgrade`, which never installs a package whose new version needs
/// another package added or removed. So the page claimed an update its own
/// button could never apply (C-5).
///
/// THE NORMAL UPGRADE STAYS EXACTLY AS IT WAS. After a Check the host also
/// names what it holds back (`waiting.system.held`) and what upgrading those
/// would install, upgrade and remove (`heldPlan`). The page says which are
/// held, and offers the upgrade only behind a confirmation that lists the
/// plan. Saying yes sends the plan's id and nothing else; the host
/// recomputes the plan and runs it only if it is still that one, and if it
/// is not, it refuses with the plan as it is now and the person is asked
/// again with that.
///
/// THE SAME WORDS AS ANDROID, every one of them, from the feature's spec.
enum HeldWords {
    /// Under the system updates, when the host named any. Names joined with
    /// commas, and "it" or "them" by how many.
    static func line(_ names: [String]) -> String {
        let one = names.count == 1
        return "Held back: \(names.joined(separator: ", ")). Apply system upgrade leaves \(one ? "it" : "them"), "
            + "because upgrading \(one ? "it" : "them") adds or removes other packages."
    }
    static let button = "Upgrade held packages…"
    static let title = "Upgrade held packages?"
    static let upgrades = "Upgrades"
    static let installs = "Installs"
    static let removes = "Removes"
    static let confirm = "Upgrade"
    static let cancel = "Cancel"

    /// One upgrade as a row: `name from → to`, `name → to` when the plan
    /// names no version it has, and the name alone when it names neither.
    static func upgradeLine(_ p: Fleet.HostHealth.HeldPackage) -> String {
        let name = p.name ?? ""
        let from = p.from ?? ""
        let to = p.to ?? ""
        if to.isEmpty { return name }
        return from.isEmpty ? "\(name) → \(to)" : "\(name) \(from) → \(to)"
    }

    /// The names the line says, or nil when there is nothing to say: `held`
    /// nil is cannot tell and empty is none held, and neither is a line.
    static func held(_ held: [Fleet.HostHealth.HeldPackage]?) -> [String]? {
        let names = (held ?? []).compactMap(\.name).filter { !$0.isEmpty }
        return names.isEmpty ? nil : names
    }
}

/// One asking of the confirmation: the plan it shows, and the machine's
/// sentence when it is asking again. `id` stays the same while the page is
/// open, so a refusal that brings a new plan changes the page in place
/// rather than closing it and opening another.
struct HeldAsk: Identifiable {
    let id: UUID
    let plan: Fleet.HostHealth.HeldPlan
    let note: String?
}

/// The confirmation: the plan, by what each package does, and one button
/// that does it.
///
/// A PAGE AND NOT AN ALERT, because it is up to three lists and an alert is
/// for a sentence (docs/design-system.md §4). Sections only for what the
/// plan holds, in the order a person weighs them: what moves, what arrives,
/// what goes. UPGRADE IS DESTRUCTIVE WHEN ANYTHING IS REMOVED, and then it is
/// the quiet button in `bad` rather than the filled one: a removal is the
/// part of this that cannot be taken back by asking again.
///
/// IT STAYS OPEN WHILE THE MACHINE ANSWERS, with Upgrade unavailable, so a
/// refusal that brings a new plan lands on the page that asked: `note` is
/// then the machine's own sentence, first and in the attention tone, above
/// the plan it is now asking about, and the change crossfades in place
/// (MOTION 2). Every other answer closes it, and the page below shows it.
struct HeldUpgradeConfirm: View {
    let plan: Fleet.HostHealth.HeldPlan
    let note: String?
    /// True while the machine has the request: Upgrade cannot be pressed
    /// twice for one plan.
    let sending: Bool
    let upgrade: () -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                if let note, !note.isBlank {
                    Section {
                        Text(note)
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.attention)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
                    }
                }
                if let upgrades = plan.upgrade, !upgrades.isEmpty {
                    Section {
                        ForEach(upgrades, id: \.self) { p in
                            Text(HeldWords.upgradeLine(p))
                                .fleetType(.body)
                                .foregroundStyle(Design.Palette.ink)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    } header: {
                        SectionHead(HeldWords.upgrades)
                    }
                }
                if let installs = plan.install, !installs.isEmpty {
                    Section {
                        ForEach(installs, id: \.self) { p in
                            Text(p.name ?? "").fleetType(.body).foregroundStyle(Design.Palette.ink)
                        }
                    } header: {
                        SectionHead(HeldWords.installs)
                    }
                }
                if let removes = plan.remove, !removes.isEmpty {
                    Section {
                        ForEach(removes, id: \.self) { p in
                            Text(p.name ?? "").fleetType(.body).foregroundStyle(Design.Palette.ink)
                        }
                    } header: {
                        SectionHead(HeldWords.removes)
                    }
                }
                Section {
                    if plan.removes {
                        Button(HeldWords.confirm, role: .destructive) { upgrade() }
                            .buttonStyle(.fleetQuiet)
                            .disabled(sending)
                    } else {
                        Button(HeldWords.confirm) { upgrade() }
                            .buttonStyle(.fleetPrimary)
                            .disabled(sending)
                    }
                }
            }
            .fleetPage()
            .animation(Design.Motion.change, value: plan)
            .animation(Design.Motion.change, value: note)
            .navigationTitle(HeldWords.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button { dismiss() } label: { Label(HeldWords.cancel, systemImage: "xmark") }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
