import Security
import SwiftUI

/// What this phone says before the first time a person signs Codex or
/// OpenCode in, or keeps an API key for one, on this phone (DECISIONS 7,
/// docs/engines.md). EngineFirstUse.kt is the same thing on Android, in the
/// same words, and test/engine-first-use-in-apps.test.js holds the two to
/// each other.
///
/// ONCE ON EACH PHONE FOR EACH ENGINE, NOT AT FIRST LAUNCH. It comes before
/// Sign in on a machine (EngineMachineSignIn), before a paste field for a
/// sign-in opens and before an API key's Keep opens (EngineSignInRow), so
/// every screen with one of those gets it. It is keyed by engine, so a
/// Copilot sign-in and an OpenRouter key share OpenCode's one sheet, and
/// Codex has its own.
///
/// CONTINUE IS THE ONLY THING THAT MARKS IT SEEN. Not now, and a sheet
/// swiped away, mark nothing, and nothing is started: the next press asks
/// again. A mark that could not be written also leaves it unseen, which is
/// the side to fail on.
///
/// THE MARK IS IN THE KEYCHAIN, THIS DEVICE ONLY. A generic password under
/// its own service, one account per engine, readable after first unlock and
/// never on another device: kept out of backups and off a new phone, which
/// UserDefaults is not, since an iCloud restore carries those. "Once on each
/// phone" is what the sheet promises, so that is where it is kept.
///
/// EVERY SENTENCE IS CHECKED AGAINST THE FLEET'S OWN DOCS, and each is drawn
/// only where it is true for this credential and this way of adding it. The
/// sources are named beside each one.

/// Whose credential it is, which decides what the sheet may claim about who
/// uses it. Passed by the screen that draws the sign-in, never assumed.
enum EngineFirstUseWhose: Equatable {
    /// The person's own, and the request names no member: a sign-in goes to
    /// their own engine home (`fw-engine-own.<tag>`, protocol 25), used only
    /// by sessions they start with no member.
    case yourOwn
    /// The person's own page, but the vault names a member of their own. A
    /// sign-in goes to that member's home, which whoever may start sessions
    /// as them also runs on (docs/engines.md, "The engine home";
    /// docs/members.md, who may start as a person).
    case asYou
    /// A member's credential, by name, put there by a custodian.
    case member(String)

    /// Whose it is on a Credentials page. A member's page is that member's.
    /// A person's own page is `yourOwn` only when the vault has said they
    /// have no member: NOT KNOWN IS NOT NONE (C-5), and the sentences for
    /// `asYou` stay true for somebody who turns out to have none, while
    /// those for `yourOwn` would not be true for somebody who has one.
    static func of(memberName: String?, noMember: Bool) -> EngineFirstUseWhose {
        if let memberName { return .member(memberName) }
        return noMember ? .yourOwn : .asYou
    }
}

/// How the credential is being added, which decides how it is taken back.
enum EngineFirstUseWay: Equatable {
    /// Signed in on a machine, with a code.
    case machine
    /// A sign-in pasted into the vault.
    case pasted
    /// An API key kept in the vault.
    case apiKey
}

enum EngineFirstUse {
    static let goOn = "Continue"
    static let notNow = "Not now"

    /// What the sheet is headed, by engine.
    static func title(_ engine: String) -> String {
        "Before you sign in \(engineName(engine))"
    }

    /// The engine a vault item is for: `codex` is Codex's, and the Copilot
    /// token and every provider's key are OpenCode's. Nil for any other item.
    static func engine(ofItem item: String) -> String? {
        if item == "codex" { return "codex" }
        if item == "copilot" || item.hasPrefix("apikey:") { return "opencode" }
        return nil
    }

    /// How an item on a Credentials row is added: a sign-in is pasted, a
    /// provider's key is kept. Nil for an item no engine runs on.
    static func way(ofItem item: String) -> EngineFirstUseWay? {
        if item == "codex" || item == "copilot" { return .pasted }
        if item.hasPrefix("apikey:") { return .apiKey }
        return nil
    }

