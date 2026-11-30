import SwiftUI

/// Whether this person's Claude login is kept for their runners and the boxes
/// they approve: the vault's Claude row, which is what a runner fetches when it
/// joins (src/fleet/minter/claude.js).
///
/// FOUR ANSWERS, NOT TWO. "Not kept" is only said when the vault answered and
/// had no Claude row in it. Without this phone's GitHub sign-in the vault
/// cannot be asked at all, which is a step to take rather than a fact about the
/// login; and a vault that did not answer is cannot tell, which draws nothing.
enum ClaudeKept: Equatable {
    case kept, missing, needsGitHub, cannotTell
}

@MainActor
func claudeKept(_ settings: Settings) async -> ClaudeKept {
    guard settings.configured else { return .cannotTell }
    guard PhoneGitHub(settings: settings).signedIn else { return .needsGitHub }
    guard let contents = try? await PhoneVault(settings: settings).list(Fleet(settings: settings)) else { return .cannotTell }
    return contents.items.contains { $0.name == "claude" } ? .kept : .missing
}

/// Keep a Claude login for your runners, in the order it has to happen: this
/// phone's GitHub sign-in first, because the minter keeps the login under that
/// account, then the token.
///
/// WRITTEN BECAUSE NOTHING ASKED. A person signed in, started a machine from
/// New session, and the runner joined with no Claude login and refused the
/// session it was started for. The only place to keep one was a field four
/// screens deep under Credentials. This is that field, offered where it is
/// needed: on Sessions after sign-in, and in New session when a new machine is
/// chosen. The same view in both, so the words cannot drift apart.
///
/// Rows for a Form section; the caller supplies the section.
///
/// FOR A MEMBER, when one is given (docs/members.md): the same rows, kept in
/// that member's vault by one of its custodians and never in this person's
/// own. The sentences name the member, because "my Claude login" over
/// somebody else's vault would be a claim about the wrong one.
struct ClaudeSetup: View {
    let settings: Settings
    /// The member whose vault this keeps it in, or nil for this person's own.
    var member: Fleet.Member? = nil
    /// Whether the step that moves this forward is the page's one filled
    /// button. False where the page already has one, as New session does
    /// with Start: two filled buttons is a page that has not said which it
    /// means.
    var primary = true
    /// Told once the minter has kept it, so the place showing this can stop.
    var onKept: () -> Void = {}

    @State private var draft = ""
    @State private var busy = false
    @State private var result = ""
    @State private var failed = false
    /// Machines that could run `claude setup-token` for this person, by name.
    /// Empty until asked and on a fleet with none connected, which leaves only
    /// the paste field: nothing is offered that could not happen.
    @State private var machines: [String] = []
    @State private var machine = ""
    /// The sign-in page the chosen machine started, once it has.
    @State private var page: URL?
    @State private var pageHost = ""
    @State private var code = ""
    @Environment(\.openURL) private var openURL

    private var phone: PhoneGitHub { PhoneGitHub(settings: settings) }

    /// The save button's words: whose login it is. The same on Android.
    private var saveLabel: String {
        member.map { "Save \($0.name)'s Claude login" } ?? "Save my Claude login"
    }

