import XCTest

@testable import Fleetwright

/// Reconnecting a pool's servers (XOReconnect), run rather than read: what
/// the machine seals back opens only under its own binding, what each server
/// went through reads as what happened to it, and the pool's page offers the
/// reconnect only when what it loaded calls for one. The seal itself is held
/// to seal.js by SealTests; the binding's text by
/// test/xoreconnect-ios-in-apps.test.js.
final class XOReconnectTests: XCTestCase {

    private let job = "0123456789ab"
    private let address = "xo.lan"

    private func sealed(_ payload: [String: Any], to key: Seal.OneUseKey, aad: String) throws -> String {
        let box = try Seal.seal(to: key.publicKey, aad: aad, payload: payload)
        return "\(box["epk"] ?? "").\(box["iv"] ?? "").\(box["ct"] ?? "")"
    }

    private var payload: [String: Any] {
        [
            "v": 1,
            "servers": [
                ["label": "xcp1", "host": "192.168.1.10", "before": "connected", "enabled": true, "after": "connected", "action": "left"],
                ["label": "xcp2", "host": "192.168.1.11", "before": "disconnected", "enabled": true, "after": "connected", "action": "enabled"],
                ["label": "", "host": "192.168.1.12", "before": "disconnected", "enabled": false, "after": "disconnected", "action": "skipped-disabled"],
            ],
            "pools": [["id": "pool-1", "name": "Home"]],
        ]
    }

    // MARK: - what goes out

    func testTheSignInGoesUnderABindingASetupDoesNotOpen() throws {
        // The same string as xosetupReconnectSigninAad in src/fleet/seal.js.
        XCTAssertEqual(Seal.xosetupReconnectSigninAAD(job: "J", address: "A"), "fleetwright-xosetup-reconnect-signin/v1:J:A")
        // A machine too old to know reconnect opens only the setup's binding,
        // and the reconnect's sign-in does not open under it.
        let machine = Seal.newKey()
        let box = try Seal.seal(to: machine.publicKey, aad: Seal.xosetupReconnectSigninAAD(job: job, address: address),
                                payload: ["v": 1, "purpose": "reconnect"])
        XCTAssertThrowsError(try Seal.open(machine, aad: Seal.xosetupAAD(job: job, address: address), sealed: box))
        XCTAssertEqual(try Seal.open(machine, aad: Seal.xosetupReconnectSigninAAD(job: job, address: address), sealed: box)["purpose"] as? String,
                       "reconnect")
    }

    func testOnlyAMachineThatOpensThatBindingIsSentTheSignIn() {
        XCTAssertNil(XOReconnect.refusal(can: ["policy", "reconnect", "reconnect-signin"], machine: "deb132"))
        XCTAssertEqual(XOReconnect.refusal(can: ["policy"], machine: "deb132"),
                       "deb132 needs an update to reconnect servers. Nothing was sent.")
        // `reconnect` alone is what a relay can add to a machine too old to
        // know it, so it is not enough.
        XCTAssertEqual(XOReconnect.refusal(can: ["policy", "reconnect"], machine: "deb132"),
                       "deb132 needs an update to take the sign-in. Nothing was sent.")
        XCTAssertEqual(XOReconnect.refusal(can: ["reconnect-signin"], machine: "deb132"),
                       "deb132 needs an update to reconnect servers. Nothing was sent.")
    }

    // MARK: - what comes back

    func testTheOutcomeOpensUnderItsOwnJobAndAddress() throws {
        let key = Seal.newKey()
        let result = try sealed(payload, to: key, aad: Seal.xosetupReconnectAAD(job: job, address: address))
        let outcome = try XCTUnwrap(XOReconnect.open(result, job: job, address: address, key: key))
        XCTAssertEqual(outcome.servers.map(\.action), ["left", "enabled", "skipped-disabled"])
        XCTAssertEqual(outcome.pools?.map(XOReconnect.poolName), ["Home"])
    }

    func testASignInAnInventoryOrAnotherJobIsNotAnOutcome() throws {
        let key = Seal.newKey()
        for aad in [Seal.xosetupAAD(job: job, address: address),
                    Seal.xosetupInventoryAAD(job: job, address: address),
                    Seal.xosetupReconnectAAD(job: "ba9876543210", address: address),
                    Seal.xosetupReconnectAAD(job: job, address: "other.lan")] {
            XCTAssertNil(XOReconnect.open(try sealed(payload, to: key, aad: aad), job: job, address: address, key: key), aad)
        }
        // And another phone's key opens nothing.
        let elsewhere = try sealed(payload, to: Seal.newKey(), aad: Seal.xosetupReconnectAAD(job: job, address: address))
        XCTAssertNil(XOReconnect.open(elsewhere, job: job, address: address, key: key))
    }

