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
/// NOTHING HERE ALLOWS A SITE (C-2): that is the next round. A site a list
/// does not allow says, under Allowing it, how it is allowed today, on the
/// machine itself.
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

    @State private var opened: Fleet.HostHealth.EgressSeen.Site?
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
                                row(site)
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
        .navigationDestination(item: $opened) { site in
            SiteView(site: site, mode: mode)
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
    private func row(_ site: Fleet.HostHealth.EgressSeen.Site) -> some View {
        let status = EgressSites.status(mode: mode, site: site)
        return ListRow(mark: Self.mark(status), tone: Self.tone(status), name: EgressSites.siteTitle(site),
                       state: EgressSites.statusWord(status), rest: EgressSites.rowRest(mode: mode, site: site),
                       spoken: "\(EgressSites.siteTitle(site)), \(EgressSites.rowLine(mode: mode, site: site))") {
            opened = site
        }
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
/// for a site no list allows, how it is allowed today.
struct SiteView: View {
    let site: Fleet.HostHealth.EgressSeen.Site
    let mode: String?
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
                if let reason = EgressSites.reason(mode: mode, site: site) {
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
            if EgressSites.unlisted(mode: mode, site: site) {
                Section {
                    DisclosureGroup(EgressSites.allowing, isExpanded: $allowingOpen) {
                        Text(site.kind == "http" ? EgressSites.allowPlainOnMachine(site.host) : EgressSites.allowOnMachine(site.host))
                            .fleetType(.bodySmall)
                            .foregroundStyle(Design.Palette.inkDim)
                            .fixedSize(horizontal: false, vertical: true)
                            .textSelection(.enabled)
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
