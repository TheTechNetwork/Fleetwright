import Foundation
import Network

/// A coordinator on this simulator's loopback, for the UI tests: the app is
/// pointed at it and asks it what it asks the real one, over HTTP, and it
/// answers with the JSON the real one sends (the shapes Fleet.swift decodes
/// and the parity tests hold). `/api/hosts` is one machine that limits its
/// sessions and speaks protocol 31; `list` is two sessions on it; every other
/// request gets an empty answer, which the app reads as nothing said.
///
/// Loopback only: the listener takes nothing from any other address, and
/// 127.0.0.1 is the one address iOS lets an app reach over plain HTTP
/// (NSAllowsLocalNetworking in project.yml) and Fleet.swift lets a
/// credential go to (`isLocal`).
final class FakeCoordinator {
    static let machine = "deb132"
    static let session = "s1"
    static let title = "Fix the login page"
    static let other = "Tidy the docs"
    /// Refused by name on 443, and long enough not to fit a line at the largest text.
    static let long = "objects.githubusercontent.com"
    /// Refused the same way, with a name that fits anywhere.
    static let short = "go.dev"
    static let plain = "deb.debian.org"
    /// Allowed from a phone for this person's sessions.
    static let mine = "registry.npmjs.org"
    /// Allowed from a phone for everyone on the machine.
    static let everyone = "pypi.org"

    private let listener: NWListener
    private let queue = DispatchQueue(label: "fake-coordinator")
    private(set) var port: UInt16 = 0
    var url: String { "http://127.0.0.1:\(port)" }

    /// On `port`, or on any free one when it is 0.
    init(port: UInt16 = 0) throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: port) ?? .any)
        params.allowLocalEndpointReuse = true
        listener = try NWListener(using: params)
    }

    func start() throws {
        final class Outcome: @unchecked Sendable { var failed: NWError? }
        let ready = DispatchSemaphore(value: 0)
        let outcome = Outcome()
        listener.stateUpdateHandler = { state in
            switch state {
            case .ready: ready.signal()
            case let .failed(error): outcome.failed = error; ready.signal()
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] connection in self?.serve(connection) }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 10) == .success, outcome.failed == nil, let bound = listener.port else {
            throw outcome.failed ?? NWError.posix(.ETIMEDOUT)
        }
        port = bound.rawValue
    }

    func stop() { listener.cancel() }

    private func serve(_ connection: NWConnection) {
        connection.start(queue: queue)
        read(connection, Data())
    }

    /// Until the headers and as much body as they promise have arrived.
    private func read(_ connection: NWConnection, _ received: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1 << 16) { [weak self] data, _, done, error in
            guard let self else { return }
            var buffer = received
            if let data { buffer.append(data) }
            if let request = Request(buffer) {
                self.answer(connection, request)
            } else if done || error != nil {
                connection.cancel()
            } else {
                self.read(connection, buffer)
            }
        }
    }

    /// What it was asked, in order, for a failure to say.
    private(set) var asked: [String] = []

    private func answer(_ connection: NWConnection, _ request: Request) {
        asked.append(request.path)
        let body: Any
        switch request.path {
        case "/api/hosts": body = Self.hosts
        case "/api/intent":
            let verb = (try? JSONSerialization.jsonObject(with: request.body) as? [String: Any])?["verb"] as? String
            body = verb == "list" ? Self.list : ["ok": true, "text": ""]
        default: body = [String: Any]()
        }
        let json = (try? JSONSerialization.data(withJSONObject: body)) ?? Data("{}".utf8)
        var reply = Data("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: \(json.count)\r\nConnection: close\r\n\r\n".utf8)
        reply.append(json)
        connection.send(content: reply, completion: .contentProcessed { _ in connection.cancel() })
    }

    private struct Request {
        let path: String
        let body: Data

        /// Nil until the whole request is in.
        init?(_ data: Data) {
            guard let end = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
            let head = String(decoding: data[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
            let parts = head.first?.split(separator: " ") ?? []
            guard parts.count >= 2 else { return nil }
            let length = head.dropFirst()
                .first { $0.lowercased().hasPrefix("content-length:") }
                .flatMap { Int($0.split(separator: ":", maxSplits: 1)[1].trimmingCharacters(in: .whitespaces)) } ?? 0
            let body = data[end.upperBound...]
            guard body.count >= length else { return nil }
            path = String(String(parts[1]).split(separator: "?").first ?? "")
            self.body = Data(body.prefix(length))
        }
    }

    // MARK: - what the fleet says

    private static let now = Date().timeIntervalSince1970 * 1000
    private static let minute = 60_000.0

    private static func blocked(_ host: String, kind: String = "connect", port: Int = 443) -> [String: Any] {
        ["host": host, "port": port, "kind": kind,
         "first": now - 30 * minute, "last": now - 2 * minute, "lastRefused": now - 2 * minute,
         "n": 0, "refused": 3, "why": "unlisted", "sessions": [session]]
    }

    static let list: [String: Any] = [
        "ok": true, "text": "",
        "sessions": [
            ["name": session, "title": title, "status": "running", "hostId": machine, "startedAt": now - 60 * minute] as [String: Any],
            // And another on the same machine, so opening "a" session is not enough.
            ["name": "s2", "title": other, "status": "running", "hostId": machine, "startedAt": now - 30 * minute] as [String: Any],
        ],
    ]

    static let hosts: [String: Any] = [
        "hosts": [[
            "hostId": machine, "state": "healthy", "administers": true,
            "health": [
                "protocol": 31,
                "egress": "allowlist",
                "egressSeen": [
                    "recording": true, "readAt": now - minute,
                    "people": [[
                        "owner": "person.me", "you": true,
                        "sites": [
                            blocked(long), blocked(short), blocked(plain, kind: "http", port: 80),
                            ["host": mine, "port": 443, "kind": "connect",
                             "first": now - 20 * minute, "last": now - minute,
                             "n": 5, "refused": 1, "lastRefused": now - 10 * minute,
                             "allowedBy": "me", "sessions": [session]] as [String: Any],
                        ],
                    ] as [String: Any]],
                ] as [String: Any],
                "egressAllowed": [
                    "machine": ["https": [everyone], "http": [String]()],
                    "people": [["owner": "person.me", "you": true, "https": [mine], "http": [String]()] as [String: Any]],
                ] as [String: Any],
            ] as [String: Any],
        ] as [String: Any]],
    ]
}
