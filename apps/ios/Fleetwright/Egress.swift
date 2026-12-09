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
