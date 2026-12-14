import CryptoKit
import Foundation
import SwiftUI

/// A FLEET OF ITS OWN, AS ITS ADMINS LOOK AFTER IT, under You (protocol 29,
/// docs/tenancy.md): whether the operator who runs the coordinator may look
/// at it, and what they did; whether it is being deleted; and which GitHub
/// organizations its runners are given tokens for. OperatorAccess.kt is the
/// same on Android, in the same sentences
/// (test/helpers/operator-access-words.js).
///
/// OPERATOR ACCESS IS OFF UNTIL AN ADMIN SIGNS IT ON. The grant is signed
/// here with this phone's own key (DeviceKey), over the bytes
/// src/fleet/protocol/operator-grant.js builds, for one level and one of
/// three lengths, and the coordinator keeps the signature as evidence of who
/// allowed it. It checks the grant on every request the operator makes, so
/// the end is the end; Turn off now ends it sooner.
///
/// A STATE THIS PHONE COULD NOT READ IS SAID AS UNKNOWN (C-5). A failed
/// request, a timeout and a coordinator that does not know the route are all
/// "unknown" with Try again, and never "Off": off is a claim, and only the
/// coordinator's answer makes it.
///
/// BUTTONS ONLY WHERE THE ACTION EXISTS (C-2): a member sees the state and
/// nothing to press, and an admin sees the one action the state allows.
enum OperatorAccess {
    // MARK: - words, the same on Android

