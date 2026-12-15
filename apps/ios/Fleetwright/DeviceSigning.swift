import CryptoKit
import Foundation

/// What this phone signs when it asks a box for something, so the box obeys the
/// person and not whoever relayed the request. DeviceSigning.kt is the same on
/// Android. docs/signed-intents.md has the design; this is phase 2: the phone
/// signs, and boxes still only count what they find.
///
/// WHERE THE BOX GETS THIS PHONE'S KEY. Not from the coordinator. The phone
/// lists its key with the fleet's minter, in a vault request sealed to the
/// minter and carrying this phone's GitHub sign-in (PhoneVault `devicekey`),
/// and boxes are given the list signed by the minter's own key, which they
/// take from the fleet's address and keep. So the phone signs only once the
/// minter has its key under the account it is signed in as: before that, a
/// signature would reach the box as a key it has never heard of.
///
/// WHAT IS SIGNED: the verb, the parameters exactly as sent, the box it is for,
/// the person, the request's id and the time, in the bytes
/// src/fleet/protocol/intent-signature.js builds. Only an intent that names its
/// box is signed, because the signature is for one box; one the coordinator
/// places is sent unsigned, and so is one it changes on the way (it drops the
/// signature rather than send one that no longer holds).
///
/// THE KEY lives in the Secure Enclave where there is one, and cannot leave it.
/// Where there is not (the simulator), it is a software key kept in this
/// phone's keychain, this device only, and the minter's list says which.
/// Signing asks for nothing: a prompt on every tap is how a safety feature
/// gets switched off.
enum IntentSigning {
    /// The bytes signed for one intent to one box, as `intentSigningInput`.
    ///
    /// `fleet`, WHEN GIVEN, IS IN THEM (protocol 27, v2): the id of the fleet
    /// the box is in, which sorts between `actor` and `host`. Nil or empty,
    /// the key is left out and the bytes are v1's to the byte, which every
    /// box takes. SigningFleet says which a signature is made with.
    static func input(actor: String, id: String, issuedAt: Int, params: [String: Any], verb: String, host: String,
                      fleet: String? = nil) -> String {
        let fleetSet = fleetSetParams[verb] ?? []
        let signed = params.filter { !fleetSet.contains($0.key) }
        var payload: [String: Any] = ["actor": actor, "host": host, "id": id, "issuedAt": issuedAt, "params": signed, "verb": verb]
        if let fleet, !fleet.isEmpty { payload["fleet"] = fleet }
        return signingInput("intent", payload)
    }

    /// THE PARAMETERS THE FLEET WRITES, by verb, which no signature covers
    /// (`setBy: 'fleet'` in src/fleet/protocol/intents.js): `intentSigningInput`
    /// leaves them out of the bytes, and so does this. A phone does not send
    /// them, so its bytes were the same either way until one did, and then a
    /// box would have called a genuine signature changed. The same list on
    /// Android (IntentSigning.fleetSetParams), and
    /// test/tenancy-ios-in-apps.test.js keeps this one the protocol's.
    static let fleetSetParams: [String: Set<String>] = [
        "start": ["archive", "boxSecrets", "memberName", "memberRole", "memberBrief", "memberEngines", "treeDepth", "treeParent"],
        "resume": ["boxSecrets"],
        "provision": ["ticket", "repo"],
        "endrunner": ["repo", "run"],
        "relocate": ["move"],
        "lasting": ["token"],
    ]

    /// The bytes signed for a delegation, as `delegationSigningInput`: the grant,
    /// every field of it (`v`, `id`, `actor`, `verbs`, `hosts`, `match`,
    /// `issuedAt`, `expires`, `members` when the grant names any, and `fleet`
    /// when it was made for one, protocol 27). A key the grant does not carry
    /// is not in the bytes, so a grant that names no member and no fleet signs
    /// exactly what it signed before either could be named.
    static func delegationInput(_ grant: [String: Any]) -> String {
        signingInput("delegation", grant)
    }

