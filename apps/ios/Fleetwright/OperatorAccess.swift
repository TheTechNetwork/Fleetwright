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
    static func on(level: String, until: String, by: String) -> String {
        "On: \(level), until \(until), turned on by \(by)."
    }
    static func auditRow(time: String, who: String, route: String, result: String) -> String {
        "\(time) · \(who) · \(route) · \(result)"
    }
    static func answered(_ status: Int) -> String { "The request came back with status \(status)." }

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

    // MARK: - times

    /// When a grant ends, or an audit row happened, in this phone's own time,
    /// the same way Android writes it.
    static func until(_ ms: Double?) -> String {
        guard let ms else { return "" }
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.dateFormat = "EEE d MMM HH:mm"
        return f.string(from: Date(timeIntervalSince1970: ms / 1000))
    }
}

/// THE FLEET'S DELETION, as the operator scheduled it or an admin asked for
/// it. A scheduled deletion is shown to everybody, with Cancel deletion and
/// Confirm for an admin; the purge is on its day whatever is confirmed, and
/// any admin's cancel stops it.
enum FleetDeletion {
    static let sectionTitle = "Deleting this fleet"
    static let cancel = "Cancel deletion"
    static let confirm = "Confirm"
    static let ask = "Ask the operator to delete this fleet…"
    static let askTitle = "Ask the operator to delete this fleet?"
    static let askBody = "The operator can then delete it, seven days after they schedule it, and every admin is told each day until then. Take a copy first with Export a copy of this fleet."
    static let askButton = "Ask the operator"
    static let withdraw = "Withdraw the request"
    static let unknown = "Whether this fleet is being deleted is unknown."
    static func scheduled(_ day: String) -> String { "This fleet will be deleted on \(day)." }
    static func confirmedBy(_ who: String) -> String { "Confirmed by \(who)." }
    static func asked(_ by: String) -> String { "\(by) asked the operator to delete this fleet." }

    /// The day, in UTC, as the daily push writes it (lifecycle.js `dayOf`).
    static func day(_ ms: Double) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "EEE d MMM yyyy"
        return f.string(from: Date(timeIntervalSince1970: ms / 1000))
    }
}

/// THE GITHUB ORGANIZATIONS THIS FLEET'S RUNNERS ARE GIVEN TOKENS FOR, set by
/// its own admins. Adding one asks GitHub for a sign-in made for that add
/// alone: the coordinator checks with it that the person owns the
/// organization and that the app is installed there, then lets it go. Any
/// admin removes one.
enum GitHubOrgs {
    static let sectionTitle = "GitHub organizations"
    static let about = "This fleet's runners can be given GitHub tokens for these organizations."
    static let none = "None yet."
    static let add = "Add an organization…"
    static let sheetTitle = "Add an organization"
    static let field = "Organization name"
    static let why = "GitHub asks you to sign in, so this fleet can check that you are an owner of the organization and that the Fleetwright app is installed on it."
    static let signInAndAdd = "Sign in to GitHub and add"
    static let working = "Checking with GitHub…"
    static let remove = "Remove"
    static let unknown = "Which GitHub organizations this fleet uses is unknown."
    static let noSignIn = "This fleet cannot start a GitHub sign-in."
    static func addedBy(_ by: String, _ day: String) -> String { "Added by \(by) on \(day)" }
    static func removeAsk(_ org: String) -> String { "Stop giving this fleet's runners tokens for \(org)?" }
}

/// WHAT THE THREE SECTIONS KNOW, asked by You and read by
/// FleetOfItsOwnSections. Held outside the sections on purpose: they draw
/// nothing until the coordinator says something applies, and a SwiftUI
/// modifier runs only on what is drawn, so a view holding its own loading
/// would never ask at all.
@MainActor @Observable
final class FleetOfItsOwn {
    var access: Fleet.OperatorAccessReply?
    /// Why operator access could not be read: said as unknown, never as off.
    var accessFailed: String?
    var audit: [Fleet.OperatorAuditRow]?
    var auditFailed: String?
    var deletion: Fleet.DeletionReply?
    var deletionFailed: String?
    var orgs: Fleet.GitHubOrgsReply?
    var orgsFailed: String?

