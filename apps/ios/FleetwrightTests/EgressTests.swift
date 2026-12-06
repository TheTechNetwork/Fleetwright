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
}
