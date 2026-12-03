import XCTest

@testable import Fleetwright

/// Sessions that start sessions, as this phone says and signs them
/// (SessionTrees.swift, protocol 26).
///
/// WHAT IS PINNED: the engines a person is told their sessions' sessions run
/// on, from a set line, an unset one and an engine with no model; the grant
/// New session signs for them, which names exactly the member a member's
/// start runs as and no member for one's own, in the bytes a machine checks;
/// what a machine's page says of its own setting for each thing a machine can
/// report, cannot tell included (C-5); and which sentence New session says in
/// place of the toggle. Built through the functions the screens call, with no
/// Keychain: the signature itself is IntentSigningTests'. Android's
/// SessionTreesTest.kt pins the same, and test/session-trees-in-apps.test.js
/// holds the two phones to the same words.
final class SessionTreesTests: XCTestCase {

    // MARK: What they run on

    func testTheEnginesAreSaidFromTheLineAndUnsetIsClaudeCodeWithTheModelItPicks() {
        XCTAssertEqual(SessionTrees.words("claude-code,codex=house-model"), "Claude Code, then Codex (house-model)")
        // An engine with no model is said by its name alone.
        XCTAssertEqual(SessionTrees.words("opencode=openrouter/house-model,claude-code"), "OpenCode (openrouter/house-model), then Claude Code")
        XCTAssertNil(SessionTrees.words(""))
        XCTAssertNil(SessionTrees.words(nil))

        XCTAssertEqual(SessionTrees.signedRunsOn("codex=house-model"),
                       "Sessions it starts run on what admins set for them now, and keep to it if that changes: Codex (house-model).")
        XCTAssertEqual(SessionTrees.signedRunsOn(""),
                       "Sessions it starts run on what admins set for them now, and keep to it if that changes: Claude Code with the model it picks.")
        XCTAssertEqual(SessionTrees.fleetSays("claude-code"), "Sessions started by sessions run on Claude Code. A change applies to leave given after it.")
        XCTAssertEqual(SessionTrees.fleetSays(nil),
                       "No admin has set this, so sessions started by sessions run on Claude Code with the model it picks.")
    }

    // MARK: The grant

    /// What New session signs for a member's start: exactly that member, the
    /// three verbs, any machine, no parameter, and `spawn` with its five keys
    /// in the order a machine rebuilds them. The bytes of a whole grant are
    /// IntentSigningTests', against the shared fixture.
    func testTheGrantForAMembersStartNamesThatMemberAndSignsTheTreeAndItsLimits() {
        let ask = SessionTrees.Ask(tree: "k3J9-xQ2_mZ8vR4tL7wN1pYb", perDay: 20, days: 7, mode: "safe", member: "debbie",
                                   engines: "codex=house-model")
        XCTAssertEqual(ask.members, ["debbie"])
        XCTAssertEqual(ask.lifetime, 7 * 24 * 3600)
        let grant = DeviceSigning.grant(id: "spawn-tree-grant-0001", actor: "nina@example.test", verbs: SessionTrees.verbs,
                                        hosts: ["*"], match: [:], issuedAt: 1, expires: 2, spawn: ask.spawn)
        XCTAssertEqual(
            IntentSigning.delegationInput(grant),
            "agent-fleet/v1/delegation\n" + #"{"actor":"nina@example.test","expires":2,"hosts":["*"],"id":"spawn-tree-grant-0001","issuedAt":1,"match":{},"#
                + #""spawn":{"depth":3,"engines":"codex=house-model","mode":"safe","perDay":20,"tree":"k3J9-xQ2_mZ8vR4tL7wN1pYb"},"v":1,"verbs":["start","peek","stop"]}"#
        )
    }

    /// And for your own start, no member at all, and the fleet's unset
    /// setting signed as "" (Claude Code with the model it picks), never left
    /// out: a machine holds a child to what the grant names.
    func testTheGrantForYourOwnStartNamesNoMemberAndSignsAnUnsetSettingAsEmpty() {
        let ask = SessionTrees.Ask(tree: SessionTrees.newTree(), perDay: 5, days: 1, mode: "dangerous", member: nil, engines: "")
        XCTAssertEqual(ask.members, [])
        XCTAssertEqual(ask.lifetime, 24 * 3600)
        XCTAssertEqual(ask.spawn["engines"] as? String, "")
        XCTAssertEqual(ask.spawn["mode"] as? String, "dangerous")
        // A tree is 24 characters a machine's pattern takes.
        XCTAssertNotNil(ask.tree.range(of: "^[A-Za-z0-9_-]{24}$", options: .regularExpression))
    }

