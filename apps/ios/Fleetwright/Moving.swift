import CryptoKit
import Foundation
import UIKit
import SwiftUI

/// A FLEET THAT MOVED TO AN ADDRESS OF ITS OWN, as this phone follows it and
/// as an admin moves its machines (docs/tenancy.md, "Moving to fltwrt.com").
/// Moving.kt is the same on Android, in the same sentences
/// (test/helpers/moving-words.js).
///
/// FOLLOWING. On the fleet's old address, after the move, `GET /api/me`
/// carries `moved`: the move the fleet's minter signed. The phone takes it
/// only when every check holds, and otherwise keeps its address and says it
/// the answer is unknown (C-5):
///
///   - `to` is one label under fltwrt.com, as the minter signs it;
///   - `from` is the address this phone uses now;
///   - now is inside the move's window;
///   - the fleet is the one `/api/me` names;
///   - the minter key the new address serves at
///     `/.well-known/fleetwright-minter` is the one the old address serves,
///     because the phone pinned no minter key of its own;
///   - and the signature holds under that key, over the bytes
///     src/fleet/protocol/relocate.js builds.
///
/// Then the stored address is rewritten and nothing else is: the credential
/// is kept under one fixed key (Settings), the same object answers at both
/// addresses, the fleet this phone signs for is carried to the new address
/// (SigningFleet.carry), held commands go wherever the address is when they
/// are sent (Outbox keeps no address), and the address saved before the demo
/// is left as it was. One notice says so.
enum Moving {
    // MARK: - words, the same on Android

    static let cannotTell = "Whether this fleet moved is unknown: the move could not be checked, so this phone kept the address above."
    static let noticeTitle = "Fleet address"
    static func noticeBody(_ host: String) -> String { "Your fleet's address is now \(host)." }
    static let sectionTitle = "Fleet address"
    static func here(to: String, from: String, until: String) -> String {
        "This fleet is at \(to). \(from) answers for it until \(until)."
    }
    static let stillOld = "Still on the old address"
    static func lastUsed(_ relative: String) -> String { "Last used the old address \(relative)" }
    static let notSeen = "Not seen since the move"
    static let moveButton = "Move"
    static func speaks(_ version: Int?) -> String {
        if let version { return "Speaks protocol \(version). Change it on the machine:" }
        return "Has not said which protocol it speaks. Change it on the machine:"
    }
    static let copy = "Copy"
    static let allSeen = "Everything has been seen at the new address."
    static let failed = "What still uses the old address is unknown."
    static let tryAgain = "Try again"
    static let moving = "Asking it to move…"
    static func answered(_ status: Int) -> String { "The request came back with status \(status)." }
    static func copyFor(_ host: String) -> String { "Copy the command for \(host)" }

    // MARK: - the checks

    /// Where a fleet moves to: one label under fltwrt.com (relocate.js MOVE_TO_RE).
    static let toPattern = "^https://[a-z][a-z0-9-]*[a-z0-9]\\.fltwrt\\.com$"

    /// The move as `/api/me` carries it.
    struct Offer {
        let move: [String: Any]
        let signature: String
        let retiresAt: Double?
    }

