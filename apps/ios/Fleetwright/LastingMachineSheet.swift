import SwiftUI

// A LASTING MACHINE (protocol 32, docs/hypervisors.md "A lasting machine"):
// a VM made from this phone on your own Proxmox VE cluster or Xen Orchestra
// pool, with nested virtualization on, that joins the fleet like a machine
// you set up yourself and stays until you remove it.
//
// WHERE IT SHOWS: a section on the hypervisor's page (LastingSection), the
// page that makes one (LastingMachineSheet), and two facts on the machine's
// own page (LastingHostSection). The words are LastingWords, the same table
// on Android (LastingMachine.kt); test/lasting-in-apps.test.js holds the two
// equal.
//
// OFFERED ONLY WHERE IT WORKS (C-2): "Make a lasting machine" is drawn only
// when the fleet named a machine that can make one (`lastingBy`) and said
// nothing stands in the way (`lastingWhy` nil). Everywhere else one line says
// why, in the place the button would be. Delete is drawn only where a machine
// can be asked to remove it. Nothing from an older coordinator draws no
// section.
//
// SIGNED HERE, FOR THE ONE MACHINE THE FLEET NAMED: a machine takes it only
// signed by you, on this phone, for that request, never under a delegation
// (intent-signature.js NEVER_DELEGATED_VERBS).
//
// MOTION: the list's rows crossfade when the fleet's answer changes; nothing
// else moves.

/// Every sentence the feature says, the same on Android.
enum LastingWords {
    static let header = "Lasting machines"
    static let make = "Make a lasting machine"
    static let none = "None yet. A lasting machine joins the fleet like a machine you set up yourself, can run microVMs, and stays until you remove it."
    static let howToTurnOn = "How to turn it on"
    static let setUpToCheck = "Set it up again to check"

    /// Why no lasting machine can be made here, in place of the button.
    static func why(_ code: String?, kind: String, node: String?, box: String?) -> String? {
        let at = node ?? "its node"
        let who = box ?? "The machine managing it"
        switch code {
        case "nested_off": return "Nested virtualization is off at \(at), so a machine here couldn’t run microVMs."
        case "nested_unknown":
            return kind == "proxmox"
                ? "This cluster was set up before Fleetwright checked for nested virtualization."
                : "Xen Orchestra didn’t say whether this pool’s hosts have hardware virtualization."
        case "no_hvm": return "A host in this pool has no hardware virtualization, so a machine here couldn’t run microVMs."
        case "outdated": return "\(who) needs updating before it can make lasting machines."
        case "unreachable": return "Can’t see this hypervisor right now: no machine managing it reached it on its last look."
        case "no_image": return "There is no machine image here to make one from. Set it up again to build one."
        default: return nil
        }
    }

    /// One machine's line: its name, state and size.
    static func row(name: String, state: String?, cpus: Int?, memoryGB: Int?, diskGB: Int?) -> String {
        var parts = [name]
        if let state { parts.append(state) }
        if let cpus { parts.append("\(cpus) CPUs") }
        if let memoryGB { parts.append("\(memoryGB) GB") }
        if let diskGB { parts.append("\(diskGB) GB disk") }
        return parts.joined(separator: " · ")
    }

    /// Where its network is.
    static func behind(_ behind: String?, network: String?, kind: String) -> String? {
        switch behind {
        case "edge": return "Behind the edge router"
        case "fence": return kind == "proxmox" ? "Behind the cluster’s firewall" : "Fenced from the machines beside it"
        case "chosen": return network.map { "On \($0)" }
        default: return nil
        }
    }

    static let joining = "Joining"
    static let notJoined = "Didn’t join, and its join token has run out. Delete it and make it again."
    static let notInFleet = "Not in the fleet"

    static let remove = "Delete"
    static func removeTitle(_ name: String) -> String { "Delete \(name)?" }
    static func removeMessage(_ address: String) -> String {
        "This deletes its VM on \(address), disk and all, and takes it out of the fleet. Any session on it ends. This can’t be undone."
    }
    static let cancel = "Cancel"

