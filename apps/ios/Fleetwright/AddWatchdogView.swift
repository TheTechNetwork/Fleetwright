import SwiftUI

/// Add Fleetwright's reconnect watchdog to a Xen Orchestra that predates it,
/// through the pool master that runs its VM. docs/hypervisors.md, "When Xen
/// Orchestra loses a pool"; the machine's half is src/fleet/host/xo-watchdog.js.
///
/// WHY THROUGH THE POOL MASTER. Xen Orchestra's API can load a plugin and
/// cannot install one, and one Fleetwright installed has no login anybody
/// holds. What reaches inside it is the pool master that runs its VM, with
/// the root password, so this is an install's first half asked for a second
/// reason: the pool master's address, a machine in the fleet that reaches it
/// over SSH, its host key compared, and its root password, sealed to one job
/// on that machine.
///
///   1. `xoprobe` of the pool master's address, whose answer says what
///      answered SSH there and with which host keys; the machines offered are
///      the ones an install would offer (DeployWords.canInstall), because the
///      job reaches the pool master with the same tools.
///   2. `xosetup watchdog`, pinned to that key's SHA-256. The job's key is
///      checked before anything is sealed to it, under the watchdog's own
///      context (XOSetupKey.isSignedForWatchdog), so an install's key cannot
///      be handed this root password, nor this job's key an install's.
///   3. `xosetup run`: the root password and the address this pool's Xen
///      Orchestra answers on, as this phone has it saved, sealed under the
///      watchdog's own binding (Seal.xowatchdogAAD). Nothing comes back, so
///      there is no reply key. The password leaves this screen's state the
///      moment it is sealed.
///   4. Progress: polled while this screen is open, and on the Lock Screen as
///      a watchdog, because Xen Orchestra is down for those minutes and the
///      person will want to know when it is back. The machine's last sentence
///      is the result, and says whether Xen Orchestra's VM was started again.
///
/// The same Form, rows and single asking card as the install it is modelled
/// on (DeployXOView, docs/design-system.md §4). The one thing that spends
/// emphasis is the host key question, because it is the screen asking; the
/// sentence that says Xen Orchestra goes down is plain ink, because it is
/// what will happen, not a warning about something that might.
struct AddWatchdogView: View {
    let settings: Settings
    /// Where this pool's Xen Orchestra answers, as this phone has it saved:
    /// what the machine finds its VM by.
    let xoAddress: String
    @Environment(\.dismiss) private var dismiss

    /// The pool master is filled in from this phone's record for the pool:
    /// the address an install began with, or else the first of the addresses
    /// setup read off the pool for its master (`masters`), which the pool's
    /// own page already shows. Only when the record has neither does the
    /// person type it.
    ///
    /// THE SECOND SOURCE IS NEW. Only an install's record names the address
    /// it began with, so for a Xen Orchestra Fleetwright did not install,
    /// which is the one this screen is for, the field was always empty and
    /// the person was asked for an address the pool's page was showing
    /// them. Setup read it from Xen Orchestra (poolMastersOf in
    /// xo-setup.js); the host key is still compared before anything is sent.
    init(settings: Settings, xoAddress: String) {
        self.settings = settings
        self.xoAddress = xoAddress
        let installed = XOSetupHandoff.poolMaster(of: xoAddress)
        let read = XOSetupHandoff.masters(of: xoAddress)
        _address = State(initialValue: installed ?? read.first ?? "")
        _filled = State(initialValue: installed != nil ? .install : read.isEmpty ? nil : .pool(also: Array(read.dropFirst())))
    }

    @State private var address = ""
    @State private var filled: WatchdogWords.Filled?
    @State private var probing = false
    /// What every machine found, or nil until asked.
    @State private var probes: [Fleet.Probe]?
    @State private var probeText = ""
    @State private var chosen: Fleet.Probe?
    /// The person compared the host key with the pool master's own and said
    /// it matches. About one key from one machine: reset when either changes.
    @State private var matched = false
    @State private var rootPassword = ""
    @State private var busy = false
    @State private var result = ""
    @State private var failed = false
    @State private var begun: Begun?
    /// The fingerprint the person is asked to compare, when the vault has not
    /// vouched for the machine.
    @State private var toCompare: String?
    @State private var job: String?
    @State private var hostId = ""
    @State private var progress: Fleet.SetupState?
    @State private var cancelRequested = false

