import Foundation
import Observation

/// Where a tapped notification leads.
///
/// One value for each place the app can land, so the notification delegate
/// says where and the screens decide how. The six are the ones the delegate
/// has always chosen among; `TapDestination.of` is the choosing.
enum TapDestination: Equatable {
    /// Sessions, and the named session's page once the list holds it. No name
    /// is the list alone, which is what a tap with nothing else to say opens.
    case session(String?)
    /// Machines, on this machine's page.
    case host(String)
    /// Machines, for a pool's own machine asking to join: its card is first.
    case machines
    /// Machines, on a pool's page or the reconnect for it.
    case pool(PoolAsk)
    /// A page under You: Credentials, Approvals, a task's, a member's.
    case you(String)
    /// How a hypervisor setup ended, over whichever tab is showing.
    case setup(SetupResult)

    /// The place a notification's own tap opens, from what it carries.
    ///
    /// A FUNCTION OF ITS ARGUMENTS, so the delegate stays a few lines and
    /// this can be run: a `UNNotificationResponse` has no public initialiser,
    /// and a rule that only a delivered notification can reach is a rule
    /// nothing but a phone can check. `name` is the session
    /// `NotificationAnswers.decide` read; `action` is the response's action
    /// identifier; `title` and `body` are the alert as it was drawn.
    ///
    /// EVERY ID IS THE PAYLOAD'S, so each is read as what it claims to be or
    /// not at all (taskPageId, memberPageId), and a kind this does not know
    /// falls through to the sessions, as it always did.
    static func of(name: String?, userInfo info: [AnyHashable: Any], action: String, title: String, body: String) -> TapDestination {
        // A MACHINE'S NEWS OPENS THE MACHINE. "deb132 cannot start
        // sessions" used to land on the session list, two taps and a
        // scroll from the page that could do something about it.
        let event = info["event"] as? String ?? ""
        let host = info["hostId"] as? String ?? ""
        // A HYPERVISOR SETUP ENDING opens how it ended. It used to land
        // on the page of the machine that ran it, which says nothing
        // about the job: the reason it stopped, and the end of an image
        // build's log with it, were on the Lock Screen and nowhere else.
        let kind = info["kind"] as? String ?? ""
        let address = info["address"] as? String ?? ""
        // A POOL'S OWN MACHINE ASKING TO JOIN opens Machines, from the
        // body and from Let it in alike: it is the first card there,
        // the phone that made it lets it in as the card appears, and
        // Let it in is on the card for one it cannot settle by itself
        // (HoldersAskingView).
        if kind == "holder-join" { return .machines }
        // A MANAGER CHANGED THIS PERSON'S VAULT: Credentials, where
        // what they changed is listed and the switch that allows it is.
        if kind == "vault-custody" { return .you("credentials") }
        // A TASK WAITING FOR A MEMBER TO BE CHOSEN opens that task's
        // page, where the members to choose among are buttons
        // (docs/routing.md). The id is the payload's, so it is read
        // as a task's id or not at all (taskPageId).
        if kind == "task", let taskId = info["taskId"] as? String, taskPageId(taskPagePrefix + taskId) != nil {
            return .you(taskPagePrefix + taskId)
        }
        // A START WAITING ON THIS PERSON, OR THEIR OWN ASK ANSWERED
        // (docs/budgets.md), opens Approvals, where the ones waiting
        // on them are first with Approve and Decline.
        if kind == "approval" { return .you(approvalsPage) }
        // A MEMBER NEAR OR PAST ITS BUDGET opens that member's page,
        // where This month is. The id is the payload's, so it is
        // read as a member's id or not at all (memberPageId).
        if kind == "budget", let member = info["member"] as? String, memberPageId(memberPagePrefix + member) != nil {
            return .you(memberPagePrefix + member)
        }
        // A POOL XEN ORCHESTRA NO LONGER SHOWS, or one it shows again,
        // and the same for its storage. Reconnect on a lost one opens
        // the reconnect for it, starting from the machine that noticed
        // (`hostId`), and Face ID is the next thing on screen; a tap
        // on any of them opens the pool's page.
        if NotificationAnswers.opensPool(kind), !address.isEmpty {
            if NotificationAnswers.offersReconnect(kind), action == NotificationAnswers.reconnectAction {
                return .pool(PoolAsk(address: address, reconnect: true, via: host.isEmpty ? nil : host,
                                     storage: NotificationAnswers.forStorage(kind)))
            }
            return .pool(PoolAsk(address: address))
        }
        // THE MACHINE'S SENTENCE IS `text`, kept by the extension
        // when it worded the alert itself (NotificationService,
        // SetupNoticeWords); the body where no extension ran, which
        // is the sentence as the coordinator sent it.
        if kind == "xosetup", !body.isEmpty {
            return .setup(SetupResult(title: title, text: info["text"] as? String ?? body,
                                      state: info["state"] as? String ?? "", host: host))
        }
        if event.hasPrefix("host.") || kind == "xosetup", !host.isEmpty { return .host(host) }
        return .session(name)
    }
}