    func testAVersionThisBuildDoesNotKnowIsNotRead() throws {
        var newer = payload
        newer["v"] = 2
        XCTAssertNil(XOReconnect.decode(try JSONSerialization.data(withJSONObject: newer)))
    }

    func testPoolsTheMachineDidNotMentionAreNotNoPools() throws {
        // Unsaid is cannot tell, and is said as that (C-5); an empty list is
        // a Xen Orchestra that shows none.
        var unsaid = payload
        unsaid["pools"] = nil
        let quiet = try XCTUnwrap(XOReconnect.decode(try JSONSerialization.data(withJSONObject: unsaid)))
        XCTAssertNil(quiet.pools)
        XCTAssertEqual(XOReconnect.noPools(quiet.pools), "The machine did not say which pools Xen Orchestra shows now.")
        XCTAssertEqual(XOReconnect.noPools([]), "Xen Orchestra shows no pools yet.")
        XCTAssertNil(XOReconnect.noPools([.init(id: "pool-1", name: "Home")]))
    }

    // MARK: - what happened to each server

    private func server(_ action: String, before: String? = nil, after: String? = nil, error: String? = nil,
                        label: String? = "xcp1", host: String? = "192.168.1.10") -> XOReconnect.Outcome.Server {
        .init(label: label, host: host, before: before, enabled: true, after: after, action: action, error: error)
    }

    func testEachServerReadsAsWhatWasDoneToItAndHowItIsNow() {
        XCTAssertEqual(XOReconnect.line(server("left", before: "connected", after: "connected")),
                       "Connected already, so it was left as it was.")
        XCTAssertEqual(XOReconnect.line(server("enabled", before: "disconnected", after: "connected")),
                       "It was disconnected, so it was connected again. It is connected now.")
        XCTAssertEqual(XOReconnect.line(server("cycled", before: "connecting", after: "connecting")),
                       "It was stuck connecting, so it was disconnected and connected again. It is still connecting.")
        XCTAssertEqual(XOReconnect.line(server("cycled", before: "connected", after: "connected")),
                       "It was connected with an error, so it was disconnected and connected again. It is connected now.")
        XCTAssertEqual(XOReconnect.line(server("skipped-disabled", before: "disconnected", after: "disconnected")),
                       "It is turned off in Xen Orchestra, so it was left off. Only a person turns a server back on.")
        XCTAssertEqual(XOReconnect.line(server("failed", error: "PoolAlreadyConnected")),
                       "It did not reconnect: PoolAlreadyConnected.")
        XCTAssertEqual(XOReconnect.line(server("failed", error: " ")), "It did not reconnect: Xen Orchestra did not say why.")
    }

    func testHowItIsNowIsNeverGuessed() {
        XCTAssertEqual(XOReconnect.line(server("enabled", before: "disconnected", after: nil)),
                       "It was disconnected, so it was connected again. Xen Orchestra did not say how it is now.")
        // A word a newer machine knows still says how the server is.
        XCTAssertEqual(XOReconnect.line(server("rebooted", after: "connected")), "It is connected now.")
    }

    func testOnlyAFailureSpendsATone() {
        XCTAssertTrue(XOReconnect.failed(server("failed")))
        for action in ["left", "enabled", "cycled", "skipped-disabled"] {
            XCTAssertFalse(XOReconnect.failed(server(action)), action)
        }
    }

    func testAServerIsNamedByItsLabelThenItsAddress() {
        XCTAssertEqual(XOReconnect.title(server("left")), "xcp1")
        XCTAssertEqual(XOReconnect.address(server("left")), "192.168.1.10")
        let unlabelled = server("left", label: "  ")
        XCTAssertEqual(XOReconnect.title(unlabelled), "192.168.1.10")
        XCTAssertNil(XOReconnect.address(unlabelled), "the address is not said twice")
        XCTAssertEqual(XOReconnect.title(server("left", label: nil, host: nil)), "A server with no name")
    }

    // MARK: - and then its storage

    func testFromAStoragesPageOnlyAMachineThatPlugsStorageInIsSentTheSignIn() {
        XCTAssertNil(XOReconnect.storageRefusal(can: ["reconnect", "reconnect-signin", "reconnect-storage"], machine: "deb132"))
        XCTAssertEqual(XOReconnect.storageRefusal(can: ["reconnect", "reconnect-signin"], machine: "deb132"),
                       "deb132 can reconnect servers but not storage yet. Update it, or choose another.")
    }

