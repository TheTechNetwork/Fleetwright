import AppIntents
import AuthenticationServices
import SwiftUI
import UIKit

/// The whole app: what is running, and the three things you would want to do
/// about it from a phone.
///
/// Every action is an intent to the coordinator. The app never talks to a host
/// directly, so it never has to know which box holds which session — that is
/// exactly what the coordinator is for.
/// The app, as three places rather than one screen with a sheet on top.
///
/// It was a session list with everything else behind a Settings button: hosts,
/// pins, fleet health, credentials, people, shortcuts, devices and the server
/// URL, in one scroll five hundred lines long. Then it was three tabs, two of
/// which were the same settings form filtered by a flag, so one-time setup
/// (the coordinator, the runner repository, the minter key, runner tokens)
/// sat permanently between a person and the machine list they came to read.
///
/// Three places, one job each, the same three on both phones:
///
///   Sessions   what is running, and answering what is asking
///   Machines   is each machine well, and doing something about one
///   You        who you are here, what your sessions may use, and setup
///
/// Setup that is finished takes one row; the screens opened because something
/// is wrong carry none of it.
///
/// The tab bar is iOS 26's, which means it floats over the content, adopts the
/// glass material, and MINIMISES ON SCROLL — the list is what somebody came
/// for, so the navigation gets out of the way as soon as they start reading.
struct FleetApp: View {
    let settings: Settings
    /// Where a tapped notification leads, held by the delegate until a
    /// screen takes it (NotificationRoute). This takes where to stand; the
    /// session list takes the session.
    let route: NotificationRoute

    /// Which tab is showing. Held here so an unconfigured app can open on
    /// You, where the fleet's address and the sign-in now sit together.
    @State private var tab: Tabs = .sessions
    private enum Tabs: Hashable { case sessions, machines, you }

    /// The machine a notification or the reassurance line asked to open. The
    /// Machines tab pushes its page once its list has it.
    @State private var openHost: String?

    /// How a hypervisor setup ended, when its notification was tapped.
    @State private var setupResult: SetupResult?

    /// A pool's page, or the reconnect for it, that a notification asked to
    /// open. The Machines tab pushes it.
    @State private var openPool: PoolAsk?

    /// The page under You a notification asked to open: Credentials, when a
    /// manager changed this person's vault, or a task's page, when one waits
    /// for this person to choose its member. The You tab pushes it.
    @State private var openYou: String?

    /// The tab a screenshot run asked for, if this launch is one. The old
    /// names still work, so a screenshot plan written before the rename does
    /// not silently land on the wrong tab.
    private var screenshotTab: Tabs? {
        switch Screenshots.tab {
        case "sessions": return .sessions
        case "machines", "fleet": return .machines
        case "you", "settings": return .you
        default: return nil
        }
    }

    var body: some View {
        TabView(selection: $tab) {
            Tab("Sessions", systemImage: "square.stack.3d.up", value: Tabs.sessions) {
                FleetView(settings: settings, route: route, showMachine: { host in
                    openHost = host
                    tab = .machines
                })
            }
            Tab("Machines", systemImage: "server.rack", value: Tabs.machines) {
                ListBesideDetail(nothingOpen: "No machine open", systemImage: "server.rack",
                                 hint: "Pick a machine and its page opens here, beside the list.") {
                    MachinesView(settings: settings, opening: $openHost, openingPool: $openPool)
                }
            }
            Tab("You", systemImage: "person.crop.circle", value: Tabs.you) {
                NavigationStack { YouView(settings: settings, opening: $openYou) }
            }
        }
        // A tapped notification lands where it is about (`land`). This is
        // a tap while the app is drawn; one from before it was is taken as
        // the tabs first appear, below.
        .onChange(of: route.taps) { _, _ in land() }
        .sheet(item: $setupResult) { result in
            SetupResultView(result: result, openHost: { host in
                openHost = host
                tab = .machines
            })
        }
        // THE TABS BECOME A SIDEBAR WHERE THERE IS ROOM. Unfolded, an iPhone
        // Duo is regular width and Sessions, Machines and You sit down the
        // leading edge, collapsible, instead of floating over the list; closed,
        // and on every other iPhone, adaptable means the tab bar it always was,
        // which the Duo's outer display then stands on its side. Same three
        // destinations either way. docs/watch-and-duo.md.
        .tabViewStyle(.sidebarAdaptable)
        .defaultAdaptableTabBarPlacement(.sidebar)
        // The content is the point; the chrome is not. On the way down the
        // tab bar shrinks to a pill and gives the list its height back.
        .tabBarMinimizeBehavior(.onScrollDown)
        // THE ACCENT, ONCE, AT THE ROOT. Every button, link and selected tab in
        // the app inherits it, which is the difference between an app with a
        // colour and an app wearing whichever blue the system happened to
        // supply. #3866D6 in light, lifted in dark so it clears the ground.
        .tint(Design.Palette.accent)
        // Nowhere to point a coordinator at yet, so start where that is fixed
        // rather than showing an empty session list and a modal about it.
        //
        // AND THEN WHERE A TAP ASKED FOR, when the tap came first: a launch
        // from a notification can hand it to the delegate before this is
        // drawn, and it is held until now (NotificationRoute).
        .onAppear {
            if let t = screenshotTab { tab = t }
            else if !settings.configured { tab = .you }
            land()
        }
        // WHETHER THIS PERSON IS AN ADMIN, asked once the app can ask. The
        // admin-only rows (People, revoking a machine or a device) are drawn
        // from this and nothing else, so a member never meets a control that
        // only answers "needs an admin credential".
        .task(id: settings.credential) { await settings.refreshAdmin() }
        // WHETHER THE FLEET MOVED TO AN ADDRESS OF ITS OWN, and following it
        // when every check holds (Moving.follow). Nothing happens otherwise.
        .task(id: settings.credential) { await Moving.follow(settings: settings) }
    }

    /// Stand where the last tapped notification leads, once: how a
    /// hypervisor setup ended, a machine's page for a host event, Machines
    /// for a pool's own machine asking to join, a pool's page (or its
    /// reconnect) for a pool's news, a page under You, the sessions for
    /// everything else. The session itself is the list's to open (FleetView).
    private func land() {
        guard let place = route.takePlace() else { return }
        switch place {
        case let .setup(result):
            setupResult = result
        case let .host(host):
            openHost = host
            tab = .machines
        case .machines:
            tab = .machines
        case let .pool(ask):
            openPool = ask
            tab = .machines
        case let .you(page):
            openYou = page
            tab = .you
        case .session:
            tab = .sessions
        }
    }
}

struct FleetView: View {
    let settings: Settings
    /// Where a tapped notification leads (NotificationRoute). The list takes
    /// the session it named, once it has a list to find it in.
    let route: NotificationRoute
    /// Open the Machines tab, on one machine's page when there is one to name.
    var showMachine: (String?) -> Void = { _ in }

    @State private var sessions: [Fleet.Session] = []
    /// Hosts, for the bin — which is fleet-wide and therefore needs them all.
    @State private var fleetHosts: [Fleet.FleetHost] = []
    /// Whether the fleet has answered for `fleetHosts` at all: false until the
    /// first answer, and what the reassurance line says instead of "no
    /// machines are reporting" of a list that is only empty because nothing
    /// has filled it yet (Reassurance.heard).
    @State private var hostsHeard = false
    private var binCount: Int { fleetHosts.reduce(0) { $0 + ($1.health?.bin?.count ?? 0) } }

