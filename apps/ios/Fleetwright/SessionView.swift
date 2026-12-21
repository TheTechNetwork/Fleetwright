import SwiftUI

/// One session, everything about it, on a page of its own.
///
/// WHY THIS EXISTS. The session row on the fleet screen carries the question
/// and its answers and a line of context, and stops there. It could not show
/// the one thing a person opening this app most often wants to see, which is
/// THE PANE: what the session has on its screen right now. iOS had a `peek`
/// verb on the client for months and no screen that called it, while Android
/// had a button that dropped a frozen copy into the status box. docs/plan.md
/// calls this "the one state the product exists for", and this is the screen
/// it asks for.
///
/// THE PAGE IS ITS SCREEN, WITH THE REPLY UNDER THE THUMB. This was a grouped
/// `List` of sections in a fixed order: the sentence, then whatever needed a
/// person, then the pane, then a section headed Actions. On a phone that put
/// the question above the screen it was asking about, so a person answered
/// before they had read, and a long question pushed the pane off the bottom
/// altogether; the tab bar sat under all of it. Now the pane is the body of
/// the page and the bottom edge, where the thumb already is, holds the way to
/// reply: the question and its answers when it is asking, Remote Control when
/// it runs and is not, Resume when it is stopped, and nothing at all when
/// there is nothing to reply to. Read first, then decide, and the decision is
/// in the same place every time (docs/psychology.md, §1).
///
/// TOP TO BOTTOM. The state sentence, in the title size, so the answer to
/// "what is it doing" is the first thing on the page; the facts under it; the
/// engine; the pane; the page's own actions on one line with no heading; the
/// result. Then the dock, pinned, and never taller than about half a phone:
/// past that its own content scrolls, so a question with eight answers cannot
/// cover the screen it is about.
///
/// THE PANE IS WATCHED, AND THEN IT STOPS BEING WATCHED. `peek` is pinned: every
/// tick is a routed round trip down one host's single outbound socket and a
/// `tmux capture-pane` fork on the box running the session. So it polls every
/// three seconds for the first half minute — while somebody is deciding — then
/// every ten, and then it STOPS, with a button to look again. A page left open
/// on a desk must not poll a production host forever.
///
/// IT OWNS ITS OWN STATE, like HostView and for the same reason: there is one
/// session here, so one busy flag and one answer, and none of it can be about
/// a different session.
struct SessionView: View {
    let fleet: Fleet
    /// What the list knew when this page opened. It seeds the state below and
    /// is not read again: a page that starts blank to ask a question it was
    /// handed the answer to is the fault HostView's header describes.
    let initial: Fleet.Session
    /// Why Resume is not offered, as the list last read the session's machine
    /// (Fleet.FleetHost.resumeKept), or nil where it is.
    var resumeKept: String? = nil
    /// Whether the session's machine opens its ports for this phone
    /// (Fleet.FleetHost.opensSessionPorts): Open a port is drawn only there.
    var opensPorts: Bool = false
    /// What the session's machine says its sessions can reach now
    /// (Fleet.HostHealth.egress), as the list last read it: the other half
    /// of the session's internet line (EgressWords.sessionLine). Nil where
    /// the machine has not said, and then no line is drawn.
    var machineEgress: String? = nil
    /// The sites the session's machine says its sessions reached (protocol
    /// 30, EgressSites), as the list last read it: this session's line
    /// counts its own. Nil where the machine has not said, and then no
    /// line is drawn.
    var machineSeen: Fleet.HostHealth.EgressSeen? = nil
    /// What the session's machine says of allowing a site from a phone
    /// (protocol 31, EgressAllow): the sites page this line opens offers
    /// Allow from it. Nil offers nothing.
    var machineAllow: EgressAllow.Machine? = nil
    /// Called when this page changes something the list should know about.
    var onChange: () async -> Void = {}