    static let sectionTitle = "Operator access"
    static let off = "Off. The operator cannot see or change this fleet."
    static let turnOn = "Turn on…"
    static let turnOff = "Turn off now"
    static let unknown = "Whether operator access is on is unknown."
    static let tryAgain = "Try again"
    static let look = "Look"
    static let fix = "Look and fix"
    static let lookBody = "The operator can see this fleet's machines, sessions and their states, events, people, budgets and tasks. Not what any session says or holds, and nothing changes."
    static let fixBody = "Everything Look shows, and the operator can stop a session, remove a machine, update, upgrade or reboot one that does not pin its admins, cancel a pin and send an invitation again. Never start or read a session, or touch anybody's sign-ins."
    static let footnote = "The operator runs this coordinator and could change the code that keeps this promise. Machines that pin their own admins and set FLEETWRIGHT_REQUIRE_SIGNED=all take nothing from the operator either way."
    static let sheetTitle = "Turn on operator access"
    static let levelHead = "What the operator may do"
    static let durationHead = "For how long"
    static let oneHour = "1 hour"
    static let oneDay = "24 hours"
    static let oneWeek = "7 days"
    static let turnOnButton = "Turn on"
    static let cancel = "Cancel"
    static let notSigned = "This phone could not sign the grant, so operator access is still off."
    static let noFleetId = "This fleet did not say its id, so this phone cannot make a grant for it."
    static let auditTitle = "What the operator did"
    static let auditEmpty = "Nothing yet."
    static let auditUnknown = "What the operator did is unknown."
    static let auditMore = "Show older"
    static let auditExpired = "Operator access ended."
    static let auditDone = "done"
    static let auditAlready = "nothing to change"
    static let auditRefusedOff = "refused: operator access was off"
    static let auditRefusedLevel = "refused: that needs Look and fix"
    static let auditRefusedNever = "refused: operator access never reaches that"
    static let auditNotInvited = "done, no invitation sent"
    /// On, and who turned it on; with nobody to name, the sentence ends at the time.
    static func on(level: String, until: String, by: String) -> String {
        by.isEmpty ? "On: \(level), until \(until)." : "On: \(level), until \(until), turned on by \(by)."
    }
    static func grantEnds(_ until: String) -> String { "Ends \(until)." }
    static func auditLine(_ time: String, _ rest: String) -> String { "\(time) · \(rest)" }
    static func auditGranted(_ who: String, _ level: String) -> String { "\(who) turned operator access on, at \(level)." }
    static func auditRefusedGrant(_ who: String) -> String { "\(who) tried to turn operator access on, and the grant was refused." }
    static func auditRevoked(_ who: String) -> String { "\(who) turned operator access off." }
    static func auditRefused(_ code: String) -> String { "refused (\(code))" }
    /// The same read or refusal again within a minute is one row, with how many and the last.
    static func auditRepeated(_ rest: String, _ count: Int, _ last: String) -> String { "\(rest) ×\(count), last at \(last)" }
    static func answered(_ status: Int) -> String { "The request came back with status \(status)." }
    /// A refusal's code, `error.code`, or nil from a reply that carried none.
    static func code(_ data: Data) -> String? {
        ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any])
            .flatMap { $0["error"] as? [String: Any] }
            .flatMap { $0["code"] as? String }
    }

    /// A level as a person reads it.
    static func levelName(_ level: String?) -> String { level == "fix" ? fix : look }

    // MARK: - the grant

    /// The lengths a grant can have, as operator-grant.js GRANT_DURATIONS_MS
    /// has them, and what each is called.
    static let durations = [Length(name: oneHour, ms: 3_600_000), Length(name: oneDay, ms: 86_400_000), Length(name: oneWeek, ms: 604_800_000)]

    struct Length: Identifiable {
        let name: String
        let ms: Int
        var id: Int { ms }
    }

    /// What is signed: `{ v, fleet, level, from, until, by, nonce }`, from
    /// now, for `ms`, in this admin's name. Pure, so OperatorGrantTests can
    /// hold it to test/fixtures/parity/operator-grant.json.
    static func grant(fleet: String, level: String, ms: Int, by: String, now: Date, nonce: String) -> [String: Any] {
        let from = Int((now.timeIntervalSince1970 * 1000).rounded())
        return ["v": 1, "fleet": fleet, "level": level, "from": from, "until": from + ms,
                "by": by.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), "nonce": nonce]
    }

    /// The bytes a grant is signed over (operator-grant.js `grantInput`).
    static func grantInput(_ grant: [String: Any]) -> String {
        IntentSigning.signingInput("operator-grant", grant)
    }

    /// The grant, its signature and the key that checks it, as POST
    /// /api/operator takes them.
    static func signed(_ grant: [String: Any], with key: DeviceKey) throws -> [String: Any] {
        let sig = try key.sign(grantInput(grant))
        return ["grant": grant, "sig": sig, "kid": key.kid, "key": key.jwk]
    }

    /// Sixteen random bytes, base64url: what makes two grants made in the
    /// same millisecond two grants.
    static func nonce() -> String {
        SymmetricKey(size: .bits128).withUnsafeBytes { Seal.b64(Data($0)) }
    }

    // MARK: - reading the answer

    /// What a reply to `GET /api/operator` says: the coordinator's answer, or
    /// that this phone does not know. Pure, so OperatorGrantTests holds it as
    /// Android's test holds `OperatorAccess.read`. A 404 is unknown here; the
    /// one case where it is not (a coordinator with no fleets at all) needs
    /// /api/me, and FleetOfItsOwn asks it.
    enum Read: Equatable {
        case known(Fleet.OperatorAccessReply)
        case unknown(String)
    }

    static func read(status: Int, data: Data) -> Read {
        guard status == 200, let reply = try? JSONDecoder().decode(Fleet.OperatorAccessReply.self, from: data), reply.ok == true else {
            return .unknown(said(status: status, data: data))
        }
        return .known(reply)
    }

    /// Why a reply was not the answer: the coordinator's own sentence when it
    /// sent one ("This fleet is suspended.", "This fleet was deleted."), and
    /// its status otherwise.
    static func said(status: Int, data: Data) -> String {
        struct Said: Decodable { let text: String? }
        let text = (try? JSONDecoder().decode(Said.self, from: data))?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return text.isEmpty ? answered(status) : text
    }

    /// A fleet that answers everything with one sentence, suspended (503) or
    /// deleted (410): said once, in place of every section's own unknown.
    static func halted(status: Int, data: Data) -> String? {
        guard status == 503 || status == 410 else { return nil }
        return said(status: status, data: data)
    }

    /// One row of what the operator did, as a sentence. The operator's own
    /// requests name the operator, what was asked and how it ended; an
    /// admin's grant and revoke, and an expiry, are said as what happened,
    /// with nobody put in the operator's place.
    static func auditLine(_ row: Fleet.OperatorAuditRow) -> String {
        let time = moment(row.at)
        let target = row.target ?? ""
        let rest: String
        if let by = row.by, !by.isEmpty {
            let what = [row.route, targetWords(row)].filter { !$0.isEmpty }.joined(separator: " ")
            rest = [by, what, resultWords(row.result)].filter { !$0.isEmpty }.joined(separator: " · ")
        } else {
            switch row.route {
            case "grant": rest = row.result.hasPrefix("bad_grant") ? auditRefusedGrant(target) : auditGranted(target, levelName(row.level))
            case "revoke": rest = auditRevoked(target)
            case "expired": rest = auditExpired
            default: rest = [row.route, targetWords(row), resultWords(row.result)].filter { !$0.isEmpty }.joined(separator: " · ")
            }
        }
        if let count = row.count, count > 1 {
            return auditLine(time, auditRepeated(rest, count, moment(row.lastAt)))
        }
        return auditLine(time, rest)
    }

    /// What a row was about: a scheduled deletion's day in this phone's
    /// time, and anything else as the coordinator wrote it.
    static func targetWords(_ row: Fleet.OperatorAuditRow) -> String {
        let target = row.target ?? ""
        guard row.route == "delete" else { return target }
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let date = f.date(from: target) else { return target }
        return zoned(date.timeIntervalSince1970 * 1000)
    }

    /// How a request ended, in words: done, nothing to change, or refused and why.
    static func resultWords(_ result: String) -> String {
        switch result {
        case "ok", "done", "named", "invited", "scheduled", "cancelled": return auditDone
        case "not_invited": return auditNotInvited
        case "already", "already_admin", "already_made", "none": return auditAlready
        case "operator_access_off": return auditRefusedOff
        case "operator_access_level": return auditRefusedLevel
        case "not_for_operator": return auditRefusedNever
        case "": return ""
        default: return auditRefused(result)
        }
    }

    // MARK: - times

    /// A moment in this phone's own time, the same way Android writes it:
    /// a grant's end, an audit row, a deletion.
    static func moment(_ ms: Double?) -> String {
        guard let ms else { return "" }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "EEE d MMM HH:mm"
        return f.string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    /// A moment with this phone's zone named beside it: the deletion, which
    /// the daily push names in UTC, so the two visibly say the same moment.
    static func zoned(_ ms: Double) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "EEE d MMM HH:mm O"
        return f.string(from: Date(timeIntervalSince1970: ms / 1000))
    }

    /// A day in this phone's own time, for when an organization was added.
    static func day(_ ms: Double) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "EEE d MMM yyyy"
        return f.string(from: Date(timeIntervalSince1970: ms / 1000))
    }
}

