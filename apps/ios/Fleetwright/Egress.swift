import SwiftUI

/// What a machine's sessions can reach on the internet (docs/egress.md): the
/// words, and the three places a person meets them, in one file because
/// three screens say them. A machine's page has Internet for sessions after
/// its session image; a session's page has one quiet line after "Started
/// by"; New session says it under the permission mode once a machine is
/// chosen. Android says every one of these in Egress.kt, and
/// test/egress-in-apps.test.js holds the two phones to the same words.
///
/// WHAT A MACHINE SAYS, AND WHAT THE PHONE DOES WITH IT. A machine reports
/// `egress` in its health, one of four words (src/fleet/protocol/egress.js,
/// EGRESS_FACTS): `allowlist`, each session reaches only the sites allowed
/// for it; `observe`, through the same proxy with nothing refused yet;
/// `open`, any site; `none`, no container, so nothing on the machine limits
/// a session. Beside `open` it may say why nobody chose it (`egressWhy`): it
/// runs docker, or its own configuration gives sessions a network of their
/// own. Each session says which of the four it started with, and that can
/// differ from its machine's, because a running session keeps what it
/// started with until it restarts. The difference is what the session line
/// says.
///
/// NULL IS UNKNOWN, NEVER OPEN (C-5). A machine too old to say sends
/// nothing, and the page says Unknown and that it wants an update; a session
/// from before is "Internet: unknown". A word this phone does not know is
/// read the same way: the fleet holds every value to the list, so one that
/// slips past is still something the phone cannot say, never a guess at the
/// nearest word. Nothing here is a button: changing what a machine's
/// sessions reach comes in a later round, and is drawn then (C-2).
enum EgressWords {
    // MARK: The words (sandbox-next CONTRACT §5, the same on Android)

    /// E1: the heading of the machine page's section.
    static let heading = "Internet for sessions"

    /// E2 to E6: the section's row, one to three words.
    static let rowLimited = "Limited"
    static let rowWatched = "Watched"
    static let rowOpen = "Open"
    static let rowNoSandbox = "No sandbox"
    static let rowUnknown = "Unknown"

    /// E7, E19, E8, E20, E21, E9, E10: the sentence under the row.
    static let limitedSays = "Sessions here reach only the sites allowed for them."
    static let watchedSays = "Nothing through this machine’s proxy is blocked yet; each session lists what a list would block."
    static let openSays = "Sessions here can reach any site on the internet."
    static let openDockerSays = "Sessions here can reach any site: this machine runs its containers with docker, and limiting them needs podman."
    static let openArgsSays = "Sessions here can reach any site: this machine’s configuration gives them network access of their own."
    static let noSandboxSays = "Sessions here run without a container, so nothing here limits what they reach."
    static let unknownSays = "This machine has not said what its sessions can reach. Update fleetwright on it."

    /// E11 and E22: the quiet why lines, under a limit only. E22 says what a
    /// watching machine's proxy cannot see.
    static let reachable = "Always reachable: Claude. Reachable by default: GitHub and the package registries this machine lists. Each person’s engines add the sites they need, for that person’s sessions only."
    static let skipsProxy = "A tool that skips the proxy, like ssh, cannot reach the internet here, even while nothing is blocked."

    /// E12 to E18: a session's line on its page.
    static let sessionLimited = "Internet: limited"
    static let sessionWatched = "Internet: watched"
    static let sessionOpen = "Internet: open"
    static let sessionNotLimited = "Internet: not limited"
    static let sessionUnknown = "Internet: unknown"
    static let sessionOpenBeforeLimit = "Internet: open — started before this machine limited it, and limited when it restarts"
    static let sessionLimitedBeforeOpen = "Internet: limited — started before this machine opened it, and open when it restarts"

    /// S1a to S1e: New session's line under the permission mode, for the
    /// machine chosen.
    static func startLimited(_ machine: String) -> String { "Internet: limited on \(machine)" }
    static func startWatched(_ machine: String) -> String { "Internet: watched on \(machine)" }
    static func startOpen(_ machine: String) -> String { "Internet: open on \(machine)" }
    static func startNotLimited(_ machine: String) -> String { "Internet: not limited — \(machine) runs sessions without a container" }
    static func startUnknown(_ machine: String) -> String { "Internet: unknown on \(machine)" }

    // MARK: Choosing

    /// The word a machine or a session said, when it is one of the four this
    /// phone knows (EGRESS_FACTS); nil for nothing said and for any other
    /// word, both of which are Unknown.
    static func fact(_ said: String?) -> String? {
        switch said {
        case "allowlist", "observe", "open", "none": return said
        default: return nil
        }
    }

    /// The row for a machine's `egress`.
    static func row(_ egress: String?) -> String {
        switch fact(egress) {
        case "allowlist": return rowLimited
        case "observe": return rowWatched
        case "open": return rowOpen
        case "none": return rowNoSandbox
        default: return rowUnknown
        }
    }

    /// The sentence under the row, from the machine's `egress` and, beside
    /// `open`, its `egressWhy`. A reason this phone has no words for
    /// (`machines`, reserved) is said as plain open: true either way, and
    /// the reason is the machine's admin's to read on the machine.
    static func sentence(_ egress: String?, why: String?) -> String {
        switch fact(egress) {
        case "allowlist": return limitedSays
        case "observe": return watchedSays
        case "open":
            switch why {
            case "docker": return openDockerSays
            case "args": return openArgsSays
            default: return openSays
            }
        case "none": return noSandboxSays
        default: return unknownSays
        }
    }

