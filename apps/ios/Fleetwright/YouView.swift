import AppIntents
import AuthenticationServices
import SwiftUI
import UIKit
import UserNotifications

/// The You tab: who you are on this fleet, what your sessions may use, how the
/// app reaches you, and the setup that is done once.
///
/// FIRST RUN IS ONE BLOCK, IN ORDER. The coordinator URL was on the Fleet tab
/// and the sign-in on Settings, which said "Add a coordinator URL above first"
/// about a field that was not above it, on a tab a fresh install opened on.
/// Signed out, this screen is the fleet's address, the sign-in under it, and
/// the demo. Signed in, the address is a fact with "Sign out to change it":
/// editing it by accident is how every request starts going somewhere else.
///
/// Each finished piece of setup is one row: Credentials, Temporary machines,
/// Linked repositories, Organization, Tasks, Devices, Siri and Shortcuts. What only an admin can do (People, and
/// Export a copy of this fleet) is drawn for an admin and nobody else.
struct YouView: View {
    let settings: Settings
    /// The page a notification asked to open, by name: "credentials", when a
    /// manager changed this person's vault; "task:" and a task's id, when
    /// one waits for this person to choose its member; "approvals", when a
    /// start waits on this person or their own ask was answered; or
    /// "member:" and a member's id, when it is near or past its budget.
    /// Pushed here and cleared by going back.
    @Binding var opening: String?

    @State private var signInResult = ""
    @State private var signingIn = false
    @State private var pushResult = ""
    /// Why this phone does not know it can open what is sealed to it, or nil
    /// when it does (PushKey.doubt), read when You appears.
    @State private var pushDoubt: PushKeyRule.Doubt?
    /// The temporary machines row's summary, once the fleet has said.
    @State private var runnersAnswered = false
    @State private var runnersSaved: String?
    @State private var runnersFleet: String?
    /// How many roles this person has linked a repository for, once the
    /// fleet has said; nil until then, and the row is not drawn.
    @State private var linkedCount: Int?
    /// How many members the organization has, once the fleet has said; nil
    /// until then and from a fleet older than members, and the row is not drawn.
    @State private var orgCount: Int?
    /// How many tasks have come back and wait on somebody, once the fleet
    /// has said; nil until then and from a fleet older than tasks, and the
    /// row is not drawn.
    @State private var tasksBack: Int?
    /// Why the organization could not be loaded, when it could not: the
    /// request failed, or the fleet refused in a sentence. Nil otherwise,
    /// and for a fleet from before members, which has none to load.
    @State private var orgFailed: String?
    /// The same for tasks.
    @State private var tasksFailed: String?
    // Eggs.swift: taps on the build line. Not saved, so leaving You hides it again.
    @State private var buildTaps = 0
    /// Taking a copy of this fleet: under way, or how it ended. Nil until
    /// the button is pressed, and the line says what the copy is.
    @State private var exportSaid: FleetExport.Said?
    /// The copy, once written, for the share sheet.
    @State private var exportFile: FleetExport.File?
    /// WHAT STILL USES THE OLD ADDRESS, once the fleet moved (GET /api/moving):
    /// nil while it has not, or before it was asked, which draws nothing.
    @State private var movingReply: Fleet.MovingReply?
    /// Why asking failed, said in the section's place with a way to ask again.
    @State private var movingFailed: String?
    /// OPERATOR ACCESS, DELETION AND ORGANIZATIONS, as the coordinator said
    /// them (OperatorAccess.swift). Asked here, because the sections draw
    /// nothing until something applies and so cannot ask for themselves.
    @State private var fleetOfItsOwn = FleetOfItsOwn()

