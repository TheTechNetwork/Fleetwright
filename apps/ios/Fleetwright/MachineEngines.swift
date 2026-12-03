import SwiftUI

/// Engines on one machine, and on a person's own session (docs/engines.md,
/// protocol 25): the machine page's Engines section, the four session images,
/// and New session's Engine row for a session started as yourself.
/// Engines.swift has the words a member's engines are said in, and
/// EngineSignIn.swift signs one in.
///
/// THE IMAGE DECIDES AND THE MACHINE NARROWS. A machine runs an engine when
/// its session image has it, nothing on the machine turned it off, and its
/// sessions run in a container. Each row says which of those it is, in one of
/// five words, and offers the one control that changes it where this person
/// may use it (C-2): the image with engines, for somebody who may act on the
/// machine and a machine whose image can be switched; and a switch, for
/// whoever may act on the machine, where the machine's own setting is what
/// decides.
///
/// NIL IS UNKNOWN (C-5). A machine that cannot tell which engines it runs
/// sends `engines: null`, and every row then says "Unknown": not "Runs here",
/// not "Not in this image", and never an empty list. A machine older than 25
/// sends none of this and gets no section: the summary's "Runs:" line says
/// what it runs, as it did.
///
/// THE SAME WORDS ON ANDROID, in the same places, held by
/// test/engines-ios-in-apps.test.js.

/// The protocol a machine speaks once it reports which engines its image has
/// and which it turned off, takes `boxengines`, starts a person's own session
/// on an engine (`start.engines`) and signs an engine in for a person with no
/// member.
let enginesProtocol = 25

/// One session image a machine can be switched to, by the word the `sandbox`
/// verb takes, and what the machine page calls it.
struct SessionImageChoice: Hashable, Identifiable {
    let variant: String
    let says: String
    var id: String { variant }
}

/// The four published images, in the order the picker shows them. The first
/// two are every machine's; the two with engines are offered only to one
/// that speaks 25, because an older one refuses them (C-2).
let sessionImageChoices = [
    SessionImageChoice(variant: "minimal", says: "No browser"),
    SessionImageChoice(variant: "browser", says: "Browser"),
    SessionImageChoice(variant: "engines", says: "Engines"),
    SessionImageChoice(variant: "browser-engines", says: "Browser and engines"),
]

/// What the machine page calls the image a machine is on, or nil for one that
/// is none of the four: a custom image, which is said as that.
func sessionImageName(_ variant: String?) -> String? {
    sessionImageChoices.first { $0.variant == variant }?.says
}

/// The images a machine's picker offers: all four on one that speaks 25, the
/// two without engines on an older one.
func sessionImagesOffered(_ health: Fleet.HostHealth?) -> [SessionImageChoice] {
    health?.reportsEngineSettings == true ? sessionImageChoices : Array(sessionImageChoices.prefix(2))
}

/// The image with engines for the one a machine is on: the same image with
/// Codex and OpenCode added, so a machine with Chromium keeps it. Nil for an
/// image that has them already, and for a custom one.
func imageWithEngines(_ variant: String?) -> String? {
    switch variant {
    case "minimal": return "engines"
    case "browser": return "browser-engines"
    default: return nil
    }
}

extension Fleet.HostHealth {
    /// Whether this machine reports what its image has and what it turned
    /// off: it speaks 25 or more.
    var reportsEngineSettings: Bool { (`protocol` ?? 0) >= enginesProtocol }

    /// The engines it runs for a session started as yourself, or nil when
    /// that is unknown. A machine older than 25 starts none but Claude Code
    /// for one, and one that cannot tell which it runs sent null.
    var ownEngines: [String]? { reportsEngineSettings ? engines : nil }

    /// The same health with the machine's own narrowing it has just
    /// confirmed (`boxengines`), so a switch stays where it was moved while
    /// the page asks for the rest. A list the answer did not carry is kept.
    func withEngineSettings(enginesOff: [String]?, apiProvidersOff: [String]?) -> Fleet.HostHealth {
        var next = self
        if let enginesOff { next.enginesOff = enginesOff }
        if let apiProvidersOff { next.apiProvidersOff = apiProvidersOff }
        return next
    }
}