/// THE FLEET'S DELETION, as the operator scheduled it or an admin asked for
/// it. A scheduled deletion is drawn first under You, for everybody, with
/// Cancel deletion (which asks first) and Agree to the deletion for an
/// admin; the purge is on its day whatever is agreed, and any admin's cancel
/// stops it.
enum FleetDeletion {
    static let sectionTitle = "Deleting this fleet"
    static let cancel = "Cancel deletion"
    static let agree = "Agree to the deletion"
    static let cancelTitle = "Cancel this fleet's deletion?"
    static let cancelBody = "Every admin is told it was cancelled. To delete this fleet after all, the operator has to schedule it again, and it then takes another seven days."
    static let keepScheduled = "Keep it scheduled"
    static let whatGoes = "On that day this fleet's list of machines, its people, settings, events and tasks are deleted, and machines that are connected then and up to date are told it is gone. It works as usual until then. To keep a copy, use Export a copy of this fleet under You."
    /// The same for a member, who has no Export: they are told who has.
    static let whatGoesMember = "On that day this fleet's list of machines, its people, settings, events and tasks are deleted, and machines that are connected then and up to date are told it is gone. It works as usual until then. To keep a copy, ask one of this fleet's admins for one."
    static let underWay = "This fleet is being deleted now."
    static let ask = "Ask the operator to delete this fleet…"
    static let askTitle = "Ask the operator to delete this fleet?"
    static let askBody = "The operator can then delete it, seven days after they schedule it, and every admin is told each day until then. Take a copy first with Export a copy of this fleet."
    static let askButton = "Ask the operator"
    static let withdraw = "Withdraw the request"
    static let unknown = "Whether this fleet is being deleted is unknown."
    static func scheduled(_ moment: String) -> String { "This fleet will be deleted on \(moment)." }
    static func agreedBy(_ who: String) -> String { "Agreed to by \(who)." }
    static func asked(_ by: String) -> String { "\(by) asked the operator to delete this fleet." }
}

/// THE GITHUB ORGANIZATIONS THIS FLEET'S RUNNERS ARE GIVEN TOKENS FOR, set by
/// its own admins. Adding one asks GitHub for a sign-in made for that add
/// alone, sealed to the minter: the minter checks with it that the person
/// owns the organization and that the app is installed there, then revokes
/// it. The coordinator only carries it. Any admin removes one.
enum GitHubOrgs {
    static let sectionTitle = "GitHub organizations"
    static let about = "This fleet's runners can be given GitHub tokens for these organizations."
    static let none = "None yet."
    static let add = "Add an organization…"
    static let sheetTitle = "Add an organization"
    static let field = "Organization name"
    static let why = "GitHub asks you to sign in, so this fleet can check that you are an owner of the organization and that Fleetwright's GitHub App is installed on it."
    static let signInAndAdd = "Sign in to GitHub and add"
    static let working = "Checking with GitHub…"
    static let remove = "Remove"
    static let unknown = "Which GitHub organizations this fleet uses is unknown."
    static let noSignIn = "This fleet cannot start a GitHub sign-in."
    static let noFleetId = "This fleet did not say which fleet it is, so nothing was added. Try again."
    static func addedBy(_ by: String, _ day: String) -> String { "Added by \(by) on \(day)" }
    static func removeAsk(_ org: String) -> String { "Stop giving this fleet's runners tokens for \(org)?" }
}

/// WHAT THE SECTIONS KNOW, asked by You and read by FleetOfItsOwnSections and
/// ScheduledDeletionSection. Held outside them on purpose: they draw nothing
/// until the coordinator says something applies, and a SwiftUI modifier runs
/// only on what is drawn, so a view holding its own loading would never ask.
@MainActor @Observable
final class FleetOfItsOwn {
    var access: Fleet.OperatorAccessReply?
    /// Why operator access could not be read: said as unknown, never as off.
    var accessFailed: String?
    var audit: [Fleet.OperatorAuditRow]?
    /// Whether there are older rows than the ones shown.
    var auditMore = false
    var auditFailed: String?
    var deletion: Fleet.DeletionReply?
    var deletionFailed: String?
    var orgs: Fleet.GitHubOrgsReply?
    var orgsFailed: String?
    /// The one sentence a suspended or deleted fleet answers everything
    /// with, said once in place of each section's unknown.
    var halted: String?
    /// Asks again when a grant shown as on reaches its end, so the screen
    /// does not go on saying on after the coordinator stopped honouring it.
    private var expiry: Task<Void, Never>?
    /// The end it last asked again at. Still reported after that, the
    /// phone's clock is ahead of the coordinator's, and it asks less often.
    private var askedAtEnd: Double?
    /// An older page being asked for: one at a time, so two taps add it once.
    private(set) var loadingOlder = false

    func load(_ settings: Settings) async {
        guard settings.configured, !Demo.isActive(settings.coordinatorURL) else {
            access = nil; accessFailed = nil; audit = nil; auditFailed = nil; auditMore = false
            deletion = nil; deletionFailed = nil; orgs = nil; orgsFailed = nil; halted = nil
            expiry?.cancel()
            return
        }
        await loadAccess(settings)
        await loadDeletion(settings)
        if settings.showsAdmin && halted == nil {
            await loadOrgs(settings)
        } else {
            orgs = nil
            orgsFailed = nil
        }
    }

