import XCTest

@testable import Fleetwright

/// What sessions can reach on the internet, as this phone says it
/// (Egress.swift, docs/egress.md).
///
/// WHAT IS PINNED: the row and the sentence a machine's page draws for each
/// word a machine can send, nothing and a word this phone does not know
/// included, both of which are Unknown and never open (C-5); the session
/// line for each pairing of what a session started with and what its machine
/// says now, and no line while the machine has not said; New session's line
/// for the machine chosen. Each from JSON as the fleet sends it, so the
/// decode is pinned too: a field the decoder dropped would read as Unknown
/// on every machine. Android's EgressTest.kt pins the same, and
/// test/egress-in-apps.test.js holds the two phones to the same words.
final class EgressTests: XCTestCase {

    private func health(_ fields: String) throws -> Fleet.HostHealth {
        try JSONDecoder().decode(Fleet.HostHealth.self, from: Data("{\(fields)}".utf8))
    }

    private func session(_ fields: String) throws -> Fleet.Session {
        let json = #"{"name":"fix-login","status":"running""# + (fields.isEmpty ? "" : ",\(fields)") + "}"
        return try JSONDecoder().decode(Fleet.Session.self, from: Data(json.utf8))
    }

    // MARK: A machine's page

    func testAMachinesRowAndSentenceFollowWhatItSaysAndNothingSaidIsUnknown() throws {
        func page(_ fields: String) throws -> [String] {
            let h = try health(fields)
            return [EgressWords.row(h.egress), EgressWords.sentence(h.egress, why: h.egressWhy)] + EgressWords.why(h.egress)
        }
        XCTAssertEqual(try page(#""egress":"allowlist","egressSource":"env","egressWhy":null"#), [
            "Limited",
            "Sessions here reach only the sites allowed for them.",
            "Always reachable: Claude. Reachable by default: GitHub and the package registries this machine lists. Each person’s engines add the sites they need, for that person’s sessions only.",
        ])
        XCTAssertEqual(try page(#""egress":"observe","egressSource":"default""#), [
            "Watched",
            "Nothing through this machine’s proxy is blocked yet; each session lists what a list would block.",
            "Always reachable: Claude. Reachable by default: GitHub and the package registries this machine lists. Each person’s engines add the sites they need, for that person’s sessions only.",
            "A tool that skips the proxy, like ssh, cannot reach the internet here, even while nothing is blocked.",
        ])
        XCTAssertEqual(try page(#""egress":"open","egressSource":"default","egressWhy":null"#),
                       ["Open", "Sessions here can reach any site on the internet."])
        XCTAssertEqual(try page(#""egress":"open","egressSource":"default","egressWhy":"docker""#),
                       ["Open", "Sessions here can reach any site: this machine runs its containers with docker, and limiting them needs podman."])
        XCTAssertEqual(try page(#""egress":"open","egressSource":"env","egressWhy":"args""#),
                       ["Open", "Sessions here can reach any site: this machine’s configuration gives them network access of their own."])
        // A reason with no words yet is still open, said plainly.
        XCTAssertEqual(try page(#""egress":"open","egressWhy":"machines""#),
                       ["Open", "Sessions here can reach any site on the internet."])
        XCTAssertEqual(try page(#""egress":"none","egressSource":null"#),
                       ["No sandbox", "Sessions here run without a container, so nothing here limits what they reach."])

        // CANNOT TELL IS UNKNOWN, NEVER OPEN: a machine too old to say, one
        // that said null, and a word that is not one of the four.
        let unknown = ["Unknown", "This machine has not said what its sessions can reach. Update fleetwright on it."]
        XCTAssertEqual(try page(#""protocol":26"#), unknown)
        XCTAssertEqual(try page(#""egress":null"#), unknown)
        XCTAssertEqual(try page(#""egress":"list""#), unknown)
    }

    func testARebuiltHealthKeepsWhatTheMachineSaidItsSessionsReach() throws {
        // A Check or a label change rebuilds the health; one that dropped
        // these would turn a limited machine Unknown until the next frame.
        let h = try health(#""egress":"open","egressSource":"env","egressWhy":"args""#)
        let after = h.withLabels(all: ["gpu"], set: ["gpu"])
        XCTAssertEqual([after.egress, after.egressSource, after.egressWhy], ["open", "env", "args"])
        let channel = h.withChannel("rolling", pinned: false)
        XCTAssertEqual([channel.egress, channel.egressSource, channel.egressWhy], ["open", "env", "args"])
    }

    // MARK: A session's page

    func testASessionsLineSaysWhatItStartedWithAndWhyItDiffersFromItsMachine() throws {
        func line(_ fields: String, machine: String?) throws -> String? {
            EgressWords.sessionLine(session: try session(fields).egress, machine: machine)
        }
        // E12, E14: the same as its machine.
        XCTAssertEqual(try line(#""egress":"allowlist""#, machine: "allowlist"), "Internet: limited")
        XCTAssertEqual(try line(#""egress":"open""#, machine: "open"), "Internet: open")
        // E13, E15: a watch, and no container.
        XCTAssertEqual(try line(#""egress":"observe""#, machine: "observe"), "Internet: watched")
        XCTAssertEqual(try line(#""egress":"none""#, machine: "none"), "Internet: not limited")
        // E16: a session from before its machine said, whatever the machine
        // says now, and a word this phone does not know.
        XCTAssertEqual(try line("", machine: "allowlist"), "Internet: unknown")
        XCTAssertEqual(try line(#""egress":"list""#, machine: "open"), "Internet: unknown")
        // E17: started open, on a machine limited or watched since.
        XCTAssertEqual(try line(#""egress":"open""#, machine: "allowlist"),
                       "Internet: open — started before this machine limited it, and limited when it restarts")
        XCTAssertEqual(try line(#""egress":"open""#, machine: "observe"),
                       "Internet: open — started before this machine limited it, and limited when it restarts")
        // E18: started limited, on a machine opened since.
        XCTAssertEqual(try line(#""egress":"allowlist""#, machine: "open"),
                       "Internet: limited — started before this machine opened it, and open when it restarts")
        // No line while the machine has not said: neither half is known.
        XCTAssertNil(try line(#""egress":"allowlist""#, machine: nil))
        XCTAssertNil(try line(#""egress":"allowlist""#, machine: "list"))
    }

    // MARK: New session

    func testNewSessionSaysWhatTheChosenMachineReaches() throws {
        func says(_ fields: String) throws -> String {
            EgressWords.startLine(try health(fields).egress, machine: "ops-box")
        }
        XCTAssertEqual(try says(#""egress":"allowlist""#), "Internet: limited on ops-box")
        XCTAssertEqual(try says(#""egress":"observe""#), "Internet: watched on ops-box")
        XCTAssertEqual(try says(#""egress":"open""#), "Internet: open on ops-box")
        XCTAssertEqual(try says(#""egress":"none""#), "Internet: not limited — ops-box runs sessions without a container")
        XCTAssertEqual(try says(#""protocol":26"#), "Internet: unknown on ops-box")
    }

    // MARK: Sites reached (protocol 30)

    /// A machine's report with one person's sites, as the fleet sends it.
    private func seen(_ sites: String, recording: String = "true", you: Bool = true, extra: String = "") throws -> Fleet.HostHealth.EgressSeen? {
        try health(#""egress":"allowlist","egressSeen":{"recording":"# + recording + #","readAt":1765800000000,"people":[{"owner":"person.0123456789abcdef","you":"# + (you ? "true" : "false") + #","sites":["# + sites + "]}" + extra + "]}").egressSeen
    }

    private func site(_ host: String = "example.com", port: Int = 443, kind: String = "connect", last: Double = 1765800000000, n: Int = 3, refused: Int = 0,
                      lastRefused: Double? = nil, why: String? = nil, would: String? = nil, allowedBy: String? = nil, sessions: [String] = ["api"]) -> Fleet.HostHealth.EgressSeen.Site {
        Fleet.HostHealth.EgressSeen.Site(host: host, port: port, kind: kind, first: last - 1000, last: last, n: n, refused: refused,
                                         lastRefused: lastRefused, why: why, would: would, allowedBy: allowedBy, sessions: sessions)
    }

    func testSitesReachedDecodesWhatItCanAndKeepsUnknownWordsAsSaid() throws {
        // Nothing said, null, and an object: nil, nil, and a report.
        XCTAssertNil(try health(#""egress":"allowlist""#).egressSeen)
        XCTAssertNil(try health(#""egress":"allowlist","egressSeen":null"#).egressSeen)
        XCTAssertEqual(try health(#""egressSeen":{"recording":true,"readAt":null,"people":[]}"#).egressSeen?.people.count, 0)
        // A site with no port is dropped; one with a word this phone does not
        // know is kept, and its word is Unknown to the status.
        let s = try XCTUnwrap(try seen(#"{"host":"a.example.com","kind":"connect"},{"host":"b.example.com","port":443,"kind":"connect","last":1765800000000,"lastRefused":1765800000000,"why":"some-new-word","allowedBy":"everyone","n":"three"}"#))
        XCTAssertEqual(s.people.first?.sites.map(\.host), ["b.example.com"])
        let b = try XCTUnwrap(s.people.first?.sites.first)
        XCTAssertNil(b.n, "a count that is not one is nil, never zero")
        XCTAssertEqual(EgressSites.status(mode: "allowlist", site: b), .blocked)
        XCTAssertNil(EgressSites.reason(mode: "allowlist", site: b), "no words for a word this phone does not know")
    }

    func testAStatusForEveryModeAndEveryWordTheFleetSends() {
        let refused = 1765800000000.0
        // Refused at its last ask: Blocked, in either mode, with the reason for its word.
        for (why, says) in [("unlisted", "Not on the list of sites sessions here may reach."),
                            ("port", "Asked for on port 8443. Only port 443 is reached through this machine, and plain HTTP on port 80."),
                            ("ip-literal", "Asked for by address. Only sites asked for by name can be allowed."),
                            ("removed", "No longer allowed here.")] {
            let s = site(port: why == "port" ? 8443 : 443, refused: 2, lastRefused: refused, why: why)
            XCTAssertEqual(EgressSites.status(mode: "allowlist", site: s), .blocked, why)
            XCTAssertEqual(EgressSites.reason(mode: "allowlist", site: s), says, why)
        }
        for why in ["loopback", "link-local", "unspecified", "multicast", "podman", "egress-subnet"] {
            let s = site(refused: 1, lastRefused: refused, why: why)
            XCTAssertEqual(EgressSites.status(mode: "observe", site: s), .blocked, "observe still refuses \(why)")
            XCTAssertEqual(EgressSites.reason(mode: "observe", site: s), "Its name leads to an address sessions are never let reach, such as this machine’s own or another person’s session.")
        }
        XCTAssertEqual(EgressSites.reason(mode: "allowlist", site: site(port: 80, kind: "http", refused: 1, lastRefused: refused, why: "unlisted")),
                       "Not listed for plain HTTP here. Over HTTPS it is treated like any other site.")
        // Let through: Allowed, with why the lists allow it.
        for (by, says) in [("required", "Always allowed: Claude needs it."), ("default", "Allowed on every machine that limits sessions."),
                           ("env", "Allowed in this machine’s own settings."), ("engine", "Allowed for the engines these sessions use.")] {
            let s = site(allowedBy: by)
            XCTAssertEqual(EgressSites.status(mode: "allowlist", site: s), .allowed, by)
            XCTAssertEqual(EgressSites.reason(mode: "allowlist", site: s), says, by)
        }
        // The next round's words have no sentence here yet.
        for by in ["machine", "me"] { XCTAssertNil(EgressSites.reason(mode: "allowlist", site: site(allowedBy: by))) }
        // Refused once, let through since: Allowed.
        XCTAssertEqual(EgressSites.status(mode: "allowlist", site: site(refused: 1, lastRefused: 1765799000000, why: "unlisted")), .allowed)
        // Watching: let through, and would be refused, or not.
        for (would, says) in [("unlisted", "Not on the list of sites sessions here may reach."),
                              ("port", "Asked for on port 443. Only port 443 is reached through this machine, and plain HTTP on port 80."),
                              ("ip-literal", "Asked for by address. Only sites asked for by name can be allowed.")] {
            let s = site(would: would)
            XCTAssertEqual(EgressSites.status(mode: "observe", site: s), .wouldBlock, would)
            XCTAssertEqual(EgressSites.reason(mode: "observe", site: s), says, would)
        }
        XCTAssertEqual(EgressSites.status(mode: "observe", site: site(allowedBy: "default")), .allowed)
        // A machine that is open or has not said, and a site with no time: Unknown.
        for mode in ["open", "none", nil] as [String?] { XCTAssertEqual(EgressSites.status(mode: mode, site: site()), .unknown) }
        let timeless = Fleet.HostHealth.EgressSeen.Site(host: "x.example.com", port: 443, kind: "connect")
        XCTAssertEqual(EgressSites.status(mode: "allowlist", site: timeless), .unknown)
        XCTAssertEqual(EgressSites.statusWord(.unknown), "Unknown")
    }

    func testBlockedAndWouldBeBlockedComeFirstThenTheMostRecent() {
        let sites = [site("old.example.com", last: 1), site("new.example.com", last: 3),
                     site("refused.example.com", last: 2, refused: 1, lastRefused: 2, why: "unlisted")]
        XCTAssertEqual(EgressSites.ordered(mode: "allowlist", sites).map(\.host), ["refused.example.com", "new.example.com", "old.example.com"])
    }

    func testARowSaysItsStatusHowOftenAndPlainHTTPAndATitleItsUnusualPort() {
        let now = Date(timeIntervalSince1970: 1765800000)
        XCTAssertTrue(EgressSites.rowLine(mode: "allowlist", site: site(refused: 2, lastRefused: 1765800000000, why: "unlisted"), now: now).hasPrefix("Blocked · 2 times · "))
        XCTAssertTrue(EgressSites.rowLine(mode: "allowlist", site: site(n: 1), now: now).hasPrefix("Allowed · 1 time · "))
        XCTAssertTrue(EgressSites.rowLine(mode: "observe", site: site(port: 80, kind: "http", would: "unlisted"), now: now).hasPrefix("Would be blocked · plain HTTP · 3 times · "))
        XCTAssertEqual(EgressSites.siteTitle(site(port: 443)), "example.com")
        XCTAssertEqual(EgressSites.siteTitle(site(port: 8443)), "example.com:8443")
        XCTAssertEqual(EgressSites.siteTitle(site(port: 80, kind: "http")), "example.com")
        XCTAssertEqual(EgressSites.siteTitle(site(port: 443, kind: "http")), "example.com:443")
    }

    func testTheMachinesRowAndTheListSayUnknownNotRecordedNoneYetOrACountNeverZeroForNotKnown() throws {
        XCTAssertEqual(EgressSites.machineRow(mode: "allowlist", seen: nil), "Unknown")
        XCTAssertEqual(EgressSites.header(machine: "ops-box", mode: "allowlist", seen: nil), "ops-box has not said which sites its sessions reached. Update fleetwright on it.")
        let off = try seen(#"{"host":"a.example.com","port":443,"kind":"connect","last":1765800000000}"#, recording: "false")
        XCTAssertEqual(EgressSites.machineRow(mode: "allowlist", seen: off), "Not recorded")
        XCTAssertEqual(EgressSites.header(machine: "ops-box", mode: "allowlist", seen: off), "ops-box is not recording sites: it could not build the part that records them. Whoever runs it can see why in its log.")
        let none = try health(#""egress":"allowlist","egressSeen":{"recording":true,"people":[]}"#).egressSeen
        XCTAssertEqual(EgressSites.machineRow(mode: "allowlist", seen: none), "None yet")
        XCTAssertEqual(EgressSites.header(machine: "ops-box", mode: "allowlist", seen: none), "No session of yours on ops-box has asked for a site yet.")
        XCTAssertEqual(EgressSites.header(machine: "ops-box", mode: "allowlist", seen: none, administers: true), "No session on ops-box has asked for a site yet.")

        let two = Fleet.HostHealth.EgressSeen(recording: true, people: [.init(owner: "box", sites: [site("a.example.com"), site("b.example.com", refused: 1, lastRefused: 1765800000000, why: "unlisted")])])
        XCTAssertEqual(EgressSites.machineRow(mode: "allowlist", seen: two), "2 sites · 1 blocked")
        XCTAssertEqual(EgressSites.header(machine: "ops-box", mode: "allowlist", seen: two), "ops-box blocked 1 of the 2 sites its sessions asked for.")
        let watched = Fleet.HostHealth.EgressSeen(recording: true, people: [.init(owner: "box", sites: [site("a.example.com"), site("b.example.com", would: "unlisted")])])
        XCTAssertEqual(EgressSites.machineRow(mode: "observe", seen: watched), "2 sites · 1 would be blocked")
        XCTAssertEqual(EgressSites.header(machine: "ops-box", mode: "observe", seen: watched), "Nothing is blocked on ops-box yet. A limit would block 1 of the 2 sites its sessions asked for.")
        let fine = Fleet.HostHealth.EgressSeen(recording: true, people: [.init(owner: "box", sites: [site("a.example.com")])])
        XCTAssertEqual(EgressSites.machineRow(mode: "allowlist", seen: fine), "1 site")
        XCTAssertEqual(EgressSites.header(machine: "ops-box", mode: "allowlist", seen: fine), "ops-box let through every site its sessions asked for.")
        XCTAssertEqual(EgressSites.header(machine: "ops-box", mode: "observe", seen: fine), "Nothing is blocked on ops-box yet, and a limit would block none of the sites its sessions asked for.")
        // The row is offered only where a proxy could have recorded.
        XCTAssertEqual(["allowlist", "observe", "open", "none", nil].map(EgressSites.offered), [true, true, false, false, false])
    }

    func testGroupsAreNamedForWhoseSessionsTheyAre() {
        XCTAssertEqual(EgressSites.groupTitle(.init(owner: "person.0123456789abcdef", you: true)), "Your sessions")
        XCTAssertEqual(EgressSites.groupTitle(.init(owner: "person.0123456789abcdef", who: "ana@example.com", you: false)), "ana@example.com’s sessions")
        XCTAssertEqual(EgressSites.groupTitle(.init(owner: "box", you: false)), "Started on the machine itself")
        XCTAssertEqual(EgressSites.groupTitle(.init(owner: "person.0123456789abcdef", you: false)), "Someone else’s sessions")
    }

    func testASessionsLineCountsItsOwnSitesOnlyWhereTheMachineRecordsAndThePersonIsThere() throws {
        let s = try seen(#"{"host":"a.example.com","port":443,"kind":"connect","last":1765800000000,"sessions":["api"]},{"host":"b.example.com","port":443,"kind":"connect","last":1765800000000,"lastRefused":1765800000000,"why":"unlisted","sessions":["api"]},{"host":"c.example.com","port":443,"kind":"connect","last":1765800000000,"sessions":["web"]}"#)
        XCTAssertEqual(EgressSites.sessionLine(mode: "allowlist", seen: s, session: "api"), "Sites reached: 2 · 1 blocked")
        XCTAssertEqual(EgressSites.sessionLine(mode: "allowlist", seen: s, session: "web"), "Sites reached: 1")
        XCTAssertEqual(EgressSites.sessionLine(mode: "allowlist", seen: s, session: "new"), "Sites reached: 0", "the person's own entry is there, so none is an answer")
        XCTAssertNil(EgressSites.sessionLine(mode: "allowlist", seen: nil, session: "api"))
        XCTAssertNil(EgressSites.sessionLine(mode: "allowlist", seen: try seen("", recording: "false"), session: "api"))
        XCTAssertNil(EgressSites.sessionLine(mode: "allowlist", seen: try seen("", you: false), session: "api"), "nothing of this person's to count from")
        let watched = try seen(#"{"host":"a.example.com","port":443,"kind":"connect","last":1765800000000,"would":"unlisted","sessions":["api"]}"#)
        XCTAssertEqual(EgressSites.sessionLine(mode: "observe", seen: watched, session: "api"), "Sites reached: 1 · 1 would be blocked")
    }

    func testTheSitePageSaysHowToAllowOnlyASiteNoListAllows() {
        XCTAssertTrue(EgressSites.unlisted(mode: "allowlist", site: site(refused: 1, lastRefused: 1765800000000, why: "unlisted")))
        XCTAssertTrue(EgressSites.unlisted(mode: "observe", site: site(would: "unlisted")))
        XCTAssertFalse(EgressSites.unlisted(mode: "allowlist", site: site(allowedBy: "default")))
        XCTAssertFalse(EgressSites.unlisted(mode: "allowlist", site: site(refused: 1, lastRefused: 1765800000000, why: "loopback")))
        XCTAssertEqual(EgressSites.allowOnMachine("pypi.org"), "On the machine, add pypi.org to FLEETWRIGHT_SANDBOX_EGRESS_ALLOW in /etc/fleetwright.env and restart fleetwright.")
        XCTAssertEqual(EgressSites.allowPlainOnMachine("deb.debian.org"), "On the machine, add deb.debian.org to FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP in /etc/fleetwright.env and restart fleetwright.")
    }
}