    @State private var session: Fleet.Session
    /// The pane, as the host last drew it. Nil until the first peek answers;
    /// after that always a string, and a blank one is said in words.
    @State private var pane: String?
    /// When the pane above was read, so "Updated 14:02" can be true.
    @State private var paneAt: Date?
    /// The watch has run its course. What is on screen is still what the
    /// host said; it is simply no longer being asked.
    @State private var watchEnded = false
    /// Bumped by the look-again button. `.task(id:)` restarts the watch when
    /// it changes and cancels the old one, which is the whole of the
    /// mechanism — no timer to invalidate, no task to keep hold of.
    @State private var watchGeneration = 0
    @State private var busy = false
    @State private var result = ""
    /// What is being written to the session (SendWords, `messageField`).
    /// Kept on the page and nowhere else: not in a draft file, not in the
    /// Outbox. It goes when the fleet takes it, or with the page.
    @State private var message = ""
    /// Whether to stop the session before the message goes in. Off each time.
    @State private var interruptFirst = false
    /// A send is on its way, so its button says so.
    @State private var sending = false
    @State private var confirmingForget = false
    /// Counted so the same feedback twice is felt twice. See FleetView.
    @State private var accepted = 0
    @State private var refused = 0

    /// The schedule, in one place. Ten looks three seconds apart, then nine
    /// ten seconds apart: two minutes of watching, and then a button.
    static let quickLooks = 10
    static let quickInterval: Duration = .seconds(3)
    static let slowLooks = 9
    static let slowInterval: Duration = .seconds(10)

