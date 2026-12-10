import SwiftUI

/// Who is allowed into this fleet, and the screen that lets somebody in.
///
/// Adding a person used to mean editing `FLEETWRIGHT_AUTH_ALLOW` in
/// `wrangler.toml`, committing, and waiting for a deploy — a CODE CHANGE PER
/// PERSON, performed by the one person who could already do everything. For a
/// product whose premise is "nothing to run, and nothing to ssh into", it was
/// the last thing you had to be at a keyboard for.
///
/// WHAT AN INVITATION IS, said on the screen because it is the thing people get
/// wrong about invitations: it is permission to attempt a sign-in, not a
/// credential. There is no link to send and nothing to leak — the person signs
/// in with Apple or Google as themselves, and the coordinator checks the
/// verified address against this list. So "invite" here means "add an address",
/// and the only thing to send them is the app.
///
/// ADMIN ONLY, in every direction including reading: a list of who has been
/// invited is a list of colleagues. The screen does not check that itself — it
/// asks, and shows the refusal, which is the same pattern the host list uses
/// and the one that keeps the app from having a second opinion about who is
/// allowed to do what.
struct PeopleView: View {
    let settings: Settings

    @State private var invites: [Fleet.Invite] = []
    @State private var email = ""
    @State private var note = ""
    @State private var result = ""
    @State private var busy = false
    @State private var loaded = false
    /// The invitation whose page is open.
    @State private var opened: Fleet.Invite?
    /// Who may sign in and the fleet's name (FleetSettings.swift): nil until
    /// the fleet has said, and from a coordinator older than them.
    @State private var fleetSettings: Fleet.FleetSettings?
    /// Why they could not be loaded, when they could not.
    @State private var fleetSettingsFailed: String?