/// The words of the Engines section. The same on Android, word for word.
enum MachineEngineWords {
    static let heading = "Engines"
    static let runsHere = "Runs here"
    static let notInImage = "Not in this image"
    static let useImage = "Use the image with engines"
    static let turnedOff = "Turned off on this machine"
    static let needsContainer = "Needs sessions in a container"
    static let unknown = "Unknown"
}

/// One row of the Engines section: an engine, or an API provider OpenCode
/// bills, drawn under OpenCode.
struct MachineEngineRow: Equatable, Identifiable {
    /// The engine's id, or the provider's.
    let id: String
    let name: String
    /// An API provider, drawn under OpenCode.
    let provider: Bool
    /// One of the five words in MachineEngineWords.
    var says: String
    /// Whether "Use the image with engines" is what would make this row run.
    var offersImage = false
    /// The machine's own switch for it, on or off, where this person may move
    /// one. Nil for no switch.
    var switchedOn: Bool? = nil
}

enum MachineEngines {
    /// The Engines section of one machine, row by row: Claude Code, Codex,
    /// OpenCode, then each API provider under OpenCode.
    ///
    /// - `mayAct`: this person may change the machine's settings, which is
    ///   who a switch is drawn for (`boxengines` is taken from them alone).
    /// - `imageSwitch`: this person may switch the machine's image and it
    ///   can be switched to one with engines (`imageWithEngines`).
    ///
    /// IN THIS ORDER, the first that is true, as on Android: turned off by
    /// the machine's own switch; running; no container, which no image and
    /// no switch changes; an image without it; and last turned off, which is
    /// what is left when the image has it and the machine does not run it:
    /// its operator's own setting on the machine, which no switch here
    /// reaches.
    static func rows(_ health: Fleet.HostHealth, mayAct: Bool, imageSwitch: Bool) -> [MachineEngineRow] {
        guard let runs = health.engines else {
            return engineIds.map { MachineEngineRow(id: $0, name: engineName($0), provider: false, says: MachineEngineWords.unknown) }
                + apiProviders.map { MachineEngineRow(id: $0.id, name: $0.says, provider: true, says: MachineEngineWords.unknown) }
        }
        let off = health.enginesOff ?? []
        let image = health.enginesImage
        // A SWITCH ONLY IN A PUBLISHED IMAGE. A custom image's engines are
        // what its operator named on the machine, which nothing sent from
        // here changes, so a switch there would move and do nothing.
        let switches = mayAct && image != nil
        func engine(_ id: String) -> MachineEngineRow {
            var row = MachineEngineRow(id: id, name: engineName(id), provider: false, says: MachineEngineWords.runsHere)
            // Every machine runs Claude Code, contained or not.
            if id == engineDefault { return row }
            if off.contains(id) {
                row.says = MachineEngineWords.turnedOff
                row.switchedOn = switches ? false : nil
            } else if runs.contains(id) {
                row.switchedOn = switches ? true : nil
            } else if health.sandboxed != true {
                row.says = MachineEngineWords.needsContainer
            } else if let image, !image.contains(id) {
                row.says = MachineEngineWords.notInImage
                row.offersImage = imageSwitch
            } else {
                // The image has it, or a custom image's operator names its
                // engines on the machine, and it does not run: the
                // machine's own setting narrowed it, which no switch here
                // reaches.
                row.says = MachineEngineWords.turnedOff
            }
            return row
        }
        let engines = engineIds.map(engine)
        let openCode = engine("opencode")
        let providers = health.apiProviders ?? []
        let providersOff = health.apiProvidersOff ?? []
        func provider(_ p: ApiProvider) -> MachineEngineRow {
            var row = MachineEngineRow(id: p.id, name: p.says, provider: true, says: MachineEngineWords.runsHere)
            if providersOff.contains(p.id) {
                row.says = MachineEngineWords.turnedOff
                row.switchedOn = mayAct ? false : nil
            } else if openCode.says != MachineEngineWords.runsHere {
                // OPENCODE'S, NOT ITS OWN: a provider is something OpenCode
                // bills, so where OpenCode does not run the row says why it
                // does not, and the one control is on OpenCode's row.
                row.says = openCode.says
            } else if providers.contains(p.id) {
                row.switchedOn = mayAct ? true : nil
            } else {
                row.says = MachineEngineWords.turnedOff
            }
            return row
        }
        return engines + apiProviders.map(provider)
    }