    /// Verbs a box answers whoever asks, or takes from the fleet with nobody's
    /// signature (`UNSIGNED_VERBS` and `COORDINATOR_UNSIGNED_VERBS` in
    /// intent-signature.js): nothing to sign or delegate for these.
    static let unsignedVerbs: Set<String> = ["list", "status", "health", "updates", "profiles", "forgetperson", "vmlogin", "mint", "forgetfleet"]

    /// `agent-fleet/v1/<context>\n<canonical JSON>`, as src/fleet/crypto.js `signingInput`.
    static func signingInput(_ context: String, _ payload: Any) -> String {
        "agent-fleet/v1/\(context)\n\(canonical(payload))"
    }

    /// JSON as JavaScript's `JSON.stringify` writes it, with every object's keys
    /// sorted by UTF-16 code unit: crypto.js `canonical`. Not JSONSerialization,
    /// which neither sorts keys nor escapes the way JavaScript does (it writes
    /// `\/`), and a single byte of difference is a signature that does not hold.
    /// test/fixtures/parity/intent-signing.json holds the cases where encoders
    /// differ, and IntentSigningTests checks this against every one.
    static func canonical(_ value: Any?) -> String {
        guard let value, !(value is NSNull) else { return "null" }
        switch value {
        case let s as String:
            return quote(s)
        // A TRUE OR A FALSE READ OUT OF JSON IS A NUMBER TO FOUNDATION, and
        // was written here as 1 or 0, because the test for a whole number
        // came first and such a value passes it. JavaScript writes the
        // word. Nothing this phone signs carries one yet, and what it
        // checks (a machine's answer about an engine's sign-in) is read
        // out of JSON: the day a machine put a yes or no in that, every
        // iPhone would have said the answer could not be checked, and no
        // Android phone would. So what Foundation holds as a boolean is
        // told apart first, by its own type.
        case let n as NSNumber where CFGetTypeID(n as CFTypeRef) == CFBooleanGetTypeID():
            return n.boolValue ? "true" : "false"
        case let i as Int:
            return String(i)
        case let b as Bool:
            return b ? "true" : "false"
        case let d as [String: Any]:
            let keys = d.keys.sorted { $0.utf16.lexicographicallyPrecedes($1.utf16) }
            return "{" + keys.map { "\(quote($0)):\(canonical(d[$0]))" }.joined(separator: ",") + "}"
        case let a as [Any]:
            return "[" + a.map { canonical($0) }.joined(separator: ",") + "]"
        default:
            return "null"
        }
    }

    /// A string as `JSON.stringify` quotes it: a quote and a backslash escaped,
    /// \b \f \n \r \t by name, every other control character as \u00XX in lower
    /// case, and everything else (a slash, DEL, U+2028, anything outside ASCII)
    /// as itself.
    static func quote(_ s: String) -> String {
        var out = "\""
        for u in s.unicodeScalars {
            switch u {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case let c where c.value < 0x20: out += String(format: "\\u%04x", c.value)
            default: out.unicodeScalars.append(u)
            }
        }
        return out + "\""
    }
}

