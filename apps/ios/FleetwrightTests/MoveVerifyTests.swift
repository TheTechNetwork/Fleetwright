import XCTest

@testable import Fleetwright

/// `Moving.verified` against `test/fixtures/parity/relocate-move.json`: one
/// move as the minter signs it, which src/fleet/protocol/relocate.js checks on
/// a box and `MoveVerifyTest.kt` checks on Android. A phone follows its fleet
/// to a new address only when this says yes, so the cases are the ways a
/// phone could be sent somewhere it should not go.
final class MoveVerifyTests: XCTestCase {

    private func fixture() throws -> [String: Any] {
        let bundle = Bundle(for: type(of: self))
        guard let url = bundle.url(forResource: "relocate-move", withExtension: "json", subdirectory: "parity")
            ?? bundle.url(forResource: "relocate-move", withExtension: "json")
        else {
            XCTFail("parity/relocate-move.json is not in the test bundle")
            throw CocoaError(.fileNoSuchFile)
        }
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    private func key(_ raw: Any?) throws -> Fleet.Host.PublicKey {
        let data = try JSONSerialization.data(withJSONObject: try XCTUnwrap(raw))
        return try JSONDecoder().decode(Fleet.Host.PublicKey.self, from: data)
    }

    private func now(_ f: [String: Any]) throws -> Date {
        let ms = try XCTUnwrap((f["now"] as? NSNumber)?.doubleValue)
        return Date(timeIntervalSince1970: ms / 1000)
    }

    func testBuildsTheBytesTheMinterSigned() throws {
        let f = try fixture()
        let move = try XCTUnwrap(f["move"] as? [String: Any])
        XCTAssertEqual(IntentSigning.signingInput("relocate", move), f["signingInput"] as? String)
    }

    func testFollowsTheMoveTheMinterSigned() throws {
        let f = try fixture()
        let move = try XCTUnwrap(f["move"] as? [String: Any])
        let minter = try key(f["minterKey"])
        let to = Moving.verified(move: move, signature: try XCTUnwrap(f["signature"] as? String),
                                 storedURL: try XCTUnwrap(move["from"] as? String), fleetId: move["fleet"] as? String,
                                 keyHere: minter, keyThere: minter, now: try now(f))
        XCTAssertEqual(to, move["to"] as? String)
    }

    /// Every field the minter signed, changed by one value: the old address
    /// and the fleet are made to agree with the change, so what refuses it is
    /// the signature and nothing before it.
    func testRefusesAMoveChangedAfterSigning() throws {
        let f = try fixture()
        let original = try XCTUnwrap(f["move"] as? [String: Any])
        let minter = try key(f["minterKey"])
        let changed = try XCTUnwrap(f["changed"] as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(changed.count, 4, "the fixture lost its changes")
        for c in changed {
            var move = original
            move[try XCTUnwrap(c["field"] as? String)] = c["value"]
            let to = Moving.verified(move: move, signature: try XCTUnwrap(f["signature"] as? String),
                                     storedURL: try XCTUnwrap(move["from"] as? String), fleetId: move["fleet"] as? String,
                                     keyHere: minter, keyThere: minter, now: try now(f))
            XCTAssertNil(to, c["why"] as? String ?? "")
        }
    }

    func testRefusesWhenTheNewAddressServesAnotherMinter() throws {
        let f = try fixture()
        let move = try XCTUnwrap(f["move"] as? [String: Any])
        let to = Moving.verified(move: move, signature: try XCTUnwrap(f["signature"] as? String),
                                 storedURL: try XCTUnwrap(move["from"] as? String), fleetId: move["fleet"] as? String,
                                 keyHere: try key(f["minterKey"]), keyThere: try key(f["otherKey"]), now: try now(f))
        XCTAssertNil(to)
    }

    func testRefusesAMoveForAnotherAddressOrFleetOrTime() throws {
        let f = try fixture()
        let move = try XCTUnwrap(f["move"] as? [String: Any])
        let minter = try key(f["minterKey"])
        let signature = try XCTUnwrap(f["signature"] as? String)
        let from = try XCTUnwrap(move["from"] as? String)
        let fleet = move["fleet"] as? String
        XCTAssertNil(Moving.verified(move: move, signature: signature, storedURL: "https://other.example", fleetId: fleet,
                                     keyHere: minter, keyThere: minter, now: try now(f)), "a phone somewhere else")
        XCTAssertNil(Moving.verified(move: move, signature: signature, storedURL: from, fleetId: nil,
                                     keyHere: minter, keyThere: minter, now: try now(f)), "a fleet that did not say its id")
        XCTAssertNil(Moving.verified(move: move, signature: signature, storedURL: from, fleetId: fleet,
                                     keyHere: minter, keyThere: minter, now: Date(timeIntervalSince1970: 0)), "outside the window")
        XCTAssertNil(Moving.verified(move: move, signature: signature, storedURL: from, fleetId: fleet,
                                     keyHere: nil, keyThere: minter, now: try now(f)), "no key served at the old address")
    }
}
