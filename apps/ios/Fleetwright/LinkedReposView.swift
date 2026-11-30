import SwiftUI

/// Linked repositories: three roles, one place (#346).
///
/// ONE LIST WITH A ROLE ON EACH LINK, because the three want different things
/// and a single "linked repo" field meaning all of them is how somebody
/// bootstraps a private thing onto a public repository because "scratch"
/// sounded temporary:
///
///   Archive     PRIVATE. Where each session you start is pushed, on a branch
///               of its own, before it stops and every ten minutes while it
///               runs. A public one is refused, not warned about.
///   Runners     PUBLIC. Where your temporary machines start: free Actions
///               minutes are a public repository's. World-readable, logs
///               included, so it is a launcher and nothing else. The same
///               setting as Temporary machines, reached from here as well.
///   Templates   EITHER. Skills, presets, configs and workflows a session
///               can read when asked. Nothing in it runs by itself.
///
/// What each role means is said where it is linked, before the button, which
/// is the point the issue asks for the warning to be at. Linked only once the
/// fleet's check for that role passes, and the check's answers are shown
/// either way. Unlink is drawn only for a role that has a link (C-2).
struct LinkedReposView: View {
    let settings: Settings

    private enum Load { case asking, answered, failed(String) }
    @State private var load = Load.asking
    @State private var links: [String: String] = [:]
    @State private var fleetRunners: String?
    @State private var drafts: [String: String] = [:]
    @State private var busy: String?
    @State private var messages: [String: String] = [:]
    @State private var checks: [String: Fleet.LinkedRepoCheck] = [:]

    /// The role whose page is open.
    @State private var opened: String?