    /// Whether the operator may look. Anything but the coordinator's answer
    /// is unknown, with one exception: a 404 from a coordinator whose
    /// /api/me names no fleet is one with no operator at all, an older
    /// self-hosted one, and draws nothing.
    func loadAccess(_ settings: Settings) async {
        let fleet = Fleet(settings: settings)
        do {
            let got = try await fleet.operatorAccess()
            if got.status == 404, await fleet.saysNoFleet() {
                // EVERY ANSWER SAYS WHETHER THE FLEET IS STOPPED (C-5): a
                // sentence from an earlier load is not left standing.
                withAnimation(Design.Motion.change) { halted = nil }
                show(nil, failed: nil)
                return
            }
            // SUSPENDED OR DELETED: one sentence, the fleet's, and nothing
            // else is asked of it as if it might answer.
            let stopped = OperatorAccess.halted(status: got.status, data: got.data)
            withAnimation(Design.Motion.change) { halted = stopped }
            if stopped != nil {
                show(nil, failed: nil)
                audit = nil
                auditFailed = nil
                return
            }
            switch OperatorAccess.read(status: got.status, data: got.data) {
            case .unknown(let why):
                show(nil, failed: why)
            case .known(let reply):
                show(reply, failed: nil)
                watchExpiry(reply, settings)
                if settings.showsAdmin && reply.applies == true {
                    await loadAudit(settings)
                } else {
                    audit = nil
                    auditFailed = nil
                }
            }
        } catch {
            // NOT ASKED IS NOT STILL STOPPED: the earlier sentence goes, and
            // the reason this load failed is said instead.
            withAnimation(Design.Motion.change) { halted = nil }
            show(nil, failed: error.localizedDescription)
        }
    }

    func show(_ reply: Fleet.OperatorAccessReply?, failed: String?) {
        withAnimation(Design.Motion.change) {
            access = reply
            accessFailed = failed
        }
    }

    private func watchExpiry(_ reply: Fleet.OperatorAccessReply, _ settings: Settings) {
        expiry?.cancel()
        guard reply.on == true, let until = reply.until else { return }
        // ASKED AT THIS END ALREADY and still on: the coordinator's clock is
        // behind this phone's. Ask again in a minute, not every second.
        let again = askedAtEnd == until
        let wait = again ? 60 : max(1, until / 1000 - Date().timeIntervalSince1970 + 1)
        expiry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(wait))
            guard !Task.isCancelled else { return }
            self?.askedAtEnd = until
            await self?.loadAccess(settings)
        }
    }

    /// The newest rows; `older` adds the page before the oldest shown.
    func loadAudit(_ settings: Settings, older: Bool = false) async {
        if older {
            guard !loadingOlder else { return }
            loadingOlder = true
        }
        defer { if older { loadingOlder = false } }
        let before = older ? audit?.last?.seq : nil
        do {
            let got = try await Fleet(settings: settings).operatorAudit(before: before)
            guard got.status == 200, let reply = try? JSONDecoder().decode(Fleet.OperatorAuditReply.self, from: got.data), reply.ok == true else {
                if !older { audit = nil }
                auditFailed = OperatorAccess.said(status: got.status, data: got.data)
                return
            }
            // A ROW ONCE: a page that overlaps what is shown adds only the new rows.
            let shown = Set((older ? (audit ?? []) : []).map(\.seq))
            audit = (older ? (audit ?? []) : []) + (reply.rows ?? []).filter { !shown.contains($0.seq) }
            auditMore = reply.more == true
            auditFailed = nil
        } catch {
            if !older { audit = nil }
            auditFailed = error.localizedDescription
        }
    }

    /// Whether this fleet is being deleted. A coordinator from before the
    /// route (404) has no deletion to show, and draws nothing.
    func loadDeletion(_ settings: Settings) async {
        do {
            let got = try await Fleet(settings: settings).deletion()
            if got.status == 404 {
                deletion = nil
                deletionFailed = nil
                return
            }
            guard got.status == 200, let reply = try? JSONDecoder().decode(Fleet.DeletionReply.self, from: got.data), reply.ok == true else {
                deletion = nil
                // Said once already, when the fleet is suspended or deleted.
                deletionFailed = halted == nil ? OperatorAccess.said(status: got.status, data: got.data) : nil
                return
            }
            withAnimation(Design.Motion.change) {
                deletion = reply
                deletionFailed = nil
            }
        } catch {
            deletion = nil
            deletionFailed = error.localizedDescription
        }
    }

    /// The organizations, for an admin. A coordinator from before the route
    /// (404) has none to show.
    func loadOrgs(_ settings: Settings) async {
        do {
            let got = try await Fleet(settings: settings).githubOrgs()
            if got.status == 404 || got.status == 403 {
                orgs = nil
                orgsFailed = nil
                return
            }
            guard got.status == 200, let reply = try? JSONDecoder().decode(Fleet.GitHubOrgsReply.self, from: got.data), reply.ok == true else {
                orgs = nil
                orgsFailed = OperatorAccess.said(status: got.status, data: got.data)
                return
            }
            withAnimation(Design.Motion.change) {
                orgs = reply
                orgsFailed = nil
            }
        } catch {
            orgs = nil
            orgsFailed = error.localizedDescription
        }
    }

    /// One deletion action, and the state it came back with; the refusal's
    /// own sentence when it was refused.
    func deletionAct(_ settings: Settings, _ call: (Fleet) async throws -> (data: Data, status: Int)) async -> String? {
        do {
            let got = try await call(Fleet(settings: settings))
            let reply = try? JSONDecoder().decode(Fleet.DeletionReply.self, from: got.data)
            guard got.status == 200, let reply, reply.ok == true else {
                return reply?.text ?? OperatorAccess.answered(got.status)
            }
            withAnimation(Design.Motion.change) { deletion = reply }
            return nil
        } catch {
            return error.localizedDescription
        }
    }
}