    // The page that makes one.
    static let sheetTitle = "New lasting machine"
    static let nameLabel = "Name"
    static let nameHint = "Its name in the fleet and its host name: lowercase letters, digits and dashes."
    static let nameBad = "Lowercase letters, digits and dashes, up to 31, not starting or ending with a dash, and not starting holder-, vm- or gha-."
    static let image = "Image"
    static let cpus = "CPUs"
    static let memory = "Memory"
    static let disk = "Disk"
    static func diskFixed(_ gb: Int?) -> String {
        gb.map { "The disk is the image’s \($0) GB. Set the cluster up again to choose a larger one." }
            ?? "The disk is the image’s own size. Set the cluster up again to choose a larger one."
    }
    static let network = "Network"
    static let networkDefault = "Reaches the internet and nothing private"
    static let noteProxmox = "It uses the node’s own CPU type, so it can’t move live to a node with a different CPU."
    static let noteXo = "Experimental on XCP-ng: nested virtualization may not work, and it can’t move live to another host. Whether it can run microVMs shows once it joins."
    static let footer = "It stays until you remove it, and uses this hypervisor’s CPU, memory and disk the whole time."
    static func makeButton(_ name: String) -> String { name.isEmpty ? "Make it" : "Make \(name)" }
    static let making = "Making…"

    // Turning nested virtualization on at a node.
    static let turnOnTitle = "Nested virtualization"
    static let turnOnLead = "Run these in the node’s Shell, then restart the node. Every VM on it stops while it restarts, this cluster’s own machine and edge router included. Then set the cluster up again, which measures it again."
    static func turnOnCommands(_ vendor: String?) -> [String] {
        let module = vendor == "amd" ? "kvm_amd" : "kvm_intel"
        return [
            "echo \"options \(module) nested=1\" > /etc/modprobe.d/fleetwright-nested.conf",
            "grep -r nested /etc/modprobe.d",
            "cat /sys/module/\(module)/parameters/nested",
        ]
    }
    static let turnOnAfter = "The second command shows any other file that turns it off. The last should print Y after the restart."

    // The machine's own page.
    static let factLasting = "Lasting machine"
    static func lastingWhere(kind: String, address: String) -> String {
        let place = kind == "proxmox" ? "Proxmox VE" : "Xen Orchestra"
        return "On \(place) at \(address), and stays until you remove it."
    }
    static let removeThis = "Delete this machine"
    static func revokeKeepsVm(_ address: String) -> String { "Its VM on \(address) stays; delete it from that hypervisor’s page." }

    // Whether a machine can run microVMs, as it measured from inside.
    static let factMicroVMs = "MicroVMs"
    static let canRun = "Can run them"
    static let cantRun = "Can’t run them"
    static let notChecked = "Not checked yet"
    static func kvmWhy(_ code: String?) -> String? {
        switch code {
        case "no_cpu": return "The hypervisor doesn’t pass virtualization through to this machine."
        case "no_module": return "Its kernel has no KVM."
        case "no_access": return "Fleetwright can’t open /dev/kvm here. Update Fleetwright on it, or run: sudo usermod -aG kvm fleetwright, then restart it."
        case "no_vm": return "KVM is there but refused to start a virtual machine."
        case "platform": return "A Mac has no KVM."
        default: return nil
        }
    }

    /// The sizes offered, as the fleet allows them (protocol/lasting.js LASTING_LIMITS).
    static let cpuChoices = [2, 4, 8]
    static let memoryChoices = [4, 8, 16, 32]
    static let diskChoices = [32, 64, 128]

    /// How long a join token lasts, after which a machine that has not joined will not.
    static let joinWindow: Double = 3_600_000
}

/// A name a lasting machine may have: the protocol's own rule
/// (protocol/lasting.js LASTING_NAME_RE), the same on Android.
enum LastingName {
    static let rule = "^(?!(?:holder|vm|gha)-)[a-z0-9](?:[a-z0-9-]{0,29}[a-z0-9])?$"
    static func ok(_ name: String) -> Bool { name.range(of: rule, options: .regularExpression) != nil }
}

/// Whole GB from bytes, or nil.
private func gigabytes(_ bytes: Double?) -> Int? {
    guard let bytes, bytes > 0 else { return nil }
    return Int((bytes / 1_073_741_824).rounded())
}

/// The section on a hypervisor's page: its lasting machines, and the one way
/// to make another, or why there is none.
struct LastingSection: View {
    let settings: Settings
    /// The hypervisor as the page opened with it; refreshed from the fleet here.
    let start: Fleet.Hypervisor

