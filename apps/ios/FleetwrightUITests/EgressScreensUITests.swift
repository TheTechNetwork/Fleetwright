import XCTest

/// ALLOWING A SITE FROM THE PHONE, AS A PERSON MEETS IT (protocol 31,
/// docs/egress.md "Allowing a site from the phone"), in the app itself on a
/// simulator: the Sites page, a site's page, and the question asked before
/// Allow or Stop allowing is sent, at the largest text iOS has
/// (accessibility XXXL) and at the default.
///
/// WHAT IT PROVES THAT EgressTests DOES NOT. EgressTests runs the choices
/// (which buttons, which words) and egress-in-apps.test.js holds the words
/// equal on both phones; neither drew a screen. These read what VoiceOver
/// reads (each element's label) and what a finger gets (each element's
/// frame), through the accessibility tree XCUITest is given.
///
/// THE APP IS NOT CHANGED TO BE TESTED. It is pointed at FakeCoordinator on
/// 127.0.0.1 by `-coordinatorURL`, which is Foundation's own: a launch
/// argument named for a UserDefaults key is read as that key for that launch
/// and written nowhere. The credential is the public demo one, put in the
/// keychain by the demo launch that already exists (Screenshots.swift).
///
/// WHAT XCUITEST CANNOT SEE is whether a line of text was cut: a label is
/// the whole string whatever is drawn. So a row that wraps is told from one
/// that cuts by its height, and a question's words by being there whole and
/// on screen.
final class EgressScreensUITests: XCTestCase {
    private static var fleet: FakeCoordinator?
    private static var seeded = false
    private static var asked = false

    private typealias F = FakeCoordinator

    override func setUpWithError() throws {
        continueAfterFailure = false
        // The notifications question, wherever it lands, answered yes: an
        // alert left up covers the app, and the cold-start test needs them.
        addUIInterruptionMonitor(withDescription: "notifications") { alert in
            let allow = alert.buttons["Allow"]
            guard allow.exists else { return false }
            allow.tap()
            return true
        }
        if Self.fleet == nil {
            let fleet = try FakeCoordinator()
            try fleet.start()
            Self.fleet = fleet
        }
        if !Self.seeded {
            // The demo's credential into the keychain, as the demo launch
            // writes it. That launch reads its settings before it writes
            // them, so it is the next launch that has them.
            let seed = XCUIApplication()
            seed.launchArguments = ["-fleetwright-demo"]
            seed.launch()
            seed.terminate()
            Self.seeded = true
        }
    }

    // MARK: - the tests

    /// Every row on the Sites page is one button VoiceOver reads by its site
    /// and its status, 44pt or more each way; and a site's name wraps
    /// rather than being cut, at the largest text.
    func testSitesRowsAtTheLargestTextNameTheirSiteWholeAndAreBigEnough() throws {
        let app = launch(largest: true)
        openSessionsSites(app)
        var heights: [String: CGFloat] = [:]
        // In the order the page lists them, so each is reached scrolling down.
        for (site, status) in [(F.long, "Blocked"), (F.short, "Blocked"), (F.plain, "Blocked"), (F.mine, "Allowed")] {
            let row = siteRow(app, site)
            reach(row, in: app)
            XCTAssertTrue(row.label.hasPrefix("\(site), \(status)"), "\(site)'s row reads “\(row.label)”")
            assertTarget(row)
            heights[site] = row.frame.height
        }
        // The long name takes more lines than the short one, so its row is
        // taller: cut to one line, both rows are the same height.
        XCTAssertGreaterThan(heights[F.long] ?? 0, heights[F.short] ?? 0,
                             "\(F.long)'s row is as tall as \(F.short)'s: its name was cut to one line")
    }

    /// Allow for my sessions and for everyone, at the largest text: each
    /// names its site to VoiceOver, is big enough, and asks first, with
    /// the question whole on screen and both answers reachable; Cancel
    /// leaves it unsent.
    func testEachAllowQuestionAtTheLargestTextIsWholeWithBothAnswersReachable() throws {
        let app = launch(largest: true)
        openSessionsSites(app)
        let row = siteRow(app, F.long)
        reach(row, in: app)
        row.tap()
        for (asks, says) in [
            ("Allow for my sessions", "Your sessions on \(F.machine), the ones running now included, will reach \(F.long). Whatever they send it leaves the machine."),
            ("Allow for everyone on \(F.machine)", "Every person’s sessions on \(F.machine), the ones running now included, will reach \(F.long). Whatever they send it leaves the machine."),
        ] {
            let button = app.buttons["\(asks), \(F.long)"]
            reach(button, in: app)
            assertTarget(button)
            button.tap()
            let title = app.staticTexts["Allow \(F.long)?"]
            XCTAssertTrue(title.waitForExistence(timeout: 5), "no question before “\(asks)” is sent")
            assertOnScreen(title, in: app)
            assertOnScreen(app.staticTexts[says], in: app)
            let allow = app.buttons["Allow"]
            XCTAssertTrue(allow.isHittable, "Allow is not reachable at the largest text")
            assertTarget(allow)
            dismiss(app)
            XCTAssertTrue(title.waitForNonExistence(timeout: 5))
            // Nothing was sent: the offer is still the offer, not "Asking…".
            XCTAssertTrue(app.buttons["\(asks), \(F.long)"].exists)
        }
    }