    // THE SENTENCES. Sources on origin/main: security.md 100-102 (where each
    // is kept, who can read it, how it is taken back), vault.md 361-396 (a
    // member's vault; a box's copy written whole on every answer),
    // engines.md "The engine home", 436-441 and 515-531 (a pasted sign-in
    // written into the home, which Forget does not reach) and 1228-1260
    // (one egress proxy for each account sessions run as: sessions.js 730,
    // and sidecar.js #startAs runs a member's start as the member's account),
    // Engines.swift EngineSignInRow (Codex's renewal), api-engines.md 151-153
    // (no budget sees a key's spend).

    /// Who it is used for.
    static func usedFor(_ whose: EngineFirstUseWhose) -> String {
        switch whose {
        case .yourOwn: return "It is used for sessions you start as yourself, and never for anybody else’s."
        case .asYou: return "It is used for sessions started as you, by you or by anyone this fleet lets start sessions as you, and never for anybody else’s."
        case .member(let name): return "It is used for sessions started as \(name), by anyone this fleet lets start sessions as \(name), and never for anybody else’s."
        }
    }

    /// Signed in on a machine: where it stays.
    static let staysOnTheMachine = "Signed in on a machine, it stays on that machine and is never put in a vault or sent through the fleet."

    /// Pasted, or an API key: where it is saved and who is handed it.
    static func savedIn(_ whose: EngineFirstUseWhose) -> String {
        switch whose {
        case .yourOwn, .asYou: return "Pasted, it is saved in your vault, and only machines approved for it are handed it."
        case .member(let name): return "Pasted, it is saved in \(name)’s vault, and only machines approved for it are handed it."
        }
    }

    /// Who can read it where it is held.
    static let rootReads = "Whoever has root on a machine that holds it can read it."

    /// What a machine that limits where sessions reach opens for it.
    static func hostsOpened(_ whose: EngineFirstUseWhose) -> String {
        switch whose {
        case .yourOwn: return "On a machine that limits where sessions reach, the hosts it needs are opened for your sessions there and nobody else’s."
        case .asYou: return "On a machine that limits where sessions reach, the hosts it needs are opened for sessions that run as you there and nobody else’s."
        case .member(let name): return "On a machine that limits where sessions reach, the hosts it needs are opened for \(name)’s sessions there and nobody else’s."
        }
    }

    /// Codex only.
    static let codexRenews = "Codex renews it where it runs, and a renewal ends every other copy."

    /// An API key only.
    static let keyBilled = "An API key is billed by its provider, and no budget in this fleet counts what it spends."

    /// How it is taken back, by how it was added. Each names the control
    /// this app shows for it: Sign out on a machine's sign-in, Forget on a
    /// kept item.
    static func takenBack(_ way: EngineFirstUseWay) -> String {
        switch way {
        case .machine: return "Sign out removes it from that machine; signing out at the provider ends it everywhere."
        case .pasted: return "Forget takes it out of the vault, but a machine that has already used it keeps its copy until it is signed out there; signing out at the provider ends it everywhere."
        case .apiKey: return "Forget takes it out of the vault, and machines drop their copy the next time they ask the vault; a session already running keeps it until it ends, and revoking the key at its provider ends it everywhere."
        }
    }

    /// The sentences, in order, each only where it applies.
    static func sentences(engine: String, whose: EngineFirstUseWhose, way: EngineFirstUseWay) -> [String] {
        var said = [usedFor(whose)]
        if way == .machine { said.append(staysOnTheMachine) } else { said.append(savedIn(whose)) }
        said.append(rootReads)
        said.append(hostsOpened(whose))
        if engine == "codex" { said.append(codexRenews) }
        if way == .apiKey { said.append(keyBilled) }
        said.append(takenBack(way))
        return said
    }

}

/// Where the marks are kept: whether one is there, and keeping one.
/// Production keeps them in the Keychain (`EngineFirstUseKeychain`); what the
/// sheet does with them is `EngineFirstUseMarks`, which goes through this.
protocol EngineFirstUseStore {
    func holds(_ engine: String) -> Bool
    /// Keep the mark for `engine`. True when it was written.
    func keep(_ engine: String) -> Bool
}