    init(fleet: Fleet, initial: Fleet.Session, resumeKept: String? = nil, opensPorts: Bool = false, machineEgress: String? = nil,
         machineSeen: Fleet.HostHealth.EgressSeen? = nil, machineAllow: EgressAllow.Machine? = nil, onChange: @escaping () async -> Void = {}) {
        self.fleet = fleet
        self.initial = initial
        self.resumeKept = resumeKept
        self.opensPorts = opensPorts
        self.machineEgress = machineEgress
        self.machineSeen = machineSeen
        self.machineAllow = machineAllow
        self.onChange = onChange
        _session = State(initialValue: initial)
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Design.Space.group) {
                header
                // THE ENGINE IT IS ON, of the ones its member names: which one,
                // each move to the next with why, and how its last turn ended
                // (docs/engines.md). Only for a session whose machine named its
                // engines. One that named none is Claude Code, as before, and
                // has no heading: nothing is not "no engine".
                if session.engineChoices != nil {
                    VStack(alignment: .leading, spacing: Design.Space.insideTight) {
                        smallHead("Engine")
                        SessionEngineLines(session: session)
                    }
                }
                screen
                actions
                if !result.isBlank {
                    VStack(alignment: .leading, spacing: Design.Space.insideTight) {
                        smallHead("Result")
                        Text(result)
                            .fleetType(.labelMono)
                            .foregroundStyle(Design.Palette.ink)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(Design.Space.inside)
                            .background(Design.Palette.inner,
                                        in: RoundedRectangle(cornerRadius: Design.Radius.row, style: .continuous))
                    }
                }
            }
            .padding(.horizontal, Design.Space.page)
            .padding(.vertical, Design.Space.groupTight)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Design.Palette.bg)
        // THE REPLY, UNDER THE THUMB. An inset rather than an overlay, so the
        // page above scrolls to its last line and not under the dock. Where
        // there is nothing to reply to there is no dock at all, not an empty
        // bar holding the place of one.
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if hasDock { dock }
        }
        .tint(Design.Palette.accent)
        .confirmationDialog("Forget \(session.label)?", isPresented: $confirmingForget, titleVisibility: .visible) {
            Button("Move to bin", role: .destructive) {
                act { try await fleet.forget(session.name, host: session.hostId) }
            }
        } message: {
            // IT CAN BE UNDONE, for seven days, and this said it could not.
            // The bin keeps a forgotten session and says so; a dialog
            // claiming the opposite is the screen reporting a state it
            // does not have.
            Text("It stays in the bin for seven days, where Restore brings it back. After that its conversation and workspace are deleted.")
        }
        .navigationTitle(session.label)
        .sensoryFeedback(.success, trigger: accepted)
        .sensoryFeedback(.error, trigger: refused)
        .animation(Design.Motion.change, value: session.status)
        .navigationBarTitleDisplayMode(.inline)
        // THE BOTTOM EDGE IS THE DOCK'S. The tabs come back with the list; on
        // this page they sat under the answers, one thumb's width from them.
        .toolbar(.hidden, for: .tabBar)
        .refreshable { await reload() }
        .task(id: watchGeneration) { await watch() }
        // BACK IN FRONT: the picture on this page is from before the pocket.
        // One fresh look and the short watch again, as if the page had just
        // been opened; a page left open all afternoon still stops. The
        // session's own sentence is reloaded too, so a Stop or an answer from
        // the other phone moves the title.
        .onReceive(NotificationCenter.default.publisher(for: .becameActive)) { _ in
            Task { await reload() }
            watchGeneration += 1
        }
    }

    // MARK: The page

    /// On the ground, no card: the sentence, and the facts under it.
    private var header: some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            Text(session.stateSentence)
                .fleetType(.title)
                .foregroundStyle(session.isWaitingOnYou ? Design.Palette.attention : Design.Palette.ink)
            if session.label != session.name {
                Text(session.name).fleetType(.microMono).foregroundStyle(Design.Palette.inkDim)
            }
            HStack(spacing: Design.Space.hair) {
                if let host = session.hostId { Text("on \(host)") }
                if let workspace = session.workspace { Text("· \(workspace)") }
                if let age = session.age { Text("· \(age)") }
                if let asMember = session.asMember {
                    Text("· \(asMember)")
                } else if let account = session.account, account != "shared" {
                    Text("· \(account)")
                }
                if let context = session.contextLine { Text("· \(context)") }
            }
            .fleetType(.micro)
            .foregroundStyle(Design.Palette.inkDim)
            // WORKING VERSUS WAITING, AND WHAT IT COST, under the facts above
            // and in the same quiet type: they answer "how is it going" for
            // somebody who opened this page, and the list's rows stay one
            // shape. Each line is absent when the host could not say, never
            // drawn as zero.
            if let time = session.timeLine() {
                Text(time).fleetType(.micro).foregroundStyle(Design.Palette.inkDim)
            }
            if let spent = session.spentLine() {
                Text(spent).fleetType(.micro).foregroundStyle(Design.Palette.inkDim)
            }
            // WHERE ITS WORK GOES BEFORE IT STOPS, and whether the last push
            // landed. A failed one is said in words and in the error colour,
            // never in colour alone.
            if let line = session.archiveLine {
                Text(line)
                    .fleetType(.micro)
                    .foregroundStyle(session.archiveOk == false ? Design.Palette.bad : Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            // ITS CHECKPOINT COMMITS (protocol 35): where they go and how the
            // last one went. One that was not pushed is said in words, the
            // machine's own, and in the error colour, never in colour alone.
            if let line = session.checkpointLine() {
                Text(line)
                    .fleetType(.micro)
                    .foregroundStyle(session.checkpointOk == false ? Design.Palette.bad : Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            // WHICH SESSION STARTED IT, for one a session started (protocol
            // 26, docs/session-trees.md). Nothing for any other.
            if let startedBy = SessionTrees.startedBy(session.treeParent) {
                Text(startedBy)
                    .fleetType(.micro)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
            }
            // WHAT IT CAN REACH ON THE INTERNET, as it started, and why
            // that differs from its machine's now when it does (Egress.swift).
            // Only where the machine has said: otherwise neither half is
            // known, and the machine's page says Unknown.
            if let internet = EgressWords.sessionLine(session: session.egress, machine: machineEgress) {
                Text(internet)
                    .fleetType(.micro)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
                    .animation(Design.Motion.change, value: internet)
            }
            // THE SITES IT ASKED FOR, and how many a limit refused or would,
            // opening the machine's list for this session alone. Only where
            // the machine records and this person's entry is there to count
            // from (EgressSites.sessionLine); never zero for not known (C-5).
            if let sites = EgressSites.sessionLine(mode: machineEgress, seen: machineSeen, session: session.name), let machine = session.hostId {
                NavigationLink {
                    SitesView(machine: machine, mode: machineEgress, seen: machineSeen, session: session.name, allow: machineAllow, settings: fleet.settings)
                } label: {
                    Text(sites)
                        .fleetType(.micro)
                        .foregroundStyle(Design.Palette.inkDim)
                        .frame(minHeight: 44, alignment: .leading)
                }
                .animation(Design.Motion.change, value: sites)
            }
            // THE TASK THIS SESSION IS WORK ON, and the way to it: the brief
            // it was given, whose it is, and what came back (docs/tasks.md).
            // Drawn only for a session its box says was started on one.
            if let taskId = session.taskId, !taskId.isEmpty {
                NavigationLink("Task \(taskId)") {
                    TaskView(settings: fleet.settings, id: taskId)
                }
                .fleetType(.bodySmall)
                .frame(minHeight: 44)
            }
        }
    }

    /// THE PANE IS THE BODY OF THE PAGE. A small heading with whether it is
    /// live on the same line, and the screen on the inner surface under it.
    private var screen: some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            // LIVE WHILE IT IS WATCHED, and when it was last read once it is
            // not, with the button that reads it again. The schedule is this
            // page's business (see the header), not the heading's.
            HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
                smallHead("On its screen")
                Spacer(minLength: 0)
                if let paneAt {
                    Text(watchEnded
                         ? "Updated \(paneAt.formatted(date: .omitted, time: .shortened))"
                         : "Live")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                    if watchEnded {
                        Button("Look again") { watchGeneration += 1 }
                            .fleetType(.label)
                            .buttonStyle(.borderless)
                            .frame(minHeight: 44)
                    }
                }
            }
            Group {
                if let pane {
                    if pane.isBlank {
                        Text("Nothing is on \(session.label)'s screen right now.")
                            .fleetType(.bodySmall)
                            .foregroundStyle(Design.Palette.inkDim)
                    } else {
                        // MONOSPACED, UNWRAPPED, SCROLLED SIDEWAYS. A pane is
                        // drawn for a terminal of 70 to 100 columns and its
                        // box-drawing borders must never reflow: a wrapped
                        // pane is not a smaller picture of the same thing, it
                        // is a different picture.
                        ScrollView(.horizontal, showsIndicators: true) {
                            Text(pane)
                                .fleetType(.labelMono)
                                .foregroundStyle(Design.Palette.ink)
                                .fixedSize(horizontal: true, vertical: false)
                                .textSelection(.enabled)
                        }
                    }
                } else if session.isRunning {
                    Text("Reading the screen…")
                        .fleetType(.bodySmall)
                        .foregroundStyle(Design.Palette.inkDim)
                } else {
                    // No screen to read: the dock and the line under this say
                    // what there is to do about it, and promise nothing this
                    // one does not.
                    Text("Not running.")
                        .fleetType(.bodySmall)
                        .foregroundStyle(Design.Palette.inkDim)
                }
            }
            .padding(Design.Space.inside)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Design.Palette.inner,
                        in: RoundedRectangle(cornerRadius: Design.Radius.row, style: .continuous))
        }
    }

    /// THE PAGE'S OWN ACTIONS, ON ONE LINE AND WITH NO HEADING. They were a
    /// section headed Actions, one row each, and Stop sat in it beside Files
    /// as if the two weighed the same. Stop (or Forget) now stands apart at
    /// the trailing end. Where the line does not fit, at a large type size,
    /// it stacks rather than clipping a word.
    private var actions: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Design.Space.groupTight) {
                pageActions
                Spacer(minLength: Design.Space.groupTight)
                endAction
            }
            VStack(alignment: .leading, spacing: 0) {
                pageActions
                endAction
            }
        }
        .fleetType(.body)
        .buttonStyle(.borderless)
    }

    @ViewBuilder private var pageActions: some View {
        NavigationLink("Files") {
            FilesView(session: session.name, host: session.hostId, fleet: fleet)
        }
        .frame(minHeight: 44)
        .disabled(busy)
        // A PORT IN THE SESSION, on this phone: what the session is serving,
        // a dev server usually, through its own machine (docs/browse.md).
        // Only while it runs, because nothing listens in a stopped one, and
        // only where the machine says it opens its sessions' ports.
        if session.isRunning, opensPorts, let host = session.hostId {
            NavigationLink(BrowseWords.openPort) {
                BrowsePortView(settings: fleet.settings, host: host, session: session.name)
            }
            .frame(minHeight: 44)
            .disabled(busy)
        }
        // What it SAID, as against what it looks like: the container's
        // output outlives the pane, and "why did it stop" is a question
        // asked after it has.
        Button("Output") {
            act(nothingSaid: "No output yet.") {
                try await fleet.logs(host: session.hostId, session: session.name)
            }
        }
        .frame(minHeight: 44)
        .disabled(busy)
    }

    /// Stop while it runs, Forget once it does not: the one action on the
    /// line that changes the session, so it is not in the run of the others.
    @ViewBuilder private var endAction: some View {
        if session.isRunning {
            Button("Stop") { act { try await fleet.stop(session.name, host: session.hostId) } }
                .frame(minHeight: 44)
                .disabled(busy)
        } else {
            Button(role: .destructive) { confirmingForget = true } label: {
                Text("Forget").foregroundStyle(Design.Palette.bad)
            }
            .frame(minHeight: 44)
            .disabled(busy)
        }
    }

    // MARK: The dock

    /// Whether there is anything to reply with. The same four cases as
    /// `dockContent` below, so the dock is drawn exactly when it has
    /// something in it.
    private var hasDock: Bool {
        if session.prompt != nil { return true }
        if canSend { return true }
        if session.isRunning { return session.rcUrl.flatMap { URL(string: $0) } != nil }
        return session.isResumable
    }

    /// WHETHER A MESSAGE CAN BE SENT FROM HERE, which is whether the field is
    /// drawn at all (C-2). The fleet's word and nothing this phone works
    /// out: `maySend` is true only when the session's machine speaks 34 and
    /// the session is this person's. And never while it asks something: a
    /// question is answered, not typed past, and the machine would only put
    /// the message in line behind it.
    private var canSend: Bool {
        session.isRunning && session.prompt == nil && session.maySend == true
    }

    /// Whether it is mid-turn, as far as this phone was told. `atRest` nil is
    /// cannot tell, and then nothing here says it is working (C-5).
    private var isWorking: Bool {
        session.atRest == false && !session.isWaitingOnYou
    }

    /// Whether Send will interrupt: the switch is on, and still applies.
    private var willInterrupt: Bool {
        interruptFirst && isWorking && session.interruptible == true
    }

    /// Pinned to the bottom edge, on the page's own ground, with one hairline
    /// above it. Never more than about 360pt tall: a question with many
    /// answers scrolls inside the dock rather than covering the pane.
    private var dock: some View {
        DockHeight(cap: 360) {
            ViewThatFits(in: .vertical) {
                dockContent
                ScrollView { dockContent }
            }
        }
        .background(Design.Palette.bg)
        .overlay(alignment: .top) {
            // The edge between the page and its dock, in the palette's ring
            // colour: a separator, not a card border.
            Rectangle()
                .fill(Design.Palette.ring)
                .frame(height: 1)
        }
    }

    /// THE WAY TO REPLY, AND NOTHING ELSE. The question and its answers when
    /// it is asking; Remote Control when it runs and is not, because until
    /// there is a published prompt it is the only way to say anything to it;
    /// Resume when it is stopped, or the reason in its place.
    private var dockContent: some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            if let prompt = session.prompt {
                askCard(prompt)
            } else if canSend {
                messageField
                // Remote Control stays, quieter: it is still where a person
                // reads the whole conversation and answers what this app
                // cannot show.
                if let url = session.rcUrl, let link = URL(string: url) {
                    Link(destination: link) {
                        Text("Continue in Remote Control")
                            .fleetType(.body)
                            .frame(maxWidth: .infinity, minHeight: 44)
                    }
                }
            } else if session.isRunning, let url = session.rcUrl, let link = URL(string: url) {
                Link("Continue in Remote Control", destination: link)
                    .buttonStyle(.fleetPrimary)
                Text("Opens this session in Claude, where you can type to it.")
                    .fleetType(.micro)
                    .foregroundStyle(Design.Palette.inkDim)
                    .frame(maxWidth: .infinity)
                    .multilineTextAlignment(.center)
            } else if session.isRunning {
                // Running with no link to it: nothing on this phone can reply,
                // and `hasDock` draws no dock. Resume is for a stopped one.
                EmptyView()
            } else if session.isResumable, let why = resumeKept {
                // The reason, where the fleet would refuse the button (C-2).
                Text(why)
                    .fleetType(.bodySmall)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
            } else if session.isResumable {
                Button("Resume") { act { try await fleet.resume(session.name, choice: "summary", host: session.hostId) } }
                    .buttonStyle(.fleetPrimary)
                    .disabled(busy)
            }
        }
        .padding(.horizontal, Design.Space.groupTight)
        .padding(.vertical, Design.Space.inside)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    /// A MESSAGE FOR THE SESSION: a labelled field that grows to five lines,
    /// what Send will do while it works, and Send as the dock's one filled
    /// button. The words are sent as written and typed into its prompt as
    /// its next instructions; what became of them is its machine's own
    /// sentence, shown where every reply on this page is.
    private var messageField: some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            smallHead(SendWords.field)
            TextField(SendWords.placeholder, text: $message, axis: .vertical)
                .lineLimit(1...5)
                .fleetType(.body)
                .foregroundStyle(Design.Palette.ink)
                .padding(.horizontal, Design.Space.inside)
                .padding(.vertical, Design.Space.insideTight)
                .frame(minHeight: 44)
                .background(
                    Design.Palette.inner,
                    in: RoundedRectangle(cornerRadius: Design.Radius.row, style: .continuous)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: Design.Radius.row, style: .continuous)
                        .strokeBorder(Design.Palette.ring, lineWidth: 1)
                )
                .accessibilityLabel(SendWords.field)
                .disabled(busy)
            // OFFERED ONLY WHERE PRESSING IT DOES SOMETHING (C-2): while it
            // works, and only when its machine says an interrupt would stop
            // it. Not known is not offered.
            if isWorking, session.interruptible == true {
                Toggle(SendWords.interrupt, isOn: $interruptFirst)
                    .fleetType(.bodySmall)
                    .frame(minHeight: 44)
                    .disabled(busy)
            }
            ForEach(sendLines, id: \.self) { line in
                Text(line)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Button(sending ? SendWords.sending : SendWords.send) { send() }
                .buttonStyle(.fleetPrimary)
                .disabled(busy || !SendWords.sendable(message))
        }
    }

    /// What is worth saying under the field, each only when it is known:
    /// that the message is too long to send, what Send does while the
    /// session works, and how many messages already wait.
    private var sendLines: [String] {
        var lines: [String] = []
        if message.utf8.count > SendWords.maxBytes { lines.append(SendWords.tooLong) }
        if isWorking { lines.append(willInterrupt ? SendWords.interrupting : SendWords.working) }
        if let waiting = SendWords.waiting(session.queuedMessages) { lines.append(waiting) }
        return lines
    }

    /// Send what is in the field. Cleared only when the fleet took it: a
    /// refusal, or a send that never reached the fleet, leaves the words
    /// where they are to be sent again or changed.
    private func send() {
        let text = message
        let interrupt = willInterrupt
        Task {
            busy = true
            sending = true
            defer {
                busy = false
                sending = false
            }
            do {
                let reply = try await fleet.sendMessage(session.name, text: text, interrupt: interrupt, host: session.hostId)
                result = (reply.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                if reply.ok == false {
                    refused += 1
                } else {
                    accepted += 1
                    message = ""
                    interruptFirst = false
                }
            } catch {
                result = "\(error.localizedDescription) \(SendWords.kept)"
                refused += 1
            }
            await reload()
            await onChange()
        }
    }

    /// The ask card, the one thing on the page that wears a tone: the
    /// question as loud as on the list's card, its answers in the same rows
    /// as there, and Remote Control for anything they cannot say.
    private func askCard(_ prompt: Fleet.Session.Prompt) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            if let options = prompt.options, !options.isEmpty {
                if let question = prompt.question, !question.isEmpty {
                    Text(question)
                        .fleetType(.title)
                        .foregroundStyle(Design.Palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                // THE SAME ROWS AS ON THE LIST'S CARD. They were plainer here
                // than there, a bare ordinal and a label, on the page somebody
                // came to in order to decide.
                ForEach(options) { option in
                    Button {
                        act { try await fleet.answer(session.name, option: option.index, promptId: prompt.id, host: session.hostId) }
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
                                    in: RoundedRectangle(cornerRadius: Design.Radius.chip, style: .continuous)
                                )
                            Text(option.label)
                                .fleetType(.bodySmall)
                                .foregroundStyle(Design.Palette.ink)
                                .multilineTextAlignment(.leading)
                            Spacer(minLength: 0)
                        }
                        .frame(minHeight: 44)
                        .padding(.horizontal, Design.Space.inside)
                        .background(
                            Design.Palette.inner,
                            in: RoundedRectangle(cornerRadius: Design.Radius.row, style: .continuous)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: Design.Radius.row, style: .continuous)
                                .strokeBorder(Design.Palette.ring, lineWidth: 1)
                        )
                    }
                    .disabled(busy)
                    .buttonStyle(.plain)
                }
            } else {
                // A QUESTION THIS APP CANNOT SHOW: a permission dialog names a
                // command, and without the fleet switch its words do not leave
                // the machine. The one action is the link under it, where the
                // question can be read and answered.
                Text("It's asking something this app can't show.")
                    .fleetType(.bodySmall)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let url = session.rcUrl, let link = URL(string: url) {
                Link(destination: link) {
                    Text("Continue in Remote Control")
                        .fleetType(.body)
                        .frame(minHeight: 44)
                }
            }
        }
        .fleetCard(radius: Design.Radius.cardSmall, ring: Design.Palette.attention.opacity(0.55))
    }

    /// A heading over a part of the page, small and quiet: the page has one
    /// subject, and these only say where in it you are.
    private func smallHead(_ text: String) -> some View {
        Text(text).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
    }

    /// The schedule, run to its end or until the page goes away. `.task`
    /// cancels this when the view disappears, and `Task.sleep` throws on
    /// cancellation, so leaving the page is enough to stop asking the host.
    private func watch() async {
        watchEnded = false
        guard session.isRunning else { return }
        for _ in 0..<Self.quickLooks {
            await peek()
            guard (try? await Task.sleep(for: Self.quickInterval)) != nil else { return }
        }
        for _ in 0..<Self.slowLooks {
            await peek()
            guard (try? await Task.sleep(for: Self.slowInterval)) != nil else { return }
        }
        watchEnded = true
    }

    /// One look at the pane. A failure keeps the last picture and says so in
    /// the reply box rather than blanking a screen somebody is reading.
    private func peek() async {
        do {
            let reply = try await fleet.peek(session.name, host: session.hostId)
            pane = reply.text ?? ""
            paneAt = Date()
        } catch {
            result = error.localizedDescription
        }
    }

    /// The session as the fleet sees it now, so a Stop or an answer moves the
    /// sentence at the top of the page and not only the list behind it.
    private func reload() async {
        if let now = try? await fleet.status(session.name).sessions?.first(where: { $0.name == session.name }) {
            session = now
        }
    }

    /// One action, one place the busy flag and the answer are set. A verb
    /// whose whole answer is text says something when there is none.
    private func act(nothingSaid: String? = nil, _ work: @escaping () async throws -> Fleet.Reply) {
        Task {
            busy = true
            defer { busy = false }
            do {
                let reply = try await work()
                let said = (reply.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                result = said.isEmpty ? (nothingSaid ?? "") : said
                if reply.ok == false { refused += 1 } else { accepted += 1 }
            } catch {
                result = error.localizedDescription
                refused += 1
            }
            await reload()
            await onChange()
        }
    }
}

/// As tall as the dock's content, and never taller than `cap`.
///
/// NOT `.frame(maxHeight: 360)`, which is what this was first written as. A
/// flexible frame takes all the height it is offered up to its maximum, and
/// `safeAreaInset` offers the whole screen, so a dock holding one button
/// would have been 360pt of empty ground. This asks the content how tall it
/// wants to be, gives it that up to the cap, and at the cap the
/// `ViewThatFits` inside chooses its scrolling copy.
private struct DockHeight: Layout {
    let cap: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let content = subviews.first else { return .zero }
        let wanted = content.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        return CGSize(width: proposal.width ?? wanted.width, height: min(wanted.height, cap))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, anchor: .topLeading,
                              proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
    }
}