    var body: some View {
        Form {
            switch load {
            case .asking:
                Section {
                    Text("Loading…")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
            case .failed(let why):
                // The result, then the reason smaller under it: the reason
                // is the transport's sentence and is there to be copied, not
                // read as the headline.
                Section {
                    Text("Could not load your repositories.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.bad)
                    Text(why)
                        .fleetType(.micro)
                        .foregroundStyle(Design.Palette.inkDim)
                        .textSelection(.enabled)
                    Button("Try again") { Task { await reload() } }
                        .buttonStyle(.fleetQuiet)
                }
            case .answered:
                // ONE ROW A ROLE, each opening its page. The three were three
                // forms on one screen, each with its own Check and link, so
                // the page had three next steps and said none of them louder.
                // Now the list says what is linked, and a role's page is
                // where it is linked, with its one button.
                Section {
                    VStack(spacing: 0) {
                        ForEach(linkedRoles, id: \.self) { role in
                            if role != linkedRoles.first { RowHairline() }
                            ListRow(mark: applies(role) ? "link" : "minus.circle",
                                    tone: applies(role) ? Design.Palette.ok : Design.Palette.inkDim,
                                    name: linkedRoleTitle(role),
                                    state: linkedRoleRowState(role, linked: links[role], fleetRunners: fleetRunners),
                                    rest: appliedRepo(role),
                                    action: { opened = role })
                        }
                    }
                }
            }
        }
        .fleetPage()
        .navigationTitle("Linked repositories")
        .task { await reload() }
        .refreshable { await reload() }
        .navigationDestination(item: $opened) { role in
            // BINDINGS, NOT COPIES: the page's button changes what this list
            // holds, and the page shows what the check said as it says it.
            LinkedRolePage(role: role, links: $links, fleetRunners: $fleetRunners, drafts: $drafts,
                           busy: $busy, messages: $messages, checks: $checks,
                           link: { await link($0) }, unlink: { await unlink($0) })
        }
    }

    /// Whether a repository applies for a role: one of this person's own,
    /// or, for runners, the fleet's.
    private func applies(_ role: String) -> Bool {
        !appliedRepo(role).isEmpty
    }

    /// The repository that applies for a role, or empty for none.
    private func appliedRepo(_ role: String) -> String {
        if let linked = links[role] { return linked }
        if role == "runners", let fleet = fleetRunners { return fleet }
        return ""
    }

    @MainActor
    private func reload() async {
        do {
            let got = try await Fleet(settings: settings).linkedRepos()
            var found: [String: String] = [:]
            for link in got.links ?? [] { found[link.role] = link.repo }
            links = found
            fleetRunners = got.fleet?.runners
            for role in linkedRoles where (drafts[role] ?? "").isEmpty { drafts[role] = found[role] ?? "" }
            load = .answered
        } catch {
            load = .failed(error.localizedDescription)
        }
    }

    @MainActor
    private func link(_ role: String) async {
        busy = role
        defer { busy = nil }
        messages[role] = ""
        do {
            let r = try await Fleet(settings: settings).linkRepo(role: role, repo: (drafts[role] ?? "").trimmingCharacters(in: .whitespacesAndNewlines))
            checks[role] = r.linkedRepo
            messages[role] = r.text ?? ""
            if r.ok == true, let repo = r.repo {
                links[role] = repo
                drafts[role] = repo
            }
        } catch {
            messages[role] = error.localizedDescription
        }
    }

    @MainActor
    private func unlink(_ role: String) async {
        busy = role
        defer { busy = nil }
        do {
            let r = try await Fleet(settings: settings).unlinkRepo(role: role)
            messages[role] = r.text ?? ""
            links[role] = nil
            checks[role] = nil
            drafts[role] = ""
        } catch {
            messages[role] = error.localizedDescription
        }
    }
}

/// One role's page: what it is for, the field, and its one button.
private struct LinkedRolePage: View {
    let role: String
    @Binding var links: [String: String]
    @Binding var fleetRunners: String?
    @Binding var drafts: [String: String]
    @Binding var busy: String?
    @Binding var messages: [String: String]
    @Binding var checks: [String: Fleet.LinkedRepoCheck]
    let link: (String) async -> Void
    let unlink: (String) async -> Void

    var body: some View {
        Form {
            Section {
                Text(linkedRoleSentence(role))
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                    .fixedSize(horizontal: false, vertical: true)
                if links[role] == nil, let starter = linkedRoleStarter(role) {
                    Link("Create one from the starter", destination: starter)
                        .frame(minHeight: 44)
                }
                TextField(linkedRoleField(role), text: draftBinding(role))
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .textContentType(.URL)
                    .fleetField()
                // The page's one step forward.
                Button(busy == role ? "Checking…" : "Check and link") { Task { await link(role) } }
                    .buttonStyle(.fleetPrimary)
                    .disabled(busy != nil || (drafts[role] ?? "").trimmingCharacters(in: .whitespaces).isEmpty)
                if links[role] != nil {
                    Button("Unlink", role: .destructive) { Task { await unlink(role) } }
                        .buttonStyle(.fleetQuiet)
                        .disabled(busy != nil)
                }
                Text(describeLinkedRole(role, linked: links[role], fleetRunners: fleetRunners))
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
                if let check = checks[role] {
                    Text(describeLinkedCheck(check))
                        .fleetType(.labelMono)
                        .foregroundStyle(check.ok ? Design.Palette.ink : Design.Palette.bad)
                }
                if let message = messages[role], !message.isBlank {
                    Text(message)
                        .fleetType(.label)
                        .foregroundStyle(checks[role]?.ok == false ? Design.Palette.bad : Design.Palette.ink)
                        .textSelection(.enabled)
                }
            } header: {
                SectionHead(linkedRoleTitle(role))
            }
        }
        .fleetPage()
        .navigationTitle(linkedRoleTitle(role))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func draftBinding(_ role: String) -> Binding<String> {
        Binding(get: { drafts[role] ?? "" }, set: { drafts[role] = $0 })
    }
}

/// The roles, in the order the screen draws them. Append only, like the
/// protocol's: a role this app has never heard of is not drawn.
let linkedRoles = ["archive", "runners", "templates"]

/// The section heading for a role.
func linkedRoleTitle(_ role: String) -> String {
    switch role {
    case "archive": return "Archive"
    case "runners": return "Runners"
    case "templates": return "Templates"
    default: return role
    }
}

/// What a role is for, and what linking it means, said before the button.
/// The same words on both phones; test/linked-repos-in-apps.test.js holds them.
func linkedRoleSentence(_ role: String) -> String {
    switch role {
    case "archive":
        return "Must be private. Sessions you start save their work here, each on its own branch."
    case "runners":
        return "Must be public, so Actions minutes are free. Anyone can read it, logs included."
    case "templates":
        return "Public or private. Skills, presets, configs and workflows a session can read when you ask it to. Nothing in it runs by itself."
    default:
        return ""
    }
}

/// A role's row, in words: what applies, before the repository's name.
func linkedRoleRowState(_ role: String, linked: String?, fleetRunners: String?) -> String {
    if linked != nil { return "Linked" }
    if role == "runners", fleetRunners != nil { return "Using the fleet's" }
    return "Nothing linked"
}

/// The field's placeholder for a role.
func linkedRoleField(_ role: String) -> String {
    "Your \(role == "runners" ? "runner" : role == "templates" ? "templates" : "archive") repository (owner/repo)"
}

/// What is linked for a role now, in one sentence. For runners, the fleet's
/// repository is what applies with none of your own, as Temporary machines says.
/// For templates with nothing linked, where to start one: the starter is the
/// one repository for that role (docs/linked-repos.md, "The starter").
func describeLinkedRole(_ role: String, linked: String?, fleetRunners: String?) -> String {
    if role == "runners" { return describeRunnerRepoSetting(saved: linked, fleet: fleetRunners) }
    if let linked { return "Linked: \(linked)." }
    switch role {
    case "archive": return "Nothing linked. Session work is not saved. Start a private one from github.com/TheTechNetwork/Fleetwright-Archive."
    case "templates": return "Nothing linked. Start one from github.com/TheTechNetwork/Fleetwright-Templates."
    default: return "Nothing linked."
    }
}

/// GitHub's new-repository page with the role's starter chosen as the template,
/// and the visibility the role needs already picked: private for the archive
/// and templates, public for runners. GitHub documents these query parameters
/// (docs: "Creating a new repository"). Opened in the browser, not created
/// from here: making a repository needs the GitHub App's Administration
/// permission, which this app does not ask for (src/core/repo-tokens.js).
func linkedRoleStarter(_ role: String) -> URL? {
    let starter: (name: String, repo: String, visibility: String)
    switch role {
    case "archive": starter = ("fleetwright-archive", "Fleetwright-Archive", "private")
    case "runners": starter = ("fleetwright-runners", "Fleetwright-Runners-Template", "public")
    case "templates": starter = ("fleetwright-templates", "Fleetwright-Templates", "private")
    default: return nil
    }
    return URL(string: "https://github.com/new?template_owner=TheTechNetwork&template_name=\(starter.repo)&name=\(starter.name)&visibility=\(starter.visibility)")
}

/// What a check found, one answer per fact, "can't tell" kept apart from "no".
func describeLinkedCheck(_ check: Fleet.LinkedRepoCheck) -> String {
    if check.role == "runners", let runner = check.runnerRepo { return describeRunnerCheck(runner) }
    func word(_ value: Bool?) -> String { value.map { $0 ? "yes" : "no" } ?? "can't tell" }
    let visibility = check.role == "archive"
        ? "Private: \(word(check.isPublic.map { !$0 }))"
        : "Public: \(word(check.isPublic))"
    var parts = [visibility, "GitHub app: \(word(check.installed))"]
    if check.role == "archive" {
        parts.append("Can write: \(word(check.contents.map { $0 == "write" }))")
        parts.append("You can push: \(word(check.push))")
    } else {
        parts.append("Can read: \(word(check.contents.map { $0 != "none" }))")
        if let carries = check.carries { parts.append("Carries: \(carries.isEmpty ? "none of the known shapes" : carries.joined(separator: ", "))") }
    }
    return parts.joined(separator: " · ")
}

/// The row under You: how many roles are linked, or that none are.
func describeLinkedRepos(_ count: Int) -> String {
    count == 0 ? "none linked" : "\(count) of \(linkedRoles.count) linked"
}