    /// Nowhere to run anything yet.
    ///
    /// Distinguished from "nothing is running" because they are different
    /// situations with different next steps, and merging them is what let
    /// somebody new tap Start and be refused for a reason nothing had
    /// mentioned.
    ///
    /// Both halves have to be KNOWN. An empty fleet list is "we have not heard
    /// yet", and a nil answer here is "we have not asked" — neither is
    /// evidence of anything, and claiming setup is needed on the strength of a
    /// missing answer is the benign-looking lie this project keeps refusing.
    ///
    /// WHETHER THEIR VAULT KEEPS A CLAUDE LOGIN, which is where a session's
    /// comes from now (docs/vault.md). It asked which machines had their
    /// Claude linked, a per-machine sign-in that sessions no longer use.
    private var needsSetup: Bool {
        guard !fleetHosts.isEmpty, let claude else { return false }
        return claude == .missing || claude == .needsGitHub
    }
    @State private var status = ""
    /// THE TITLE OVER A REFUSAL (Fleet.Reply.refusalTitle), when the status
    /// is one: the card then leads with the word and keeps the coordinator's
    /// sentence under Details, collapsed. Nil for anything else the card
    /// quotes, which is drawn as it always was. Set beside every `status` a
    /// refusal can set.
    @State private var statusTitle: String?
    /// A START YOUR FLEET REFUSED AT A BUDGET OR FOR WANT OF APPROVAL
    /// (docs/budgets.md), with the start that was sent, so the same one can
    /// be sent again. Drawn in the status card's place while its sentence is
    /// still the status, and gone with it.
    @State private var refusedStart: RefusedStart?
    @State private var lastStart: StartRequest?
    @State private var busy = false
    @State private var showingStart = false
    /// Counted rather than flagged, so the same feedback twice in a row is
    /// still felt twice: `.sensoryFeedback` fires when its trigger changes.
    @State private var accepted = 0
    @State private var refused = 0
    // Eggs.swift: when this list was pulled to refresh. Not saved, so a new
    // visit starts calm.
    @State private var pulls: [TimeInterval] = []
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Whether this person's Claude login is kept for their runners. Nil until
    /// asked; see ClaudeKept for why there are four answers.
    @State private var claude: ClaudeKept?
    @AppStorage("claudeSetupPutOff") private var claudePutOff = false

