import CryptoKit
import XCTest
import UserNotifications

@testable import Fleetwright

/// The decision a lock-screen button makes, run rather than read.
///
/// WHY THIS IS AN XCTest AND NOT A NODE GREP. `test/notification-answers.test.js`
/// holds the words on the buttons equal with the fleet's own, which is a
/// question about two files and is answerable by reading them. Whether a tap is
/// turned into the right digit, and whether an hour-old notification is refused,
/// are questions about a function — and the only thing that can answer those is
/// running it. The reassurance table made this argument first and this file is
/// the second instance of it.
final class NotificationAnswersTests: XCTestCase {

    private let sentAt = Date(timeIntervalSince1970: 1_700_000_000)
    private let words = NotificationAnswers.Shown(
        title: "cc-brave-otter on deb132",
        body: "Do you want to run npm install?",
        category: "fleet.prompt.permission"
    )

    /// What a sealed notification holds, as the coordinator seals one.
    private func payload(
        name: String? = "cc-brave-otter",
        promptId: String? = "deadbeef",
        answers: String? = "a:1,b:3",
        sentAt: String? = "1700000000000"
    ) -> [String: String] {
        var data: [String: String] = ["hostId": "deb132", "category": "fleet.prompt.permission"]
        if let name { data["name"] = name }
        if let promptId { data["promptId"] = promptId }
        if let answers { data["answers"] = answers }
        if let sentAt { data["sentAt"] = sentAt }
        return data
    }

    /// A press on a notification that opened to `sealed` in the words it was
    /// drawn in. The forged, replayed and keyless presses are the fixture's,
    /// below; these are about what a genuine one answers.
    private func press(_ action: String, _ sealed: [String: String], at now: Date) -> NotificationAnswers.Decision {
        NotificationAnswers.decide(
            actionIdentifier: action,
            shown: words,
            userInfo: [PushCrypto.keptAs: "envelope", "name": "cc-brave-otter"],
            keyOnRecord: true,
            open: { _ in PushCrypto.Opened(title: self.words.title, body: self.words.body, data: sealed) },
            now: now
        )
    }

    // MARK: - which digit a button types

    func testEachButtonTypesTheDigitTheHostResolved() {
        // NOT 1 AND 2. The permission dialog's "no" is the third option once
        // "don't ask me again" is dropped, which is exactly why the digit
        // travels with the notification instead of living in this app.
        XCTAssertEqual(
            press(NotificationAnswers.slotA, payload(), at: sentAt),
            .answer(name: "cc-brave-otter", option: 1, promptId: "deadbeef", hostId: "deb132")
        )
        XCTAssertEqual(
            press(NotificationAnswers.slotB, payload(), at: sentAt),
            .answer(name: "cc-brave-otter", option: 3, promptId: "deadbeef", hostId: "deb132")
        )
    }

    func testARenumberedDialogMovesTheDigitAndNotTheButton() {
        // The same button, a different pane. This app holds the words and
        // nothing else, so a CLI that inserts an option cannot make a button
        // mean something other than what it says.
        XCTAssertEqual(
            press(NotificationAnswers.slotA, payload(answers: "a:2,b:3"), at: sentAt),
            .answer(name: "cc-brave-otter", option: 2, promptId: "deadbeef", hostId: "deb132")
        )
    }

    func testTappingTheNotificationItselfStillJustOpensIt() {
        XCTAssertEqual(press(UNNotificationDefaultActionIdentifier, payload(), at: sentAt), .open(name: "cc-brave-otter"))
    }

    // MARK: - the hour

    func testAnAnswerIsOfferedForExactlyAsLongAsItWasDeliverable() {
        let onTheEdge = sentAt.addingTimeInterval(NotificationAnswers.window)
        XCTAssertEqual(
            press(NotificationAnswers.slotA, payload(), at: onTheEdge),
            .answer(name: "cc-brave-otter", option: 1, promptId: "deadbeef", hostId: "deb132")
        )

        let pastIt = sentAt.addingTimeInterval(NotificationAnswers.window + 1)
        XCTAssertEqual(press(NotificationAnswers.slotA, payload(), at: pastIt), .stale(name: "cc-brave-otter"))
    }

    func testAPayloadWithNoSentAtIsTreatedAsTooOld() {
        // ERRING TOWARDS REFUSING. A missing sentAt means a payload this app
        // does not understand, and the wrong side to be wrong on is the one
        // that types an approval into an unknown question.
        XCTAssertEqual(press(NotificationAnswers.slotA, payload(sentAt: nil), at: sentAt), .stale(name: "cc-brave-otter"))
    }

