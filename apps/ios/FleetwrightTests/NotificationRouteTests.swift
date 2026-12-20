import UserNotifications
import XCTest

@testable import Fleetwright

/// Where a tapped notification leads, and that the tap is still there when a
/// screen comes to read it.
///
/// WHY THIS IS RUN. A tap was posted once on NotificationCenter, which keeps
/// nothing, so a tap handed over before a screen existed reached nobody: a
/// launch from the notification, or a session list whose tab had never been
/// shown, landed on the list and not on the session, machine or page the
/// notification was about. That is a question about order, and reading the
/// Swift as text cannot ask it. Android holds the tapped session as state and
/// proves it by starting the whole app (EgressBlockedTapTest); this is the
/// same held here, and TappedNotificationScreenTests is the whole app.
///
/// THE FIRST TWO GO THROUGH THE DELEGATE, by the one method every tap ends
/// in (`AppDelegate.opened`), with no screen in existence: what a cold launch
/// is. The rest are the two things that have rules of their own: how long a
/// session's name waits for its list, and which place each kind of
/// notification leads to.
final class NotificationRouteTests: XCTestCase {
    private let tap = Date(timeIntervalSince1970: 1_700_000_000)

    // MARK: - held, and given once

    /// A tap the delegate was told of before any screen existed is there for
    /// the first screen that asks, and for no second one.
    @MainActor
    func testATapNoScreenWasThereForIsHeldAndGivenOnce() {
        let delegate = AppDelegate()
        delegate.opened(.session("bigjob"))

        // The screens are drawn now, and read what the delegate holds.
        XCTAssertEqual(delegate.route.takePlace(), .session("bigjob"),
                       "the tabs were drawn after the tap, and it was gone")
        XCTAssertEqual(delegate.route.takeSession(among: ["other", "bigjob"], asked: Date()), "bigjob",
                       "the session list was drawn after the tap, and the session it named was gone")

        XCTAssertNil(delegate.route.takePlace(), "the same tap moved the tabs twice")
        XCTAssertNil(delegate.route.takeSession(among: ["other", "bigjob"], asked: Date()), "the same tap opened its session twice")
    }

    /// The tabs take where to stand and the list takes the session, whichever
    /// is drawn first: the list is made only when its tab is first shown, so
    /// on an app opened on Machines or You it comes second, and on a launch
    /// from the notification either can.
    @MainActor
    func testTheTabsAndTheListEachTakeTheirOwnPartInEitherOrder() {
        for listFirst in [false, true] {
            let delegate = AppDelegate()
            delegate.opened(.session("bigjob"))
            if listFirst {
                XCTAssertEqual(delegate.route.takeSession(among: ["bigjob"], asked: Date()), "bigjob", "list first")
                XCTAssertEqual(delegate.route.takePlace(), .session("bigjob"), "list first: the list took the tabs' part")
            } else {
                XCTAssertEqual(delegate.route.takePlace(), .session("bigjob"), "tabs first")
                XCTAssertEqual(delegate.route.takeSession(among: ["bigjob"], asked: Date()), "bigjob", "tabs first: the tabs took the list's part")
            }
        }

        // A place that is not a session is all the tabs', and the list is
        // given nothing to open, whatever it holds.
        let delegate = AppDelegate()
        delegate.opened(.host("deb132"))
        XCTAssertNil(delegate.route.takeSession(among: ["deb132", "bigjob"], asked: Date()))
        XCTAssertEqual(delegate.route.takePlace(), .host("deb132"))
    }

    // MARK: - a session's name, and its list

    /// The name waits while the list has nothing to find it in, opens the
    /// session from the first list that holds it, and is given up once the
    /// fleet has answered without it.
    @MainActor
    func testASessionNameWaitsForTheListsFirstLoadAndThenOpensIt() {
        let route = NotificationRoute()

        // Not loaded yet: no names, and the fleet has not answered.
        route.open(.session("bigjob"), at: tap)
        XCTAssertNil(route.takeSession(among: [], asked: nil, now: tap + 1))
        // It loads, and the session is in it.
        XCTAssertEqual(route.takeSession(among: ["other", "bigjob"], asked: tap + 1, now: tap + 3), "bigjob")
        XCTAssertNil(route.takeSession(among: ["other", "bigjob"], asked: tap + 4, now: tap + 5), "opened twice")

        // A list that did not load, over one from before that holds the
        // session: it opens from what the list has, as it always did.
        route.open(.session("bigjob"), at: tap)
        XCTAssertEqual(route.takeSession(among: ["bigjob"], asked: nil, now: tap + 2), "bigjob")

        // The fleet, asked after the tap, answers without the session: it is
        // not there, and a later list that holds the name opens nothing.
        route.open(.session("bigjob"), at: tap)
        XCTAssertNil(route.takeSession(among: ["other"], asked: tap + 1, now: tap + 2))
        XCTAssertNil(route.takeSession(among: ["bigjob"], asked: tap + 3, now: tap + 4), "a name the fleet said was gone opened later")
    }