    var body: some View {
        // Beside its page where there is room: ListBesideDetail says why.
        ListBesideDetail(nothingOpen: "No session open", systemImage: "square.stack.3d.up",
                         hint: "Pick a session and its pane opens here, beside the list.") {
            List {
                // FIRST, ALWAYS, ABOVE THE LIST. docs/psychology.md names
                // "nothing needs you" as the most important state in the
                // system and neither app said it: a list of rows is not that,
                // because reading five rows and concluding none of them is
                // asking anything is work somebody redoes every time they open
                // the app — which is the loop the anxiety runs in.
                //
                // AND IT GOES WHERE IT POINTS. "One machine needs a look · deb132"
                // named the machine and offered no way to it, so the person
                // switched tab and scrolled to find the card it had just named.
                // One unwell machine opens its page; several open the list.
                // SAID WHERE IT IS SEEN. An admin viewing as a member is looking
                // at a smaller fleet than theirs, and a list that quietly shows
                // less is the claim this app keeps refusing to make.
                if settings.viewAsMember {
                    HStack(spacing: Design.Space.insideTight) {
                        Text("Viewing as a member")
                            .fleetType(.bodySmall)
                            .foregroundStyle(Design.Palette.ink)
                        Spacer(minLength: 0)
                        Button("Switch back") { settings.viewAsMember = false }
                            .fleetType(.bodySmall)
                            .frame(minHeight: 44)
                    }
                    .fleetCard(radius: Design.Radius.row, padding: Design.Space.inside, fill: Design.Palette.inner)
                    .fleetRow()
                }
                let summary = Reassurance(sessions: sessions, hosts: fleetHosts, heard: hostsHeard)
                if summary.unwell.isEmpty {
                    ReassuranceBanner(summary: summary)
                        .fleetRow()
                } else {
                    Button {
                        showMachine(summary.unwell.count == 1 ? summary.unwell.first : nil)
                    } label: {
                        ReassuranceBanner(summary: summary)
                    }
                    .buttonStyle(.plain)
                    .accessibilityHint(openHint(summary.unwell))
                    .fleetRow()
                }
                // Eggs.swift: pulled four times in a minute. Under the assurance
                // line, where the pull happened and the eye is, in the dimmest
                // ink, and never on the line itself. It sat under the last card,
                // which on a fleet of any size is off screen while pulling, so
                // the one person it was written for never saw it.
                if let line = Eggs.pullLine(pulls) {
                    Text(line)
                        .fleetType(.bodySmall)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fleetRow()
                }
                // THE ONBOARDING ASK, under the line that says whether anything
                // needs you. A session runs on its starter's own Claude account,
                // and a runner started with none kept refused the session it was
                // started for, with nothing on the way there having asked.
                if !claudePutOff, claude == .missing || claude == .needsGitHub,
                   settings.configured, !Demo.isActive(settings.coordinatorURL) {
                    ClaudeSetupCard(settings: settings) { claudePutOff = true }
                        .fleetRow()
                }
                if !status.isBlank {
                    // THE COORDINATOR'S OWN WORDS, on an inner surface rather
                    // than a card: this is evidence quoted from somewhere else,
                    // and it should not look like something this screen said.
                    // A START THAT WAITS FOR APPROVAL, OR STOPPED AT A BUDGET,
                    // is its sentence in full and what can be done about it
                    // (RefusedStartView). It wears the attention ring only
                    // when the approval is this person's to give: that is
                    // the one card here asking them something.
                    // A REFUSAL LEADS WITH ITS TITLE (statusTitle), the one to
                    // three words for its code, and keeps the sentence under
                    // Details, collapsed: the row says the verdict, the
                    // mechanism waits to be asked for (docs/design-system.md,
                    // Words). Same as Android.
                    if let refusedStart, let lastStart, refusedStart.text == status {
                        RefusedStartView(settings: settings, refused: refusedStart) { startInBackground(lastStart) }
                            .fleetCard(radius: Design.Radius.row, padding: Design.Space.inside,
                                       ring: refusedStart.mine != nil ? Design.Palette.attention.opacity(0.55) : Design.Palette.ring,
                                       fill: Design.Palette.inner)
                            .fleetRow()
                    } else if let statusTitle {
                        VStack(alignment: .leading, spacing: Design.Space.hair) {
                            Text(statusTitle)
                                .fleetType(.body)
                                .foregroundStyle(Design.Palette.ink)
                            DisclosureGroup("Details") {
                                Text(status)
                                    .fleetType(.labelMono)
                                    .foregroundStyle(Design.Palette.ink)
                                    .textSelection(.enabled)
                            }
                            .fleetType(.label)
                            .frame(minHeight: 44)
                        }
                        .fleetCard(radius: Design.Radius.row, padding: Design.Space.inside,
                                   fill: Design.Palette.inner)
                        .fleetRow()
                    } else {
                        Text(status)
                            .fleetType(.labelMono)
                            .foregroundStyle(Design.Palette.ink)
                            .textSelection(.enabled)
                            .fleetCard(radius: Design.Radius.row, padding: Design.Space.inside,
                                       fill: Design.Palette.inner)
                            .fleetRow()
                    }
                }
                // WHAT IS WAITING, because a queue nobody can see is not a
                // queue — it is a surprise arriving later. The count is enough:
                // each command says what it is when it lands, and a list of
                // them here would be a second inbox to read. Where it waits
                // and what sends it (Outbox) is mechanism, not news.
                if !outbox.waiting.isEmpty {
                    Label(
                        outbox.waiting.count == 1
                            ? "1 action waiting to send."
                            : "\(outbox.waiting.count) actions waiting to send.",
                        systemImage: "tray.full"
                    )
                    .fleetType(.bodySmall)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fleetCard(radius: Design.Radius.row, padding: Design.Space.inside,
                               fill: Design.Palette.inner)
                    .fleetRow()
                }
                // AND WHAT WAS NOT SENT. A held command that outlived its twelve
                // hours used to be deleted on the next flush, so a start queued
                // on the train was simply gone the next afternoon and the list
                // got shorter: a queue that forgets is a queue that lies
                // (Outbox). Each stays, in the person's own words, until they
                // dismiss it. One row per command, because "2 expired" names
                // nothing anybody can act on.
                ForEach(outbox.expired) { entry in
                    HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
                        VStack(alignment: .leading, spacing: Design.Space.hair) {
                            Text("Not sent: \(entry.summary)")
                                .fleetType(.bodySmall)
                                .foregroundStyle(Design.Palette.attention)
                            Text("Held for more than 12 hours with no connection, so it was not sent. Ask again if you still want it.")
                                .fleetType(.label)
                                .foregroundStyle(Design.Palette.inkDim)
                        }
                        Spacer(minLength: 0)
                        Button("Dismiss") { outbox.drop(entry.id) }
                            .fleetType(.label)
                            .frame(minHeight: 44)
                    }
                    .fleetCard(radius: Design.Radius.row, padding: Design.Space.inside,
                               fill: Design.Palette.inner)
                    .fleetRow()
                }
                Group {
                    if sessions.isEmpty && !busy {
                        // ContentUnavailableView rather than a grey sentence:
                        // it is the system's empty state, so it inherits the
                        // spacing, the type and the behaviour every other app
                        // on the phone uses for the same situation.
                        // TWO DIFFERENT EMPTY SCREENS, and they were one.
                        //
                        // Somebody new signs in, sees "Nothing is running" and
                        // a Start button, taps it, and is refused for want of a
                        // Claude account — having been told nothing about
                        // needing one. That is the whole of onboarding
                        // somebody who is not the person who built this: the
                        // first screen is confident and the second one is a
                        // refusal.
                        //
                        // A person with nowhere to run anything is not looking
                        // at an empty list, they are looking at a setup step.
                        if needsSetup {
                            ContentUnavailableView {
                                Label("Set up Claude to start sessions", systemImage: "person.badge.key")
                            } description: {
                                Text("Sessions use your Claude account. You sign in once.")
                            } actions: {
                                // THE VAULT'S CLAUDE ROWS, the same as Set up
                                // Claude everywhere else: one login a person,
                                // not one a machine.
                                NavigationLink("Set up Claude") {
                                    ClaudeSetupView(settings: settings)
                                }
                            }
                        } else {
                            // The title is the whole of it: the reassurance
                            // line above has already said nothing is running.
                            ContentUnavailableView {
                                Label("No sessions", systemImage: "moon.zzz")
                            } actions: {
                                Button("Start one") { showingStart = true }
                                    .disabled(!settings.configured)
                            }
                        }
                    }
                }
                .fleetRow()
                // ONLY A SESSION THAT IS ASKING IS A CARD; THE REST ARE ROWS.
                //
                // Every session was the same tall card with its own Stop and
                // Remote Control, so a calm fleet of eight was eight control
                // panels and the one asking a question differed from the
                // others only by its ring. Now the sessions with a question
                // come first, as cards, in the order the fleet sent them, and
                // every other session is a row under them in the same order:
                // the list's only buttons are answers.
                //
                // STOP, RESUME, FILES, OUTPUT AND FORGET ARE ON THE SESSION'S
                // PAGE, and only there. Stop and Resume were one tap from the
                // list and are now two; that is the trade, made on purpose
                // (docs/app-parity.md). No sort is added here: the fleet's
                // order is kept within each group.
                ForEach(sessions.filter { $0.prompt != nil }) { session in
                    AskCard(session: session, busy: busy,
                            open: { opened = session },
                            answer: { option in
                                await act {
                                    try await fleet.answer(session.name, option: option,
                                                           promptId: session.prompt?.id, host: session.hostId)
                                }
                            })
                        .fleetRow()
                }
                // THE ROWS ARE ONE LIST ROW, so they sit together with a
                // hairline between each and none of the card spacing the
                // List puts between its own rows. Each still arrives, leaves
                // and moves under the `withAnimation` in refresh().
                let calm = sessions.filter { $0.prompt == nil }
                if !calm.isEmpty {
                    VStack(spacing: 0) {
                        ForEach(calm) { session in
                            if session.id != calm.first?.id { RowHairline() }
                            // A BUTTON THAT SETS `opened`, NOT A NavigationLink.
                            // A link inside a List row is given a disclosure
                            // chevron by the List, on top of the one the row
                            // draws for itself, so every session read "› ›"
                            // the first time these screens ran on a phone. A
                            // button gets nothing added, and the page is
                            // pushed by the one destination below, the same
                            // one a tapped notification uses.
                            ListRow(mark: session.rowMark, tone: session.rowTone, name: session.label,
                                    state: rowState(session), rest: rowRest(session),
                                    action: { opened = session })
                        }
                    }
                    .fleetRow()
                }
            }
            // A STACK OF CARDS, NOT A TABLE. `.plain` drops the grouped
            // list's inset panels and grey separators — every one of which
            // draws a box the design says should not be there — and the rows
            // put themselves on cards instead. The ground is ours rather than
            // the system's, so the cards have something to sit above.
            .listStyle(.plain)
            .listRowSpacing(Design.Space.groupTight)
            .scrollContentBackground(.hidden)
            .background(Design.Palette.bg)
            .refreshable {
                pulls.append(Date().timeIntervalSince1970)
                await refresh()
            }
            // Asked again when the fleet or this phone's GitHub sign-in changes,
            // and whenever the list comes back into view, which is how a login
            // kept on the setup page takes the card away.
            .task(id: "\(settings.credential)|\(settings.githubSignIn)") { claude = await claudeKept(settings) }
            .onAppear { Task { claude = await claudeKept(settings) } }
            // FELT, NOT ONLY SEEN. Stop, Resume and an answer each say whether
            // the fleet took them, in the hand, because this is read on a phone
            // held at arm's length at night and a quoted reply at the top of a
            // list is easy to miss. A refusal feels different from a yes.
            .sensoryFeedback(.success, trigger: accepted)
            .sensoryFeedback(.error, trigger: refused)
            // The product is called Fleetwright; this said "agent-fleet",
            // which is the repository. A person who installed one app and is
            // looking at another name has to work out whether they are the
            // same thing, and the answer being yes does not make the question
            // free. Android has always said Fleetwright.
            .navigationTitle("Fleetwright")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    // THE BIN, IN THE TOOLBAR RATHER THAN OVER THE LIST. It was
                    // a glass capsule pinned to the bottom edge — which is
                    // where the tab bar now lives, so two floating controls
                    // fought for one corner and the bin sat on top of the last
                    // session in the list.
                    //
                    // The toolbar is where a secondary action belongs once
                    // there is somewhere for the primary ones to live, and it
                    // takes the place of the Settings button that a Settings
                    // TAB made redundant.
                    NavigationLink {
                        RecycleBinView(settings: settings, hosts: fleetHosts) {
                            Task { await refresh(keepStatus: true) }
                        }
                    } label: {
                        Label("Bin", systemImage: "trash")
                    }
                    // A BADGE, NOT "Bin (3)". On the Duo's side bar an item is its
                    // symbol, and a count written into the title would vanish
                    // there; a badge stays on the symbol in every arrangement.
                    .badge(binCount)
                }
                // WHAT HAPPENED WHILE THE APP WAS CLOSED, beside the bin. It
                // was a section of Settings, which is the last place anybody
                // looks for news about their sessions and machines.
                ToolbarItem(placement: .topBarLeading) {
                    NavigationLink {
                        ActivityView(settings: settings)
                    } label: {
                        Label("Recent activity", systemImage: "clock.arrow.circlepath")
                    }
                    .disabled(!settings.configured)
                }
                ToolbarItem(placement: .topBarTrailing) {
                    // Opens the sheet rather than starting immediately. The
                    // one-tap start is still there — leaving the sheet blank
                    // and pressing Start is the same thing — but a session
                    // nobody described is one nobody recognises in a week.
                    // A symbol as well as the word, so it can stand in the
                    // Duo's vertical bar: a text-only item cannot.
                    Button { showingStart = true } label: {
                        Label("New session", systemImage: "plus")
                    }
                        .disabled(busy || !settings.configured)
                }
            }
            .sheet(isPresented: $showingStart) {
                // The sheet gathers what to start and hands it up. It does not
                // wait for the answer — see startInBackground.
                StartSheet(settings: settings, onStart: startInBackground)
            }
            // Again when the view changes: the same list, answered as somebody else.
            // The first one is also what opens the session a notification
            // named before this list was drawn (see the tap, below).
            .task(id: settings.viewAsMember) { await refresh() }
            // AND WHEN THE APP COMES BACK. The fleet may have moved while the
            // phone was in a pocket; refresh re-lists and sends what was held,
            // and keeps whatever reply is on screen.
            .onReceive(NotificationCenter.default.publisher(for: .becameActive)) { _ in
                Task { await refresh(keepStatus: true) }
            }
            // The list a notification tap lands on should be the list as it is
            // now, not as it was when the phone went in a pocket, AND THE
            // SESSION THE NOTIFICATION WAS ABOUT SHOULD BE OPEN. A buzz says
            // "bigjob is back at its prompt"; landing on a list of twelve and
            // finding bigjob in it is the search the notification existed to
            // save. The name is held (NotificationRoute), and the page is
            // pushed once the fresh list confirms the session is still there
            // (openTapped, where every refresh ends).
            //
            // A TAP WHILE THIS LIST IS ALIVE refreshes it, here. A tap from
            // BEFORE it was drawn changes nothing this can see: a launch from
            // the notification, or an app opened on Machines or You, whose
            // session list is not made until its tab is shown. That one is
            // opened by the refresh this list starts with, which is why the
            // name is held and not announced.
            .onChange(of: route.taps) { _, _ in
                Task { await refresh() }
            }
            .navigationDestination(item: $opened) { session in
                SessionView(fleet: fleet, initial: session, resumeKept: resumeKept(session), opensPorts: opensPorts(session), machineEgress: machineEgress(session), machineSeen: machineSeen(session), machineAllow: machineAllow(session),
                            onChange: { await refresh(keepStatus: true) })
                    // A NEW PAGE FOR A NEW SESSION. Beside the list (an iPad,
                    // an unfolded Duo) tapping another row put the other
                    // session's page where the first one was, and SwiftUI kept
                    // the first one's state there: the page copies its session
                    // in once, so it went on showing the session opened first
                    // and every other row looked as if it did not take the tap.
                    // Keyed on the session, the page is built afresh for each.
                    .id(session.id)
            }
        }
    }

    /// What tapping the reassurance line does, for VoiceOver.
    private func openHint(_ unwell: [String]) -> String {
        unwell.count == 1 ? "Opens \(unwell[0])" : "Opens the machines"
    }

    /// The session whose page is open, or nil on the list. Every way in sets
    /// it: a row, the title of a card that is asking, and a tapped
    /// notification. One destination pushes the page for all three.
    @State private var opened: Fleet.Session?

    /// One queue for the screen, not one per computed Fleet — the whole point
    /// is that it outlives the request that failed.
    @State private var outbox = Outbox()
    private var fleet: Fleet { Fleet(settings: settings, outbox: outbox) }

    /// Try everything held, now that the fleet has just answered.
    ///
    /// ON REFRESH, NOT ON A TIMER. A timer retries into an outage; a refresh is
    /// the moment we have just learned the fleet is reachable, and it happens
    /// when the app opens, is pulled, a notification is tapped, or the app
    /// comes back to the foreground (FleetwrightApp posts `.becameActive`;
    /// this comment used to claim the last one while nothing did it).
    /// Returns how many were sent, and does NOT refresh.
    ///
    /// The first version called refresh() at the end, and refresh() calls this
    /// — mutual recursion that happened to terminate because the second pass
    /// found an empty queue. "Happens to terminate" is not a property to ship;
    /// the caller re-lists instead.
    @discardableResult
    private func flushOutbox() async -> Int {
        await outbox.flush { entry in
            do {
                let reply = try await fleet.resend(entry)
                // A REFUSAL COUNTS AS DELIVERED. The fleet answered — "that
                // session is gone", "you cannot stop that" — and holding a
                // command it has already judged would retry it forever.
                if reply.ok == false, let text = reply.text {
                    status = text
                    statusTitle = reply.refusalTitle
                }
                return .success(())
            } catch {
                return .failure(error)
            }
        }
    }

    /// - Parameter keepStatus: keep whatever is already on screen if the list
    ///   call succeeds. Set after an action, whose reply text is the only
    ///   confirmation the coordinator ever gives — a plain refresh would wipe
    ///   "Started cc-brave-otter." a few hundred milliseconds after it appeared.
    /// Start a session without making anybody watch it happen.
    ///
    /// THE SHEET CLOSES IMMEDIATELY. Starting takes the host up to a minute —
    /// a container, a fresh volume, credentials, and the Remote Control check
    /// — and the two previous attempts at this were wrong in the same
    /// direction: first a greyed-out button that looked like a hang, then a
    /// spinner that explained the wait. Explaining a wait is still a wait.
    ///
    /// Nobody needs to be present for it, so the answer arrives as a
    /// notification and the person gets their phone back.
    ///
    /// The task is owned HERE rather than in the sheet, because a task tied to
    /// a dismissed view is one that may not finish — and this is a mutating
    /// request that has already left.
    private func startInBackground(_ request: StartRequest) {
        // ON A MACHINE THAT DOES NOT EXIST YET. The coordinator holds the
        // session with the dispatch and starts it when the runner joins, so
        // this returns long before there is a session, and says so. The
        // session's own notification, with its link, is what arrives later.
        if let platform = request.platform {
            // "New macOS machine" reads as "a new macOS machine" in a
            // sentence: only the first letter changes case.
            let label = request.imageLabel ?? newMachineChoices.first { $0.platform == platform }?.label ?? "New machine"
            let lowered = label.prefix(1).lowercased() + label.dropFirst()
            status = platform == "lab"
                ? "Making a \(lowered) in a lab of its own. Your session starts when it's ready."
                : platform == "vm"
                ? "Making a \(lowered). Your session starts when it's ready."
                : "Starting a \(lowered) on GitHub. Your session starts when it's ready."
            var start: [String: String] = [:]
            if let title = request.title { start["title"] = title }
            if let brief = request.brief { start["brief"] = brief }
            if let mode = request.mode { start["mode"] = mode }
            if let task = request.task { start["task"] = task }
            // ITS CHECKPOINT SETTING, held with the rest and signed into the
            // grant for the start this becomes (Fleet.heldStartKeys).
            if let checkpoint = request.checkpoint { start.merge(checkpoint.params) { _, new in new } }
            Task {
                do {
                    let reply = try await Fleet(settings: settings)
                        .provision(platform: platform, minutes: request.minutes, start: start, template: request.template,
                                   network: request.network, group: request.group, image: request.runnerImage)
                    let text = reply.text ?? "Asked for it."
                    // TITLED BY WHICH REFUSAL (Fleet.Reply.refusalTitle), with
                    // the coordinator's sentence as the body: "No machine
                    // available" and "Not your machine" are different news,
                    // and one title for every refusal made them the same.
                    let title: String? = reply.ok == false ? reply.refusalTitle : nil
                    await MainActor.run { status = text; statusTitle = title }
                    LocalNotice.post(title: title ?? "Machine on its way", body: text)
                } catch {
                    let text = error.localizedDescription
                    await MainActor.run { status = text; statusTitle = nil }
                    LocalNotice.post(title: "Could not ask for a machine", body: text)
                }
                await refresh(keepStatus: true)
            }
            return
        }
        // SAID DIFFERENTLY WHEN IT HAS NOTHING TO DO, because "ready" reads as
        // "working" and only one of these is. A session with no profile is
        // waiting for a person, and somebody who walks away expecting output
        // comes back to an empty prompt.
        status = request.profile == nil && request.task == nil
            ? "Starting a session. It will come up idle, waiting for you."
            : "Starting a session. You will get a notification when it is ready."
        // Kept, so a start that waits for approval can be sent again as it was.
        refusedStart = nil
        lastStart = request
        Task {
            do {
                let reply = try await Fleet(settings: settings).start(
                    name: nil,
                    title: request.title,
                    brief: request.brief,
                    mode: request.mode,
                    host: request.host,
                    profile: request.profile,
                    secret: request.secret,
                    task: request.task,
                    spawn: request.spawn,
                    checkpoint: request.checkpoint,
                    engines: request.engines,
                    member: request.member
                )
                let text = reply.text ?? "Started."
                await MainActor.run {
                    status = text
                    statusTitle = reply.ok == false ? reply.refusedStartTitle : nil
                    refusedStart = RefusedStart(reply)
                }
                // BY WHAT THE FLEET SAID, not by whether it answered. A refusal
                // is an answer, and "Session ready" over "unknown (connected,
                // no health report yet)" told somebody to go and look at a
                // session that did not exist. And by WHICH refusal: one that
                // is a setting on the machine is titled as that, not as a
                // failure to try again (Fleet.Reply.refusedStartTitle).
                LocalNotice.post(title: reply.ok == false ? reply.refusedStartTitle : "Session ready", body: text)
            } catch {
                // A TIMEOUT IS NOT A FAILURE: `start` is mutating and carries
                // an idempotency key, so the session may well exist. Saying
                // "failed" would send somebody to start a second one — and the
                // second would be a second session, because a retry mints a
                // new key.
                let timedOut = (error as NSError).code == NSURLErrorTimedOut
                let text = timedOut
                    ? "Not sure it started. Pull to refresh."
                    : error.localizedDescription
                await MainActor.run { status = text; statusTitle = nil }
                LocalNotice.post(title: timedOut ? "Session may be starting" : "Could not start a session", body: text)
            }
            await refresh(keepStatus: true)
        }
    }

    private func refresh(keepStatus: Bool = false) async {
        guard settings.configured else { return }
        busy = true
        defer { busy = false }
        // WHEN THE FLEET WAS ASKED, and whether it answered with a list, for
        // the session a tapped notification named (openTapped, at the end).
        let asked = Date()
        var listed = false
        // THE BIN'S HOSTS DO NOT DEPEND ON THE SESSION LIST, so they are asked
        // for at the same time rather than after it. Started here and awaited
        // below, which is where the answer is used.
        async let reporting = fleet.fleetHosts()
        do {
            let reply = try await fleet.list()
            // A CARD MOVES TO WHERE IT NOW BELONGS. A session that started
            // asking goes to the top, a new one arrives, a forgotten one
            // leaves; with nothing animating, each of those was a list that
            // silently became a different list. Nil under Reduce Motion.
            withAnimation(Design.Motion.settle(reduceMotion)) { sessions = reply.sessions ?? [] }
            listed = reply.ok != false
            // The fleet just answered, so anything held can go now — and if
            // any of it landed, the list we just fetched is already out of
            // date. One extra list, not a second refresh: refresh calls this.
            if reply.ok != false, await flushOutbox() > 0 {
                // `as? [Fleet.Session]` did nothing — the value is already
                // that type, optional — and the compiler said so. Binding it
                // says the same thing and says it once.
                if let fresh = try? await fleet.list().sessions {
                    withAnimation(Design.Motion.settle(reduceMotion)) { sessions = fresh }
                }
            }
            // A failure is shown, never swallowed: "nothing here" and "I could
            // not reach the coordinator" look identical otherwise, and they are
            // completely different problems.
            if reply.ok == false {
                status = reply.text ?? ""
                statusTitle = reply.refusalTitle
            } else if !keepStatus {
                status = ""
                statusTitle = nil
            }
        } catch {
            status = error.localizedDescription
            statusTitle = nil
        }
        // THE BIN'S CONTENTS, which `list` does not carry: a bin entry is not
        // a session, it is a session that stopped being one. A separate
        // statement on purpose — a fleet call that fails must not blank the
        // session list that already arrived, and an empty bin and an
        // unreachable coordinator are allowed to look the same HERE because
        // the sessions above have already said which it was. HEARD is what the
        // reassurance line reads: a failed ask with nothing held leaves it
        // unheard, and said, rather than a list that is empty for no reason.
        do {
            fleetHosts = try await reporting
            hostsHeard = true
        } catch {
            // The verdict, then the error on its own line: it is quoted
            // evidence, not the sentence.
            if !hostsHeard && status.isEmpty { status = "Couldn't load machines.\n\(error.localizedDescription)" }
        }
        openTapped(asked: listed ? asked : nil)
    }

    /// Open the session a tapped notification named, if this list holds it.
    ///
    /// WHERE EVERY REFRESH ENDS, so it does not matter which came first, the
    /// tap or the list: a tap on a drawn list refreshes it, and a tap from
    /// before the list existed waits for the refresh the list starts with.
    /// `asked` is when the fleet was asked for the list it answered with, or
    /// nil when it did not answer with one; NotificationRoute.takeSession
    /// says what each means for a name that is not in it, and how long a
    /// name waits.
    private func openTapped(asked: Date?) {
        if let name = route.takeSession(among: sessions.map(\.name), asked: asked),
           let session = sessions.first(where: { $0.name == name }) {
            opened = session
        }
    }

    /// Why a session is not offered Resume, as its machine last reported, or
    /// nil where it is. A machine missing from the list has said nothing this
    /// can read, so Resume stays and the fleet's answer says why if it is no.
    private func resumeKept(_ session: Fleet.Session) -> String? {
        fleetHosts.first { $0.hostId == session.hostId }?.resumeKept
    }

    /// Whether this row would claim a Resume the fleet refuses this person:
    /// stopped, resumable, and on a machine that keeps it for its admin.
    private func resumeIsKept(_ session: Fleet.Session) -> Bool {
        session.status == "stopped" && session.isResumable && resumeKept(session) != nil
    }

    /// A row's state words: the session's own sentence (Fleet.Session.stateSentence),
    /// with one exception. "Stopped · can be resumed" is true for whoever may
    /// resume it, and where the fleet would refuse this person it is a claim
    /// with no answer behind it (C-5), so the row says "Stopped" and who can.
    private func rowState(_ session: Fleet.Session) -> String {
        resumeIsKept(session) ? "Stopped" : session.stateSentence
    }

    /// The rest of a row's second line: where, how long, and the engine when
    /// it is not Claude Code. Nothing else: the name, the workspace, the
    /// account and the context count are on the session's page.
    private func rowRest(_ session: Fleet.Session) -> String {
        // THE VERDICT, IN PLACE OF A RESUME THE FLEET WOULD REFUSE (C-2): the
        // machine runs sessions without the sandbox, or has not said, and this
        // person does not administer it. The sentence (`resumeKept`) is the page's.
        let kept: String? = resumeIsKept(session) ? Fleet.FleetHost.resumeKeptRow : nil
        return [kept, session.hostId, session.age, session.engineOnRow]
            .compactMap { $0 }
            .joined(separator: " · ")
    }

    /// Whether this session's machine opens its sessions' ports for a phone
    /// (Fleet.FleetHost.opensSessionPorts).
    private func opensPorts(_ session: Fleet.Session) -> Bool {
        fleetHosts.first { $0.hostId == session.hostId }?.opensSessionPorts == true
    }

    /// What the session's machine says its sessions reach now, for the
    /// session's internet line (EgressWords.sessionLine). Nil where the
    /// machine has not said.
    private func machineEgress(_ session: Fleet.Session) -> String? {
        fleetHosts.first { $0.hostId == session.hostId }?.health?.egress
    }

    /// The sites the session's machine says its sessions reached, for the
    /// session's line (EgressSites.sessionLine). Nil where it has not said.
    private func machineSeen(_ session: Fleet.Session) -> Fleet.HostHealth.EgressSeen? {
        fleetHosts.first { $0.hostId == session.hostId }?.health?.egressSeen
    }

    /// What the session's machine says of allowing a site from a phone
    /// (EgressAllow), for the sites its line opens. Nil where it has not said.
    private func machineAllow(_ session: Fleet.Session) -> EgressAllow.Machine? {
        EgressAllow.machine(fleetHosts.first { $0.hostId == session.hostId })
    }

    /// Run one verb and quote what came back.
    ///
    /// `nothingSaid` is for the verbs whose whole job is to bring text back. A
    /// reply of forty blank lines used to be quoted verbatim — see
    /// `String.isBlank` — and trimming it alone would leave the opposite
    /// problem, a button that does nothing visible when it is pressed. Most
    /// verbs do not need it: their answer is the list refreshing underneath.
    private func act(nothingSaid: String? = nil, _ work: () async throws -> Fleet.Reply) async {
        busy = true
        do {
            // TRIMMED, not merely tested. A host that still pads its reply
            // would otherwise draw its card with a screenful of empty rows
            // above and below the one line worth reading.
            let reply = try await work()
            let said = (reply.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            status = said.isEmpty ? (nothingSaid ?? "") : said
            statusTitle = reply.ok == false ? reply.refusalTitle : nil
            if reply.ok == false { refused += 1 } else { accepted += 1 }
        } catch {
            status = error.localizedDescription
            statusTitle = nil
            refused += 1
        }
        busy = false
        await refresh(keepStatus: true)
    }
}

