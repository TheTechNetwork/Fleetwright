import SwiftUI

/// The devices holding a credential for this fleet.
///
/// Signing in mints one credential per device precisely so that revoking one
/// leaves every other alone, and that is worth nothing while nobody can see
/// the list. Revoking is the fleet admin's: the coordinator refuses it to
/// anybody else, so for anybody else there is no swipe to refuse.
struct DevicesView: View {
    let settings: Settings

    @State private var clients: [Fleet.Client] = []
    @State private var loaded = false
    @State private var confirmingRevoke: Fleet.Client?
    @State private var result = ""

    private var canRevoke: Bool { settings.showsAdmin }

    /// IN USE FIRST, newest first. The coordinator sorts by when a credential
    /// was MINTED, which put seven never-used sign-ins above the phone in the
    /// hand holding it.
    private var clientsInUse: [Fleet.Client] {
        clients.filter { $0.lastSeenAt != nil }.sorted { ($0.lastSeenAt ?? 0) > ($1.lastSeenAt ?? 0) }
    }

    /// Minted and never spent — an abandoned sign-in.
    private var clientsNeverUsed: [Fleet.Client] {
        clients.filter { $0.lastSeenAt == nil }
    }

    /// The device whose page is open.
    @State private var opened: Fleet.Client?

    var body: some View {
        List {
            Section {
                if clients.isEmpty {
                    Text(loaded ? "No devices reported." : "Loading…")
                        .fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
                ForEach(clientsInUse) { c in
                    clientRow(c)
                }
                // AND THE ABANDONED ONES FOLD AWAY: still here, still
                // revocable, no longer the first thing on the screen.
                if !clientsNeverUsed.isEmpty {
                    DisclosureGroup("\(clientsNeverUsed.count) never used") {
                        ForEach(clientsNeverUsed) { c in
                            clientRow(c)
                        }
                    }
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                }
                if !result.isBlank {
                    Text(result).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
            } footer: {
                Text(canRevoke
                     ? "Each sign-in mints a credential for that device alone, so revoking one leaves the others working. Swipe to revoke a device you no longer have."
                     : "Each sign-in mints a credential for that device alone. Lost one? This fleet's admin can revoke it.")
            }
        }
        .fleetPage()
        .navigationTitle("Devices")
        .refreshable { await load() }
        .task { await load() }
        .navigationDestination(item: $opened) { c in
            DevicePage(client: c, line: describeClient(c), canRevoke: canRevoke) { await revoke(c) }
        }
        .alert(
            "Revoke \(confirmingRevoke?.name ?? "this device")?",
            isPresented: Binding(
                get: { confirmingRevoke != nil },
                set: { if !$0 { confirmingRevoke = nil } }
            )
        ) {
            Button("Cancel", role: .cancel) { confirmingRevoke = nil }
            Button("Revoke", role: .destructive) {
                guard let c = confirmingRevoke else { return }
                confirmingRevoke = nil
                Task { await revoke(c) }
            }
        } message: {
            Text(revokeDeviceSentence)
        }
    }

    /// A DEVICE IS A ROW (ListRow), each its own row of the list so the
    /// swipe the footer promises still works on it, and its page holds the
    /// same Revoke. In use is a check in `ok`; never used is a dashed circle
    /// in `idle`, and the words say which.
    @ViewBuilder private func clientRow(_ c: Fleet.Client) -> some View {
        ListRow(mark: c.lastSeenAt != nil ? "checkmark.circle" : "circle.dashed",
                tone: c.lastSeenAt != nil ? Design.Palette.ok : Design.Palette.inkDim,
                name: c.name ?? "unnamed device", state: clientState(c),
                rest: otherAddress(c),
                action: { opened = c })
        .swipeActions {
            if canRevoke {
                Button("Revoke", role: .destructive) { confirmingRevoke = c }
            }
        }
    }

    /// The refusal reaches the screen: a discarded error reads as "it came
    /// back".
    @MainActor
    private func revoke(_ c: Fleet.Client) async {
        do {
            result = try await Fleet(settings: settings).revokeClient(c.id).text ?? ""
        } catch {
            result = error.localizedDescription
        }
        await load()
    }

    /// "last used 2 hours ago", and the address only when it is somebody
    /// else's, which is the case where it is news. The name already carries
    /// the address, and eleven rows printing it twice told nothing apart.
    private func describeClient(_ c: Fleet.Client) -> String {
        var parts: [String] = []
        if let email = c.email, !email.isEmpty, email != settings.signedInAs { parts.append(email) }
        if let seen = c.lastSeenAt {
            parts.append("last used \(relativeTime(seen))")
        } else {
            // NOT A FOOTNOTE: an abandoned sign-in is why somebody is here.
            parts.append(canRevoke ? "never used — safe to revoke" : "never used")
        }
        return parts.joined(separator: " · ")
    }

    /// The address a device was minted for, only when it is somebody
    /// else's: on the row, after its state, as describeClient puts it.
    private func otherAddress(_ c: Fleet.Client) -> String {
        guard let email = c.email, !email.isEmpty, email != settings.signedInAs else { return "" }
        return email
    }

    /// The row's state words, which lead its second line: the same words
    /// describeClient ends with.
    private func clientState(_ c: Fleet.Client) -> String {
        if let seen = c.lastSeenAt { return "last used \(relativeTime(seen))" }
        return canRevoke ? "never used — safe to revoke" : "never used"
    }

    @MainActor
    private func load() async {
        if let got = try? await Fleet(settings: settings).clients() { clients = got }
        loaded = true
    }
}

/// What revoking a device does, said before the tap, on the list's swipe and
/// on the device's page alike.
private let revokeDeviceSentence = "That device stops being able to reach this fleet, and its push notifications "
    + "stop. Every other device keeps working. Signing in again on it mints a new one."

/// One device: its name, what is known about it, and Revoke for the admin,
/// asked first. The list's row says the same line; this is where a person
/// who does not swipe finds the button.
private struct DevicePage: View {
    let client: Fleet.Client
    let line: String
    let canRevoke: Bool
    let revoke: () async -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var confirming = false

    var body: some View {
        Form {
            Section {
                Text(line)
                    .fleetType(.body)
                    .foregroundStyle(client.lastSeenAt != nil ? Design.Palette.ok : Design.Palette.inkDim)
                if canRevoke {
                    Button("Revoke", role: .destructive) { confirming = true }
                        .buttonStyle(.fleetQuiet)
                }
            }
        }
        .fleetPage()
        .navigationTitle(client.name ?? "unnamed device")
        .navigationBarTitleDisplayMode(.inline)
        .alert("Revoke \(client.name ?? "this device")?", isPresented: $confirming) {
            Button("Cancel", role: .cancel) {}
            Button("Revoke", role: .destructive) { Task { await revokeAndLeave() } }
        } message: {
            Text(revokeDeviceSentence)
        }
    }

    /// Back to the list once it is done, where the line under the devices
    /// says what the fleet answered.
    @MainActor
    private func revokeAndLeave() async {
        await revoke()
        dismiss()
    }
}
