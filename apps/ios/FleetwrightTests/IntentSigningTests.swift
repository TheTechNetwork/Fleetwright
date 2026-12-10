import CryptoKit
import XCTest

@testable import Fleetwright

/// `DeviceSigning.swift` against the bytes a box checks.
///
/// `test/fixtures/parity/intent-signing.json` holds intents and the signing
/// input src/fleet/protocol/intent-signature.js builds for each;
/// `test/intent-signing-parity.test.js` keeps the file what that function makes.
/// Here the phone builds the same strings from the same intents, which is the
/// only way to know a box will take what this phone signs: its cases are where
/// a JSON encoder that is not JavaScript's writes different bytes.
/// `IntentSigningTest.kt` does the same on Android.
final class IntentSigningTests: XCTestCase {

    private func fixture() throws -> [String: Any] {
        let bundle = Bundle(for: type(of: self))
        guard let url = bundle.url(forResource: "intent-signing", withExtension: "json", subdirectory: "parity")
            ?? bundle.url(forResource: "intent-signing", withExtension: "json")
        else {
            XCTFail("parity/intent-signing.json is not in the test bundle")
            throw CocoaError(.fileNoSuchFile)
        }
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    func testBuildsTheBytesTheBoxChecks() throws {
        let cases = try XCTUnwrap(fixture()["cases"] as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(cases.count, 8, "the fixture lost its cases")
        for c in cases {
            let intent = try XCTUnwrap(c["intent"] as? [String: Any])
            let made = IntentSigning.input(
                actor: try XCTUnwrap(intent["actor"] as? String),
                id: try XCTUnwrap(intent["id"] as? String),
                issuedAt: try XCTUnwrap((intent["issuedAt"] as? NSNumber)?.intValue),
                params: try XCTUnwrap(intent["params"] as? [String: Any]),
                verb: try XCTUnwrap(intent["verb"] as? String),
                host: try XCTUnwrap(c["host"] as? String)
            )
            XCTAssertEqual(made, c["input"] as? String, c["why"] as? String ?? "")
        }
    }

    /// A delegation's bytes, the same way: the grant as the fixture holds it,
    /// built into the string intent-signature.js `delegationSigningInput`
    /// makes, which is what a box checks the delegation against.
    func testBuildsTheDelegationBytesTheBoxChecks() throws {
        let delegations = try XCTUnwrap(fixture()["delegations"] as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(delegations.count, 4, "the fixture lost its delegations")
        for d in delegations {
            let raw = try XCTUnwrap(d["grant"] as? [String: Any])
            // JSONSerialization hands numbers back as NSNumber; the phone builds
            // a grant from Int, so the fixture's numbers are read as Int too.
            func native(_ v: Any) -> Any {
                if let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.intValue }
                if let m = v as? [String: Any] { return m.mapValues(native) }
                if let a = v as? [Any] { return a.map(native) }
                return v
            }
            let grant = raw.mapValues(native)
            XCTAssertEqual(IntentSigning.delegationInput(grant), d["input"] as? String, d["why"] as? String ?? "")
        }
    }

    /// `parity/intent-signing-fleet.json`: the same intents and delegations
    /// signed with the fleet's id (protocol 27, v2) and without it (v1), as
    /// intent-signature.js makes both. `test/intent-signing-fleet.test.js`
    /// keeps the file what that function makes; the host builds against it
    /// too, so a byte apart here is a signature a box at 27 refuses.
    private func fleetFixture() throws -> [String: Any] {
        let bundle = Bundle(for: type(of: self))
        guard let url = bundle.url(forResource: "intent-signing-fleet", withExtension: "json", subdirectory: "parity")
            ?? bundle.url(forResource: "intent-signing-fleet", withExtension: "json")
        else {
            XCTFail("parity/intent-signing-fleet.json is not in the test bundle")
            throw CocoaError(.fileNoSuchFile)
        }
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    }

    /// JSONSerialization hands numbers back as NSNumber; the phone builds from Int.
    private func native(_ v: Any) -> Any {
        if let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() { return n.intValue }
        if let m = v as? [String: Any] { return m.mapValues(native) }
        if let a = v as? [Any] { return a.map(native) }
        return v
    }

    func testSignsAnIntentForTheFleetInTheBytesABoxAt27Checks() throws {
        let cases = try XCTUnwrap(fleetFixture()["cases"] as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(cases.count, 4, "the fixture lost its cases")
        for c in cases {
            let intent = try XCTUnwrap(c["intent"] as? [String: Any])
            func made(_ fleet: String?) throws -> String {
                IntentSigning.input(
                    actor: try XCTUnwrap(intent["actor"] as? String),
                    id: try XCTUnwrap(intent["id"] as? String),
                    issuedAt: try XCTUnwrap((intent["issuedAt"] as? NSNumber)?.intValue),
                    params: try XCTUnwrap(intent["params"] as? [String: Any]),
                    verb: try XCTUnwrap(intent["verb"] as? String),
                    host: try XCTUnwrap(c["host"] as? String),
                    fleet: fleet
                )
            }
            let why = c["why"] as? String ?? ""
            XCTAssertEqual(try made(try XCTUnwrap(c["fleet"] as? String)), c["v2"] as? String, why)
            // Without the fleet the bytes are v1's to the byte, which every box takes.
            XCTAssertEqual(try made(nil), c["v1"] as? String, why)
        }
    }

    func testSignsADelegationForTheFleetInTheBytesABoxAt27Checks() throws {
        let delegations = try XCTUnwrap(fleetFixture()["delegations"] as? [[String: Any]])
        XCTAssertGreaterThanOrEqual(delegations.count, 2, "the fixture lost its delegations")
        for d in delegations {
            let grant = try XCTUnwrap(d["grant"] as? [String: Any]).mapValues(native)
            let why = d["why"] as? String ?? ""
            XCTAssertEqual(IntentSigning.delegationInput(grant), d["v1"] as? String, why)
            var withFleet = grant
            withFleet["fleet"] = try XCTUnwrap(d["fleet"] as? String)
            XCTAssertEqual(IntentSigning.delegationInput(withFleet), d["v2"] as? String, why)
        }
    }

    /// Two fleets' boxes of the same name are two sets of bytes, so a
    /// signature made for one holds at neither the other nor a v1 check.
    func testTheSameIntentInTwoFleetsIsTwoSetsOfBytes() throws {
        let fixture = try fleetFixture()
        let fleets = try XCTUnwrap(fixture["fleets"] as? [String: String])
        let a = try XCTUnwrap(fleets["a"]), b = try XCTUnwrap(fleets["b"])
        let one = IntentSigning.input(actor: "nina@example.test", id: "app-1", issuedAt: 1, params: [:], verb: "stop", host: "pi", fleet: a)
        let other = IntentSigning.input(actor: "nina@example.test", id: "app-1", issuedAt: 1, params: [:], verb: "stop", host: "pi", fleet: b)
        let none = IntentSigning.input(actor: "nina@example.test", id: "app-1", issuedAt: 1, params: [:], verb: "stop", host: "pi")
        XCTAssertNotEqual(one, other)
        XCTAssertNotEqual(one, none)
        XCTAssertTrue(SigningFleet.isFleetId(a))
        XCTAssertTrue(SigningFleet.isFleetId(b))
    }

    /// WHEN THE PHONE SIGNS FOR THE FLEET (SigningFleet): only with an id the
    /// fleet gave, and only where every box the signature can reach checks
    /// v2. Each line here is a way of getting that wrong: an id made up or
    /// mangled, a box that has not said what it speaks taken as new, an
    /// empty list taken as "all of them are new", one older box among many.
    func testSignsForTheFleetOnlyWhereEveryBoxItCanReachChecksIt() {
        let fleet = "k3v9q2m7x4t8w1p6r5zc"
        XCTAssertEqual(SigningFleet.choose(fleet: fleet, boxes: [27]), fleet)
        XCTAssertEqual(SigningFleet.choose(fleet: fleet, boxes: [27, 28, 30]), fleet)
        XCTAssertNil(SigningFleet.choose(fleet: fleet, boxes: [26]), "a box below 27 rebuilds the bytes without the fleet")
        XCTAssertNil(SigningFleet.choose(fleet: fleet, boxes: [27, 26]), "a grant to * can land on the older box")
        XCTAssertNil(SigningFleet.choose(fleet: fleet, boxes: [nil]), "a box that has not said is not a box at 27")
        XCTAssertNil(SigningFleet.choose(fleet: fleet, boxes: []), "no boxes is no answer")
        XCTAssertNil(SigningFleet.choose(fleet: nil, boxes: [27]), "no fleet, no v2: C-5")
        XCTAssertNil(SigningFleet.choose(fleet: "", boxes: [27]))
        XCTAssertNil(SigningFleet.choose(fleet: "bbb", boxes: [27]), "a slug is not a fleet id")
        XCTAssertNil(SigningFleet.choose(fleet: "K3V9Q2M7X4T8W1P6R5ZC", boxes: [27]), "an id is lower case")
        XCTAssertNil(SigningFleet.choose(fleet: fleet + "x", boxes: [27]))
    }

    /// The boxes a signature can reach, from what the fleet last listed:
    /// `*` is every one, a name is that one, and a name the list does not
    /// hold is a box that has not said.
    func testReadsWhatTheBoxesItCanReachSpeak() {
        let here = "https://signing-fleet.test"
        XCTAssertEqual(SigningFleet.speaks(["*"], at: here), [], "nothing listed yet is no answer")
        SigningFleet.heard(boxes: ["pi": 27, "mac": 26, "new": nil], at: here)
        XCTAssertEqual(SigningFleet.speaks(["pi"], at: here), [27])
        XCTAssertEqual(SigningFleet.speaks(["gone"], at: here), [nil])
        XCTAssertEqual(SigningFleet.speaks(["*"], at: here).sorted { ($0 ?? -1) < ($1 ?? -1) }, [nil, 26, 27])
        SigningFleet.heard(fleet: "not an id", at: here)
        XCTAssertTrue(SigningFleet.knowsFleet(at: here))
        XCTAssertNil(SigningFleet.fleet(at: here), "a malformed id is kept as none")
        SigningFleet.heard(fleet: "k3v9q2m7x4t8w1p6r5zc", at: here)
        XCTAssertEqual(SigningFleet.fleet(at: here), "k3v9q2m7x4t8w1p6r5zc")
    }

    /// A LIST OF ANY AGE IS NOT AN ANSWER. Read eleven minutes ago, it may
    /// not hold a box added or updated since, so nothing is signed for the
    /// fleet on it: it was used whenever reading the list again failed.
    func testAnOldListOfBoxesIsNoAnswer() {
        let here = "https://signing-fleet-old.test"
        SigningFleet.heard(boxes: ["pi": 27], at: here, when: Date().addingTimeInterval(-(SigningFleet.freshFor + 60)))
        XCTAssertFalse(SigningFleet.knowsBoxes(at: here))
        XCTAssertEqual(SigningFleet.speaks(["*"], at: here), [], "a list older than ten minutes was read as current")
        XCTAssertNil(SigningFleet.choose(fleet: "k3v9q2m7x4t8w1p6r5zc", boxes: SigningFleet.speaks(["pi"], at: here)))
        XCTAssertEqual(SigningFleet.forms(fleet: "k3v9q2m7x4t8w1p6r5zc", boxes: SigningFleet.speaks(["*"], at: here)),
                       ["k3v9q2m7x4t8w1p6r5zc", nil], "a grant to every box on an old list is made both ways")
        SigningFleet.heard(boxes: ["pi": 27], at: here)
        XCTAssertEqual(SigningFleet.speaks(["pi"], at: here), [27])
    }

    /// A GRANT TO EVERY BOX, MADE EACH WAY THE BOXES NEED: with the fleet,
    /// for the boxes at 27 that check it, and without, for the ones below,
    /// while both are in the fleet. Made only without, it was refused by
    /// every box pinned to the fleet. The same lines on Android.
    func testAGrantToEveryBoxIsMadeEachWayTheBoxesNeed() {
        let fleet = "k3v9q2m7x4t8w1p6r5zc"
        XCTAssertEqual(SigningFleet.forms(fleet: fleet, boxes: [27, 28]), [fleet])
        XCTAssertEqual(SigningFleet.forms(fleet: fleet, boxes: [27, 26]), [fleet, nil])
        XCTAssertEqual(SigningFleet.forms(fleet: fleet, boxes: [27, nil]), [fleet, nil], "a box that has not said may be older")
        XCTAssertEqual(SigningFleet.forms(fleet: fleet, boxes: [26]), [fleet, nil])
        // Not knowing the boxes: none listed yet, or /api/hosts not answering.
        // Made v1 alone, a month's grant was refused by every pinned box.
        XCTAssertEqual(SigningFleet.forms(fleet: fleet, boxes: []), [fleet, nil], "no answer about the boxes is both ways")
        XCTAssertEqual(SigningFleet.forms(fleet: nil, boxes: [27]), [nil], "no fleet, no v2: C-5")
        XCTAssertEqual(SigningFleet.forms(fleet: "bbb", boxes: [27]), [nil])
    }

    /// A GRANT THAT STANDS ON ITS OWN IS KEPT BEFORE THE OTHER WAY OF IT
    /// (Fleet.keepAskedFirst, for Allow for a day or a week and machines kept
    /// ready). With room for one more, the one made without the fleet was
    /// kept first and the one asked for refused as too many. The same lines
    /// on Android.
    func testAGrantAskedForIsKeptBeforeTheOtherWayAndStandsWithoutIt() async throws {
        let asked: [String: Any] = ["grant": ["id": "mcp-grant-v2", "fleet": "k3v9q2m7x4t8w1p6r5zc"]]
        let other: [String: Any] = ["grant": ["id": "mcp-grant-v1"]]
        let full = Fleet.Reply(ok: false, text: "You keep 8 delegations already. Revoke one you no longer need first.", sessions: nil)
        let id = { (d: [String: Any]) in (d["grant"] as? [String: Any])?["id"] as? String ?? "" }

        // Room for one: the fleet keeps the first it is sent and refuses the rest.
        var sent: [String] = []
        let said = try await Fleet.keepAskedFirst([asked], beside: [other]) { d in
            sent.append(id(d))
            return sent.count == 1 ? Fleet.Reply(ok: true, text: "Kept.", sessions: nil) : full
        }
        XCTAssertEqual(sent, ["mcp-grant-v2", "mcp-grant-v1"], "the other way was kept ahead of the one asked for")
        XCTAssertEqual(said?.ok, true, "the one asked for was refused for the room the other took")

        // No room at all: the refusal is the answer, and nothing is kept beside it.
        sent = []
        let refused = try await Fleet.keepAskedFirst([asked], beside: [other]) { d in
            sent.append(id(d))
            return full
        }
        XCTAssertEqual(sent, ["mcp-grant-v2"])
        XCTAssertEqual(refused?.text, full.text)
    }

    /// A GRANT MADE BOTH WAYS IS ONE ROW, and revoking it revokes both forms
    /// at the minter. The fleet lists the form made for the fleet with the
    /// other beside it as `twin`; revoked by the row's id alone, the other
    /// form stayed good at every box for a coordinator that kept carrying it.
    /// `IntentSigningTest.kt` asks the same of Android.
    func testAGrantMadeBothWaysIsRevokedAtTheMinterInBothForms() throws {
        let both = #"{"id":"made-for-the-fleet","verbs":["provision"],"hosts":["*"],"issuedAt":1000,"expires":2000,"fleet":"k3v9q2m7x4t8w1p6r5zc","twin":{"id":"made-without-it","expires":2400}}"#
        let row = try JSONDecoder().decode(Fleet.Delegation.self, from: Data(both.utf8))
        XCTAssertEqual(row.forms, [
            Fleet.Delegation.Form(id: "made-for-the-fleet", expires: 2000),
            Fleet.Delegation.Form(id: "made-without-it", expires: 2400),
        ])
        // Made one way, or listed by a fleet from before the field: the one.
        let one = #"{"id":"made-for-the-fleet","verbs":["provision"],"hosts":["*"],"issuedAt":1000,"expires":2000}"#
        XCTAssertEqual(try JSONDecoder().decode(Fleet.Delegation.self, from: Data(one.utf8)).forms, [
            Fleet.Delegation.Form(id: "made-for-the-fleet", expires: 2000),
        ])
        // A `twin` in another shape is left out and the row kept, as Android
        // reads it: it failed the whole list here.
        for odd in [#""twin":"made-without-it""#, #""twin":{"id":7,"expires":2400}"#, #""twin":{"id":"made-without-it"}"#, #""twin":{"id":"","expires":2400}"#] {
            let row = #"{"id":"made-for-the-fleet","verbs":["provision"],"hosts":["*"],"issuedAt":1000,"expires":2000,"#
            let read = try JSONDecoder().decode(Fleet.Delegation.self, from: Data((row + odd + "}").utf8))
            XCTAssertEqual(read.forms, [Fleet.Delegation.Form(id: "made-for-the-fleet", expires: 2000)], odd)
        }
    }

    /// THE LIST AND A WITHDRAWAL ASK IN PAIRS (`?pairs=1`), because this
    /// phone revokes both forms at the minter: without it the fleet lists each
    /// form as a row and withdraws only the one named, which is right only for
    /// an app that revokes one id at a time. `IntentSigningTest.kt` asks the
    /// same of Android.
    func testListsAndWithdrawsDelegationsInPairs() {
        XCTAssertEqual(Fleet.delegationPath(), "/api/delegations?pairs=1")
        XCTAssertEqual(Fleet.delegationPath("grant 1/a"), "/api/delegations/grant%201%2Fa?pairs=1")
    }

    func testNamesItsKeyAsTheMinterFilesIt() throws {
        let key = try XCTUnwrap(fixture()["key"] as? [String: Any])
        let jwk = try XCTUnwrap(key["jwk"] as? [String: String])
        XCTAssertEqual(DeviceKey.kid(x: try XCTUnwrap(jwk["x"]), y: try XCTUnwrap(jwk["y"])), key["kid"] as? String)
    }

    /// The signature is r || s in base64url, the form crypto.js `verify` takes,
    /// and it verifies under the key's own public half. A DER signature, which
    /// is what most libraries hand back, would be refused by every box.
    func testSignsInTheFormABoxVerifies() throws {
        let (key, raw) = DeviceKey.software()
        let message = IntentSigning.input(actor: "nina@example.test", id: "app-0001", issuedAt: 1, params: ["name": "build"], verb: "start", host: "ops-box")
        let sig = try key.sign(message)
        XCTAssertEqual(sig.count, 86)
        XCTAssertNil(sig.firstIndex(where: { !($0.isLetter || $0.isNumber || $0 == "-" || $0 == "_") }))
        let publicKey = try P256.Signing.PrivateKey(rawRepresentation: raw).publicKey
        let signature = try P256.Signing.ECDSASignature(rawRepresentation: XCTUnwrap(Seal.unb64(sig)))
        XCTAssertTrue(publicKey.isValidSignature(signature, for: Data(message.utf8)))
        XCTAssertFalse(publicKey.isValidSignature(signature, for: Data((message + " ").utf8)))
        // And the JWK it lists is that key's.
        XCTAssertEqual(Seal.unb64(key.x).map { $0 + (Seal.unb64(key.y) ?? Data()) }, publicKey.rawRepresentation)
    }
}