/// A session that is asking something: the one kind of card on this list.
///
/// It was every session's card, with a status chip, Stop or Resume, and Remote
/// Control, so it carried the same controls whether the session wanted a person
/// or not. Now only a session with a published prompt is drawn as one, and it
/// carries what answering needs: the question, its options, and Remote Control
/// when there is a link. Stop and Resume are on the session's page. The chip is
/// gone: the state sentence leads the meta line instead, in the same words a
/// row uses, so the phones and the console no longer disagree on words.
private struct AskCard: View {
    let session: Fleet.Session
    let busy: Bool
    /// Opens the session's page. The list pushes it, so the card holds no
    /// client and no page of its own.
    let open: () -> Void
    let answer: (Int) async -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// Whether the ring has taken on its tone. False for the first frame the
    /// card is on screen, so the ring moves from the hairline to attention as
    /// the card arrives, rather than arriving already lit: a session that
    /// started asking is a change of state, and it reads as one.
    @State private var lit = false

    /// A NEW QUESTION ON A CARD STILL ASKING unfolds from under the title it
    /// belongs to; under Reduce Motion it fades in where it will sit.
    private var questionArrives: AnyTransition {
        reduceMotion ? .opacity : .opacity.combined(with: .move(edge: .top))
    }

    /// The attention ring: the only card on the screen that ever wears
    /// anything but the hairline.
    private var ring: Color {
        lit ? Design.Palette.attention.opacity(0.55) : Design.Palette.ring
    }