    // MARK: - a payload this app cannot act on opens rather than guesses

    func testAnythingMissingOpensTheSessionInsteadOfSendingSomething() {
        let cases: [(String, [String: String])] = [
            ("no session name", payload(name: nil)),
            ("no prompt id", payload(promptId: nil)),
            ("no answers", payload(answers: nil)),
            ("an unparseable pairing", payload(answers: "yes please")),
            ("a slot this button is not", payload(answers: "b:3")),
            ("an option the answer verb would refuse", payload(answers: "a:0,b:3")),
            ("an option outside one to nine", payload(answers: "a:42,b:3")),
        ]
        for (what, sealed) in cases {
            let decision = press(NotificationAnswers.slotA, sealed, at: sentAt)
            switch decision {
            case .open:
                continue
            default:
                XCTFail("\(what) produced \(decision) rather than opening the session")
            }
        }
    }

    // MARK: - only what this phone's key opened, in the words it says (G15)

    private struct Forgery: Decodable {
        struct Words: Decodable { let title: String; let body: String; let category: String }
        struct Verdict: Decodable {
            let verdict: String
            let name: String?
            let option: Int?
            let promptId: String?
            let hostId: String?
        }
        struct Press: Decodable {
            let name: String
            let keyOnRecord: Bool
            let shown: Words
            let userInfo: [String: String]
            let ios: Verdict
        }
        let keptAs: String
        let action: String
        let now: Double
        let cases: [Press]
    }

    private struct Recipient: Decodable {
        struct Key: Decodable { let d: String; let pushKey: String }
        let recipient: Key
    }