/// WHICH FLEET THIS PHONE SIGNS FOR (protocol 27), and when it says so.
///
/// One coordinator may hold several fleets, and two of them may each have a
/// box called `pi`. A signature named only the box, so one made for `pi` in
/// one fleet held at `pi` in the other (CONTRACT-T, isolation 12). From 27 the
/// bytes can carry the fleet's id beside the box's name (v2), and a box at 27
/// checks them with its own fleet first and with none second. A box below 27
/// rebuilds them without the fleet and would call a genuine v2 signature
/// forged, so the coordinator sends such a box a v2 intent unsigned and keeps
/// a v2 grant from it (core.js `send`).
///
/// THE RULE, the same on Android (DeviceSigning.kt, SigningFleet): sign v2
/// with the fleet's id only when
///
/// - the id is known, from GET /api/me `fleet.id`, and is one: twenty
///   characters of [a-z0-9]. A coordinator with one fleet, an older one, a
///   read that failed and anything malformed are all no id, and then nothing
///   is signed with one. C-5: an id is never made up or guessed at;
/// - and every box the signature can reach says, in /api/hosts, that it
///   speaks 27 or above: the one box an intent names, or for a grant to `*`
///   every box this phone sees, since the fleet may place the work on any of
///   them. A box that has not said counts as one below 27, and no boxes at
///   all is no answer.
///
/// Otherwise v1, exactly as before 27, which every box still checks.
///
/// A GRANT TO `*` WHILE SOME BOX IS OLDER IS MADE BOTH WAYS (`forms`): with
/// the fleet, for the boxes that check it, and without, for the ones below
/// 27; and so is one made while the phone does not know what the boxes speak. One made only without was refused by every box pinned to the fleet,
/// which takes no grant for every box that names no fleet (host
/// intent-keys.js, FLEETWRIGHT_FLEET_SIGNATURES); the coordinator keeps both
/// and carries each to the boxes that read it (delegations.js `cover`). A
/// request carries at most two grants, so the second form of one goes ahead
/// of it to `POST /api/delegations` (Fleet.keepBeside). A tree's grant is the
/// one exception: a tree is bound to the one grant it was started with, so it
/// is made one way, by `choose`, as before.
///
/// WHAT IS REMEMBERED is what the fleet last said, in memory and by the
/// coordinator's address, for ten minutes: the reads the screens already make
/// (`me`, `fleetHosts`) refresh it, and a tap asks only for what is older.
/// Nothing is kept across launches, so an address that is pointed somewhere
/// else is asked again rather than signed for from memory.
enum SigningFleet {
    /// FLEET_PROTOCOL in src/fleet/protocol/intents.js: the first protocol whose boxes check v2.
    static let firstProtocol = 27

    /// How long an answer is taken as current.
    static let freshFor: TimeInterval = 600

    /// A fleet's id as FLEET_ID_RE has it: twenty characters of [a-z0-9].
    static func isFleetId(_ s: String?) -> Bool {
        guard let s, s.unicodeScalars.count == 20 else { return false }
        return s.unicodeScalars.allSatisfy { ($0.value >= 97 && $0.value <= 122) || ($0.value >= 48 && $0.value <= 57) }
    }

    /// The rule: `fleet` when it is an id and every box in `boxes` (what each
    /// speaks, nil for one that has not said) is at 27 or above; nil, which
    /// signs v1, otherwise.
    static func choose(fleet: String?, boxes: [Int?]) -> String? {
        guard isFleetId(fleet), !boxes.isEmpty,
              boxes.allSatisfy({ ($0 ?? 0) >= firstProtocol }) else { return nil }
        return fleet
    }

    /// The fleets a grant to every box is made for, one grant each: the
    /// fleet alone when every box is at 27 or above; the fleet and nil (v1)
    /// when any is older or has not said, or when the boxes are not known (no
    /// list, or one older than ten minutes); nil alone with no id. The same
    /// on Android (SigningFleet.forms).
    ///
    /// NOT KNOWING THE BOXES IS BOTH WAYS, NOT V1 ALONE. A grant made before
    /// any box was listed, or while /api/hosts did not answer, was made only
    /// without the fleet, and a month's grant made so was refused by every
    /// box pinned to the fleet until it was allowed again. Both ways, each
    /// box is carried the one it reads, whatever the list turns out to say.
    static func forms(fleet: String?, boxes: [Int?]) -> [String?] {
        guard isFleetId(fleet) else { return [nil] }
        if !boxes.isEmpty, boxes.allSatisfy({ ($0 ?? 0) >= firstProtocol }) { return [fleet] }
        return [fleet, nil]
    }

    private static let lock = NSLock()
    private static var fleets: [String: (id: String?, at: Date)] = [:]
    private static var speaking: [String: (boxes: [String: Int?], at: Date)] = [:]