    /// Where, how long, and whose account, after the state sentence: the
    /// questions about a session somebody started yesterday. The engine only
    /// when it is not Claude Code, and the account only when it is not the
    /// shared one, or every card would say the same thing.
    private var meta: String {
        var parts: [String] = []
        if let host = session.hostId { parts.append("on \(host)") }
        if let workspace = session.workspace { parts.append(workspace) }
        if let age = session.age { parts.append(age) }
        // STARTED AS A MEMBER: whose it runs as, in place of the account,
        // which for an agent is an address nobody holds.
        if let asMember = session.asMember {
            parts.append(asMember)
        } else if let account = session.account, account != "shared" {
            parts.append(account)
        }
        if let engine = session.engineOnRow { parts.append(engine) }
        // How full its window is, when the host read it. A count, not a bar:
        // the window's size is not something the host knows.
        if let context = session.contextLine { parts.append(context) }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            // THE TITLE IS THE WAY IN. A session is a subject and has a page
            // (SessionView): the pane, the state sentence, Stop, Resume,
            // Files, Output and Forget. The card answers; the page is where
            // to look and to act on the session itself.
            // A button and not a NavigationLink, for the reason on the rows:
            // the List adds a second chevron to a link.
            Button(action: open) {
                HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
                    Text(session.label)
                        .fleetType(.bodyStrong)
                        .foregroundStyle(Design.Palette.ink)
                    Image(systemName: "chevron.right")
                        .fleetType(.micro)
                        .foregroundStyle(Design.Palette.inkDim)
                        .accessibilityHidden(true)
                    Spacer(minLength: 0)
                }
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            // Both are shown when they differ: the title is what a person
            // recognises, the name is what everything else keys on.
            if session.label != session.name {
                Text(session.name).fleetType(.microMono).foregroundStyle(Design.Palette.inkDim)
            }
            // THE STATE, IN WORDS, AT THE HEAD OF THE META LINE, where the
            // chip's raw status ("awaiting-input") used to sit apart on the
            // title line. "Waiting for you · 12m" in the attention tone, then
            // the context in the dim ink, wrapping rather than cut off.
            HStack(alignment: .firstTextBaseline, spacing: 0) {
                Text(session.stateSentence)
                    .foregroundStyle(Design.Palette.attention)
                    .layoutPriority(1)
                if !meta.isEmpty {
                    Text(" · \(meta)")
                        .foregroundStyle(Design.Palette.inkDim)
                }
            }
            .fleetType(.micro)
            // WHAT IT IS ASKING, and the answer as a row of buttons.
            //
            // This is the whole point of a notification that carries the
            // question: reading it on a phone and being unable to answer is
            // the shape of the problem, not a smaller version of it. The
            // options are the ones the HOST published — an ordinal is sent,
            // never text.
            if let prompt = session.prompt, let options = prompt.options, !options.isEmpty {
                VStack(alignment: .leading, spacing: Design.Space.insideTight) {
                    if let question = prompt.question, !question.isEmpty {
                        // THE QUESTION IS THE TITLE HERE. It is why the
                        // notification arrived and why this row is at the top
                        // of the list; setting it in the same size as the row's
                        // own metadata was the app burying its own headline.
                        Text(question)
                            .fleetType(.title)
                            .foregroundStyle(Design.Palette.ink)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    ForEach(options) { option in
                        Button {
                            Task { await answer(option.index) }
                        } label: {
                            HStack(spacing: Design.Space.insideTight) {
                                // The ordinal, because an ordinal is what is
                                // sent — the label never leaves the box.
                                Text("\(option.index)")
                                    .fleetType(.labelMono)
                                    .foregroundStyle(Design.Palette.inkDim)
                                    .padding(.horizontal, Design.Space.insideTight)
                                    .padding(.vertical, Design.Space.hair)
                                    .background(
                                        Design.Palette.track,
                                        in: RoundedRectangle(cornerRadius: Design.Radius.chip,
                                                             style: .continuous)
                                    )
                                Text(option.label)
                                    .fleetType(.bodySmall)
                                    .foregroundStyle(Design.Palette.ink)
                                    .multilineTextAlignment(.leading)
                                Spacer(minLength: 0)
                            }
                            // 44pt, whatever the label's length: this is the
                            // control the whole notification exists to offer.
                            .frame(minHeight: 44)
                            .padding(.horizontal, Design.Space.inside)
                            .background(
                                Design.Palette.inner,
                                in: RoundedRectangle(cornerRadius: Design.Radius.row,
                                                     style: .continuous)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: Design.Radius.row, style: .continuous)
                                    .strokeBorder(Design.Palette.ring, lineWidth: 1)
                            )
                        }
                        .disabled(busy)
                        .buttonStyle(.plain)
                    }
                }
                .padding(.top, Design.Space.insideTight)
                // Keyed on the prompt, so a second question on a card that is
                // still asking replaces the first visibly rather than in place.
                .id(prompt.id)
                .transition(questionArrives)
            } else {
                // A permission dialog names a command, so without the fleet
                // switch its labels do not leave the machine. The meta line
                // already says it is waiting; this says why it cannot be
                // answered here, in the page's own sentence.
                Text("It's asking something this app can't show.")
                    .fleetType(.bodySmall)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
            }

            // ONE THING, at the height a thumb can hit: the way to drive the
            // session from Claude, when there is a link. Stop and Resume left
            // the list for the session's page; an answer is the only other
            // control a card offers, and its options are above.
            if let url = session.rcUrl, let link = URL(string: url) {
                // The button that turns a notification into actually
                // driving the session. The same words as its page.
                Link("Continue in Remote Control", destination: link)
                    .fleetType(.bodySmall)
                    .buttonStyle(.borderless)
                    .frame(minHeight: 44)
            }
        }
        .fleetCard(radius: Design.Radius.cardSmall, ring: ring)
        // THE RING TAKES ON THE TONE as the card arrives, rather than arriving
        // already lit, and a new question unfolds: the one card asking
        // something comes forward. Both are crossfades or nil under Reduce
        // Motion (questionArrives).
        .animation(Design.Motion.change, value: lit)
        .animation(Design.Motion.change, value: session.prompt?.id)
        .onAppear { lit = true }
    }
}

