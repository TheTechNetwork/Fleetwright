import Security
import XCTest

@testable import Fleetwright

/// EngineFirstUse: which engine a Credentials item asks about, the mark the
/// sheet leaves in this phone's Keychain, and which sentences it says.
/// `EngineFirstUseTest.kt` does the same on Android. The words themselves,
/// and that the mark is this device's only, are held across both phones by
/// test/engine-first-use-in-apps.test.js.
///
/// WHAT IS PINNED is "once on each phone for each engine": Continue on one
/// engine leaves the other still to be asked, and Not now leaves its own
/// still to be asked. A mark that went to the wrong engine, or one Not now
/// wrote, would let somebody keep a key they were never told about.
final class EngineFirstUseTests: XCTestCase {

    /// Each test starts and ends with no mark for either engine, so neither
    /// depends on what an earlier run or the app left behind.
    private func clear() {
        SecItemDelete([
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: EngineFirstUse.service,
        ] as CFDictionary)
    }

    override func setUp() {
        super.setUp()
        clear()
    }

    override func tearDown() {
        clear()
        super.tearDown()
    }

    func testEveryEngineItemAsksAboutItsOwnEngine() {
        XCTAssertEqual(EngineFirstUse.engine(ofItem: "codex"), "codex")
        XCTAssertEqual(EngineFirstUse.engine(ofItem: "copilot"), "opencode")
        XCTAssertEqual(EngineFirstUse.engine(ofItem: "apikey:openrouter"), "opencode")
        XCTAssertEqual(EngineFirstUse.engine(ofItem: "apikey:ai-gateway"), "opencode")
        // Every item an engine runs on asks about one, and nothing else does.
        for item in engineVaultItems { XCTAssertNotNil(EngineFirstUse.engine(ofItem: item), item) }
        XCTAssertNil(EngineFirstUse.engine(ofItem: "claude"))
    }

    func testContinueOnCodexLeavesOpenCodeUnseen() {
        XCTAssertFalse(EngineFirstUse.seen("codex"))
        XCTAssertTrue(EngineFirstUse.answered(goOn: true, engine: "codex"))
        XCTAssertTrue(EngineFirstUse.seen("codex"))
        XCTAssertFalse(EngineFirstUse.seen("opencode"))
    }

    func testNotNowLeavesItUnseen() {
        XCTAssertFalse(EngineFirstUse.answered(goOn: false, engine: "opencode"))
        XCTAssertFalse(EngineFirstUse.seen("opencode"))
    }

    /// Each sentence only where it is true: the machine's own for a sign-in
    /// on a machine, the vault's for a paste or a key, Codex's renewal for
    /// Codex alone, the bill for a key alone.
    func testEachSentenceOnlyWhereItApplies() {
        let machine = EngineFirstUse.sentences(engine: "codex", whose: .yourOwn, way: .machine)
        XCTAssertTrue(machine.contains(EngineFirstUse.staysOnTheMachine))
        XCTAssertTrue(machine.contains(EngineFirstUse.codexRenews))
        XCTAssertFalse(machine.contains(EngineFirstUse.savedIn(.yourOwn)))
        XCTAssertFalse(machine.contains(EngineFirstUse.keyBilled))

        let key = EngineFirstUse.sentences(engine: "opencode", whose: .member("ops-agent"), way: .apiKey)
        XCTAssertTrue(key.contains(EngineFirstUse.savedIn(.member("ops-agent"))))
        XCTAssertTrue(key.contains(EngineFirstUse.keyBilled))
        XCTAssertFalse(key.contains(EngineFirstUse.staysOnTheMachine))
        XCTAssertFalse(key.contains(EngineFirstUse.codexRenews))
        XCTAssertEqual(key.first, EngineFirstUse.usedFor(.member("ops-agent")))
        XCTAssertEqual(key.last, EngineFirstUse.takenBack(.apiKey))
    }

    /// NOT KNOWN IS NOT NONE: a person's own page counts as having no member
    /// only once the vault has said so.
    func testOwnPageIsYourOwnOnlyWhenTheVaultSaidNoMember() {
        XCTAssertEqual(EngineFirstUseWhose.of(memberName: "ops-agent", noMember: false), .member("ops-agent"))
        XCTAssertEqual(EngineFirstUseWhose.of(memberName: nil, noMember: true), .yourOwn)
        XCTAssertEqual(EngineFirstUseWhose.of(memberName: nil, noMember: false), .asYou)
    }
}
