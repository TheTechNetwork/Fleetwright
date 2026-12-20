import XCTest

@testable import Fleetwright

/// Checkpoint commits as this phone says, offers and sends them
/// (Checkpoints.swift, protocol 35), run against the table both phones share.
///
/// WHAT IS PINNED. The line on a session's page for everything a machine can
/// report, which never says "pushed" without the push the machine recorded
/// (C-5). Which branch names New session takes, the same ones the fleet and
/// every machine take. Whether the section is offered, from what the fleet
/// and the machine said, where "has not said" is never "cannot" and a fleet
/// too old to carry the setting is offered nothing (C-2). And what a start
/// carries: three parameters, the interval always, the switch only when on.
///
/// The answers live in `test/fixtures/parity/checkpoint-line.json`, read
/// here and by `CheckpointTest.kt`; test/checkpoint-in-apps.test.js holds its
/// branch names to the rule in src/fleet/protocol/checkpoint.js. The bytes
/// signed for a start with a checkpoint are IntentSigningTests', against the
/// shared signing table.
final class CheckpointTests: XCTestCase {

    private struct SaidCase: Decodable {
        let branch: String?
        let every: Int?
        let `public`: Bool?
        let repo: String?
        let at: Double?
        let ok: Bool?
        let pushedAt: Double?
        let commit: String?
        let text: String?
    }
    private struct LineCase: Decodable { let why: String; let said: SaidCase; let line: String? }
    private struct BranchCase: Decodable { let typed: String; let problem: String? }
    private struct MachineCase: Decodable {
        let hostId: String
        let checkpoints: Bool?
        let why: String?
        let speaks: Int?
        var machine: Checkpoints.Machine { Checkpoints.Machine(hostId: hostId, checkpoints: checkpoints, why: why, speaks: speaks) }
    }
    private struct OfferCase: Decodable {
        let why: String
        let fleetSpeaks: Int?
        let newPlatform: String?
        let chosen: MachineCase?
        let reachable: [MachineCase]
        let offer: String
    }
    private struct Table: Decodable {
        let now: Double
        let lines: [LineCase]
        let branches: [BranchCase]
        let offers: [OfferCase]
    }

    /// The shared table, out of the test bundle. `parity/` is a folder
    /// reference in project.yml, so a new table needs no build change.
    private func table() throws -> Table {
        let bundle = Bundle(for: type(of: self))
        let url = try XCTUnwrap(bundle.url(forResource: "checkpoint-line", withExtension: "json", subdirectory: "parity")
                                ?? bundle.url(forResource: "checkpoint-line", withExtension: "json"),
                                "parity/checkpoint-line.json is not in the test bundle")
        return try JSONDecoder().decode(Table.self, from: Data(contentsOf: url))
    }

    func testTheLineOnASessionsPageIsTheTablesForEverythingAMachineCanReport() throws {
        let table = try table()
        XCTAssertGreaterThan(table.lines.count, 10)
        for c in table.lines {
            let said = Checkpoints.Said(branch: c.said.branch, every: c.said.every, allowPublic: c.said.public, repo: c.said.repo,
                                        at: c.said.at, ok: c.said.ok, pushedAt: c.said.pushedAt, commit: c.said.commit, text: c.said.text)
            XCTAssertEqual(Checkpoints.line(said, now: table.now), c.line, c.why)
        }
    }

    /// And a session as the fleet sends it reads the same: the fields are
    /// decoded under the names a machine reports them by.
    func testASessionAsTheFleetSendsItSaysItsCheckpointLine() throws {
        let json = #"{"sessions":[{"name":"s1","status":"running","hostId":"deb132","checkpointBranch":"cloud-work","checkpointEvery":15,"checkpointPublic":true,"checkpointRepo":"acme/app","checkpointAt":1800000000000,"checkpointOk":false,"checkpointPushedAt":1799997180000,"checkpointCommit":"3f9a2c1d4e5b6a7c8d9e0f1a2b3c4d5e6f7a8b9c","checkpointText":"GitHub could not be reached, so nothing was pushed."},{"name":"s2","status":"running"}]}"#
        let reply = try JSONDecoder().decode(Fleet.Reply.self, from: Data(json.utf8))
        let sessions = try XCTUnwrap(reply.sessions)
        XCTAssertEqual(sessions[0].checkpointLine(now: 1_800_000_060_000),
                       "Checkpoint not pushed: GitHub could not be reached, so nothing was pushed. Last pushed 48 minutes ago. A public repository is allowed.")
        XCTAssertNil(sessions[1].checkpointLine(now: 1_800_000_060_000), "a session with no checkpoints drew a line")
    }