    var body: some View {
        if !phone.signedIn {
            Text("Sign in to GitHub first.")
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
            PhoneGitHubSignIn(settings: settings)
        } else {
            Text(member.map { "Sessions started as \($0.name) run on the Claude sign-in saved here. Add it once." }
                 ?? "Sessions run on your Claude subscription. Add it once.")
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
                .task { await loadMachines() }
            if let page {
                // A MACHINE IS MAKING IT. The page opened by itself; the link
                // is for coming back to it. Numbered, because the person
                // leaves the app in the middle and has to know what they are
                // coming back to do.
                Link("1. Open the sign-in page", destination: page)
                Text("2. Sign in to Claude, copy the code the page shows, and paste it here.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                SecureField("Code from the sign-in page", text: $code)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .fleetField()
                step(Button(busy ? "Saving…" : member == nil ? "3. Save my Claude login" : "3. \(saveLabel)") { Task { await keepFromMachine() } }
                    .disabled(busy || code.isBlank), forward: true)
                Button("Cancel", role: .cancel) {
                    self.page = nil
                    code = ""
                }
                .buttonStyle(.fleetQuiet)
            } else {
                // WRITTEN BECAUSE IT WAS ASKED FOR: "If a host is available why
                // not offer to run it, return the link, open the page, capture
                // the token?" The field below wanted the output of a command run
                // on a computer, from somebody holding a phone.
                if !machines.isEmpty {
                    if machines.count > 1 {
                        Picker("Machine", selection: $machine) {
                            ForEach(machines, id: \.self) { Text($0).tag($0) }
                        }
                    }
                    // WITH A MACHINE, MAKING IT THERE IS THE WAY FORWARD; the
                    // token below is the other way, and quieter.
                    step(Button(busy ? "Starting…" : "Make it on \(machine)") { Task { await startOnMachine() } }
                        .disabled(busy || machine.isEmpty), forward: true)
                    Text("Works with Remote Control. \(machine) keeps no copy.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
                // THE LIMIT IS SAID ONCE. With a machine offered, the line
                // above says which kind works with Remote Control, so this one
                // does not say it again; with none, this is the only path and
                // the only place to say it.
                Text(machines.isEmpty
                     ? "Paste a token from claude setup-token. It cannot open Remote Control."
                     : "Or paste a token from claude setup-token.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                SecureField("Token from claude setup-token", text: $draft)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .fleetField()
                step(Button(busy ? "Saving…" : saveLabel) {
                    Task {
                        busy = true
                        defer { busy = false }
                        do {
                            if let member {
                                result = try await PhoneVault(settings: settings)
                                    .keepClaude(Fleet(settings: settings), token: draft, signIn: nil, for: member.id)
                            } else {
                                result = try await phone.depositClaudeLogin(Fleet(settings: settings), claudeToken: draft)
                            }
                            failed = false
                            draft = ""
                            onKept()
                        } catch {
                            result = error.localizedDescription
                            failed = true
                        }
                    }
                }
                .disabled(busy || draft.isBlank), forward: machines.isEmpty)
            }
        }
        if !result.isBlank {
            Text(result)
                .fleetType(.label)
                .foregroundStyle(failed ? Design.Palette.bad : Design.Palette.ink)
        }
    }

    /// The machines that could make it: every connected one. Nil from the
    /// fleet leaves the list empty, which offers nothing rather than guessing.
    /// A button in the design's style: the page's one filled button when it
    /// is the step forward and this view may have it, quiet otherwise.
    @ViewBuilder private func step<B: View>(_ button: B, forward: Bool) -> some View {
        if forward && primary {
            button.buttonStyle(.fleetPrimary)
        } else {
            button.buttonStyle(.fleetQuiet)
        }
    }

    @MainActor
    private func loadMachines() async {
        guard machines.isEmpty, let hosts = try? await Fleet(settings: settings).fleetHosts() else { return }
        machines = hosts.filter { ($0.state ?? "") != "offline" }.map(\.hostId).sorted()
        if machine.isEmpty { machine = machines.first ?? "" }
    }

    @MainActor
    private func startOnMachine() async {
        busy = true
        defer { busy = false }
        result = ""
        do {
            let reply = try await Fleet(settings: settings).setupToken(host: machine, kind: "login")
            guard reply.ok != false, let raw = reply.url, let url = URL(string: raw) else {
                result = reply.text ?? "\(machine) did not start a sign-in."
                failed = true
                return
            }
            page = url
            pageHost = machine
            code = ""
            openURL(url)
        } catch {
            result = error.localizedDescription
            failed = true
        }
    }

    @MainActor
    private func keepFromMachine() async {
        busy = true
        defer { busy = false }
        let sending = code.trimmingCharacters(in: .whitespacesAndNewlines)
        code = ""
        do {
            result = try await phone.keepFromMachine(Fleet(settings: settings), host: pageHost, code: sending, for: member?.id)
            failed = false
            page = nil
            onKept()
        } catch {
            result = error.localizedDescription
            failed = true
        }
    }
}

/// The same steps as a page of their own, for the card on Sessions.
struct ClaudeSetupView: View {
    let settings: Settings
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Form {
            Section {
                ClaudeSetup(settings: settings) { dismiss() }
            } header: {
                SectionHead("Claude for your sessions")
            }
        }
        .fleetPage()
        .navigationTitle("Set up Claude")
        .navigationBarTitleDisplayMode(.inline)
    }
}

/// The onboarding ask, on Sessions, until the login is kept or put off.
///
/// FleetView draws it only when the answer is known to be "not yet": the vault
/// said no Claude row, or there is no GitHub sign-in to ask it with. Cannot
/// tell draws nothing (C-5). "Not now" is remembered on this phone, because a
/// card that cannot be put away is a card people learn not to read.
struct ClaudeSetupCard: View {
    let settings: Settings
    let putOff: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            Text("Finish setting up")
                .fleetType(.bodyStrong)
                .foregroundStyle(Design.Palette.ink)
            Text("Add your Claude account so sessions can start.")
                .fleetType(.bodySmall)
                .foregroundStyle(Design.Palette.inkDim)
            HStack(spacing: Design.Space.groupTight) {
                NavigationLink("Set up Claude") { ClaudeSetupView(settings: settings) }
                Button("Not now", action: putOff)
                    .foregroundStyle(Design.Palette.inkDim)
            }
            .fleetType(.bodySmall)
            .buttonStyle(.borderless)
            .frame(minHeight: 44)
        }
        .fleetCard(radius: Design.Radius.cardSmall)
    }
}