    /// What `coordinator` said its fleet is: an id, or nothing (no fleet, an
    /// older coordinator, a read that failed), kept as nil.
    static func heard(fleet: String?, at coordinator: String) {
        let id = isFleetId(fleet) ? fleet : nil
        lock.withLock { fleets[coordinator] = (id, Date()) }
    }

    /// What each box at `coordinator` said it speaks, from /api/hosts, read
    /// `when` (now, but for a test that cannot wait ten minutes).
    static func heard(boxes: [String: Int?], at coordinator: String, when: Date = Date()) {
        lock.withLock { speaking[coordinator] = (boxes, when) }
    }

    /// Whether `coordinator` has said which fleet it is in the last ten minutes.
    static func knowsFleet(at coordinator: String) -> Bool {
        lock.withLock { fleets[coordinator].map { Date().timeIntervalSince($0.at) < freshFor } ?? false }
    }

    /// Whether `coordinator` has said what its boxes speak in the last ten minutes.
    static func knowsBoxes(at coordinator: String) -> Bool {
        lock.withLock { speaking[coordinator].map { Date().timeIntervalSince($0.at) < freshFor } ?? false }
    }

    /// What the old address said, carried to the new one, when this phone
    /// follows its fleet to an address of its own (Moving.follow): the same
    /// fleet and the same boxes answer there.
    static func carry(from old: String, to new: String) {
        lock.withLock {
            if let kept = fleets[old] { fleets[new] = kept }
            if let kept = speaking[old] { speaking[new] = kept }
        }
    }

    /// The fleet's id as `coordinator` last said it, or nil.
    static func fleet(at coordinator: String) -> String? {
        lock.withLock { fleets[coordinator]?.id }
    }

    /// What the boxes a signature can reach speak: `["*"]` is every box
    /// `coordinator` listed, anything else those boxes by name. Empty when
    /// the list has never been read, or was read more than ten minutes ago:
    /// a box updated or added since may be in the list no longer or not yet,
    /// so an old list is no answer, and nothing is signed for the fleet on it.
    static func speaks(_ hosts: [String], at coordinator: String) -> [Int?] {
        guard let kept = lock.withLock({ speaking[coordinator] }), Date().timeIntervalSince(kept.at) < freshFor else { return [] }
        let boxes = kept.boxes
        if hosts.contains("*") { return Array(boxes.values) }
        return hosts.map { boxes[$0] ?? nil }
    }
}

/// This phone's signing key, made once and kept.
struct DeviceKey {
    let x: String
    let y: String
    /// In the Secure Enclave, rather than a software key in the keychain.
    let hardware: Bool
    private let signer: (Data) throws -> Data

    var jwk: [String: Any] { ["kty": "EC", "crv": "P-256", "x": x, "y": y] }

    /// The key's id: the whole SHA-256 of its JWK in canonical form, as the
    /// minter files it and a box looks it up (`keyId`).
    var kid: String { Self.kid(x: x, y: y) }

