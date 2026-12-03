import XCTest

@testable import Fleetwright

/// EngineFirstUse: which engine a Credentials item asks about, what the
/// sheet's buttons do to this phone's marks, and which sentences it says.
/// `EngineFirstUseTest.kt` does the same on Android. The words themselves,
/// and that the Keychain mark is this device's only, are held across both
/// phones by test/engine-first-use-in-apps.test.js.
///
/// WHAT IS PINNED is "once on each phone for each engine": Continue on one
/// engine leaves the other still to be asked, and Not now leaves its own
/// still to be asked. A mark that went to the wrong engine, or one Not now
/// wrote, would let somebody keep a key they were never told about.
///
/// THE MARKS ARE `EngineFirstUseMarks`, the type every screen reads, over a
/// store of the test's own. The Keychain is not written here: these tests
/// run in the app as CI builds it, unsigned and with no entitlements, where
/// a mark written to the Keychain could not be read back
/// (`EngineFirstUseKeychain` says more).
final class EngineFirstUseTests: XCTestCase {

    /// Marks kept in memory, and, when `writes` is false, never kept: what a
    /// Keychain that refuses the item does.
    private final class Shelf: EngineFirstUseStore {
        var kept: Set<String> = []
        var writes = true
        func holds(_ engine: String) -> Bool { kept.contains(engine) }
        func keep(_ engine: String) -> Bool {
            guard writes else { return false }
            kept.insert(engine)
            return true
        }
    }

    private var shelf = Shelf()
    private var marks: EngineFirstUseMarks { EngineFirstUseMarks(store: shelf) }

    override func setUp() {
        super.setUp()
        shelf = Shelf()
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
        XCTAssertFalse(marks.seen("codex"))
        XCTAssertTrue(marks.answered(goOn: true, engine: "codex"))
        XCTAssertTrue(marks.seen("codex"))
        XCTAssertFalse(marks.seen("opencode"))
    }

    func testNotNowLeavesItUnseen() {
        XCTAssertFalse(marks.answered(goOn: false, engine: "opencode"))
        XCTAssertFalse(marks.seen("opencode"))
    }

    /// Continue still goes on when the mark could not be written, and the
    /// engine stays unseen, so the sheet comes again next time.
    func testAMarkThatCannotBeWrittenStillGoesOnAndStaysUnseen() {
        shelf.writes = false
        XCTAssertTrue(marks.answered(goOn: true, engine: "codex"))
        XCTAssertFalse(marks.seen("codex"))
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
