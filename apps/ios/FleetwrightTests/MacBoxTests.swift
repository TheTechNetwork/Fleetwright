import XCTest

@testable import Fleetwright

/// What a box's `platform` block decodes to, and what each answer leaves on
/// the machine's page, decoded from `/api/hosts` as the coordinator shapes
/// it (registry.js platformShape, the macOS box contract).
///
/// WHAT IS PINNED: that a box which sends no block keeps every control it
/// had, Apply update included (C-5: absent is cannot tell); that Linux, as
/// the contract has it, keeps them too; that a Mac takes away a system
/// upgrade and a reboot, says it has no sandbox, and keeps Apply update only
/// where it restarts itself; that a field in a shape this phone does not
/// know costs nothing but that field; and that a Check keeps the block.
/// Where the words and the controls sit is read by
/// test/mac-box-ios-in-apps.test.js.
final class MacBoxTests: XCTestCase {

    private static let mac = #"{"os":"darwin","service":"launchd","selfRestart":true,"autoRevert":true,"sandbox":"unavailable","systemUpgrades":"unavailable","reboot":"unavailable"}"#
    private static let linux = #"{"os":"linux","service":"systemd","selfRestart":true,"autoRevert":true,"sandbox":"available","systemUpgrades":"available","reboot":"available"}"#

    private func health(_ platform: String?, more: String = "") throws -> Fleet.HostHealth {
        var fields = [#""running":0"#]
        if let platform { fields.append(#""platform":"# + platform) }
        if !more.isEmpty { fields.append(more) }
        let json = #"{"hostId":"mac1","state":"healthy","health":{"# + fields.joined(separator: ",") + "}}"
        let host = try JSONDecoder().decode(Fleet.FleetHost.self, from: Data(json.utf8))
        return try XCTUnwrap(host.health)
    }

    func testABoxThatSaysNothingKeepsEveryControl() throws {
        let h = try health(nil, more: #""sandboxed":false,"sandboxedWhy":"off""#)
        XCTAssertNil(h.platform)
        XCTAssertFalse(h.upgradesUnavailable)
        XCTAssertFalse(h.rebootUnavailable)
        XCTAssertTrue(h.restartsToApply)
        XCTAssertFalse(h.sandboxUnavailable)
        XCTAssertFalse(h.macWithoutSandbox)
    }

    func testLinuxKeepsEveryControl() throws {
        let h = try health(Self.linux)
        XCTAssertEqual(h.platform?.os, "linux")
        XCTAssertFalse(h.platform?.isMac ?? true)
        XCTAssertFalse(h.upgradesUnavailable)
        XCTAssertFalse(h.rebootUnavailable)
        XCTAssertTrue(h.restartsToApply)
        XCTAssertFalse(h.macWithoutSandbox)
    }

    func testAMacTakesAwayUpgradesAndRebootAndSaysItHasNoSandbox() throws {
        let h = try health(Self.mac, more: #""sandboxed":false,"sandboxedWhy":"platform""#)
        XCTAssertTrue(h.platform?.isMac ?? false)
        XCTAssertTrue(h.upgradesUnavailable)
        XCTAssertTrue(h.rebootUnavailable)
        XCTAssertTrue(h.sandboxUnavailable)
        XCTAssertTrue(h.restartsToApply)
        XCTAssertEqual(h.platform?.autoRevert, true)
        XCTAssertTrue(h.macWithoutSandbox)
        // Any of the box's ways of saying it is enough.
        XCTAssertTrue(try health(Self.mac).macWithoutSandbox)
        XCTAssertTrue(try health(#"{"os":"darwin"}"#, more: #""sandboxed":false,"sandboxedWhy":"platform""#).macWithoutSandbox)
        XCTAssertTrue(try health(#"{"os":"darwin"}"#, more: #""sandboxed":false,"sandboxedWhy":"userns_root","sandboxedAlso":["platform"]"#).macWithoutSandbox)
    }

    /// Apply update asks for the restart only where this is true, and
    /// installs without it elsewhere.
    func testRestartToApplyOnlyWhereTheBoxRestartsItself() throws {
        XCTAssertFalse(try health(#"{"os":"darwin","selfRestart":false}"#).restartsToApply)
        // A block that does not say is not a box that does.
        XCTAssertFalse(try health(#"{"os":"darwin"}"#).restartsToApply)
        XCTAssertTrue(try health(#"{"os":"darwin","selfRestart":true}"#).restartsToApply)
    }

    func testNoSandboxIsSaidOnlyOfABoxThatSaysItIsAMac() throws {
        // `platform` from a box that has not said what it is: no Mac named.
        XCTAssertFalse(try health(#"{"service":"none"}"#, more: #""sandboxed":false,"sandboxedWhy":"platform""#).macWithoutSandbox)
        XCTAssertFalse(try health(nil, more: #""sandboxed":false,"sandboxedWhy":"platform""#).macWithoutSandbox)
    }

    func testAFieldThisPhoneCannotReadCostsOnlyThatField() throws {
        let h = try health(#"{"os":"darwin","selfRestart":"yes","reboot":7,"systemUpgrades":"unavailable"}"#, more: #""maxSessions":3"#)
        XCTAssertEqual(h.maxSessions, 3, "the rest of the health report was lost")
        XCTAssertNil(h.platform?.selfRestart)
        XCTAssertNil(h.platform?.reboot)
        XCTAssertFalse(h.rebootUnavailable, "an unreadable reboot is not unavailable")
        XCTAssertTrue(h.upgradesUnavailable)
    }

    func testABlockWithNothingReadableIsAnOlderBox() throws {
        // A word outside the contract, a field of another type, nothing at
        // all: cannot tell, as no block is, and Apply update restarts as
        // before. The same as Android, which drops such a block to null.
        for block in [#"{"os":"windows"}"#, #"{"selfRestart":"yes","reboot":7}"#, "{}", #""darwin""#] {
            let h = try health(block)
            XCTAssertNil(h.platformSaid, block)
            XCTAssertTrue(h.restartsToApply, block)
            XCTAssertFalse(h.upgradesUnavailable, block)
            XCTAssertFalse(h.rebootUnavailable, block)
            XCTAssertFalse(h.sandboxUnavailable, block)
        }
        // A word outside the contract is not said, beside one that is.
        let h = try health(#"{"os":"windows","reboot":"unavailable"}"#)
        XCTAssertNil(h.platform?.os)
        XCTAssertFalse(h.platform?.isMac ?? true)
        XCTAssertTrue(h.rebootUnavailable)
        XCTAssertFalse(h.restartsToApply, "a block that says something, but not that it restarts itself")
    }

    func testEveryRebuildKeepsTheBlock() throws {
        let h = try health(Self.mac)
        let w = try JSONDecoder().decode(Fleet.HostHealth.Waiting.self, from: Data(#"{"app":{"kind":"release","pending":true}}"#.utf8))
        let image = try JSONDecoder().decode(Fleet.HostHealth.Sandbox.self, from: Data(#"{"variant":"browser"}"#.utf8))
        XCTAssertEqual(h.withUpdates(w).platform, h.platform)
        XCTAssertEqual(h.withChannel("stable", pinned: false).platform, h.platform)
        XCTAssertEqual(h.withSandbox(image).platform, h.platform)
        XCTAssertEqual(h.withLabels(all: ["arm64"], set: []).platform, h.platform)
    }
}
