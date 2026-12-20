import XCTest
@testable import Fleetwright

/// What the message field decides for itself, before anything is sent
/// (SendWords): whether there is something to send, and what it says about
/// messages that wait. Everything else about a send is the machine's answer.
final class SendWordsTests: XCTestCase {
    /// Send is for words, and for no more of them than the protocol takes,
    /// counted in bytes as the terminal receives them.
    func testSendIsForWordsOfAtMostEightThousandBytes() {
        XCTAssertFalse(SendWords.sendable(""))
        XCTAssertFalse(SendWords.sendable("  \n\n "))
        XCTAssertTrue(SendWords.sendable("Rebase onto main first.\nThen run the tests."))
        XCTAssertTrue(SendWords.sendable(String(repeating: "a", count: 8000)))
        XCTAssertFalse(SendWords.sendable(String(repeating: "a", count: 8001)))
        // 4,001 letters of two bytes each are 8,002 bytes.
        XCTAssertFalse(SendWords.sendable(String(repeating: "é", count: 4001)))
        XCTAssertTrue(SendWords.sendable(String(repeating: "é", count: 4000)))
    }

    /// A count the machine did not send is not drawn as none waiting, and
    /// none waiting is not drawn at all.
    func testWaitingSaysNothingForNoneAndForNotKnown() {
        XCTAssertNil(SendWords.waiting(nil))
        XCTAssertNil(SendWords.waiting(0))
        XCTAssertEqual(SendWords.waiting(1), "1 message waiting to be typed")
        XCTAssertEqual(SendWords.waiting(3), "3 messages waiting to be typed")
    }

    /// The fleet's answer about a session decodes with or without the new
    /// fields, and a fleet that says nothing is not read as a yes.
    func testASessionFromAnOlderFleetMayNotBeSentAMessage() throws {
        let older = try JSONDecoder().decode(Fleet.Session.self, from: Data(#"{"name":"build","status":"running"}"#.utf8))
        XCTAssertNil(older.maySend)
        XCTAssertNil(older.queuedMessages)
        XCTAssertNil(older.interruptible)
        let now = try JSONDecoder().decode(Fleet.Session.self, from: Data(#"{"name":"build","status":"running","maySend":true,"queuedMessages":2,"interruptible":false}"#.utf8))
        XCTAssertEqual(now.maySend, true)
        XCTAssertEqual(now.queuedMessages, 2)
        XCTAssertEqual(now.interruptible, false)
    }
}