    /// What `boxengines` is sent when one row's switch is moved: every engine
    /// and every provider turned off, with that one added or taken out, in
    /// the fleet's own order. Both lists every time, so neither is cleared by
    /// a machine that reads a missing one as none.
    static func turned(_ row: MachineEngineRow, on: Bool, health: Fleet.HostHealth) -> (engines: [String], providers: [String]) {
        var engines = health.enginesOff ?? []
        var providers = health.apiProvidersOff ?? []
        if row.provider {
            providers = on ? providers.filter { $0 != row.id } : providers + [row.id]
        } else {
            engines = on ? engines.filter { $0 != row.id } : engines + [row.id]
        }
        let engineOrder = engineIds.filter { engines.contains($0) }
        let providerOrder = apiProviders.map(\.id).filter { providers.contains($0) }
        return (engineOrder, providerOrder)
    }
}

/// The Engines section on a machine's page.
struct MachineEnginesSection: View {
    let health: Fleet.HostHealth
    /// This person may change the machine's settings.
    let mayAct: Bool
    /// The image with engines this person may switch the machine to, or nil
    /// where Use the image with engines is not offered.
    let enginesImage: String?
    let busy: Bool
    let useImage: (String) -> Void
    let turn: (_ engines: [String], _ providers: [String]) -> Void

    private var rows: [MachineEngineRow] {
        MachineEngines.rows(health, mayAct: mayAct, imageSwitch: enginesImage != nil)
    }

    var body: some View {
        Section {
            let rows = self.rows
            // ONCE, UNDER THE FIRST ROW IT WOULD CHANGE: Codex and OpenCode
            // are in the same image, and a button on each would be one
            // action twice. The same place as Android.
            let imageRow = rows.first(where: \.offersImage)?.id
            ForEach(rows) { row in
                line(row)
                    // A CHANGE OF STATE MOVES, as a crossfade, and nothing
                    // else does (docs/design-system.md, Motion).
                    .animation(Design.Motion.change, value: row)
                if row.id == imageRow, let to = enginesImage {
                    Button(MachineEngineWords.useImage) { useImage(to) }
                        .buttonStyle(.fleetQuiet)
                        .disabled(busy)
                }
            }
        } header: {
            SectionHead(MachineEngineWords.heading)
        }
    }

    /// One row: the name and its state word, or, where this person may move
    /// the machine's own switch for it, that switch with the same two lines.
    @ViewBuilder private func line(_ row: MachineEngineRow) -> some View {
        if let on = row.switchedOn {
            Toggle(isOn: Binding(get: { on }, set: { now in
                let lists = MachineEngines.turned(row, on: now, health: health)
                turn(lists.engines, lists.providers)
            })) {
                VStack(alignment: .leading, spacing: Design.Space.hair) {
                    Text(row.name)
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.ink)
                    Text(row.says)
                        .fleetType(.label)
                        .foregroundStyle(row.says == MachineEngineWords.runsHere ? Design.Palette.ok : Design.Palette.inkDim)
                }
            }
            .tint(Design.Palette.accent)
            .frame(minHeight: 44)
            .padding(.leading, row.provider ? Design.Space.inside : 0)
            .disabled(busy)
        } else {
            LabeledContent {
                Text(row.says)
                    .fleetType(.label)
                    .foregroundStyle(row.says == MachineEngineWords.runsHere ? Design.Palette.ok : Design.Palette.inkDim)
                    .multilineTextAlignment(.trailing)
            } label: {
                Text(row.name)
                    .fleetType(.body)
                    .foregroundStyle(Design.Palette.ink)
            }
            .frame(minHeight: 44)
            .padding(.leading, row.provider ? Design.Space.inside : 0)
        }
    }
}