    func load(_ settings: Settings) async {
        guard settings.configured, !Demo.isActive(settings.coordinatorURL) else {
            access = nil; accessFailed = nil; audit = nil; auditFailed = nil
            deletion = nil; deletionFailed = nil; orgs = nil; orgsFailed = nil
            return
        }
        await loadAccess(settings)
        await loadDeletion(settings)
        if settings.showsAdmin {
            await loadOrgs(settings)
        } else {
            orgs = nil
            orgsFailed = nil
        }
    }

    /// Whether the operator may look. Anything but the coordinator's answer
    /// is unknown, a 404 included: an older coordinator's "no such route" is
    /// not an answer about this fleet.
    func loadAccess(_ settings: Settings) async {
        do {
            let got = try await Fleet(settings: settings).operatorAccess()
            guard got.status == 200, let reply = try? JSONDecoder().decode(Fleet.OperatorAccessReply.self, from: got.data), reply.ok == true else {
                access = nil
                accessFailed = OperatorAccess.answered(got.status)
                return
            }
            withAnimation(Design.Motion.change) {
                access = reply
                accessFailed = nil
            }
            if settings.showsAdmin && reply.applies == true {
                await loadAudit(settings)
            } else {
                audit = nil
                auditFailed = nil
            }
        } catch {
            access = nil
            accessFailed = error.localizedDescription
        }
    }

    func loadAudit(_ settings: Settings) async {
        do {
            let got = try await Fleet(settings: settings).operatorAudit()
            guard got.status == 200, let reply = try? JSONDecoder().decode(Fleet.OperatorAuditReply.self, from: got.data), reply.ok == true else {
                audit = nil
                auditFailed = OperatorAccess.answered(got.status)
                return
            }
            audit = reply.rows ?? []
            auditFailed = nil
        } catch {
            audit = nil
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
                deletionFailed = OperatorAccess.answered(got.status)
                return
            }
            deletion = reply
            deletionFailed = nil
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
                orgsFailed = OperatorAccess.answered(got.status)
                return
            }
            orgs = reply
            orgsFailed = nil
        } catch {
            orgs = nil
            orgsFailed = error.localizedDescription
        }
    }
}