    private struct Begun {
        let job: String
        let hostId: String
        let address: String
        let key: String
        let fingerprint: String
        /// `begin`'s `can`: what this machine does beyond adding it. Empty
        /// from a machine older than the question.
        let can: [String]
    }

    private var fleet: Fleet { Fleet(settings: settings) }
    private var trimmedAddress: String { address.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var able: [Fleet.Probe] { (probes ?? []).filter { DeployWords.canInstall($0) } }
    private var running: Bool {
        guard job != nil else { return false }
        return XOSetupWords.isLive(progress?.state ?? "running")
    }
    private var liveState: XOSetupAttributes.ContentState? { XOSetupActivities.contentState(progress) }

    var body: some View {
        Form {
            Section {
                Text(WatchdogWords.intro)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
            }
            whereSection
            if probes != nil { machinesSection }
            if let chosen, job == nil, let key = DeployWords.hostKey(chosen) {
                hostKeySection(chosen, key: key)
                passwordSection(chosen)
            }
            if let job { progressSection(job) }
            if !result.isBlank {
                Section {
                    Text(result)
                        .fleetType(.label)
                        .foregroundStyle(failed ? Design.Palette.bad : Design.Palette.ink)
                        .textSelection(.enabled)
                }
            }
        }
        .fleetPage()
        .navigationTitle(WatchdogWords.title)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: job) { await follow() }
    }

    // MARK: The pool master

