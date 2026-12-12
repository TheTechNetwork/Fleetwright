import SwiftUI
import UIKit

/// A COPY OF THIS FLEET, for its admin to keep somewhere other than
/// Cloudflare (`GET /api/tenant/export`, src/fleet/coordinator/tenant-export.js).
///
/// WHY IT IS ON THE PHONE. The admin token is gone, so the only way to the
/// export is a signed-in admin's device credential, and the copy has to be
/// taken before the release that moves the fleet to being one tenant of
/// several. Nothing else asked for it, so without this a person would need a
/// terminal and a credential they cannot see.
///
/// WHAT IT KEEPS IS WHAT CAME. The reply is written to the file byte for
/// byte: the copy is the fleet's, and a phone that re-encoded it would be
/// keeping its own reading of it. It is checked first, so a reply that is not
/// a copy (a refusal, a proxy's error page) is never offered as one, and it is
/// written in one step into a folder of its own, so a write that fails leaves
/// nothing behind and a second copy replaces the first.
///
/// The same words as Android (test/helpers/fleet-export-words.js).
enum FleetExport {
    static let button = "Export a copy of this fleet"
    static let about = "Its people, machines and settings as one file, without credentials, to keep somewhere other than Cloudflare."
    static let working = "Taking a copy…"
    static let notAdmin = "Only an admin can take a copy of this fleet."
    static let notTaken = "The copy was not taken."
    static let notACopy = "The reply was not a copy of this fleet."

    /// What a reply comes to.
    enum Outcome: Equatable {
        /// A copy: how many rows it holds, how many it names as left out, and
        /// the fleet's short name when it has one.
        case taken(rows: Int, withheld: Int, slug: String?)
        /// Refused because this person is not an admin.
        case notAdmin
        /// Anything else, with the reason to show under "not taken".
        case failed(String)
    }

    /// What the row says, now.
    enum Said: Equatable {
        case working
        case taken(String)
        case refused
        case failed(String)
    }

    /// The file to share once it is written.
    struct File: Identifiable {
        let id = UUID()
        let url: URL
    }

    /// The reply read as a copy, or as why it is not one. A copy has `ok`,
    /// its rows as an object and what it left out as a list; a 403 is the
    /// one refusal that is about this person.
    static func outcome(status: Int, body: Data) -> Outcome {
        if status == 403 { return .notAdmin }
        guard let reply = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else {
            return .failed(notACopy)
        }
        guard (200..<300).contains(status),
              reply["ok"] as? Bool == true,
              let rows = reply["rows"] as? [String: Any],
              let withheld = reply["withheld"] as? [Any]
        else {
            if let text = reply["text"] as? String, !text.isEmpty { return .failed(text) }
            return .failed(notACopy)
        }
        let fleet = reply["fleet"] as? [String: Any]
        return .taken(rows: rows.count, withheld: withheld.count, slug: fleet?["slug"] as? String)
    }

    /// The sentence for a copy taken. Credentials are left out of every copy
    /// (tenant-export.js), and the rows it skipped are named inside it.
    static func taken(rows: Int, withheld: Int) -> String {
        let copied = "Copied \(count(rows)), with credentials left out."
        guard withheld > 0 else { return copied }
        return "\(copied) The copy names the \(count(withheld)) it skipped and why."
    }

    private static func count(_ n: Int) -> String { n == 1 ? "1 row" : "\(n) rows" }

    /// `fleetwright-<the fleet's short name, or "fleet">-<the UTC date>.json`.
    static func fileName(slug: String?, at date: Date) -> String {
        let allowed = Set("abcdefghijklmnopqrstuvwxyz0123456789-")
        let named = String((slug ?? "").lowercased().filter { allowed.contains($0) })
        let day = ISO8601DateFormatter()
        day.formatOptions = [.withFullDate]
        day.timeZone = TimeZone(identifier: "UTC")
        return "fleetwright-\(named.isEmpty ? "fleet" : named)-\(day.string(from: date)).json"
    }

    /// Where a copy waits to be shared: a folder of its own, emptied first.
    private static var folder: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("fleet-export", isDirectory: true)
    }

    /// The reply, unchanged, in one atomic write. On any failure the folder
    /// is removed, so no part of a copy is left on the phone.
    static func write(_ body: Data, named name: String) throws -> URL {
        discard()
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let url = folder.appendingPathComponent(name)
            try body.write(to: url, options: [.atomic, .completeFileProtection])
            return url
        } catch {
            discard()
            throw error
        }
    }

    /// Gone once it has been shared or the share was closed: the copy holds
    /// everybody's address, and the phone is not where it is meant to be kept.
    static func discard() {
        try? FileManager.default.removeItem(at: folder)
    }
}

/// The system share sheet for one file, so the copy can go to Files, Drive or
/// anywhere else the person keeps things. `done` runs when the sheet finishes,
/// whether or not anything was chosen.
struct ShareFile: UIViewControllerRepresentable {
    let url: URL
    let done: () -> Void

    func makeUIViewController(context: Context) -> UIActivityViewController {
        let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
        sheet.completionWithItemsHandler = { _, _, _, _ in done() }
        return sheet
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}
}
