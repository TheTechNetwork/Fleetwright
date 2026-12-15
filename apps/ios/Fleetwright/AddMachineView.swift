import SwiftUI

/// Adding a machine, by the three routes there are.
///
/// It was one section holding five controls (the pin, the runner repository,
/// this phone's GitHub sign-in with the vault inside it, a standalone
/// temporary machine, runner tokens), drawn above the machine list on the
/// screen people open when something is wrong. A route is a short block here,
/// and the setup a route depends on lives under You, once.
///
///   A box you have           a pin, and the one line that installs and joins it
///   A box nobody is at        a join token, made now and spent later (JoinTokenView)
///   A machine for a while    started from New session, with work already on it
///   A repository's workflow  a runner token, for a workflow started by hand
///
/// THE STANDALONE TEMPORARY MACHINE IS GONE. It started a machine with nothing
/// on it, which spent Actions minutes until the person came back to start a
/// session, and it explained itself in different words from New session's,
/// which does the same thing with the work already attached.
///
/// THE ACCOUNT THE MACHINE RUNS AS can be named before the code is made
/// (RunAs), and the install line then carries it. The same field, words and
/// checks as Android's AddMachineSheet; test/run-as-ios-in-apps.test.js reads
/// them here.
struct AddMachineView: View {
    let settings: Settings

    @State private var pin = ""
    /// THE ONE LINE THAT INSTALLS A BOX AND JOINS IT with the pin in hand, or
    /// nil when this coordinator publishes no installer. The pin rides in the
    /// command as an environment variable, never in the URL.
    @State private var pinInstall: String?
    @State private var ephemeralPin = false
    /// The account as typed. Blank is the default: whoever runs the line.
    @State private var runAs = ""
    /// The account the code on screen carries, as the reply said: the code's,
    /// not the field's, which may have been edited since.
    @State private var pinRunAs: String?
    /// An account was sent and the reply did not carry it back.
    @State private var accountDropped = false
    @State private var result = ""
    /// Where a temporary machine would come from, or nil when this fleet
    /// cannot start one. Nil until asked as well, which draws neither answer.
    @State private var runnerRepo: String?
    @State private var runnersAnswered = false
    /// The join tokens waiting, or nil when this fleet offers none (C-2:
    /// an older fleet draws no section at all).
    @State private var waitingJoins: [Fleet.WaitingJoin]?
    /// A cancel the fleet refused, in its words.
    @State private var joinResult = ""

    /// The account field's name, written once: shown above the field and given
    /// to it as its own label, which inside a Form iOS only reads aloud.
    private let accountLabel = "Account on the machine"

    private var formattedPin: String {
        pin.count == 6 ? "\(pin.prefix(3)) \(pin.suffix(3))" : pin
    }