    private var whereSection: some View {
        Section {
            TextField("Address of the pool master", text: $address)
                .fleetField()
                .textContentType(.URL)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .disabled(job != nil || busy)
                .onChange(of: address) { _, _ in
                    guard job == nil else { return }
                    probes = nil
                    chosen = nil
                    probeText = ""
                    matched = false
                    toCompare = nil
                }
            Button(probing ? "Asking your machines…" : "Find a machine that can reach it over SSH") { Task { await probe() } }
                .stepStyle(primary: chosen == nil && job == nil)
                .disabled(probing || busy || job != nil || !XOSetupKey.isAddress(trimmedAddress))
                .frame(minHeight: 44)
            if !probeText.isBlank {
                Text(probeText)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
        } header: {
            SectionHead("The pool master")
        } footer: {
            Text(WatchdogWords.whereFooter(filled))
        }
    }

    // MARK: Which machine

    private var machinesSection: some View {
        Section {
            if let nobody = WatchdogWords.nobody(probes ?? [], address: trimmedAddress) {
                Text(nobody)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
            }
            ForEach(probes ?? []) { probe in
                if DeployWords.canInstall(probe) {
                    Button { choose(probe) } label: { probeRow(probe) }
                        .disabled(job != nil)
                } else if DeployWords.hasRow(probe) {
                    // Said, and not offered (C-2): it reached the pool
                    // master and cannot do this from there, or it could not
                    // reach it, and the row says why.
                    probeRow(probe)
                }
            }
        } header: {
            SectionHead("Which machine adds it")
        }
    }

    private func probeRow(_ probe: Fleet.Probe) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
            VStack(alignment: .leading, spacing: Design.Space.hair) {
                Text(probe.hostId)
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
                Text(WatchdogWords.describe(probe))
                    .fleetType(.label)
                    .foregroundStyle(DeployWords.canInstall(probe) ? Design.Palette.inkDim : Design.Palette.attention)
            }
            Spacer(minLength: 0)
            if chosen?.hostId == probe.hostId {
                Image(systemName: "checkmark")
                    .foregroundStyle(Design.Palette.accent)
                    .accessibilityLabel("Chosen")
            }
        }
        .contentShape(Rectangle())
        .frame(minHeight: 44)
    }

    // MARK: The host key

    /// THE QUESTION THIS SCREEN ASKS, in an install's words: an SSH host key
    /// is vouched for by nobody, so it is always asked about.
    private func hostKeySection(_ probe: Fleet.Probe, key: Fleet.Probe.SSH.Key) -> some View {
        Section {
            VStack(alignment: .leading, spacing: Design.Space.insideTight) {
                Text("Check this key on the pool master")
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.attention)
                Text("On the pool master’s console, open Local Command Shell and run:")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
                Text(DeployWords.keygenCommand(key.type))
                    .fleetType(.labelMono)
                    .foregroundStyle(Design.Palette.ink)
                    .textSelection(.enabled)
                Text("It prints this fingerprint, as \(probe.hostId) saw it. If it prints another, something else answered at \(trimmedAddress).")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
                Text(key.fingerprint)
                    .fleetType(.labelMono)
                    .foregroundStyle(Design.Palette.ink)
                    .textSelection(.enabled)
            }
            .padding(.vertical, Design.Space.hair)
            Toggle(isOn: $matched) {
                Text("It matches the pool master’s")
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
            }
            .tint(Design.Palette.accent)
            .frame(minHeight: 44)
            .disabled(busy || toCompare != nil)
        } header: {
            SectionHead("Its SSH host key")
        } footer: {
            Text("The root password goes only to a server that answers with this key.")
        }
    }

    // MARK: The root password, and what happens

    private func passwordSection(_ probe: Fleet.Probe) -> some View {
        Section {
            SecureField("Root password of the pool master", text: $rootPassword)
                .fleetField()
                .textContentType(.password)
                .disabled(busy || toCompare != nil)
            // WHAT WILL HAPPEN, said before the button rather than after it:
            // Xen Orchestra goes down for those minutes, and the person
            // should choose when.
            Text(WatchdogWords.whatHappens(xoAddress))
                .fleetType(.label)
                .foregroundStyle(Design.Palette.ink)
            if let toCompare {
                compareRows(toCompare)
            } else {
                Button(busy ? "Beginning…" : WatchdogWords.addFrom(probe.hostId)) { Task { await begin(probe) } }
                    .buttonStyle(.fleetPrimary)
                    .disabled(busy || !matched || rootPassword.isEmpty || !XOSetupKey.isAddress(xoAddress))
                    .frame(minHeight: 44)
            }
            // THE CUSTODY, ONCE, BEHIND A DISCLOSURE, as on an install.
            DisclosureGroup {
                Text(WatchdogWords.custody(probe.hostId))
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            } label: {
                Text(DeployWords.custodyTitle).frame(minHeight: 44, alignment: .leading)
            }
            .disabled(busy)
        } header: {
            SectionHead("Root password")
        } footer: {
            Text(WatchdogWords.passwordFooter)
        }
    }

    /// The same comparison an install asks for, in the same words.
    @ViewBuilder private func compareRows(_ fingerprint: String) -> some View {
        // A VM PROTECTED FROM SHUTDOWN is lifted and put back by a machine
        // that says it does (`watchdog-unprotect`), and said here, before the
        // password goes, only for one that does: an older machine stops at
        // the shutdown instead, and saying otherwise would be a claim (C-5).
        if begun?.can.contains("watchdog-unprotect") == true {
            Text(WatchdogWords.unprotect)
                .fleetType(.label)
                .foregroundStyle(Design.Palette.ink)
        }
        Text("First time using \(begun?.hostId ?? "that machine"). On it, run `fleetwright-sidecar identity` and check it shows this:")
            .fleetType(.label)
            .foregroundStyle(Design.Palette.ink)
        Text(fingerprint)
            .fleetType(.labelMono)
            .foregroundStyle(Design.Palette.ink)
            .textSelection(.enabled)
        Button(busy ? "Sending…" : "They match") { Task { await send() } }
            .buttonStyle(.fleetPrimary)
            .disabled(busy)
            .frame(minHeight: 44)
        Button("Cancel", role: .cancel) { Task { await abandon() } }
            .buttonStyle(.fleetQuiet)
            .disabled(busy)
            .frame(minHeight: 44)
    }

    // MARK: Progress

    private func progressSection(_ job: String) -> some View {
        Section {
            VStack(alignment: .leading, spacing: Design.Space.insideTight) {
                Text(liveState.map { XOSetupWords.headline($0, purpose: "watchdog") } ?? XOSetupWords.watchdogRunning)
                    .fleetType(.bodyStrong)
                    .foregroundStyle(tone(progress?.state))
                    .contentTransition(.opacity)
                if let state = liveState, XOSetupWords.ordinal(state) != nil {
                    let (value, total) = XOSetupWords.bar(state)
                    ProgressView(value: value, total: total)
                        .tint(Design.Palette.active)
                        .animation(Design.Motion.change, value: value)
                    Text(DeployWords.stepLine(step: state.step, of: state.of, fill: state.fill))
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                        .contentTransition(.opacity)
                }
                // THE MACHINE'S SENTENCE. While it runs, the step; once it
                // has ended, the result, which says whether Xen Orchestra's
                // VM was started again, so it is read at full weight.
                if let text = progress?.text, !text.isBlank {
                    Text(text)
                        .fleetType(.label)
                        .foregroundStyle(running ? Design.Palette.inkDim : Design.Palette.ink)
                        .textSelection(.enabled)
                }
            }
            .animation(Design.Motion.change, value: progress?.phase)
            .animation(Design.Motion.change, value: progress?.state)
            .padding(.vertical, Design.Space.hair)
            if running, !cancelRequested {
                Button("Cancel", role: .destructive) { Task { await cancel(job) } }
                    .buttonStyle(.fleetQuiet)
                    .disabled(busy)
                    .frame(minHeight: 44)
            } else if running {
                EmptyView()
            } else if progress?.state == "done" {
                Button("Done") { dismiss() }
                    .buttonStyle(.fleetPrimary)
                    .frame(minHeight: 44)
            } else {
                // A new begin, because the key was for the job that ended.
                Button("Try again") { reset() }
                    .buttonStyle(.fleetPrimary)
                    .frame(minHeight: 44)
            }
        } header: {
            SectionHead("On \(hostId)")
        }
    }

    private func tone(_ state: String?) -> Color {
        switch state ?? "" {
        case "done": return Design.Palette.ok
        case "failed": return Design.Palette.bad
        case "cancelled": return Design.Palette.inkDim
        default: return Design.Palette.ink
        }
    }

    // MARK: Actions

    @MainActor
    private func probe() async {
        probing = true
        defer { probing = false }
        probes = nil
        chosen = nil
        probeText = ""
        matched = false
        result = ""
        failed = false
        do {
            let reply = try await fleet.xoprobe(address: trimmedAddress)
            guard reply.ok != false else {
                probeText = reply.text ?? "No machine tried that address."
                return
            }
            guard let found = reply.probes else {
                probeText = "This fleet did not say which machines tried. Update it, then try again."
                return
            }
            probes = found
            // One machine that can is not a choice, so it is chosen.
            if able.count == 1 { chosen = able.first }
        } catch {
            probeText = error.localizedDescription
        }
    }

    private func choose(_ probe: Fleet.Probe) {
        if chosen?.hostId != probe.hostId { matched = false }
        chosen = probe
        toCompare = nil
        begun = nil
        result = ""
        failed = false
    }

    @MainActor
    private func begin(_ probe: Fleet.Probe) async {
        guard matched, let key = DeployWords.hostKey(probe) else { return }
        busy = true
        defer { busy = false }
        result = ""
        failed = false
        let target = trimmedAddress
        if let stale = begun {
            _ = try? await fleet.cancelSetup(job: stale.job)
            begun = nil
        }
        do {
            // A host older than the phase answers `host_outdated`, and its
            // words are what is shown.
            let reply = try await fleet.beginWatchdog(address: target, pin: key.sha256, host: probe.hostId)
            guard reply.ok != false, let setup = reply.xosetup, let begunJob = setup.job,
                  let jobKey = setup.key, let keySig = setup.keySig, let hostKey = setup.hostKey
            else {
                refuse(reply.text ?? "\(probe.hostId) did not begin adding the watchdog.")
                return
            }
            let machine = reply.hostId ?? probe.hostId
            // THE KEY IS CHECKED BEFORE ANYTHING IS SEALED TO IT, under the
            // watchdog's own context and over the host key the person
            // compared: an install's key, or one signed over another pool
            // master's key, does not pass.
            guard XOSetupKey.isSignedForWatchdog(key: jobKey, keySig: keySig, hostKey: hostKey, address: target, job: begunJob, pin: key.sha256) else {
                _ = try? await fleet.cancelSetup(job: begunJob)
                refuse("The key \(machine) answered with did not come from that machine, so the root password was not sent.")
                return
            }
            let fingerprint = PhoneVault.fingerprint(hostKey)
            begun = Begun(job: begunJob, hostId: machine, address: target, key: jobKey, fingerprint: fingerprint, can: setup.can ?? [])
            switch await vaultApproval(of: machine, key: hostKey) {
            case .approved:
                await send()
            case .anotherKey:
                _ = try? await fleet.cancelSetup(job: begunJob)
                begun = nil
                refuse("The key \(machine) answered with did not come from that machine: it is not the key this phone approved for it. The root password was not sent.")
            case .none:
                toCompare = fingerprint
            }
        } catch {
            refuse(error.localizedDescription)
        }
    }

    /// What this phone's vault says about the key that machine answered
    /// with, or `.none` when it cannot ask, as an install asks it
    /// (PhoneVault.approval).
    private func vaultApproval(of hostId: String, key: Fleet.Host.PublicKey) async -> PhoneVault.Approval {
        guard PhoneGitHub(settings: settings).signedIn,
              let contents = try? await PhoneVault(settings: settings).list(fleet)
        else { return .none }
        return PhoneVault.approval(contents.grants, hostId: hostId, key: key)
    }

    /// The root password and where Xen Orchestra answers, sealed to the
    /// job's key and sent. The password is cleared from this screen the
    /// moment it is sealed, before the send.
    @MainActor
    private func send() async {
        guard let begun else { return }
        busy = true
        defer { busy = false }
        let sealed: [String: String]
        do {
            sealed = try Seal.seal(
                to: begun.key,
                aad: Seal.xowatchdogAAD(job: begun.job, address: begun.address),
                payload: [
                    "v": 1,
                    "purpose": "watchdog",
                    "root": ["password": rootPassword],
                    "xo": ["address": xoAddress],
                ]
            )
        } catch {
            refuse(error.localizedDescription)
            return
        }
        rootPassword = ""
        toCompare = nil
        let joined = "\(sealed["epk"] ?? "").\(sealed["iv"] ?? "").\(sealed["ct"] ?? "")"
        do {
            let answer = try await fleet.runSetup(job: begun.job, sealed: joined)
            guard answer.ok != false else {
                refuse(answer.text ?? "\(begun.hostId) did not take the root password.")
                return
            }
            hostId = begun.hostId
            progress = answer.xosetup
            job = begun.job
            self.begun = nil
            XOSetupActivities.start(fleet: fleet, job: begun.job, hostId: begun.hostId, address: begun.address,
                                    progress: answer.xosetup, purpose: "watchdog",
                                    otherwise: XOSetupAttributes.ContentState(step: 0, of: 0, phase: "reach", state: "running", since: Date()))
        } catch {
            refuse(error.localizedDescription)
        }
    }

    @MainActor
    private func abandon() async {
        rootPassword = ""
        toCompare = nil
        if let begun { _ = try? await fleet.cancelSetup(job: begun.job) }
        begun = nil
        result = "Nothing was sent."
        failed = false
    }

    @MainActor
    private func cancel(_ job: String) async {
        busy = true
        defer { busy = false }
        do {
            let reply = try await fleet.cancelSetup(job: job)
            if let state = reply.xosetup { await apply(state) }
            if reply.ok == false {
                refuse(reply.text ?? "It could not be stopped.")
            } else {
                cancelRequested = true
            }
        } catch {
            refuse(error.localizedDescription)
        }
    }

    @MainActor
    private func follow() async {
        guard let job else { return }
        while !Task.isCancelled, running {
            guard (try? await Task.sleep(for: .seconds(3))) != nil else { return }
            guard let reply = try? await fleet.setupStatus(job: job) else { continue }
            if let state = reply.xosetup {
                await apply(state)
            } else if reply.ok == false {
                await apply(Fleet.SetupState(job: job, state: "failed", text: reply.text ?? "This job is no longer listed."))
            }
        }
    }

    /// Nothing is handed back to a watchdog's job, so there is nothing to
    /// collect: the state, on the screen and on the Lock Screen.
    @MainActor
    private func apply(_ state: Fleet.SetupState) async {
        progress = state
        guard let job else { return }
        await XOSetupActivities.apply(job: job, progress: state)
    }

    private func reset() {
        job = nil
        progress = nil
        begun = nil
        cancelRequested = false
        toCompare = nil
        matched = false
        result = ""
        failed = false
    }

    private func refuse(_ text: String) {
        result = text
        failed = true
    }

}