    func testWhatWasDoneToEachStorageConnectionComesBackByName() throws {
        var withStorage = payload
        withStorage["storage"] = [
            ["sr": "NAS", "host": "xcp1", "action": "plugged"],
            ["sr": "NAS", "host": "xcp2", "action": "failed", "error": "SR_BACKEND_FAILURE_108"],
            ["sr": "Local storage", "host": "xcp3", "action": "left-host-down"],
            ["sr": "Backups", "host": "xcp1", "action": "left-maintenance"],
        ]
        let outcome = try XCTUnwrap(XOReconnect.decode(try JSONSerialization.data(withJSONObject: withStorage)))
        let storage = try XCTUnwrap(outcome.storage)
        XCTAssertEqual(storage.map(XOReconnect.storageTitle), ["NAS", "NAS", "Local storage", "Backups"])
        XCTAssertEqual(storage.map(XOReconnect.storageHost), ["On xcp1", "On xcp2", "On xcp3", "On xcp1"])
        XCTAssertEqual(storage.map(XOReconnect.storageLine), [
            "Plugged in again.",
            "Could not be plugged in: SR_BACKEND_FAILURE_108.",
            "Left: its host is down.",
            "Left: storage in maintenance mode.",
        ])
        // The one that went wrong is the one that spends a tone.
        XCTAssertEqual(storage.map(XOReconnect.storageFailed), [false, true, false, false])
        // And the servers still read as they did beside it.
        XCTAssertEqual(outcome.servers.map(\.action), ["left", "enabled", "skipped-disabled"])
    }

    func testAStorageConnectionsWordsAreNeverGuessed() {
        let unsaid = XOReconnect.Outcome.Storage(sr: " ", host: nil, action: "failed", error: nil)
        XCTAssertEqual(XOReconnect.storageTitle(unsaid), "Storage with no name")
        XCTAssertNil(XOReconnect.storageHost(unsaid))
        XCTAssertEqual(XOReconnect.storageLine(unsaid), "Could not be plugged in: Xen Orchestra did not say why.")
        // A word a newer machine knows is not read as one this build knows.
        let newer = XOReconnect.Outcome.Storage(sr: "NAS", host: "xcp1", action: "replugged", error: nil)
        XCTAssertEqual(XOReconnect.storageLine(newer), "The machine said what it did in a word this app does not know yet.")
        XCTAssertFalse(XOReconnect.storageFailed(newer))
    }

    func testNoStorageRowsIsSaidOnlyWhereThereIsSomethingToSay() throws {
        // A machine from before storage: said by name, whichever button
        // opened the reconnect, since the screen says it does storage too.
        XCTAssertEqual(XOReconnect.storageNote(nil, machineCan: false, machine: "deb132", asked: false),
                       "deb132 reconnected servers only: it needs an update to reconnect storage.")
        // One that can and did not say is cannot tell (C-5).
        XCTAssertEqual(XOReconnect.storageNote(nil, machineCan: true, machine: "deb132", asked: false),
                       "The machine did not say what it did with storage.")
        // Nothing unplugged is news only to a person who came for storage.
        XCTAssertEqual(XOReconnect.storageNote([], machineCan: true, machine: "deb132", asked: true),
                       "No storage was unplugged, so there was nothing to plug in.")
        XCTAssertNil(XOReconnect.storageNote([], machineCan: true, machine: "deb132", asked: false))
        // A machine from before storage seals no `storage` at all.
        let older = try XCTUnwrap(XOReconnect.decode(try JSONSerialization.data(withJSONObject: payload)))
        XCTAssertNil(older.storage)
    }

    private func storage(attached: [Bool?], listed: Int? = nil) -> (Manage.Snapshot, Manage.Component) {
        var s = Manage.Snapshot()
        let ids = attached.indices.map { "pbd-\($0)" }
        s.enter(["type": "SR", "id": "sr-1", "name_label": "NAS", "$pool": "pool-1", "$container": "pool-1", "$PBDs": ids])
        for (i, plugged) in attached.enumerated().prefix(listed ?? attached.count) {
            var o: [String: Any] = ["type": "PBD", "id": ids[i], "host": "host-\(i)", "SR": "sr-1"]
            if let plugged { o["attached"] = plugged }
            s.enter(o)
        }
        return (s, s.components["sr-1"]!)
    }

    func testReconnectItsStorageIsOfferedOnlyOnceLoadedAndWhileSomethingIsUnplugged() {
        let (out, sr) = storage(attached: [true, false])
        XCTAssertEqual(Manage.storageState(sr, in: out), "not connected on 1 of 2 hosts")
        XCTAssertTrue(Manage.offersStorageReconnect(sr, loaded: true, in: out))
        // A page from before is not something to act on.
        XCTAssertFalse(Manage.offersStorageReconnect(sr, loaded: false, in: out))
        // All plugged in: as it always was, no claim and no button.
        let (fine, srFine) = storage(attached: [true, true])
        XCTAssertNil(Manage.storageState(srFine, in: fine))
        XCTAssertFalse(Manage.offersStorageReconnect(srFine, loaded: true, in: fine))
    }

