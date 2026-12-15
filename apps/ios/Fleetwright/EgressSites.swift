import SwiftUI

/// Sites reached: which sites a machine's sessions asked its proxy for
/// (protocol 30, docs/egress.md "What is recorded"), and one site's page.
/// The words and every choice are EgressSites in Egress.swift; this file
/// draws them. Android draws the same in EgressSites.kt.
///
/// WHAT IT IS FOR. A machine that limits its sessions, or watches them
/// (observe), can say which sites a limit refused, or would. That is what
/// an operator reads before turning the limit on, and what a person reads
/// when a session cannot reach something. So the page leads with how many
/// were blocked or would be, and lists those first (RHYTHM 1: every row the
/// same shape, and the ones that are trouble come first, in the palette's
/// refusal tone, with the word beside it).
///
/// A SITE IS ALLOWED HERE ONLY WHERE THE MACHINE WOULD TAKE IT (C-2,
/// protocol 31, EgressAllow in Egress.swift): on a site's page, for the
/// person's own sessions or, where they run the machine, for everybody's,
/// each asked once more before it is sent and signed on this phone. A
/// machine too old to be asked says, under Allowing it, how it is allowed
/// on the machine itself.
struct SitesView: View {
    /// The machine's name, what it says its sessions reach (its mode), and
    /// the sites it last reported.
    let machine: String
    let mode: String?
    let seen: Fleet.HostHealth.EgressSeen?
    /// Whether this person administers the machine, and so is shown every
    /// person's sites (the coordinator decides; this picks the empty words).
    var administers = false
    /// One session, to list only the sites it asked for; nil for everybody's
    /// this person may see.
    var session: String? = nil
    /// What the machine says of allowing a site from a phone (protocol 31),
    /// and the settings to ask it with; without both nothing is offered.
    var allow: EgressAllow.Machine? = nil
    var settings: Settings? = nil

    @State private var opened: OpenedSite?
    @State private var howOpen = false