    private func parity<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
        let bundle = Bundle(for: Self.self)
        guard let url = bundle.url(forResource: name, withExtension: "json", subdirectory: "parity")
            ?? bundle.url(forResource: name, withExtension: "json")
        else {
            XCTFail("parity/\(name).json is not in the test bundle")
            throw CocoaError(.fileNoSuchFile)
        }
        return try JSONDecoder().decode(type, from: Data(contentsOf: url))
    }

    /// `test/fixtures/parity/push-forgery.json`: a forged push, a genuine
    /// envelope replayed under other words, a genuine one with other fields
    /// beside it, and a phone with no key on record. Opened with the key
    /// `push-envelope.json` writes down, which is what the envelope was
    /// sealed to; `test/push-forgery-parity.test.js` holds the file to the
    /// coordinator, and `NotificationAnswersTest.kt` holds Android to it.
    func testOnlyWhatThisPhonesKeyOpenedInTheWordsItSaysIsAnswered() throws {
        let f = try parity("push-forgery", as: Forgery.self)
        XCTAssertEqual(PushCrypto.keptAs, f.keptAs, "the extension keeps the envelope somewhere a press does not look")

        let r = try parity("push-envelope", as: Recipient.self).recipient
        var scalar = try XCTUnwrap(PushCrypto.unb64(r.d))
        if scalar.count < 32 { scalar = Data(repeating: 0, count: 32 - scalar.count) + scalar }
        let key = try P256.KeyAgreement.PrivateKey(rawRepresentation: scalar)
        let recipient = try XCTUnwrap(PushCrypto.unb64(r.pushKey))
        let now = Date(timeIntervalSince1970: f.now / 1000)

        XCTAssertEqual(f.cases.map(\.name), ["forged", "replayed", "genuine", "no key"])
        for c in f.cases {
            let decision = NotificationAnswers.decide(
                actionIdentifier: f.action,
                shown: NotificationAnswers.Shown(title: c.shown.title, body: c.shown.body, category: c.shown.category),
                userInfo: Dictionary(uniqueKeysWithValues: c.userInfo.map { (AnyHashable($0.key), $0.value as Any) }),
                keyOnRecord: c.keyOnRecord,
                open: { try? PushCrypto.open(privateKey: key, recipientPublic: recipient, envelope: $0) },
                now: now
            )
            switch (c.ios.verdict, decision) {
            case ("unverified", .unverified):
                continue
            case ("answer", let .answer(name, option, promptId, hostId)):
                XCTAssertEqual(name, c.ios.name, c.name)
                XCTAssertEqual(option, c.ios.option, c.name)
                XCTAssertEqual(promptId, c.ios.promptId, c.name)
                XCTAssertEqual(hostId, c.ios.hostId, c.name)
            default:
                XCTFail("\(c.name): expected \(c.ios.verdict), got \(decision)")
            }
        }
    }

    // MARK: - the buttons exist before the notification does

    func testEveryKindTheFleetCanAskAboutHasACategoryRegistered() {
        // iOS resolves a payload's category against what the app registered the
        // last time it ran, so a category learned on demand arrives after the
        // notification it was for. All three, at launch, or none of them work.
        let registered = NotificationAnswers.categories()
        // One per kind of question, and beside them the pool's Reconnect and
        // the holder's Let it in.
        XCTAssertEqual(registered.count, NotificationAnswers.titles.count + 2)

        for (kind, words) in NotificationAnswers.titles {
            guard let category = registered.first(where: {
                $0.identifier == "\(NotificationAnswers.categoryPrefix).\(kind)"
            }) else {
                XCTFail("no category registered for \(kind)")
                continue
            }
            XCTAssertEqual(category.actions.map(\.identifier), [NotificationAnswers.slotA, NotificationAnswers.slotB])
            XCTAssertEqual(category.actions.map(\.title), [words.a, words.b])
            // Answering from a locked phone lets a tool run on somebody's
            // machine. Both buttons ask for the phone to be unlocked first.
            for action in category.actions {
                XCTAssertTrue(
                    action.options.contains(.authenticationRequired),
                    "\(action.identifier) can be tapped on a locked phone"
                )
            }
        }
    }

    // MARK: - a pool Xen Orchestra lost

    func testALostPoolHasOneButtonThatOpensTheAppBehindAnUnlock() throws {
        // The coordinator sends `fleet.pool.reconnect` on a `pool-lost` push
        // to an admin. Reconnecting opens the admin sign-in behind Face ID,
        // which needs a screen, so the button opens the app; and it asks for
        // the phone to be unlocked before it does anything at all.
        let category = try XCTUnwrap(NotificationAnswers.categories().first { $0.identifier == "fleet.pool.reconnect" })
        XCTAssertEqual(category.actions.map(\.identifier), ["reconnect"])
        XCTAssertEqual(category.actions.map(\.title), ["Reconnect"])
        let options = try XCTUnwrap(category.actions.first).options
        XCTAssertTrue(options.contains(.foreground), "Reconnect would run without the screen Face ID needs")
        XCTAssertTrue(options.contains(.authenticationRequired), "Reconnect can be tapped on a locked phone")
        XCTAssertFalse(options.contains(.destructive), "Reconnect turns nothing off, and red would say it does")
    }

    func testLostStorageIsAnsweredAsALostPoolIs() {
        // `storage-lost` comes with the same category and the same Reconnect,
        // which opens the same reconnect; `storage-back`, like `pool-back`,
        // only opens the pool's page.
        for kind in ["pool-lost", "pool-back", "storage-lost", "storage-back"] {
            XCTAssertTrue(NotificationAnswers.opensPool(kind), kind)
        }
        XCTAssertTrue(NotificationAnswers.offersReconnect("pool-lost"))
        XCTAssertTrue(NotificationAnswers.offersReconnect("storage-lost"))
        XCTAssertFalse(NotificationAnswers.offersReconnect("pool-back"))
        XCTAssertFalse(NotificationAnswers.offersReconnect("storage-back"))
        for kind in ["xosetup", "holder-join", "storage", ""] {
            XCTAssertFalse(NotificationAnswers.opensPool(kind), kind)
            XCTAssertFalse(NotificationAnswers.offersReconnect(kind), kind)
        }
    }

    // MARK: - a pool's own machine asking to join

    func testAHolderAskingHasOneButtonThatOpensTheAppBehindAnUnlock() throws {
        // The coordinator sends `fleet.holder.join` on a `holder-join` push.
        // The phone that made the machine lets it in by itself when the push
        // wakes the app; the button is for a phone that keeps its secret
        // behind Face ID, which needs a screen, so it opens the app, and a
        // locked phone gets no further than the lock.
        let category = try XCTUnwrap(NotificationAnswers.categories().first { $0.identifier == NotificationAnswers.holderCategory })
        XCTAssertEqual(category.actions.map(\.identifier), [NotificationAnswers.letInAction])
        XCTAssertEqual(category.actions.map(\.title), [HolderJoin.letInWord])
        let options = try XCTUnwrap(category.actions.first).options
        XCTAssertTrue(options.contains(.foreground), "Let it in would run without the screen Face ID may need")
        XCTAssertTrue(options.contains(.authenticationRequired), "Let it in can be tapped on a locked phone")
        XCTAssertFalse(options.contains(.destructive), "Let it in turns nothing off, and red would say it does")
    }
}
