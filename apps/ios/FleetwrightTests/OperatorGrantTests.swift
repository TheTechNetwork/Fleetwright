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

    /// What `GET /api/operator` said, read the way Android's `OperatorAccess.read`
    /// reads it: an answer is the answer, on or off, and anything else is
    /// unknown with its status, never off (C-5).
    func testReadsAnAnswerAndCallsEverythingElseUnknown() throws {
        let on = Data(#"{"ok":true,"applies":true,"on":true,"level":"look","from":1,"until":2,"grantedBy":"eli@example.com","admin":true}"#.utf8)
        guard case .known(let onReply) = OperatorAccess.read(status: 200, data: on) else { return XCTFail("an answer was read as unknown") }
        XCTAssertEqual(onReply.on, true)
        XCTAssertEqual(onReply.level, "look")
        let off = Data(#"{"ok":true,"applies":true,"on":false,"admin":false}"#.utf8)
        guard case .known(let offReply) = OperatorAccess.read(status: 200, data: off) else { return XCTFail("off was read as unknown") }
        XCTAssertEqual(offReply.on, false)
        for (status, body) in [(404, #"{"ok":false}"#), (500, #"{"ok":true,"on":false}"#), (200, "not an answer"), (200, #"{"ok":false,"on":false}"#)] {
            XCTAssertEqual(OperatorAccess.read(status: status, data: Data(body.utf8)), .unknown(OperatorAccess.answered(status)), "\(status) \(body)")
        }
    }

    /// An audit row says who did what and how it ended in words, never an
    /// empty slot between two dots, and never puts an admin where the
    /// operator goes.
    func testAnAuditRowIsASentence() throws {
        let decode = { (json: String) in try JSONDecoder().decode(Fleet.OperatorAuditRow.self, from: Data(json.utf8)) }
        let read = try decode(#"{"seq":1,"at":0,"operator":"op@ops.test","level":"look","route":"GET /api/hosts","target":null,"result":"ok"}"#)
        XCTAssertTrue(OperatorAccess.auditLine(read).hasSuffix("op@ops.test · GET /api/hosts · done"), OperatorAccess.auditLine(read))
        let granted = try decode(#"{"seq":2,"at":0,"operator":null,"level":"fix","route":"grant","target":"eli@example.com","result":"fix until 2027-01-01T00:00:00.000Z"}"#)
        XCTAssertTrue(OperatorAccess.auditLine(granted).hasSuffix("eli@example.com turned operator access on, at Look and fix."), OperatorAccess.auditLine(granted))
        let refused = try decode(#"{"seq":3,"at":0,"operator":null,"level":null,"route":"grant","target":"eli@example.com","result":"bad_grant:from"}"#)
        XCTAssertTrue(OperatorAccess.auditLine(refused).hasSuffix("eli@example.com tried to turn operator access on, and the grant was refused."))
        for row in [read, granted, refused] { XCTAssertFalse(OperatorAccess.auditLine(row).contains("·  ·")) }
    }

    /// A reply that is not the answer says the coordinator's own sentence when
    /// it sent one, and a suspended or deleted fleet is said once.
    func testSaysTheCoordinatorsOwnSentence() {
        let suspended = Data(#"{"ok":false,"error":{"code":"suspended"},"text":"This fleet is suspended."}"#.utf8)
        XCTAssertEqual(OperatorAccess.read(status: 503, data: suspended), .unknown("This fleet is suspended."))
        XCTAssertEqual(OperatorAccess.halted(status: 503, data: suspended), "This fleet is suspended.")
        XCTAssertEqual(OperatorAccess.halted(status: 410, data: Data(#"{"text":"This fleet was deleted."}"#.utf8)), "This fleet was deleted.")
        XCTAssertNil(OperatorAccess.halted(status: 500, data: suspended))
        XCTAssertEqual(OperatorAccess.said(status: 502, data: Data("<html>".utf8)), OperatorAccess.answered(502))
    }

    /// The same read within a minute is one row with how many and the last;
    /// an invitation that was not sent is said so; a scheduled deletion's day
    /// is in this phone's time, not the ISO string the record keeps.
    func testCollapsedRowsAndTheirWords() throws {
        let decode = { (json: String) in try JSONDecoder().decode(Fleet.OperatorAuditRow.self, from: Data(json.utf8)) }
        let many = try decode(#"{"seq":4,"at":0,"operator":"op@ops.test","level":"look","route":"GET /api/hosts","target":null,"result":"ok","count":30,"lastAt":60000}"#)
        XCTAssertTrue(OperatorAccess.auditLine(many).hasSuffix("op@ops.test · GET /api/hosts · done ×30, last at \(OperatorAccess.moment(60000))"), OperatorAccess.auditLine(many))
        let made = try decode(#"{"seq":5,"at":0,"operator":"op@ops.test","level":null,"route":"init","target":"koji@c.test","result":"not_invited"}"#)
        XCTAssertTrue(OperatorAccess.auditLine(made).hasSuffix("done, no invitation sent"), OperatorAccess.auditLine(made))
        let scheduled = try decode(#"{"seq":6,"at":0,"operator":"op@ops.test","level":null,"route":"delete","target":"2027-01-14T19:05:00.000Z","result":"scheduled"}"#)
        XCTAssertTrue(OperatorAccess.auditLine(scheduled).contains(OperatorAccess.zoned(1_799_953_500_000)), OperatorAccess.auditLine(scheduled))
        XCTAssertFalse(OperatorAccess.auditLine(scheduled).contains("2027-01-14T"))
    }

    /// The deletion's moment, written as Android writes it: the zone as an offset from GMT, never a name only one of them knows.
    func testTheDeletionMomentIsWrittenAsAndroidWritesIt() {
        let was = NSTimeZone.default
        defer { NSTimeZone.default = was }
        NSTimeZone.default = TimeZone(identifier: "Europe/Paris")!
        XCTAssertEqual(OperatorAccess.zoned(1_799_953_500_000), "Thu 14 Jan 20:05 GMT+1")
    }
}