    var body: some View {
        List {
            Section {
                Text(EgressSites.header(machine: machine, mode: mode, seen: seen, session: session, administers: administers))
                    .fleetType(.body)
                    .foregroundStyle(Design.Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                if let readAt = seen?.readAt {
                    Text(EgressSites.asOf(EgressSites.ago(readAt)))
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
            }
            if let seen, seen.recording != false {
                ForEach(groups(seen)) { person in
                    Section {
                        VStack(spacing: 0) {
                            let sites = EgressSites.ordered(mode: mode, person.sites)
                            ForEach(sites) { site in
                                if site.id != sites.first?.id { RowHairline() }
                                row(site, yours: person.you == true)
                            }
                        }
                    } header: {
                        SectionHead(EgressSites.groupTitle(person))
                    } footer: {
                        let notes = footnotes(person)
                        if !notes.isEmpty {
                            VStack(alignment: .leading, spacing: Design.Space.hair) {
                                ForEach(notes, id: \.self) { Text($0) }
                            }
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                            .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
            }
            // WHAT A PHONE ALLOWED HERE, each with Stop allowing where this
            // person may (EgressAllow.mayStop): the one place a site allowed
            // and not asked for since is still found. Only on the machine's
            // list, not one session's, and only where the machine said.
            if session == nil, let allow, let settings, EgressAllow.askable(mode: mode, machine: allow) {
                let rows = EgressAllow.rows(allow.allowed)
                if !rows.isEmpty {
                    Section {
                        VStack(spacing: 0) {
                            ForEach(rows) { r in
                                if r.id != rows.first?.id { RowHairline() }
                                VStack(alignment: .leading, spacing: Design.Space.hair) {
                                    Text(r.site)
                                        .fleetType(.body)
                                        .foregroundStyle(Design.Palette.ink)
                                        .fixedSize(horizontal: false, vertical: true)
                                    Text(r.line)
                                        .fleetType(.label)
                                        .foregroundStyle(Design.Palette.inkDim)
                                    if EgressAllow.mayStop(r, machine: allow) {
                                        EgressAllowControl(settings: settings, machine: machine, site: r.site, kind: r.kind, scope: r.scope, add: false)
                                    }
                                }
                                .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            }
                        }
                    } header: {
                        SectionHead(EgressAllow.allowedTitle)
                    } footer: {
                        let more = (allow.allowed?.people ?? []).compactMap(\.more).reduce(0, +)
                        if more > 0 {
                            Text(EgressAllow.moreAllowed(more))
                                .fleetType(.label)
                                .foregroundStyle(Design.Palette.inkDim)
                        }
                    }
                }
            }
            Section {
                DisclosureGroup(EgressSites.howMade, isExpanded: $howOpen) {
                    Text(EgressSites.howMadeSays)
                        .fleetType(.bodySmall)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fixedSize(horizontal: false, vertical: true)
                }
                .fleetType(.body)
                .frame(minHeight: 44)
            }
        }
        .fleetPage()
        .navigationTitle(EgressSites.title)
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(item: $opened) { o in
            SiteView(site: o.site, mode: mode, machine: machine, yours: o.yours, allow: allow, settings: settings)
        }
    }

    /// Each person's group with the sites this page lists, empty ones left
    /// out: one session's, or everybody's this person may see.
    private func groups(_ seen: Fleet.HostHealth.EgressSeen) -> [Fleet.HostHealth.EgressSeen.Person] {
        seen.people.map { p in
            var q = p
            q.sites = p.sites.filter { site in session.map { site.sessions.contains($0) } ?? true }
            return q
        }
        .filter { !$0.sites.isEmpty }
    }

    /// What is not on the page for a person: kept on the machine and not
    /// sent, and reached and not kept at all.
    private func footnotes(_ p: Fleet.HostHealth.EgressSeen.Person) -> [String] {
        var out: [String] = []
        if let more = p.more, more > 0 { out.append(EgressSites.moreKept(more, machine)) }
        if let over = p.overflow, over > 0 { out.append(EgressSites.notKept(over)) }
        return out
    }

    /// A site as a row: its name, its status in its tone, and how often and
    /// how long ago. The mark agrees with the word.
    private func row(_ site: Fleet.HostHealth.EgressSeen.Site, yours: Bool) -> some View {
        let status = EgressSites.status(mode: mode, site: site)
        return ListRow(mark: Self.mark(status), tone: Self.tone(status), name: EgressSites.siteTitle(site),
                       state: EgressSites.statusWord(status), rest: EgressSites.rowRest(mode: mode, site: site),
                       spoken: "\(EgressSites.siteTitle(site)), \(EgressSites.rowLine(mode: mode, site: site))",
                       // A site's name is its identity: read whole, never cut.
                       wraps: true) {
            opened = OpenedSite(site: site, yours: yours)
        }
    }

    /// A site opened from a row, and whether it is in this person's own
    /// entry, which is what a site allowed for their sessions reaches.
    struct OpenedSite: Hashable {
        let site: Fleet.HostHealth.EgressSeen.Site
        let yours: Bool
    }

    /// THE REFUSAL TONE FOR WHAT WAS REFUSED, AND ONLY THAT: `bad` is the
    /// palette's "refused". What a limit would refuse is ink, a step up
    /// from what was let through, which recedes; Unknown is the palette's
    /// "we cannot say". Never the tone alone: the word is beside it.
    static func tone(_ s: EgressSites.Status) -> Color {
        switch s {
        case .blocked: return Design.Palette.bad
        case .wouldBlock: return Design.Palette.ink
        case .allowed: return Design.Palette.inkDim
        case .unknown: return Design.Palette.unsure
        }
    }

    static func mark(_ s: EgressSites.Status) -> String {
        switch s {
        case .blocked: return "xmark.octagon"
        case .wouldBlock: return "exclamationmark.circle"
        case .allowed: return "checkmark.circle"
        case .unknown: return "questionmark.circle"
        }
    }
}

/// One site: its status and the one reason, what was recorded of it, and,
/// for a site no list allows, Allow where the machine would take it, or
/// how it is allowed on the machine where it would not.
struct SiteView: View {
    let site: Fleet.HostHealth.EgressSeen.Site
    let mode: String?
    /// The machine's name, whose sessions asked for it.
    var machine = ""
    /// Whether the site is in this person's own entry.
    var yours = false
    /// What the machine says of allowing from a phone, and the settings to
    /// ask it with (SitesView).
    var allow: EgressAllow.Machine? = nil
    var settings: Settings? = nil
    @State private var allowingOpen = false

    var body: some View {
        let status = EgressSites.status(mode: mode, site: site)
        List {
            Section {
                LabeledContent(EgressSites.statusLabel) {
                    Text(EgressSites.statusWord(status))
                        .fleetType(.body)
                        .foregroundStyle(SitesView.tone(status))
                }
                .frame(minHeight: 44)
                if let reason = EgressSites.reason(mode: mode, site: site) ?? (status == .allowed ? EgressAllow.reason(site, yours: yours) : nil) {
                    Text(reason)
                        .fleetType(.bodySmall)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            Section {
                fact(EgressSites.firstAsked, site.first.map { EgressSites.ago($0) } ?? EgressSites.unknown)
                fact(EgressSites.lastAsked, site.last.map { EgressSites.ago($0) } ?? EgressSites.unknown)
                fact(EgressSites.letThrough, site.n.map(EgressSites.times) ?? EgressSites.unknown)
                fact(EgressSites.blockedTimes, site.refused.map(EgressSites.times) ?? EgressSites.unknown)
                if !site.sessions.isEmpty {
                    fact(EgressSites.sessionsLabel, site.sessions.joined(separator: ", "))
                }
            }
            // ALLOW, WHERE THE MACHINE WOULD TAKE IT, for whom this person
            // may (EgressAllow.scopes); STOP ALLOWING, for what a phone
            // allowed that is theirs to take off (EgressAllow.removable).
            let scopes = allow.map { EgressAllow.scopes(mode: mode, machine: $0, site: site, yours: yours) } ?? []
            let stop = allow.flatMap { EgressAllow.removable(mode: mode, machine: $0, site: site, yours: yours) }
            if let settings, !scopes.isEmpty {
                Section {
                    ForEach(scopes, id: \.self) { scope in
                        EgressAllowControl(settings: settings, machine: machine, site: site.host, kind: EgressAllow.kind(site), scope: scope, add: true)
                    }
                } header: {
                    SectionHead(EgressSites.allowing)
                } footer: {
                    Text(EgressAllow.soon)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } else if let settings, let stop {
                Section {
                    EgressAllowControl(settings: settings, machine: machine, site: site.host, kind: EgressAllow.kind(site), scope: stop, add: false)
                }
            } else if EgressSites.unlisted(mode: mode, site: site), !(allow.map { EgressAllow.askable(mode: mode, machine: $0) } ?? false) {
                // A machine that cannot be asked: how it is allowed there.
                Section {
                    DisclosureGroup(EgressSites.allowing, isExpanded: $allowingOpen) {
                        VStack(alignment: .leading, spacing: Design.Space.hair) {
                            if !machine.isEmpty, (allow?.speaks ?? 0) < EgressAllow.since {
                                Text(EgressAllow.tooOld(machine))
                            }
                            Text(site.kind == "http" ? EgressSites.allowPlainOnMachine(site.host) : EgressSites.allowOnMachine(site.host))
                                .textSelection(.enabled)
                        }
                        .fleetType(.bodySmall)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fixedSize(horizontal: false, vertical: true)
                    }
                    .fleetType(.body)
                    .frame(minHeight: 44)
                }
            }
        }
        .fleetPage()
        // A site's name is an identifier: wraps rather than truncates, and
        // can be read whole by VoiceOver from the title.
        .navigationTitle(EgressSites.siteTitle(site))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func fact(_ label: String, _ value: String) -> some View {
        LabeledContent(label) {
            Text(value)
                .fleetType(.bodySmall)
                .foregroundStyle(Design.Palette.ink)
                .multilineTextAlignment(.trailing)
        }
        .frame(minHeight: 44)
    }
}

/// One Allow or Stop allowing: its button, the question before it is sent,
/// and the machine's answer under it. It owns its busy flag, so a second
/// press cannot send a second request while one is out (EndRunnerControl's
/// shape). What the machine says is shown as it said it: whether the site
/// was allowed, was already, or could not reach a running proxy (C-5).
struct EgressAllowControl: View {
    let settings: Settings
    let machine: String
    let site: String
    /// `https` or `http`.
    let kind: String
    let scope: EgressAllow.Scope
    let add: Bool
    @State private var asking = false
    @State private var busy = false
    @State private var message = ""
    @State private var failed = false
    @State private var done = false

    private var label: String {
        if add { return scope == .me ? EgressAllow.forMe : EgressAllow.forEveryone(machine) }
        return scope == .me ? EgressAllow.stopMine : EgressAllow.stopEveryone
    }

    var body: some View {
        if !done {
            let shown = busy ? EgressAllow.asking(machine) : label
            Button(shown, role: add ? nil : .destructive) { asking = true }
                .buttonStyle(.fleetQuiet)
                // WHICH SITE, TO VOICEOVER. On the list of what a phone
                // allowed every row has a Stop allowing, and a person moving
                // from button to button heard "Stop allowing for everyone"
                // for each with nothing to say which. The words on screen sit
                // under the site's name; the spoken ones carry it. The same
                // as Android.
                .accessibilityLabel(Text("\(shown), \(site)"))
                .disabled(busy)
                .frame(minHeight: 44)
                .confirmationDialog(add ? EgressAllow.askTitle(site) : EgressAllow.stopTitle(site), isPresented: $asking, titleVisibility: .visible) {
                    Button(add ? EgressAllow.allow : EgressAllow.stop, role: add ? nil : .destructive) { Task { await send() } }
                } message: {
                    Text(add
                        ? (scope == .me ? EgressAllow.askMe(site, machine, plain: kind == "http") : EgressAllow.askEveryone(site, machine, plain: kind == "http"))
                        : EgressAllow.stopSays(site, machine))
                }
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

    @MainActor
    private func send() async {
        busy = true
        defer { busy = false }
        withAnimation(Design.Motion.change) { message = "" }
        var ok = false
        var said = ""
        do {
            let reply = try await Fleet(settings: settings).egressAllow(host: machine, site: site, kind: kind, scope: scope.rawValue, add: add)
            ok = reply.ok == true
            said = reply.text.flatMap { $0.isBlank ? nil : $0 } ?? reply.refusalTitle
        } catch {
            said = error.localizedDescription
        }
        withAnimation(Design.Motion.change) {
            failed = !ok
            message = said
            // Done is said once, and the button goes: the page's data says
            // the new state when the machine next reports.
            if ok { done = true }
        }
    }
}
