import SwiftUI
import UIKit
import XCTest
@testable import Fleetwright

/// A TAPPED NOTIFICATION, AND WHAT IS ON SCREEN AFTER IT: the app from its
/// root, drawn by its own views, against a fleet that answers from inside
/// this process.
///
/// WHAT IT PROVES THAT NotificationRouteTests DOES NOT. That file holds the
/// rule (a tap is kept until a screen takes it). This draws the screens. The
/// delegate is told of the tap first, with nothing on screen, which is the
/// order a launch from a notification can have; then the app's root view is
/// hosted, asks the fleet for its sessions, and the test reads what VoiceOver
/// is given. It has to be the session's page, or Machines, and not the list
/// the app opens on. Android proves the same by starting its activity with
/// the push's extras (EgressBlockedTapTest).
///
/// THE STAND-INS ARE BELOW THE APP. The fleet is a URLProtocol answering
/// every request this process makes with what a coordinator sends: two
/// stopped sessions on one machine. The tap is `AppDelegate.opened`, the one
/// method every tap ends in, because a `UNNotificationResponse` cannot be
/// made by a test; which place each kind of notification leads to is
/// NotificationRouteTests'. The phone's address and credential are set for
/// the test and put back after it.
///
/// WHAT IT DOES NOT PROVE. When iOS hands a launch's tap to the delegate,
/// before the first frame or after it, is iOS's, and only a phone shows it.
/// This holds the app to opening the right place in the two orders that used
/// to lose the tap (before anything is drawn, and before the session list
/// is), and in the order that never did.
final class TappedNotificationScreenTests: XCTestCase {
    private let session = "bigjob"
    private let other = "nightly"
    private let otherTitle = "Tidy the docs"

    /// The tap comes first and the screens after it: the session's page is
    /// what is on screen, and it is that session's and not the other's.
    @MainActor
    func testATapBeforeAnythingIsDrawnOpensItsSession() async throws {
        let phone = Phone()
        defer { phone.putBack() }
        let delegate = AppDelegate()
        delegate.opened(.session(session))

        let screen = try await Screen(FleetApp(settings: phone.settings, route: delegate.route),
                                      size: .large, style: .light, whole: true)
        defer { screen.close() }

        let page = await appears(in: screen) { $0.label == "On its screen" }
        XCTAssertNotNil(page, "the tap came before the screens, and no session's page opened. \(seen(screen))")
        XCTAssertNotNil(screen.element { $0.label == self.session }, "a page opened, and not \(session)'s. \(seen(screen))")
    }

    /// The same order for a place that is the tabs' to open: a pool's own
    /// machine asking to join leads to Machines, not to the sessions the app
    /// opens on.
    @MainActor
    func testATapBeforeAnythingIsDrawnOpensMachines() async throws {
        let phone = Phone()
        defer { phone.putBack() }
        let delegate = AppDelegate()
        delegate.opened(.machines)

        let screen = try await Screen(FleetApp(settings: phone.settings, route: delegate.route),
                                      size: .large, style: .light, whole: true)
        defer { screen.close() }

        let machines = await appears(in: screen) { $0.label == "Add a machine" }
        XCTAssertNotNil(machines, "the tap came before the screens, and Machines is not what is showing. \(seen(screen))")
    }

    /// A tap for a session while another tab is showing and the session list
    /// has never been drawn: a phone that signed in under You, where an app
    /// with no fleet opens, and has not looked at Sessions since. The tabs
    /// switch to Sessions for the tap, the list is drawn after it, and the
    /// session's page still opens.
    @MainActor
    func testATapBeforeTheSessionListWasEverDrawnOpensItsSession() async throws {
        let phone = Phone(signedIn: false)
        defer { phone.putBack() }
        let delegate = AppDelegate()

        let screen = try await Screen(FleetApp(settings: phone.settings, route: delegate.route),
                                      size: .large, style: .light, whole: true)
        defer { screen.close() }
        let you = await appears(in: screen) { $0.label == "Look around the demo fleet" }
        XCTAssertNotNil(you, "a phone with no fleet did not open on You. \(seen(screen))")

        phone.signIn()
        delegate.opened(.session(session))

        let page = await appears(in: screen) { $0.label == "On its screen" }
        XCTAssertNotNil(page, "the list was drawn after the tap, and no session's page opened. \(seen(screen))")
        XCTAssertNotNil(screen.element { $0.label == self.session }, "a page opened, and not \(session)'s. \(seen(screen))")
    }