private extension Fleet.Session {
    /// A row's mark: a symbol, so the state is a shape as well as a word.
    /// The same symbols the status chip used, which is what a person already
    /// knows; waiting for a person is the bubble whatever the raw status.
    var rowMark: String {
        if isWaitingOnYou { return "exclamationmark.bubble.fill" }
        switch status {
        case "running": return "play.circle.fill"
        case "stopped": return "pause.circle"
        // A stop sign, not a tick: an ended session may have crashed.
        case "ended": return "stop.circle"
        default: return "questionmark.circle"
        }
    }

    /// The tone of a row's mark and state words, which only ever agrees with
    /// the words. "Working" is `active`, "Waiting for you" is `attention`,
    /// everything else is `inkDim`.
    ///
    /// `active` is a sky blue rather than the app's accent: the accent means
    /// "you can tap this", and a state is not an action. NOT `ok` for an ended
    /// session: a crash and a success both end as "ended", and green would
    /// claim the one this cannot know (C-5). And not `idle`, which is a tone
    /// for a mark rather than for words and fails 4.5:1 as text in light;
    /// `inkDim` is the palette's own colour for "stopped" and clears it on the
    /// ground in both themes (6.3:1 dark, 5.6:1 light).
    var rowTone: Color {
        if isWaitingOnYou { return Design.Palette.attention }
        // Exactly when stateSentence says "Working": running, not at its own
        // prompt, and not quiet for five minutes or more.
        if isRunning, atRest != true, idleFor == nil { return Design.Palette.active }
        return Design.Palette.inkDim
    }
}

/// Editing the words Siri will recognise.
///
/// Deliberately plain. This is a list somebody visits twice — once to add
/// "dev", once more a month later — and anything cleverer than a list and a
/// text field is design nobody asked for on a screen nobody looks at.
struct SessionKindsView: View {
    /// Passed in only so the task picker can ask the fleet what profiles exist.
    /// A TEXT FIELD WOULD HAVE BEEN SMALLER AND WRONG: a mistyped profile name
    /// saves fine, pre-fills nothing, and the kind quietly starts idle sessions
    /// forever — a setting that looks applied and is not, which is the exact
    /// shape this app keeps paying for.
    let settings: Settings

    @State private var kinds: [SessionKind] = SessionKinds.all()
    @State private var newWord = ""
    @State private var profiles: [Fleet.Profile] = []

