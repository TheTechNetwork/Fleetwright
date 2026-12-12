import CryptoKit
import XCTest

@testable import Fleetwright

/// `OperatorAccess` against `test/fixtures/parity/operator-grant.json`: one
/// grant as an admin's phone signs it, which src/fleet/protocol/operator-grant.js
/// checks on the coordinator and `OperatorGrantTest.kt` checks on Android. The
/// coordinator keeps the signature as evidence of who let the operator in, so
/// the bytes have to be the ones it checks, and a grant changed after signing
/// has to stop holding.
final class OperatorGrantTests: XCTestCase {

    private func fixture() throws -> [String: Any] {
        let bundle = Bundle(for: type(of: self))
        guard let url = bundle.url(forResource: "operator-grant", withExtension: "json", subdirectory: "parity")
            ?? bundle.url(forResource: "operator-grant", withExtension: "json")
        else {
            XCTFail("parity/operator-grant.json is not in the test bundle")
            throw CocoaError(.fileNoSuchFile)
        }
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    private func key(_ raw: Any?) throws -> Fleet.Host.PublicKey {
        let data = try JSONSerialization.data(withJSONObject: try XCTUnwrap(raw))
        return try JSONDecoder().decode(Fleet.Host.PublicKey.self, from: data)
    }

    func testBuildsTheBytesTheCoordinatorChecks() throws {
        let f = try fixture()
        let grant = try XCTUnwrap(f["grant"] as? [String: Any])
        XCTAssertEqual(OperatorAccess.grantInput(grant), f["signingInput"] as? String)
    }

    /// The grant this phone makes from the same fields is the fixture's, byte
    /// for byte: the address is written the way the coordinator compares it.
    func testMakesTheGrantInItsShape() throws {
        let f = try fixture()
        let want = try XCTUnwrap(f["grant"] as? [String: Any])
        let from = try XCTUnwrap((want["from"] as? NSNumber)?.doubleValue)
        let until = try XCTUnwrap((want["until"] as? NSNumber)?.intValue)
        let made = OperatorAccess.grant(fleet: try XCTUnwrap(want["fleet"] as? String), level: try XCTUnwrap(want["level"] as? String),
                                        ms: until - Int(from), by: " Eli@Example.com ", now: Date(timeIntervalSince1970: from / 1000),
                                        nonce: try XCTUnwrap(want["nonce"] as? String))
        XCTAssertEqual(OperatorAccess.grantInput(made), f["signingInput"] as? String)
        XCTAssertEqual(OperatorAccess.durations.map(\.ms), [3_600_000, 86_400_000, 604_800_000])
        let nonce = OperatorAccess.nonce()
        XCTAssertNotNil(nonce.range(of: "^[A-Za-z0-9_-]{16,64}$", options: .regularExpression), nonce)
    }

    func testTheSignatureHoldsUnderTheDeviceKeyAndNoOther() throws {
        let f = try fixture()
        let input = try XCTUnwrap(f["signingInput"] as? String)
        let signature = try XCTUnwrap(f["signature"] as? String)
        let device = try key(f["deviceKey"])
        XCTAssertTrue(XOSetupKey.holds(input, sig: signature, hostKey: device))
        XCTAssertFalse(XOSetupKey.holds(input, sig: signature, hostKey: try key(f["otherKey"])))
        XCTAssertEqual(DeviceKey.kid(x: device.x, y: device.y), f["kid"] as? String)
    }

    /// Every field changed by one value: none of them holds under the
    /// signature the original was given.
    func testAGrantChangedAfterSigningDoesNotHold() throws {
        let f = try fixture()
        let original = try XCTUnwrap(f["grant"] as? [String: Any])
        let signature = try XCTUnwrap(f["signature"] as? String)
        let device = try key(f["deviceKey"])
        let changed = try XCTUnwrap(f["changed"] as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(changed.count, 4, "the fixture lost its changes")
        for c in changed {
            var grant = original
            grant[try XCTUnwrap(c["field"] as? String)] = c["value"]
            XCTAssertFalse(XOSetupKey.holds(OperatorAccess.grantInput(grant), sig: signature, hostKey: device), c["why"] as? String ?? "")
        }
    }

    /// What this phone sends: the grant, a signature that holds over its
    /// bytes under the key sent beside it, and that key's id.
    func testSignsWhatItSends() throws {
        let (device, _) = DeviceKey.software()
        let grant = OperatorAccess.grant(fleet: "k3v9q2m7x4t8w1p6r5zc", level: "fix", ms: 86_400_000, by: "eli@example.com",
                                         now: Date(), nonce: OperatorAccess.nonce())
        let sent = try OperatorAccess.signed(grant, with: device)
        let sig = try XCTUnwrap(sent["sig"] as? String)
        let jwk = try key(sent["key"])
        XCTAssertEqual(sent["kid"] as? String, device.kid)
        XCTAssertTrue(XOSetupKey.holds(OperatorAccess.grantInput(grant), sig: sig, hostKey: jwk))
    }
}