    /// A list asked for long after the tap opens nothing: a session's page
    /// arriving minutes later, over whatever the person is doing by then, is
    /// worse than landing on the list. A slow list asked for in time still
    /// opens it, because the wait is measured to the asking.
    @MainActor
    func testASessionNameDoesNotWaitForEver() {
        let route = NotificationRoute()
        let wait = NotificationRoute.sessionWait

        route.open(.session("bigjob"), at: tap)
        XCTAssertNil(route.takeSession(among: [], asked: nil, now: tap + 5), "nothing loaded yet")
        XCTAssertNil(route.takeSession(among: ["bigjob"], asked: tap + wait + 1, now: tap + wait + 2),
                     "a list asked for \(Int(wait) + 1)s after the tap opened its session")
        XCTAssertNil(route.takeSession(among: ["bigjob"], asked: tap + wait + 3, now: tap + wait + 4), "and it came back")

        // No list ever loads: the name is given up all the same.
        route.open(.session("bigjob"), at: tap)
        XCTAssertNil(route.takeSession(among: ["bigjob"], asked: nil, now: tap + wait + 1))

        // Asked for one second after the tap, answered three minutes later.
        route.open(.session("bigjob"), at: tap)
        XCTAssertEqual(route.takeSession(among: ["bigjob"], asked: tap + 1, now: tap + 180), "bigjob")
    }

    /// A second tap while the first one's list is still on its way: the last
    /// thing tapped is what opens, the first is not opened under it, and a
    /// list asked for before the second tap cannot say its session is gone.
    @MainActor
    func testASecondTapWhileTheListIsLoadingIsTheOneThatOpens() {
        let route = NotificationRoute()
        route.open(.session("first"), at: tap)
        route.open(.session("second"), at: tap + 2)

        // The list asked for at the first tap answers. It is older than the
        // second tap, so not finding `second` in it settles nothing.
        XCTAssertNil(route.takeSession(among: ["first"], asked: tap, now: tap + 3), "the first tap's session opened after a second tap")
        // The list asked for at the second tap holds it.
        XCTAssertEqual(route.takeSession(among: ["first", "second"], asked: tap + 2, now: tap + 4), "second")
        XCTAssertEqual(route.takePlace(), .session("second"))

        // And a tap on something else's notification takes the name with it.
        route.open(.session("first"), at: tap)
        route.open(.machines, at: tap + 1)
        XCTAssertNil(route.takeSession(among: ["first"], asked: tap + 1, now: tap + 2), "a session opened under the Machines the person tapped for")
        XCTAssertEqual(route.takePlace(), .machines)
    }

    // MARK: - which place each kind of notification leads to

    /// The place a tap leads, by the two calls the delegate makes of it: what
    /// was pressed (`NotificationAnswers.decide`), then where that opens.
    private func leads(_ info: [String: Any], action: String = UNNotificationDefaultActionIdentifier,
                       title: String = "", body: String = "", file: StaticString = #filePath, line: UInt = #line) -> TapDestination? {
        let shown = NotificationAnswers.Shown(title: title, body: body, category: "")
        guard case let .open(name) = NotificationAnswers.decide(actionIdentifier: action, shown: shown, userInfo: info,
                                                                keyOnRecord: true, open: { _ in nil }) else {
            XCTFail("\(info) under \(action) is not a tap that opens something", file: file, line: line)
            return nil
        }
        return TapDestination.of(name: name, userInfo: info, action: action, title: title, body: body)
    }

