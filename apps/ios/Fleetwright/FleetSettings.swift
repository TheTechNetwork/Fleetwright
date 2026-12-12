import SwiftUI

/// Who may sign in to this fleet, and what it is called: on People, for its
/// admins, under the invitations.
///
/// BOTH USED TO BE THE DEPLOYMENT'S. `FLEETWRIGHT_AUTH_ALLOW` and
/// `FLEETWRIGHT_NAME` were one value for the coordinator, set by whoever
/// deployed it, and a coordinator that holds several fleets cannot read them
/// that way: every fleet would admit the first one's people. So a fleet there
/// keeps its own, and its admins change them (CONTRACT-T §3.3; the
/// coordinator's fleet-settings.js). The fleet that existed first copied the
/// deployment's once, the first time it was one of several, and from then on
/// nothing reads the deployment's for it: this screen is the only place left
/// to add a colleague's domain.
///
/// A CHANGE IS OFFERED ONLY WHERE THE FLEET TAKES ONE (C-2). `from: fleet` is
/// a fleet that keeps its own, and the list and the name are changed here.
/// `from: environment` is a coordinator with one fleet, which reads the
/// deployment's and refuses a change from anywhere else, so both are shown
/// and the sentence under each says where it is changed. Anything else is a
/// value this build does not know, and is shown with neither.
///
/// COULD NOT LOAD IS NOT NOBODY (C-5). A failed read says so, with the
/// fleet's reason; an older coordinator with no such route has nothing to
/// show and the sections are not drawn.
///
/// The same words on Android (PeopleSheet.kt), held together by
/// test/helpers/fleet-settings-words.js.
enum FleetSettingsWords {
    static let allowHead = "Who may sign in"
    static let nameHead = "This fleet's name"
    static let empty = "Nobody is on the list. Only the people invited can sign in."
    static let entryPlaceholder = "@example.com or someone@example.com"
    static let add = "Add to the list"
    static let remove = "Remove"
    static let saveName = "Save the name"
    static let couldNotLoad = "Could not load who may sign in."
    static let invitedNone = "Nobody invited yet."
    static let allowFleet = "A whole address lets in one person, and @example.com everybody at that domain. "
        + "The people invited above can sign in whatever this list says."
    static let allowEnvironment = "This list is FLEETWRIGHT_AUTH_ALLOW where this fleet is deployed, and is changed there."
    static let nameFleet = "What an invitation calls this fleet."
    static let nameEnvironment = "What an invitation calls this fleet. It is FLEETWRIGHT_NAME where this fleet is deployed, "
        + "and is changed there."

    /// The sentence under the list, by where it is kept; none for a value this build does not know.
    static func allowFooter(_ from: String?) -> String? {
        from == "fleet" ? allowFleet : from == "environment" ? allowEnvironment : nil
    }

    /// The sentence under the name, the same way.
    static func nameFooter(_ from: String?) -> String? {
        from == "fleet" ? nameFleet : from == "environment" ? nameEnvironment : nil
    }

    /// An entry as the fleet keeps it: trimmed and in lower case.
    static func entry(_ typed: String) -> String {
        typed.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// Whether Add would send something the list does not already hold. The
    /// fleet checks the shape and says what is wrong; this only keeps the
    /// button from sending nothing new.
    static func mayAdd(_ typed: String, to allow: [String]) -> Bool {
        let e = entry(typed)
        return e.contains("@") && !e.contains(" ") && !allow.contains(e)
    }

    /// The longest name the fleet takes (MAX_FLEET_NAME).
    static let nameMax = 60

    /// Whether Save would send a name the fleet takes and does not already have.
    static func maySave(_ typed: String, over current: String?) -> Bool {
        let n = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        return !n.isEmpty && n.count <= nameMax && n != current
    }
}

/// The two sections, drawn in People's list.
struct FleetSettingsSections: View {
    let settings: Settings
    /// What the fleet said, once it has; nil before that, and from a
    /// coordinator older than these settings.
    @Binding var shown: Fleet.FleetSettings?
    /// Why it could not be loaded, when it could not.
    let failed: String?

    @State private var entry = ""
    /// The name being typed, or nil while it is the fleet's own.
    @State private var draft: String?
    @State private var busy = false
    @State private var allowSaid = ""
    @State private var nameSaid = ""

