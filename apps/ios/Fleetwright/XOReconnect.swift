import Foundation

/// Reconnecting a pool's servers in Xen Orchestra, when Xen Orchestra answers
/// and shows none of the pool, or no longer shows part of it. The words and
/// the opening half of the reconnect screen (AddHypervisorView, reconnect
/// mode), kept apart from it so XOReconnectTests can run them.
///
/// WHY THE PHONE AND NOT THE FLEET. `server.getAll`, `server.enable` and
/// `server.disable` are Xen Orchestra's admin calls, and the only admin
/// sign-in there is lives on this phone (XOSaved), behind Face ID. So the
/// fleet notices, pushes, and the person's tap opens the kept sign-in and
/// seals it to one job on one machine, exactly the way a policy change does:
/// the same `begin`, the same key check, the same seal under a binding of
/// its own (`refusal`), saying `purpose: reconnect` inside it. The machine reconnects only the servers
/// that are not connected, leaves any a person turned off as they are,
/// changes nothing else, and keeps nothing afterwards.
///
/// WHAT COMES BACK IS SEALED TO THIS PHONE. Which server is which, and at
/// what address, is not the coordinator's to read, so the machine seals the
/// per-server outcome to a key this phone sent inside the sign-in, under a
/// binding of its own (Seal.xosetupReconnectAAD), and the coordinator's own
/// progress says only counts. The key lives in the screen's memory: nothing
/// comes back to a reconnect once its screen is gone.
///
/// AND THEN ITS STORAGE. Asked for: "watchdog for hosts followed by srs",
/// with a Reconnect button on the storage's page. A machine whose `begin`
/// lists `reconnect-storage` goes on, once the servers are back, to plug in
/// each storage connection that is unplugged on a running host, one at a
/// time, and seals back what it did to each by name: the storage, the host,
/// and plugged, failed, or left and why. Never an id, and never anything of
/// the connection's own configuration, which can hold a secret.
enum XOReconnect {
    /// What the machine sealed back, as `{ v, servers, pools, storage }`.
    struct Outcome: Decodable, Equatable {
        let v: Int
        let servers: [Server]
        /// What the admin session sees at the end. Nil is a machine that did
        /// not say, which is said as that and never as "no pools" (C-5).
        let pools: [Pool]?
        /// What was done to each storage connection that was unplugged. Nil
        /// is a machine that did not say; empty is one that found none.
        let storage: [Storage]?

        struct Server: Decodable, Equatable {
            let label: String?
            let host: String?
            /// `connected`, `connecting` or `disconnected`, before and after.
            let before: String?
            let enabled: Bool?
            let after: String?
            /// `left`, `enabled`, `cycled`, `skipped-disabled` or `failed`.
            let action: String
            let error: String?
        }

        struct Pool: Decodable, Equatable {
            let id: String
            let name: String?
        }

        /// One storage connection: the storage's name and the host's, by
        /// name only.
        struct Storage: Decodable, Equatable {
            let sr: String?
            let host: String?
            /// `plugged`, `failed`, `left-host-down` or `left-maintenance`.
            let action: String?
            let error: String?
        }
    }

    /// The sealed outcome, opened with the key this phone sent and held to
    /// its version, or nil when it does not open or is not one.
    static func open(_ sealed: String, job: String, address: String, key: Seal.OneUseKey) -> Outcome? {
        let parts = sealed.split(separator: ".").map(String.init)
        guard parts.count == 3,
              let object = try? Seal.open(key, aad: Seal.xosetupReconnectAAD(job: job, address: address),
                                          sealed: ["epk": parts[0], "iv": parts[1], "ct": parts[2]]),
              let data = try? JSONSerialization.data(withJSONObject: object)
        else { return nil }
        return decode(data)
    }

    static func decode(_ data: Data) -> Outcome? {
        guard let outcome = try? JSONDecoder().decode(Outcome.self, from: data), outcome.v == 1 else { return nil }
        return outcome
    }

    /// Why that machine is not sent a reconnect's sign-in, from what its
    /// `begin` says it can be, or nil when it may be sent one.
    ///
    /// A MACHINE THAT LISTS `reconnect` BUT NOT `reconnect-signin` IS STILL
    /// REFUSED. `can` is not signed, so a relay can add `reconnect` to a
    /// machine too old to know it, and that machine would open a sign-in
    /// sealed under the setup's binding and run a whole setup with it. One
    /// that really lists `reconnect` alone cannot be told apart from that,
    /// so the sign-in goes under a binding of its own
    /// (Seal.xosetupReconnectSigninAAD), only to a machine that lists
    /// `reconnect-signin`; a relay that adds that too only gets an old
    /// machine a seal it cannot open.
    static func refusal(can: [String], machine: String) -> String? {
        if !can.contains("reconnect") {
            return "\(machine) needs an update to reconnect servers. Nothing was sent."
        }
        if !can.contains("reconnect-signin") {
            return "\(machine) needs an update to take the sign-in. Nothing was sent."
        }
        return nil
    }