/// The place a tapped notification asked for, held until a screen takes it.
///
/// WHY IT IS HELD. A tap used to be posted once on NotificationCenter, which
/// keeps nothing: whoever was subscribed at that instant heard it, and nobody
/// else ever did. Two screens listened, the tabs and the session list, and
/// there were two ways for one of them not to be there. On a launch from the
/// notification, iOS can hand the tap to the delegate before any screen has
/// been drawn. And the session list is only made when its tab is first shown,
/// so an app opened on Machines or You switched to Sessions for a tap and the
/// list arrived after the name had gone by. Either way the person landed on
/// the list, and the session the notification was about was a search away.
/// Android has always held the tapped session as state (MainActivity's
/// `notifiedSession`), and this is that.
///
/// ONE TAP, TWO READERS, EACH TAKING ITS OWN PART ONCE. The tabs take where to
/// stand (`takePlace`): the tab, and the machine, pool, page or setup result
/// to open on it. The session list takes the session's name (`takeSession`),
/// and only once it has a list to find it in. A second tap replaces the
/// first, both parts of it: the last thing somebody tapped is where they
/// want to be.
///
/// THE NAME DOES NOT WAIT FOR EVER. A list that could not load leaves it
/// here for the next one, and a name left for long enough would open a
/// session minutes after the tap, under whatever the person was doing by
/// then. So it is good for a list asked for within `sessionWait` of the tap
/// and for no other.
@MainActor
@Observable
final class NotificationRoute {
    /// How long after a tap a list may still be asked for and open the
    /// session it named. A launch and a first list are a few seconds; a
    /// minute is a slow network, and well short of surprising anybody.
    static let sessionWait: TimeInterval = 60

    /// How many taps there have been. What a screen watches, so the same
    /// place tapped twice is still two changes.
    private(set) var taps = 0

    @ObservationIgnored private var place: TapDestination?
    @ObservationIgnored private var session: (name: String, at: Date)?

    /// Made anywhere: the delegate has one from before any screen exists.
    nonisolated init() {}

    /// A notification was tapped, and this is where it leads.
    func open(_ destination: TapDestination, at now: Date = Date()) {
        place = destination
        if case let .session(name?) = destination, !name.isEmpty {
            session = (name, now)
        } else {
            session = nil
        }
        taps += 1
    }

    /// Where to stand, for the tabs: the last tap's destination, once.
    func takePlace() -> TapDestination? {
        defer { place = nil }
        return place
    }

    /// The session to open, for the list: the last tap's, once the list
    /// holds it.
    ///
    /// - Parameters:
    ///   - names: the sessions the list holds now.
    ///   - asked: when the fleet was asked for them, or nil when it did not
    ///     answer and `names` is what the list held before.
    ///
    /// FOUND, it is taken and returned. NOT FOUND in a list the fleet was
    /// asked for after the tap, it is gone: the fleet has just said the
    /// session is not there, and a name that is no longer there is simply
    /// not there. Not found in an older list, or in one that did not load,
    /// it stays for the next, until it is too old to act on.
    func takeSession(among names: [String], asked: Date?, now: Date = Date()) -> String? {
        guard let waiting = session else { return nil }
        if (asked ?? now).timeIntervalSince(waiting.at) > Self.sessionWait {
            session = nil
            return nil
        }
        if names.contains(waiting.name) {
            session = nil
            return waiting.name
        }
        if let asked, asked >= waiting.at { session = nil }
        return nil
    }
}