    var body: some View {
        if let shown {
            let allow = shown.allow ?? []
            Section {
                if allow.isEmpty {
                    Text(FleetSettingsWords.empty).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
                }
                ForEach(allow, id: \.self) { e in
                    HStack(spacing: Design.Space.insideTight) {
                        Text(e)
                            .fleetType(.labelMono)
                            .foregroundStyle(Design.Palette.ink)
                            .textSelection(.enabled)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        if shown.changeable {
                            Button(FleetSettingsWords.remove, role: .destructive) {
                                Task { await setAllow(allow.filter { $0 != e }) }
                            }
                            .buttonStyle(.fleetQuiet)
                            .disabled(busy)
                            .accessibilityLabel("\(FleetSettingsWords.remove) \(e)")
                        }
                    }
                }
                if shown.changeable {
                    TextField(FleetSettingsWords.entryPlaceholder, text: $entry)
                        .textContentType(.emailAddress)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                        .keyboardType(.emailAddress)
                        .submitLabel(.done)
                        .onSubmit { if FleetSettingsWords.mayAdd(entry, to: allow) { Task { await add(to: allow) } } }
                        .fleetField()
                    Button(FleetSettingsWords.add) { Task { await add(to: allow) } }
                        .buttonStyle(.fleetQuiet)
                        .disabled(busy || !FleetSettingsWords.mayAdd(entry, to: allow))
                }
                if !allowSaid.isEmpty {
                    Text(allowSaid).fleetType(.bodySmall)
                }
            } header: {
                SectionHead(FleetSettingsWords.allowHead)
            } footer: {
                if let footer = FleetSettingsWords.allowFooter(shown.from) { Text(footer) }
            }

            Section {
                if shown.changeable {
                    TextField(FleetSettingsWords.nameHead, text: Binding(get: { draft ?? shown.name ?? "" }, set: { draft = $0 }))
                        .textInputAutocapitalization(.words)
                        .submitLabel(.done)
                        .fleetField()
                    Button(FleetSettingsWords.saveName) { Task { await saveName() } }
                        .buttonStyle(.fleetQuiet)
                        .disabled(busy || !FleetSettingsWords.maySave(draft ?? "", over: shown.name))
                } else if let name = shown.name, !name.isEmpty {
                    Text(name).fleetType(.body).foregroundStyle(Design.Palette.ink)
                }
                if !nameSaid.isEmpty {
                    Text(nameSaid).fleetType(.bodySmall)
                }
            } header: {
                SectionHead(FleetSettingsWords.nameHead)
            } footer: {
                if let footer = FleetSettingsWords.nameFooter(shown.from) { Text(footer) }
            }
        } else if let failed {
            Section {
                Text(FleetSettingsWords.couldNotLoad).fleetType(.body).foregroundStyle(Design.Palette.ink)
                Text(failed).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
            } header: {
                SectionHead(FleetSettingsWords.allowHead)
            }
        }
    }

    @MainActor
    private func add(to allow: [String]) async {
        let e = FleetSettingsWords.entry(entry)
        await setAllow(allow + [e])
        if shown?.allow?.contains(e) == true { entry = "" }
    }

    /// Send the whole list; what the fleet keeps comes back and is shown.
    @MainActor
    private func setAllow(_ allow: [String]) async {
        busy = true
        defer { busy = false }
        do {
            let reply = try await Fleet(settings: settings).setSignInAllow(allow)
            if let now = reply.settings { withAnimation(Design.Motion.change) { shown = now } }
            allowSaid = reply.text ?? ""
        } catch {
            allowSaid = error.localizedDescription
        }
    }

    @MainActor
    private func saveName() async {
        guard let typed = draft else { return }
        busy = true
        defer { busy = false }
        do {
            let reply = try await Fleet(settings: settings).setFleetName(typed.trimmingCharacters(in: .whitespacesAndNewlines))
            if let now = reply.settings {
                withAnimation(Design.Motion.change) { shown = now }
                draft = nil
            }
            nameSaid = reply.text ?? ""
        } catch {
            nameSaid = error.localizedDescription
        }
    }
}