    @State private var now: Fleet.Hypervisor?
    @State private var images: [Fleet.VMImage] = []
    @State private var removing: Fleet.Hypervisor.LastingMachine?
    @State private var busy = false
    @State private var result = ""

    private var h: Fleet.Hypervisor { now ?? start }

    var body: some View {
        // NOTHING FROM AN OLDER COORDINATOR: no section (C-5). A list from a
        // box that could say, or only why none can be made (every box
        // managing it too old to say draws that line and no list).
        if h.lasting != nil || h.lastingWhy != nil {
            SectionHead(LastingWords.header)
                .accessibilityAddTraits(.isHeader)
                .padding(.top, Design.Space.insideTight)
                .fleetRow()
                .task { await load() }
            if let machines = h.lasting {
                VStack(alignment: .leading, spacing: 0) {
                    if machines.isEmpty {
                        Text(LastingWords.none)
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.inkDim)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    }
                    ForEach(machines) { m in
                        if m.id != machines.first?.id { RowHairline() }
                        row(m)
                    }
                }
                .animation(Design.Motion.change, value: machines)
                .fleetRow()
            }
            offer
            if !result.isBlank {
                Text(result)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
                    .textSelection(.enabled)
                    .fleetRow()
            }
        }
    }

    /// Make one, or the line that says why not, with its one way forward.
    @ViewBuilder private var offer: some View {
        if let line = LastingWords.why(h.lastingWhy, kind: h.kind, node: h.nested?.node, box: h.boxes.first?.hostId) {
            VStack(alignment: .leading, spacing: Design.Space.insideTight) {
                Text(line)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                if h.onProxmox && h.lastingWhy == "nested_off" {
                    NavigationLink(LastingWords.howToTurnOn) { NestedHowToView(vendor: h.nested?.vendor) }
                        .buttonStyle(.fleetQuiet)
                        .frame(minHeight: 44)
                }
                if h.onProxmox && (h.lastingWhy == "nested_unknown" || h.lastingWhy == "no_image") {
                    NavigationLink(LastingWords.setUpToCheck) { AddProxmoxView(settings: settings, startNode: HypervisorAddress.node(h.address)) }
                        .buttonStyle(.fleetQuiet)
                        .frame(minHeight: 44)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .fleetRow()
        } else if let by = h.lastingBy, h.lastingWhy == nil {
            NavigationLink {
                LastingMachineSheet(settings: settings, hypervisor: h, host: by, images: images.filter { $0.address == h.address && ($0.kind ?? "xo") == h.kind && $0.nested == "yes" }) { said in
                    result = said
                    Task { await load() }
                }
            } label: {
                Label(LastingWords.make, systemImage: "plus")
                    .fleetType(.body)
                    .foregroundStyle(Design.Palette.accent)
                    .frame(minHeight: 44, alignment: .leading)
            }
            .fleetRow()
        }
    }

    private func row(_ m: Fleet.Hypervisor.LastingMachine) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
                Text(LastingWords.row(name: m.name, state: m.state, cpus: m.cpus, memoryGB: gigabytes(m.memory), diskGB: gigabytes(m.disk)))
                    .fleetType(.body)
                    .foregroundStyle(Design.Palette.ink)
                Spacer(minLength: 0)
                // DELETE WHERE A MACHINE CAN BE ASKED (C-2).
                if h.lastingBy != nil {
                    Button(LastingWords.remove, role: .destructive) { removing = m }
                        .buttonStyle(.fleetQuiet)
                        .frame(minHeight: 44)
                        .disabled(busy)
                }
            }
            if let line = LastingWords.behind(m.behind, network: m.network, kind: h.kind) {
                Text(line).fleetType(.label).foregroundStyle(Design.Palette.inkDim)
            }
            if let joined = joinedLine(m) {
                Text(joined.text)
                    .fleetType(.label)
                    .foregroundStyle(joined.asks ? Design.Palette.attention : Design.Palette.inkDim)
            }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .padding(.vertical, Design.Space.insideTight)
        .alert(LastingWords.removeTitle(removing?.name ?? ""), isPresented: Binding(get: { removing?.id == m.id }, set: { if !$0 { removing = nil } })) {
            Button(LastingWords.cancel, role: .cancel) {}
            Button(LastingWords.remove, role: .destructive) { Task { await remove(m) } }
        } message: {
            Text(LastingWords.removeMessage(h.address))
        }
    }

    /// Whether it joined, in words: nothing once it has, since joined is what
    /// a lasting machine is for; a word in the attention colour when it will not.
    private func joinedLine(_ m: Fleet.Hypervisor.LastingMachine) -> (text: String, asks: Bool)? {
        switch m.joined {
        case "yes": return nil
        case "revoked": return (LastingWords.notInFleet, true)
        case "no":
            guard let made = m.madeAt else { return nil }
            return Date().timeIntervalSince1970 * 1000 - made < LastingWords.joinWindow ? (LastingWords.joining, false) : (LastingWords.notJoined, true)
        default: return nil
        }
    }

    private func remove(_ m: Fleet.Hypervisor.LastingMachine) async {
        guard let by = h.lastingBy else { return }
        busy = true
        defer { busy = false }
        do {
            let reply = try await Fleet(settings: settings).removeLasting(host: by, name: m.name)
            result = reply.text ?? ""
        } catch {
            result = error.localizedDescription
        }
        await load()
    }

    private func load() async {
        let fleet = Fleet(settings: settings)
        if let all = try? await fleet.hypervisors(), let mine = all.first(where: { $0.kind == start.kind && $0.address == start.address }) { now = mine }
        if let got = try? await fleet.vmImages() { images = got }
    }
}

