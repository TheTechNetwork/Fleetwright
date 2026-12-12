import XCTest

@testable import Fleetwright

/// What a reply from `GET /api/tenant/export` comes to on the phone, and the
/// file a copy is kept in (FleetExport.swift).
///
/// WHAT IS PINNED: that a copy is counted from its rows and what it left out;
/// that a 403 is the admin sentence whatever its body; that a reply that is
/// not a copy (not JSON, a refusal in a sentence, JSON without rows) is never
/// treated as one, so nothing is written for it (C-5); that the file is named
/// for the fleet and the UTC day; and that what is written is the reply,
/// byte for byte. Where the button sits and who sees it is read by
/// test/fleet-export-ios-in-apps.test.js.
final class FleetExportTests: XCTestCase {

    private let copy = #"{"ok":true,"fleet":{"id":"aaaaaaaaaaaaaaaaaaaa","slug":"bbb","origin":"https://fleet.example"},"exportedAt":"2026-12-11T23:59:00.000Z","rows":{"clients":[{"email":"admin@example.com","admin":true}],"hostIds":[],"invites":[]},"withheld":[{"key":"spentTokens","why":"x"},{"key":"enrollment","why":"y"}]}"#

    func testACopyIsCountedFromItsRowsAndWhatItLeftOut() {
        XCTAssertEqual(FleetExport.outcome(status: 200, body: Data(copy.utf8)), .taken(rows: 3, withheld: 2, slug: "bbb"))
        XCTAssertEqual(
            FleetExport.taken(rows: 3, withheld: 2),
            "Copied 3 rows, with credentials left out. The copy names the 2 rows it skipped and why."
        )
        XCTAssertEqual(FleetExport.taken(rows: 1, withheld: 1), "Copied 1 row, with credentials left out. The copy names the 1 row it skipped and why.")
        XCTAssertEqual(FleetExport.taken(rows: 5, withheld: 0), "Copied 5 rows, with credentials left out.")
    }

    func testAFleetWithNoNameIsStillACopy() {
        let single = #"{"ok":true,"fleet":null,"rows":{},"withheld":[]}"#
        XCTAssertEqual(FleetExport.outcome(status: 200, body: Data(single.utf8)), .taken(rows: 0, withheld: 0, slug: nil))
    }

    func testOnlyAnAdminMayTakeOne() {
        let refused = #"{"ok":false,"error":{"code":"not_admin"},"text":"A copy of the whole fleet is for its admins to take."}"#
        XCTAssertEqual(FleetExport.outcome(status: 403, body: Data(refused.utf8)), .notAdmin)
        XCTAssertEqual(FleetExport.outcome(status: 403, body: Data("Forbidden".utf8)), .notAdmin)
    }

    func testWhatIsNotACopyIsNeverTakenAsOne() {
        XCTAssertEqual(FleetExport.outcome(status: 200, body: Data("<html>gateway</html>".utf8)), .failed(FleetExport.notACopy))
        XCTAssertEqual(FleetExport.outcome(status: 502, body: Data()), .failed(FleetExport.notACopy))
        XCTAssertEqual(FleetExport.outcome(status: 200, body: Data(#"{"ok":true}"#.utf8)), .failed(FleetExport.notACopy))
        XCTAssertEqual(FleetExport.outcome(status: 200, body: Data(#"[1,2]"#.utf8)), .failed(FleetExport.notACopy))
        // A refusal that says why keeps its sentence.
        XCTAssertEqual(
            FleetExport.outcome(status: 503, body: Data(#"{"ok":false,"text":"Not signed in yet."}"#.utf8)),
            .failed("Not signed in yet.")
        )
        // A body that has rows but says it is not ok is not a copy.
        let notOk = copy.replacingOccurrences(of: #""ok":true"#, with: #""ok":false"#)
        XCTAssertEqual(FleetExport.outcome(status: 200, body: Data(notOk.utf8)), .failed(FleetExport.notACopy))
    }

    func testTheFileIsNamedForTheFleetAndTheUTCDay() {
        // 23:30 on the 11th in UTC is already the 12th in much of the world.
        let late = Date(timeIntervalSince1970: 1_797_031_800)
        XCTAssertEqual(FleetExport.fileName(slug: "bbb", at: late), "fleetwright-bbb-2026-12-11.json")
        XCTAssertEqual(FleetExport.fileName(slug: nil, at: late), "fleetwright-fleet-2026-12-11.json")
        XCTAssertEqual(FleetExport.fileName(slug: "", at: late), "fleetwright-fleet-2026-12-11.json")
        XCTAssertEqual(FleetExport.fileName(slug: "../Eli Fleet", at: late), "fleetwright-elifleet-2026-12-11.json")
    }

    func testWhatIsWrittenIsTheReplyUnchanged() throws {
        let body = Data(copy.utf8)
        let url = try FleetExport.write(body, named: "fleetwright-bbb-2026-12-11.json")
        XCTAssertEqual(try Data(contentsOf: url), body)
        // A second copy replaces the first rather than sitting beside it.
        let again = try FleetExport.write(body, named: "fleetwright-bbb-2026-12-12.json")
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
        FleetExport.discard()
        XCTAssertFalse(FileManager.default.fileExists(atPath: again.path))
    }
}