/// A SCHEDULED DELETION, FIRST UNDER YOU: trouble comes forward
/// (docs/design-system.md). The moment in this phone's own time, what goes
/// and that the fleet works until then, who agreed, and for an admin Cancel
/// deletion, which asks first, and Agree to the deletion, which records
/// consent and changes nothing else.
struct ScheduledDeletionSection: View {
    let settings: Settings
    let model: FleetOfItsOwn

    @State private var cancelling = false
    @State private var busy = false
    @State private var failed: String?

    private var admin: Bool { settings.showsAdmin }
    private var me: String { settings.signedInAs.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }

    var body: some View {
        if let d = model.deletion, d.applies == true, let deleting = d.deleting {
            let agreed = deleting.confirmedBy ?? []
            Section {
                Text(FleetDeletion.scheduled(OperatorAccess.zoned(deleting.purgeAt)))
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.attention)
                if deleting.purging == true {
                    // UNDER WAY: nothing left to cancel or agree to.
                    Text(FleetDeletion.underWay)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.bad)
                } else {
                    Text(admin ? FleetDeletion.whatGoes : FleetDeletion.whatGoesMember)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if !agreed.isEmpty {
                    Text(FleetDeletion.agreedBy(agreed.joined(separator: ", ")))
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
                if admin && deleting.purging != true {
                    Button(FleetDeletion.cancel) { cancelling = true }
                        .buttonStyle(.fleetQuiet)
                        .disabled(busy)
                        .confirmationDialog(FleetDeletion.cancelTitle, isPresented: $cancelling, titleVisibility: .visible) {
                            Button(FleetDeletion.cancel) { Task { await act { try await $0.cancelDeletion() } } }
                            Button(FleetDeletion.keepScheduled, role: .cancel) {}
                        } message: {
                            Text(FleetDeletion.cancelBody)
                        }
                    if !agreed.contains(me) {
                        Button(FleetDeletion.agree) { Task { await act { try await $0.confirmDeletion() } } }
                            .buttonStyle(.fleetQuiet)
                            .disabled(busy)
                    }
                }
                if let failed {
                    Text(failed)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.bad)
                        .textSelection(.enabled)
                        .transition(.opacity)
                }
            } header: {
                SectionHead(FleetDeletion.sectionTitle)
            }
            .animation(Design.Motion.change, value: d)
            .animation(Design.Motion.change, value: failed)
        }
    }

    @MainActor
    private func act(_ call: (Fleet) async throws -> (data: Data, status: Int)) async {
        busy = true
        defer { busy = false }
        failed = await model.deletionAct(settings, call)
    }
}

/// The sections under You, each drawn only once the coordinator said it
/// applies: operator access (with what the operator did, for an admin), an
/// admin's way to ask for a deletion when none is scheduled, and the
/// fleet's GitHub organizations (admins only). A fleet the coordinator was
/// made for, and every fleet in single mode, says they do not apply, and
/// then nothing is drawn. A scheduled deletion is ScheduledDeletionSection,
/// at the top.
struct FleetOfItsOwnSections: View {
    let settings: Settings
    /// What the coordinator said, asked by You (FleetOfItsOwn).
    let model: FleetOfItsOwn

    @State private var granting = false
    @State private var addingOrg = false
    @State private var askingDelete = false
    @State private var removing: String?
    @State private var busy = false
    /// What the last action came back with, under the section it was in.
    @State private var said: (section: String, text: String, bad: Bool)?

    private var admin: Bool { settings.showsAdmin }