/// Adding the watchdog's words, the same on Android (XoWatchdog.kt).
enum WatchdogWords {
    /// The row on the pool's page, and this screen's title.
    static let title = "Add the reconnect watchdog"

    /// What it does and when to add it, in one line each. How it gets in
    /// (through the pool master that runs Xen Orchestra's VM) is what the
    /// rest of the screen asks for, and docs/hypervisors.md says why.
    static let intro = "Reconnects lost pools automatically. Add it if Fleetwright didn’t install this Xen Orchestra."

    /// Where the address in the field came from.
    enum Filled: Equatable {
        /// The one an install began with.
        case install
        /// The first of the addresses setup read off the pool for its
        /// master, with the others it answers on.
        case pool(also: [String])
    }

    static func whereFooter(_ filled: Filled?) -> String {
        switch filled {
        case .install?:
            return "Filled in from when Fleetwright installed this Xen Orchestra."
        case .pool(let also)?:
            return "Filled in from the pool’s master, as Xen Orchestra named it." + (also.isEmpty ? "" : " It also answers on \(also.joined(separator: ", ")).")
        case nil:
            return "The host that runs Xen Orchestra’s VM, or its pool’s master."
        }
    }

    /// Said when the address typed is Xen Orchestra's own. A machine that
    /// finds Xen Orchestra at an address does not look for SSH there, so
    /// every machine came back with nothing to say about SSH, and the screen
    /// read that as machines needing an update: the wrong cause and the
    /// wrong fix, for the address a person is most likely to type here.
    static func isXo(_ address: String) -> String {
        "\(address) is Xen Orchestra itself. Enter the pool master’s address: the XCP-ng host its VM runs on."
    }