    var body: some View {
        List {
            Section {
                TextField("their@email.com", text: $email)
                    .textContentType(.emailAddress)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .keyboardType(.emailAddress)
                    .fleetField()
                // Optional, and worth having: six months later "who is
                // e6591050@gmail.com" is a real question, and the answer is
                // cheapest to record now.
                TextField("what they are here for (optional)", text: $note)
                    .textInputAutocapitalization(.sentences)
                    .fleetField()
                // The page's one step forward.
                Button("Invite") { Task { await add() } }
                    .buttonStyle(.fleetPrimary)
                    .disabled(busy || !email.contains("@"))
            } header: {
                SectionHead("Invite somebody")
            } footer: {
                Text("They sign in as themselves with Apple or Google — there is no link to send and nothing "
                     + "to leak. Send them the app. They will bring their own Claude, GitHub and Cloudflare "
                     + "accounts, and see only the sessions they start.")
            }

            Section {
                if invites.isEmpty && loaded {
                    // The list the deployment set is shown below once the
                    // fleet has said it; until then, and from a fleet older
                    // than that, this says where it is.
                    Text(fleetSettings != nil ? FleetSettingsWords.invitedNone
                         : "Nobody invited yet. The people in this deployment's own allow list are not shown here — "
                         + "they were set when it was deployed.")
                        .fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
                // AN INVITATION IS A ROW (ListRow) opening its page, where
                // Withdraw is. Nothing here asks this person anything: an
                // invitation waits for somebody else to sign in.
                if !invites.isEmpty {
                    VStack(spacing: 0) {
                        ForEach(invites) { invite in
                            if invite.id != invites.first?.id { RowHairline() }
                            ListRow(mark: "envelope", tone: Design.Palette.inkDim, name: invite.email,
                                    state: describeInvite(invite).isEmpty ? "Invited" : describeInvite(invite),
                                    rest: invite.note ?? "",
                                    action: { opened = invite })
                        }
                    }
                }
            } header: {
                SectionHead("Invited")
            } footer: {
                // SAID BEFORE IT MATTERS. Withdrawing stops a future sign-in
                // and does nothing to a phone already signed in — which is a
                // smaller action than the word suggests, and the gap is exactly
                // where somebody would assume otherwise.
                Text(withdrawSentence)
            }

            if !result.isBlank {
                Section { Text(result).fleetType(.bodySmall) }
            }

            // WHO MAY SIGN IN BESIDES THEM, and the fleet's name, under the
            // people let in one by one (FleetSettings.swift).
            FleetSettingsSections(settings: settings, shown: $fleetSettings, failed: fleetSettingsFailed)
        }
        // The design's page: its ground, and rows on it with a hairline between.
        .fleetPage()
        .navigationTitle("People")
        .task { await load() }
        .task { await loadSettings() }
        .navigationDestination(item: $opened) { invite in
            InvitePage(invite: invite, busy: busy) { await withdraw(invite) }
        }
    }

    @MainActor
    private func load() async {
        busy = true
        defer { busy = false; loaded = true }
        do {
            invites = try await Fleet(settings: settings).invites()
        } catch {
            // The refusal reaches the screen rather than an empty list. A
            // member asking this gets "needs an admin credential", which is an
            // answer; an empty list is a lie.
            result = error.localizedDescription
        }
    }

    @MainActor
    private func loadSettings() async {
        do {
            fleetSettings = try await Fleet(settings: settings).fleetSettings()
            fleetSettingsFailed = nil
        } catch {
            fleetSettingsFailed = error.localizedDescription
        }
    }

    @MainActor
    private func add() async {
        busy = true
        defer { busy = false }
        do {
            let reply = try await Fleet(settings: settings).invite(email.trimmingCharacters(in: .whitespaces), note: note)
            result = reply.text ?? ""
            if reply.ok != false { email = ""; note = "" }
        } catch {
            result = error.localizedDescription
        }
        await load()
    }

    @MainActor
    private func withdraw(_ invite: Fleet.Invite) async {
        busy = true
        defer { busy = false }
        do {
            result = try await Fleet(settings: settings).uninvite(invite.email).text ?? ""
        } catch {
            result = error.localizedDescription
        }
        await load()
    }
}

/// "invited by you, in March" — who and roughly when, which is what somebody
/// scanning this list is actually asking.
private func describeInvite(_ invite: Fleet.Invite) -> String {
    var parts: [String] = []
    if let by = invite.invitedBy, !by.isEmpty { parts.append("invited by \(by)") }
    if let at = invite.at, at > 0 {
        parts.append(Date(timeIntervalSince1970: at / 1000).formatted(date: .abbreviated, time: .omitted))
    }
    return parts.joined(separator: " · ")
}

/// What withdrawing does, and what it does not, said under the list and on an
/// invitation's page.
private let withdrawSentence = "Withdrawing stops them signing in again. A phone they have already signed in on keeps "
    + "working until you revoke it under Devices."

/// One invitation: the address, what it is for, who sent it and when, and
/// Withdraw.
private struct InvitePage: View {
    let invite: Fleet.Invite
    let busy: Bool
    let withdraw: () async -> Void

    @Environment(\.dismiss) private var dismiss

    var body: some View {
        Form {
            Section {
                if let note = invite.note, !note.isEmpty {
                    Text(note).fleetType(.body).foregroundStyle(Design.Palette.ink)
                }
                if !describeInvite(invite).isEmpty {
                    Text(describeInvite(invite)).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
                Button("Withdraw", role: .destructive) { Task { await withdrawAndLeave() } }
                    .buttonStyle(.fleetQuiet)
                    .disabled(busy)
            } footer: {
                Text(withdrawSentence)
            }
        }
        .fleetPage()
        .navigationTitle(invite.email)
        .navigationBarTitleDisplayMode(.inline)
    }

    /// Back to the list once it is done, where the line under it says what
    /// the fleet answered.
    @MainActor
    private func withdrawAndLeave() async {
        await withdraw()
        dismiss()
    }
}