    private var signedIn: Bool { !settings.credential.isEmpty }
    private var inDemo: Bool { Demo.isActive(settings.coordinatorURL) }
    /// Nothing typed yet, or only spaces: no fleet to sign in to.
    private var fleetAddressBlank: Bool {
        settings.coordinatorURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        Form {
            // A SCHEDULED DELETION FIRST: trouble comes forward
            // (docs/design-system.md), and nothing else under You matters
            // as much while it stands (OperatorAccess.swift).
            if signedIn && !inDemo {
                ScheduledDeletionSection(settings: settings, model: fleetOfItsOwn)
            }
            if !signedIn {
                firstRun
            } else if inDemo {
                demoSection
            } else {
                accountSection
                Section {
                    NavigationLink("Credentials") { CredentialsHome(settings: settings) }
                    NavigationLink {
                        TemporaryMachinesView(settings: settings)
                    } label: {
                        LabeledContent("Temporary machines") {
                            if runnersAnswered {
                                Text(describeTemporaryMachines(saved: runnersSaved, fleet: runnersFleet))
                                    .fleetType(.label)
                            }
                        }
                    }
                    // THE THREE ROLES A REPOSITORY CAN BE LINKED FOR, in one
                    // place (#346). Drawn only once the fleet has answered for
                    // this person: an older coordinator, or a credential that
                    // is not a person's, has nothing it could link.
                    if let linkedCount {
                        NavigationLink {
                            LinkedReposView(settings: settings)
                        } label: {
                            LabeledContent("Linked repositories") {
                                Text(describeLinkedRepos(linkedCount)).fleetType(.label)
                            }
                        }
                    }
                    // WHO DOES WHAT HERE, for everybody in the fleet: the
                    // members, the tree they sit in, and for a manager their
                    // team (docs/members.md). Drawn only once the list answered.
                    if let orgCount {
                        NavigationLink {
                            OrgView(settings: settings)
                        } label: {
                            LabeledContent("Organization") {
                                Text(describeOrganization(orgCount)).fleetType(.label)
                            }
                        }
                    } else if let orgFailed {
                        // COULD NOT BE LOADED IS NOT "THIS FLEET HAS NONE"
                        // (C-5). Both used to draw no row at all.
                        couldNotLoadRow("Could not load the organization.", why: orgFailed)
                    }
                    // THE WORK HANDED TO THE ORGANIZATION, beside it: tasks,
                    // the ones that came back first (docs/tasks.md). Drawn
                    // only once the fleet answered with a list, and the row
                    // says how many are waiting on somebody, or nothing.
                    if let tasksBack {
                        NavigationLink {
                            TasksView(settings: settings)
                        } label: {
                            LabeledContent("Tasks") {
                                if let waiting = describeTasks(returned: tasksBack) {
                                    Text(waiting).fleetType(.label)
                                }
                            }
                        }
                    } else if let tasksFailed {
                        couldNotLoadRow("Could not load the tasks.", why: tasksFailed)
                    }
                }
            }

            if signedIn {
                Section {
                    Button("Send a test notification") {
                        Task {
                            pushResult = "sending…"
                            do {
                                pushResult = try await Fleet(settings: settings).testPush(token: nil).text ?? "Sent."
                            } catch {
                                pushResult = error.localizedDescription
                            }
                        }
                    }
                    .buttonStyle(.fleetQuiet)
                    .disabled(!settings.configured)
                    if !pushResult.isBlank {
                        Text(pushResult).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                    }
                    // A KEY THIS PHONE COULD NOT USE, OR A SEAL IT DID NOT
                    // OPEN, SAID WHERE NOTIFICATIONS ARE. Nothing else would
                    // say it: the coordinator seals to the key it was sent,
                    // Apple delivers, and the alert is the fallback sentence
                    // with no buttons. Gone once a sealed notification opens
                    // or a registration uses a key this phone holds
                    // (PushKeyRule.Evidence). The same sentences as Android.
                    if let pushDoubt {
                        Text(pushDoubtLine(pushDoubt))
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.attention)
                    }
                } header: {
                    SectionHead("Notifications")
                }
            }

            Section {
                NavigationLink("Siri and Shortcuts") { VoiceView(settings: settings) }
            }

            if signedIn {
                fleetSection
            }
            // THE FLEET'S NEW ADDRESS, for an admin, and only once the fleet
            // moved (C-2): what still uses the old one, and moving it.
            if signedIn && settings.showsAdmin && !inDemo {
                if let movingReply {
                    FleetAddressSection(settings: settings, reply: movingReply) { await loadMoving() }
                } else if let movingFailed {
                    Section {
                        VStack(alignment: .leading, spacing: Design.Space.hair) {
                            Text(Moving.failed).fleetType(.label).foregroundStyle(Design.Palette.bad)
                            Text(movingFailed)
                                .fleetType(.micro)
                                .foregroundStyle(Design.Palette.inkDim)
                                .textSelection(.enabled)
                        }
                        Button(Moving.tryAgain) { Task { await loadMoving() } }
                            .buttonStyle(.fleetQuiet)
                    } header: {
                        SectionHead(Moving.sectionTitle)
                    }
                }
            }
            // A FLEET OF ITS OWN (protocol 29): operator access, its deletion
            // and its GitHub organizations, each drawn only once the fleet
            // says it applies (OperatorAccess.swift).
            if signedIn && !inDemo {
                FleetOfItsOwnSections(settings: settings, model: fleetOfItsOwn)
            }
        }
        .fleetPage()
        .navigationTitle("You")
        .navigationDestination(item: $opening) { page in
            // A TASK'S PAGE, asked for by id, which the page then asks the
            // fleet about itself. APPROVALS, where the one a notification
            // was about is first if it waits on this person. A MEMBER'S
            // PAGE, by id, where This month is. Anything else is
            // Credentials, as before.
            if let taskId = taskPageId(page) {
                TaskView(settings: settings, id: taskId)
            } else if page == approvalsPage {
                ApprovalsView(settings: settings)
            } else if let memberId = memberPageId(page) {
                MemberPageByID(settings: settings, id: memberId)
            } else {
                CredentialsHome(settings: settings)
            }
        }
        .task(id: settings.credential) { await loadRunners() }
        .task(id: "\(settings.credential)|\(settings.coordinatorURL)|\(settings.showsAdmin)") { await loadMoving() }
        .task(id: "\(settings.credential)|\(settings.coordinatorURL)|\(settings.showsAdmin)") { await fleetOfItsOwn.load(settings) }
        .task { await readPushKeyDoubt() }
        // THE COPY GOES WHERE THE PERSON KEEPS THINGS, through the system's
        // own sheet, and leaves the phone once that sheet is done with it.
        .sheet(item: $exportFile, onDismiss: { FleetExport.discard() }) { file in
            ShareFile(url: file.url) { exportFile = nil }
                .presentationDetents([.medium, .large])
        }
    }

    /// What the extension did with the notifications still in Notification
    /// Center, oldest first so the newest has the last word, then whether
    /// this phone is in doubt. It is the only place the app learns of one
    /// the extension could not open that was never tapped.
    private func readPushKeyDoubt() async {
        let delivered = await UNUserNotificationCenter.current().deliveredNotifications()
        for note in delivered.sorted(by: { $0.date < $1.date }) {
            PushKey.saw(userInfo: note.request.content.userInfo, at: note.date)
        }
        let doubt = PushKey.doubt
        withAnimation(Design.Motion.change) { pushDoubt = doubt }
    }

    /// One sentence for each kind of doubt, saying only what the phone knows.
    ///
    /// A KEY IT COULD NOT USE is "may": the phone knows the last registration
    /// could not use it, not that the next notification will fail, and a
    /// launch registers again, which is what clears it. A SEAL IT DID NOT
    /// OPEN is only that: the extension may have run out of time, or the
    /// notification was sealed to a key this phone has since replaced, and
    /// the phone cannot tell which. A launch does not clear it (the same key,
    /// read again, says nothing about the extension), so its sentence gives
    /// no cause and no remedy, only what makes it go. The same sentences as
    /// Android.
    private func pushDoubtLine(_ doubt: PushKeyRule.Doubt) -> String {
        switch doubt {
        case .key: return "Notifications may arrive without their text. Fleetwright tries again each time it starts."
        case .seal: return "The last notification arrived without its text."
        }
    }

    // MARK: - the parts

    @ViewBuilder private var firstRun: some View {
        Section {
            TextField("https://yourname.fltwrt.com", text: Bindable(settings).coordinatorURL)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .keyboardType(.URL)
                .textContentType(.URL)
                .fleetField()
            // NOT DRAWN UNTIL THERE IS A FLEET TO SIGN IN TO, rather than
            // drawn disabled. `SignInWithAppleButton` ignores `.disabled` in
            // how it LOOKS: it stays the same solid black button and simply
            // stops answering. App Review tapped it on an iPad with the field
            // empty, saw nothing happen, and rejected 0.4.15 under 2.1(a) for
            // a button that does nothing. The sentence below takes its place
            // and says what the button is waiting for. Blank, not empty, as
            // on Android: a field holding a space is no address either.
            if fleetAddressBlank {
                Text("Enter your fleet's address to sign in.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            } else {
                SignInWithAppleButton(.signIn, onRequest: SignIn.configure, onCompletion: signIn)
                    .signInWithAppleButtonStyle(.black)
                    .frame(height: 44)
                    // Still disabled while a sign-in is in flight; the line
                    // under it says "signing in…" for exactly that time, so
                    // an unanswering button is never left unexplained.
                    .disabled(signingIn)
            }
            if !signInResult.isEmpty {
                Text(signInResult).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
            }
            // ONE TAP INTO A FLEET THAT ISN'T REAL. The real coordinator is
            // REMEMBERED, not discarded: somebody who has already pointed this
            // app at their own fleet and taps out of curiosity gets it back
            // when they leave.
            Button("Look around the demo fleet") {
                if !settings.coordinatorURL.isEmpty && !Demo.isActive(settings.coordinatorURL) {
                    settings.urlBeforeDemo = settings.coordinatorURL
                }
                settings.coordinatorURL = Demo.coordinatorURL
                settings.signedInAs = Demo.label
                settings.credential = Demo.credential
            }
            .buttonStyle(.fleetQuiet)
        } header: {
            SectionHead("Your fleet")
        } footer: {
            // Said before somebody hits the button and gets a refusal they
            // cannot interpret: a fleet is a list of allowed addresses, and
            // Hide My Email can never be on it.
            Text("Choose Share My Email. A fleet allows people by email address, so a hidden one is refused.")
        }
    }

    @ViewBuilder private var demoSection: some View {
        Section {
            // Said plainly, and never as "signed in". A person wondering why
            // their machines are missing deserves the answer on the screen.
            LabeledContent("Demo") { Text("invented hosts and sessions") }
            Button("Leave the demo") {
                settings.signOut()
                settings.coordinatorURL = settings.urlBeforeDemo
                settings.urlBeforeDemo = ""
            }
            .buttonStyle(.fleetQuiet)
        } header: {
            SectionHead("You")
        }
    }

    @ViewBuilder private var accountSection: some View {
        Section {
            LabeledContent("Signed in") {
                Text(settings.signedInAs.isEmpty ? "this device" : settings.signedInAs)
            }
            NavigationLink("Devices") { DevicesView(settings: settings) }
            NavigationLink("Delegations") { DelegationsView(settings: settings) }
            Button("Sign out", role: .destructive) { settings.signOut() }
                .buttonStyle(.fleetQuiet)
            // SAID BEFORE THE TAP, because it is the one thing signing out
            // takes that the next sign-in does not give back by itself.
            Text("Signing out also removes the hypervisor tokens and saved sign-ins this phone holds. A pool whose token you saved to your fleet is still there; one kept only on this phone will need setting up again.")
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
        } header: {
            SectionHead("Account")
        }
        // THE OTHER ACCOUNT THIS PHONE HOLDS. It was under Add a machine as
        // "Runners from this phone"; it starts your temporary machines and it
        // is how your saved credentials know you. The view says what it is
        // for when it offers the sign-in, so the header is only the name.
        Section {
            PhoneGitHubSignIn(settings: settings)
        } header: {
            SectionHead("GitHub")
        }
    }

    @ViewBuilder private var fleetSection: some View {
        Section {
            LabeledContent("Coordinator") {
                Text(settings.coordinatorURL)
                    .fleetType(.label)
                    .textSelection(.enabled)
            }
            // THE FLEET SAID IT MOVED AND THIS PHONE COULD NOT CHECK IT, so
            // it kept the address above (Moving.follow). Never a silent
            // switch, and never a claim it cannot back.
            if settings.moveDoubt {
                Text(Moving.cannotTell)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.bad)
            }
            // WHO ELSE IS ALLOWED IN, for the one person who can say. A member
            // was shown this and refused after the tap.
            if settings.showsAdmin && !inDemo {
                NavigationLink("People") { PeopleView(settings: settings) }
                // A COPY OF THE WHOLE FLEET, for the one person who can take
                // it: a member is refused it (GET /api/tenant/export), so a
                // member is not shown it, and neither is the demo, which has
                // no fleet to copy (C-2).
                Button(FleetExport.button) { Task { await takeCopy() } }
                    .buttonStyle(.fleetQuiet)
                    .disabled(exportSaid == .working)
                exportLine
            }
            // WHAT THE PEOPLE YOU INVITE SEE, for the one person who can ask.
            // The coordinator answers as it would a member, so this is their
            // view rather than this one with rows hidden.
            if settings.admin == true && !inDemo {
                Toggle("View as a member", isOn: Bindable(settings).viewAsMember)
                if settings.viewAsMember {
                    Text("Showing the app as a member sees it. You are still an admin.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
            }
        } header: {
            SectionHead("This fleet")
        } footer: {
            // WHICH BUILD THIS IS. The marketing version is the same across
            // every TestFlight build of a release, so "it is still broken" and
            // "you do not have the fix yet" are the same sentence when nobody
            // can name the build they are on.
            VStack(alignment: .leading, spacing: Design.Space.insideTight) {
                Text("Sign out to point this app at a different fleet.\n\nFleetwright \(Bundle.main.shortVersion) (build \(Bundle.main.buildNumber))")
                    // A gesture rather than a Button, so VoiceOver does not
                    // announce a control that does nothing anybody needs.
                    .onTapGesture { buildTaps += 1 }
                if let line = Eggs.buildLine(taps: buildTaps) {
                    Text(line)
                        .foregroundStyle(Design.Palette.inkDim)
                        .transition(.opacity)
                }
            }
            .animation(Design.Motion.change, value: Eggs.buildLine(taps: buildTaps))
        }
    }

    /// WHAT TAKING A COPY CAME TO, in words (C-5): what the copy is before
    /// anything is pressed, then that it is being taken, how many rows it
    /// holds, that only an admin may take one, or that it was not taken and
    /// why, smaller under it.
    @ViewBuilder private var exportLine: some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            switch exportSaid {
            case nil:
                Text(FleetExport.about).foregroundStyle(Design.Palette.inkDim)
            case .working:
                Text(FleetExport.working).foregroundStyle(Design.Palette.inkDim)
            case let .taken(sentence):
                Text(sentence).foregroundStyle(Design.Palette.ink)
            case .refused:
                Text(FleetExport.notAdmin).foregroundStyle(Design.Palette.bad)
            case let .failed(why):
                Text(FleetExport.notTaken).foregroundStyle(Design.Palette.bad)
                Text(why)
                    .fleetType(.micro)
                    .foregroundStyle(Design.Palette.inkDim)
                    .textSelection(.enabled)
            }
        }
        .fleetType(.label)
        .animation(Design.Motion.change, value: exportSaid)
    }

    /// A ROW THAT COULD NOT BE LOADED, said as that: what failed, the reason
    /// smaller under it, there to be copied, and a way to ask again. Drawn
    /// in the row's place, so a request that failed is not mistaken for a
    /// fleet that has no organization or no tasks.
    @ViewBuilder private func couldNotLoadRow(_ what: String, why: String) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            Text(what)
                .fleetType(.label)
                .foregroundStyle(Design.Palette.bad)
            Text(why)
                .fleetType(.micro)
                .foregroundStyle(Design.Palette.inkDim)
                .textSelection(.enabled)
        }
        Button("Try again") { Task { await loadRunners() } }
            .buttonStyle(.fleetQuiet)
    }

    // MARK: - actions

    /// Ask what still uses the old address. A fleet that has not moved, a
    /// coordinator from before the route (404), and a member are drawn
    /// nothing; a request that failed is said as that, with a way to ask
    /// again, and never as nothing to show.
    @MainActor
    private func loadMoving() async {
        guard settings.configured, settings.showsAdmin, !inDemo else {
            movingReply = nil
            movingFailed = nil
            return
        }
        do {
            let got = try await Fleet(settings: settings).moving()
            if got.status == 404 || got.status == 403 {
                movingReply = nil
                movingFailed = nil
                return
            }
            guard got.status == 200, let reply = try? JSONDecoder().decode(Fleet.MovingReply.self, from: got.data) else {
                movingReply = nil
                movingFailed = Moving.answered(got.status)
                return
            }
            movingFailed = nil
            movingReply = reply.moved == true ? reply : nil
        } catch {
            movingReply = nil
            movingFailed = error.localizedDescription
        }
    }

    /// Ask for the copy, check it is one, write it unchanged, and offer it
    /// to the share sheet. Nothing is written unless the reply is a copy, and
    /// a write that fails leaves nothing (FleetExport.write).
    @MainActor
    private func takeCopy() async {
        exportSaid = .working
        do {
            let got = try await Fleet(settings: settings).tenantExport()
            switch FleetExport.outcome(status: got.status, body: got.data) {
            case .notAdmin:
                exportSaid = .refused
            case let .failed(why):
                exportSaid = .failed(why)
            case let .taken(rows, withheld, slug):
                let url = try FleetExport.write(got.data, named: FleetExport.fileName(slug: slug, at: Date()))
                exportSaid = .taken(FleetExport.taken(rows: rows, withheld: withheld))
                exportFile = FleetExport.File(url: url)
            }
        } catch {
            exportSaid = .failed(error.localizedDescription)
        }
    }

    @MainActor
    private func loadRunners() async {
        guard settings.configured else {
            runnersAnswered = false
            return
        }
        if let got = try? await Fleet(settings: settings).runnerRepoSetting(), got.ok != false {
            runnersAnswered = true
            runnersSaved = got.repo
            runnersFleet = got.fleet
        }
        if let linked = try? await Fleet(settings: settings).linkedRepos(), linked.ok != false {
            linkedCount = linked.links?.count ?? 0
        }
        // Only from an answer that carries the list: a fleet older than
        // members answers without one, and "no members yet" would be a claim.
        // A REQUEST THAT FAILED, OR A REFUSAL IN A SENTENCE, IS NEITHER: the
        // row then says it could not be loaded, and why. An answer with no
        // list and no sentence is what a fleet from before members sends,
        // and that fleet has no row.
        do {
            let org = try await Fleet(settings: settings).members()
            if org.ok != false, let list = org.members {
                orgCount = list.count
                orgFailed = nil
            } else {
                orgFailed = (org.text ?? "").isBlank ? nil : org.text
            }
        } catch {
            if !Task.isCancelled { orgFailed = error.localizedDescription }
        }
        // The same rule for tasks: only an answer that carries the list. The
        // ones that came back are asked for alone, since they are the count
        // this row shows and a fleet keeps hundreds of the others.
        do {
            let back = try await Fleet(settings: settings).tasks(state: "returned")
            if back.ok != false, let list = back.tasks {
                tasksBack = list.count
                tasksFailed = nil
            } else {
                tasksFailed = (back.text ?? "").isBlank ? nil : back.text
            }
        } catch {
            if !Task.isCancelled { tasksFailed = error.localizedDescription }
        }
    }

    /// Deliberately NOT `@MainActor` on the function itself: it is handed to
    /// `SignInWithAppleButton` as a plain closure, and a global-actor-isolated
    /// function converted to a non-isolated one loses its isolation.
    /// `Task { @MainActor in }` says it where it is needed.
    private func signIn(_ result: Result<ASAuthorization, Error>) {
        Task { @MainActor in
            signingIn = true
            signInResult = "signing in…"
            defer { signingIn = false }
            do {
                let idToken = try SignIn.identityToken(from: result)
                let issued = try await Fleet(settings: settings).signIn(
                    idToken: idToken,
                    // Names the credential in the fleet's device list: the
                    // difference between "revoke the right phone" and "revoke
                    // one of three called iPhone".
                    deviceName: UIDevice.current.name
                )
                settings.credential = issued.token
                settings.signedInAs = issued.email
                signInResult = ""
            } catch SignIn.Failure.cancelled {
                signInResult = ""
            } catch {
                signInResult = error.localizedDescription
            }
        }
    }
}

/// Siri and Shortcuts, on a screen of its own: the words Siri hears, a phrase
/// of your own, and the system's Shortcuts.
struct VoiceView: View {
    let settings: Settings

    var body: some View {
        Form {
            Section {
                NavigationLink("Session kinds") { SessionKindsView(settings: settings) }
                // A phrase with no app name in it at all. Apple requires the
                // app name in the phrases WE ship; a shortcut somebody makes
                // themselves has no such rule.
                NavigationLink("Add a Siri phrase") { ShortcutSetupView(settings: settings) }
                ShortcutsLink()
            } footer: {
                Text("Say \"start a dev session on my fleet\". Saying \"and open it\" brings the app forward.")
            }
        }
        .fleetPage()
        .navigationTitle("Siri and Shortcuts")
    }
}
