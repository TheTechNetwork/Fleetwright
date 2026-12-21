import SwiftUI

/// Ending one of your runners before its minutes run out, on its own page.
///
/// A runner is a GitHub Actions job that joined the fleet and waits out its
/// minutes. Somebody who started one they turned out not to need paid for it
/// until the timer ended; this cancels the run, with the same GitHub sign-in
/// that started it (Fleet.endRunner says which of the two ways, and why in
/// that order). EndRunner.kt is the same on Android, word for word, which
/// test/end-runner-in-apps.test.js holds them to.
///
/// OFFERED ONLY WHERE IT WOULD BE TAKEN (C-2): a runner (`gha-`, enrolled as
/// temporary), still enrolled, and this person's own. A machine from a
/// hypervisor ends from its pool page, and a permanent one is removed, not
/// ended; neither is offered this.
///
/// ASKED IS NOT ENDED (C-5). The answer says GitHub was asked and when the
/// machine goes, and the row is not taken off Machines here: the fleet drops
/// it when the runner leaves.
enum EndRunnerWords {
    static let button = "End it now"
    static let working = "Ending…"
    static func spoken(_ host: String) -> String { "End \(host) now" }
    static func spokenWorking(_ host: String) -> String { "Ending \(host)" }
    static func title(_ host: String) -> String { "End \(host) now?" }
    /// What is lost, said before it is: the confirmation's whole job.
    static let loss = "The machine is destroyed, every session on it ends, and anything on it you have not collected is lost."
    static let asked = "Asked GitHub to cancel this machine. It goes within about a minute, then leaves Machines."
    static let notRunning = "GitHub says this machine's run is no longer running. It leaves Machines once the fleet sees it go."
    static let refused = "Your fleet would not end this machine."
    static let noRun = "Your fleet did not name a run on GitHub, so nothing was cancelled."

    /// owner/repo, in the shape the coordinator keeps one (intents.js REPO_RE).
    static func isRepo(_ s: String) -> Bool {
        s.range(of: "^[A-Za-z0-9][A-Za-z0-9-]{0,38}/(?!\\.{1,2}$)[A-Za-z0-9._-]{1,100}$", options: .regularExpression) != nil
    }

    /// A GitHub Actions run id: digits and nothing else.
    static func isRun(_ s: String) -> Bool {
        s.range(of: "^[0-9]{1,20}$", options: .regularExpression) != nil
    }

    /// Whether this page offers End it now: a runner, enrolled and not
    /// revoked, whose owner is the person signed in. The coordinator names
    /// the owner to a member only for their own, and to an admin for every
    /// one, so it is compared, never taken as present-means-mine.
    static func offered(_ host: Fleet.Host?, hostId: String, signedInAs: String) -> Bool {
        guard let host, host.hostId == hostId, hostId.hasPrefix("gha-"),
              host.ephemeral == true, !host.isRevoked,
              let owner = host.owner?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !owner.isEmpty
        else { return false }
        return owner == signedInAs.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
}

/// The control, its question, and the answer under it. It owns its own busy
/// flag, so a second press cannot send a second cancel while one is out.
struct EndRunnerControl: View {
    let settings: Settings
    let hostId: String
    @State private var asking = false
    @State private var busy = false
    @State private var message = ""
    @State private var failed = false
    /// Whether a session on this machine pushes checkpoints, from the fleet's
    /// own list. False until it answers and when it cannot be read, and then
    /// the question says what it always did.
    @State private var checkpointing = false

    /// The answer arriving under the button is a change of state, so it
    /// moves, as a crossfade with no travel: the one animation Reduce Motion
    /// keeps (docs/design-system.md, Motion). The same as Android.
    private let arrival = Design.Motion.change

    var body: some View {
        Button(busy ? EndRunnerWords.working : EndRunnerWords.button, role: .destructive) { asking = true }
            .disabled(busy)
            .frame(minHeight: 44)
            .accessibilityLabel(busy ? EndRunnerWords.spokenWorking(hostId) : EndRunnerWords.spoken(hostId))
            .confirmationDialog(EndRunnerWords.title(hostId), isPresented: $asking, titleVisibility: .visible) {
                Button(EndRunnerWords.button, role: .destructive) { Task { await end() } }
            } message: {
                // WITH A SESSION THAT PUSHES CHECKPOINTS HERE, what ending
                // the machine costs it, and the one thing that saves it.
                Text(checkpointing ? "\(EndRunnerWords.loss) \(Checkpoints.endingLoses)" : EndRunnerWords.loss)
            }
            .task {
                let sessions = (try? await Fleet(settings: settings).list())?.sessions ?? []
                checkpointing = sessions.contains { $0.hostId == hostId && !($0.checkpointBranch ?? "").isEmpty }
            }
        if !message.isBlank {
            Text(message)
                .fleetType(.label)
                .foregroundStyle(failed ? Design.Palette.bad : Design.Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .transition(.opacity)
        }
    }

    /// Ask, and say what came back: the fleet's or GitHub's sentence, and
    /// this file's only where neither gave one.
    @MainActor
    private func end() async {
        busy = true
        defer { busy = false }
        withAnimation(arrival) { message = "" }
        var ok = false
        var said = ""
        do {
            let reply = try await Fleet(settings: settings).endRunner(hostId)
            ok = reply.ok == true
            said = reply.text.flatMap { $0.isBlank ? nil : $0 } ?? (ok ? EndRunnerWords.asked : EndRunnerWords.refused)
        } catch {
            said = error.localizedDescription
        }
        withAnimation(arrival) {
            failed = !ok
            message = said
        }
    }
}