/// The marks in this phone's Keychain: a generic password under its own
/// service, one account per engine, this device only (the header says why).
///
/// NOT WRITTEN BY THE UNIT TESTS. They run hosted in the app, which CI
/// builds with CODE_SIGNING_ALLOWED=NO and so with no entitlements, and a
/// test that wrote a mark here could not read it back in CI. As for every
/// other Keychain item in this app (XOSavedTests says the same of its own),
/// the tests run `EngineFirstUseMarks` over another store, and
/// test/engine-first-use-in-apps.test.js holds what this one is kept as.
struct EngineFirstUseKeychain: EngineFirstUseStore {
    /// The Keychain service the marks are kept under.
    static let service = "network.thetech.fleetwright.engine-first-use"

    private func query(_ engine: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: Self.service,
            kSecAttrAccount as String: engine,
        ]
    }

    func holds(_ engine: String) -> Bool {
        var item = query(engine)
        item[kSecMatchLimit as String] = kSecMatchLimitOne
        return SecItemCopyMatching(item as CFDictionary, nil) == errSecSuccess
    }

    func keep(_ engine: String) -> Bool {
        SecItemDelete(query(engine) as CFDictionary)
        var item = query(engine)
        item[kSecValueData as String] = Data("seen".utf8)
        // ThisDeviceOnly: never in a backup and never on another phone, as
        // Keychain.set keeps the device's own token.
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }
}

/// What the sheet reads and writes: whether this phone has been through it
/// for an engine, and what each of its buttons does to that.
struct EngineFirstUseMarks {
    let store: any EngineFirstUseStore

    /// This phone's marks, the ones every screen reads.
    static var thisPhone: EngineFirstUseMarks { EngineFirstUseMarks(store: EngineFirstUseKeychain()) }

    /// Whether this phone has been through the sheet for this engine.
    func seen(_ engine: String) -> Bool {
        store.holds(engine)
    }

    /// What a button on the sheet does to the mark, and whether to go on to
    /// what was pressed: Continue marks it and goes on, Not now does neither.
    ///
    /// CONTINUE GOES ON WHETHER OR NOT THE MARK WAS WRITTEN. The person
    /// read the sheet and said go on, so that is done; a mark that could not
    /// be written leaves the engine unseen, and the sheet comes again next
    /// time, which is the side to fail on.
    @discardableResult
    func answered(goOn: Bool, engine: String) -> Bool {
        guard goOn else { return false }
        _ = store.keep(engine)
        return true
    }
}

/// The sheet: the title, the sentences that apply, Continue and Not now.
///
/// A SHEET OF SENTENCES, ON THE PAGE'S GROUND. One filled button, for the
/// step that goes on to the sign-in, and one quiet one beside it; swiping
/// it away is Not now. Scrolls at the largest text size rather than
/// cutting a sentence off.
struct EngineFirstUseSheet: View {
    let engine: String
    let whose: EngineFirstUseWhose
    let way: EngineFirstUseWay
    /// Where its answer is kept: this phone's, from every screen.
    let marks: EngineFirstUseMarks
    /// What was pressed, done once Continue is.
    let onContinue: () -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Design.Space.groupTight) {
                Text(EngineFirstUse.title(engine))
                    .fleetType(.title)
                    .foregroundStyle(Design.Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                ForEach(EngineFirstUse.sentences(engine: engine, whose: whose, way: way), id: \.self) { sentence in
                    Text(sentence)
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }
                VStack(spacing: Design.Space.insideTight) {
                    Button(EngineFirstUse.goOn) {
                        dismiss()
                        if marks.answered(goOn: true, engine: engine) { onContinue() }
                    }
                    .buttonStyle(.fleetPrimary)
                    Button(EngineFirstUse.notNow) {
                        marks.answered(goOn: false, engine: engine)
                        dismiss()
                    }
                    .buttonStyle(.fleetQuiet)
                }
                .padding(.top, Design.Space.insideTight)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(Design.Space.page)
        }
        .background(Design.Palette.bg)
        .presentationDetents([.medium, .large])
    }
}
