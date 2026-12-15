import SwiftUI
import UserNotifications
import Sentry

extension Notification.Name {
    /// A provider flow finished somewhere outside the app. Whoever is showing
    /// credentials reloads; nobody trusts the payload, because a custom scheme
    /// can be claimed by anything.
    static let credentialsChanged = Notification.Name("network.thetech.fleetwright.credentialsChanged")
    /// The app is back in front after being away. Whoever is showing the
    /// fleet refreshes and sends what it was holding; an open session page
    /// takes a fresh look and starts its watch again. Posted on every return
    /// to active, so the list is never the one from the pocket.
    static let becameActive = Notification.Name("network.thetech.fleetwright.becameActive")
    /// Somebody tapped a notification. `userInfo["name"]` is the session it
    /// was about, when the payload said; `userInfo["host"]` the machine, for a
    /// host event; `userInfo["pool"]` a PoolAsk, for a pool's news;
    /// `userInfo["you"]` a page under You, a task's among them.
    static let notificationOpened = Notification.Name("network.thetech.fleetwright.notificationOpened")
}

@main
struct FleetwrightApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var settings = Settings()
    @Environment(\.scenePhase) private var scenePhase

    init() {
        // A SCREENSHOT RUN STARTS ON THE DEMO, so the pictures show a fleet
        // rather than an empty state with a Connect button. It writes exactly
        // what the Demo button in Settings writes — see Screenshots.swift for
        // why that is the only thing it can write.
        if Screenshots.wantsDemo {
            let s = Settings()
            s.coordinatorURL = Demo.coordinatorURL
            s.signedInAs = Demo.label
            s.credential = Demo.credential
        }
    }

    var body: some Scene {
        WindowGroup {
            FleetApp(settings: settings)
                // Keyed on the credential, not run once. Permission is asked
                // for after there is something to notify about, which now means
                // after signing in — and a `.task` that fires only on first
                // appearance would leave a phone that signed in on its first
                // launch unregistered until its second.
                .task(id: settings.credential) { await delegate.registerForPush(settings: settings) }
                // BACK IN FRONT. The list says a refresh "already happens
                // when the app comes back to the foreground", and nothing
                // here did it: this hook only collected a Proxmox VE line
                // that finished while the app was away, so a phone that was
                // in a pocket while a session changed state showed the
                // pocket's list until somebody pulled. Now it tells the
                // screens, and the handoff is still collected.
                .onChange(of: scenePhase) { _, phase in
                    guard phase == .active, settings.configured else { return }
                    NotificationCenter.default.post(name: .becameActive, object: nil)
                    Task {
                        // Every kind of setup this phone is owed a result
                        // from, not only Proxmox: a Xen Orchestra setup that
                        // finished while the app was away was collected only
                        // at the next launch or on its own screen.
                        await XOSetupHandoff.collectPending(fleet: Fleet(settings: settings))
                        await ProxmoxThroughHandoff.collectPending(fleet: Fleet(settings: settings))
                        await ProxmoxDirectHandoff.collectPending(settings: settings)
                        // And whether the fleet moved while the app was away
                        // (Moving.follow), as Android does on every resume.
                        await Moving.follow(settings: settings)
                    }
                }
                // COMING BACK FROM A PROVIDER. The coordinator's OAuth callback
                // redirects to fleetwright://connected when it has stored the
                // token, so the browser hands control back instead of leaving
                // somebody on a page telling them to close a tab.
                //
                // Carries only `provider` and `ok`. A custom scheme is
                // unverified — any app may claim it — so nothing here is
                // trusted with anything: it is a nudge to refresh, and the
                // truth is whatever the host reports next.
                .onOpenURL { url in
                    guard url.scheme == "fleetwright", url.host == "connected" else { return }
                    NotificationCenter.default.post(name: .credentialsChanged, object: nil)
                }
        }
    }
}

