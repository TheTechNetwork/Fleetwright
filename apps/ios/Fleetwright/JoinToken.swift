import Foundation

/// A join token, as this phone makes and shows one: Add a machine, Set up a
/// machine later (docs/auth-and-join.md, "Join tokens").
///
/// A PIN THAT DOES NOT HAVE TO BE TYPED IN TEN MINUTES. A token adds one new
/// machine, under the name the person gives it, for an hour, a day or a week,
/// from an install command, a deb preseed or cloud-init at first boot, with
/// nobody there. The fleet makes it, holds it to that name and one use, and
/// takes the host out again if a copy is ever presented after the machine
/// (src/fleet/coordinator/join-tokens.js).
///
/// SHOWN ONCE. Only the reply that makes it carries the token; the list of
/// waiting ones names the machine and the time, and nothing that would add it.
///
/// OFFERED ONLY WHERE IT EXISTS (C-2). The screen asks for the waiting list
/// first, and a fleet that does not answer it (an older one answers 404) is
/// shown nothing at all: no section, no button, no error.
///
/// The words are Android's (JoinToken.kt), one list in
/// test/helpers/join-token-words.js that test/join-token-ios-in-apps.test.js
/// holds this phone to.
enum JoinToken {
    /// The coordinator's shape for one: `fwj_`, a twelve-hex id, a
    /// forty-eight-hex secret.
    static let tokenPattern = "^fwj_[0-9a-f]{12}_[0-9a-f]{48}$"
    /// A machine's name as the coordinator takes one, every character inert in a shell.
    static let namePattern = "^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$"

    enum Words {
        static let section = "Set up a machine later"
        static let open = "New join token"
        static let explain = "For a machine nobody will be at when it installs: an image build, cloud-init or a script. It joins once, by itself, under the name you give it here."
        static let nameLabel = "Machine name"
        static let namePrompt = "The name it joins as"
        static let nameProblem = "Letters, digits, dot, dash and underscore, starting with a letter or digit, up to 64."
        static let lifeLabel = "Works for"
        static let accountLabel = "Account it runs as"
        static let accountPrompt = "Blank for whoever runs the install"
        static let make = "Make join token"
        static let installLabel = "On the machine, as root:"
        static let cloudLabel = "Or as its cloud-init, for its first boot:"
        static let copyInstall = "Copy install command"
        static let copyCloud = "Copy cloud-init"
        static let copyToken = "Copy join token"
        static let copied = "Copied"
        static let shownOnce = "Shown once. Copy it now: your fleet keeps no copy it can show again."
        static let waiting = "Waiting to join"
        static let noneWaiting = "None waiting."
        static let cancel = "Cancel"

        /// The one sentence the design turns on: one machine, one name, until
        /// a time, and where it must never go.
        static func warning(name: String, until: String) -> String {
            "Anyone with this can add a machine named \(name) to your fleet until \(until). Put it in that one machine's setup, never in an image others start from."
        }

        static func until(_ when: String) -> String { "Until \(when)" }

        /// A fleet that gave no install command: the token by itself, spent on
        /// a machine already installed.
        static func noInstall(_ token: String) -> String { "On that machine: fleetwright-sidecar enrol \(token)" }
    }

    /// A life on offer, in the coordinator's hours.
    struct Life: Identifiable, Hashable {
        let hours: Int
        let words: String
        var id: Int { hours }
    }

    /// An hour, a day, a week: the three a person picks from. A day unless
    /// they say otherwise, as the coordinator's own default is.
    static let lives = [Life(hours: 1, words: "1 hour"), Life(hours: 24, words: "1 day"), Life(hours: 168, words: "7 days")]
    static let defaultHours = 24

    static func isToken(_ value: String) -> Bool {
        value.range(of: tokenPattern, options: .regularExpression) != nil
    }

    static func trimmed(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Why this name will not do, or nil. Blank is nil: the button waits for
    /// a name rather than refusing an empty field out loud.
    static func nameProblem(_ raw: String) -> String? {
        let name = trimmed(raw)
        if name.isEmpty { return nil }
        return name.range(of: namePattern, options: .regularExpression) == nil ? Words.nameProblem : nil
    }

    /// Whether the button may be offered: a name that will be taken, and an
    /// account that will be, or none (C-2).
    static func canMake(name: String, runAs: String) -> Bool {
        !trimmed(name).isEmpty && nameProblem(name) == nil && RunAs.problem(runAs) == nil
    }

    /// The install command, kept only when it carries this token as an
    /// environment variable and nowhere else: never in the address, never
    /// twice. Anything else shows no command (C-5): a command that leaked the
    /// token into a log is worse than none.
    static func checkedInstall(_ line: String?, token: String) -> String? {
        guard let line, isToken(token), line.hasPrefix("curl -fsSL "), !line.contains("?") else { return nil }
        let parts = line.components(separatedBy: token)
        guard parts.count == 2, parts[0].hasSuffix("FLEETWRIGHT_JOIN_TOKEN="), parts[1] == " /bin/sh" else { return nil }
        return line
    }

    /// The cloud-init a first boot runs: the reply's own when it is one, or
    /// else made from the install command, which is the same document.
    static func cloudInit(reply: String?, install: String?, token: String) -> String? {
        if let reply, reply.hasPrefix("#cloud-config\n"), reply.components(separatedBy: token).count == 2 { return reply }
        guard let line = checkedInstall(install, token: token) else { return nil }
        return cloudInit(fromInstall: line)
    }

    /// runcmd runs as root, so the command without sudo, single-quoted for
    /// YAML. Nothing in a checked command can close the quote; a command with
    /// a quote in it makes nothing.
    static func cloudInit(fromInstall line: String) -> String? {
        guard !line.contains("'"), let pipe = line.range(of: " | sudo ") else { return nil }
        let asRoot = line.replacingCharacters(in: pipe, with: " | ")
        return "#cloud-config\nruncmd:\n  - '\(asRoot)'\n"
    }
}
