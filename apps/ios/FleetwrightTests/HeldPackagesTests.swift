import XCTest

@testable import Fleetwright

/// What a Check says a plain upgrade keeps back, decoded as the host sends it
/// (`waiting.system.held` and `heldPlan`, src/core/upgrades.js), and the line
/// the machine's page says about it.
///
/// WHAT IS PINNED: the keys decode under the host's names; nil `held` is
/// cannot tell and says nothing, never "none" (C-5); a plan with a bad id,
/// nothing in it or an unnamed entry is not offered, and an odd one never
/// costs the reply its text; an upgrade row says the versions the plan
/// names; anything removed makes the confirmation destructive; a refusal's
/// new plan is read from beside the text. Which controls sit behind these is
/// read by test/held-packages-ios-in-apps.test.js.
final class HeldPackagesTests: XCTestCase {

    private func reply(_ json: String) throws -> Fleet.Reply {
        try JSONDecoder().decode(Fleet.Reply.self, from: Data(json.utf8))
    }

    private let check = #"""
    {"ok":true,"text":"1 package can be upgraded.","waiting":{"system":{"supported":true,"pending":true,"count":1,
     "text":"1 package can be upgraded","held":[{"name":"rpd-applications","from":"1.0","to":"1.1"}],
     "heldPlan":{"id":"0123456789abcdef","install":[{"name":"a","to":"2"}],
      "upgrade":[{"name":"rpd-applications","from":"1.0","to":"1.1"}],"remove":[{"name":"c","from":"3"}]}},
     "grants":{"upgrades":true,"reboot":false}}}
    """#

    func testACheckNamesWhatIsHeldAndThePlanForIt() throws {
        let system = try XCTUnwrap(try reply(check).waiting?.system)
        XCTAssertEqual(HeldWords.held(system.held), ["rpd-applications"])
        let plan = try XCTUnwrap(system.heldPlan)
        XCTAssertTrue(plan.isWhole)
        XCTAssertEqual(plan.id, "0123456789abcdef")
        XCTAssertEqual(plan.install?.first?.name, "a")
        XCTAssertEqual(plan.upgrade?.first?.to, "1.1")
        XCTAssertTrue(plan.removes, "removing c is what makes Upgrade destructive")
    }

    func testTheLineIsTheSpecsSentence() {
        XCTAssertEqual(HeldWords.line(["rpd-applications"]),
                       "Held back: rpd-applications. Apply system upgrade leaves it, because upgrading it adds or removes other packages.")
        XCTAssertEqual(HeldWords.line(["a", "b"]),
                       "Held back: a, b. Apply system upgrade leaves them, because upgrading them adds or removes other packages.")
    }

    func testNullIsCannotTellAndSaysNothing() throws {
        let r = try reply(#"{"ok":true,"text":"t","waiting":{"system":{"pending":true,"text":"t","held":null,"heldPlan":null}}}"#)
        XCTAssertNil(r.waiting?.system?.held)
        XCTAssertNil(HeldWords.held(r.waiting?.system?.held))
        XCTAssertNil(r.waiting?.system?.heldPlan)
    }

    func testAnOlderHostAndNothingHeldBothSayNothing() throws {
        let older = try reply(#"{"ok":true,"text":"t","waiting":{"system":{"pending":true,"text":"t"}}}"#)
        XCTAssertNil(HeldWords.held(older.waiting?.system?.held))
        let none = try reply(#"{"ok":true,"text":"t","waiting":{"system":{"pending":false,"text":"t","held":[]}}}"#)
        XCTAssertEqual(none.waiting?.system?.held, [])
        XCTAssertNil(HeldWords.held(none.waiting?.system?.held))
    }

    func testNothingRemovedIsNotDestructive() throws {
        let r = try reply(#"{"waiting":{"system":{"heldPlan":{"id":"0123456789abcdef","install":[],"upgrade":[{"name":"p","from":"1","to":"2"}],"remove":[]}}}}"#)
        let plan = try XCTUnwrap(r.waiting?.system?.heldPlan)
        XCTAssertTrue(plan.isWhole)
        XCTAssertFalse(plan.removes)
    }

    func testAnUpgradeRowSaysTheVersionsThePlanNames() {
        typealias P = Fleet.HostHealth.HeldPackage
        XCTAssertEqual(HeldWords.upgradeLine(P(name: "p", from: "1.0", to: "1.1")), "p 1.0 → 1.1")
        XCTAssertEqual(HeldWords.upgradeLine(P(name: "p", from: nil, to: "1.1")), "p → 1.1")
        XCTAssertEqual(HeldWords.upgradeLine(P(name: "p", from: nil, to: nil)), "p")
    }

    func testAPlanThisPhoneCannotShowIsNotOfferedAndTheTextSurvives() throws {
        // Nothing in any list, a list of the wrong shape and nothing else,
        // an entry with no name, an id the host would not take, not a plan.
        for plan in [
            #"{"id":"0123456789abcdef","install":[],"upgrade":[],"remove":[]}"#,
            #"{"id":"0123456789abcdef","install":[],"upgrade":[],"remove":"c"}"#,
            #"{"id":"0123456789abcdef","install":[],"upgrade":[{"from":"1","to":"2"}],"remove":[]}"#,
            #"{"id":"0123456789ABCDEF","install":[],"upgrade":[{"name":"p","from":"1","to":"2"}],"remove":[]}"#,
            #""plan""#,
        ] {
            let r = try reply(#"{"ok":true,"text":"still here","waiting":{"system":{"text":"t","heldPlan":"# + plan + "}}}")
            XCTAssertEqual(r.text, "still here")
            XCTAssertNotEqual(r.waiting?.system?.heldPlan?.isWhole, true, plan)
        }
    }

    func testARefusalCarriesThePlanAsItIsNow() throws {
        let r = try reply(#"{"ok":false,"text":"The plan changed.","heldPlan":{"id":"fedcba9876543210","install":[],"upgrade":[{"name":"p","from":"1","to":"3"}],"remove":[]}}"#)
        XCTAssertEqual(r.ok, false)
        XCTAssertEqual(r.heldPlan?.id, "fedcba9876543210")
        XCTAssertEqual(r.heldPlan?.isWhole, true)
    }
}