    /// The why lines under the sentence: what is reachable, under a limit
    /// or a watch, and what the proxy cannot see, under a watch. None for
    /// open, no sandbox or Unknown, where there is no list to explain.
    static func why(_ egress: String?) -> [String] {
        switch fact(egress) {
        case "allowlist": return [reachable]
        case "observe": return [reachable, skipsProxy]
        default: return []
        }
    }

    /// A session's line, from what it started with and what its machine says
    /// now. Nil while the machine has not said (`machine` nil), because then
    /// neither half of the comparison is known and nothing is drawn: the
    /// machine's page already says Unknown.
    ///
    /// THE DIFFERENCE IS THE NEWS. A session that started open on a machine
    /// that has since been limited is still open, and will be limited when it
    /// restarts; one that started limited on a machine since opened is the
    /// mirror. Each is said as what is true of the session first, then why
    /// the machine says otherwise. A session from before this report is
    /// "unknown", never what its machine says now.
    static func sessionLine(session: String?, machine: String?) -> String? {
        guard let machine = fact(machine) else { return nil }
        switch fact(session) {
        case "allowlist":
            return machine == "open" ? sessionLimitedBeforeOpen : sessionLimited
        case "observe":
            return sessionWatched
        case "open":
            return machine == "allowlist" || machine == "observe" ? sessionOpenBeforeLimit : sessionOpen
        case "none":
            return sessionNotLimited
        default:
            return sessionUnknown
        }
    }

    /// New session's line for the machine chosen under Where, by what that
    /// machine says. Only for a machine the fleet has: StartSheet draws
    /// nothing while the fleet picks, and nothing toward a new machine,
    /// which has said nothing yet.
    static func startLine(_ egress: String?, machine: String) -> String {
        switch fact(egress) {
        case "allowlist": return startLimited(machine)
        case "observe": return startWatched(machine)
        case "open": return startOpen(machine)
        case "none": return startNotLimited(machine)
        default: return startUnknown(machine)
        }
    }
}

// MARK: - A machine's page