    // MARK: A machine's own setting

    func testAMachineSaysItsOwnSettingAndCannotTellIsNeverNotSet() throws {
        func says(_ json: String) throws -> String {
            SessionTrees.machineSays(try JSONDecoder().decode(Fleet.HostHealth.self, from: Data(json.utf8)).spawnEngines)
        }
        XCTAssertEqual(try says(#"{"protocol":26,"startsSessions":true,"spawnEngines":"codex=house-model"}"#),
                       "Sessions started by sessions that land on this machine run only on Codex (house-model), as its admins set.")
        XCTAssertEqual(try says(#"{"protocol":26,"startsSessions":true,"spawnEngines":""}"#),
                       "Not set on this machine, so the fleet’s setting applies.")
        XCTAssertEqual(try says(#"{"protocol":26,"startsSessions":true,"spawnEngines":null}"#),
                       "This machine has not said what sessions started by sessions run on here.")
        XCTAssertEqual(try says(#"{"protocol":25}"#),
                       "This machine has not said what sessions started by sessions run on here.")
    }

    // MARK: What New session offers

    private func machine(_ id: String, _ health: String) throws -> Fleet.FleetHost {
        let json = #"{"hostId":""# + id + #"","state":"healthy","takesSessions":true,"health":"# + health + "}"
        return try JSONDecoder().decode(Fleet.FleetHost.self, from: Data(json.utf8))
    }

    func testNewSessionOffersTheToggleOnlyWhereItCanDoSomethingAndSaysWhyElsewhere() throws {
        let yes = try machine("ops-box", #"{"protocol":26,"startsSessions":true}"#)
        let bare = try machine("mac-mini", #"{"protocol":26,"startsSessions":false}"#)
        let old = try machine("old-box", #"{"protocol":25}"#)
        let unsaid = try machine("new-box", #"{"protocol":26}"#)
        func offer(answered: Bool = true, unread: Bool = false, claudeCode: Bool = true, chosen: Fleet.FleetHost?,
                   reachable: [Fleet.FleetHost]) -> SessionTrees.Offer {
            SessionTrees.offer(answered: answered, unread: unread, claudeCode: claudeCode, newMachine: false,
                               chosen: chosen, reachable: reachable)
        }
        XCTAssertEqual(offer(chosen: yes, reachable: [yes]), .drawn)
        XCTAssertEqual(offer(chosen: bare, reachable: [bare]), .says("mac-mini runs sessions without a container, so they cannot start others."))
        XCTAssertEqual(offer(chosen: old, reachable: [old]), .says("old-box is too old for its sessions to start others. Update fleetwright on it."))
        XCTAssertEqual(offer(chosen: unsaid, reachable: [unsaid]), .says("new-box has not said whether its sessions can start others."))
        XCTAssertEqual(offer(chosen: nil, reachable: [old, yes]), .drawn)
        XCTAssertEqual(offer(chosen: nil, reachable: [old, bare]), .says("No machine this could land on lets its sessions start others."))
        XCTAssertEqual(offer(claudeCode: false, chosen: yes, reachable: [yes]), .says("Only a Claude Code session can start other sessions."))
        // A fleet that did not answer offers nothing; one that could not be
        // asked is cannot tell, and no grant is signed over a guess.
        XCTAssertEqual(offer(answered: false, chosen: yes, reachable: [yes]), .nothing)
        XCTAssertEqual(offer(answered: false, unread: true, chosen: yes, reachable: [yes]),
                       .says("What sessions it starts would run on could not be read, so it cannot start sessions now."))
    }

    func testASessionsPageSaysWhichSessionStartedIt() {
        XCTAssertEqual(SessionTrees.startedBy("ops-box/fix-login"), "Started by fix-login on ops-box.")
        XCTAssertNil(SessionTrees.startedBy(nil))
        XCTAssertNil(SessionTrees.startedBy("no-slash"))
    }
}