    /// The order that always worked, which has to go on working: the list is
    /// on screen, a notification is tapped, and its session's page opens.
    @MainActor
    func testATapWhileTheListIsShowingOpensItsSession() async throws {
        let phone = Phone()
        defer { phone.putBack() }
        let delegate = AppDelegate()

        let screen = try await Screen(FleetApp(settings: phone.settings, route: delegate.route),
                                      size: .large, style: .light, whole: true)
        defer { screen.close() }
        let row = await appears(in: screen) { $0.label.hasPrefix(self.otherTitle) }
        XCTAssertNotNil(row, "the list never showed its sessions. \(seen(screen))")
        XCTAssertNil(screen.element { $0.label == "On its screen" }, "a session's page opened with nothing tapped. \(seen(screen))")

        delegate.opened(.session(other))

        let page = await appears(in: screen) { $0.label == "On its screen" }
        XCTAssertNotNil(page, "the list was showing, a notification was tapped, and no session's page opened. \(seen(screen))")
        XCTAssertNotNil(screen.element { $0.label == self.other }, "a page opened, and not \(other)'s. \(seen(screen))")
    }

    // MARK: - reading the screen

    /// The first element that matches, looked for until it is there or the
    /// time is up: the list is asked for over the (stand-in) network and the
    /// page is pushed after it answers.
    @MainActor
    private func appears(in screen: Screen, within seconds: Double = 15, _ matching: (Screen.Element) -> Bool) async -> Screen.Element? {
        let until = Date().addingTimeInterval(seconds)
        repeat {
            screen.window.layoutIfNeeded()
            if let found = screen.element(matching) { return found }
            try? await Task.sleep(nanoseconds: 250_000_000)
        } while Date() < until
        return nil
    }

    /// What is on screen and what the fleet was asked, for a failure.
    @MainActor
    private func seen(_ screen: Screen) -> String {
        "On screen: \(screen.labels). The fleet was asked: \(StubFleet.asked)"
    }
}

/// A phone signed in to the stand-in fleet, or about to be, and as it was
/// again afterwards.
@MainActor
private final class Phone {
    let settings: Settings
    private let url: String
    private let credential: String

    init(signedIn: Bool = true) {
        let settings = Settings()
        self.settings = settings
        url = settings.coordinatorURL
        credential = settings.credential
        StubFleet.start()
        settings.coordinatorURL = ""
        settings.credential = ""
        if signedIn { signIn() }
    }

    func signIn() {
        settings.coordinatorURL = "https://fleet.test"
        settings.credential = "a-credential-for-a-test"
    }

    func putBack() {
        settings.coordinatorURL = url
        settings.credential = credential
        StubFleet.stop()
    }
}

/// THE FLEET, ANSWERING FROM INSIDE THIS PROCESS. Registered, it takes every
/// request URLSession.shared is given, which is every request the app makes
/// (Fleet.exchange), so nothing leaves the simulator and nothing depends on a
/// network. One answer for all of them: the session list a coordinator
/// sends, with the keys the other first requests read beside it (`hosts`,
/// `admin`), and every reader takes the keys it knows.
private final class StubFleet: URLProtocol {
    private static let lock = NSLock()
    private static var paths: [String] = []

    /// Every request so far, as `METHOD /path`.
    static var asked: [String] {
        lock.lock()
        defer { lock.unlock() }
        return paths
    }

    static func start() {
        lock.lock()
        paths = []
        lock.unlock()
        _ = URLProtocol.registerClass(StubFleet.self)
    }

    static func stop() {
        URLProtocol.unregisterClass(StubFleet.self)
    }

    private static let answer = Data(#"""
    {"ok":true,"text":"","admin":false,
     "sessions":[
       {"name":"bigjob","title":"Fix the login page","status":"stopped","hostId":"deb132"},
       {"name":"nightly","title":"Tidy the docs","status":"stopped","hostId":"deb132"}],
     "hosts":[{"hostId":"deb132","state":"online"}]}
    """#.utf8)

    override class func canInit(with request: URLRequest) -> Bool { true }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.lock.lock()
        Self.paths.append("\(request.httpMethod ?? "?") \(request.url?.path ?? "?")")
        Self.lock.unlock()
        guard let url = request.url,
              let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1",
                                             headerFields: ["content-type": "application/json"])
        else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Self.answer)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