/// Internet for sessions, after the session image on a machine's page: the
/// row, the sentence under it and, under a limit, the quiet line that says
/// what is reachable. Drawn by HostView for every machine with a report,
/// Unknown included (C-5). It has no controls: a machine's limit is set in
/// its own configuration in this round, and a control that could not change
/// it would be a dead one (C-2).
struct MachineEgressSection: View {
    let egress: String?
    let why: String?
    /// For Sites reached (protocol 30): the machine's name, the sites it
    /// reported, and whether this person administers it. Without a name
    /// there is no row.
    var machine: String? = nil
    var seen: Fleet.HostHealth.EgressSeen? = nil
    var administers = false
    /// For Allow (protocol 31): what the machine says of it, and the
    /// settings to ask it with.
    var allow: EgressAllow.Machine? = nil
    /// For the machine's own network (protocol 33): the switch as the
    /// machine reports it, nil where it does not, and whether this person
    /// may turn it (they run the machine, and it takes box-wide changes
    /// from them where it pins its admins).
    var lan: Bool? = nil
    var mayTurnLan = false
    var settings: Settings? = nil

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: Design.Space.hair) {
                // THE WORD IN INK, UNKNOWN DIMMED: inkDim is the palette's
                // "we cannot say". No other tone, because none of these is
                // asking anything of the person, and the word carries it.
                Text(EgressWords.row(egress))
                    .fleetType(.body)
                    .foregroundStyle(EgressWords.fact(egress) == nil ? Design.Palette.inkDim : Design.Palette.ink)
                Text(EgressWords.sentence(egress, why: why))
                    .fleetType(.bodySmall)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            // A CHANGE OF STATE MOVES, as a crossfade, and nothing else does
            // (docs/design-system.md, Motion): a machine that was just limited
            // reads as a change, not as a page that was always so.
            .animation(Design.Motion.change, value: egress)
            .animation(Design.Motion.change, value: why)
            // SITES REACHED, only where sessions go through a proxy that
            // could have recorded them (C-2): limited or watched. Its value
            // is Unknown, Not recorded or None yet where there is no count
            // to give, never zero (C-5).
            if let machine, EgressSites.offered(egress) {
                NavigationLink {
                    SitesView(machine: machine, mode: egress, seen: seen, administers: administers, allow: allow, settings: settings)
                } label: {
                    LabeledContent(EgressSites.title) {
                        Text(EgressSites.machineRow(mode: egress, seen: seen))
                            .fleetType(.bodySmall)
                            .foregroundStyle(seen == nil ? Design.Palette.inkDim : Design.Palette.ink)
                            .contentTransition(.opacity)
                    }
                    .fleetType(.body)
                    .frame(minHeight: 44)
                }
                .animation(Design.Motion.change, value: EgressSites.machineRow(mode: egress, seen: seen))
            }
            // THE MACHINE'S OWN NETWORK (protocol 33), only where the machine
            // says (C-5) and its sessions go through a proxy that could keep
            // them off it; the switch only for whoever may turn it (C-2).
            if let machine, let on = lan, EgressLan.shown(mode: egress, lan: on) {
                MachineLanRow(machine: machine, on: on, mayTurn: mayTurnLan, settings: settings)
            }
        } header: {
            SectionHead(EgressWords.heading)
        } footer: {
            let lines = EgressWords.why(egress)
            if !lines.isEmpty {
                VStack(alignment: .leading, spacing: Design.Space.hair) {
                    ForEach(lines, id: \.self) { Text($0) }
                }
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

// MARK: - Sites reached (protocol 30)

/// Which sites a machine's sessions asked its proxy for (docs/egress.md,
/// "What is recorded"): the words, and how each is chosen. A machine's
/// page has a row, Sites reached, under Internet for sessions; it opens the
/// Sites page (EgressSites.swift), and each site opens its own. A session's
/// page has a quiet line that opens the same list, for that session alone.
/// Android says every one of these in Egress.kt, and
/// test/egress-in-apps.test.js holds the two phones to the same words.
///
/// WHAT THE MACHINE SENDS (Fleet.HostHealth.EgressSeen): whether it records,
/// when it last read its proxies, and for each person this phone may see,
/// their sites. Each site says how often it was let through and refused,
/// when, why it was last refused (SEEN_WHY), why a list would refuse it
/// under observe (SEEN_WOULD), and why the lists allow it (ALLOWED_BY).
///
/// NIL IS UNKNOWN, NEVER "NONE REACHED" (C-5). A machine that has not said
/// is Unknown, with the update that fixes it; one that cannot record says
/// so; an empty record is "None yet". A word this phone does not know is
/// Unknown, never the nearest word.
///
/// NOTHING HERE ALLOWS A SITE. Allowing one from a phone is the next round;
/// until then the Site page says how it is done on the machine (C-2).
enum EgressSites {
    // MARK: The words (the same on Android)

    /// E23: the machine page's row, and W1, the Sites page's title.
    static let title = "Sites reached"
    /// E27 to E29: the row's value when there is no count to give.
    static let noneYet = "None yet"
    static let unknown = "Unknown"
    static let notRecorded = "Not recorded"

    /// E24: "1 site" or "{n} sites".
    static func sites(_ n: Int) -> String { n == 1 ? "1 site" : "\(n) sites" }
    /// E25, E26: the row with what was blocked, or what a limit would block.
    static func sitesBlocked(_ n: Int, _ b: Int) -> String { "\(sites(n)) · \(b) blocked" }
    static func sitesWouldBlock(_ n: Int, _ b: Int) -> String { "\(sites(n)) · \(b) would be blocked" }

    /// W2 to W5: what the list says first, by mode and what it holds.
    static func blockedOf(_ machine: String, _ b: Int, _ n: Int) -> String {
        n == 1 ? "\(machine) blocked the one site its sessions asked for." : "\(machine) blocked \(b) of the \(n) sites its sessions asked for."
    }
    static func letThroughAll(_ machine: String) -> String { "\(machine) let through every site its sessions asked for." }
    static func wouldBlockOf(_ machine: String, _ b: Int, _ n: Int) -> String {
        n == 1
            ? "Nothing is blocked on \(machine) yet. A limit would block the one site its sessions asked for."
            : "Nothing is blocked on \(machine) yet. A limit would block \(b) of the \(n) sites its sessions asked for."
    }
    static func wouldBlockNone(_ machine: String) -> String { "Nothing is blocked on \(machine) yet, and a limit would block none of the sites its sessions asked for." }
    /// W6, W7: Unknown, and a machine that cannot record.
    static func notSaid(_ machine: String) -> String { "\(machine) has not said which sites its sessions reached. Update fleetwright on it." }
    static func cannotRecord(_ machine: String) -> String { "\(machine) is not recording sites: it could not build the part that records them. Whoever runs it can see why in its log." }
    /// W8: nothing yet, for a person and for whoever runs the machine.
    static func noneOfYours(_ machine: String) -> String { "No session of yours on \(machine) has asked for a site yet." }
    static func noneAtAll(_ machine: String) -> String { "No session on \(machine) has asked for a site yet." }

    /// W9 to W11: whose sessions each group is.
    static let yours = "Your sessions"
    static func theirs(_ who: String) -> String { "\(who)’s sessions" }
    static let someoneElse = "Someone else’s sessions"
    static let machineItself = "Started on the machine itself"

    /// W13 to W16: a site's status.
    static let allowed = "Allowed"
    static let blocked = "Blocked"
    static let wouldBlock = "Would be blocked"

    /// W12: a row's line. "1 time" or "{n} times".
    static func times(_ n: Int) -> String { n == 1 ? "1 time" : "\(n) times" }
    static func rowLine(_ status: String, _ n: Int, _ ago: String) -> String { "\(status) · \(times(n)) · \(ago)" }
    static func rowLinePlain(_ status: String, _ n: Int, _ ago: String) -> String { "\(status) · plain HTTP · \(times(n)) · \(ago)" }

    /// W17, W18: what is not on the page.
    static func moreKept(_ n: Int, _ machine: String) -> String {
        n == 1 ? "1 more site is kept on \(machine) and not shown here." : "\(n) more sites are kept on \(machine) and not shown here."
    }
    static func notKept(_ n: Int) -> String {
        n == 1 ? "1 more was reached and not kept: the record keeps 512 sites a person." : "\(n) more were reached and not kept: the record keeps 512 sites a person."
    }
    /// W19: when the machine last read its proxies.
    static func asOf(_ time: String) -> String { "As of \(time)" }
    /// W20, W21: how the list is made.
    static let howMade = "How this list is made"
    static let howMadeSays = "Each site is a name a session asked this machine’s proxy for. Sites are kept for 30 days after they were last asked for, and only you and the people who run this machine see the ones your sessions asked for. A tool that skips the proxy, like ssh, is not listed."

    /// X1 to X16: a site's page.
    static let statusLabel = "Status"
    static let becauseRequired = "Always allowed: Claude needs it."
    static let becauseDefault = "Allowed on every machine that limits sessions."
    static let becauseEnv = "Allowed in this machine’s own settings."
    static let becauseEngine = "Allowed for the engines these sessions use."
    static let notListed = "Not on the list of sites sessions here may reach."
    static let notListedPlain = "Not listed for plain HTTP here. Over HTTPS it is treated like any other site."
    static func otherPort(_ port: Int) -> String { "Asked for on port \(port). Only port 443 is reached through this machine, and plain HTTP on port 80." }
    static let byAddress = "Asked for by address. Only sites asked for by name can be allowed."
    static let neverReached = "Its name leads to an address sessions are never let reach, such as this machine’s own or another person’s session."
    /// X20 (protocol 33): refused for the machine's own network, not the list.
    static let onOwnNetwork = "Its name leads to an address on this machine’s own network, which sessions here are refused unless whoever runs the machine lets them reach it."
    /// W22: the same, in a row's line after its status word.
    static let ownNetworkRow = "on this machine’s own network"
    static let noLongerAllowed = "No longer allowed here."
    static let firstAsked = "First asked for"
    static let lastAsked = "Last asked for"
    static let letThrough = "Let through"
    static let blockedTimes = "Blocked"
    static let sessionsLabel = "Sessions"
    /// X17 to X19: how to allow a site today, on the machine.
    static let allowing = "Allowing it"
    static func allowOnMachine(_ site: String) -> String { "On the machine, add \(site) to FLEETWRIGHT_SANDBOX_EGRESS_ALLOW in /etc/fleetwright.env and restart fleetwright." }
    static func allowPlainOnMachine(_ site: String) -> String { "On the machine, add \(site) to FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP in /etc/fleetwright.env and restart fleetwright." }

    /// SL1 to SL3: a session's line.
    static func sessionReached(_ n: Int) -> String { "Sites reached: \(n)" }
    static func sessionBlocked(_ n: Int, _ b: Int) -> String { "Sites reached: \(n) · \(b) blocked" }
    static func sessionWouldBlock(_ n: Int, _ b: Int) -> String { "Sites reached: \(n) · \(b) would be blocked" }

    // MARK: Choosing

    /// Whether a machine in this mode has a Sites reached row: only where
    /// its sessions go through a proxy, which is what records them.
    static func offered(_ mode: String?) -> Bool { mode == "allowlist" || mode == "observe" }

    /// What a site is now, on a machine in `mode`.
    enum Status: Hashable { case allowed, blocked, wouldBlock, unknown }

    /// THE LAST ASK DECIDES. Refused at its last ask is Blocked, in either
    /// mode (under observe that is only an address it never reaches).
    /// Otherwise under the allowlist it was let through, and under observe
    /// it was let through and would be refused by a list as it is now
    /// (`would`), or not. Any other mode, or a site with no times, is
    /// Unknown.
    static func status(mode: String?, site: Fleet.HostHealth.EgressSeen.Site) -> Status {
        guard let last = site.last else { return .unknown }
        if let refused = site.lastRefused, refused >= last { return .blocked }
        switch mode {
        case "allowlist": return .allowed
        case "observe": return wouldWord(site.would) == nil ? .allowed : .wouldBlock
        default: return .unknown
        }
    }

    static func statusWord(_ s: Status) -> String {
        switch s {
        case .allowed: return allowed
        case .blocked: return blocked
        case .wouldBlock: return wouldBlock
        case .unknown: return unknown
        }
    }

    /// A SEEN_WOULD word, or nil for none or one this phone does not know.
    static func wouldWord(_ said: String?) -> String? {
        switch said {
        case "unlisted", "port", "ip-literal": return said
        default: return nil
        }
    }

    /// Whether the site is one a person could allow on the machine today: a
    /// name, asked for on the port its kind uses, and not on the list.
    static func unlisted(mode: String?, site: Fleet.HostHealth.EgressSeen.Site) -> Bool {
        let s = status(mode: mode, site: site)
        return (s == .blocked && site.why == "unlisted") || (s == .wouldBlock && site.would == "unlisted")
    }

    /// The one sentence that says why, by what the machine said, or nil
    /// where it said nothing this phone can word. `machine` and `me` are
    /// the next round's, which allows sites from a phone; they have no
    /// sentence here yet and are said as nothing rather than as another.
    static func reason(mode: String?, site: Fleet.HostHealth.EgressSeen.Site) -> String? {
        let s = status(mode: mode, site: site)
        let word = s == .blocked ? site.why : s == .wouldBlock ? site.would : nil
        switch s {
        case .blocked, .wouldBlock:
            switch word {
            case "unlisted": return site.kind == "http" ? notListedPlain : notListed
            case "port": return otherPort(site.port)
            case "ip-literal": return byAddress
            case "loopback", "link-local", "unspecified", "multicast", "podman", "egress-subnet": return neverReached
            case "removed": return noLongerAllowed
            case "lan": return onOwnNetwork
            default: return nil
            }
        case .allowed:
            switch site.allowedBy {
            case "required": return becauseRequired
            case "default": return becauseDefault
            case "env": return becauseEnv
            case "engine": return becauseEngine
            case "machine", "me": return nil
            default: return nil
            }
        case .unknown: return nil
        }
    }

    /// The site as its page's title: its name, and its port where it is not
    /// the one its kind uses.
    static func siteTitle(_ site: Fleet.HostHealth.EgressSeen.Site) -> String {
        let usual = site.kind == "http" ? 80 : 443
        return site.port == usual ? site.host : "\(site.host):\(site.port)"
    }

    /// A row's line: what it is, how often (refused when it is Blocked,
    /// let through otherwise), and how long ago it was last asked for.
    static func rowLine(mode: String?, site: Fleet.HostHealth.EgressSeen.Site, now: Date = Date()) -> String {
        let s = status(mode: mode, site: site)
        let n = s == .blocked ? (site.refused ?? 0) : (site.n ?? 0)
        let when = site.last.map { ago($0, now: now) } ?? unknown
        let word = lanRefused(s, site) ? "\(statusWord(s)) · \(ownNetworkRow)" : statusWord(s)
        return site.kind == "http" ? rowLinePlain(word, n, when) : rowLine(word, n, when)
    }

    /// Blocked at its last ask for the machine's own network (protocol 33):
    /// a row says so after its status word, so nobody reads it as the list.
    static func lanRefused(_ s: Status, _ site: Fleet.HostHealth.EgressSeen.Site) -> Bool {
        s == .blocked && site.why == "lan"
    }

    /// The rest of a row's line after its status word, which a row draws
    /// in the status's own tone (W12 without its first part).
    static func rowRest(mode: String?, site: Fleet.HostHealth.EgressSeen.Site, now: Date = Date()) -> String {
        let s = status(mode: mode, site: site)
        let n = s == .blocked ? (site.refused ?? 0) : (site.n ?? 0)
        let when = site.last.map { ago($0, now: now) } ?? unknown
        let rest = site.kind == "http" ? "plain HTTP · \(times(n)) · \(when)" : "\(times(n)) · \(when)"
        return lanRefused(s, site) ? "\(ownNetworkRow) · \(rest)" : rest
    }

    /// Milliseconds since the epoch, as words: "2 hours ago".
    static func ago(_ ms: Double, now: Date = Date()) -> String {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .full
        return f.localizedString(for: Date(timeIntervalSince1970: ms / 1000), relativeTo: now)
    }

    /// Blocked and would-be-blocked first, then the most recently asked for.
    static func ordered(mode: String?, _ sites: [Fleet.HostHealth.EgressSeen.Site]) -> [Fleet.HostHealth.EgressSeen.Site] {
        let rank: (Fleet.HostHealth.EgressSeen.Site) -> Int = { notAllowed(status(mode: mode, site: $0)) ? 0 : 1 }
        return sites.sorted { a, b in
            rank(a) != rank(b) ? rank(a) < rank(b) : (a.last ?? 0) > (b.last ?? 0)
        }
    }

    /// The sites a list or a line counts: every entry this phone may see, or
    /// one session's.
    static func sitesSeen(_ seen: Fleet.HostHealth.EgressSeen, session: String? = nil) -> [Fleet.HostHealth.EgressSeen.Site] {
        seen.people.flatMap(\.sites).filter { site in session.map { site.sessions.contains($0) } ?? true }
    }

    /// Blocked, or would be: what a header and a row count.
    static func notAllowed(_ s: Status) -> Bool { s == .blocked || s == .wouldBlock }

    /// How many sites, and how many of them are blocked (allowlist) or are
    /// blocked or would be (observe).
    static func counts(mode: String?, _ sites: [Fleet.HostHealth.EgressSeen.Site]) -> (n: Int, b: Int) {
        (sites.count, sites.filter { notAllowed(status(mode: mode, site: $0)) }.count)
    }

    /// E23's value on the machine's page, by what the machine said.
    static func machineRow(mode: String?, seen: Fleet.HostHealth.EgressSeen?) -> String {
        guard let seen else { return unknown }
        if seen.recording == false { return notRecorded }
        let (n, b) = counts(mode: mode, sitesSeen(seen))
        if n == 0 { return noneYet }
        if b == 0 { return sites(n) }
        return mode == "observe" ? sitesWouldBlock(n, b) : sitesBlocked(n, b)
    }

    /// The Sites page's first sentence: Unknown, not recording, nothing
    /// yet, or what was blocked or would be.
    static func header(machine: String, mode: String?, seen: Fleet.HostHealth.EgressSeen?, session: String? = nil, administers: Bool = false) -> String {
        guard let seen else { return notSaid(machine) }
        if seen.recording == false { return cannotRecord(machine) }
        let (n, b) = counts(mode: mode, sitesSeen(seen, session: session))
        if n == 0 { return administers ? noneAtAll(machine) : noneOfYours(machine) }
        if mode == "observe" { return b == 0 ? wouldBlockNone(machine) : wouldBlockOf(machine, b, n) }
        return b == 0 ? letThroughAll(machine) : blockedOf(machine, b, n)
    }

    /// Whose sessions a group is.
    static func groupTitle(_ person: Fleet.HostHealth.EgressSeen.Person) -> String {
        if person.you == true { return yours }
        if person.owner == "box" { return machineItself }
        if let who = person.who, !who.isEmpty { return theirs(who) }
        return someoneElse
    }

    /// A session's line, or nil where nothing is drawn: the machine has
    /// not said, does not record, or nothing here is of this session's
    /// person (this person's own entry, or a site the session asked for in
    /// an entry this person may see because they run the machine).
    static func sessionLine(mode: String?, seen: Fleet.HostHealth.EgressSeen?, session: String) -> String? {
        guard let seen, seen.recording == true else { return nil }
        let mine = sitesSeen(seen, session: session)
        guard !mine.isEmpty || seen.people.contains(where: { $0.you == true }) else { return nil }
        let (n, b) = counts(mode: mode, mine)
        if b == 0 { return sessionReached(n) }
        return mode == "observe" ? sessionWouldBlock(n, b) : sessionBlocked(n, b)
    }
}

/// Allowing a site from the phone (protocol 31, docs/egress.md "Allowing a
/// site from the phone"): the words, and where Allow and Stop allowing are
/// drawn. EgressSites.swift draws them. Android's EgressAllow in Egress.kt
/// says the same, word for word (test/egress-in-apps.test.js).
///
/// DRAWN ONLY WHERE THE MACHINE WOULD TAKE IT (C-2): it speaks 31 and has
/// said what is allowed (`egressAllowed`), its sessions go through a proxy
/// (allowlist or observe), the site is a name its list does not hold, asked
/// for on the port its kind uses, and the person may: for their own
/// sessions where the site is in their own entry, for everybody where they
/// run the machine and, on one that pins its admins, are one of them
/// (HostHealth.boxWideAllowed). Never from a notification on the Lock
/// Screen: the person opens the site's page and decides there.
enum EgressAllow {
    /// The first protocol whose machines take `egressallow`.
    static let since = 31

    /// What a page needs to know of the machine to offer anything.
    struct Machine: Hashable {
        /// What the machine says it speaks (HostHealth.protocol).
        var speaks: Int? = nil
        /// What it says is allowed from a phone, nil where it has not said.
        var allowed: Fleet.HostHealth.EgressAllowed? = nil
        /// Whether this person runs it, and it takes box-wide changes from
        /// them where it pins its admins.
        var runs = false
    }

    /// What the fleet's list says of a machine, for a session's page: nil
    /// for one it has no health for, which offers nothing.
    static func machine(_ host: Fleet.FleetHost?) -> Machine? {
        guard let host, let health = host.health else { return nil }
        return Machine(speaks: health.`protocol`, allowed: health.egressAllowed, runs: host.mayAdminister && health.boxWideAllowed)
    }

    /// For whom a site is allowed: the person's own sessions here, or everybody's.
    enum Scope: String, Hashable { case me, machine }

    // MARK: The words (the same on Android)

    /// A2, A3: the two buttons.
    static let forMe = "Allow for my sessions"
    static func forEveryone(_ machine: String) -> String { "Allow for everyone on \(machine)" }
    /// A4: under them.
    static let soon = "Sessions already running reach it within a few seconds of allowing it."
    /// A5 to A8: the question before it is sent, which says what is opened.
    static func askTitle(_ site: String) -> String { "Allow \(site)?" }
    static func askMe(_ site: String, _ machine: String, plain: Bool) -> String {
        plain
            ? "Your sessions on \(machine), the ones running now included, will reach \(site) over plain HTTP, which anybody on the way can read and change."
            : "Your sessions on \(machine), the ones running now included, will reach \(site). Whatever they send it leaves the machine."
    }
    static func askEveryone(_ site: String, _ machine: String, plain: Bool) -> String {
        plain
            ? "Every person’s sessions on \(machine), the ones running now included, will reach \(site) over plain HTTP, which anybody on the way can read and change."
            : "Every person’s sessions on \(machine), the ones running now included, will reach \(site). Whatever they send it leaves the machine."
    }
    static let allow = "Allow"
    /// A9 to A13: taking it off again.
    static let stopMine = "Stop allowing for my sessions"
    static let stopEveryone = "Stop allowing for everyone"
    static func stopTitle(_ site: String) -> String { "Stop allowing \(site)?" }
    static func stopSays(_ site: String, _ machine: String) -> String { "Sessions on \(machine) will be refused \(site) again, and a connection to it that is open now is closed." }
    static let stop = "Stop allowing"
    /// A14: while the machine is asked.
    static func asking(_ machine: String) -> String { "Asking \(machine)…" }
    /// A15 to A17: the reason a site is allowed, for the two a phone made.
    static let becauseMachine = "Allowed from a phone for everyone on this machine."
    static let becauseYours = "Allowed from a phone for your sessions here."
    static let becauseTheirs = "Allowed from a phone for this person’s sessions here."
    /// A18: a machine too old to be asked, before how to allow it there.
    static func tooOld(_ machine: String) -> String { "\(machine) runs a release from before a site could be allowed from a phone." }
    /// A19 to A21: the list of what a phone allowed, on the Sites page.
    static let allowedTitle = "Allowed from a phone"
    static let forEveryoneRow = "For everyone"
    static let forYouRow = "For your sessions"
    static func forThemRow(_ who: String) -> String { "For \(who)’s sessions" }
    static let forSomeoneRow = "For someone else’s sessions"
    static func moreAllowed(_ n: Int) -> String { n == 1 ? "1 more is allowed and not shown here." : "\(n) more are allowed and not shown here." }
    static let plainSuffix = " · plain HTTP"

    // MARK: Choosing

    /// A name a list may hold: lowercase, with a dot and a top level of
    /// letters, never an address (egress.js ALLOW_SITE_RE).
    static func isName(_ host: String) -> Bool {
        host.range(of: "^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", options: .regularExpression) != nil
    }

    /// `https` or `http`, as `egressallow` says it, for a site as the record
    /// says it (`connect` or `http`).
    static func kind(_ site: Fleet.HostHealth.EgressSeen.Site) -> String { site.kind == "http" ? "http" : "https" }

    /// Whether this machine can be asked at all: it speaks 31, it has said
    /// what is allowed, and its sessions go through a proxy.
    static func askable(mode: String?, machine: Machine) -> Bool {
        (machine.speaks ?? 0) >= since && machine.allowed != nil && EgressSites.offered(mode)
    }

    /// For whom this person may allow this site on this machine, the order
    /// the buttons are drawn in; empty draws none. `yours` is whether the
    /// site is in this person's own entry, which is the one a site allowed
    /// for their sessions would reach.
    static func scopes(mode: String?, machine: Machine, site: Fleet.HostHealth.EgressSeen.Site, yours: Bool) -> [Scope] {
        guard askable(mode: mode, machine: machine), let allowed = machine.allowed,
              isName(site.host), EgressSites.unlisted(mode: mode, site: site) else { return [] }
        let kind = site.kind
        var out: [Scope] = []
        if yours, !(allowed.yours?.list(kind).contains(site.host) ?? false) { out.append(.me) }
        // For everybody only where the machine's own list is shown to this
        // person: one they cannot see, they cannot tell is not there.
        if machine.runs, let list = allowed.machine?.list(kind), !list.contains(site.host) { out.append(.machine) }
        return out
    }

    /// What this person may stop allowing for this site, by why it is
    /// allowed now: their own, or everybody's where they run the machine.
    static func removable(mode: String?, machine: Machine, site: Fleet.HostHealth.EgressSeen.Site, yours: Bool) -> Scope? {
        guard askable(mode: mode, machine: machine), isName(site.host) else { return nil }
        switch site.allowedBy {
        case "me": return yours ? .me : nil
        case "machine": return machine.runs ? .machine : nil
        default: return nil
        }
    }

    /// The reason a site a phone allowed is allowed, or nil for any other.
    static func reason(_ site: Fleet.HostHealth.EgressSeen.Site, yours: Bool) -> String? {
        switch site.allowedBy {
        case "machine": return becauseMachine
        case "me": return yours ? becauseYours : becauseTheirs
        default: return nil
        }
    }

    /// One row of the list of what a phone allowed.
    struct Row: Hashable, Identifiable {
        let site: String
        /// `https` or `http`.
        let kind: String
        let scope: Scope
        /// Whose, for a row of somebody else's: their address, or nil.
        let who: String?
        let yours: Bool
        var id: String { "\(scope.rawValue)|\(who ?? "")|\(kind)|\(site)" }
        var line: String {
            let whose: String
            switch scope {
            case .machine: whose = EgressAllow.forEveryoneRow
            case .me: whose = yours ? EgressAllow.forYouRow : who.map { EgressAllow.forThemRow($0) } ?? EgressAllow.forSomeoneRow
            }
            return kind == "http" ? whose + EgressAllow.plainSuffix : whose
        }
    }

    /// Everything a phone allowed that this person is shown: everybody's
    /// first, then their own, then others' (for whoever runs the machine).
    static func rows(_ allowed: Fleet.HostHealth.EgressAllowed?) -> [Row] {
        guard let allowed else { return [] }
        var out: [Row] = []
        if let m = allowed.machine {
            out += m.https.map { Row(site: $0, kind: "https", scope: .machine, who: nil, yours: false) }
            out += m.http.map { Row(site: $0, kind: "http", scope: .machine, who: nil, yours: false) }
        }
        for p in allowed.people.sorted(by: { ($0.you == true ? 0 : 1) < ($1.you == true ? 0 : 1) }) {
            let yours = p.you == true
            out += p.https.map { Row(site: $0, kind: "https", scope: .me, who: p.who, yours: yours) }
            out += p.http.map { Row(site: $0, kind: "http", scope: .me, who: p.who, yours: yours) }
        }
        return out
    }

    /// Whether this person may stop allowing a row: their own, or
    /// everybody's where they run the machine. Somebody else's own is theirs.
    static func mayStop(_ row: Row, machine: Machine) -> Bool {
        row.scope == .machine ? machine.runs : row.yours
    }
}

// MARK: - The machine's own network (protocol 33)

/// Whether a machine's sessions may reach its own network (docs/egress.md,
/// "The machine's own network"): the words, and when the row and its switch
/// are drawn. MachineLanRow draws them. Android's EgressLan in Egress.kt
/// says the same, word for word (test/egress-in-apps.test.js).
///
/// OFF UNLESS WHOEVER RUNS THE MACHINE TURNS IT ON. A machine on 33 refuses
/// a name that leads to its LAN, carrier-grade NAT and Tailscale addresses,
/// or IPv6 unique local addresses, after the name is looked up; turned on,
/// its sessions reach them through the same proxy. The switch is signed on
/// this phone for that one request, never delegated (`egresslan`).
///
/// DRAWN ONLY WHERE THE MACHINE SAYS (C-5): it reports `egressLan` as true
/// or false, and its sessions go through a proxy (allowlist or observe). A
/// machine older than 33 says nothing and is shown nothing: it never kept
/// its sessions off that network. THE SWITCH ONLY FOR WHOEVER MAY TURN IT
/// (C-2): they run the machine, and it takes box-wide changes from them;
/// everybody else sees On or Off, as a value.
enum EgressLan {
    /// The first protocol whose machines take `egresslan`.
    static let since = 33

    // MARK: The words (the same on Android)

    /// L1: the row.
    static let title = "Sessions may reach this network"
    /// L2, L3: the value, for somebody who may not turn it.
    static let on = "On"
    static let off = "Off"
    /// L4, L5: the line under it.
    static let onSays = "Sessions here can reach the network this machine is on: its LAN, Tailscale and other private addresses."
    static let offSays = "Sessions here are refused the network this machine is on: its LAN, Tailscale and other private addresses, even for a site allowed by name."
    /// L6 to L8: the question before turning it on, which says what it opens.
    static let askOnTitle = "Let sessions reach this network?"
    static func askOn(_ machine: String) -> String {
        "Every person’s sessions on \(machine), the ones running now included, will reach the devices on its network: your router, other computers, and anything with a private or Tailscale address. A site allowed by name that leads there is reached too."
    }
    static let turnOn = "Let them reach it"
    /// L9 to L11: and before turning it off.
    static let askOffTitle = "Keep sessions off this network?"
    static func askOff(_ machine: String) -> String {
        "Sessions on \(machine) will be refused its network again, and a connection to it that is open now is closed."
    }
    static let turnOff = "Keep them off"
    /// L12: while the machine is asked.
    static func asking(_ machine: String) -> String { "Asking \(machine)…" }

    // MARK: Choosing

    /// Whether the row is drawn: the machine said, and its sessions go
    /// through a proxy, which is what keeps them off that network.
    static func shown(mode: String?, lan: Bool?) -> Bool {
        lan != nil && EgressSites.offered(mode)
    }

    /// The value and the line, for what the machine says.
    static func value(_ on: Bool) -> String { on ? Self.on : Self.off }
    static func says(_ on: Bool) -> String { on ? onSays : offSays }
}

/// The machine's own network, on its page under Sites reached: the switch
/// for whoever may turn it, with the question before it is sent and the
/// machine's answer under it, or the value for anybody else. It owns its
/// busy flag (EgressAllowControl's shape), and shows the machine's answer as
/// it said it: the switch moves when the machine says it took the change,
/// never before (C-5).
struct MachineLanRow: View {
    let machine: String
    /// What the machine reports.
    let on: Bool
    let mayTurn: Bool
    let settings: Settings?
    /// The way it was asked to go, while the question is open.
    @State private var asked: Bool? = nil
    /// What the machine said it took, until its next report says the same.
    @State private var took: Bool? = nil
    @State private var busy = false
    @State private var message = ""
    @State private var failed = false

    private var now: Bool { took ?? on }

    var body: some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            if mayTurn, settings != nil {
                Toggle(isOn: Binding(get: { now }, set: { asked = $0 })) {
                    Text(busy ? EgressLan.asking(machine) : EgressLan.title)
                        .fleetType(.body)
                }
                .disabled(busy)
                .frame(minHeight: 44)
                .confirmationDialog(asked == true ? EgressLan.askOnTitle : EgressLan.askOffTitle,
                                    isPresented: Binding(get: { asked != nil }, set: { if !$0 { asked = nil } }),
                                    titleVisibility: .visible) {
                    let to = asked ?? !now
                    Button(to ? EgressLan.turnOn : EgressLan.turnOff, role: to ? .destructive : nil) { Task { await send(to) } }
                } message: {
                    Text(asked == true ? EgressLan.askOn(machine) : EgressLan.askOff(machine))
                }
            } else {
                LabeledContent(EgressLan.title) {
                    Text(EgressLan.value(now))
                        .fleetType(.bodySmall)
                        .foregroundStyle(Design.Palette.ink)
                        .contentTransition(.opacity)
                }
                .fleetType(.body)
                .frame(minHeight: 44)
            }
            Text(EgressLan.says(now))
                .fleetType(.bodySmall)
                .foregroundStyle(Design.Palette.inkDim)
                .fixedSize(horizontal: false, vertical: true)
                .contentTransition(.opacity)
            if !message.isBlank {
                Text(message)
                    .fleetType(.label)
                    .foregroundStyle(failed ? Design.Palette.bad : Design.Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        // A CHANGE OF STATE MOVES, as a crossfade (docs/design-system.md,
        // Motion): the line under the switch is news when it turns.
        .animation(Design.Motion.change, value: now)
        .onChange(of: on) { _, said in if took == said { took = nil } }
    }

    @MainActor
    private func send(_ to: Bool) async {
        guard let settings else { return }
        asked = nil
        busy = true
        defer { busy = false }
        withAnimation(Design.Motion.change) { message = "" }
        var ok = false
        var said = ""
        do {
            let reply = try await Fleet(settings: settings).egressLan(host: machine, on: to)
            ok = reply.ok == true
            said = reply.text.flatMap { $0.isBlank ? nil : $0 } ?? reply.refusalTitle
        } catch {
            said = error.localizedDescription
        }
        withAnimation(Design.Motion.change) {
            failed = !ok
            message = said
            if ok { took = to }
        }
    }
}