/// The page that makes one: its name, image, size and network, and what it
/// costs, then one button that names it.
struct LastingMachineSheet: View {
    let settings: Settings
    let hypervisor: Fleet.Hypervisor
    let host: String
    let images: [Fleet.VMImage]
    let done: (String) -> Void

    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var image = ""
    @State private var cpus = 4
    @State private var memory = 8
    @State private var disk: Int?
    @State private var network = ""
    @State private var busy = false
    @State private var said = ""

    private var chosen: Fleet.VMImage? { images.first { $0.template == image } ?? images.first }
    private var canMake: Bool { LastingName.ok(name) && chosen != nil && !busy }

    var body: some View {
        Form {
            Section {
                TextField(LastingWords.nameLabel, text: $name)
                    .fleetField()
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Text(name.isEmpty || LastingName.ok(name) ? LastingWords.nameHint : LastingWords.nameBad)
                    .fleetType(.label)
                    .foregroundStyle(name.isEmpty || LastingName.ok(name) ? Design.Palette.inkDim : Design.Palette.bad)
            }
            Section {
                Picker(LastingWords.image, selection: $image) {
                    ForEach(images) { Text($0.name).tag($0.template) }
                }
                Picker(LastingWords.cpus, selection: $cpus) {
                    ForEach(LastingWords.cpuChoices, id: \.self) { Text("\($0)").tag($0) }
                }
                Picker(LastingWords.memory, selection: $memory) {
                    ForEach(LastingWords.memoryChoices, id: \.self) { Text("\($0) GB").tag($0) }
                }
                if hypervisor.diskResize == true {
                    Picker(LastingWords.disk, selection: $disk) {
                        Text(chosen?.disk.map { "\($0) GB" } ?? "The image’s").tag(Int?.none)
                        ForEach(LastingWords.diskChoices.filter { $0 > (chosen?.disk ?? 0) }, id: \.self) { Text("\($0) GB").tag(Int?.some($0)) }
                    }
                } else {
                    LabeledContent(LastingWords.disk) {
                        Text(LastingWords.diskFixed(chosen?.disk)).fleetType(.label)
                    }
                }
                if let nets = chosen?.networks, !nets.isEmpty {
                    Picker(LastingWords.network, selection: $network) {
                        Text(LastingWords.networkDefault).tag("")
                        ForEach(nets, id: \.id) { Text($0.name).tag($0.id) }
                    }
                }
            } footer: {
                VStack(alignment: .leading, spacing: Design.Space.hair) {
                    Text(hypervisor.onProxmox ? LastingWords.noteProxmox : LastingWords.noteXo)
                    Text(LastingWords.footer)
                }
                .fleetType(.label)
            }
            Section {
                Button(busy ? LastingWords.making : LastingWords.makeButton(name)) { Task { await make() } }
                    .buttonStyle(.fleetPrimary)
                    .frame(minHeight: 44)
                    .disabled(!canMake)
                if !said.isBlank {
                    Text(said).fleetType(.label).textSelection(.enabled)
                }
            }
        }
        .fleetPage()
        .navigationTitle(LastingWords.sheetTitle)
        .onAppear { if image.isEmpty { image = images.first?.template ?? "" } }
    }