    /// The new address when every check holds, nil otherwise. Pure, so
    /// MoveVerifyTests can hold it to test/fixtures/parity/relocate-move.json.
    static func verified(move: [String: Any], signature: String, storedURL: String, fleetId: String?,
                         keyHere: Fleet.Host.PublicKey?, keyThere: Fleet.Host.PublicKey?, now: Date) -> String? {
        guard (move["v"] as? NSNumber)?.intValue == 1,
              let fleet = move["fleet"] as? String, SigningFleet.isFleetId(fleet), fleet == fleetId,
              let from = move["from"] as? String, let to = move["to"] as? String,
              to.range(of: toPattern, options: .regularExpression) != nil,
              tidy(from) == tidy(storedURL),
              let notBefore = (move["notBefore"] as? NSNumber)?.int64Value,
              let notAfter = (move["notAfter"] as? NSNumber)?.int64Value
        else { return nil }
        let nowMs = Int64((now.timeIntervalSince1970 * 1000).rounded())
        guard nowMs >= notBefore, nowMs <= notAfter,
              let keyHere, let keyThere, keyHere.x == keyThere.x, keyHere.y == keyThere.y
        else { return nil }
        let payload: [String: Any] = ["v": 1, "fleet": fleet, "from": from, "to": to, "notBefore": Int(notBefore), "notAfter": Int(notAfter)]
        guard XOSetupKey.holds(IntentSigning.signingInput("relocate", payload), sig: signature, hostKey: keyThere) else { return nil }
        return to
    }

    private static func tidy(_ url: String) -> String {
        var t = url.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        while t.hasSuffix("/") { t.removeLast() }
        return t
    }

    /// The minter's signing key `origin` serves, or nil when nothing there
    /// answers with one. Asked of the address itself, with no credential.
    static func signingKey(at origin: String) async -> Fleet.Host.PublicKey? {
        guard let url = URL(string: origin + "/.well-known/fleetwright-minter"), url.scheme?.lowercased() == "https" else { return nil }
        var request = URLRequest(url: url)
        request.timeoutInterval = 20
        let data: Data
        do {
            let (body, response) = try await URLSession.shared.data(for: request)
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { return nil }
            data = body
        } catch {
            return nil
        }
        struct Reply: Codable { let signing: Fleet.Host.PublicKey? }
        return (try? JSONDecoder().decode(Reply.self, from: data))?.signing
    }

    /// A follow under way. Launch and coming back to the front can both ask
    /// at once, and the second would find the address already moved by the
    /// first; one at a time, and the second has nothing to do.
    @MainActor private static var following = false

    /// Ask the fleet whether it moved, and follow it if it did and every
    /// check holds. Nothing changes when it has not moved; when it says it
    /// has and a check fails or cannot be made, the address stays and You
    /// says whether it moved is unknown.
    @MainActor
    static func follow(settings: Settings) async {
        guard !following, settings.configured, !Demo.isActive(settings.coordinatorURL) else { return }
        following = true
        defer { following = false }
        let here = settings.coordinatorURL
        guard let asked = try? await Fleet(settings: settings).movedOffer() else { return }
        let fleetId = asked.fleetId
        guard let offer = asked.offer else {
            settings.moveDoubt = false
            return
        }
        let to = offer.move["to"] as? String ?? ""
        async let keyHere = signingKey(at: here)
        async let keyThere = signingKey(at: to)
        let (h, t) = await (keyHere, keyThere)
        // THE ADDRESS CHANGED WHILE THIS ASKED: signed out, typed anew, or
        // already moved. Nothing here is about the address in use now, so
        // nothing is said about it either (C-5).
        guard settings.coordinatorURL == here else { return }
        guard let moved = verified(move: offer.move, signature: offer.signature, storedURL: here, fleetId: fleetId,
                                   keyHere: h, keyThere: t, now: Date())
        else {
            settings.moveDoubt = true
            return
        }
        SigningFleet.carry(from: here, to: moved)
        settings.coordinatorURL = moved
        settings.moveDoubt = false
        let host = URL(string: moved)?.host ?? moved
        LocalNotice.post(title: noticeTitle, body: noticeBody(host), id: "fleet-moved-\(host)")
    }

    /// `d MMMM yyyy`, in UTC and in English, as Android writes it.
    static func day(_ ms: Double) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "d MMMM yyyy"
        return f.string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    /// An address without its scheme, as a person reads it.
    static func host(_ url: String?) -> String {
        guard let url else { return "" }
        return URL(string: url)?.host ?? url
    }
}