    var body: some View {
        // A FLEET THAT ANSWERS EVERYTHING WITH ONE SENTENCE, suspended or
        // deleted: that sentence once, in operator access's place, and not an
        // unknown under every heading.
        if let halted = model.halted {
            Section {
                Text(halted)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.bad)
                    .textSelection(.enabled)
            } header: {
                SectionHead(OperatorAccess.sectionTitle)
            }
        } else {
            operatorSection
            if admin && model.access?.applies == true { auditSection }
        }
        deletionSection
        if admin && model.halted == nil { orgsSection }
    }

    // MARK: - operator access

    @ViewBuilder private var operatorSection: some View {
        if let a = model.access, a.applies == true {
            Section {
                if a.on == true {
                    Text(OperatorAccess.on(level: OperatorAccess.levelName(a.level), until: OperatorAccess.moment(a.until), by: a.grantedBy ?? ""))
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.attention)
                    if admin {
                        Button(OperatorAccess.turnOff, role: .destructive) { Task { await turnOff() } }
                            .buttonStyle(.fleetQuiet)
                            .disabled(busy)
                    }
                } else {
                    Text(OperatorAccess.off).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                    if admin {
                        // THE SHEET ON THE BUTTON THAT OPENS IT, which is
                        // there whenever it can be opened; on a Section a
                        // modifier is given to each of its rows.
                        Button(OperatorAccess.turnOn) { granting = true }
                            .buttonStyle(.fleetQuiet)
                            .disabled(busy)
                            .sheet(isPresented: $granting) {
                                OperatorGrantSheet(settings: settings) { reply in
                                    model.show(reply, failed: nil)
                                    Task { await model.loadAccess(settings) }
                                }
                            }
                    }
                }
                saidLine("operator")
            } header: {
                SectionHead(OperatorAccess.sectionTitle)
            } footer: {
                Text(OperatorAccess.footnote).fleetType(.micro).foregroundStyle(Design.Palette.inkDim)
            }
            .animation(Design.Motion.change, value: a)
        } else if let accessFailed = model.accessFailed {
            Section {
                unknownLine(OperatorAccess.unknown, why: accessFailed)
                Button(OperatorAccess.tryAgain) { Task { await model.loadAccess(settings) } }
                    .buttonStyle(.fleetQuiet)
            } header: {
                SectionHead(OperatorAccess.sectionTitle)
            }
        }
    }

    @ViewBuilder private var auditSection: some View {
        if let audit = model.audit {
            Section {
                if audit.isEmpty {
                    Text(OperatorAccess.auditEmpty).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                } else {
                    ForEach(audit) { row in
                        Text(OperatorAccess.auditLine(row))
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.ink)
                            .textSelection(.enabled)
                    }
                }
                // MORE THAN FITS ON ONE PAGE IS SAID, never cut off quietly.
                if model.auditMore {
                    Button(OperatorAccess.auditMore) { Task { await model.loadAudit(settings, older: true) } }
                        .buttonStyle(.fleetQuiet)
                        .disabled(model.loadingOlder)
                }
                if let auditFailed = model.auditFailed {
                    unknownLine(OperatorAccess.auditUnknown, why: auditFailed)
                }
            } header: {
                SectionHead(OperatorAccess.auditTitle)
            }
            .animation(Design.Motion.change, value: audit)
        } else if let auditFailed = model.auditFailed {
            Section {
                unknownLine(OperatorAccess.auditUnknown, why: auditFailed)
                Button(OperatorAccess.tryAgain) { Task { await model.loadAudit(settings) } }
                    .buttonStyle(.fleetQuiet)
            } header: {
                SectionHead(OperatorAccess.auditTitle)
            }
        }
    }

    // MARK: - deletion, before one is scheduled

    @ViewBuilder private var deletionSection: some View {
        if let d = model.deletion, d.applies == true {
            if d.deleting == nil && admin {
                Section {
                    if let asked = d.requested {
                        Text(FleetDeletion.asked(asked.by ?? "")).fleetType(.label).foregroundStyle(Design.Palette.ink)
                        Button(FleetDeletion.withdraw) { Task { await deletionAct { try await $0.withdrawDeletionAsk() } } }
                            .buttonStyle(.fleetQuiet)
                            .disabled(busy)
                    } else {
                        Button(FleetDeletion.ask, role: .destructive) { askingDelete = true }
                            .buttonStyle(.fleetQuiet)
                            .disabled(busy)
                            .confirmationDialog(FleetDeletion.askTitle, isPresented: $askingDelete, titleVisibility: .visible) {
                                Button(FleetDeletion.askButton, role: .destructive) { Task { await deletionAct { try await $0.askDeletion() } } }
                            } message: {
                                Text(FleetDeletion.askBody)
                            }
                    }
                    saidLine("deletion")
                } header: {
                    SectionHead(FleetDeletion.sectionTitle)
                }
                .animation(Design.Motion.change, value: d)
            }
        } else if admin, let deletionFailed = model.deletionFailed {
            Section {
                unknownLine(FleetDeletion.unknown, why: deletionFailed)
                Button(OperatorAccess.tryAgain) { Task { await model.loadDeletion(settings) } }
                    .buttonStyle(.fleetQuiet)
            } header: {
                SectionHead(FleetDeletion.sectionTitle)
            }
        }
    }

    // MARK: - organizations

    @ViewBuilder private var orgsSection: some View {
        if let o = model.orgs, o.applies == true {
            let list = o.orgs ?? []
            Section {
                Text(GitHubOrgs.about).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                if list.isEmpty {
                    Text(GitHubOrgs.none).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
                ForEach(list) { org in
                    HStack {
                        VStack(alignment: .leading, spacing: Design.Space.hair) {
                            Text(org.org).foregroundStyle(Design.Palette.ink)
                            if let by = org.addedBy, let at = org.addedAt {
                                Text(GitHubOrgs.addedBy(by, OperatorAccess.day(at)))
                                    .fleetType(.label)
                                    .foregroundStyle(Design.Palette.inkDim)
                            }
                        }
                        Spacer(minLength: Design.Space.insideTight)
                        Button(GitHubOrgs.remove, role: .destructive) { removing = org.org }
                            .buttonStyle(.fleetQuiet)
                            .frame(minHeight: 44)
                            .disabled(busy)
                    }
                }
                // The sheet, and the question before a removal, on the one
                // button this section always has.
                Button(GitHubOrgs.add) { addingOrg = true }
                    .buttonStyle(.fleetQuiet)
                    .disabled(busy)
                    .sheet(isPresented: $addingOrg) {
                        AddGitHubOrgSheet(settings: settings) { reply in
                            withAnimation(Design.Motion.change) { model.orgs = reply }
                        }
                    }
                    .confirmationDialog(GitHubOrgs.removeAsk(removing ?? ""), isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
                                        titleVisibility: .visible, presenting: removing) { org in
                        Button(GitHubOrgs.remove, role: .destructive) { Task { await removeOrg(org) } }
                    }
                saidLine("orgs")
            } header: {
                SectionHead(GitHubOrgs.sectionTitle)
            }
            .animation(Design.Motion.change, value: o)
        } else if let orgsFailed = model.orgsFailed {
            Section {
                unknownLine(GitHubOrgs.unknown, why: orgsFailed)
                Button(OperatorAccess.tryAgain) { Task { await model.loadOrgs(settings) } }
                    .buttonStyle(.fleetQuiet)
            } header: {
                SectionHead(GitHubOrgs.sectionTitle)
            }
        }
    }

    // MARK: - pieces

    @ViewBuilder private func unknownLine(_ sentence: String, why: String) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            Text(sentence).fleetType(.label).foregroundStyle(Design.Palette.bad)
            Text(why)
                .fleetType(.micro)
                .foregroundStyle(Design.Palette.inkDim)
                .textSelection(.enabled)
        }
    }

    @ViewBuilder private func saidLine(_ section: String) -> some View {
        if let said, said.section == section, !said.text.isBlank {
            Text(said.text)
                .fleetType(.label)
                .foregroundStyle(said.bad ? Design.Palette.bad : Design.Palette.inkDim)
                .fixedSize(horizontal: false, vertical: true)
                .textSelection(.enabled)
                .transition(.opacity)
        }
    }

    // MARK: - asking

    @MainActor
    private func turnOff() async {
        busy = true
        defer { busy = false }
        do {
            let got = try await Fleet(settings: settings).revokeOperator()
            switch OperatorAccess.read(status: got.status, data: got.data) {
            case .known(let reply):
                model.show(reply, failed: nil)
                withAnimation(Design.Motion.change) { said = nil }
                await model.loadAudit(settings)
            case .unknown(let why):
                let text = (try? JSONDecoder().decode(Fleet.OperatorAccessReply.self, from: got.data))?.text ?? why
                withAnimation(Design.Motion.change) { said = ("operator", text, true) }
            }
        } catch {
            withAnimation(Design.Motion.change) { said = ("operator", error.localizedDescription, true) }
        }
    }

    @MainActor
    private func deletionAct(_ call: (Fleet) async throws -> (data: Data, status: Int)) async {
        busy = true
        defer { busy = false }
        let refused = await model.deletionAct(settings, call)
        withAnimation(Design.Motion.change) { said = refused.map { ("deletion", $0, true) } }
    }

    @MainActor
    private func removeOrg(_ org: String) async {
        busy = true
        defer { busy = false }
        do {
            let got = try await Fleet(settings: settings).removeGitHubOrg(org)
            let reply = try? JSONDecoder().decode(Fleet.GitHubOrgsReply.self, from: got.data)
            guard got.status == 200, let reply, reply.ok == true else {
                withAnimation(Design.Motion.change) { said = ("orgs", reply?.text ?? OperatorAccess.answered(got.status), true) }
                return
            }
            withAnimation(Design.Motion.change) {
                model.orgs = reply
                said = ("orgs", reply.text ?? "", false)
            }
        } catch {
            withAnimation(Design.Motion.change) { said = ("orgs", error.localizedDescription, true) }
        }
    }
}