    var body: some View {
        Form {
            Section {
                ForEach($kinds) { $kind in
                    VStack(alignment: .leading, spacing: 6) {
                        TextField("Word", text: $kind.word)
                            .autocorrectionDisabled()
                            .textInputAutocapitalization(.never)
                            .fleetField()
                        TextField("Title prefix (optional)", text: $kind.titlePrefix)
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                            .fleetField()
                        // HOW A START OF THIS KIND RUNS. The machine's setting
                        // saves no mode, so the machine's own setting decides;
                        // prompts on asks for them wherever it starts.
                        // Bypassing is not offered here: a spoken start has no
                        // screen to show the machine's setting on, and a
                        // machine set to ask refuses it. A kind saved with it
                        // before still shows it, so what it holds is never
                        // drawn as something else (C-5).
                        Picker("Permissions", selection: $kind.mode) {
                            Text("Machine's setting").tag(String?.none)
                            Text("Permission prompts on").tag(String?.some("safe"))
                            if kind.mode == "dangerous" {
                                Text("Permissions bypassed").tag(String?.some("dangerous"))
                            }
                        }
                        .fleetType(.label)
                        // What the two choices do, under the picker they are
                        // in, once, and not in the section's footer with Siri.
                        Text("Machine's setting leaves it to the machine. Permission prompts on asks before each tool.")
                            .fleetType(.micro)
                            .foregroundStyle(Design.Palette.inkDim)
                        // Only when the fleet has answered with something. A
                        // picker whose only entry is "Nothing" is furniture,
                        // and on a fleet with no profiles it would be furniture
                        // that implies a feature is broken.
                        if !profiles.isEmpty {
                            Picker("Task", selection: $kind.profile) {
                                Text("Nothing — I will drive it").tag("")
                                ForEach(uniqueProfiles, id: \.self) { name in Text(name).tag(name) }
                            }
                            .fleetType(.label)
                        }
                    }
                }
                .onDelete { idx in
                    idx.map { kinds[$0].id }.forEach(SessionKinds.remove)
                    kinds.remove(atOffsets: idx)
                }
                TextField("Add a word", text: $newWord)
                    .autocorrectionDisabled()
                    .textInputAutocapitalization(.never)
                    .fleetField()
                // The page's one step forward, under its field rather than
                // beside it: a filled button the width of the page.
                Button("Add") {
                    let word = newWord.trimmingCharacters(in: .whitespaces)
                    guard !word.isEmpty else { return }
                    kinds.append(SessionKind(word: word))
                    newWord = ""
                    SessionKinds.save(kinds)
                }
                .buttonStyle(.fleetPrimary)
                .disabled(newWord.trimmingCharacters(in: .whitespaces).isEmpty)
            } header: {
                SectionHead("Words")
            } footer: {
                // What a word is for, and what a prefix does: the two things
                // somebody adding one needs. The permissions sentence is under
                // the Permissions picker, and the task picker speaks for itself.
                Text("Say \"start a dev session\". A prefix groups sessions: \"dev: refactor auth\".")
            }
        }
        // The design's page: its ground, and rows on it with a hairline between.
        .fleetPage()
        .navigationTitle("Session kinds")
        .task { profiles = (try? await Fleet(settings: settings).profiles()) ?? [] }
        // Saved on the way out rather than on every keystroke: this writes the
        // whole list, and doing that per character would rewrite it a hundred
        // times while somebody types one word.
        .onDisappear { SessionKinds.save(kinds) }
    }

    /// By NAME, deduplicated across hosts.
    ///
    /// A kind is a word somebody says, not a placement: two boxes may both have
    /// a profile called "reviewer", and a kind that pinned one of them would
    /// send "start a reviewer session" at a machine that happens to be busy.
    /// The start sheet resolves the host from where the file actually is.
    private var uniqueProfiles: [String] {
        Array(Set(profiles.map(\.name))).sorted()
    }
}


/// "signed in as a@b.com · max · Example Org", built a piece at a time.
///
/// A plain function rather than an expression in the view: a chain of `+`
/// with optional maps inside it is what made the Swift type checker give up
/// in #125, and that failure only appears on CI.
private func describeAccount(_ account: Fleet.HostHealth.Account) -> String {
    var parts: [String] = ["signed in as \(account.email ?? "unknown")"]
    if let plan = account.plan, !plan.isEmpty { parts.append(plan) }
    if let org = account.org, !org.isEmpty { parts.append(org) }
    return parts.joined(separator: " · ")
}

/// "forgotten · 3 days left", built a piece at a time rather than inline: a
/// chain of `+` over optionals is what made the Swift type checker give up in
/// #125, and that failure only shows up on CI.
private func describeBinned(_ item: Fleet.Binned) -> String {
    var parts: [String] = ["forgotten"]
    if item.title != nil { parts.append(item.name) }
    if let remaining = item.remaining { parts.append(remaining) }
    return parts.joined(separator: " · ")
}

/// "2 people · eli@example.com · max", or the fault when it is one.
///
/// ONE LINE OUT OF TWO THAT OVERLAPPED. The row used to print "signed in as
/// eli@example.com · max · eli@example.com's Organization" and, below it, "2
/// people can start sessions here" — the org repeating the address with a
/// suffix, and the count repeating the point in a full sentence.
///
/// The org is dropped when it is only the address again. Google and Anthropic
/// both name a personal organisation that way, so on a single-person account it
/// is guaranteed noise.
// NOT file-private: HostView renders the same sentence, and a second copy of
// it is how two screens start describing one fact differently.
func describeWhoCanStart(_ accounts: Int, account: Fleet.HostHealth.Account?,
                         runnerAuth: String? = nil, runner: Bool = false, holder: Bool = false,
                         holds: String? = nil, holdsKind: String? = nil) -> String {
    // A POOL'S OWN MACHINE RUNS NO SESSIONS, so nobody's account on it is not
    // a fault, and saying "sessions will not start" there was a false alarm.
    // It says which hypervisor it holds instead, where the fleet said.
    if holder { return describeHolder(holds: holds, kind: holdsKind) }
    // A RUNNER IS ASKED A DIFFERENT QUESTION. Nobody links an account on a
    // GitHub job; its sessions run on the login its owner keeps for runners or
    // on the runner repository's key, and the host says which. This line said
    // a Claude account was missing on a runner whose sessions would start,
    // beside the word "healthy".
    if accounts == 0 {
        switch runnerAuth {
        case "owner": return "Owner's Claude login"
        case "key": return "Repository API key"
        case "none": return "No Claude login or API key"
        default:
            // Cannot tell yet, which is not a fault (C-5).
            if runner { return "Getting Claude login…" }
        }
    }
    // THE ZERO CASE IS THE ONE FAULT HERE, and it is a row: the verdict, in the
    // attention colour its callers give it (whoCanStartIsFault). What it
    // means, that sessions cannot start until someone connects a Claude
    // account, is the machine page's sentence, not every row's.
    if accounts == 0 { return "No Claude account" }
    var parts: [String] = ["\(accounts) \(accounts == 1 ? "person" : "people")"]
    if let email = account?.email, !email.isEmpty { parts.append(email) }
    if let plan = account?.plan, !plan.isEmpty { parts.append(plan) }
    if let org = account?.org, !org.isEmpty, !org.hasPrefix(account?.email ?? "\u{0}") {
        parts.append(org)
    }
    return parts.joined(separator: " · ")
}

/// What a pool's own machine is, in place of who can start sessions on it,
/// when the fleet has not said which pool it holds: to anybody but the
/// pool's owner, from a holder that has not reported yet, and from a
/// coordinator too old to say. Cannot tell, so it names nothing (C-5). The
/// same words on both phones (test/holder-sessions-in-apps.test.js).
let holderLine = "Manages this pool. Runs no sessions."

/// WHICH HYPERVISOR a pool's own machine holds, as the fleet said it
/// (`holds` and `holdsKind`, core.js holdsFor): "Proxmox VE at
/// 10.69.10.10:8006". One owner's two, one for Xen Orchestra and one for a
/// Proxmox VE cluster, both said "Manages this pool", and the owner asked
/// "Which holder is for which hypervisor?". The address alone where the kind
/// was not said, by a coordinator from before it; nil where the address was
/// not, which is cannot tell. The same words on both phones
/// (test/holder-sessions-in-apps.test.js).
func holderHolds(_ address: String?, kind: String?) -> String? {
    guard let address, !address.isEmpty else { return nil }
    switch kind {
    case "xo": return "Xen Orchestra at \(address)"
    case "proxmox": return "Proxmox VE at \(address)"
    default: return address
    }
}

/// A pool's own machine on its card and its page, where another machine says
/// who can start a session on it: "Holds Proxmox VE at 10.69.10.10:8006. Runs
/// no sessions.", or holderLine where the fleet did not say which.
func describeHolder(holds: String?, kind: String?) -> String {
    guard let what = holderHolds(holds, kind: kind) else { return holderLine }
    return "Holds \(what). Runs no sessions."
}

