import XCTest

@testable import Fleetwright

/// The account named under Add a machine, as this phone checks it before the
/// pairing code is made (RunAs).
///
/// WHAT IS PINNED: that the names the coordinator takes are offered the button
/// and the ones it refuses are not, each with the sentence for why; that blank
/// and spaces alone are no account, not a refusal; that a name is trimmed
/// before it is judged, as it is before it is sent; and that a reply which
/// does not echo an account it was sent counts as dropped, while one with
/// nothing sent never does. Where the sentences are drawn, and that the
/// pattern is the coordinator's, is test/run-as-ios-in-apps.test.js's.
final class RunAsTests: XCTestCase {

    private let pattern = "Letters, digits, dot, dash and underscore, starting with a letter or underscore, up to 32."
    private let root = "Not root. Name an account sessions can run as."
    private let sidecar = "That account is Fleetwright's own. Name another."

    func testNamesTheCoordinatorTakesAreOffered() {
        for name in ["fleetbox", "_svc", "a.b-c_d", String(repeating: "a", count: 32), " fleetbox ", "Fleetbox"] {
            XCTAssertNil(RunAs.problem(name), name)
        }
    }

    func testBlankIsNoAccountRatherThanARefusal() {
        for blank in ["", "   ", "\n"] {
            XCTAssertNil(RunAs.problem(blank))
            XCTAssertEqual(RunAs.trimmed(blank), "")
        }
    }

    func testANameOutsideThePatternSaysWhatItMayBe() {
        let refused = [
            String(repeating: "a", count: 33), "fleet box", "-x", ".x", "1abc", "501",
            "a'b", "a\"b", "$USER", "a`b", "a;b", "a\nb", "a|b", "#0", "%admin", "+net", "a,b", "a=b", "é",
        ]
        for name in refused {
            XCTAssertEqual(RunAs.problem(name), pattern, name)
        }
    }

    func testRootByEitherNameInAnyCaseIsRefused() {
        for name in ["root", "ROOT", "Root", "toor", " root "] {
            XCTAssertEqual(RunAs.problem(name), root, name)
        }
    }

    func testTheSidecarsAccountIsRefused() {
        for name in ["fleetwright-sidecar", "Fleetwright-Sidecar"] {
            XCTAssertEqual(RunAs.problem(name), sidecar, name)
        }
    }

    func testAnAccountTheReplyDoesNotEchoWasDropped() {
        XCTAssertFalse(RunAs.dropped(sent: nil, echoed: nil))
        XCTAssertFalse(RunAs.dropped(sent: "fleetbox", echoed: "fleetbox"))
        // An older coordinator leaves the field out.
        XCTAssertTrue(RunAs.dropped(sent: "fleetbox", echoed: nil))
        XCTAssertTrue(RunAs.dropped(sent: "fleetbox", echoed: "other"))
    }
}