    /// Why that machine is not sent a reconnect's sign-in when the reconnect
    /// was asked for from a storage's page, or nil. A machine that cannot
    /// plug storage in would reconnect the servers and stop there, and the
    /// person who tapped Reconnect its storage would be told the pools are
    /// back with the storage still out; so it is asked before anything is
    /// sealed, and the person can update it or pick another.
    static func storageRefusal(can: [String], machine: String) -> String? {
        can.contains("reconnect-storage") ? nil : "\(machine) can reconnect servers but not storage yet. Update it, or choose another."
    }

    /// A server's name as Xen Orchestra lists it: its label, else its
    /// address, else that it has neither.
    static func title(_ s: Outcome.Server) -> String {
        if let label = s.label?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty { return label }
        if let host = s.host?.trimmingCharacters(in: .whitespacesAndNewlines), !host.isEmpty { return host }
        return "A server with no name"
    }

    /// Its address, under the name, when the name is not already the address.
    static func address(_ s: Outcome.Server) -> String? {
        guard let host = s.host?.trimmingCharacters(in: .whitespacesAndNewlines), !host.isEmpty, host != title(s) else { return nil }
        return host
    }

    /// What was done to it and how it is now, in one or two sentences.
    static func line(_ s: Outcome.Server) -> String {
        switch s.action {
        case "left":
            return "Connected already, so it was left as it was."
        case "enabled":
            return "It was disconnected, so it was connected again. \(now(s.after))"
        case "cycled":
            let stuck = s.before == "connecting" ? "It was stuck connecting" : "It was connected with an error"
            return "\(stuck), so it was disconnected and connected again. \(now(s.after))"
        case "skipped-disabled":
            return "It is turned off in Xen Orchestra, so it was left off. Only a person turns a server back on."
        case "failed":
            let why = s.error?.trimmingCharacters(in: .whitespacesAndNewlines)
            return "It did not reconnect: \(why.flatMap { $0.isEmpty ? nil : $0 } ?? "Xen Orchestra did not say why")."
        default:
            // A word a newer machine knows and this build does not: what it
            // is now is still known, so that much is said.
            return now(s.after)
        }
    }

    /// The one row that went wrong, which is the one that spends a tone.
    static func failed(_ s: Outcome.Server) -> Bool { s.action == "failed" }

    /// How it is after, as the machine last read it. Cannot tell is said as
    /// that, never rounded to connected (C-5).
    static func now(_ after: String?) -> String {
        switch after {
        case "connected": return "It is connected now."
        case "connecting": return "It is still connecting."
        case "disconnected": return "It is disconnected now."
        default: return "Xen Orchestra did not say how it is now."
        }
    }

    /// A pool's name, or the start of its id when Xen Orchestra gave it none:
    /// the same words a kept record uses (XOSetupHandoff.poolNames).
    static func poolName(_ p: Outcome.Pool) -> String {
        let name = p.name?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? "Unnamed pool \(String(p.id.prefix(8)))" : name
    }

    /// A storage connection's row: the storage's name, else that it has none.
    static func storageTitle(_ s: Outcome.Storage) -> String {
        let name = s.sr?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return name.isEmpty ? "Storage with no name" : name
    }

    /// The host it joins, under the name, when the machine named one.
    static func storageHost(_ s: Outcome.Storage) -> String? {
        guard let host = s.host?.trimmingCharacters(in: .whitespacesAndNewlines), !host.isEmpty else { return nil }
        return "On \(host)"
    }

    /// What was done to it, in one sentence.
    static func storageLine(_ s: Outcome.Storage) -> String {
        switch s.action {
        case "plugged"?:
            return "Plugged in again."
        case "failed"?:
            let why = s.error?.trimmingCharacters(in: .whitespacesAndNewlines)
            return "Could not be plugged in: \(why.flatMap { $0.isEmpty ? nil : $0 } ?? "Xen Orchestra did not say why")."
        case "left-host-down"?:
            return "Left: its host is down."
        case "left-maintenance"?:
            return "Left: storage in maintenance mode."
        default:
            // A word a newer machine knows and this build does not. What was
            // done is not guessed at (C-5).
            return "The machine said what it did in a word this app does not know yet."
        }
    }

    /// The one row that went wrong, which is the one that spends a tone.
    static func storageFailed(_ s: Outcome.Storage) -> Bool { s.action == "failed" }

    /// What is said about storage when there are no rows for it, or nil when
    /// there is nothing to say. A machine that cannot plug storage in is
    /// said as that, by name, because the screen promised storage too; one
    /// that did not say is said as that (C-5); and one that found nothing
    /// unplugged is said only to a person who came for the storage.
    static func storageNote(_ storage: [Outcome.Storage]?, machineCan: Bool, machine: String, asked: Bool) -> String? {
        guard machineCan else { return "\(machine) reconnected servers only: it needs an update to reconnect storage." }
        guard let storage else { return "The machine did not say what it did with storage." }
        return storage.isEmpty && asked ? "No storage was unplugged, so there was nothing to plug in." : nil
    }

    /// The pools the admin session sees at the end, as one sentence for an
    /// empty list and an unsaid one: neither is a list to draw.
    static func noPools(_ pools: [Outcome.Pool]?) -> String? {
        guard let pools else { return "The machine did not say which pools Xen Orchestra shows now." }
        return pools.isEmpty ? "Xen Orchestra shows no pools yet." : nil
    }
}
