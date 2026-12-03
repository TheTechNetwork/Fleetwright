import XCTest

@testable import Fleetwright

/// What a machine's Engines section says of each engine and API provider,
/// and what New session's Engine row offers for a session of your own
/// (MachineEngines.swift, protocol 25), from health as a machine sends it.
///
/// WHAT IS PINNED is the word a person reads for each state, that nothing
/// unknown is said as known (C-5), and that the two controls are offered
/// only where they would do something (C-2): Use the image with engines,
/// and the machine's own switch. test/engines-ios-in-apps.test.js holds the
/// words and Android to the same.
final class MachineEnginesTests: XCTestCase {

    private func health(_ json: String) throws -> Fleet.HostHealth {
        try JSONDecoder().decode(Fleet.HostHealth.self, from: Data(json.utf8))
    }

    private func machine(_ id: String, _ health: String) throws -> Fleet.FleetHost {
        let json = #"{"hostId":""# + id + #"","state":"healthy","takesSessions":true,"health":"# + health + "}"
        return try JSONDecoder().decode(Fleet.FleetHost.self, from: Data(json.utf8))
    }

    /// Each row's word, by id.
    private func says(_ rows: [MachineEngineRow]) -> [String: String] {
        Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0.says) })
    }

    private let minimal = #"{"protocol":25,"sandboxed":true,"engines":["claude-code"],"enginesImage":[],"enginesOff":[],"apiProviders":[],"apiProvidersOff":[]}"#
    private let withEngines = #"{"protocol":25,"sandboxed":true,"engines":["claude-code","codex","opencode"],"enginesImage":["codex","opencode"],"enginesOff":[],"apiProviders":["openrouter","ai-gateway"],"apiProvidersOff":[]}"#

    func testAMachineThatCannotTellSaysUnknownOnEveryRowAndOffersNothing() throws {
        let h = try health(#"{"protocol":25,"sandboxed":true,"engines":null,"enginesImage":[],"enginesOff":[]}"#)
        let rows = MachineEngines.rows(h, mayAct: true, imageSwitch: true)
        XCTAssertEqual(rows.map(\.id), ["claude-code", "codex", "opencode", "openrouter", "ai-gateway"])
        XCTAssertTrue(rows.allSatisfy { $0.says == "Unknown" && !$0.offersImage && $0.switchedOn == nil })
        // And New session offers it Claude Code alone, and says why.
        let m = try machine("ops-box", #"{"protocol":25,"engines":null}"#)
        let offer = OwnEngine.offer(engine: "codex", chosen: "ops-box", hosts: [m])
        XCTAssertEqual(offer, OwnEngine.Offer(unsaid: true))
        XCTAssertTrue(offer.drawn)
        XCTAssertEqual(offer.sent, "claude-code")
    }

    func testAnImageWithoutEnginesOffersTheImageWithThemOnlyToSomebodyWhoMaySwitchIt() throws {
        let h = try health(minimal)
        let offered = MachineEngines.rows(h, mayAct: true, imageSwitch: true)
        XCTAssertEqual(says(offered), ["claude-code": "Runs here", "codex": "Not in this image", "opencode": "Not in this image",
                                       "openrouter": "Not in this image", "ai-gateway": "Not in this image"])
        XCTAssertEqual(offered.filter(\.offersImage).map(\.id), ["codex", "opencode"])
        XCTAssertTrue(MachineEngines.rows(h, mayAct: true, imageSwitch: false).allSatisfy { !$0.offersImage })
        XCTAssertEqual(imageWithEngines("minimal"), "engines")
        XCTAssertEqual(imageWithEngines("browser"), "browser-engines")
        XCTAssertNil(imageWithEngines("engines"))
        XCTAssertNil(imageWithEngines("ghcr.io/somebody/custom:1"))
    }

    func testTheSwitchIsDrawnForWhoeverMayActAndMovesTheMachinesOwnList() throws {
        let h = try health(withEngines)
        let mine = MachineEngines.rows(h, mayAct: true, imageSwitch: false)
        XCTAssertTrue(mine.allSatisfy { $0.says == "Runs here" })
        XCTAssertEqual(mine.filter { $0.switchedOn == true }.map(\.id), ["codex", "opencode", "openrouter", "ai-gateway"])
        XCTAssertTrue(MachineEngines.rows(h, mayAct: false, imageSwitch: false).allSatisfy { $0.switchedOn == nil })
        // Turning Codex off sends it with the providers as they are.
        let codex = try XCTUnwrap(mine.first { $0.id == "codex" })
        let off = MachineEngines.turned(codex, on: false, health: h)
        XCTAssertEqual(off.engines, ["codex"])
        XCTAssertEqual(off.providers, [])
        // Once the machine says so, the row says it, and its switch turns it back on.
        let after = h.withEngineSettings(enginesOff: off.engines, apiProvidersOff: nil)
        let row = try XCTUnwrap(MachineEngines.rows(after, mayAct: true, imageSwitch: false).first { $0.id == "codex" })
        XCTAssertEqual(row.says, "Turned off on this machine")
        XCTAssertEqual(row.switchedOn, false)
        XCTAssertEqual(MachineEngines.turned(row, on: true, health: after).engines, [])
    }

    func testAProviderIsOpenCodesAndSaysWhyOpenCodeDoesNotRun() throws {
        // OpenCode turned off: its providers say why, with no switch of their own.
        let h = try health(#"{"protocol":25,"sandboxed":true,"engines":["claude-code","codex"],"enginesImage":["codex","opencode"],"enginesOff":["opencode"],"apiProviders":[],"apiProvidersOff":[]}"#)
        let rows = MachineEngines.rows(h, mayAct: true, imageSwitch: false)
        XCTAssertEqual(says(rows)["openrouter"], "Turned off on this machine")
        XCTAssertNil(rows.first { $0.id == "openrouter" }?.switchedOn)
        // One provider turned off on its own, beside one that runs.
        let one = try health(#"{"protocol":25,"sandboxed":true,"engines":["claude-code","opencode"],"enginesImage":["codex","opencode"],"enginesOff":["codex"],"apiProviders":["openrouter"],"apiProvidersOff":["ai-gateway"]}"#)
        let gateway = try XCTUnwrap(MachineEngines.rows(one, mayAct: true, imageSwitch: false).first { $0.id == "ai-gateway" })
        XCTAssertEqual(gateway.says, "Turned off on this machine")
        XCTAssertEqual(gateway.switchedOn, false)
        let back = MachineEngines.turned(gateway, on: true, health: one)
        XCTAssertEqual(back.engines, ["codex"])
        XCTAssertEqual(back.providers, [])
    }

    func testNoContainerAndACustomImageAreSaidAndOfferNoControl() throws {
        let open = try health(#"{"protocol":25,"sandboxed":false,"engines":["claude-code"],"enginesImage":["codex","opencode"],"enginesOff":[],"apiProviders":[],"apiProvidersOff":[]}"#)
        let rows = MachineEngines.rows(open, mayAct: true, imageSwitch: true)
        XCTAssertEqual(says(rows)["claude-code"], "Runs here")
        XCTAssertEqual(says(rows)["codex"], "Needs sessions in a container")
        XCTAssertEqual(says(rows)["openrouter"], "Needs sessions in a container")
        XCTAssertTrue(rows.allSatisfy { !$0.offersImage && $0.switchedOn == nil })
        // A custom image: its operator names its engines on the machine, and
        // no switch here changes them. One it does not name is the
        // machine's own setting, as Android says it.
        let custom = try health(#"{"protocol":25,"sandboxed":true,"engines":["claude-code","codex"],"enginesImage":null,"enginesOff":[],"apiProviders":[],"apiProvidersOff":[]}"#)
        let customRows = MachineEngines.rows(custom, mayAct: true, imageSwitch: false)
        XCTAssertEqual(says(customRows)["opencode"], "Turned off on this machine")
        XCTAssertNil(customRows.first { $0.id == "opencode" }?.switchedOn)
        XCTAssertNil(customRows.first { $0.id == "codex" }?.switchedOn)
        // In a published image that has it, the operator's setting on the
        // machine: said, with no switch, since none here reaches it.
        let narrowed = try health(#"{"protocol":25,"sandboxed":true,"engines":["claude-code","codex"],"enginesImage":["codex","opencode"],"enginesOff":[],"apiProviders":[],"apiProvidersOff":[]}"#)
        let openCode = try XCTUnwrap(MachineEngines.rows(narrowed, mayAct: true, imageSwitch: true).first { $0.id == "opencode" })
        XCTAssertEqual(openCode.says, "Turned off on this machine")
        XCTAssertNil(openCode.switchedOn)
        XCTAssertFalse(openCode.offersImage)
    }

    func testAMachineOlderThan25HasNoSectionAndOffersTwoImages() throws {
        let old = try health(#"{"protocol":24,"engines":["claude-code","codex"]}"#)
        XCTAssertFalse(old.reportsEngineSettings)
        XCTAssertNil(old.ownEngines)
        XCTAssertEqual(sessionImagesOffered(old).map(\.says), ["No browser", "Browser"])
        XCTAssertEqual(sessionImagesOffered(try health(minimal)).map(\.says), ["No browser", "Browser", "Engines", "Browser and engines"])
        XCTAssertNil(sessionImageName("ghcr.io/somebody/custom:1"))
    }

    func testNewSessionOffersAnEngineWhereAMachineRunsItAndSaysWhereOneDoesNot() throws {
        let runs = try machine("ops-box", withEngines)
        let bare = try machine("deb132", minimal)
        let old = try machine("old-box", #"{"protocol":24,"engines":["claude-code","codex","opencode"]}"#)
        let all = [runs, bare, old]
        // Toward a machine that runs it: what any machine here runs, and Start.
        XCTAssertEqual(OwnEngine.offer(engine: "codex", chosen: "ops-box", hosts: all), OwnEngine.Offer(engines: engineIds, sent: "codex"))
        // Toward one that does not: said by name, and Start is not drawn.
        XCTAssertEqual(OwnEngine.offer(engine: "codex", chosen: "deb132", hosts: all).notRun, "deb132 does not run Codex.")
        // A machine below 25 runs none but Claude Code for a session of your
        // own, whatever it runs for a member's.
        XCTAssertEqual(OwnEngine.offer(engine: "opencode", chosen: "old-box", hosts: all).notRun, "old-box does not run OpenCode.")
        XCTAssertEqual(OwnEngine.offer(engine: "codex", chosen: nil, hosts: [bare, old]).engines, ["claude-code"])
        XCTAssertFalse(OwnEngine.offer(engine: "codex", chosen: nil, hosts: [bare, old]).drawn)
        // Wherever fits: what some machine runs, and no machine is named.
        let anywhere = OwnEngine.offer(engine: "codex", chosen: nil, hosts: all)
        XCTAssertEqual(anywhere.engines, engineIds)
        XCTAssertNil(anywhere.notRun)
        // And what a start carries: nothing for Claude Code, the model after
        // `=`, and nothing that cannot be sent as it stands.
        XCTAssertNil(OwnEngine.line(engine: "claude-code", model: "model-a"))
        XCTAssertEqual(OwnEngine.line(engine: "codex", model: " "), "codex")
        XCTAssertEqual(OwnEngine.line(engine: "codex", model: "model-a"), "codex=model-a")
        XCTAssertEqual(OwnEngine.line(engine: "opencode", model: "openrouter/model-a"), "opencode=openrouter/model-a")
        XCTAssertEqual(OwnEngine.problem(engine: "opencode", model: ""), "OpenCode needs a model.")
        XCTAssertEqual(OwnEngine.problem(engine: "codex", model: "model-a,opencode"), "A model’s name has no spaces, commas or equals signs.")
        XCTAssertEqual(OwnEngine.problem(engine: "codex", model: "model a"), "A model’s name has no spaces, commas or equals signs.")
        XCTAssertNil(OwnEngine.problem(engine: "codex", model: ""))
    }
}