    static func kid(x: String, y: String) -> String {
        let canonical = IntentSigning.canonical(["crv": "P-256", "kty": "EC", "x": x, "y": y])
        return SHA256.hash(data: Data(canonical.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// ECDSA P-256 with SHA-256, r || s, base64url: what crypto.js `verify` takes.
    func sign(_ message: String) throws -> String {
        Seal.b64(try signer(Data(message.utf8)))
    }

    private static let account = "deviceSigningKey"

    /// The kept key, or a new one kept now.
    static func load() throws -> DeviceKey {
        if let kept = Keychain.get(account), let key = restore(kept) { return key }
        let (key, stored) = try make()
        Keychain.set(stored, for: account)
        return key
    }

    private static func make() throws -> (DeviceKey, String) {
        if SecureEnclave.isAvailable {
            let key = try SecureEnclave.P256.Signing.PrivateKey()
            return (enclave(key), "se:" + Seal.b64(key.dataRepresentation))
        }
        let (key, raw) = software()
        return (key, "sw:" + Seal.b64(raw))
    }

    private static func restore(_ stored: String) -> DeviceKey? {
        guard let data = Seal.unb64(String(stored.dropFirst(3))) else { return nil }
        if stored.hasPrefix("se:"), let key = try? SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data) {
            return enclave(key)
        }
        if stored.hasPrefix("sw:"), let key = try? P256.Signing.PrivateKey(rawRepresentation: data) {
            return software(key).0
        }
        return nil
    }

    private static func enclave(_ key: SecureEnclave.P256.Signing.PrivateKey) -> DeviceKey {
        let raw = key.publicKey.rawRepresentation
        return DeviceKey(x: Seal.b64(raw.prefix(32)), y: Seal.b64(raw.suffix(32)), hardware: true) {
            try key.signature(for: $0).rawRepresentation
        }
    }

    /// A software key, for a phone with no Secure Enclave. Also what the tests
    /// sign with, since the simulator has none.
    static func software(_ key: P256.Signing.PrivateKey = P256.Signing.PrivateKey()) -> (DeviceKey, Data) {
        let raw = key.publicKey.rawRepresentation
        let device = DeviceKey(x: Seal.b64(raw.prefix(32)), y: Seal.b64(raw.suffix(32)), hardware: false) {
            try key.signature(for: $0).rawRepresentation
        }
        return (device, key.rawRepresentation)
    }
}

/// When this phone signs, and listing its key so that it can.
struct DeviceSigning {
    let settings: Settings
    /// The fleet what is signed here is signed for (protocol 27), as
    /// `Fleet.signingFleet` chose it for the boxes it can reach: the one box
    /// a signature names, or every box a grant to `*` can land on. Nil signs
    /// v1, as before 27 (SigningFleet).
    var fleet: String? = nil

    /// Which key the minter listed for which account, kept as the SHA-256 of
    /// "<kid> <email>" in hex: this phone signs only for the account its key
    /// is listed under. A digest and not the pair itself, because the pair
    /// put the address in the preference store a second time (CodeQL, "Cleartext
    /// storage of sensitive information in an application preference store";
    /// it is there once as `signedInAs`, which the app displays), and the
    /// marker only ever answers whether this pair is the one listed, which a
    /// digest answers as well. The same on Android (DeviceSigning.kt).
    private static let listedKey = "deviceKeyListedDigest"
    /// Where the pair itself was kept before the digest: removed the next time
    /// listing is considered, so an upgraded phone does not carry it on.
    private static let legacyListedKey = "deviceKeyListed"
    private static let triedKey = "deviceKeyListTriedAt"

    private var email: String { settings.signedInAs.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// The marker for `kid` listed under `email`.
    static func listedDigest(kid: String, email: String) -> String {
        SHA256.hash(data: Data("\(kid) \(email)".utf8)).map { String(format: "%02x", $0) }.joined()
    }

    /// Whether this phone's key is listed for the account it is signed in as.
    private func isListed(_ key: DeviceKey) -> Bool {
        UserDefaults.standard.string(forKey: Self.listedKey) == Self.listedDigest(kid: key.kid, email: email)
    }

    /// Whether this phone signs now: its key is listed for the account it
    /// is signed in as. New session asks before offering a grant it would
    /// have to sign.
    var signs: Bool {
        guard !email.isEmpty, let key = try? DeviceKey.load() else { return false }
        return isListed(key)
    }

    /// The signature for an intent to `host`, when this phone's key is listed
    /// for the account it is signed in as. Nil otherwise, and the intent goes
    /// as it always has.
    ///
    /// With `fleet` the bytes are v2, for that fleet's box `host` (protocol
    /// 27), and the caller sends `fleet` beside the signature, since nothing
    /// else tells the coordinator which bytes were signed. Nil is v1.
    func signature(verb: String, params: [String: Any], id: String, host: String) -> (sig: String, kid: String, issuedAt: Int)? {
        guard !email.isEmpty, !host.isEmpty, let key = try? DeviceKey.load(), isListed(key) else { return nil }
        let issuedAt = Int(Date().timeIntervalSince1970 * 1000)
        let input = IntentSigning.input(actor: email, id: id, issuedAt: issuedAt, params: params, verb: verb, host: host,
                                        fleet: SigningFleet.isFleetId(fleet) ? fleet : nil)
        guard let sig = try? key.sign(input) else { return nil }
        return (sig, key.kid, issuedAt)
    }

    /// A delegation: what this phone signs to let the fleet send `verbs` to
    /// `hosts` (`["*"]` for whichever box it places them on) in this person's
    /// name for `lifetime` seconds, each parameter in `match` exactly as given
    /// (docs/signed-intents.md, "Delegations"). A box checks it as it checks a
    /// signature. Nil until this phone's key is listed, as `signature` is.
    ///
    /// `members` ARE THE MEMBERS A START UNDER IT MAY NAME, by id. A box
    /// refuses a delegated start as a member the grant does not name, so the
    /// ids are in the grant and in the bytes signed, each once and in order.
    /// WITH NONE THE KEY IS LEFT OUT, never sent empty: the grant is then
    /// byte for byte what it was before the field, and a box from before it
    /// still takes it.
    ///
    /// `spawn`, FOR A SESSION THAT MAY START SESSIONS (protocol 26), is the
    /// tree and its limits (SessionTrees.Ask.spawn), signed with the rest.
    /// Left out when nil, so every other grant is the bytes it always was.
    func delegation(verbs: [String], hosts: [String], match: [String: Any], lifetime: TimeInterval,
                    members: [String] = [], spawn: [String: Any]? = nil) -> [String: Any]? {
        guard !email.isEmpty, let key = try? DeviceKey.load(), isListed(key) else { return nil }
        let now = Int(Date().timeIntervalSince1970 * 1000)
        var grant = Self.grant(id: Self.delegationId(), actor: email, verbs: verbs, hosts: hosts, match: match,
                               issuedAt: now, expires: now + Int(lifetime * 1000), spawn: spawn)
        // MADE FOR THE FLEET when it was chosen (protocol 27): in the grant as
        // sent and in the bytes signed. Left out otherwise, never sent empty,
        // so the grant is what it was before 27 and every box reads it.
        if let fleet, SigningFleet.isFleetId(fleet) { grant["fleet"] = fleet }
        let named = Array(Set(members)).sorted()
        if !named.isEmpty { grant["members"] = named }
        guard let sig = try? key.sign(IntentSigning.delegationInput(grant)) else { return nil }
        return ["grant": grant, "sig": sig, "kid": key.kid]
    }

    /// The grant New session signs for a tree's sessions: start, read and
    /// stop them, wherever the fleet places them, with no parameter signed
    /// (the tree and the limits bind it), as the one member they run as or
    /// as nobody, for a day or a week (SessionTrees.Ask).
    func delegation(_ ask: SessionTrees.Ask) -> [String: Any]? {
        delegation(verbs: SessionTrees.verbs, hosts: ["*"], match: [:], lifetime: ask.lifetime,
                   members: ask.members, spawn: ask.spawn)
    }

    /// A grant's fields as they are signed and sent, but for its members,
    /// which `delegation` adds. `spawn` IS LEFT OUT WHEN THERE IS NONE,
    /// never sent empty, so a box from before it rebuilds the same bytes.
    static func grant(id: String, actor: String, verbs: [String], hosts: [String], match: [String: Any],
                      issuedAt: Int, expires: Int, spawn: [String: Any]?) -> [String: Any] {
        var grant: [String: Any] = [
            "v": 1, "id": id, "actor": actor, "verbs": verbs, "hosts": hosts, "match": match,
            "issuedAt": issuedAt, "expires": expires,
        ]
        if let spawn { grant["spawn"] = spawn }
        return grant
    }

    /// A delegation's id: what it is revoked by, so never reused.
    static func delegationId() -> String {
        UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    }

    /// List this phone's key with the minter for the account it is signed in
    /// as, when it has a GitHub sign-in to do that with and has not already.
    /// At most once in ten minutes, so a minter that is down is not asked on
    /// every tap. Never throws: until it is listed, nothing is signed, and
    /// what the vault said when it refused is kept for You › GitHub (listNow).
    func listIfNeeded(_ fleet: Fleet) async {
        let defaults = UserDefaults.standard
        defaults.removeObject(forKey: Self.legacyListedKey)
        guard !email.isEmpty, PhoneGitHub(settings: settings).signedIn, let key = try? DeviceKey.load(), !isListed(key) else { return }
        guard Date().timeIntervalSince1970 - defaults.double(forKey: Self.triedKey) > 600 else { return }
        await listNow(fleet)
    }

    /// List this phone's key NOW, whatever the ten minutes say: when this
    /// phone signs in to GitHub, before it signs an operator grant, and when
    /// a person taps `KeyListing.listKey` under You › GitHub.
    ///
    /// WHY THERE IS A NOW. Listing happened only on the way to a machine, at
    /// most once in ten minutes, and a refusal was dropped where it fell: an
    /// admin signed in to GitHub whose key had never been listed was refused
    /// operator access with a sentence telling them to sign in to GitHub,
    /// which listed nothing, and nothing on the phone said why. A key listed
    /// already is listed again, which changes nothing at the minter and
    /// proves the mark this phone keeps is still true.
    ///
    /// A REFUSAL IS KEPT, in the vault's own words (`KeyListing.refusal`),
    /// and a listing that lands clears it. True when it landed. Never throws.
    @discardableResult
    func listNow(_ fleet: Fleet) async -> Bool {
        let defaults = UserDefaults.standard
        defaults.removeObject(forKey: Self.legacyListedKey)
        defaults.set(Date().timeIntervalSince1970, forKey: Self.triedKey)
        do {
            let key = try DeviceKey.load()
            _ = try await PhoneVault(settings: settings).listDeviceKey(fleet, key: key)
            defaults.set(Self.listedDigest(kid: key.kid, email: email), forKey: Self.listedKey)
            KeyListing.refusal = nil
            return true
        } catch {
            let said = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
            KeyListing.refusal = said.isEmpty ? KeyListing.noAnswer : said
            return false
        }
    }

    /// Forget that this phone's key is listed: the fleet said the minter does
    /// not hold it (`not_listed`), so the mark kept here is stale, and nothing
    /// is signed until it is listed again.
    func forgetListed() {
        UserDefaults.standard.removeObject(forKey: Self.listedKey)
    }
}

/// WHETHER THIS PHONE'S KEY IS LISTED, as You › GitHub says it beside the
/// GitHub sign-in, and why turning operator access on stopped when it is not.
/// The same sentences as Android (DeviceSigning.kt, `KeyListing`), which
/// test/helpers/key-listing-words.js holds both to.
enum KeyListing {
    static let listed = "This phone's key is listed, so your machines can check what it signs."
    static let notYet = "This phone's key is not listed yet, so it signs nothing."
    static let refusedLead = "This phone's key is not listed, so it signs nothing."
    static let listing = "Listing this phone's key…"
    static let listKey = "List this phone's key"
    static let grantLead = "This phone's key could not be listed, so operator access is still off."
    static let noAnswer = "The vault did not answer."

    /// What the last listing was refused with, in the vault's own words, or
    /// nil after one that landed. IN MEMORY ONLY: a refusal can name the
    /// address (`address_taken`), which UserDefaults already holds once as
    /// `signedInAs` and is kept out of a second time (CodeQL).
    static var refusal: String?

    /// The line: listed, refused and why, or not yet.
    static func line(listed: Bool, refusal: String?) -> String {
        if listed { return Self.listed }
        if let refusal, !refusal.trimmingCharacters(in: .whitespaces).isEmpty { return "\(refusedLead) \(refusal)" }
        return notYet
    }

    /// Why turning operator access on stopped before anything was signed.
    static func grantStopped(_ refusal: String?) -> String {
        let said = refusal?.trimmingCharacters(in: .whitespaces) ?? ""
        return "\(grantLead) \(said.isEmpty ? noAnswer : said)"
    }
}
