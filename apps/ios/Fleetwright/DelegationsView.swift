import SwiftUI

/// What this person has let the fleet send in their name while they are away
/// (docs/signed-intents.md, "Delegations"), and the one they grant by hand:
/// an MCP client acting for them.
///
/// The others are signed without asking, because each is the person doing
/// something they already chose: keeping machines ready, finishing a sign-in,
/// a request the fleet places. They are listed here because a standing
/// permission nobody can see is one nobody can take back.
///
/// TAKING ONE BACK goes to the minter first. The coordinator carries
/// delegations, so only the minter's list, which boxes check, makes a box
/// refuse it.
///
/// WHOM AN MCP CLIENT MAY START SESSIONS AS IS CHOSEN HERE, AND SIGNED. A
/// session as a member runs on that member's sign-ins, and a box refuses a
/// delegated start as a member the grant does not name. So the members this
/// person may start as (`you.startAs`, the fleet's answer) are each a switch,
/// all off until one is turned on, and the ones that are on go into the grant
/// this phone signs. Nothing is drawn for somebody the fleet lists none for.
/// A delegation that names members says which on its row. A MACHINE FROM
/// BEFORE THE FIELD checks a signature over a grant without it, so it refuses
/// one that names members as badly signed: the switches say so, and what to
/// do, before anybody meets that refusal.
struct DelegationsView: View {
    let settings: Settings

    @State private var delegations: [Fleet.Delegation] = []
    @State private var loaded = false
    @State private var busy = false
    @State private var confirmingRevoke: Fleet.Delegation?
    @State private var result = ""
    /// The members this person may start a session as, as the fleet lists
    /// them. Empty until it answers, and from a fleet older than members.
    @State private var startable: [Fleet.Member] = []
    /// The members the next grant to an MCP client names. None, until chosen.
    @State private var chosen: Set<String> = []
    /// Whether the next grant to an MCP client comes with one for sending
    /// messages (SendWords.grant). Off until turned on, every time.
    @State private var sendToo = false
    /// The delegation whose page is open.
    @State private var opened: Fleet.Delegation?

