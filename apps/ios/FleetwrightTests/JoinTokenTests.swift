import XCTest

@testable import Fleetwright

/// A join token as this phone checks and shows one (JoinToken).
///
/// WHAT IS PINNED: which values are a token and which names a machine may
/// take; that the button waits for a name the fleet will take and an account
/// RunAs takes; that an install command is shown only when it carries the
/// token as an environment variable and nowhere else; and that the cloud-init
/// made from the command is the coordinator's own document, byte for byte
/// (src/fleet/coordinator/join-tokens.js, joinCloudConfig). Where the words
/// are drawn is test/join-token-ios-in-apps.test.js's.
final class JoinTokenTests: XCTestCase {

    private let token = "fwj_0a0a0a0a0a0a_" + String(repeating: "5c", count: 24)

    func testTheTokenShapeIsTheCoordinators() {
        XCTAssertTrue(JoinToken.isToken(token))
        for not in ["123456", token + "0", token.uppercased(), "fwt_0a0a0a0a0a0a_" + String(repeating: "5c", count: 24), "", " " + token] {
            XCTAssertFalse(JoinToken.isToken(not), not)
        }
    }

    func testANameIsOfferedTheButtonOnlyWhenTheFleetWouldTakeIt() {
        for good in ["build-3", "pi", "a.b_c-d", "3d-printer", String(repeating: "a", count: 64), " build-3 "] {
            XCTAssertNil(JoinToken.nameProblem(good), good)
            XCTAssertTrue(JoinToken.canMake(name: good, runAs: ""), good)
        }
        for bad in ["-x", ".x", "a b", "a;b", "é", String(repeating: "a", count: 65)] {
            XCTAssertEqual(JoinToken.nameProblem(bad), JoinToken.Words.nameProblem, bad)
            XCTAssertFalse(JoinToken.canMake(name: bad, runAs: ""), bad)
        }
        // Blank is not a refusal out loud; the button just waits for a name.
        XCTAssertNil(JoinToken.nameProblem("  "))
        XCTAssertFalse(JoinToken.canMake(name: "  ", runAs: ""))
        // An account RunAs refuses keeps the button off too.
        XCTAssertFalse(JoinToken.canMake(name: "build-3", runAs: "root"))
        XCTAssertTrue(JoinToken.canMake(name: "build-3", runAs: "fleetbox"))
    }

    func testTheInstallCommandIsShownOnlyWithTheTokenInItsEnvironment() {
        let line = "curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=\(token) /bin/sh"
        XCTAssertEqual(JoinToken.checkedInstall(line, token: token), line)
        for leaky in [
            "curl -fsSL https://fleet.example/install?token=\(token) | sudo FLEETWRIGHT_JOIN_TOKEN=\(token) /bin/sh",
            "curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_JOIN_TOKEN=\(token) /bin/sh; echo \(token)",
            "curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_ENROL_PIN=\(token) /bin/sh",
            "curl -fsSL https://fleet.example/install | sudo /bin/sh",
        ] {
            XCTAssertNil(JoinToken.checkedInstall(leaky, token: token), leaky)
        }
        XCTAssertNil(JoinToken.checkedInstall(nil, token: token))
    }

    func testTheCloudInitIsTheCoordinatorsDocument() {
        let line = "curl -fsSL https://fleet.example/install | sudo FLEETWRIGHT_USER=fleetbox FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=\(token) /bin/sh"
        let expected = "#cloud-config\nruncmd:\n  - 'curl -fsSL https://fleet.example/install | FLEETWRIGHT_USER=fleetbox FLEETWRIGHT_HOST_ID=build-3 FLEETWRIGHT_JOIN_TOKEN=\(token) /bin/sh'\n"
        XCTAssertEqual(JoinToken.cloudInit(fromInstall: line), expected)
        // The reply's own is used when it is one, and made from the command otherwise.
        XCTAssertEqual(JoinToken.cloudInit(reply: expected, install: line, token: token), expected)
        XCTAssertEqual(JoinToken.cloudInit(reply: nil, install: line, token: token), expected)
        XCTAssertEqual(JoinToken.cloudInit(reply: "runcmd: []", install: line, token: token), expected)
        // No command, or one with a quote in it: no document.
        XCTAssertNil(JoinToken.cloudInit(reply: nil, install: nil, token: token))
        XCTAssertNil(JoinToken.cloudInit(fromInstall: "curl -fsSL 'x' | sudo /bin/sh"))
    }

    func testTheWarningNamesTheMachineAndTheTime() {
        XCTAssertEqual(
            JoinToken.Words.warning(name: "build-3", until: "16 Dec 2026 at 09:00"),
            "Anyone with this can add a machine named build-3 to your fleet until 16 Dec 2026 at 09:00. Put it in that one machine's setup, never in an image others start from."
        )
        XCTAssertEqual(JoinToken.lives.map(\.hours), [1, 24, 168])
        XCTAssertEqual(JoinToken.defaultHours, 24)
    }
}