    /// The list of what a phone allowed, at the default text (where a
    /// target is smallest): each Stop allowing says which site to
    /// VoiceOver and is 44pt tall, and its question names the site.
    func testEveryStopAllowingNamesItsSiteAndAsksFirst() throws {
        let app = launch(largest: false)
        app.buttons["Machines"].firstMatch.tap()
        let machine = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", F.machine)).firstMatch
        XCTAssertTrue(machine.waitForExistence(timeout: 20), "the machine never arrived from the fleet. \(what(app))")
        machine.tap()
        let sites = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Sites reached")).firstMatch
        reach(sites, in: app)
        sites.tap()
        for (site, words) in [(F.everyone, "Stop allowing for everyone"), (F.mine, "Stop allowing for my sessions")] {
            let stop = app.buttons["\(words), \(site)"]
            reach(stop, in: app)
            assertTarget(stop)
        }
        app.buttons["Stop allowing for everyone, \(F.everyone)"].tap()
        let title = app.staticTexts["Stop allowing \(F.everyone)?"]
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        assertOnScreen(app.staticTexts["Sessions on \(F.machine) will be refused \(F.everyone) again, and a connection to it that is open now is closed."], in: app)
        let stop = app.buttons["Stop allowing"]
        XCTAssertTrue(stop.isHittable)
        assertTarget(stop)
        dismiss(app)
        XCTAssertTrue(title.waitForNonExistence(timeout: 5))
    }

    // MARK: - getting there

    private func launch(largest: Bool) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-coordinatorURL", Self.fleet!.url]
        if largest {
            app.launchArguments += ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"]
        }
        app.launch()
        if !Self.asked {
            Self.asked = true
            allowNotifications()
        }
        return app
    }

    /// The first configured launch asks for notifications; the cold-start
    /// test needs them, and an alert left up covers the app.
    private func allowNotifications() {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = springboard.alerts.buttons["Allow"]
        if allow.waitForExistence(timeout: 10) { allow.tap() }
    }

    /// The session's page, and its Sites reached line.
    private func openSessionsSites(_ app: XCUIApplication) {
        let row = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", F.title)).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 20), "the session never arrived from the fleet. \(what(app))")
        reach(row, in: app)
        row.tap()
        XCTAssertTrue(app.navigationBars[F.title].waitForExistence(timeout: 10))
        let line = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Sites reached:")).firstMatch
        reach(line, in: app)
        line.tap()
        XCTAssertTrue(app.navigationBars["Sites reached"].waitForExistence(timeout: 10))
    }

    /// What the fleet was asked and what the screen holds, for a failure.
    private func what(_ app: XCUIApplication) -> String {
        let asked = Self.fleet?.asked ?? []
        // Whether the fake answers at all, asked from this process.
        final class Said: @unchecked Sendable { var text = "no answer" }
        let probe = Said()
        if let url = URL(string: (Self.fleet?.url ?? "") + "/api/hosts") {
            let done = DispatchSemaphore(value: 0)
            URLSession.shared.dataTask(with: url) { data, _, error in
                probe.text = error.map { "error \($0.localizedDescription)" } ?? "\(data?.count ?? 0) bytes"
                done.signal()
            }.resume()
            _ = done.wait(timeout: .now() + 10)
        }
        // On one line: a failure's message is shown up to its first newline.
        let labels = app.descendants(matching: .any).allElementsBoundByIndex.prefix(80)
            .map { "\($0.elementType.rawValue):\($0.label)" }.filter { !$0.hasSuffix(":") }
        return "The fleet at \(Self.fleet?.url ?? "?") was asked \(asked.count) times \(asked.prefix(20)); asked from the test it gave \(probe.text). On screen: \(labels.joined(separator: " | "))"
    }

    private func siteRow(_ app: XCUIApplication, _ site: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "\(site), ")).firstMatch
    }

    /// Scrolled to until a finger can reach it.
    private func reach(_ element: XCUIElement, in app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.waitForExistence(timeout: 10), "never found \(element)", file: file, line: line)
        var swipes = 0
        while !element.isHittable && swipes < 15 {
            app.swipeUp(velocity: .slow)
            swipes += 1
        }
        XCTAssertTrue(element.isHittable, "\(element.label) cannot be reached", file: file, line: line)
    }

    /// 44pt each way, the floor docs/design-system.md sets for anything tappable.
    private func assertTarget(_ element: XCUIElement, file: StaticString = #filePath, line: UInt = #line) {
        let frame = element.frame
        XCTAssertGreaterThanOrEqual(frame.height, 44, "“\(element.label)” is \(frame.height)pt tall", file: file, line: line)
        XCTAssertGreaterThanOrEqual(frame.width, 44, "“\(element.label)” is \(frame.width)pt wide", file: file, line: line)
    }

    /// There, and inside the window rather than off its edge.
    private func assertOnScreen(_ element: XCUIElement, in app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(element.exists, "not shown: \(element)", file: file, line: line)
        let window = app.windows.firstMatch.frame
        XCTAssertTrue(window.contains(element.frame), "“\(element.label)” runs off the screen: \(element.frame) in \(window)", file: file, line: line)
    }

    /// Cancel where the dialog draws one; otherwise outside it, which is how
    /// a popover-style dialog is dismissed.
    private func dismiss(_ app: XCUIApplication) {
        let cancel = app.buttons["Cancel"]
        if cancel.exists && cancel.isHittable {
            cancel.tap()
        } else {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08)).tap()
        }
    }
}