    private func make() async {
        guard let chosen else { return }
        busy = true
        defer { busy = false }
        do {
            let reply = try await Fleet(settings: settings).makeLasting(host: host, name: name, template: chosen.template, cpus: cpus, memory: memory, disk: disk, network: network.isEmpty ? nil : network)
            said = reply.text ?? ""
            if reply.ok == true {
                done(said)
                dismiss()
            }
        } catch {
            said = error.localizedDescription
        }
    }
}

/// How to turn nested virtualization on at a node: the commands, to copy.
struct NestedHowToView: View {
    let vendor: String?

    var body: some View {
        List {
            Text(LastingWords.turnOnLead)
                .fleetType(.body)
                .foregroundStyle(Design.Palette.ink)
                .fleetRow()
            ForEach(LastingWords.turnOnCommands(vendor), id: \.self) { line in
                Text(line)
                    .fleetType(.labelMono)
                    .foregroundStyle(Design.Palette.ink)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    .fleetRow()
            }
            Text(LastingWords.turnOnAfter)
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
                .fleetRow()
        }
        .listStyle(.plain)
        .fleetPage()
        .navigationTitle(LastingWords.turnOnTitle)
    }
}

/// On a machine's own page: whether it can run microVMs, and, for a lasting
/// machine, where it is and the way to remove it.
struct LastingHostSection: View {
    let settings: Settings
    let hostId: String
    let lasting: Fleet.FleetHost.LastingPlace?
    let platform: Fleet.HostHealth.Platform?
    let removed: (String) -> Void

    @State private var by: String?
    @State private var confirming = false
    @State private var busy = false

    var body: some View {
        // DRAWN ONLY WHEN THERE IS SOMETHING TO SAY: a box that measured, or
        // a lasting machine, which has not measured yet when it says nothing.
        if platform?.kvm != nil || lasting != nil {
            Section {
                if let lasting {
                    LabeledContent(LastingWords.factLasting) {
                        Text(LastingWords.lastingWhere(kind: lasting.kind, address: lasting.address)).fleetType(.label)
                    }
                }
                LabeledContent(LastingWords.factMicroVMs) {
                    Text(platform?.kvm == "available" ? LastingWords.canRun : platform?.kvm == "unavailable" ? LastingWords.cantRun : LastingWords.notChecked)
                        .fleetType(.label)
                }
                if platform?.kvm == "unavailable", let why = LastingWords.kvmWhy(platform?.kvmWhy) {
                    Text(why).fleetType(.label).foregroundStyle(Design.Palette.inkDim).textSelection(.enabled)
                }
                // DELETE, where a machine managing its hypervisor can be asked (C-2).
                if let lasting, by != nil {
                    Button(LastingWords.removeThis, role: .destructive) { confirming = true }
                        .buttonStyle(.fleetQuiet)
                        .frame(minHeight: 44)
                        .disabled(busy)
                        .alert(LastingWords.removeTitle(hostId), isPresented: $confirming) {
                            Button(LastingWords.cancel, role: .cancel) {}
                            Button(LastingWords.remove, role: .destructive) { Task { await remove() } }
                        } message: {
                            Text(LastingWords.removeMessage(lasting.address))
                        }
                }
            } header: {
                SectionHead(lasting != nil ? LastingWords.factLasting : LastingWords.factMicroVMs)
            }
            .task(id: lasting) { await find() }
        }
    }

    private func find() async {
        guard let lasting else { return }
        let all = try? await Fleet(settings: settings).hypervisors()
        by = all?.first { $0.kind == lasting.kind && $0.address == lasting.address }?.lastingBy
    }

    private func remove() async {
        guard let by else { return }
        busy = true
        defer { busy = false }
        do {
            let reply = try await Fleet(settings: settings).removeLasting(host: by, name: hostId)
            removed(reply.text ?? "")
        } catch {
            removed(error.localizedDescription)
        }
    }
}