    func testABranchIsTakenOrRefusedAsTheFleetWould() throws {
        let table = try table()
        XCTAssertGreaterThan(table.branches.count, 20)
        for c in table.branches {
            let problem = Checkpoints.branchProblem(c.typed)
            let word: String? = problem == nil ? nil
                : problem == Checkpoints.nameOne ? "name-one"
                : problem == Checkpoints.notAName ? "not-a-name" : "another sentence"
            XCTAssertEqual(word, c.problem, "“\(c.typed)”")
        }
    }

    func testTheSectionIsOfferedOnlyWhereTheFleetAndTheMachineCanDoIt() throws {
        let table = try table()
        XCTAssertGreaterThan(table.offers.count, 15)
        for c in table.offers {
            let offer = Checkpoints.offer(fleetSpeaks: c.fleetSpeaks, newPlatform: c.newPlatform,
                                          chosen: c.chosen?.machine, reachable: c.reachable.map(\.machine))
            let word: String
            switch offer {
            case .drawn: word = "drawn"
            case .nothing: word = "nothing"
            case .says(let why): word = why
            }
            XCTAssertEqual(word, c.offer, c.why)
        }
    }

    /// A machine as the fleet lists it: what it said of checkpoints, its
    /// reason and what it speaks, read from its health and from nowhere else.
    func testAMachinesFactsAreReadFromWhatItReported() throws {
        func machine(_ health: String) throws -> Checkpoints.Machine {
            let json = #"{"hostId":"deb132","state":"healthy","takesSessions":true,"health":"# + health + "}"
            return Checkpoints.Machine(try JSONDecoder().decode(Fleet.FleetHost.self, from: Data(json.utf8)))
        }
        XCTAssertEqual(try machine(#"{"protocol":35,"checkpoints":true}"#), Checkpoints.Machine(hostId: "deb132", checkpoints: true, speaks: 35))
        XCTAssertEqual(try machine(#"{"protocol":35,"checkpoints":false,"checkpointsWhy":"no-git"}"#),
                       Checkpoints.Machine(hostId: "deb132", checkpoints: false, why: "no-git", speaks: 35))
        // Not said is nil, never false (C-5).
        XCTAssertEqual(try machine(#"{"protocol":34}"#), Checkpoints.Machine(hostId: "deb132", speaks: 34))
    }

    /// What a start carries: the interval always, as the digits a number is
    /// sent from, and the switch only when it is on. And the fields a held
    /// start's grant is made over include all three, or a machine refuses
    /// the start it becomes.
    func testAStartCarriesTheThreeParametersAndAHeldStartsGrantNamesThem() {
        XCTAssertEqual(Checkpoints.Ask(branch: "cloud-work", every: 30, allowPublic: true).params,
                       ["checkpointBranch": "cloud-work", "checkpointEvery": "30", "checkpointPublic": "yes"])
        XCTAssertEqual(Checkpoints.Ask(branch: "cloud-work", every: 15, allowPublic: false).params,
                       ["checkpointBranch": "cloud-work", "checkpointEvery": "15"])
        XCTAssertEqual(Checkpoints.numeric, ["checkpointEvery"])
        for key in ["checkpointBranch", "checkpointEvery", "checkpointPublic"] {
            XCTAssertTrue(Fleet.heldStartKeys.contains(key), "a held start's grant would not name \(key)")
        }
        XCTAssertTrue(Checkpoints.everyChoices.contains(Checkpoints.everyDefault))
    }
}