    var body: some View {
        List {
            Section {
                if delegations.isEmpty {
                    Text(loaded ? "Nothing is delegated. What the app sends now, it signs as it sends it." : "Loading…")
                        .fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
                // A DELEGATION IS A ROW (ListRow), each its own row of the
                // list so the swipe the footer promises still works on it,
                // and its page holds the same Revoke. Nothing here asks
                // anything: each runs until it runs out.
                ForEach(delegations) { d in
                    ListRow(mark: "checkmark.seal", tone: Design.Palette.ok, name: Self.what(d),
                            state: "until \(Self.until(d))",
                            rest: Self.rest(d) + Self.startsAs(d, names: startable),
                            action: { opened = d })
                    .swipeActions {
                        Button("Revoke", role: .destructive) { confirmingRevoke = d }
                    }
                }
                if !result.isBlank {
                    Text(result).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
            } footer: {
                Text("A machine that takes only what you signed takes these in your name until they run out. Swipe to revoke one.")
            }

            Section {
                ForEach(startable) { member in
                    Toggle("Start and steer sessions as \(member.name)", isOn: Binding(
                        get: { chosen.contains(member.id) },
                        set: { on in
                            if on { chosen.insert(member.id) } else { chosen.remove(member.id) }
                        }
                    ))
                    .disabled(busy)
                    .frame(minHeight: 44)
                }
                if !startable.isEmpty {
                    Text(mcpMembersSentence)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(mcpMembersOlderMachine)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                        .fixedSize(horizontal: false, vertical: true)
                }
                // TYPING INTO A RUNNING SESSION IS ASKED FOR BY ITSELF. It is
                // a grant of its own, signed beside the other only with this
                // on, because what it lets a client do is put words into work
                // that is already under way (`send`, protocol 34).
                Toggle(SendWords.grant, isOn: $sendToo)
                    .disabled(busy)
                    .frame(minHeight: 44)
                Text(SendWords.grantHint)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
                // The page's one step forward is the shorter grant; the
                // longer one is the same step, quieter.
                Button("Allow for a day") { Task { await allowMCP(days: 1) } }
                    .buttonStyle(.fleetPrimary)
                    .disabled(busy)
                Button("Allow for a week") { Task { await allowMCP(days: 7) } }
                    .buttonStyle(.fleetQuiet)
                    .disabled(busy)
            } header: {
                SectionHead("An MCP client")
            } footer: {
                Text("Lets an MCP client signed in as you start, read, stop and resume sessions and make machines, on any machine, until it runs out. "
                     + "It cannot reboot or upgrade a machine, or move your credentials.")
            }
        }
        .fleetPage()
        .navigationTitle("Delegations")
        .refreshable { await load() }
        .task { await load() }
        .navigationDestination(item: $opened) { d in
            DelegationPage(delegation: d, line: Self.line(d) + Self.startsAs(d, names: startable)) { await revoke(d) }
        }
        .alert(
            "Revoke this delegation?",
            isPresented: Binding(
                get: { confirmingRevoke != nil },
                set: { if !$0 { confirmingRevoke = nil } }
            )
        ) {
            Button("Cancel", role: .cancel) { confirmingRevoke = nil }
            Button("Revoke", role: .destructive) {
                guard let d = confirmingRevoke else { return }
                confirmingRevoke = nil
                Task { await revoke(d) }
            }
        } message: {
            Text(revokeDelegationSentence)
        }
    }

    /// What a delegation is for, from what it covers.
    ///
    /// A SESSION'S GRANT FIRST: it covers start, peek and stop, three verbs
    /// that would otherwise read as "Sent in your name".
    static func what(_ d: Fleet.Delegation) -> String {
        if d.spawn != nil { return SessionTrees.delegationName }
        if d.verbs.contains("exchange") { return "Finishing a sign-in" }
        if d.verbs == ["vmctl"] { return "Ending machines kept ready" }
        if d.verbs == ["provision"] && d.expires - d.issuedAt > 24 * 3600 * 1000 { return "Making machines kept ready" }
        if d.verbs.count > 8 { return "An MCP client" }
        if d.verbs == Fleet.mcpSendVerbs { return SendWords.grantName }
        return "Sent in your name: \(d.verbs.joined(separator: ", "))"
    }

    /// The rest of its row: for a session's grant, the session it was made
    /// with and its limits; for any other, where it is taken.
    static func rest(_ d: Fleet.Delegation) -> String {
        guard let spawn = d.spawn else { return machines(d) }
        return SessionTrees.delegationRest(session: d.session?.name, perDay: spawn.perDay, depth: spawn.depth)
    }

    /// Its page's line: what its row says, and until when.
    static func line(_ d: Fleet.Delegation) -> String {
        d.spawn == nil ? scope(d) : "\(rest(d)) · until \(until(d))"
    }

    /// Where, and until when.
    static func scope(_ d: Fleet.Delegation) -> String {
        "\(machines(d)) · until \(until(d))"
    }

    /// When it runs out.
    static func until(_ d: Fleet.Delegation) -> String {
        Date(timeIntervalSince1970: d.expires / 1000).formatted(date: .abbreviated, time: .shortened)
    }

    /// Where it is taken.
    static func machines(_ d: Fleet.Delegation) -> String {
        d.hosts == ["*"] ? "any machine" : d.hosts.joined(separator: ", ")
    }

    /// Whom a delegation may start sessions as, for the end of its row: by
    /// name where this page has the name, by id where it does not. Empty for
    /// a delegation that names nobody.
    static func startsAs(_ d: Fleet.Delegation, names: [Fleet.Member]) -> String {
        let ids = d.members ?? []
        if ids.isEmpty { return "" }
        let said = ids.map { id in names.first { $0.id == id }?.name ?? id }
        return " · starts and steers sessions as \(said.joined(separator: ", "))"
    }

    @MainActor
    private func allowMCP(days: Int) async {
        busy = true
        defer { busy = false }
        do {
            let reply = try await Fleet(settings: settings).allowMCP(days: days, members: Array(chosen), send: sendToo)
            result = reply.text ?? ""
        } catch {
            result = error.localizedDescription
        }
        await load()
    }

    @MainActor
    private func revoke(_ d: Fleet.Delegation) async {
        do {
            result = try await Fleet(settings: settings).revokeDelegation(d).text ?? ""
        } catch {
            // Not revoked at the minter, so boxes still take it: said, not swallowed.
            result = error.localizedDescription
        }
        await load()
    }

    @MainActor
    private func load() async {
        do {
            delegations = try await Fleet(settings: settings).delegations()
        } catch {
            if delegations.isEmpty { result = error.localizedDescription }
        }
        loaded = true
        // WHO THIS PERSON MAY START AS, for the switches under An MCP client.
        // Only from an answer that carries the list. Anything else leaves
        // what was there, and with nothing there no switch is drawn.
        if let got = try? await Fleet(settings: settings).members(), got.ok != false, let list = got.members {
            let ids = got.you?.startAs ?? []
            startable = list.filter { ids.contains($0.id) }
            chosen = chosen.intersection(ids)
        }
    }
}

/// What turning on a member under An MCP client does. A machine that takes
/// only signed requests asks for a grant that names the member not only to
/// start a session as it but to act on one that runs as it, and answers
/// `member_not_delegated` without. The switch said "Start sessions as", so
/// somebody who wanted their client to answer a member's prompt had no way
/// to know this was the switch. The same words as Android.
let mcpMembersSentence = "The MCP client may start a session as a member turned on here, on that member's sign-ins, and steer one that runs as that member: write a file into it, answer its prompt, resume it, read it or stop it. It does neither as any other member."

/// What an older machine does with a grant that names members, and what to
/// do first. It rebuilds the signed bytes without the field, so the whole
/// grant fails its check there: every stop and read the client sends that
/// machine, where this used to say only a start as a member was refused.
/// The same sentence as Android.
let mcpMembersOlderMachine = "A machine from before members could be named refuses everything sent under a grant that names one, not only a start as a member. Update that machine before turning a member on."

/// What revoking a delegation does, said before the tap, on the list's swipe
/// and on the delegation's page alike.
private let revokeDelegationSentence = "Machines refuse it from the next key list they take, within ten minutes. What it was for asks you to sign again."

/// One delegation: what it is for, where and until when, and Revoke, asked
/// first. This is where a person who does not swipe finds the button.
private struct DelegationPage: View {
    let delegation: Fleet.Delegation
    let line: String
    let revoke: () async -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var confirming = false

    var body: some View {
        Form {
            Section {
                Text(line)
                    .fleetType(.body)
                    .foregroundStyle(Design.Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Button("Revoke", role: .destructive) { confirming = true }
                    .buttonStyle(.fleetQuiet)
            }
        }
        .fleetPage()
        .navigationTitle(DelegationsView.what(delegation))
        .navigationBarTitleDisplayMode(.inline)
        .alert("Revoke this delegation?", isPresented: $confirming) {
            Button("Cancel", role: .cancel) {}
            Button("Revoke", role: .destructive) { Task { await revokeAndLeave() } }
        } message: {
            Text(revokeDelegationSentence)
        }
    }

    /// Back to the list once it is done, where the line under the
    /// delegations says what the fleet answered.
    @MainActor
    private func revokeAndLeave() async {
        await revoke()
        dismiss()
    }
}