/// The three sections under You, each drawn only once the coordinator said
/// it applies: operator access (with what the operator did, for an admin),
/// the fleet's deletion, and its GitHub organizations (admins only). A fleet
/// the coordinator was made for, and every fleet in single mode, says it does
/// not apply, and then nothing is drawn.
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
    private var me: String { settings.signedInAs.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }

    var body: some View {
        operatorSection
        if admin && model.access?.applies == true { auditSection }
        deletionSection
        if admin { orgsSection }
    }

    // MARK: - operator access

    @ViewBuilder private var operatorSection: some View {
        if let a = model.access, a.applies == true {
            Section {
                if a.on == true {
                    Text(OperatorAccess.on(level: OperatorAccess.levelName(a.level), until: OperatorAccess.until(a.until), by: a.grantedBy ?? ""))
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
                                    withAnimation(Design.Motion.change) { model.access = reply }
                                    Task { await model.loadAudit(settings) }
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
                        Text(OperatorAccess.auditRow(time: OperatorAccess.until(row.at), who: row.by ?? row.target ?? "",
                                                     route: row.route, result: row.result))
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.ink)
                            .textSelection(.enabled)
                    }
                }
            } header: {
                SectionHead(OperatorAccess.auditTitle)
            }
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

    // MARK: - deletion

    @ViewBuilder private var deletionSection: some View {
        if let d = model.deletion, d.applies == true {
            if let deleting = d.deleting {
                let confirmed = deleting.confirmedBy ?? []
                Section {
                    Text(FleetDeletion.scheduled(FleetDeletion.day(deleting.purgeAt)))
                        .fleetType(.bodyStrong)
                        .foregroundStyle(Design.Palette.attention)
                    if !confirmed.isEmpty {
                        Text(FleetDeletion.confirmedBy(confirmed.joined(separator: ", ")))
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                    }
                    if admin {
                        Button(FleetDeletion.cancel) { Task { await act("deletion") { try await $0.cancelDeletion() } } }
                            .buttonStyle(.fleetQuiet)
                            .disabled(busy)
                        if !confirmed.contains(me) {
                            Button(FleetDeletion.confirm, role: .destructive) { Task { await act("deletion") { try await $0.confirmDeletion() } } }
                                .buttonStyle(.fleetQuiet)
                                .disabled(busy)
                        }
                    }
                    saidLine("deletion")
                } header: {
                    SectionHead(FleetDeletion.sectionTitle)
                }
                .animation(Design.Motion.change, value: d)
            } else if admin {
                Section {
                    if let asked = d.requested {
                        Text(FleetDeletion.asked(asked.by ?? "")).fleetType(.label).foregroundStyle(Design.Palette.ink)
                        Button(FleetDeletion.withdraw) { Task { await act("deletion") { try await $0.withdrawDeletionAsk() } } }
                            .buttonStyle(.fleetQuiet)
                            .disabled(busy)
                    } else {
                        Button(FleetDeletion.ask, role: .destructive) { askingDelete = true }
                            .buttonStyle(.fleetQuiet)
                            .disabled(busy)
                            .confirmationDialog(FleetDeletion.askTitle, isPresented: $askingDelete, titleVisibility: .visible) {
                                Button(FleetDeletion.askButton, role: .destructive) { Task { await act("deletion") { try await $0.askDeletion() } } }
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
                                Text(GitHubOrgs.addedBy(by, FleetDeletion.day(at)))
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

    @MainActor
    private func turnOff() async {
        busy = true
        defer { busy = false }
        do {
            let got = try await Fleet(settings: settings).revokeOperator()
            let reply = try? JSONDecoder().decode(Fleet.OperatorAccessReply.self, from: got.data)
            guard got.status == 200, let reply, reply.ok == true else {
                withAnimation(Design.Motion.change) { said = ("operator", reply?.text ?? OperatorAccess.answered(got.status), true) }
                return
            }
            withAnimation(Design.Motion.change) {
                model.access = reply
                said = nil
            }
            await model.loadAudit(settings)
        } catch {
            withAnimation(Design.Motion.change) { said = ("operator", error.localizedDescription, true) }
        }
    }

    /// One deletion action, and the state it came back with.
    @MainActor
    private func act(_ section: String, _ call: (Fleet) async throws -> (data: Data, status: Int)) async {
        busy = true
        defer { busy = false }
        do {
            let got = try await call(Fleet(settings: settings))
            let reply = try? JSONDecoder().decode(Fleet.DeletionReply.self, from: got.data)
            guard got.status == 200, let reply, reply.ok == true else {
                withAnimation(Design.Motion.change) { said = (section, reply?.text ?? OperatorAccess.answered(got.status), true) }
                return
            }
            withAnimation(Design.Motion.change) {
                model.deletion = reply
                said = nil
            }
        } catch {
            withAnimation(Design.Motion.change) { said = (section, error.localizedDescription, true) }
        }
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
        guard let id = await fleet.fleetId() else {
            failed = OperatorAccess.noFleetId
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
/// alone, whose code goes to the coordinator to check and is not kept.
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
            let got = try await fleet.addGitHubOrg(name, code: back.code, verifier: back.verifier, redirectUri: back.redirectUri)
            let reply = try? JSONDecoder().decode(Fleet.GitHubOrgsReply.self, from: got.data)
            guard got.status == 200, let reply, reply.ok == true else {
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
