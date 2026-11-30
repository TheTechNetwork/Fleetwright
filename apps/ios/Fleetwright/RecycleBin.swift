import SwiftUI

/// Sessions that were forgotten and are still recoverable.
///
/// IT LIVES WITH SESSIONS, NOT WITH MACHINES. It was under each host's row,
/// because that is where the volumes are — an implementation detail leaking
/// into the layout. A person forgetting a session is not thinking about which
/// box held it, and by three entries across two hosts the Fleet section was
/// unreadable.
///
/// It is also reachable when EMPTY, which is the other half. A safety net
/// nobody can find until they need it does not reassure anybody, and the app
/// looked for a while like it had no recycle bin at all.
struct RecycleBinView: View {
    let settings: Settings
    let hosts: [Fleet.FleetHost]
    let onChanged: () -> Void

    @State private var busy: String?
    @State private var result = ""
    /// The binned session whose page is open.
    @State private var opened: BinEntry?

    /// Everything binned anywhere, soonest to go first. Flattened across hosts
    /// on purpose: the deadline is what somebody is deciding on, and which
    /// machine holds the volume is a detail they can see but need not sort by.
    private var items: [BinEntry] {
        hosts
            .flatMap { host in
                (host.health?.bin ?? []).map {
                    BinEntry(host: host.hostId, item: $0, restorable: host.health?.mayRestore($0, as: settings.signedInAs) ?? true)
                }
            }
            .sorted { ($0.item.expiresAt ?? 0) < ($1.item.expiresAt ?? 0) }
    }

    var body: some View {
        List {
            if items.isEmpty {
                Section {
                    Text("Nothing here.")
                        .foregroundStyle(Design.Palette.inkDim)
                } footer: {
                    // Says what the feature IS, to somebody who has never used
                    // it. An empty screen that only says "empty" teaches
                    // nothing, and this one is the answer to a mistake people
                    // make at most once.
                    Text("Forgetting a session puts it here for seven days rather than deleting it. "
                         + "Its conversation and workspace are kept, and restoring brings both back.")
                }
            } else {
                // A BINNED SESSION IS A ROW (ListRow) opening its page, where
                // Restore and Delete now are. Nothing in the bin is asking:
                // one about to go wears `attention` on its words, which say so.
                Section {
                    VStack(spacing: 0) {
                        ForEach(items) { entry in
                            if entry.id != items.first?.id { RowHairline() }
                            ListRow(mark: "trash", tone: binTone(entry.item), name: entry.item.title ?? entry.item.name,
                                    state: entry.item.remaining ?? "in the bin",
                                    rest: describeBinned(entry.item, on: entry.host, withRemaining: false),
                                    action: { opened = entry })
                        }
                    }
                }
            }

            if !result.isBlank {
                Section { Text(result).fleetType(.label).foregroundStyle(Design.Palette.inkDim) }
            }
        }
        // The design's page: its ground, and rows on it with a hairline between.
        .fleetPage()
        .navigationTitle("Recycle bin")
        .navigationDestination(item: $opened) { entry in
            BinnedPage(entry: entry, busy: busy != nil,
                       act: { restore in await act(entry.host, entry.item.name, restore: restore) })
        }
    }

    @MainActor
    private func act(_ host: String, _ name: String, restore: Bool) async {
        busy = name
        defer { busy = nil }
        do {
            let fleet = Fleet(settings: settings)
            let reply = restore ? try await fleet.restore(name, host: host) : try await fleet.purge(name, host: host)
            // THE APP WRITES ITS OWN SENTENCE. The host's reply is written for
            // chat and ends in "/restore <name> brings it back" — correct
            // there, and nonsense here, where there is nothing to type and a
            // button that already did it.
            result = reply.ok == false ? (reply.text ?? "That did not work.")
                : restore ? "Restored \(name)." : "Deleted \(name)."
        } catch {
            result = error.localizedDescription
        }
        onChanged()
    }
}

/// One binned session, where it is, and whether this person may restore it.
private struct BinEntry: Identifiable, Hashable {
    let host: String
    let item: Fleet.Binned
    let restorable: Bool
    var id: String { item.name }
}

/// "on deb132 · 6 days left". The machine is shown because a name can exist on
/// two of them, not because anybody is choosing by it. A row leads with the
/// time left, so it asks for the rest without it.
private func describeBinned(_ item: Fleet.Binned, on host: String, withRemaining: Bool = true) -> String {
    var parts: [String] = []
    if item.title != nil { parts.append(item.name) }
    parts.append("on \(host)")
    if withRemaining, let remaining = item.remaining { parts.append(remaining) }
    return parts.joined(separator: " · ")
}

/// The time left in `attention` once it says it goes soon, and quiet before.
private func binTone(_ item: Fleet.Binned) -> Color {
    (item.remaining ?? "").hasPrefix("goes") ? Design.Palette.attention : Design.Palette.inkDim
}

/// One binned session: how long it has left, Restore where this person may,
/// and Delete now, which asks first.
private struct BinnedPage: View {
    let entry: BinEntry
    let busy: Bool
    /// True restores; false deletes for good.
    let act: (Bool) async -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var confirmingDelete = false

    var body: some View {
        List {
            Section {
                Text(describeBinned(entry.item, on: entry.host))
                    .fleetType(.body)
                    .foregroundStyle((entry.item.remaining ?? "").hasPrefix("goes") ? Design.Palette.attention : Design.Palette.ink)
                // ONLY WHERE THE MACHINE TAKES IT FROM THIS PERSON (C-2):
                // one that pins its admins restores somebody else's work for
                // those admins alone (HostHealth.mayRestore). Restoring is
                // the page's one step forward.
                if entry.restorable {
                    Button("Restore") { Task { await finish(restore: true) } }
                        .buttonStyle(.fleetPrimary)
                        .disabled(busy)
                }
                Button("Delete now", role: .destructive) { confirmingDelete = true }
                    .buttonStyle(.fleetQuiet)
                    .disabled(busy)
            }

            if confirmingDelete {
                Section {
                    Text("Delete \(entry.item.name) for good?")
                    Text("The conversation and the workspace go with it. This is the only step here that cannot be undone — forgetting was reversible, this is not.")
                        .fleetType(.micro)
                        .foregroundStyle(Design.Palette.inkDim)
                    Button("Delete", role: .destructive) {
                        Task { await finish(restore: false) }
                    }
                    .buttonStyle(.fleetQuiet)
                    Button("Cancel", role: .cancel) { confirmingDelete = false }
                        .buttonStyle(.fleetQuiet)
                }
            }
        }
        .fleetPage()
        .navigationTitle(entry.item.title ?? entry.item.name)
        .navigationBarTitleDisplayMode(.inline)
    }

    /// Back to the bin once it is done, where the line under it says what
    /// happened.
    @MainActor
    private func finish(restore: Bool) async {
        await act(restore)
        dismiss()
    }
}