    var body: some View {
        Form {
            Section {
                // WHICH MACHINES, FIRST: the question somebody holding a Mac
                // asks before anything else here, and the one step a Mac
                // needs before the line below will run (MacWords).
                Text(MacWords.addMachine)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
                // TEMPORARY IS A PROPERTY OF THE PIN, not of the box. Without it
                // every CI runner enrolled as permanent and left its entry
                // behind when the job ended.
                Toggle("Temporary machine (CI runner)", isOn: $ephemeralPin)
                if ephemeralPin {
                    Text("Removed the moment it disconnects. Never chosen for work automatically.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
                // FOR EVERY MACHINE, Linux or a Mac: the account is the
                // installer's to check on the machine, where it can see
                // whether one by that name exists.
                //
                // ITS NAME IS ABOVE IT, VISIBLE. A TextField's own title is
                // not drawn inside a Form, so the field showed only its
                // placeholder, which goes the moment somebody types. The words
                // sit over the field as this app's other fields have theirs
                // (RunnersFromPhone, ClaudeSetup), in one row with it so the
                // row's hairline does not part them, and are hidden from
                // VoiceOver, which reads the field's own label.
                VStack(alignment: .leading, spacing: Design.Space.hair) {
                    Text(accountLabel)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.ink)
                        .accessibilityHidden(true)
                    TextField(accountLabel, text: $runAs, prompt: Text("The account that installs it"))
                        .fleetField()
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                Text("Optional. Name a standard account made for this machine, and sessions there run as it instead of as you. It must already exist there.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
                if let problem = RunAs.problem(runAs) {
                    Text(problem)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.bad)
                }
                // NOT OFFERED FOR A NAME THAT WOULD BE REFUSED (C-2); blank
                // is never one.
                Button("New pairing code") { Task { await mint() } }
                    .buttonStyle(.fleetPrimary)
                    .disabled(RunAs.problem(runAs) != nil)
                if !pin.isEmpty {
                    VStack(alignment: .leading, spacing: Design.Space.hair) {
                        Text(formattedPin)
                            .fleetType(.title)
                            .monospaced()
                            .textSelection(.enabled)
                        if let install = pinInstall {
                            if let account = pinRunAs {
                                Text("Runs as \(account)")
                                    .fleetType(.label)
                                    .foregroundStyle(Design.Palette.inkDim)
                            }
                            // THE LINE IS THE PRODUCT. On a fresh machine this
                            // is the whole join.
                            Text("On a fresh machine, as root — installs it and joins it:")
                                .fleetType(.label)
                                .foregroundStyle(Design.Palette.inkDim)
                            Text(install)
                                .fleetType(.microMono)
                                .textSelection(.enabled)
                            Text("Already installed: fleetwright-sidecar enrol \(pin)")
                                .fleetType(.microMono)
                                .foregroundStyle(Design.Palette.inkDim)
                            // Joining does not move an installed machine to
                            // another account; only a fresh install names one.
                            // Said only for a code that names one, as Android.
                            if pinRunAs != nil {
                                Text("Already installed, it keeps the account it runs as now.")
                                    .fleetType(.label)
                                    .foregroundStyle(Design.Palette.inkDim)
                            }
                        } else {
                            Text("On that machine: fleetwright-sidecar enrol \(pin)")
                                .fleetType(.microMono)
                                .foregroundStyle(Design.Palette.inkDim)
                            // AN OLDER FLEET LEFT THE ACCOUNT OFF, so its line
                            // was withheld (mint): it would run as whoever
                            // pastes it. Waiting on the person, so attention.
                            if accountDropped {
                                Text("Account not set: your fleet needs an update. Leave it blank to get the install command.")
                                    .fleetType(.label)
                                    .foregroundStyle(Design.Palette.attention)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                    }
                }
                if !result.isBlank {
                    Text(result).fleetType(.label).foregroundStyle(Design.Palette.bad)
                }
            } header: {
                SectionHead("A machine you have")
            } footer: {
                Text("A pairing code works once, for ten minutes, typed on the machine.")
            }

            // SET UP A MACHINE LATER, beside the pin it stands in for: the
            // same machine, joining with nobody there. Only where this fleet
            // answers the list (C-2).
            if let waiting = waitingJoins {
                Section {
                    NavigationLink(JoinToken.Words.open) { JoinTokenView(settings: settings) }
                    if waiting.isEmpty {
                        Text(JoinToken.Words.noneWaiting)
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                    } else {
                        Text(JoinToken.Words.waiting)
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                        ForEach(waiting) { join in
                            HStack(alignment: .firstTextBaseline, spacing: Design.Space.inside) {
                                VStack(alignment: .leading, spacing: Design.Space.hair) {
                                    Text(join.hostId)
                                        .fleetType(.body)
                                        .foregroundStyle(Design.Palette.ink)
                                    Text(JoinToken.Words.until(Date(timeIntervalSince1970: join.expiresAt / 1000).formatted(date: .abbreviated, time: .shortened)))
                                        .fleetType(.label)
                                        .foregroundStyle(Design.Palette.inkDim)
                                }
                                Spacer(minLength: 0)
                                Button(JoinToken.Words.cancel, role: .destructive) { Task { await cancelJoin(join.id) } }
                                    .buttonStyle(.fleetQuiet)
                                    .accessibilityLabel("\(JoinToken.Words.cancel) \(join.hostId)")
                            }
                        }
                    }
                    if !joinResult.isBlank {
                        Text(joinResult).fleetType(.label).foregroundStyle(Design.Palette.bad)
                    }
                } header: {
                    SectionHead(JoinToken.Words.section)
                } footer: {
                    Text(JoinToken.Words.explain)
                }
            }

            if runnersAnswered {
                Section {
                    if let repo = runnerRepo {
                        // SAID ONCE, IN THE WORDS NEW SESSION USES. The start
                        // sheet is where a temporary machine is asked for,
                        // because it arrives with the work already on it.
                        Text("Under New session, pick a new machine in Where. It comes from \(repo) and is ready in a few minutes.")
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.ink)
                    } else {
                        Text("Set up temporary machines under You first.")
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                    }
                    NavigationLink("Temporary machines") { TemporaryMachinesView(settings: settings) }
                } header: {
                    SectionHead("A machine for a while")
                }
            }

            Section {
                // A repository's own workflow, started by hand, joining a
                // runner as you.
                NavigationLink("Runner tokens") { RunnerTokensView(settings: settings) }
            } header: {
                SectionHead("A repository's workflow")
            } footer: {
                Text("Only a workflow you start yourself needs one, for its repository.")
            }
        }
        .fleetPage()
        .navigationTitle("Add a machine")
        // ON EVERY APPEARANCE, so a token made on the next screen is listed
        // when the person comes back to this one.
        .onAppear { Task { await loadJoins() } }
        .task {
            // NIL INSIDE A SUCCESS IS THE ANSWER "no runner repository"; a
            // failed request leaves the section undrawn rather than claiming
            // either.
            if let got = try? await Fleet(settings: settings).runners() {
                runnerRepo = got
                runnersAnswered = true
            }
        }
    }

    @MainActor
    private func loadJoins() async {
        waitingJoins = try? await Fleet(settings: settings).joinTokens()
    }

    @MainActor
    private func cancelJoin(_ id: String) async {
        joinResult = ""
        do {
            if let refused = try await Fleet(settings: settings).cancelJoinToken(id: id) { joinResult = refused }
        } catch {
            joinResult = error.localizedDescription
        }
        await loadJoins()
    }

    @MainActor
    private func mint() async {
        pin = ""
        pinInstall = nil
        pinRunAs = nil
        accountDropped = false
        result = ""
        do {
            let minted = try await Fleet(settings: settings).mintHostPin(ephemeral: ephemeralPin, runAs: runAs)
            pin = minted.code
            // FAILS CLOSED. A code minted without the account it was asked
            // for keeps its two-step form, and no install line that would
            // make the machine run as somebody else.
            accountDropped = minted.accountDropped
            pinInstall = minted.accountDropped ? nil : minted.install
            pinRunAs = minted.accountDropped ? nil : minted.runAs
        } catch {
            result = error.localizedDescription
        }
    }

}