/// WHAT STILL USES THE OLD ADDRESS, under You, for an admin, drawn only once
/// GET /api/moving says the fleet moved (C-2). A machine that speaks 28 is
/// moved from here with a signed `relocate`; an older one gets the line that
/// changes it on the machine. Never "fine" for something not seen at all.
struct FleetAddressSection: View {
    let settings: Settings
    let reply: Fleet.MovingReply
    /// Ask again after a machine was moved.
    let reload: () async -> Void

    @State private var asking: Set<String> = []
    @State private var said: [String: String] = [:]

    var body: some View {
        Section {
            Text(Moving.here(to: Moving.host(reply.to), from: Moving.host(reply.from), until: reply.retiresAt.map(Moving.day) ?? ""))
                .fleetType(.label)
                .foregroundStyle(Design.Palette.ink)
            let hosts = reply.hosts ?? []
            let devices = reply.devices ?? []
            let mcp = reply.mcp ?? []
            if hosts.isEmpty && devices.isEmpty && mcp.isEmpty {
                Text(Moving.allSeen).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
            } else {
                Text(Moving.stillOld).fleetType(.bodyStrong).foregroundStyle(Design.Palette.ink)
                ForEach(hosts) { h in hostRow(h) }
                ForEach(devices) { d in clientRow(d) }
                ForEach(mcp) { c in clientRow(c) }
            }
        } header: {
            SectionHead(Moving.sectionTitle)
        }
    }

    private func seen(_ lastLegacyAt: Double?) -> String {
        lastLegacyAt.map { Moving.lastUsed(relativeTime($0)) } ?? Moving.notSeen
    }

    @ViewBuilder private func hostRow(_ h: Fleet.MovingHost) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            HStack {
                VStack(alignment: .leading, spacing: Design.Space.hair) {
                    Text(h.hostId).foregroundStyle(Design.Palette.ink)
                    Text(seen(h.lastLegacyAt)).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
                Spacer(minLength: Design.Space.insideTight)
                // ONLY WHERE THE MOVE EXISTS: a machine at 28 or above that
                // is connected (C-2). Older ones are moved by hand, below.
                if h.canMove == true {
                    Button(Moving.moveButton) { Task { await move(h.hostId) } }
                        .buttonStyle(.fleetQuiet)
                        .frame(minHeight: 44)
                        .disabled(asking.contains(h.hostId))
                }
            }
            if asking.contains(h.hostId) {
                Text(Moving.moving).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
            } else if let line = said[h.hostId] {
                Text(line).fleetType(.label).foregroundStyle(Design.Palette.inkDim).textSelection(.enabled)
            }
            if let edit = h.handEdit {
                Text(Moving.speaks(h.protocolVersion)).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                HStack {
                    Text(edit)
                        .fleetType(.labelMono)
                        .foregroundStyle(Design.Palette.ink)
                        .textSelection(.enabled)
                    Spacer(minLength: Design.Space.insideTight)
                    Button(Moving.copy) { UIPasteboard.general.string = edit }
                        .buttonStyle(.fleetQuiet)
                        .frame(minHeight: 44)
                        .accessibilityLabel(Moving.copyFor(h.hostId))
                }
            }
        }
        .animation(Design.Motion.change, value: asking)
    }

    @ViewBuilder private func clientRow(_ c: Fleet.MovingClient) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            Text(c.name ?? c.id).foregroundStyle(Design.Palette.ink)
            if let email = c.email, !email.isEmpty {
                Text(email).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
            }
            Text(seen(c.lastLegacyAt)).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
        }
    }

    /// A signed `relocate` for one machine, and what it answered.
    @MainActor
    private func move(_ hostId: String) async {
        asking.insert(hostId)
        defer { asking.remove(hostId) }
        do {
            let reply = try await Fleet(settings: settings).relocate(host: hostId)
            said[hostId] = reply.text ?? ""
            if reply.ok != false { await reload() }
        } catch {
            said[hostId] = error.localizedDescription
        }
    }
}