/// TURNING OPERATOR ACCESS ON: a level, a length, and the grant signed here.
/// Look is chosen until an admin chooses more, and an hour until they choose
/// longer.
struct OperatorGrantSheet: View {
    let settings: Settings
    let done: (Fleet.OperatorAccessReply) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var level = "look"
    @State private var ms = 3_600_000
    @State private var busy = false
    @State private var failed: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    choice(OperatorAccess.look, OperatorAccess.lookBody, picked: level == "look") { level = "look" }
                    choice(OperatorAccess.fix, OperatorAccess.fixBody, picked: level == "fix") { level = "fix" }
                } header: {
                    SectionHead(OperatorAccess.levelHead)
                }
                Section {
                    ForEach(OperatorAccess.durations) { d in
                        choice(d.name, nil, picked: ms == d.ms) { ms = d.ms }
                    }
                    // WHEN IT ENDS, before it is turned on, in this phone's time.
                    Text(OperatorAccess.grantEnds(OperatorAccess.moment(Date().timeIntervalSince1970 * 1000 + Double(ms))))
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                        .contentTransition(.opacity)
                        .animation(Design.Motion.change, value: ms)
                } header: {
                    SectionHead(OperatorAccess.durationHead)
                } footer: {
                    Text(OperatorAccess.footnote).fleetType(.micro).foregroundStyle(Design.Palette.inkDim)
                }
                Section {
                    Button(OperatorAccess.turnOnButton) { Task { await turnOn() } }
                        .buttonStyle(.fleetPrimary)
                        .disabled(busy)
                    if let failed {
                        Text(failed)
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.bad)
                            .textSelection(.enabled)
                            .transition(.opacity)
                    }
                }
                .animation(Design.Motion.change, value: failed)
            }
            .fleetPage()
            .navigationTitle(OperatorAccess.sheetTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(OperatorAccess.cancel) { dismiss() }
                }
            }
        }
    }

    /// One choice of several: the whole row is the target, and the one
    /// chosen says so in words as well as with a mark.
    @ViewBuilder private func choice(_ title: String, _ body: String?, picked: Bool, _ pick: @escaping () -> Void) -> some View {
        Button(action: pick) {
            HStack(alignment: .top, spacing: Design.Space.insideTight) {
                VStack(alignment: .leading, spacing: Design.Space.hair) {
                    Text(title).fleetType(.bodyStrong).foregroundStyle(Design.Palette.ink)
                    if let body {
                        Text(body)
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                Spacer(minLength: Design.Space.insideTight)
                if picked {
                    Image(systemName: "checkmark").foregroundStyle(Design.Palette.accent).accessibilityHidden(true)
                }
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(picked ? .isSelected : [])
    }

    /// Make the grant for this fleet and this admin, sign it with this
    /// phone's key, and send it. Nothing is sent that is not signed.
    @MainActor
    private func turnOn() async {
        busy = true
        defer { busy = false }
        let fleet = Fleet(settings: settings)
        // THE REAL CAUSE when /api/me did not come back: the network's words,
        // not "this fleet did not say".
        let named = await fleet.fleetIdOrWhy()
        guard let id = named.id else {
            failed = named.why ?? OperatorAccess.noFleetId
            return
        }
        // THIS PHONE'S KEY, LISTED FIRST. The fleet takes a grant only from a
        // key its admin listed, and this signed and sent whatever the minter
        // held, so a phone signed in to GitHub whose key had never been
        // listed was refused with nothing here saying why. Listed now,
        // whatever the ten minutes say; when that is refused and this phone
        // has never had it listed, the vault's own reason is the line and
        // nothing is sent.
        let signing = DeviceSigning(settings: settings)
        let listed = await signing.listNow(fleet)
        if !listed && !signing.signs {
            failed = KeyListing.grantStopped(KeyListing.refusal)
            return
        }
        let grant = OperatorAccess.grant(fleet: id, level: level, ms: ms, by: settings.signedInAs, now: Date(), nonce: OperatorAccess.nonce())
        guard let key = try? DeviceKey.load(), let signed = try? OperatorAccess.signed(grant, with: key) else {
            failed = OperatorAccess.notSigned
            return
        }
        do {
            let got = try await fleet.grantOperator(signed)
            let reply = try? JSONDecoder().decode(Fleet.OperatorAccessReply.self, from: got.data)
            guard got.status == 200, let reply, reply.ok == true else {
                // THE MINTER DOES NOT HOLD THE KEY this phone marked listed:
                // the mark is stale, and goes, so the next tap lists it again
                // rather than trusting it.
                if OperatorAccess.code(got.data) == "not_listed" { signing.forgetListed() }
                failed = reply?.text ?? OperatorAccess.answered(got.status)
                return
            }
            done(reply)
            dismiss()
        } catch {
            failed = error.localizedDescription
        }
    }
}

/// ADDING AN ORGANIZATION: its name, then a GitHub sign-in made for this add
/// alone, whose code and verifier are sealed to the minter with this fleet's
/// id (Seal.orgProofAAD). The coordinator relays them and cannot open them;
/// the minter checks with GitHub, keeps nothing of the sign-in, and adds the
/// organization.
struct AddGitHubOrgSheet: View {
    let settings: Settings
    let done: (Fleet.GitHubOrgsReply) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var org = ""
    @State private var busy = false
    @State private var failed: String?

    private var name: String { org.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField(GitHubOrgs.field, text: $org)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                        .submitLabel(.go)
                    Text(GitHubOrgs.why)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Section {
                    Button(busy ? GitHubOrgs.working : GitHubOrgs.signInAndAdd) { Task { await add() } }
                        .buttonStyle(.fleetPrimary)
                        .disabled(busy || name.isEmpty)
                    if let failed {
                        Text(failed)
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.bad)
                            .textSelection(.enabled)
                            .transition(.opacity)
                    }
                }
                .animation(Design.Motion.change, value: failed)
            }
            .fleetPage()
            .navigationTitle(GitHubOrgs.sheetTitle)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(OperatorAccess.cancel) { dismiss() }
                }
            }
        }
    }

    @MainActor
    private func add() async {
        busy = true
        defer { busy = false }
        failed = nil
        let fleet = Fleet(settings: settings)
        do {
            // SEALED TO THE MINTER, naming this fleet inside: the fleet that
            // carries it cannot use the code, and the minter adds the
            // organization to no other fleet (src/fleet/minter/org-proof.js).
            let pin = try await PhoneGitHub(settings: settings).minterKey(fleet)
            let named = await fleet.fleetIdOrWhy()
            guard let fleetId = named.id else {
                failed = named.why ?? GitHubOrgs.noFleetId
                return
            }
            let start = try await fleet.githubDeviceStart()
            guard start.ok == true, let clientId = start.clientId, let redirectUri = start.redirectUri else {
                failed = start.text ?? GitHubOrgs.noSignIn
                return
            }
            let back = try await DeviceSignIn.run(
                authorize: "https://github.com/login/oauth/authorize",
                clientId: clientId,
                redirectUri: redirectUri,
                statePrefix: start.statePrefix ?? "d.",
                host: "github"
            )
            let proof: [String: Any] = [
                "v": 1, "org": name, "code": back.code, "verifier": back.verifier, "redirectUri": back.redirectUri,
                "fleet": fleetId, "at": Int(Date().timeIntervalSince1970 * 1000),
            ]
            let got = try await fleet.addGitHubOrg(sealed: try Seal.seal(to: pin, aad: Seal.orgProofAAD, payload: proof))
            let reply = try? JSONDecoder().decode(Fleet.GitHubOrgsReply.self, from: got.data)
            guard got.status == 200, let reply, reply.ok == true else {
                // THE MINTER DOES NOT HOLD THE KEY this phone marked listed:
                // the mark is stale, and goes, so the next tap lists it again
                // rather than trusting it.
                if OperatorAccess.code(got.data) == "not_listed" { signing.forgetListed() }
                failed = reply?.text ?? OperatorAccess.answered(got.status)
                return
            }
            done(reply)
            dismiss()
        } catch {
            failed = error.localizedDescription
        }
    }
}
