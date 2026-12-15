import SwiftUI
import UIKit

/// Set up a machine later: a join token for one new machine (JoinToken).
///
/// ONE FORM, THEN ONE RESULT. The name the machine will join as, how long the
/// token works, and the account it runs as where a pin would take one; then
/// the sentence that says what holding it allows, the install command and the
/// same command as cloud-init, each with Copy, and when it stops working.
///
/// THE WARNING IS THE FIRST THING IN THE RESULT, above what to copy, because
/// it is what a person needs to know before they paste the token anywhere:
/// anybody holding it can add that one machine until that time. The same
/// sentence on Android (JoinToken.kt).
///
/// The button is offered only for a request the fleet will take (C-2): a name
/// in the coordinator's pattern, and an account RunAs takes, or none.
struct JoinTokenView: View {
    let settings: Settings

    @State private var name = ""
    @State private var hours = JoinToken.defaultHours
    @State private var runAs = ""
    @State private var making = false
    @State private var made: Fleet.MadeJoin?
    @State private var problem = ""
    /// Which Copy was pressed last, so that button says it worked.
    @State private var copied: String?

    var body: some View {
        Form {
            Section {
                VStack(alignment: .leading, spacing: Design.Space.hair) {
                    Text(JoinToken.Words.nameLabel)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.ink)
                        .accessibilityHidden(true)
                    TextField(JoinToken.Words.nameLabel, text: $name, prompt: Text(JoinToken.Words.namePrompt))
                        .fleetField()
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                if let wrong = JoinToken.nameProblem(name) {
                    Text(wrong)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.bad)
                }
                VStack(alignment: .leading, spacing: Design.Space.hair) {
                    Text(JoinToken.Words.lifeLabel)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.ink)
                        .accessibilityHidden(true)
                    Picker(JoinToken.Words.lifeLabel, selection: $hours) {
                        ForEach(JoinToken.lives) { life in
                            Text(life.words).tag(life.hours)
                        }
                    }
                    .pickerStyle(.segmented)
                    .frame(minHeight: 44)
                }
                VStack(alignment: .leading, spacing: Design.Space.hair) {
                    Text(JoinToken.Words.accountLabel)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.ink)
                        .accessibilityHidden(true)
                    TextField(JoinToken.Words.accountLabel, text: $runAs, prompt: Text(JoinToken.Words.accountPrompt))
                        .fleetField()
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                if let wrong = RunAs.problem(runAs) {
                    Text(wrong)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.bad)
                }
                Button(JoinToken.Words.make) { Task { await make() } }
                    .buttonStyle(.fleetPrimary)
                    .disabled(making || !JoinToken.canMake(name: name, runAs: runAs))
                if !problem.isBlank {
                    Text(problem)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.bad)
                        .fixedSize(horizontal: false, vertical: true)
                }
            } footer: {
                Text(JoinToken.Words.explain)
            }

            if let made {
                Section {
                    Text(JoinToken.Words.warning(name: made.hostId, until: until(made.expiresAt)))
                        .fleetType(.body)
                        .foregroundStyle(Design.Palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                    if let install = made.install {
                        copyable(label: JoinToken.Words.installLabel, text: install, copy: JoinToken.Words.copyInstall)
                        if let cloud = made.cloudInit {
                            copyable(label: JoinToken.Words.cloudLabel, text: cloud, copy: JoinToken.Words.copyCloud)
                        }
                    } else {
                        // NO INSTALL COMMAND from this fleet: the token by
                        // itself, for a machine that is installed already.
                        copyable(label: nil, text: JoinToken.Words.noInstall(made.token), copy: JoinToken.Words.copyToken, copying: made.token)
                    }
                    Text(JoinToken.Words.shownOnce)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                } header: {
                    SectionHead(made.hostId)
                }
            }
        }
        .fleetPage()
        .navigationTitle(JoinToken.Words.section)
    }

    /// Words above a command, the command, and its Copy.
    @ViewBuilder
    private func copyable(label: String?, text: String, copy: String, copying: String? = nil) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            if let label {
                Text(label)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
            Text(text)
                .fleetType(.microMono)
                .foregroundStyle(Design.Palette.ink)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            Button(copied == copy ? JoinToken.Words.copied : copy) {
                UIPasteboard.general.string = copying ?? text
                copied = copy
            }
            .buttonStyle(.fleetQuiet)
            .accessibilityLabel(copy)
        }
    }

    private func until(_ ms: Double) -> String {
        Date(timeIntervalSince1970: ms / 1000).formatted(date: .abbreviated, time: .shortened)
    }

    @MainActor
    private func make() async {
        making = true
        problem = ""
        copied = nil
        defer { making = false }
        do {
            made = try await Fleet(settings: settings).makeJoinToken(hostId: name, hours: hours, runAs: runAs)
            name = ""
        } catch {
            problem = error.localizedDescription
        }
    }
}