    /// What will happen, and what it costs: Xen Orchestra is away for those
    /// minutes, and this pool's page with it.
    static func whatHappens(_ xo: String) -> String { "Xen Orchestra at \(xo) goes offline for 1 to 2 minutes." }

    /// What a machine that says `watchdog-unprotect` does with a VM whose
    /// "Protect from accidental shutdown" is on: lifted for the add, and put
    /// back as it was. The same sentence on Android (XoWatchdog.UNPROTECT).
    static let unprotect = "If its VM is protected from shutdown, that is turned off for this and turned back on after."


    static func addFrom(_ host: String) -> String { "Add it from \(host)" }

    /// The footer says the result; the custody is behind the disclosure.
    static let passwordFooter = "Used once and not stored."
    static func custody(_ host: String) -> String {
        "The root password signs in to the pool master over SSH once, and \(host) forgets it as soon as it has. "
            + "It is encrypted on this phone so that only \(host) can read it."
    }

    /// What one machine found over SSH, in an install's words: the job
    /// reaches the pool master with the same tools (DeployWords.describe).
    static func describe(_ probe: Fleet.Probe) -> String { DeployWords.describe(probe) }

    /// Why no machine is offered when none reached the SSH server, in an
    /// install's words; nil when one did, and its row says the rest.
    static func nobody(_ probes: [Fleet.Probe], address: String) -> String? {
        if !probes.contains(where: { $0.ssh?.reachable == true }), probes.contains(where: { $0.xo == true }) { return isXo(address) }
        return DeployWords.nobody(probes, address: address)
    }
}