/// APNs needs an app delegate; SwiftUI has no equivalent hook for the device
/// token callback.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    private var settings: Settings?

    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        startErrorReporting()
        UNUserNotificationCenter.current().delegate = self
        // AT LAUNCH, BECAUSE THERE IS NO LATER. iOS resolves a notification's
        // category against what the app registered the last time it ran, so a
        // category learned when the notification arrives is a category that
        // arrives after it. This is also cheap and unconditional: it registers
        // words, not permission, and asking for permission is still a separate
        // thing that happens once the app is configured.
        UNUserNotificationCenter.current().setNotificationCategories(NotificationAnswers.categories())
        return true
    }

    /// Crash reporting, and the long list of things it must not send.
    ///
    /// A DSN is not a secret — it identifies a project and grants only the
    /// ability to post events to it. The refusals below are the part that
    /// matters, because this app holds a fleet credential, a coordinator
    /// address and the signed-in email:
    ///
    /// - `attachScreenshot` and `attachViewHierarchy` stay OFF. The session
    ///   list, the pane and the credentials sheet are all on screen, and a
    ///   screenshot of any of them is exactly what this app is careful about.
    /// - Network breadcrumbs stay OFF. This app's requests are intents to the
    ///   coordinator, and every one carries the fleet credential. This app
    ///   sends it as a header, never in the URL; the coordinator also accepts
    ///   `?token=` so a Shortcut's "Get Contents of URL" can reach it, which is
    ///   why `beforeSend` below strips query strings anyway — the backstop is
    ///   for a URL this app did not build.
    /// - `sendDefaultPii` stays OFF, so the SDK adds no identifiers, and
    ///   `beforeSend` drops the user anyway. The address a report arrives
    ///   from is Sentry's to keep or not: the project's "Prevent Storing of
    ///   IP Addresses" setting, an owner step (docs/tenancy.md, step 7),
    ///   not something this app can enforce.
    /// - Tracing is off entirely: the spans would be those same requests.
    /// - Session replay is ON, and is the one thing here that is not a refusal.
    ///   It records only when something broke — `sessionSampleRate` is 0, not
    ///   the quickstart's 0.1, and the buffer is started by hand because
    ///   sessions are off — and every text run and image in the frame is a
    ///   rectangle before it is encoded. What it sends is the order the screens
    ///   came in, which is the part the stack trace is missing. The paragraph
    ///   at the call site is the long version, including why this and
    ///   `attachScreenshot` come out differently.
    ///
    /// And `beforeSend` is the backstop rather than the plan. Every switch
    /// above can be undone by a careless edit or a new SDK default; a token
    /// that reaches this closure is still removed.
    ///
    /// It is not a backstop for the replay, and nothing is — a frame never
    /// passes through it. The masking switches are load-bearing on their own,
    /// which is why they are written out rather than inherited from the SDK.
    private func startErrorReporting() {
        // Absent means no reporting, which is what a fork or a fresh clone
        // gets. One code path rather than an `if` somebody can get wrong.
        let dsn = Bundle.main.object(forInfoDictionaryKey: "SentryDSN") as? String ?? ""
        guard !dsn.isEmpty else { return }
        // AND NOT FROM A SIMULATOR OR A TEST RUN. Reporting.swift is the
        // argument; the short version is that the first three hang reports this
        // project ever received were all CI running its own tests.
        guard Reporting.wanted else { return }

        SentrySDK.start { options in
            options.dsn = dsn
            // WHICH BUILD IS SPEAKING. Unset, the SDK labels everything
            // `production`, so a debug build on somebody's desk files its
            // reports beside a stranger's App Store crash and the tracker
            // cannot tell them apart. It said `production` on every one of
            // those CI runs.
            options.environment = Reporting.environment
            options.sendDefaultPii = false
            options.attachScreenshot = false
            options.attachViewHierarchy = false
            options.enableNetworkBreadcrumbs = false
            options.enableNetworkTracking = false
            options.enableCaptureFailedRequests = false
            options.enableUserInteractionTracing = false
            options.tracesSampleRate = 0.0
            // NO SESSIONS. A session carries this install's id: SentryHub.m
            // (startSession, line 130 in sentry-cocoa 9.36.1) gives it
            // `distinctId` from SentryInstallation, SentrySession.swift
            // (line 259) sends it as `did`, and it goes out through
            // captureSession, which never reaches `beforeSend`. On by default
            // (Options.swift line 302), so it is turned off here rather than
            // scrubbed. A replay's event, by contrast, does pass `beforeSend`:
            // captureReplayEvent (SentryClient+ReplayAndFeedback.m line 66)
            // calls prepareEvent, which sets the installation id as the user
            // (SentryClient.m line 442) and then calls `beforeSend` for every
            // event but a transaction or user feedback (line 491), so the
            // scrub below covers it. Crash-free rates are what is lost.
            options.enableAutoSessionTracking = false
            // SESSION REPLAY, WHICH IS A RECORDING OF THIS APP'S SCREENS
            // AND THEREFORE NEEDS A PARAGRAPH RATHER THAN A LINE.
            //
            // The switches above refuse a still of the screen; this asks for
            // the sequence of them. Worth stating, because somebody reading
            // `attachScreenshot = false` a few lines up will reasonably wonder.
            //
            // A REPLAY FRAME IS COMPOSITED, NOT CAPTURED. Every text run and
            // every image is a rectangle before the frame is encoded, so what
            // leaves the phone is the shape of the app — which screen, which
            // sheet, in which order — and none of the words on it. That order
            // is the part a stack trace does not have. A single masked still is
            // not, which is why the trade comes out differently for the two and
            // `attachScreenshot` stays off rather than being reconsidered.
            //
            // THE MASKING IS WRITTEN OUT THOUGH BOTH ARE ALREADY THE DEFAULT.
            // A default is something an SDK may change in a minor version and a
            // line is not, and these two are the entire reason the feature is
            // defensible in an app holding a fleet credential, a coordinator
            // address and a signed-in email. Nothing downstream catches them if
            // they go — a frame never passes through `beforeSend` (the
            // replay's event does, and loses its user there). Turning
            // either off is not a tuning change; it is the credentials sheet,
            // legible, on somebody else's server.
            options.sessionReplay.maskAllText = true
            options.sessionReplay.maskAllImages = true
            // Every session that goes wrong, which is the whole point: the
            // seconds before the crash, attached to the crash, without anybody
            // having to reproduce it.
            options.sessionReplay.onErrorSampleRate = 1.0
            // AND NO AMBIENT RECORDING. The quickstart says 0.1 and that is the
            // one number here it does not get: one session in ten would be a
            // recording of somebody's fleet made with no incident behind it and
            // nothing waiting to read it, which is collection this file has
            // spent every other line declining. Same argument that put the
            // Worker's `tracesSampleRate` at 0.05 rather than 1.0.
            //
            // It costs nothing diagnostic — the line above already covers every
            // session that breaks, and a session that did not is not one anybody
            // opens. Raising it is this one line, and it is the line to raise
            // while testing the feature, since until somebody does a replay only
            // ever appears attached to an error.
            options.sessionReplay.sessionSampleRate = 0.0
            // NETWORK DETAIL IS LEFT UNSET, and that is the configuration
            // rather than an omission. `networkDetailAllowUrls`,
            // `networkRequestHeaders` and `networkResponseHeaders` would attach
            // request and response detail to the replay, and every request this
            // app makes carries the fleet credential in a header — the same
            // refusal `enableNetworkBreadcrumbs` above makes by another route.
            // Named so that adding one later is a decision somebody takes
            // rather than a blank they fill in.
            //
            // No `if #available(iOS 16.0, *)`: replay needs 16 and the
            // deployment target is 26, so the guard would be unreachable.
            // docs/error-reporting.md carries the rest of the argument.
            //
            // BUT NOTHING ABOVE STARTS IT, with sessions off. In sentry-cocoa
            // 9.36.1 replay starts on its own only when a session does:
            // sentrySessionStarted calls startSession, which samples and
            // starts recording (SentrySessionReplayIntegration.swift lines
            // 242 to 264), and the only thing that starts a session is the
            // auto session tracker turned off above. So it is started by
            // hand, below, once the SDK is up.
            options.beforeSend = { event in
                event.user = nil
                event.request?.headers = nil
                event.request?.cookies = nil
                if let url = event.request?.url {
                    event.request?.url = Self.scrubbed(url)
                }
                event.breadcrumbs = event.breadcrumbs?.map { crumb in
                    // setData(value:key:) rather than assigning through the
                    // `data` subscript. The SDK deprecated that setter and
                    // names this as its replacement, and "will become
                    // read-only in a future release" means the warning is a
                    // deadline rather than an opinion.
                    if let url = crumb.data?["url"] as? String {
                        crumb.setData(value: Self.scrubbed(url), key: "url")
                    }
                    // REMOVED, not replaced with a marker. The first version
                    // wrote "[redacted]" and justified it as "removal would
                    // need a second API to guess at" — which was an excuse for
                    // not looking. The same call removes: setDataValue:forKey:
                    // takes a `nullable id`, and its implementation says so —
                    // "setValue:forKey: removes the key when value is nil".
                    //
                    // Worth the difference. A marker is data this app INVENTED
                    // and sent to a third party, and the next person reading a
                    // breadcrumb has to work out whether Sentry captured a
                    // header called "[redacted]" or whether we put it there.
                    // Absent is unambiguous.
                    crumb.setData(value: nil, key: "headers")
                    return crumb
                }
                return event
            }
        }
        // THE ON-ERROR REPLAY, WITHOUT A SESSION. `startBuffering` is public
        // (SentryReplayApi.h, line 77): it starts replay in buffer mode,
        // keeping the last seconds of frames and sending them only when an
        // error is captured and picked by `onErrorSampleRate`
        // (SentrySessionReplay.swift lines 383 to 408), and for a crash, on
        // the next launch, from the frames left on disk
        // (SentrySessionReplayIntegration.swift line 204,
        // SessionReplayRecovery.swift line 243). It starts no session, so
        // no install id leaves with a `did`, and the replay's event still
        // passes `beforeSend`, which drops its user.
        SentrySDK.replay.startBuffering()
    }

    /// A URL with nothing secret left in it.
    ///
    /// The whole query is dropped rather than named parameters removed. A
    /// denylist is a list somebody forgets to update the next time a token
    /// learns a new spelling, and the path alone is the diagnostic value.
    static func scrubbed(_ raw: String) -> String {
        guard var parts = URLComponents(string: raw) else { return "[unparseable url]" }
        parts.query = nil
        parts.fragment = nil
        return parts.string ?? "[unparseable url]"
    }

    @MainActor
    func registerForPush(settings: Settings) async {
        self.settings = settings
        // Asking before there is anything to notify about is how permission
        // gets denied. This runs once the app is on screen and configured.
        guard settings.configured else { return }
        // A hypervisor setup's Live Activity outlives the process that
        // started it; its push token is relayed again from here, or the
        // Lock Screen stops moving after a relaunch (XOSetupActivities).
        XOSetupActivities.resume(fleet: Fleet(settings: settings))
        // And a token a finished setup handed back while the app was closed
        // is collected into the Keychain (XOSetupHandoff).
        Task { await XOSetupHandoff.collectPending(fleet: Fleet(settings: settings)) }
        // And a Proxmox VE line whose screen was closed is kept in the vault:
        // sealed back by a machine (ProxmoxThroughHandoff), or left on the
        // node by a run this phone started (ProxmoxDirectHandoff).
        Task {
            await ProxmoxThroughHandoff.collectPending(fleet: Fleet(settings: settings))
            await ProxmoxDirectHandoff.collectPending(settings: settings)
        }
        let granted = (try? await UNUserNotificationCenter.current()
            .requestAuthorization(options: [.alert, .sound, .badge])) ?? false
        guard granted else { return }
        UIApplication.shared.registerForRemoteNotifications()
    }

    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        guard let settings else { return }
        Task {
            // A failure here is not fatal: the app still works, it just will not
            // wake you. Worth a log rather than an alert.
            try? await Fleet(settings: settings).registerDevice(token: deviceToken)
        }
    }

    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        print("push registration failed: \(error.localizedDescription)")
    }

    /// A PUSH THAT WAKES THE APP (`content-available`): a pool's own machine
    /// asking to join. The phone that made it lets it in here, by itself,
    /// with nobody present: the secret it kept at Apply proves the request
    /// (HolderJoin.admit), the fleet enrols the key and the vault lets it
    /// hold its pool, and the notification that said it asks is replaced by
    /// the word that it joined. A phone that did not make it, or keeps its
    /// secret from before behind Face ID, changes nothing here and leaves
    /// the notification, whose button opens Machines. iOS gives this a few
    /// seconds and no promise of running at all, so the card on Machines
    /// does the same when it is next on screen.
    ///
    /// THE COMPLETION-HANDLER FORM, AND ONLY STRINGS GO ON. The async form of
    /// this requirement hands its payload, a dictionary of Any, to whatever
    /// runs the implementation: to the main actor when the implementation was
    /// the delegate's own, and off it when it was nonisolated. Either is a
    /// crossing Swift 6 refuses for a type that is not Sendable. This form is
    /// called on the main thread and returns at once, so the payload is read
    /// where it arrives, and only the two strings it needs go on to the work.
    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        guard userInfo["kind"] as? String == "holder-join", let hostId = userInfo["hostId"] as? String, !hostId.isEmpty else {
            completionHandler(.noData)
            return
        }
        let name = userInfo["name"] as? String ?? "holder-join-\(hostId)"
        Task { @MainActor in
            completionHandler(await admitHolder(hostId: hostId, name: name))
        }
    }

    /// The holder named in a join push, let in by this phone if it made it.
    @MainActor
    private func admitHolder(hostId: String, name: String) async -> UIBackgroundFetchResult {
        let settings = self.settings ?? Settings()
        guard settings.configured, let outcome = await HolderJoin.admit(named: hostId, settings: settings), outcome.isIn else { return .noData }
        let center = UNUserNotificationCenter.current()
        let asked = await center.deliveredNotifications().filter { $0.request.content.userInfo["name"] as? String == name }.map(\.request.identifier)
        center.removeDeliveredNotifications(withIdentifiers: asked)
        LocalNotice.post(title: HolderJoin.joinedTitle(hostId), body: outcome.said ?? "", id: name)
        return .newData
    }

    /// Show the notification even with the app open — a session that has hit a
    /// prompt is worth interrupting for whatever you were doing in the app.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        // Whether the extension opened it, for the line on You (PushKey.saw).
        PushKey.saw(userInfo: notification.request.content.userInfo, at: notification.date)
        return [.banner, .sound]
    }

    /// Somebody tapped one. Until this existed a tap opened the app to
    /// whichever tab was last showing — Settings, as often as not — and the
    /// session that had just asked for them was two taps further on. The
    /// notification exists so a decision can be made from a lock screen; the
    /// least it can do is land on the list that decision is on.
    ///
    /// It can now do more than the least: a session asking something the fleet
    /// has words for arrives with those two words on it, and this is where one
    /// of them becomes an answer. What is NOT trusted is unchanged — the
    /// payload is read for a name, an id and a digit, and every one of those is
    /// checked by `NotificationAnswers.decide` before anything is sent. The
    /// session list is still refreshed from the coordinator, and a name that is
    /// no longer there is still simply not there.
    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let content = response.notification.request.content
        let info = content.userInfo
        PushKey.saw(userInfo: info, at: response.notification.date)

        // WHAT WAS DRAWN, against what the envelope says, and the envelope
        // opened again with this phone's own key: a press answers only a
        // notification this phone can check as its fleet's
        // (`NotificationAnswers.decide`, docs/security.md G15).
        let shown = NotificationAnswers.Shown(title: content.title, body: content.body, category: content.categoryIdentifier)
        switch NotificationAnswers.decide(
            actionIdentifier: response.actionIdentifier,
            shown: shown,
            userInfo: info,
            keyOnRecord: PushKey.keySent,
            open: PushKey.reopen
        ) {
        case let .answer(name, option, promptId, hostId):
            // The box the envelope names, which is the one it signs for.
            await send(answer: option, to: name, promptId: promptId, host: hostId)
        case let .unverified(name):
            // SAID, AND NOTHING SENT. The buttons were drawn by iOS from a
            // clear category before anything could be checked, so the press
            // is where the refusal can happen; the notice says so, and the
            // session opens so the question can be answered in the app.
            await MainActor.run {
                LocalNotice.post(title: "Fleetwright", body: NotificationAnswers.unverifiedWords)
                open(name)
            }
        case let .stale(name):
            // SAID, NOT SWALLOWED. A button that quietly does nothing is worse
            // than no button: somebody taps it, the phone locks, and they
            // believe they have answered. docs/psychology.md §6 — the message
            // says what is wrong AND what to do, and the app opens the session
            // so the second half is one tap away rather than a search.
            await MainActor.run {
                LocalNotice.post(
                    title: name,
                    body: "Not answered: the question is over an hour old. Tap to see it now."
                )
                open(name)
            }
        case let .open(name):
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
            let action = response.actionIdentifier
            await MainActor.run {
                // A POOL'S OWN MACHINE ASKING TO JOIN opens Machines, from the
                // body and from Let it in alike: it is the first card there,
                // the phone that made it lets it in as the card appears, and
                // Let it in is on the card for one it cannot settle by itself
                // (HoldersAskingView).
                if kind == "holder-join" { return openMachines() }
                // A MANAGER CHANGED THIS PERSON'S VAULT: Credentials, where
                // what they changed is listed and the switch that allows it is.
                if kind == "vault-custody" { return openCredentials() }
                // A TASK WAITING FOR A MEMBER TO BE CHOSEN opens that task's
                // page, where the members to choose among are buttons
                // (docs/routing.md). The id is the payload's, so it is read
                // as a task's id or not at all (taskPageId).
                if kind == "task", let taskId = info["taskId"] as? String, taskPageId(taskPagePrefix + taskId) != nil {
                    return open(task: taskId)
                }
                // A START WAITING ON THIS PERSON, OR THEIR OWN ASK ANSWERED
                // (docs/budgets.md), opens Approvals, where the ones waiting
                // on them are first with Approve and Decline.
                if kind == "approval" { return openApprovals() }
                // A MEMBER NEAR OR PAST ITS BUDGET opens that member's page,
                // where This month is. The id is the payload's, so it is
                // read as a member's id or not at all (memberPageId).
                if kind == "budget", let member = info["member"] as? String, memberPageId(memberPagePrefix + member) != nil {
                    return open(member: member)
                }
                // A POOL XEN ORCHESTRA NO LONGER SHOWS, or one it shows again,
                // and the same for its storage. Reconnect on a lost one opens
                // the reconnect for it, starting from the machine that noticed
                // (`hostId`), and Face ID is the next thing on screen; a tap
                // on any of them opens the pool's page.
                if NotificationAnswers.opensPool(kind), !address.isEmpty {
                    if NotificationAnswers.offersReconnect(kind), action == NotificationAnswers.reconnectAction {
                        return open(reconnect: address, via: host, storage: NotificationAnswers.forStorage(kind))
                    }
                    return open(pool: address)
                }
                // THE MACHINE'S SENTENCE IS `text`, kept by the extension
                // when it worded the alert itself (NotificationService,
                // SetupNoticeWords); the body where no extension ran, which
                // is the sentence as the coordinator sent it.
                if kind == "xosetup", !content.body.isEmpty {
                    open(setup: SetupResult(title: content.title, text: info["text"] as? String ?? content.body,
                                            state: info["state"] as? String ?? "", host: host))
                } else if event.hasPrefix("host.") || kind == "xosetup", !host.isEmpty { open(host: host) } else { open(name) }
            }
        }
    }

    /// Send it, and say so either way.
    ///
    /// NOT THROUGH THE OUTBOX, which is the one place this path deliberately
    /// differs from the same answer given inside the app. `Outbox` holds a
    /// command for twelve hours so a lift or a tunnel does not lose it — right
    /// for `start` and `stop`, wrong for this: an answer queued from a lock
    /// screen and delivered hours later is the exact thing the hour above
    /// exists to prevent, and it would arrive with nobody watching.
    ///
    /// So it is sent now or not at all, and a failure is a sentence rather than
    /// a queue entry. The session opens either way, because whatever happened
    /// the next thing anybody wants is to see the question.
    @MainActor
    private func send(answer option: Int, to name: String, promptId: String, host: String?) async {
        // `self.settings` is set when the UI registers for push, and a lock
        // screen can reach this before any UI has run — a cold launch straight
        // into an action. Settings reads from UserDefaults, so building one
        // here is the same object rather than a second source of truth, and
        // without this the button silently did nothing on exactly the launch it
        // was designed for.
        let settings = self.settings ?? Settings()
        guard settings.configured else { return open(name) }
        do {
            let reply = try await Fleet(settings: settings).answer(name, option: option, promptId: promptId, host: host)
            // THE HOST GETS THE LAST WORD. `promptId` is checked against the
            // live pane there, so a refusal here is a question that moved on in
            // the seconds this took — which is exactly the case the id exists
            // for, and exactly the case somebody must be told about rather than
            // left to assume.
            if reply.ok == false {
                LocalNotice.post(title: name, body: reply.text ?? "That answer was not accepted.")
                open(name)
            }
        } catch {
            LocalNotice.post(
                title: name,
                body: "Answer not sent. Could not reach your fleet."
            )
            open(name)
        }
    }

    @MainActor
    private func open(_ name: String?) {
        NotificationCenter.default.post(
            name: .notificationOpened,
            object: nil,
            userInfo: name.map { ["name": $0] } ?? [:]
        )
    }

    /// The same, for a notification about a machine: FleetApp opens the
    /// Machines tab on that machine's page.
    @MainActor
    private func open(host: String) {
        NotificationCenter.default.post(name: .notificationOpened, object: nil, userInfo: ["host": host])
    }

    /// And for a pool's own machine asking to join: FleetApp opens Machines.
    @MainActor
    private func openMachines() {
        NotificationCenter.default.post(name: .notificationOpened, object: nil, userInfo: ["machines": true])
    }

    /// And for a manager's change to this person's vault: FleetApp opens You
    /// on Credentials.
    @MainActor
    private func openCredentials() {
        NotificationCenter.default.post(name: .notificationOpened, object: nil, userInfo: ["you": "credentials"])
    }

    /// And for a task waiting on a person to choose its member: FleetApp
    /// opens You on that task's page.
    @MainActor
    private func open(task id: String) {
        NotificationCenter.default.post(name: .notificationOpened, object: nil, userInfo: ["you": taskPagePrefix + id])
    }

    /// And for a start that waits on a person, or an ask that was answered:
    /// FleetApp opens You on Approvals.
    @MainActor
    private func openApprovals() {
        NotificationCenter.default.post(name: .notificationOpened, object: nil, userInfo: ["you": approvalsPage])
    }

    /// And for a member near or past its budget: FleetApp opens You on that
    /// member's page.
    @MainActor
    private func open(member id: String) {
        NotificationCenter.default.post(name: .notificationOpened, object: nil, userInfo: ["you": memberPagePrefix + id])
    }

    /// And for a pool: FleetApp opens Machines on that pool's page.
    @MainActor
    private func open(pool address: String) {
        NotificationCenter.default.post(name: .notificationOpened, object: nil, userInfo: ["pool": PoolAsk(address: address)])
    }

    /// And for Reconnect on a pool Xen Orchestra lost: FleetApp opens Machines
    /// on the reconnect for it, from the machine named first when there is one.
    @MainActor
    private func open(reconnect address: String, via host: String, storage: Bool) {
        let ask = PoolAsk(address: address, reconnect: true, via: host.isEmpty ? nil : host, storage: storage)
        NotificationCenter.default.post(name: .notificationOpened, object: nil, userInfo: ["pool": ask])
    }

    /// And for a setup's end: FleetApp shows how it ended (SetupResultView).
    @MainActor
    private func open(setup: SetupResult) {
        NotificationCenter.default.post(name: .notificationOpened, object: nil, userInfo: ["setup": setup])
    }
}