    func testStorageWhoseConnectionsCannotAllBeSeenClaimsNothing() {
        // One of the two not listed is what a token that cannot see them
        // gets: cannot tell, not "1 of 1" (C-5).
        let (partial, sr) = storage(attached: [false, false], listed: 1)
        XCTAssertNil(Manage.storageState(sr, in: partial))
        XCTAssertFalse(Manage.offersStorageReconnect(sr, loaded: true, in: partial))
        // None listed at all is the page as it always was.
        let (none, srNone) = storage(attached: [false], listed: 0)
        XCTAssertNil(Manage.storageState(srNone, in: none))
        // Not said whether it is plugged in is not unplugged.
        let (unsaid, srUnsaid) = storage(attached: [nil, true])
        XCTAssertNil(Manage.storageState(srUnsaid, in: unsaid))
    }

    func testAConnectionThatLeavesIsNoLongerCounted() {
        var (s, sr) = storage(attached: [true, false])
        let plugged: [String: Any] = ["type": "PBD", "id": "pbd-1", "attached": true, "host": "host-1", "SR": "sr-1"]
        let back: [String: Any] = ["type": "enter", "items": ["pbd-1": plugged] as [String: Any]]
        XCTAssertTrue(s.apply(method: "all", params: back))
        XCTAssertNil(Manage.storageState(sr, in: s), "plugged back in")
        let gone: [String: Any] = ["type": "exit", "items": ["pbd-1": [String: Any]()] as [String: Any]]
        XCTAssertTrue(s.apply(method: "all", params: gone))
        XCTAssertNil(s.connections["pbd-1"])
        XCTAssertNil(Manage.storageState(sr, in: s), "one gone is cannot tell, not plugged in")
        sr = s.components["sr-1"]!
        XCTAssertEqual(sr.connectionIds, ["pbd-0", "pbd-1"])
    }

    // MARK: - when the pool's page offers it

    private func snapshot(pools: [String]) -> Manage.Snapshot {
        var s = Manage.Snapshot()
        for (i, name) in pools.enumerated() {
            s.enter(["type": "pool", "id": "pool-\(i)", "name_label": name])
        }
        s.enter(["type": "host", "id": "host-1", "name_label": "xcp1", "power_state": "Running", "$pool": "pool-0"])
        return s
    }

    func testNothingIsOfferedBeforeThePageHasLoaded() {
        XCTAssertFalse(Manage.offersReconnect(loaded: false, held: ["Home"], in: Manage.Snapshot()))
    }

    func testOfferedWhenXenOrchestraShowsNoPool() {
        XCTAssertTrue(Manage.offersReconnect(loaded: true, held: ["Home"], in: Manage.Snapshot()))
        // A record that named none, or did not say, still has no pool shown.
        XCTAssertTrue(Manage.offersReconnect(loaded: true, held: nil, in: snapshot(pools: [])))
    }

    func testOfferedWhenAPoolSetupNamedIsMissing() {
        let s = snapshot(pools: ["Home"])
        XCTAssertEqual(Manage.missingPools(held: ["Home", "Lab"], in: s), ["Lab"])
        XCTAssertTrue(Manage.offersReconnect(loaded: true, held: ["Home", "Lab"], in: s))
    }

    func testNotOfferedWhenEverythingSetupNamedIsThere() {
        let s = snapshot(pools: ["Home", "Lab"])
        XCTAssertFalse(Manage.offersReconnect(loaded: true, held: ["Home", "Lab"], in: s))
        // A record that did not say names nothing to miss.
        XCTAssertEqual(Manage.missingPools(held: nil, in: s), [])
        XCTAssertFalse(Manage.offersReconnect(loaded: true, held: nil, in: s))
    }

    func testAnUnnamedPoolMatchesTheWordsItsRecordWasKeptIn() {
        // The kept record names a pool with no name by the start of its id
        // (XOSetupHandoff.poolNames), and the page names it the same way, so
        // it is not taken for missing.
        var s = Manage.Snapshot()
        s.enter(["type": "pool", "id": "0123456789abcdef"])
        let record = #"{"pools":[{"id":"0123456789abcdef","name":""}]}"#
        let held = XOSetupHandoff.poolNames(record)
        XCTAssertEqual(held, ["Unnamed pool 01234567"])
        XCTAssertFalse(Manage.offersReconnect(loaded: true, held: held, in: s))
    }
}
