import XCTest

/// A TAP ON "SITE BLOCKED", FROM A COLD START (docs/egress.md "Told when a
/// site is blocked"): the app is not running, a `session.egress-blocked`
/// notification arrives, the person taps it, and iOS launches the app with
/// that response (AppDelegate's `didReceive`, which posts
/// `.notificationOpened` for FleetView to open the session). It has to land
/// on that session's page, whose Sites reached line opens its list with the
/// blocked site first and Allow on that site's page.
///
/// A REAL NOTIFICATION, DELIVERED BY THE SIMULATOR. A test cannot make a
/// notification response, and launching the app with one is what is being
/// tested, so ios.yml's UI tests step pushes `egress-blocked.apns` with
/// `xcrun simctl push` once this prints that it is waiting for it (and again
/// every twenty seconds until it prints that it tapped one), and this taps
/// the banner Springboard draws. Before it, the step points the app's own
/// settings at 127.0.0.1:8765 (a cold launch from a notification carries no
/// launch arguments), where this runs FakeCoordinator. Run outside that step
/// it says so and fails, rather than passing on a launch it did not make.
///
/// The payload is what the coordinator sends a phone with no push key
/// (src/fleet/push.js): the event, the session and its machine, and no
/// site, which only travels sealed.
final class EgressBlockedColdStartUITests: XCTestCase {
    private typealias F = FakeCoordinator
    private var fleet: FakeCoordinator?

    override func setUpWithError() throws {
        continueAfterFailure = false
        let fleet = try FakeCoordinator(port: 8765)
        try fleet.start()
        self.fleet = fleet
    }

    override func tearDown() {
        fleet?.stop()
        super.tearDown()
    }

    func testATapOnSiteBlockedFromColdOpensThatSessionAndItsBlockedSite() throws {
        let app = XCUIApplication()
        // Once, warm, to see that it reaches the fleet here at all.
        app.launch()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let ask = springboard.alerts.buttons["Allow"]
        if ask.waitForExistence(timeout: 5) { ask.tap() }
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", F.title)).firstMatch
        guard row.waitForExistence(timeout: 30) else {
            return XCTFail("the app is not on the fleet at 127.0.0.1:8765: this runs in ios.yml's UI tests step, which points it there and sends the notification")
        }
        app.terminate()
        XCTAssertEqual(app.state, .notRunning)

        // The banner, from Springboard, and a tap on it. The step watches
        // this test's output for these two lines.
        print("READY-FOR-PUSH")
        let banner = springboard.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", "was refused a site")).firstMatch
        XCTAssertTrue(banner.waitForExistence(timeout: 120), "no Site blocked notification arrived")
        banner.tap()
        print("TAPPED-PUSH")

        // That session's page, and not the other one's.
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 20), "the tap did not open the app")
        XCTAssertTrue(app.navigationBars[F.title].waitForExistence(timeout: 30),
                      "a cold tap on Site blocked did not open \(F.session)'s page")
        XCTAssertFalse(app.navigationBars[F.other].exists)

        // Its line opens its sites, the blocked ones first, and Allow on one.
        let line = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Sites reached:")).firstMatch
        XCTAssertTrue(line.waitForExistence(timeout: 10))
        line.tap()
        let first = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", ", Blocked")).firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 10), "no blocked site on the session's list")
        let allowed = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", ", Allowed")).firstMatch
        if allowed.exists {
            XCTAssertLessThan(first.frame.minY, allowed.frame.minY, "a blocked site is not listed before an allowed one")
        }
        first.tap()
        XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Allow for my sessions, ")).firstMatch.waitForExistence(timeout: 10))
    }
}
