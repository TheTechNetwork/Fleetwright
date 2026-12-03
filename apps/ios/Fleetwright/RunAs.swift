import Foundation

/// The account a machine runs as, named under Add a machine (`runAs`).
///
/// AN ACCOUNT ON THE PIN. A pairing code for a machine can name the local
/// account the machine's service runs as, and the install command the
/// coordinator answers with then carries it: `sudo FLEETWRIGHT_USER=fleetbox
/// FLEETWRIGHT_ENROL_PIN=… /bin/sh`. Blank is what it always was: whoever
/// runs the line. A Mac other members use is better run as a standard account
/// made for it, and before this the only way to say so was to edit the line
/// by hand.
///
/// THREE PLACES CHECK THE NAME, and this is the first and the weakest. The
/// coordinator refuses a name outside the pattern, or a reserved one, with a
/// sentence of its own (`runAsRefusal`, src/fleet/coordinator/enrollment.js),
/// and the installer checks it again on the machine, where it can also see
/// whether the account exists. This check is here so the button is not
/// offered for a name that would be refused, in the person's words rather
/// than a refusal from the network (C-2).
///
/// THE PATTERN IS THE COORDINATOR'S, copied character for character, and
/// test/run-as-ios-in-apps.test.js holds the two equal. Every character it
/// allows is inert in a shell, which is why the install command carries the
/// name with no quoting.
enum RunAs {
    /// `RUN_AS_PATTERN` in enrollment.js: a letter or underscore, then up to
    /// 31 more of letters, digits, dot, dash and underscore.
    static let pattern = "^[A-Za-z_][A-Za-z0-9_.-]{0,31}$"

    /// The name as it is sent: trimmed, because a space typed after it is not
    /// part of an account. The coordinator does not trim, so the phone does.
    static func trimmed(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Why this name will not do, or nil when it may be sent. Blank is nil:
    /// no account is the default, and asks for nothing.
    ///
    /// ROOT IS REFUSED BY NAME, in any case: every session would run with full
    /// control of the machine. `toor` is the BSD spelling of the same uid 0.
    /// `fleetwright-sidecar` is the account the machine's link to the fleet
    /// runs as, kept apart from sessions so they cannot reach the machine's
    /// key; a session running as it would undo that.
    static func problem(_ raw: String) -> String? {
        let name = trimmed(raw)
        if name.isEmpty { return nil }
        if name.range(of: pattern, options: .regularExpression) == nil {
            // "OR UNDERSCORE": the pattern takes `_svc`, and a sentence
            // narrower than the rule it explains claims a refusal that is
            // not there (C-5).
            return "Letters, digits, dot, dash and underscore, starting with a letter or underscore, up to 32."
        }
        switch name.lowercased() {
        case "root", "toor":
            return "Not root. Name an account sessions can run as."
        case "fleetwright-sidecar":
            return "That account is Fleetwright's own. Name another."
        default:
            return nil
        }
    }

    /// Whether the coordinator dropped an account it was sent.
    ///
    /// THE ECHO IS HOW AN OLDER COORDINATOR IS TOLD APART, with no protocol
    /// bump: one that knows the field answers with it exactly (or refuses
    /// it), and one that does not leaves it out. A code minted there would
    /// install a machine running as whoever pasted the line, which is the
    /// thing the person just said not to do, so the screen shows no install
    /// command for it (C-5). Nothing sent is never dropped.
    static func dropped(sent: String?, echoed: String?) -> Bool {
        sent != nil && echoed != sent
    }
}