    /// Every kind the fleet sends, as the fleet sends it (`data` in
    /// core.js), and where its tap has always led. Written from the delegate
    /// as it was before the choosing became a function, so a kind that
    /// starts leading somewhere else fails here by name.
    func testEveryKindOfNotificationLeadsWhereItAlwaysDid() {
        // A session's own news: the session.
        for event in ["session.awaiting-input", "session.error", "session.ended", "session.rc-online", "session.ready"] {
            XCTAssertEqual(leads(["event": event, "name": "bigjob", "hostId": "deb132", "url": ""]), .session("bigjob"), event)
        }
        // A site its machine refused it (protocol 31): the session, whose
        // Sites line is the way to the site.
        XCTAssertEqual(leads(["event": "session.egress-blocked", "name": "s1", "hostId": "deb132", "url": "",
                              "site": "objects.githubusercontent.com", "siteKind": "https"]), .session("s1"))

        // A machine's news: the machine. Without one named, the sessions.
        XCTAssertEqual(leads(["event": "host.unhealthy", "name": "", "hostId": "deb132", "url": ""]), .host("deb132"))
        XCTAssertEqual(leads(["event": "host.offline", "name": "", "hostId": "", "url": ""]), .session(nil))

        // A pool's own machine asking to join, from the body and from Let it in: Machines.
        let join: [String: Any] = ["kind": "holder-join", "name": "holder-join-holder-0a1b2c", "hostId": "holder-0a1b2c", "address": "xo.lan"]
        XCTAssertEqual(leads(join), .machines)
        XCTAssertEqual(leads(join, action: NotificationAnswers.letInAction), .machines)

        // A manager changed this person's vault: Credentials.
        XCTAssertEqual(leads(["event": "vault.custody", "kind": "vault-custody", "name": "", "hostId": "", "url": ""]), .you("credentials"))

        // A task waiting for its member: that task's page, for an id that is a task's.
        XCTAssertEqual(leads(["event": "task.needs-member", "kind": "task", "name": "", "hostId": "", "url": "", "taskId": "t4k9"]),
                       .you(taskPagePrefix + "t4k9"))
        XCTAssertEqual(leads(["event": "task.needs-member", "kind": "task", "name": "", "hostId": "", "url": "", "taskId": "../members"]),
                       .session(nil), "an id that is not a task's opened a page")
        XCTAssertEqual(leads(["event": "task.needs-member", "kind": "task", "name": "", "hostId": "", "url": ""]), .session(nil))

        // A start that waits on this person, or their own ask answered: Approvals.
        for event in ["approval.asked", "approval.answered"] {
            XCTAssertEqual(leads(["event": event, "kind": "approval", "name": "", "hostId": "", "url": "", "approval": "a1", "member": "debbie"]),
                           .you(approvalsPage), event)
        }

        // A member near or past its budget: that member's page, for an id that is a member's.
        for event in ["budget.warn", "budget.over"] {
            XCTAssertEqual(leads(["event": event, "kind": "budget", "name": "", "hostId": "", "url": "", "member": "debbie"]),
                           .you(memberPagePrefix + "debbie"), event)
        }
        XCTAssertEqual(leads(["event": "budget.over", "kind": "budget", "name": "", "hostId": "", "url": "", "member": "Debbie/.."]),
                       .session(nil), "an id that is not a member's opened a page")

        // A pool lost or back, and its storage: the pool's page from the body.
        for kind in ["pool-lost", "pool-back", "storage-lost", "storage-back"] {
            let info: [String: Any] = ["kind": kind, "name": "\(kind)-xo.lan", "hostId": "deb132", "address": "xo.lan"]
            XCTAssertEqual(leads(info), .pool(PoolAsk(address: "xo.lan")), kind)
            // With no address there is no pool to open: the sessions, by the name it carries.
            XCTAssertEqual(leads(["kind": kind, "name": "\(kind)-xo.lan", "hostId": "deb132", "address": ""]), .session("\(kind)-xo.lan"), kind)
        }
        // Reconnect, on a lost one: the reconnect, from the machine that
        // noticed, and for storage when it was the storage that was lost.
        XCTAssertEqual(leads(["kind": "pool-lost", "name": "pool-lost-xo.lan", "hostId": "deb132", "address": "xo.lan"],
                             action: NotificationAnswers.reconnectAction),
                       .pool(PoolAsk(address: "xo.lan", reconnect: true, via: "deb132", storage: false)))
        XCTAssertEqual(leads(["kind": "storage-lost", "name": "storage-lost-xo.lan", "hostId": "", "address": "xo.lan"],
                             action: NotificationAnswers.reconnectAction),
                       .pool(PoolAsk(address: "xo.lan", reconnect: true, via: nil, storage: true)))
        // One that is back offers no reconnect, whatever was pressed.
        XCTAssertEqual(leads(["kind": "pool-back", "name": "pool-lost-xo.lan", "hostId": "deb132", "address": "xo.lan"],
                             action: NotificationAnswers.reconnectAction),
                       .pool(PoolAsk(address: "xo.lan")))

        // How a hypervisor setup ended: its own page, in the machine's
        // sentence, which is `text` where the extension kept it and the body
        // where no extension ran.
        let setup: [String: Any] = ["kind": "xosetup", "name": "xosetup-j1", "job": "j1", "hostId": "deb132", "state": "failed"]
        var worded = setup
        worded["text"] = "The image build stopped."
        let ends: [([String: Any], String)] = [(worded, "The image build stopped."), (setup, "Step 3 of 9")]
        for (info, said) in ends {
            let led = leads(info, title: "Hypervisor setup stopped", body: "Step 3 of 9")
            guard case let .setup(result)? = led else {
                XCTFail("a setup's end did not open how it ended, but \(String(describing: led))")
                continue
            }
            XCTAssertEqual(result.title, "Hypervisor setup stopped")
            XCTAssertEqual(result.text, said)
            XCTAssertEqual(result.state, "failed")
            XCTAssertEqual(result.host, "deb132")
        }
        // With no words to show, the machine that ran it; with no machine either, the sessions.
        XCTAssertEqual(leads(setup), .host("deb132"))
        XCTAssertEqual(leads(["kind": "xosetup", "name": "xosetup-j1", "hostId": ""]), .session("xosetup-j1"))

        // Everything else: the sessions. An engine sign-in's news names a
        // machine and is not a machine's event; a test notification and a
        // payload with nothing in it name nothing.
        XCTAssertEqual(leads(["event": "engine.signin", "name": "", "hostId": "deb132", "url": "", "member": "debbie", "engine": "codex", "state": "approved"]),
                       .session(nil))
        XCTAssertEqual(leads(["event": "test", "name": "", "hostId": "", "url": ""]), .session(nil))
        XCTAssertEqual(leads([:]), .session(nil))
    }
}