/// The same fact on a calm machine's row, which has one line under its name
/// and draws no who-can-start line: it leads that line, before what the
/// machine runs. Without it a calm holder's row read like any other
/// machine's, and only one that wanted a look, and so was a card, said it
/// was a holder at all.
func holderRowWords(holds: String?, kind: String?) -> String {
    holderHolds(holds, kind: kind).map { "holds \($0)" } ?? "runs no sessions"
}

/// Make it again, offered on a pool's own machine's page: what it does, said
/// before the policy screen it opens. The sign-in it may ask for is that
/// screen's to say. The same words on both phones
/// (test/holder-sessions-in-apps.test.js).
let holderAgainTitle = "Make it again"
let holderAgainLine = "Replaces this machine with a fresh one. Its disk is erased."

/// Whether the who-can-start line adds anything. A box degraded with nobody's
/// account on it already says so in the fleet's reason above the line, and
/// the line said it a second time in other words.
func whoCanStartIsNews(_ accounts: Int, state: String?) -> Bool {
    !(accounts == 0 && state == "degraded")
}

/// Where this person's machines come from, as a row's status: the repository
/// in use, or that none is linked. How to link one is the screen's footer,
/// said once. The same words on both phones; test/runner-repo-in-apps.test.js
/// holds them together.
func describeRunnerRepoSetting(saved: String?, fleet: String?) -> String {
    if let saved { return "Using \(saved)" }
    if let fleet { return "Using the fleet's: \(fleet)" }
    return "Nothing linked"
}

/// What a runner repository check found, one answer per fact. "can't tell"
/// is kept apart from "no" (C-5): a personal GitHub token cannot see whether
/// the app is installed, and that is not the same as it not being installed.
func describeRunnerCheck(_ check: Fleet.RunnerRepoCheck) -> String {
    func word(_ value: Bool?) -> String { value.map { $0 ? "yes" : "no" } ?? "can't tell" }
    let machines = check.platforms.isEmpty ? "none" : check.platforms.joined(separator: ", ")
    return "Public: \(word(check.isPublic)) · GitHub app: \(word(check.installed)) · "
        + "Actions write: \(word(check.actionsWrite)) · Machines: \(machines)"
}

/// "5h 42% · resets in 2h · 7d 12%", or the reason there is no number.
///
/// EVERY FIGURE IS THE ENDPOINT'S. The percentages are what the account's own
/// usage endpoint said, the reset is its timestamp with the phone doing the
/// arithmetic, and a report with no answer says so in the host's words rather
/// than drawing 0% — which would be the one reading worse than nothing. Drawn
/// under "connected as you@…" on the credentials screen: an account's fact,
/// on the account's row, once. Same words as Android, held equal by
/// test/context-and-usage-in-apps.test.js.
func describeUsage(_ report: Fleet.Connections.UsageReport, now: Date = Date()) -> String {
    guard let windows = report.windows else {
        var line = "usage not reported"
        if let why = report.why, !why.isEmpty { line += " — \(why)" }
        return line
    }
    var parts: [String] = []
    if let used = windows.fiveHour?.used {
        parts.append("5h \(Int(used.rounded()))%")
        if let at = windows.fiveHour?.resetsAt, at > 0 { parts.append("resets in \(describeUntil(at, now: now))") }
    }
    if let used = windows.sevenDay?.used { parts.append("7d \(Int(used.rounded()))%") }
    if let used = windows.sevenDayOpus?.used { parts.append("Opus 7d \(Int(used.rounded()))%") }
    if let used = windows.sevenDaySonnet?.used { parts.append("Sonnet 7d \(Int(used.rounded()))%") }
    if parts.isEmpty { return "usage not reported" }
    return parts.joined(separator: " · ")
}

/// "now" / "9m" / "2h" / "3d" until an epoch-millisecond instant. Coarse: the
/// question is whether to wait, not when to set an alarm.
func describeUntil(_ epochMs: Double, now: Date = Date()) -> String {
    let seconds = epochMs / 1000 - now.timeIntervalSince1970
    if seconds <= 0 { return "now" }
    if seconds < 3600 { return "\(max(1, Int(seconds / 60)))m" }
    if seconds < 86_400 { return "\(Int(seconds / 3600))h" }
    return "\(Int(seconds / 86_400))d"
}

/// "0223f94 · 1 commit behind · rolling", or as much of it as is known.
///
/// THREE LINES COLLAPSED INTO ONE, in the order somebody asks the questions:
/// what is it running, is that current, and what will it take next. The channel
/// had a line of its own on every row — eleven words repeated per machine,
/// saying the same thing on all of them.
func describeRunning(_ host: Fleet.FleetHost) -> String {
    var parts: [String] = []
    if let head = host.health?.version?.head, !head.isEmpty { parts.append(head) }
    let behind = host.health?.updates?.appBehind ?? 0
    if let waiting = host.health?.version?.restartWaitingFor {
        // FIRST, because it is the one thing on this line somebody can act on
        // right now, and because every branch below it is about downloads.
        // A box can have nothing left to fetch and still be running an old
        // release: the fleet said "main-88 · up to date" about exactly that.
        parts.append("\(waiting) installed, restart waiting")
    } else if behind > 0 {
        parts.append("\(behind) commit\(behind == 1 ? "" : "s") behind")
    } else if let waiting = host.health?.updates?.release?.available {
        parts.append("\(waiting) waiting")
    } else if host.health?.updates?.appUpdatePending == true {
        // A migratable checkout is offered a move onto packaged releases. It
        // counts no commits and names no release version, so both branches
        // above are silent on it and it read as current with an Apply button —
        // a row contradicting its own button.
        parts.append("update waiting")
    } else if host.health?.updates?.incomplete != nil {
        // THE CODE IS CURRENT AND THE UPDATE IS NOT DONE. The host says which
        // part did not happen, on the machine's page; the row says only that
        // "up to date" would be a claim about the code alone.
        parts.append("last update incomplete")
    } else if host.health?.updates?.appStatusKnown == false {
        // "UP TO DATE" IS A CLAIM AND THIS IS WHERE IT WAS BEING INVENTED.
        // Every packaged box reports `appBehind: nil`, and a box that has never
        // reached GitHub reports `release.available: nil` — so the else below
        // fired on both, and a host nobody had successfully checked rendered as
        // current. Not knowing is its own state and it gets its own words.
        parts.append("update status unknown")
    } else if host.health?.version?.head != nil {
        parts.append("up to date")
    }
    if host.health?.version?.rootHalfBehind == true {
        // BESIDE THE BRANCH ABOVE, NOT INSTEAD OF IT. A box can be up to date
        // on what it downloads and runs, and still be taking every update
        // with a helper the installer never refreshed, so nothing root owns
        // follows the release. Both are true at once and the row says both.
        parts.append("update helper out of date")
    }
    if let channel = host.health?.channel, !channel.isEmpty {
        // Pinned is worth a word, because it is why the picker is missing.
        // Where it was fixed is the machine page's to say.
        parts.append(host.health?.channelPinned == true ? "\(channel) (fixed)" : channel)
    }
    return parts.isEmpty ? "version not reported" : parts.joined(separator: " · ")
}

/// Whether that line is a fault: nobody can start a session here. A runner
/// with its owner's login or its repository's key can, and one that has not
/// heard back yet cannot be judged.
func whoCanStartIsFault(_ accounts: Int, runnerAuth: String?, runner: Bool, holder: Bool = false) -> Bool {
    guard accounts == 0, !holder else { return false }
    switch runnerAuth {
    case "owner", "key": return false
    case "none": return true
    default: return !runner
    }
}

/// "No Claude account", or how many people have one here.
///
/// A function rather than a nested ternary inside the view, and NOT a style
/// preference: the host row's body grew past what the Swift type checker will
/// spend on one expression, and it failed here — on code that had not changed
/// — because this was the expression it happened to run out of time on. The
/// error names a line nobody edited, which is the whole difficulty with it.
private func describeAccounts(_ accounts: Int) -> String {
    if accounts == 0 { return "No Claude account" }
    if accounts == 1 { return "1 person can start sessions here" }
    return "\(accounts) people can start sessions here"
}

/// "running abc1234 · 3 commits behind", or "· up to date".
private func describeVersion(_ head: String, behind: Int) -> String {
    if behind <= 0 { return "running \(head) · up to date" }
    let plural = behind == 1 ? "commit" : "commits"
    return "running \(head) · \(behind) \(plural) behind"
}