/// The engine a session started as yourself runs on, from New session's
/// Engine row (`start.engines`, protocol 25): Claude Code, or Codex with a
/// model when one is named, or OpenCode with the model it needs. Asked only
/// of a session of your own, on a machine the fleet already has: a member's
/// runs on the member's engines, and a new machine has said nothing yet.
///
/// OFFERED WHERE A MACHINE HAS SAID (C-2, C-5). The engines offered are the
/// ones a machine this could land on runs for a session of your own: Claude
/// Code everywhere, another only on a machine that speaks 25 and says it
/// runs it, since your fleet refuses a start that names one anywhere else.
/// Choosing a machine that does not run the one picked says so and takes
/// Start away. Where the machine chosen, or with Wherever fits every machine,
/// has not said what it runs, Claude Code alone is offered, with the
/// sentence that says why. The same rules and words as Android.
enum OwnEngine {
    static let heading = "Engine"
    static let notSaid = "This machine has not said which engines it runs."
    /// Under OpenCode's model, for your own session: the three ways one is
    /// written and whose account each runs on. That it needs one is said by
    /// itself, while the field is empty (`problem`).
    static let openCodeModel = "Written github-copilot/<model>, OpenCode runs on your Copilot token. Written openrouter/<model> or vercel/<model>, it runs on your API key and is billed by the token."
    /// A model with a comma, an equals sign or a space in it would be read as
    /// a second engine or as nothing, so it is not sent at all.
    static let modelShape = "A model’s name has no spaces, commas or equals signs."
    static func notRun(_ machine: String, _ engine: String) -> String { "\(machine) does not run \(engine)." }

    /// What the row offers and what it says.
    struct Offer: Equatable {
        /// The engines offered, Claude Code first.
        var engines: [String] = [engineDefault]
        /// The one that goes: the one picked while it is offered, and
        /// Claude Code where it is not.
        var sent: String = engineDefault
        /// No machine it could land on has said what it runs.
        var unsaid = false
        /// The machine chosen does not run the one picked: Start is not offered.
        var notRun: String? = nil
        /// Whether the row is drawn: where there is a choice, or a reason
        /// there is none.
        var drawn: Bool { unsaid || engines.count > 1 }
    }

    /// Which engines a machine has said it runs, or nil where it has not: no
    /// report at all, or a machine that speaks 25 and sent null. One from
    /// before engines that reported anything runs Claude Code alone.
    static func said(_ host: Fleet.FleetHost) -> [String]? {
        guard let health = host.health else { return nil }
        if health.engines == nil, health.reportsEngineSettings { return nil }
        return health.engines ?? []
    }

    /// Whether a machine runs `engine` for a session of your own.
    static func runs(_ host: Fleet.FleetHost, _ engine: String) -> Bool {
        engine == engineDefault || (host.health?.ownEngines ?? []).contains(engine)
    }

    /// What the row offers for the engine picked, toward the machine chosen
    /// by name (nil is Wherever fits), among the machines a start could land on.
    static func offer(engine: String, chosen: String?, hosts: [Fleet.FleetHost]) -> Offer {
        let machine = chosen.flatMap { id in hosts.first { $0.hostId == id } }
        let unsaid = chosen != nil ? machine.flatMap(said) == nil : !hosts.contains { said($0) != nil }
        if unsaid { return Offer(unsaid: true) }
        let engines = engineIds.filter { id in hosts.contains { said($0) != nil && runs($0, id) } }
        var out = Offer(engines: engines, sent: engines.contains(engine) ? engine : engineDefault)
        if let machine, !runs(machine, out.sent) {
            out.notRun = notRun(machine.hostId, engineName(out.sent))
        }
        return out
    }

    /// The line a start carries in `engines`, or nil for Claude Code, which
    /// is what a start that names none runs, on a machine of any age: the
    /// engine, with its model after `=` when one is named, the one line a
    /// member's engines travel in (`encodeEngines`).
    static func line(engine: String, model: String) -> String? {
        if engine == engineDefault { return nil }
        let named = model.trimmingCharacters(in: .whitespacesAndNewlines)
        return named.isEmpty ? engine : "\(engine)=\(named)"
    }

    /// Why the engine picked cannot be sent as it stands, or nil. OpenCode's
    /// model says whose account pays, so it is required; every other rule is
    /// your fleet's to refuse, in its own sentence.
    static func problem(engine: String, model: String) -> String? {
        let named = model.trimmingCharacters(in: .whitespacesAndNewlines)
        if engine == engineDefault { return nil }
        if engine == "opencode", named.isEmpty { return "OpenCode needs a model." }
        if named.contains(where: { $0 == "," || $0 == "=" || $0.isWhitespace }) { return modelShape }
        return nil
    }
}
