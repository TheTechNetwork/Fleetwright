import SwiftUI

/// Add a hypervisor: a Xen Orchestra pool, onboarded by one machine already in
/// the fleet. docs/hypervisors.md, "Onboarding: nothing made by hand".
///
/// WHAT A PERSON SUPPLIES is an address and an admin sign-in, once. The
/// machine does the rest: a limited `fleetwright` user, its resource set, a
/// token for it, and the token kept on that machine alone. What this screen
/// is for is getting the sign-in to that machine and nowhere else, which is
/// four steps, each the reason for the next:
///
///   1. `xoprobe`: every permanent machine tries the address, and the person
///      picks one that reached it over HTTPS and sees the certificate it saw,
///      because the sign-in is only ever sent to a server that answers with
///      that one certificate (the pin). A machine that reached it over plain
///      HTTP is offered too, after those: there is nothing to pin, so before
///      anything is typed the person is told that the password and the token
///      would cross that network unencrypted, and Begin waits until they have
///      said to go on anyway.
///   2. `xosetup begin`, on that machine: it makes a key for this job alone
///      and signs it with its enrolment key. THE KEY IS CHECKED BEFORE
///      ANYTHING IS SEALED TO IT (XOSetupKey): a coordinator that wanted the
///      password would put its own key here, and it cannot sign it as the
///      machine. If this phone's vault has approved that machine, the
///      fingerprint is compared to the one it approved and nothing is asked;
///      if not, the person compares it with what `fleetwright-sidecar
///      identity` prints on the box, exactly as they would to approve it.
///   3. `xosetup run`: the sign-in sealed to that key (Seal, the construction
///      the Claude deposit and the GitHub sign-in use), so the coordinator
///      relays ciphertext it cannot read. The password leaves this screen's
///      state the moment it is sealed.
///   4. Progress, polled while this screen is open, and on the Lock Screen
///      and the Dynamic Island when it is not (XOSetupActivities).
///
/// WHEN NO MACHINE REACHES IT, THIS PHONE MAY. The fleet then names a machine
/// that can work through a phone, and only then is "Try through this phone"
/// offered (C-2). This phone reads the certificate at the address itself
/// (PhoneRelay.ownLook), opens a relay, and asks that machine to probe
/// through it; the machine is offered only when it saw the same certificate
/// this phone did, because over a relay the fleet is on the probe's path and
/// could otherwise put a certificate of its own in front of the person. The
/// job then runs through the relay: the machine opens TLS over it and holds
/// it to the pin, so this phone carries ciphertext. A relay lives as long as
/// this screen is open, and the screen says so while it runs. Adding a pool
/// only; a policy change runs from a machine that reaches the pool, which
/// the pool's own machine is once it has joined.
///
/// A `Form`, restyled in place like Add a machine (docs/design-system.md §4):
/// it is a run of fields and buttons, and the platform's list is a good list
/// of controls. The one thing on it that moves is the step line, because a
/// step changing is news (MOTION 2); a crossfade, so Reduce Motion is honoured
/// without a second code path. No haptic: the design gives those to Stop,
/// Resume and an answer, and a setup that ends while the phone is in a pocket
/// already arrives as a notification.
///
/// NOTHING IS HELD FOR A RETRY. No outbox: every intent carries an
/// idempotency key so a send that could not reach the fleet is refused rather
/// than held on disk (Fleet.runSetup).
///
/// WHAT IS KEPT IS WHAT THE PERSON ASKED TO KEEP, and where it worked
/// (XOSaved). The machine that got through is remembered by address, so the
/// next time this screen opens on that pool it starts there instead of asking
/// every machine, and asks them all only when that one does not get through.
/// The sign-in and the person's word for the certificate are kept only when
/// they turn on "Keep on this phone", in a Keychain item that opens to Face
/// ID or Touch ID and nothing else, and only once the machine has signed in
/// with them, so a mistyped password is never the one kept.
///
/// THE SAME SCREEN CHANGES WHAT THE FLEET MAY USE on a pool this phone holds
/// (`policyFor`), because the first three of its four steps are the same
/// steps: which machine, which certificate, whose key. Only the sealed
/// sign-in differs, saying `purpose: policy` and carrying a key that lives in
/// this screen's memory alone, and what follows `run`: the machine reads the
/// pool and hands back an inventory sealed to that key, the person chooses,
/// and the choice goes back sealed to the job's key (XOPolicy). No Live
/// Activity: the machine waits on the person, so the person is on this screen.
///
/// AND IT RECONNECTS A POOL'S SERVERS (`reconnectFor`), when Xen Orchestra
/// answers and shows none of the pool, or not all of it: from a push's
/// Reconnect, or the pool's page. The same three steps again, starting from
/// the machine that noticed (`via`) and the sign-in Face ID opens, so the tap
/// and the face are the whole of it when both were kept. The sealed sign-in
/// says `purpose: reconnect`, and only a machine whose `begin` says it can
/// take one is sent it. What comes back is what was done to each server and
/// the pools Xen Orchestra shows at the end, sealed to a key in this screen's
/// memory (XOReconnect), and it runs on the Lock Screen while it does.
///
/// FROM A STORAGE'S PAGE (`storage`), the same reconnect, which plugs storage
/// in once the servers are back, and only to a machine that says it can:
/// one that would stop at the servers is not sent the sign-in from there
/// (XOReconnect.storageRefusal). What it did to each storage connection is
/// listed under the servers.
struct AddHypervisorView: View {
    let settings: Settings
    /// The pool whose policy this changes, or nil to add one. Its address is
    /// the one this phone holds a record for, so it is not edited here.
    let policyFor: String?
    /// The pool whose servers this reconnects, or nil. Like `policyFor`, an
    /// address this phone already knows, not edited here.
    let reconnectFor: String?
    /// The machine to try first for a reconnect: the one that noticed the
    /// pool had gone, or read its page. Nil starts from the one that got
    /// through last time, as a policy change does.
    let preferred: String?
    /// A reconnect asked for from a storage's page (ComponentView, Reconnect
    /// its storage): the machine must be able to plug storage in.
    let forStorage: Bool
    /// Opened from the pool's own machine's page to make it again (HostView).
    /// THE TAP ON THAT PAGE AND THE SIGN-IN ARE THE WHOLE OF IT: once the
    /// machine has read the pool, and the pool has one on the way out and
    /// the machine makes the new one ask, the choice goes by itself with the
    /// switch on and nothing else changed (`straightThrough`), as Apply would
    /// have sent it. It used to open the form with the switch on and wait for
    /// Apply at the bottom of it, a scroll past storage, networks, the way
    /// out, groups, labs and limits that nobody came here to read. Asked for:
    /// "Recreate the holder from the holder page less clicks". A pool with
    /// none, or a machine that cannot make one ask, opens as any policy
    /// change, and says why nothing was done by itself.
    let makeHolderAgain: Bool
    /// Opened from the pool's page to rebuild an edge router that has less
    /// memory than it needs (PoolManageView, EdgeShortPrompt). Asked for:
    /// "prompt users to one click fix". THE SAME STRAIGHT PATH AS
    /// `makeHolderAgain`, AND IT CHANGES NOTHING IN THE CHOICE: the choice is
    /// the pool as it is, with the router kept on, because the machine
    /// rebuilds a short router on any Apply (edge-router.js, `sized`). Once
    /// the machine has read the pool, and the pool has a router on its
    /// uplink, the switch for it is on and nothing would be refused, it
    /// goes by itself. Otherwise the form, and one line on why not.
    let fixEdge: Bool
    @Environment(\.dismiss) private var dismiss

    init(settings: Settings, policyFor address: String? = nil, reconnectFor pool: String? = nil, via machine: String? = nil, makeHolderAgain: Bool = false, fixEdge: Bool = false, storage: Bool = false, startAt found: String? = nil) {
        self.settings = settings
        self.policyFor = address
        self.reconnectFor = address == nil ? pool : nil
        self.preferred = machine.flatMap { $0.isEmpty ? nil : $0 }
        self.forStorage = address == nil && pool != nil && storage
        self.makeHolderAgain = address != nil && makeHolderAgain
        // One thing at a time: a screen opened to make the pool's own
        // machine again is not also rebuilding the router by itself.
        self.fixEdge = address != nil && fixEdge && !makeHolderAgain
        self.startAt = address == nil && pool == nil ? found.flatMap { $0.isEmpty ? nil : $0 } : nil
        _address = State(initialValue: address ?? pool ?? found ?? "")
    }

    /// The address Add a hypervisor found Xen Orchestra at: filled in, and
    /// the machines asked at once, because that question was just answered.
    let startAt: String?

    @State private var address = ""
    @State private var probing = false
    /// A reconnect for an address this phone knows nothing of, waiting for
    /// the person to ask for it by name before the fleet is asked anything
    /// (`knows`).
    @State private var askFirst = false
    /// What every machine found, or nil until asked. Nil draws nothing; an
    /// empty answer and a failed one each say what they are.
    @State private var probes: [Fleet.Probe]?
    @State private var probeText = ""
    @State private var chosen: Fleet.Probe?
    @State private var email = ""
    @State private var password = ""
    @State private var busy = false
    @State private var result = ""
    @State private var failed = false
    /// What `begin` handed back, held only until the key has been vouched for.
    @State private var begun: Begun?
    /// The fingerprint the person is being asked to compare, when the vault
    /// has not vouched for it.
    @State private var toCompare: String?
    /// The job that is running or ran, and the machine running it.
    @State private var job: String?
    @State private var hostId = ""
    @State private var progress: Fleet.SetupState?
    /// The person read what is wrong with a certificate that does not check
    /// out, and said they trust it anyway. Reset whenever what it was said
    /// about changes: the address, the machine, or the probe.
    @State private var acknowledged = false
    /// The person read that there is no HTTPS at this address, what that
    /// means for the password and the token, and said to send it anyway.
    /// Reset on the same changes as `acknowledged`, for the same reason.
    @State private var plainAccepted = false
    /// The two disclosures on the sign-in step, open or shut: how the
    /// password is protected, and how to give the server HTTPS. The
    /// mechanism lives behind them and nowhere else on the screen.
    @State private var protectionOpen = false
    @State private var httpsHowOpen = false
    /// Cancel was pressed and the machine said it would stop after the step
    /// it is on: the button is not offered twice.
    @State private var cancelRequested = false
    /// Whether the token the machine handed back is in this phone's
    /// Keychain, once the job is done (XOSetupHandoff).
    @State private var handedBack: XOSetupHandoff.Outcome?
    /// What the fleet said when the token was kept there too, or what stood
    /// in the way (XOSetupHandoff.keepInFleet).
    @State private var fleetNote = ""
    @State private var keepingInFleet = false
    /// A policy job, once its sign-in is sent: the job's key to seal the
    /// choice to, and the key the inventory comes back to. In memory and
    /// nowhere else; dropped when the job ends.
    @State private var policyJob: PolicyJob?
    /// What the machine read, opened, while it waits on the person.
    @State private var inventory: XOPolicy.Inventory?
    @State private var choice = XOPolicy.Choice()
    /// Make it again is being sent without the form: the pool opened with
    /// the machine there and the switch on, and Apply went by itself. The
    /// progress is drawn in the form's place, with what is being done.
    @State private var straightThrough = false
    /// Which machine goes and where the new one is made, kept from the
    /// inventory, which is dropped once the choice has gone.
    @State private var straightName: String?
    @State private var straightWayOut = ""
    /// What the machines may do, as Apply sent it, kept with the pool once
    /// the job is done.
    @State private var sentGrants: (upgrades: Bool, reboot: Bool)?
    /// What this phone kept for this address, once Face ID has opened it.
    @State private var remembered: XOSaved.Entry?
    /// "Keep on this phone": on when what is on screen came from what was
    /// kept, and turning it off then forgets it at once.
    @State private var keep = false
    @State private var keepLoaded = false
    /// The machine chosen is the one that got through last time, chosen
    /// without asking the others, and nothing has gone wrong with it yet.
    @State private var viaMemory = false
    /// Face ID has just opened a kept sign-in: Begin runs once, as soon as a
    /// machine is chosen (beginWithKept).
    @State private var autoBegin = false
    /// What to keep, held in memory from the send until the machine has
    /// signed in with it (`notePath`), and only when `keep` is on.
    @State private var pendingSave: XOSaved.Entry?
    /// One sentence about what was kept or forgotten, or why the remembered
    /// machine was not enough, under the progress.
    @State private var keepNote = ""
    /// A machine the fleet named that can reach the address through this
    /// phone, when no machine reached it over its own network (`relay` in
    /// the probe's answer). Nil offers nothing: the fleet did not say one
    /// can, or an older fleet said nothing.
    @State private var throughOffer: String?
    /// The relay this phone is carrying to the address, and its id, while it
    /// does. Closed when the job ends, when the screen goes, or on Try again.
    @State private var relay: PhoneRelay?
    @State private var relayId: String?
    /// Why the relay closed while the job still needed it, under the progress.
    @State private var relayNote = ""
    /// A reconnect job, once its sign-in is sent: the key what it did comes
    /// back to. In memory and nowhere else; dropped when the job ends.
    @State private var reconnectJob: ReconnectJob?
    /// What it did to each server and the pools it shows now, opened.
    @State private var outcome: XOReconnect.Outcome?
    /// What came back did not open with this screen's key.
    @State private var outcomeUnopened = false
    /// Whether the machine a reconnect went to said it can plug storage in
    /// (`reconnect-storage` in its `begin`), kept past the job's end so the
    /// results can say so when it could not.
    @State private var reconnectCanStorage = true
    private let biometry = XOSaved.biometryName()

    private struct Begun {
        let job: String
        let hostId: String
        let address: String
        let key: String
        let fingerprint: String
        /// What else a job on that machine can be (`can` in begin's answer).
        let can: [String]
    }

    private struct ReconnectJob {
        let address: String
        let reply: Seal.OneUseKey
    }

    private struct PolicyJob {
        let key: String
        let address: String
        let reply: Seal.OneUseKey
        /// The machine said it can build the edge router (`can` holds
        /// "edge"), so the switch is offered; an older one never is (C-2).
        let canEdge: Bool
        /// The machine takes any of the pool's networks as the way out
        /// (`can` holds "egress-any"); an older one only the fleet's.
        let anyWayOut: Bool
        /// The machine puts the router's disk where the person says
        /// (`can` holds "edge-disk"); an older one picks it unasked.
        let edgeDisk: Bool
        /// The machine builds the machine image sessions' machines are
        /// cloned from (`can` holds "image"); an older one cannot.
        var canImage = false
        /// It builds any of its catalogue's images, chosen together
        /// (`can` holds "images"); an older one Debian alone.
        var canImages = false
        /// It makes group networks for machines that work together
        /// (`can` holds "groups"); an older one cannot.
        var canGroups = false
        /// It makes the pool a machine of its own (`can` holds "holder");
        /// an older one cannot.
        var canHolder = false
        /// And that machine asks to join with this phone's secret, and is
        /// made again when asked (`can` holds "holder-ask").
        var canHolderAsk = false
        /// It builds an edge that drops what its threat rules match
        /// (`can` holds "edge-block"); an older one only one that logs.
        var canEdgeBlock = false
        /// It builds the edge as two routers sharing their addresses
        /// (`can` holds "edge-ha"); an older one builds one.
        var canEdgeHa = false
        /// It makes labs on the edge (`can` holds "labs"); an older one cannot.
        var canLabs = false
        /// It keeps how many labs one person may hold (`can` holds "labs-each").
        var canLabsEach = false
        /// It rebuilds and removes an image that is there (`can` holds
        /// "image-manage"); an older one keeps every image as it is.
        var canImageManage = false
        /// The machines it makes are born allowed what the person chose
        /// from the app (`can` holds "machine-grants"); an older one leaves
        /// them the image's answers.
        var canMachineGrants = false
        /// It gives each box approved for the pool a Xen Orchestra user of
        /// its own when the choice names them (`can` holds "box-users"); an
        /// older one reads the choice without them and leaves the shared
        /// user, so they are neither promised above Apply nor sent.
        var canBoxUsers = false
        /// It builds an image from main as well as from releases.
        var canImageChannel = false
    }

    private var fleet: Fleet { Fleet(settings: settings) }
    private var trimmedAddress: String { address.trimmingCharacters(in: .whitespacesAndNewlines) }
    /// The machines setup could run from with a certificate pinned: reached
    /// it, over HTTPS, and saw one.
    private var reached: [Fleet.Probe] { (probes ?? []).filter { $0.reachable == true && $0.tls == true && $0.cert != nil } }
    /// The machines that reached it over plain HTTP. Offered after the ones
    /// above, because the order is the recommendation: a certificate when
    /// there is one, and the warning card otherwise.
    private var plainReached: [Fleet.Probe] { (probes ?? []).filter { $0.plainHTTP } }
    private var offered: [Fleet.Probe] { reached + plainReached }
    private var isPolicy: Bool { policyFor != nil }
    private var isReconnect: Bool { reconnectFor != nil }
    /// Still going, so the screen keeps asking and offers Cancel. A policy
    /// job waiting on the person is still going: the machine can still time
    /// out, and Cancel still lets it go.
    private var running: Bool {
        guard job != nil else { return false }
        let state = progress?.state ?? "running"
        return XOSetupWords.isLive(state) || (isPolicy && state == "choosing")
    }
    /// The machine is waiting on the person's choice, and nobody has asked
    /// it to stop: the form is the screen.
    private var choosing: Bool { isPolicy && progress?.state == "choosing" && !cancelRequested }
    private var liveState: XOSetupAttributes.ContentState? { XOSetupActivities.contentState(progress) }

    var body: some View {
        Form {
            if let pool = policyFor, job == nil { fleetSection(pool) }
            // PROXMOX IS ITS OWN SCREEN, offered here only when adding, which
            // is where somebody who typed its address ends up.
            if policyFor == nil && reconnectFor == nil && job == nil {
                Section {
                    NavigationLink("Proxmox VE? Set it up here") { AddProxmoxView(settings: settings) }
                        .frame(minHeight: 44)
                }
            }
            whereSection
            if probes != nil { machinesSection }
            if noXenOrchestra { installSection }
            if let chosen, job == nil { signInSection(chosen) }
            if let job {
                if choosing, let inventory, !straightThrough {
                    policySections(inventory, job: job)
                } else {
                    progressSection(job)
                }
                if isReconnect { reconnectSections }
            }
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
        .navigationTitle(isPolicy ? "What the fleet may use"
                         : forStorage ? Manage.Words.reconnectStorage
                         : isReconnect ? Manage.Words.reconnectServers : "Add a hypervisor")
        .navigationBarTitleDisplayMode(.inline)
        .task(id: job) { await follow() }
        // A relay is carried by this screen: gone, it carries nothing.
        .onDisappear { endRelay() }
        // The address is already known, so the first question is asked for
        // the person, starting from the machine that got through last time.
        .task {
            if startAt != nil, probes == nil, !probing {
                await probe()
                return
            }
            guard isPolicy || isReconnect, probes == nil, !probing else { return }
            // A RECONNECT FOR AN ADDRESS THIS PHONE DOES NOT KNOW IS ASKED
            // FOR BY NAME FIRST. A pool-lost push carries an address one of
            // the person's machines chose, and opening on it used to send the
            // fleet-wide probe for it at once, with nobody having looked at
            // it. A pool this phone holds, kept a sign-in for or pinned a
            // certificate for opens as it always did.
            if isReconnect, !Self.knows(trimmedAddress) {
                askFirst = true
                return
            }
            await openRemembered()
        }
    }

    /// Whether this phone has anything of its own for that address: a pool
    /// it holds, a sign-in it kept, or a certificate it pinned at setup.
    private static func knows(_ address: String) -> Bool {
        XOSetupHandoff.held().contains(address) || XOSaved.has(address) || XOSetupHandoff.pinnedCertificate(address) != nil
    }

    // MARK: In the fleet

    /// Machines from this pool: its token kept in the fleet, so the boxes
    /// this person approved can make them. Kept on every setup from now on;
    /// this is for a pool set up before that, and for keeping it again.
    private func fleetSection(_ pool: String) -> some View {
        Section {
            Button(keepingInFleet ? "Keeping…" : "Let my machines use this pool") {
                Task {
                    keepingInFleet = true
                    fleetNote = await XOSetupHandoff.keepInFleet(settings: settings, address: pool)
                    keepingInFleet = false
                }
            }
            .buttonStyle(.fleetQuiet)
            .disabled(keepingInFleet)
            .frame(minHeight: 44)
            if !fleetNote.isBlank {
                Text(fleetNote)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
        } header: {
            SectionHead("Machines from this pool")
        } footer: {
            Text("Your approved machines can then create VMs here.")
        }
    }

    // MARK: Where

    private var whereSection: some View {
        Section {
            TextField("Address of Xen Orchestra", text: $address)
                .fleetField()
                .textContentType(.URL)
                .keyboardType(.URL)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .disabled(job != nil || busy || isPolicy || isReconnect)
                // WHAT WAS FOUND WAS FOUND FOR AN ADDRESS. Edited, the old
                // machines, certificate and acknowledgement would stand on
                // screen for a different one, and `begin` would pair the new
                // address with the old pin.
                .onChange(of: address) { _, _ in
                    guard job == nil else { return }
                    probes = nil
                    chosen = nil
                    probeText = ""
                    acknowledged = false
                    plainAccepted = false
                    toCompare = nil
                    throughOffer = nil
                    endRelay()
                }
            if askFirst {
                Text(preferred.map { "New address, from \($0). Connect only if you recognise it." }
                     ?? "New address from one of your machines. Connect only if you recognise it.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
            }
            Button(probing ? "Asking your machines…" : askFirst ? "Ask your machines to reach \(trimmedAddress)" : "Find a machine that can reach it") {
                Task { await probe() }
            }
            .stepStyle(primary: chosen == nil && job == nil)
            .disabled(probing || busy || job != nil || !XOSetupKey.isAddress(trimmedAddress))
            if !probeText.isBlank {
                Text(probeText)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
        } header: {
            SectionHead("Where")
        } footer: {
            // A policy's address is filled in and disabled, so nothing is
            // said under it. A reconnect says what it does in one sentence,
            // storage included, since a machine new enough plugs it in after
            // the servers whichever button opened this.
            if isReconnect {
                Text("Reconnects disconnected servers and unplugged storage. Nothing else changes.")
            } else if !isPolicy {
                Text("For example xo.lan or 10.0.0.5:8443.")
            }
        }
    }

    // MARK: Which machine

    private var machinesSection: some View {
        Section {
            if offered.isEmpty {
                // SAID PLAINLY, WITH WHAT TO CHECK. An empty list under a
                // heading is a screen that has stopped talking.
                Text(nobodyReached)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
                if let tried = triedFrom {
                    Text(tried)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
                // THE WAY ROUND IT, offered only when the fleet named a
                // machine that can take it (C-2).
                if let via = throughOffer, job == nil {
                    Text(throughLine(via))
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                    Button(probing ? "Asking through this phone…" : "Try through this phone") { Task { await probeThroughPhone(via) } }
                        .buttonStyle(.fleetQuiet)
                        .disabled(probing || busy)
                        .frame(minHeight: 44)
                }
            } else {
                ForEach(offered) { probe in
                    Button { choose(probe) } label: { probeRow(probe) }
                        .disabled(job != nil)
                }
            }
        } header: {
            SectionHead("Which machine runs it")
        }
    }

    private func probeRow(_ probe: Fleet.Probe) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: Design.Space.insideTight) {
            VStack(alignment: .leading, spacing: Design.Space.hair) {
                Text(probe.hostId)
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
                Text(describe(probe))
                    .fleetType(.label)
                    .foregroundStyle(probe.xo == false ? Design.Palette.attention : Design.Palette.inkDim)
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

    /// What this machine found, as a row's verdict: what answered, then how
    /// it was reached when that is not HTTPS, because the path is what the
    /// person is choosing between. `xo` nil is cannot tell and is said as
    /// Unknown, never rounded to yes or no (C-5). The same words as Android
    /// (XoSetup.describe).
    private func describe(_ probe: Fleet.Probe) -> String {
        // NOT ASKED THIS TIME, so nothing it found is claimed: only that it
        // got through last time, which is why it is tried first.
        if viaMemory, chosen?.hostId == probe.hostId {
            return "Worked last time"
        }
        let what: String
        if probe.xo == true { what = "Xen Orchestra" + (probe.version.map { " \($0)" } ?? "") }
        else if probe.xo == false { what = "Not Xen Orchestra" }
        else { what = "Unknown" }
        if probe.throughPhone { return "\(what) · via this phone" }
        if probe.plainHTTP { return "\(what) · no HTTPS" }
        return what
    }

    /// Nothing is offered. Plain HTTP is offered now, so the only machine
    /// that reached the address and is not listed is one whose answer said
    /// neither HTTPS nor plain, which is said as that and not as "nobody".
    private var nobodyReached: String {
        let all = probes ?? []
        if all.isEmpty {
            return "No machines online. Add or start one first."
        }
        if let odd = all.first(where: { $0.reachable == true }) {
            return "\(odd.hostId) needs an update to set this up."
        }
        return "Could not reach \(trimmedAddress)."
    }

    /// Which machines tried and did not get through, quietly under the
    /// sentence above, so the person can see whether the one on the right
    /// network was among them.
    private var triedFrom: String? {
        let tried = (probes ?? []).filter { $0.reachable != true }
        guard !tried.isEmpty else { return nil }
        return "Tried from \(tried.map(\.hostId).sorted().joined(separator: ", "))."
    }

    /// EVERY MACHINE THAT ANSWERED FOUND NO XEN ORCHESTRA: reached nothing,
    /// or reached something that is not it. Then, and only then, installing
    /// one is offered (C-2). A machine that could not tell (`xo` nil) has not
    /// said there is none, so it keeps the offer away; adding a pool is never
    /// the place to install a second Xen Orchestra beside the first. Nor is
    /// an answer through this phone: installing needs a machine that reaches
    /// the pool, and the fleet refuses one through a relay.
    private var noXenOrchestra: Bool {
        // Never from a reconnect: it is for a Xen Orchestra the fleet already
        // reaches, and a machine that cannot tell is not a reason to install.
        guard !isReconnect else { return false }
        guard !isPolicy, job == nil, let all = probes, !all.isEmpty, !all.contains(where: \.throughPhone) else { return false }
        return all.allSatisfy { $0.reachable == false || $0.xo == false }
    }

    private var installSection: some View {
        Section {
            NavigationLink {
                DeployXOView(settings: settings, address: trimmedAddress, probes: probes)
            } label: {
                Text("Install Xen Orchestra")
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
                    .frame(minHeight: 44, alignment: .leading)
            }
        } footer: {
            Text("Needs the pool master’s root password.")
        }
    }

    /// What working through this phone is, before it is asked for. What is
    /// encrypted, and by whom, is under "How your password is protected"
    /// once a machine is chosen. The same words as Android (XoRelayWords).
    private func throughLine(_ via: String) -> String {
        "This phone may be on a network that reaches it. Keep this screen open while \(via) works through it."
    }

    // MARK: Sign in

    private func signInSection(_ chosen: Fleet.Probe) -> some View {
        Section {
            if let cert = chosen.cert {
                if chosen.certificateTrusted {
                    certificateChecksOut(chosen)
                } else if chosen.certificate != nil || !rememberedAccepts(chosen) {
                    // The details, whenever a machine read them. A path
                    // taken from memory has none, and is shown only for a
                    // certificate the person already accepted (directPath).
                    certificateQuestion(chosen)
                }
                Text("Certificate SHA-256")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
                Text(XOSetupKey.grouped(cert))
                    .fleetType(.labelMono)
                    .foregroundStyle(Design.Palette.ink)
                    .textSelection(.enabled)
                if !chosen.certificateTrusted, rememberedAccepts(chosen) {
                    rememberedLine("Trusted before.")
                } else if !chosen.certificateTrusted {
                    Toggle(isOn: $acknowledged) {
                        Text("I checked this certificate and trust it")
                            .fleetType(.bodyStrong)
                            .foregroundStyle(Design.Palette.ink)
                    }
                    .tint(Design.Palette.accent)
                    .frame(minHeight: 44)
                    .disabled(busy || toCompare != nil)
                }
            } else if chosen.plainHTTP {
                plainQuestion(chosen)
                if rememberedAccepts(chosen) {
                    rememberedLine("You chose no HTTPS before.")
                } else {
                    Toggle(isOn: $plainAccepted) {
                        Text("Send it without HTTPS anyway")
                            .fleetType(.bodyStrong)
                            .foregroundStyle(Design.Palette.ink)
                    }
                    .tint(Design.Palette.accent)
                    .frame(minHeight: 44)
                    .disabled(busy || toCompare != nil)
                }
            }
            TextField("Xen Orchestra admin email", text: $email)
                .fleetField()
                .textContentType(.emailAddress)
                .keyboardType(.emailAddress)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .disabled(busy || toCompare != nil)
            SecureField("Its password", text: $password)
                .fleetField()
                .textContentType(.password)
                .disabled(busy || toCompare != nil)
            // OFFERED ONLY WHERE IT CAN BE KEPT: a phone with no Face ID or
            // Touch ID enrolled could not make the item (C-2).
            if let biometry {
                Toggle(isOn: $keep) {
                    Text("Keep on this phone, behind \(biometry)")
                        .fleetType(.bodyStrong)
                        .foregroundStyle(Design.Palette.ink)
                }
                .tint(Design.Palette.accent)
                .frame(minHeight: 44)
                .disabled(busy || toCompare != nil)
                // Turned off over what was kept: forgotten now, not at the
                // next send, so the switch says what the phone holds.
                .onChange(of: keep) { _, on in
                    guard !on, keepLoaded else { return }
                    XOSaved.forget(trimmedAddress)
                    remembered = nil
                    keepLoaded = false
                }
            }
            // THE MECHANISM, once per screen, behind one disclosure: the seal,
            // the pin, the path through this phone, and who keeps it. The
            // footer under this section says only who keeps it.
            DisclosureGroup(isExpanded: $protectionOpen) {
                ForEach(protectionLines(chosen), id: \.self) { line in
                    Text(line)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
            } label: {
                Text("How your password is protected")
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
            }
            .frame(minHeight: 44)
            if let toCompare {
                compareRows(toCompare)
            } else {
                Button(busy ? "Beginning…" : "Begin on \(chosen.hostId)") { Task { await begin(chosen) } }
                    .buttonStyle(.fleetPrimary)
                    .disabled(busy || email.isBlank || password.isEmpty || !accepted(chosen))
            }
        } header: {
            SectionHead("Sign in to Xen Orchestra")
        } footer: {
            Text(signInFooter(chosen))
        }
    }

    /// Who keeps the sign-in, in the words that are true for the switch as
    /// it stands: this phone behind Face ID, or nobody. One sentence; the
    /// rest is under the disclosure (protectionLines). The same words as
    /// Android.
    private func signInFooter(_ chosen: Fleet.Probe) -> String {
        if keep, let biometry { return "Kept on this phone behind \(biometry) once \(chosen.hostId) has signed in." }
        return "Used once by \(chosen.hostId) and not kept."
    }

    /// The custody chain, in full, behind the one disclosure on this step:
    /// the seal, the pin, the path through this phone, and who keeps it.
    /// Nothing in the fleet can read or keep it on any path. The same words
    /// as Android (XoRelayWords.protection).
    private func protectionLines(_ chosen: Fleet.Probe) -> [String] {
        var lines = ["It is encrypted on this phone to a key only \(chosen.hostId) holds, so nothing between them can read it."]
        if chosen.cert != nil {
            lines.append("\(chosen.hostId) sends it only to a server that answers with the certificate above.")
        }
        // THROUGH THIS PHONE, where it crosses as well as what it crosses as.
        if chosen.throughPhone {
            lines.append("Through this phone, it travels inside the HTTPS connection \(chosen.hostId) opens to Xen Orchestra, which neither this phone nor anything in between can read.")
        }
        if keep, let biometry {
            let word = chosen.certificateTrusted ? "" : ", and your answer above,"
            lines.append("This phone keeps it\(word) in its Keychain behind \(biometry), once \(chosen.hostId) has signed in with it. Nothing else keeps it.")
        } else {
            lines.append("Once \(chosen.hostId) has used it, nothing keeps it.")
        }
        return lines
    }

    /// The person's earlier word, said in place of the question it answers.
    private func rememberedLine(_ text: String) -> some View {
        Text(text)
            .fleetType(.label)
            .foregroundStyle(Design.Palette.inkDim)
            .frame(minHeight: 44, alignment: .leading)
    }

    /// One calm line: the machine checked the certificate and found nothing
    /// wrong, so nothing is asked.
    private func certificateChecksOut(_ probe: Fleet.Probe) -> some View {
        // FROM MEMORY, said as when it was checked: nothing was asked this
        // time, and the machine checks it again before it signs in.
        if viaMemory {
            return Text("Certificate trusted at setup. \(probe.hostId) checks it again before signing in.")
                .fleetType(.label)
                .foregroundStyle(Design.Palette.ink)
        }
        let c = probe.certificate
        var line = "Certificate trusted"
        if let subject = c?.subject, !subject.isBlank { line += ": issued to \(subject)" }
        if let issuer = c?.issuer, !issuer.isBlank { line += " by \(issuer)" }
        if let until = CertificateWords.date(c?.notAfter) { line += ", valid until \(until)" }
        return Text(line + ".")
            .fleetType(.label)
            .foregroundStyle(Design.Palette.ink)
    }

    /// THE QUESTION THIS SCREEN ASKS. A certificate nothing vouches for is
    /// what every Xen Orchestra built from sources serves, so this is the
    /// common case and not an alarm; but the person is the only one who can
    /// say it is theirs, so they are shown everything wrong with it and what
    /// it says about itself before they are asked. The one card on the
    /// screen that spends emphasis, because it is the one asking.
    @ViewBuilder private func certificateQuestion(_ probe: Fleet.Probe) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            Text("This certificate does not check out")
                .fleetType(.bodyStrong)
                .foregroundStyle(Design.Palette.attention)
            ForEach(CertificateWords.problems(probe.certificate, address: trimmedAddress), id: \.self) { line in
                Text(line)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
            }
            if let c = probe.certificate {
                detail("Issued to", c.subject)
                detail("Issued by", c.issuer)
                detail("Valid", CertificateWords.validity(c))
                detail("Names", (c.names ?? []).isEmpty ? nil : (c.names ?? []).joined(separator: ", "))
            }
        }
        .padding(.vertical, Design.Space.hair)
    }

    /// THE OTHER QUESTION, for an address with no HTTPS at all. The same
    /// emphasis as the certificate question and never both at once, since a
    /// machine either saw a certificate or did not. One headline and one
    /// sentence that names both ends, because "the network" is nobody's
    /// network; the lines of xo-install.cfg that would make it HTTPS are
    /// behind a disclosure, because the fix is on the far side and the
    /// person may well go and do it. The same words as Android.
    @ViewBuilder private func plainQuestion(_ probe: Fleet.Probe) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.insideTight) {
            Text("No HTTPS")
                .fleetType(.bodyStrong)
                .foregroundStyle(Design.Palette.attention)
            Text("Your password would cross the network between \(probe.hostId) and \(trimmedAddress) unencrypted.")
                .fleetType(.label)
                .foregroundStyle(Design.Palette.ink)
            DisclosureGroup(isExpanded: $httpsHowOpen) {
                Text("In the installer's xo-install.cfg, set PORT=\"443\", PATH_TO_HTTPS_CERT, PATH_TO_HTTPS_KEY and AUTOCERT=\"true\", then run it again.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
            } label: {
                Text("How to turn on HTTPS")
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
            }
            .frame(minHeight: 44)
        }
        .padding(.vertical, Design.Space.hair)
    }

    /// Whatever this machine's probe asks has been answered: nothing, for a
    /// certificate that checks out; the person's word for one that does not;
    /// and their word again for no certificate at all. False for a probe
    /// that is neither, which is never offered and so never asked.
    private func accepted(_ probe: Fleet.Probe) -> Bool {
        if probe.cert != nil { return probe.certificateTrusted || acknowledged || rememberedAccepts(probe) }
        return probe.plainHTTP && (plainAccepted || rememberedAccepts(probe))
    }

    /// The person's word for what this machine found, kept on this phone
    /// behind Face ID and opened: the same fingerprint they accepted, or
    /// plain HTTP again. A different certificate is asked about in full.
    private func rememberedAccepts(_ probe: Fleet.Probe) -> Bool {
        remembered?.accepts(probe) == true
    }

    @ViewBuilder private func detail(_ label: String, _ value: String?) -> some View {
        if let value, !value.isBlank {
            VStack(alignment: .leading, spacing: Design.Space.hair) {
                Text(label)
                    .fleetType(.micro)
                    .foregroundStyle(Design.Palette.inkDim)
                Text(value)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
                    .textSelection(.enabled)
            }
        }
    }

    /// The person vouches for the key, the way they would approve the box
    /// for their vault: by comparing the fingerprint with the one the box
    /// prints. "They match" is the claim being made, in those words.
    @ViewBuilder private func compareRows(_ fingerprint: String) -> some View {
        Text("First time using \(begun?.hostId ?? "that machine"). On it, run fleetwright-sidecar identity and check it shows this:")
            .fleetType(.label)
            .foregroundStyle(Design.Palette.ink)
        Text(fingerprint)
            .fleetType(.labelMono)
            .foregroundStyle(Design.Palette.ink)
            .textSelection(.enabled)
        Button(busy ? "Sending…" : "They match") { Task { await send() } }
            .buttonStyle(.fleetPrimary)
            .disabled(busy)
        Button("Cancel", role: .cancel) { Task { await abandon() } }
            .buttonStyle(.fleetQuiet)
            .disabled(busy)
    }

    // MARK: Progress

    private func progressSection(_ job: String) -> some View {
        Section {
            VStack(alignment: .leading, spacing: Design.Space.insideTight) {
                Text(liveState.map { headline($0) } ?? "Starting on \(hostId)")
                    .fleetType(.bodyStrong)
                    .foregroundStyle(tone(progress?.state))
                    .contentTransition(.opacity)
                // WHAT WENT WITHOUT THE FORM, said where the form would have
                // been, for as long as the job is live (C-5: a screen that
                // removes a machine says so).
                if straightThrough, running, let line = straightLine {
                    Text(line)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.ink)
                }
                if let state = liveState, XOSetupWords.ordinal(state) != nil {
                    // THE BUILD'S OWN BAR while the machine says how far it
                    // has got. Asked for: "this needs proper progress"; the
                    // step alone held the bar at four fifths for minutes.
                    let (value, total) = XOSetupWords.bar(state)
                    ProgressView(value: value, total: total)
                        .tint(Design.Palette.active)
                        .animation(Design.Motion.change, value: value)
                    // "Step 5 of 5 · building the machine image, part 2 of 4 · 42%":
                    // the Lock Screen's line (XOSetupWords.stepLine), with the
                    // percentage, which here has no corner of its own.
                    Text(XOSetupWords.stepLine(state, percent: true))
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                        .contentTransition(.opacity)
                }
                // THE MACHINE'S OWN SENTENCE about the step, which may name
                // the address: fine on a screen that is unlocked and open,
                // and the reason it is not in the Live Activity.
                if let text = progress?.text, !text.isBlank {
                    Text(text)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
                // WHERE THE TOKEN IS, said only once this phone knows: the
                // machine says it kept none, and this says whether it is here.
                switch handedBack {
                case .kept:
                    Text("Saved on this phone.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                case .failed(let why):
                    Text(why)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.bad)
                case nil:
                    EmptyView()
                }
                if !keepNote.isBlank {
                    Text(keepNote)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
                // THROUGH THIS PHONE: what it is doing while the job runs,
                // and why it stopped if it stopped first.
                if relay != nil, running {
                    Text("Keep this screen open until it is done.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.ink)
                }
                if !relayNote.isBlank {
                    Text(relayNote)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.attention)
                }
                if !fleetNote.isBlank {
                    Text(fleetNote)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.inkDim)
                }
            }
            .animation(Design.Motion.change, value: progress?.phase)
            .animation(Design.Motion.change, value: progress?.state)
            .padding(.vertical, Design.Space.hair)
            if running, !cancelRequested {
                Button("Cancel", role: .destructive) { Task { await cancel(job) } }
                    .buttonStyle(.fleetQuiet)
                    .disabled(busy)
            } else if running {
                // Asked for, and the machine stops between steps; its own
                // sentence above says so. Not offered a second time (C-2).
                EmptyView()
            } else if progress?.state == "done" {
                Button("Done") { dismiss() }
                    .buttonStyle(.fleetPrimary)
            } else {
                // Stopped or cancelled. A new begin, because the key was for
                // the job that ended; the machine picks up where it got to.
                // A remembered machine that did not get through is not tried
                // twice: every machine is asked.
                // A relay was for the job that ended, so a try through this
                // phone starts again from asking.
                Button("Try again") {
                    let askAll = (viaMemory && progress?.phase == "connect") || chosen?.throughPhone == true
                    reset()
                    if askAll { Task { await probe() } }
                }
                .buttonStyle(.fleetPrimary)
            }
        } header: {
            SectionHead("On \(hostId)")
        }
    }

    /// Onboarding's words, or a policy change's: the steps are shared, the
    /// ends are not.
    private func headline(_ state: XOSetupAttributes.ContentState) -> String {
        if isReconnect { return reconnectHeadline(state) }
        // Nobody is choosing: the choice went by itself and the machine has
        // not yet said it is applying it.
        if straightThrough, state.state == "choosing" { return "Sending the choice" }
        return isPolicy ? XOPolicy.statusLine(state) : XOSetupWords.headline(state)
    }

    /// What Make it again sent without the form: which machine goes and
    /// where the new one is made. The same words as Android.
    private var straightLine: String? {
        guard let name = straightName else { return nil }
        return "Replacing \(name) with a new one on \(straightWayOut)."
    }

    /// A reconnect's words, which end on the pools. Done with what came back
    /// saying Xen Orchestra shows none is not "Pools back": the screen says
    /// what it was told (C-5).
    private func reconnectHeadline(_ state: XOSetupAttributes.ContentState) -> String {
        if state.state == "done", outcome?.pools?.isEmpty == true { return "Done, and Xen Orchestra still shows no pools" }
        if state.state == "done", storageFailed { return "Done, and some storage could not be plugged in" }
        return XOSetupWords.headline(state, purpose: "reconnect")
    }

    /// A storage connection the machine tried to plug in and could not.
    private var storageFailed: Bool { outcome?.storage?.contains(where: XOReconnect.storageFailed) == true }

    /// The tone agrees with the headline it is on: finished, stopped,
    /// stopped by you, or still going.
    private func tone(_ state: String?) -> Color {
        if isReconnect, state == "done", outcome?.pools?.isEmpty == true || storageFailed { return Design.Palette.attention }
        switch state ?? "" {
        case "done": return Design.Palette.ok
        case "failed": return Design.Palette.bad
        case "cancelled": return Design.Palette.inkDim
        default: return Design.Palette.ink
        }
    }

    // MARK: What a reconnect did

    /// What the machine did to each of Xen Orchestra's servers, then the
    /// pools it shows now: a row each, the same shape as the rows above
    /// (RHYTHM 1), and the one that failed is the one in a tone, beside
    /// words that say so. Drawn once something has opened; before that the
    /// progress above, in counts, is all there is.
    @ViewBuilder private var reconnectSections: some View {
        if let outcome {
            Section {
                if outcome.servers.isEmpty {
                    Text("Xen Orchestra lists no servers, so there was nothing to reconnect.")
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.ink)
                }
                ForEach(Array(outcome.servers.enumerated()), id: \.offset) { _, server in
                    serverRow(server)
                }
            } header: {
                SectionHead("Xen Orchestra’s servers")
            }
            Section {
                if let sentence = XOReconnect.noPools(outcome.pools) {
                    Text(sentence)
                        .fleetType(.label)
                        .foregroundStyle(Design.Palette.ink)
                } else {
                    ForEach(Array((outcome.pools ?? []).enumerated()), id: \.offset) { _, pool in
                        Text(XOReconnect.poolName(pool))
                            .fleetType(.bodyStrong)
                            .foregroundStyle(Design.Palette.ink)
                            .frame(minHeight: 44, alignment: .leading)
                    }
                }
            } header: {
                SectionHead("Pools it shows now")
            }
            // WHAT WAS DONE TO EACH STORAGE CONNECTION, after the pools,
            // because it was done after them: a row each, the same shape as
            // the servers' (RHYTHM 1), the failed one in the tone. No rows
            // is a sentence where there is one to say (storageNote).
            let storage = outcome.storage ?? []
            let note = storage.isEmpty ? XOReconnect.storageNote(outcome.storage, machineCan: reconnectCanStorage, machine: hostId, asked: forStorage) : nil
            if !storage.isEmpty || note != nil {
                Section {
                    if let note {
                        Text(note)
                            .fleetType(.label)
                            .foregroundStyle(Design.Palette.ink)
                    }
                    ForEach(Array(storage.enumerated()), id: \.offset) { _, connection in
                        storageRow(connection)
                    }
                } header: {
                    SectionHead("Storage connections")
                }
            }
        } else if outcomeUnopened {
            Section {
                Text("Could not read the results. The pool’s page shows what Xen Orchestra lists now.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
        }
    }

    private func storageRow(_ connection: XOReconnect.Outcome.Storage) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            Text(XOReconnect.storageTitle(connection))
                .fleetType(.bodyStrong)
                .foregroundStyle(Design.Palette.ink)
            if let host = XOReconnect.storageHost(connection) {
                Text(host)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
            Text(XOReconnect.storageLine(connection))
                .fleetType(.label)
                .foregroundStyle(XOReconnect.storageFailed(connection) ? Design.Palette.bad : Design.Palette.inkDim)
        }
        .frame(minHeight: 44, alignment: .leading)
        .padding(.vertical, Design.Space.hair)
        .accessibilityElement(children: .combine)
    }

    private func serverRow(_ server: XOReconnect.Outcome.Server) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            Text(XOReconnect.title(server))
                .fleetType(.bodyStrong)
                .foregroundStyle(Design.Palette.ink)
            if let address = XOReconnect.address(server) {
                Text(address)
                    .fleetType(.labelMono)
                    .foregroundStyle(Design.Palette.inkDim)
                    .textSelection(.enabled)
            }
            Text(XOReconnect.line(server))
                .fleetType(.label)
                .foregroundStyle(XOReconnect.failed(server) ? Design.Palette.bad : Design.Palette.inkDim)
        }
        .frame(minHeight: 44, alignment: .leading)
        .padding(.vertical, Design.Space.hair)
        .accessibilityElement(children: .combine)
    }

    // MARK: What the fleet may use

    /// The form a policy job waits on: storage, networks, the way out and the
    /// limits, each starting where the pool is now (XOPolicy.Choice.initial),
    /// then the one line about time and the two ways out of it. Every row is
    /// a platform control on the card colour, the same shape as the sign-in
    /// rows above it (RHYTHM 1); the one thing that spends emphasis is the
    /// reason Apply is not offered yet, because it is the screen asking.
    @ViewBuilder private func policySections(_ inv: XOPolicy.Inventory, job: String) -> some View {
        storageSection(inv)
        networksSection(inv)
        wayOutSection(inv)
        if choice.groupsChoice, choice.egress != nil { groupsSection(inv) }
        if choice.labsChoice, choice.egress != nil, choice.edge || inv.edge(on: choice.egress) != nil { labsSection(inv) }
        if choice.grantsChoice { machineGrantsSection() }
        limitsSection(inv)
        applySection(inv, job: job)
    }

    private func storageSection(_ inv: XOPolicy.Inventory) -> some View {
        Section {
            if inv.srs.isEmpty {
                // Said, because nothing can be applied without one and an
                // empty section would leave Apply greyed out for no reason.
                Text("This pool lists no storage for VM disks.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
            } else {
                ForEach(inv.srs) { sr in
                    Toggle(isOn: storageBinding(sr.id, inv)) {
                        policyRow(XOPolicy.title(sr.name, id: sr.id), storageLine(sr, inv))
                    }
                    .tint(Design.Palette.accent)
                    .frame(minHeight: 44)
                    .disabled(busy)
                }
            }
        } header: {
            SectionHead("Storage")
        } footer: {
            Text("Where the fleet’s VMs may put their disks.")
        }
    }

    private func networksSection(_ inv: XOPolicy.Inventory) -> some View {
        Section {
            if inv.choosable.isEmpty {
                Text("This pool listed no networks to choose from.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.ink)
            } else {
                ForEach(inv.choosable) { network in
                    Toggle(isOn: networkBinding(network.id)) {
                        policyRow(XOPolicy.title(network.name, id: network.id), networkLine(network, inv))
                    }
                    .tint(Design.Palette.accent)
                    .frame(minHeight: 44)
                    .disabled(busy)
                }
            }
        } header: {
            SectionHead("Networks")
        } footer: {
            Text("The networks the fleet’s VMs may be attached to.")
        }
    }

    /// THE WAY OUT: any of the pool's networks, on a machine that takes
    /// that (`egress-any`), and on an older one only the networks chosen
    /// above, which is all it takes (checkPolicy), so the picker never offers
    /// one it would refuse. Asked for: the first version offered only the
    /// fleet's networks, and the WAN usually belongs on one that is not.
    /// Then the edge router on it, offered only by a machine that can build
    /// one: built when the pool has none, kept on the way out when it has.
    /// What building costs is said before it is asked for, because it
    /// downloads and makes a VM.
    private func wayOutSection(_ inv: XOPolicy.Inventory) -> some View {
        let canEdge = policyJob?.canEdge == true
        let anyWayOut = choice.anyWayOut
        let there = inv.edge(on: choice.egress)
        return Section {
            Picker(selection: $choice.egress) {
                Text("None yet").tag(String?.none)
                ForEach(inv.choosable.filter { anyWayOut || choice.networks.contains($0.id) }) { network in
                    Text(XOPolicy.title(network.name, id: network.id)).tag(String?.some(network.id))
                }
            } label: {
                Text("Network")
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
            }
            .tint(Design.Palette.accent)
            .frame(minHeight: 44)
            .disabled(busy)
            // No way out, no router and no image: the switches go off with it.
            .onChange(of: choice.egress) { _, way in
                if way == nil { choice.edge = false; choice.image = false; choice.images = []; choice.holder = false }
                // Another pool's router filters its own way.
                choice.edgeBlock = inv.edge(on: way)?.blocks ?? false
                choice.edgeHa = inv.edge(on: way)?.ha ?? false
                // Another pool has its own group networks to start from.
                choice.groups = XOPolicy.clamp(inv.groupCount(on: way), choice.groupRange(in: inv))
                // And its own labs.
                choice.labsOpen = inv.edge(on: way)?.labs?.open ?? 0
                choice.labsClosed = inv.edge(on: way)?.labs?.closed ?? 0
                choice.labsEach = inv.edge(on: way)?.labsEach ?? 0
            }
            if canEdge, choice.egress != nil {
                Toggle(isOn: $choice.edge) {
                    policyRow(there == nil ? "Build the edge router on it" : "Keep the edge router on it", edgeLine(there))
                }
                .tint(Design.Palette.accent)
                .frame(minHeight: 44)
                .disabled(busy)
                // The image is built behind the router: no router, no image.
                .onChange(of: choice.edge) { _, on in
                    if !on, there == nil { choice.image = false; choice.images = [] }
                }
            }
            // WHAT THE ROUTER DOES WITH WHAT ITS THREAT RULES MATCH, offered
            // only by a machine that builds either kind, and only with the
            // router asked for. Asked for: blocking mode for the edge's
            // intrusion detection, which only ever logged.
            if choice.edgeBlockChoice, canEdge, choice.edge, choice.egress != nil {
                Toggle(isOn: $choice.edgeBlock) {
                    policyRow("Drop what the threat rules match", edgeBlockLine)
                }
                .tint(Design.Palette.accent)
                .frame(minHeight: 44)
                .disabled(busy)
            }
            // TWO ROUTERS OR ONE, offered only by a machine that builds a
            // pair, and only with the router asked for. Asked for: "do ha
            // will allow maintenance".
            if choice.edgeHaChoice, canEdge, choice.edge, choice.egress != nil {
                Toggle(isOn: $choice.edgeHa) {
                    policyRow("Two edge routers", edgeHaLine)
                }
                .tint(Design.Palette.accent)
                .frame(minHeight: 44)
                .disabled(busy)
            }
            // THE MACHINE IMAGE sessions' machines are cloned from, offered
            // only by a machine that builds one, and only where there is none.
            // Asked for: "Still can't run sessions on it".
            if policyJob?.canImage == true, choice.egress != nil, choice.imagesChoice, let kinds = inv.imageKinds {
                imageRows(kinds, inv: inv, router: there)
                imageChannelRow(inv: inv)
            } else if policyJob?.canImage == true, choice.egress != nil {
                if let image = inv.image(on: choice.egress) {
                    policyRow("Machine image", "\(image.name) · Ready")
                } else {
                    Toggle(isOn: $choice.image) {
                        policyRow("Make the machine image for sessions", imageLine)
                    }
                    .tint(Design.Palette.accent)
                    .frame(minHeight: 44)
                    .disabled(busy)
                    // Built behind the router, so asking for it asks for that too.
                    .onChange(of: choice.image) { _, on in
                        if on, there == nil { choice.edge = true }
                    }
                }
            }
            // THE POOL'S OWN MACHINE, offered only by a machine that makes one:
            // said as there when the pool has it, a switch when it has not.
            // Asked for: "dedicated hypervisor VM on the pool".
            if choice.holderChoice, choice.egress != nil {
                if let mine = inv.holder(on: choice.egress) {
                    policyRow("The pool’s own machine", holderThereLine(mine))
                    // MAKE IT AGAIN, for one that never joined: offered only
                    // by a machine that makes the new one ask (C-2).
                    if choice.holderAskChoice {
                        Toggle(isOn: $choice.holderAgain) {
                            policyRow("Make it again", againLine(mine))
                        }
                        .tint(Design.Palette.accent)
                        .frame(minHeight: 44)
                        .disabled(busy)
                    }
                } else {
                    Toggle(isOn: $choice.holder) {
                        policyRow("Make the pool a machine of its own", holderLine)
                    }
                    .tint(Design.Palette.accent)
                    .frame(minHeight: 44)
                    .disabled(busy)
                    // Made from the image: asking for it asks for Debian's, and
                    // the router that is built behind, when the pool has neither.
                    .onChange(of: choice.holder) { _, on in
                        guard on, inv.image(on: choice.egress) == nil, !(choice.imageChoice && choice.wantsImage) else { return }
                        if choice.imagesChoice { choice.images.insert(XOPolicy.debianKey) } else { choice.image = true }
                        if there == nil { choice.edge = true }
                    }
                }
            }
            // WHERE THE DISKS GO, asked before anything is built and said
            // while it is: any storage in the uplink's pool with room, the
            // fleet's own first. Asked for: "which disk did it put it on?"
            if choice.edgeDiskChoice, choice.building(in: inv).edge || choice.building(in: inv).image {
                edgeDiskRow(inv)
            }
        } header: {
            SectionHead("Internet access")
        } footer: {
            Text(wayOutFooter(canEdge: canEdge, anyWayOut: anyWayOut))
        }
    }

    /// What blocking does, as the switch stands. What changing it costs on a
    /// router that is there (it has no login, so it is rebuilt) is said once,
    /// beside Apply (applySection), not here. The same words on Android.
    private var edgeBlockLine: String { choice.edgeBlock ? "Blocks matched traffic" : "Logs only" }

    /// What a pair buys, as the switch stands; the cost of changing it is
    /// beside Apply. The same words on Android.
    private var edgeHaLine: String { choice.edgeHa ? "No downtime during updates" : "Brief outage during updates" }

    /// The router's spec when there is none to keep, and its state when
    /// there is: a row's line, not a paragraph. The same words as Android
    /// (PolicyForm.kt).
    private func edgeLine(_ there: XOPolicy.Inventory.Edge?) -> String {
        guard let there else { return "2 vCPU · 4 GiB · 3 GiB disk · 470 MB download" }
        let state = there.running ? "Running" : "Stopped · Apply starts it"
        return there.sr.map { "\(state) · disk on \($0)" } ?? state
    }

    /// ONE ROW PER OPERATING SYSTEM the machine can make an image of: a
    /// switch when the pool does not have it, and when it does, what Apply
    /// does to it, kept unless the person says otherwise. Asked for: "os
    /// selection not just Debian", and "There is no rebuild button or delete
    /// button". A method rather than more of the section's body, for the
    /// reason healthLines gives in MachinesView.
    @ViewBuilder
    private func imageRows(_ kinds: [XOPolicy.Inventory.ImageKind], inv: XOPolicy.Inventory,
                           router there: XOPolicy.Inventory.Edge?) -> some View {
        let present = inv.imageKeys(on: choice.egress)
        ForEach(kinds) { kind in
            if present.contains(kind.key), choice.imageManageChoice {
                let action = choice.imageActions[kind.key] ?? .keep
                Picker(selection: Binding(get: { action }, set: { choice.imageActions[kind.key] = $0; choice.rebuiltForChannel.remove(kind.key) })) {
                    Text("Keep").tag(XOPolicy.ImageAction.keep)
                    Text("Rebuild").tag(XOPolicy.ImageAction.rebuild)
                    Text("Remove").tag(XOPolicy.ImageAction.remove)
                } label: {
                    policyRow("\(kind.os) machine image", imageThereLine(action) + builtFromNote(kind.key, inv: inv))
                }
                .tint(Design.Palette.accent)
                .frame(minHeight: 44)
                .disabled(busy)
            } else if present.contains(kind.key) {
                policyRow("\(kind.os) machine image", imageThereLine(.keep) + builtFromNote(kind.key, inv: inv))
            } else {
                Toggle(isOn: Binding(
                    get: { choice.images.contains(kind.key) },
                    set: { on in
                        if on { choice.images.insert(kind.key) } else { choice.images.remove(kind.key) }
                        // Built behind the router, so asking for it asks for that too.
                        if on, there == nil { choice.edge = true }
                    })) {
                    policyRow("Make the \(kind.os) machine image", imageLine(kind))
                }
                .tint(Design.Palette.accent)
                .frame(minHeight: 44)
                .disabled(busy)
            }
        }
    }

    /// WHAT AN IMAGE BUILT NOW IS BUILT FROM, offered only by a machine that
    /// builds from either (C-2). Asked for: "Or should we build a path for the
    /// images to use main/rolling?"
    @ViewBuilder
    private func imageChannelRow(inv: XOPolicy.Inventory) -> some View {
        if choice.imageChannelChoice {
            // THROUGH setImageChannel, so an image there built from the other
            // is marked to rebuild: otherwise Apply changes nothing and the
            // screen opens again on what the image was (XOPolicy.Choice).
            Picker(selection: Binding(get: { choice.imageChannel }, set: { choice.setImageChannel($0, in: inv) })) {
                Text("Released versions").tag(XOPolicy.channelStable)
                Text("Every merge to main").tag(XOPolicy.channelRolling)
            } label: {
                let marked = choice.rebuiltForChannel.filter { choice.imageActions[$0] == .rebuild }.count
                let anyThere = !inv.imageKeys(on: choice.egress).isEmpty
                policyRow("Built from", XOPolicy.imageChannelLine(choice.imageChannel, anyThere: anyThere && marked == 0)
                    + (marked > 0 ? XOPolicy.channelRebuildLine(marked) : ""))
            }
            .tint(Design.Palette.accent)
            .frame(minHeight: 44)
            .disabled(busy)
        }
    }

    /// Said beside an image that is there when it was built from main.
    private func builtFromNote(_ key: String, inv: XOPolicy.Inventory) -> String {
        inv.imageChannel(on: choice.egress, key: key) == XOPolicy.channelRolling ? XOPolicy.builtFromMain : ""
    }

    /// What Apply does to an image that is there. The same words as Android
    /// (PolicyForm.kt).
    private func imageThereLine(_ action: XOPolicy.ImageAction) -> String {
        switch action {
        case .keep: return "Ready"
        case .rebuild: return "Rebuilt on Apply from the newest image"
        case .remove: return "Removed on Apply"
        }
    }

    /// What making one of the images costs. The same words as Android
    /// (PolicyForm.kt).
    private func imageLine(_ kind: XOPolicy.Inventory.ImageKind) -> String {
        if kind.key == XOPolicy.debianKey { return imageLine }
        return "\(kind.os) · 20 GiB disk · about 10 min"
    }

    /// What the pool's own machine is, before it is asked for. The same words
    /// as Android (PolicyForm.kt).
    private var holderLine: String {
        "An always-on VM that manages this pool, so \(hostId) need not stay awake."
    }

    /// The one there, and what Apply does to it. The same words as Android.
    private func holderThereLine(_ mine: XOPolicy.Inventory.Holder) -> String {
        mine.running
            ? "Running. Approve it under Machines if you have not yet."
            : "Stopped · Apply starts it"
    }

    /// Why Make it again from the machine's page did nothing by itself, and
    /// opened the form instead: in the order the switch is withheld. The same
    /// words as Android.
    ///
    /// AND WHY THE REBUILD OF A SHORT ROUTER DID NOT (`fixEdge`), in the same
    /// order for its own switch: a machine that builds no router, then no
    /// router where the machine looked. That second one says what the
    /// machine found and not that the pool has none, since the page the
    /// person came from had just named one.
    private func straightRefusal(_ inv: XOPolicy.Inventory) -> String {
        let pool = policyFor ?? trimmedAddress
        let tooOld = fixEdge ? (policyJob?.canEdge != true) : !choice.holderAskChoice
        if tooOld {
            return "\(hostId) needs an update to do this. Choose below instead."
        }
        if fixEdge {
            if inv.edge(on: choice.egress) == nil {
                return "\(hostId) found no edge router on \(pool)’s uplink. Choose below."
            }
        } else if inv.holder(on: choice.egress) == nil {
            return "\(pool) has no managing VM to replace."
        }
        return "Not done by itself: \(choice.problem(in: inv) ?? "the choice as it stands would be refused"). Choose below."
    }

    /// What making it again does. The same words as Android.
    private func againLine(_ mine: XOPolicy.Inventory.Holder) -> String {
        "Removes \(mine.name) and makes a new one. For one that never joined."
    }

    /// What making the image costs, before it is asked for. The same words as
    /// Android (PolicyForm.kt).
    private var imageLine: String { "Debian 13 · 20 GiB disk · 220 MB download · about 10 min" }

    /// The storage the disks being built go on, with the room each has.
    /// Nothing to pick from is said, and Apply waits (XOPolicy.Choice.problem).
    @ViewBuilder
    private func edgeDiskRow(_ inv: XOPolicy.Inventory) -> some View {
        let build = choice.building(in: inv)
        let fits = inv.edgeDisks(for: choice.egress, need: choice.diskNeed(in: inv))
        if fits.isEmpty {
            Text(build.image
                 ? "Nothing in that network’s pool has 20 GiB free for the image’s disk."
                 : "Nothing in that network’s pool has 3 GiB free for its disk.")
                .fleetType(.label)
                .foregroundStyle(Design.Palette.bad)
        } else {
            Picker(selection: Binding(get: { choice.edgeDisk(in: inv) }, set: { choice.edgeSr = $0 })) {
                ForEach(fits) { sr in
                    Text("\(XOPolicy.title(sr.name, id: sr.id)), \(XOPolicy.gibText(sr.free)) free").tag(String?.some(sr.id))
                }
            } label: {
                Text(build.edge && build.image ? "Their disks go on" : build.image ? "The image’s disk goes on" : "Its disk goes on")
                    .fleetType(.bodyStrong)
                    .foregroundStyle(Design.Palette.ink)
            }
            .tint(Design.Palette.accent)
            .frame(minHeight: 44)
            .disabled(busy)
        }
    }

    private func wayOutFooter(canEdge: Bool, anyWayOut: Bool) -> String {
        let what = anyWayOut
            ? "The uplink: the network VMs reach the internet through. Pick one the VMs are not on themselves."
            : "The uplink: the network VMs reach the internet through, from those chosen above."
        return canEdge ? what : what + " \(hostId) needs an update to build the router."
    }

    /// GROUP NETWORKS, in the uplink's pool: how many to have, from the
    /// ones there (never fewer) to four. Asked for: "the 3 VMs need to reach
    /// each other". What a machine is fenced from by default is said here,
    /// because this is the one place it can be let through.
    private func groupsSection(_ inv: XOPolicy.Inventory) -> some View {
        let there = inv.groupCount(on: choice.egress)
        return Section {
            Stepper(value: $choice.groups, in: choice.groupRange(in: inv)) {
                policyRow("Groups", groupsLine(there))
            }
            .frame(minHeight: 44)
            .disabled(busy)
        } header: {
            SectionHead("Machines that work together")
        } footer: {
            Text("VMs in the same group can reach each other. Pick a group when you start a session.")
        }
    }

    /// LABS, on the edge router: how many of each kind, four in all at
    /// most. Each is a network of its own with one machine at a time, and
    /// costs no machine of its own. Changing them rebuilds the router, which
    /// is said once, beside Apply (applySection).
    private func labsSection(_ inv: XOPolicy.Inventory) -> some View {
        Section {
            Stepper(value: $choice.labsOpen, in: 0...(XOPolicy.maxLabs - choice.labsClosed)) {
                policyRow("Open labs", "\(choice.labsOpen) · internet only")
            }
            .frame(minHeight: 44)
            .disabled(busy)
            Stepper(value: $choice.labsClosed, in: 0...(XOPolicy.maxLabs - choice.labsOpen)) {
                policyRow("Closed labs", "\(choice.labsClosed) · Claude and Fleetwright only")
            }
            .frame(minHeight: 44)
            .disabled(busy)
            // FEWER LABS, A LIMIT NO HIGHER: one past the labs there are is
            // a number nobody could reach, and the machine refuses it.
            .onChange(of: choice.labsOpen + choice.labsClosed) { _, all in
                choice.labsEach = min(choice.labsEach, all)
            }
            // LABS PER PERSON, offered only by a machine that keeps it and
            // only with labs to limit. Its lowest step is No limit.
            if choice.labsEachChoice, choice.labsOpen + choice.labsClosed > 0 {
                Stepper(value: $choice.labsEach, in: 0...(choice.labsOpen + choice.labsClosed)) {
                    policyRow("Labs per person", XOPolicy.labsEachLine(choice.labsEach))
                }
                .frame(minHeight: 44)
                .disabled(busy)
            }
        } header: {
            SectionHead("Labs")
        } footer: {
            Text("One VM per lab. Up to four labs."
                 + (choice.labsEachChoice ? " Labs per person caps how many one person holds at once." : ""))
        }
    }

    /// The same words as Android (XoPolicy.groupsLine). Asked for, of the
    /// first version's "1: 1 made when you apply": "What does this even
    /// mean". A count, said as a count, and what Apply will make.
    private func groupsLine(_ there: Int) -> String {
        let count = choice.groups == 1 ? "1 group" : "\(choice.groups) groups"
        let more = choice.groups - there
        if choice.groups == 0 { return "None, so every machine is on its own" }
        if more <= 0 { return count }
        return there == 0 ? "\(count), made when you apply" : "\(count): \(there) there now, \(more) made when you apply"
    }

    /// WHAT THE MACHINES MADE HERE MAY DO FROM THE APP, offered only by a
    /// machine that applies it (C-2). Each machine is born with it; nothing
    /// running is asked to change, so the one line that does is said.
    /// Asked for: "Should be a toggle where we can either enable it on vms or not".
    private func machineGrantsSection() -> some View {
        Section {
            Toggle(isOn: $choice.machineUpdates) {
                policyRow("Update their system from the app", "Sessions keep running while it updates.")
            }
            .tint(Design.Palette.accent)
            .frame(minHeight: 44)
            .disabled(busy)
            Toggle(isOn: $choice.machineReboot) {
                policyRow("Reboot from the app", "A reboot ends every session on that machine.")
            }
            .tint(Design.Palette.accent)
            .frame(minHeight: 44)
            .disabled(busy)
        } header: {
            SectionHead("Machines made here")
        } footer: {
            Text(XOPolicy.machineGrantsFooter)
        }
    }

    private func limitsSection(_ inv: XOPolicy.Inventory) -> some View {
        let disk = inv.diskRange(for: choice.srs)
        return Section {
            Stepper(value: $choice.cpus, in: inv.cpuRange) {
                policyRow("vCPUs", "\(choice.cpus)" + (inv.capacity.cpus > 0 ? " of \(inv.capacity.cpus) in the pool" : ""))
            }
            .frame(minHeight: 44)
            .disabled(busy)
            Stepper(value: $choice.memoryGiB, in: inv.memoryRange) {
                policyRow("Memory", "\(choice.memoryGiB) GiB"
                          + (inv.capacity.memory > 0 ? " of \(XOPolicy.gibText(inv.capacity.memory)) in the pool" : ""))
            }
            .frame(minHeight: 44)
            .disabled(busy)
            // Ten at a time: the range is the size of the storage chosen,
            // and a pool's storage is counted in hundreds of GiB.
            Stepper(value: $choice.diskGiB, in: disk, step: 10) {
                policyRow("Disk", "\(choice.diskGiB) GiB of \(disk.upperBound.formatted()) GiB on the storage chosen")
            }
            .frame(minHeight: 44)
            .disabled(busy)
        } header: {
            SectionHead("Limits")
        } footer: {
            Text("The most the fleet’s VMs may use between them. Xen Orchestra holds them to it.")
        }
    }

    /// Apply is offered only for a choice the machine will take, and when it
    /// is not, the reason is the line above it rather than a button that
    /// does nothing (C-2). Cancel lets the machine go now rather than at the
    /// end of the ten minutes.
    private func applySection(_ inv: XOPolicy.Inventory, job: String) -> some View {
        let problem = choice.problem(in: inv)
        return Section {
            // Only where the machine reads the list (C-2): said, it is done.
            if policyJob?.canBoxUsers == true {
                Text(XOPolicy.ownUsers)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.inkDim)
            }
            Text("Apply within ten minutes, or nothing changes.")
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
            // THE ROUTER'S REBUILD, said once, here, beside the button that
            // causes it: blocking, the pair and the labs each used to say it.
            if choice.rebuildsRouter(in: inv) {
                Text("Applying rebuilds the router. VMs behind it lose internet while the new one starts.")
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.attention)
            }
            if let problem {
                Text(problem)
                    .fleetType(.label)
                    .foregroundStyle(Design.Palette.attention)
            }
            Button(busy ? "Applying…" : "Apply") { Task { await applyPolicy(inv, job: job) } }
                .disabled(busy || problem != nil)
                .buttonStyle(.fleetPrimary)
            Button("Cancel", role: .destructive) { Task { await cancel(job) } }
                .buttonStyle(.fleetQuiet)
                .disabled(busy)
        } header: {
            SectionHead("On \(hostId)")
        }
    }

    private func policyRow(_ title: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: Design.Space.hair) {
            Text(title)
                .fleetType(.bodyStrong)
                .foregroundStyle(Design.Palette.ink)
            Text(detail)
                .fleetType(.label)
                .foregroundStyle(Design.Palette.inkDim)
        }
    }

    /// "412 GiB free of 931 GiB, shared", and the pool it is in when the
    /// inventory has more than one.
    private func storageLine(_ sr: XOPolicy.Inventory.Storage, _ inv: XOPolicy.Inventory) -> String {
        var line = "\(XOPolicy.room(sr)), \(sr.shared ? "shared" : "local")"
        if let pool = inv.poolName(sr.pool) { line += ", in \(pool)" }
        return line
    }

    private func networkLine(_ network: XOPolicy.Inventory.Network, _ inv: XOPolicy.Inventory) -> String {
        var line = XOPolicy.vlan(network)
        if let pool = inv.poolName(network.pool) { line += ", in \(pool)" }
        return line
    }

    private func storageBinding(_ id: String, _ inv: XOPolicy.Inventory) -> Binding<Bool> {
        Binding(get: { choice.srs.contains(id) }, set: { on in choice.setStorage(id, on: on, in: inv) })
    }

    private func networkBinding(_ id: String) -> Binding<Bool> {
        Binding(get: { choice.networks.contains(id) }, set: { on in choice.setNetwork(id, on: on) })
    }

    // MARK: Actions

    @MainActor
    private func probe() async {
        probing = true
        defer { probing = false }
        askFirst = false
        viaMemory = false
        probes = nil
        chosen = nil
        probeText = ""
        acknowledged = false
        plainAccepted = false
        result = ""
        failed = false
        throughOffer = nil
        endRelay()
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
            // Adding a pool only: a policy change needs a machine that
            // reaches the pool, which its own machine does once it has joined,
            // and so does a reconnect, which is for a pool the fleet reaches.
            throughOffer = isPolicy || isReconnect ? nil : reply.relay?.hostId
            // One machine that can is not a choice, so it is chosen. Over
            // plain HTTP too: choosing shows the warning, and sends nothing.
            // Among several, the one a reconnect was asked to start from,
            // else the one that got through last time, is chosen, and the
            // others stay a tap away.
            if offered.count == 1 {
                chosen = offered.first
            } else {
                let first = [preferred, XOSaved.machine(for: trimmedAddress)].compactMap { $0 }
                chosen = first.compactMap { via in offered.first { $0.hostId == via } }.first
            }
            // An address typed on Add a hypervisor that this phone kept a
            // sign-in for: opened now, once there is something to send it to.
            if remembered == nil, XOSaved.has(trimmedAddress) { await unlockRemembered() }
            await beginWithKept()
        } catch {
            probeText = error.localizedDescription
        }
    }

    /// THROUGH THIS PHONE: its own look at the certificate first, then a
    /// relay, then the named machine's probe through it. The machine is
    /// offered only when what it saw through the relay is what this phone
    /// sees itself, and nothing is asked of the person before that.
    @MainActor
    private func probeThroughPhone(_ via: String) async {
        probing = true
        defer { probing = false }
        probeText = ""
        endRelay()
        let target = trimmedAddress
        guard let carrier = PhoneRelay(address: target) else {
            probeText = "\(target) is not an address this phone can connect to."
            return
        }
        // CANNOT TELL IS SAID AS THAT (C-5): no certificate seen here is no
        // reason to take the machine's word for one.
        guard let own = await PhoneRelay.ownLook(address: target) else {
            probeText = "This phone cannot reach \(target) either. Join the pool’s network and try again."
            return
        }
        carrier.onClose = { text in Task { @MainActor in relayClosed(text) } }
        do {
            let ready = try await carrier.open(settings: settings, host: via)
            let reply = try await fleet.xoprobeThrough(address: target, relay: ready.relay)
            guard reply.ok != false, let seen = reply.probes?.first, seen.canRunSetup else {
                carrier.close()
                probeText = reply.text ?? "\(via) did not reach \(target) through this phone."
                return
            }
            guard seen.cert == own else {
                carrier.close()
                probeText = "The certificate \(seen.hostId) saw through this phone is not the one this phone sees at \(target), "
                    + "so something between them answered in Xen Orchestra’s place. Nothing was sent."
                return
            }
            relay = carrier
            relayId = ready.relay
            relayNote = ""
            probes = [seen]
            chosen = seen
            acknowledged = false
        } catch {
            carrier.close()
            probeText = error.localizedDescription
        }
    }

    /// The relay closed for a reason this phone did not choose.
    @MainActor
    private func relayClosed(_ text: String) {
        relay = nil
        relayId = nil
        if running { relayNote = text }
    }

    private func endRelay() {
        relay?.close()
        relay = nil
        relayId = nil
    }

    /// FIRST, WHERE IT WORKED LAST TIME. What was kept is opened (Face ID),
    /// and when the machine that got through last time is known and the
    /// certificate needs nobody's word or has the person's kept word, that
    /// machine is chosen and nothing else is asked: `begin` goes to it, and
    /// it holds the sign-in to the pinned certificate as it always does, so
    /// a server that changed fails at `connect` with nothing sent to it.
    /// Anything less asks every machine, as before, and chooses that one
    /// from the answers when it is among them.
    @MainActor
    private func openRemembered() async {
        await unlockRemembered()
        // A reconnect starts from the machine that noticed the pool had gone.
        if let via = preferred ?? XOSaved.machine(for: trimmedAddress), let path = directPath(via) {
            probes = [path]
            chosen = path
            viaMemory = true
            await beginWithKept()
            return
        }
        await probe()
    }

    /// FACE ID WAS THE TAP. Asked for: "After FaceID it should auto connect."
    /// Opening what this phone kept is the person saying go, so Begin runs
    /// once, without a second tap, as soon as a machine is chosen: at once
    /// for the one that got through last time, or when the person taps one
    /// of several. Begin itself still sends only what was accepted: a
    /// certificate that needs somebody's word and does not have it stops
    /// there and asks, as it always did. Only a sign-in Face ID just opened
    /// does this, never one typed, and a job already running is left alone.
    /// The same on Android (HypervisorSheet.kt, autoBegin).
    @MainActor
    private func beginWithKept() async {
        guard autoBegin, let chosen else { return }
        autoBegin = false
        guard !busy, job == nil else { return }
        await begin(chosen)
    }

    @MainActor
    private func unlockRemembered() async {
        guard XOSaved.has(trimmedAddress),
              let entry = await XOSaved.unlock(trimmedAddress, reason: "Sign in to Xen Orchestra at \(trimmedAddress)")
        else { return }
        remembered = entry
        if let login = entry.login {
            email = login.email
            password = login.password
            autoBegin = !login.email.isEmpty && !login.password.isEmpty
        }
        keep = true
        keepLoaded = true
    }

    /// The remembered machine as a probe nobody ran: over plain HTTP if the
    /// person accepted that, with the fingerprint they accepted, or with the
    /// one pinned at setup when it checked out then. Nil when none of those
    /// is known, and every machine is asked.
    private func directPath(_ via: String) -> Fleet.Probe? {
        if let accepted = remembered?.accepted {
            if accepted.plain {
                return Fleet.Probe(hostId: via, reachable: true, xo: nil, tls: false, cert: nil, certificate: nil, version: nil)
            }
            if let pin = accepted.pin {
                return Fleet.Probe(hostId: via, reachable: true, xo: nil, tls: true, cert: pin, certificate: nil, version: nil)
            }
        }
        if let pinned = XOSetupHandoff.pinnedCertificate(trimmedAddress), pinned.trusted {
            let checked = Fleet.Probe.Certificate(trusted: true, problems: nil, subject: nil, issuer: nil, notBefore: nil, notAfter: nil, names: nil)
            return Fleet.Probe(hostId: via, reachable: true, xo: nil, tls: true, cert: pinned.pin, certificate: checked, version: nil)
        }
        return nil
    }

    /// What to keep once the machine has signed in with it: the sign-in, and
    /// the person's word for what this machine found when it was asked for
    /// (a certificate that checks out needs none). Nil when the switch is off.
    private func entryToKeep(_ probe: Fleet.Probe) -> XOSaved.Entry? {
        guard keep, biometry != nil else { return nil }
        var accepted: XOSaved.Entry.Accepted?
        if let cert = probe.cert, !probe.certificateTrusted {
            accepted = .init(pin: cert, plain: false)
        } else if probe.cert == nil, probe.plainHTTP {
            accepted = .init(pin: nil, plain: true)
        }
        return XOSaved.Entry(login: .init(email: email.trimmingCharacters(in: .whitespacesAndNewlines), password: password),
                             accepted: accepted, savedAt: Date())
    }

    /// WHERE IT GOT TO decides what is kept. Past `sign-in`, the machine got
    /// through and signed in: that machine is remembered for this address,
    /// and what the person asked to keep is written, once. Stopped at
    /// `connect` on a machine chosen from memory: said, and Try again asks
    /// every machine. Stopped at `sign-in` with a kept password: that
    /// password is wrong now, and is forgotten rather than offered again.
    @MainActor
    private func notePath(_ state: Fleet.SetupState) {
        let now = state.state ?? ""
        let phase = state.phase ?? ""
        let past = now == "done" || now == "choosing" || (XOSetupWords.isLive(now) && !phase.isEmpty && phase != "connect" && phase != "sign-in")
        if past {
            if !hostId.isEmpty { XOSaved.rememberMachine(hostId, for: trimmedAddress) }
            if let entry = pendingSave {
                pendingSave = nil
                if XOSaved.save(entry, for: trimmedAddress) {
                    remembered = entry
                    keepLoaded = true
                    keepNote = "The sign-in is kept on this phone behind \(biometry ?? "Face ID") now."
                } else {
                    keepNote = "This phone could not keep the sign-in, so it will be asked for next time."
                }
            }
            return
        }
        guard now == "failed" else { return }
        pendingSave = nil
        if phase == "connect", viaMemory {
            keepNote = "\(hostId) got through last time and did not this time. Try again asks every machine."
        } else if phase == "sign-in", keepLoaded {
            XOSaved.forget(trimmedAddress)
            remembered = nil
            keepLoaded = false
            keep = false
            keepNote = "The kept sign-in did not work, so this phone no longer keeps it."
        }
    }

    private func choose(_ probe: Fleet.Probe) {
        if chosen?.hostId != probe.hostId {
            acknowledged = false
            plainAccepted = false
        }
        chosen = probe
        toCompare = nil
        begun = nil
        result = ""
        failed = false
        // A machine tapped after Face ID opened the sign-in: that was the
        // last thing to decide, so Begin runs (beginWithKept).
        if autoBegin { Task { await beginWithKept() } }
    }

    @MainActor
    private func begin(_ probe: Fleet.Probe) async {
        // WHAT GOES WITH BEGIN is exactly what the person was asked. A
        // trusted certificate is never asked about, so nothing is said for
        // it; one that does not check out goes only with the person's word;
        // and no certificate goes with no pin and the person's word for that,
        // `plain`. Anything else is not sent.
        let pin: String?
        let trust: String?
        let plain: Bool
        if let cert = probe.cert {
            pin = cert
            plain = false
            if probe.certificateTrusted {
                trust = nil
            } else if acknowledged || rememberedAccepts(probe) {
                trust = "accepted"
            } else {
                return
            }
        } else if probe.plainHTTP, plainAccepted || rememberedAccepts(probe) {
            pin = nil
            trust = nil
            plain = true
        } else {
            return
        }
        // A MACHINE THAT REACHED IT THROUGH THIS PHONE begins only while this
        // phone still carries the relay it reached it through.
        if probe.throughPhone, relayId == nil {
            refuse("The connection through this phone closed. Try through this phone again.")
            return
        }
        busy = true
        defer { busy = false }
        result = ""
        failed = false
        let target = trimmedAddress
        // AN EARLIER BEGIN THAT NEVER RAN: its machine is still holding the
        // job open, and three of those fill its slots. Let it go first.
        if let stale = begun {
            _ = try? await fleet.cancelSetup(job: stale.job)
            begun = nil
        }
        do {
            let reply = try await fleet.beginSetup(address: target, pin: pin, host: probe.hostId, trust: trust, plain: plain,
                                                   relay: probe.throughPhone ? relayId : nil)
            guard reply.ok != false, let setup = reply.xosetup, let begunJob = setup.job,
                  let key = setup.key, let keySig = setup.keySig, let hostKey = setup.hostKey
            else {
                let why = reply.text ?? "\(probe.hostId) did not begin the setup."
                // THE REMEMBERED MACHINE IS A FIRST TRY, NOT THE ONLY ONE:
                // switched off, or no longer in the fleet, and every machine
                // is asked instead, with the reason kept on screen.
                if viaMemory {
                    await self.probe()
                    refuse("\(why) Your other machines were asked instead.")
                    return
                }
                refuse(why)
                return
            }
            let machine = reply.hostId ?? probe.hostId
            let can = setup.can ?? []
            // A POLICY CHANGE GOES ONLY TO A MACHINE THAT SAYS IT CAN TAKE
            // ONE, asked before anything is sealed: an older machine would
            // open the sign-in, ignore `purpose`, and run onboarding with it,
            // making a token nobody asked for. And only to one that opens the
            // policy sign-in's own binding, because `policy` alone is a word
            // a relay can add (XOPolicy.refusal).
            if isPolicy, let why = XOPolicy.refusal(can: can, machine: machine) {
                _ = try? await fleet.cancelSetup(job: begunJob)
                refuse(why)
                return
            }
            // THE SAME FOR A RECONNECT: an older machine would run onboarding
            // with the sign-in instead, and one that cannot open the
            // reconnect's own binding is refused too (XOReconnect.refusal).
            // The machine a push named is a first try, so when it is too old
            // the others are asked.
            if isReconnect, let why = XOReconnect.refusal(can: can, machine: machine) {
                _ = try? await fleet.cancelSetup(job: begunJob)
                if viaMemory {
                    await self.probe()
                    refuse("\(why) Your other machines were asked instead.")
                    return
                }
                refuse(why)
                return
            }
            // AND ASKED FOR STORAGE, only to a machine that can plug it in:
            // one that cannot would reconnect the servers and stop, with the
            // storage still out (XOReconnect.storageRefusal).
            if forStorage, let why = XOReconnect.storageRefusal(can: can, machine: machine) {
                _ = try? await fleet.cancelSetup(job: begunJob)
                if viaMemory {
                    await self.probe()
                    refuse("\(why) Your other machines were asked instead.")
                    return
                }
                refuse(why)
                return
            }
            // AND A SETUP GOES ONLY TO A MACHINE NEW ENOUGH TO HAND THE TOKEN
            // BACK. An older one keeps the pool's token in a file of its own,
            // which is exactly what this app tells the person does not happen,
            // and it resets what the fleet may use to its defaults on the way.
            // Seen: a machine that had the release on disk but a sidecar still
            // running the one before. `can` came in the release after the
            // hand-off, so a machine that sends none is older than both.
            if !isPolicy, can.isEmpty {
                _ = try? await fleet.cancelSetup(job: begunJob)
                refuse("\(machine) needs an update. Nothing was sent.")
                return
            }
            // THE KEY IS CHECKED BEFORE ANYTHING IS SEALED TO IT. A bad
            // signature is a hard stop, said in one sentence: whatever
            // answered, it was not that machine signing for this key. Over
            // plain HTTP the machine signed over an empty pin, and that is
            // what is checked: `"pin":""` in the bytes, not a missing key.
            guard XOSetupKey.isSigned(key: key, keySig: keySig, hostKey: hostKey, address: target, job: begunJob, pin: pin ?? "") else {
                _ = try? await fleet.cancelSetup(job: begunJob)
                refuse("That key did not come from \(machine). Nothing was sent.")
                return
            }
            // The fingerprint is worked out here from the key, never read off
            // the reply: it is what the person compares, and what the vault
            // approved.
            let fingerprint = PhoneVault.fingerprint(hostKey)
            begun = Begun(job: begunJob, hostId: machine, address: target, key: key, fingerprint: fingerprint, can: can)
            switch await vaultApproval(of: machine, key: hostKey) {
            case .approved:
                await send()
            case .anotherKey:
                // Approved under another key: a machine that was re-keyed
                // would have been re-approved. Hard stop.
                _ = try? await fleet.cancelSetup(job: begunJob)
                begun = nil
                refuse("\(machine)’s key is not the one this phone approved. The sign-in was not sent.")
            case .none:
                toCompare = fingerprint
            }
        } catch {
            refuse(error.localizedDescription)
        }
    }

    /// What this phone's vault says about the key that machine answered
    /// with (PhoneVault.approval), or `.none` when it cannot ask: no GitHub
    /// sign-in on this phone, or a vault that did not answer. `.none` asks
    /// the person; it never passes. A grant scoped by `only`, which is how a
    /// pool's own machine is let in, is not approval to receive this sign-in.
    private func vaultApproval(of hostId: String, key: Fleet.Host.PublicKey) async -> PhoneVault.Approval {
        guard PhoneGitHub(settings: settings).signedIn,
              let contents = try? await PhoneVault(settings: settings).list(fleet)
        else { return .none }
        return PhoneVault.approval(contents.grants, hostId: hostId, key: key)
    }

    /// Seal the sign-in to the job's key and send it. The password is cleared
    /// from this screen the moment it is sealed, before the send, so a failed
    /// send does not leave it on a screen somebody walks away from.
    @MainActor
    private func send() async {
        guard let begun else { return }
        if isPolicy {
            await sendForPolicy(begun)
            return
        }
        if isReconnect {
            await sendForReconnect(begun)
            return
        }
        busy = true
        defer { busy = false }
        let sealed: [String: String]
        // WHERE THE TOKEN COMES BACK TO, inside the same seal as the sign-in,
        // so the coordinator cannot swap in a key of its own (XOSetupHandoff).
        let reply = XOSetupHandoff.newKey(job: begun.job, address: begun.address)
        do {
            sealed = try Seal.seal(
                to: begun.key,
                aad: Seal.xosetupAAD(job: begun.job, address: begun.address),
                payload: [
                    "v": 1,
                    "xo": ["email": email.trimmingCharacters(in: .whitespacesAndNewlines), "password": password],
                    "reply": reply.publicKey,
                ]
            )
        } catch {
            XOSetupHandoff.forget(job: begun.job)
            refuse(error.localizedDescription)
            return
        }
        pendingSave = chosen.flatMap { entryToKeep($0) }
        password = ""
        toCompare = nil
        let joined = "\(sealed["epk"] ?? "").\(sealed["iv"] ?? "").\(sealed["ct"] ?? "")"
        do {
            let answer = try await fleet.runSetup(job: begun.job, sealed: joined)
            guard answer.ok != false else {
                XOSetupHandoff.forget(job: begun.job)
                refuse(answer.text ?? "\(begun.hostId) did not take the sign-in.")
                return
            }
            hostId = begun.hostId
            progress = answer.xosetup
            job = begun.job
            self.begun = nil
            XOSetupActivities.start(fleet: fleet, job: begun.job, hostId: begun.hostId, address: begun.address, progress: answer.xosetup)
        } catch {
            // NOT FORGOTTEN: the send may have arrived and the job be running,
            // and the key is what its token comes back to. The next launch
            // asks, and drops it if the fleet never heard of the job.
            refuse(error.localizedDescription)
        }
    }

    /// The person did not vouch for the key. The machine is told to forget
    /// the job, and the password goes with it.
    @MainActor
    private func abandon() async {
        password = ""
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

    /// The sign-in for a policy job: the same seal to the same job key as
    /// onboarding's, under a binding of its own that a machine from before
    /// policy jobs cannot open (Seal.xosetupPolicySigninAAD), saying
    /// `purpose: policy` inside it, where the coordinator cannot change it.
    ///
    /// WHERE THE POOL COMES BACK TO is a key made here and held in this
    /// screen's memory and nowhere else: not XOSetupHandoff's, which waits in
    /// the Keychain for a token, because nothing comes back to a policy job
    /// once this screen is gone. The machine waits ten minutes for a choice
    /// and then lets go, so a key kept past the screen would open nothing.
    @MainActor
    private func sendForPolicy(_ begun: Begun) async {
        // Asked again here, where the seal is, so no path reaches it without.
        if let why = XOPolicy.refusal(can: begun.can, machine: begun.hostId) {
            _ = try? await fleet.cancelSetup(job: begun.job)
            self.begun = nil
            refuse(why)
            return
        }
        busy = true
        defer { busy = false }
        let reply = Seal.newKey()
        let sealed: [String: String]
        do {
            sealed = try Seal.seal(
                to: begun.key,
                aad: Seal.xosetupPolicySigninAAD(job: begun.job, address: begun.address),
                payload: [
                    "v": 1,
                    "xo": ["email": email.trimmingCharacters(in: .whitespacesAndNewlines), "password": password],
                    "reply": reply.publicKey,
                    "purpose": "policy",
                ]
            )
        } catch {
            refuse(error.localizedDescription)
            return
        }
        pendingSave = chosen.flatMap { entryToKeep($0) }
        password = ""
        toCompare = nil
        let joined = "\(sealed["epk"] ?? "").\(sealed["iv"] ?? "").\(sealed["ct"] ?? "")"
        do {
            let answer = try await fleet.runSetup(job: begun.job, sealed: joined)
            guard answer.ok != false else {
                refuse(answer.text ?? "\(begun.hostId) did not take the sign-in.")
                return
            }
            policyJob = PolicyJob(key: begun.key, address: begun.address, reply: reply, canEdge: begun.can.contains("edge"),
                                  anyWayOut: begun.can.contains("egress-any"), edgeDisk: begun.can.contains("edge-disk"),
                                  canImage: begun.can.contains("image"), canImages: begun.can.contains("images"),
                                  canGroups: begun.can.contains("groups"),
                                  canHolder: begun.can.contains("holder"),
                                  canHolderAsk: begun.can.contains("holder-ask"),
                                  canEdgeBlock: begun.can.contains("edge-block"),
                                  canEdgeHa: begun.can.contains("edge-ha"),
                                  canLabs: begun.can.contains("labs"),
                                  canLabsEach: begun.can.contains("labs-each"),
                                  canImageManage: begun.can.contains("image-manage"),
                                  canMachineGrants: begun.can.contains("machine-grants"),
                                  canBoxUsers: begun.can.contains("box-users"),
                                  canImageChannel: begun.can.contains("image-channel"))
            hostId = begun.hostId
            progress = answer.xosetup
            job = begun.job
            self.begun = nil
        } catch {
            // The send may have arrived. Then the machine reads the pool and
            // waits for a choice nobody can make, and lets go after ten
            // minutes having changed nothing; a new Begin cancels it sooner.
            refuse(error.localizedDescription)
        }
    }

    /// The sign-in for a reconnect: the same seal to the same job key as a
    /// policy change's, under a binding of its own that a machine too old to
    /// know reconnect cannot open (Seal.xosetupReconnectSigninAAD), saying
    /// `purpose: reconnect` inside it, where the coordinator cannot change
    /// it, beside the key what it did comes back to. That key is made here
    /// and held in this screen's memory alone, as a policy change's is:
    /// nothing comes back to it once the screen is gone.
    @MainActor
    private func sendForReconnect(_ begun: Begun) async {
        // Asked again here, where the seal is, so no path reaches it without.
        if let why = XOReconnect.refusal(can: begun.can, machine: begun.hostId) {
            _ = try? await fleet.cancelSetup(job: begun.job)
            self.begun = nil
            refuse(why)
            return
        }
        if forStorage, let why = XOReconnect.storageRefusal(can: begun.can, machine: begun.hostId) {
            _ = try? await fleet.cancelSetup(job: begun.job)
            self.begun = nil
            refuse(why)
            return
        }
        busy = true
        defer { busy = false }
        let reply = Seal.newKey()
        let sealed: [String: String]
        do {
            sealed = try Seal.seal(
                to: begun.key,
                aad: Seal.xosetupReconnectSigninAAD(job: begun.job, address: begun.address),
                payload: [
                    "v": 1,
                    "xo": ["email": email.trimmingCharacters(in: .whitespacesAndNewlines), "password": password],
                    "reply": reply.publicKey,
                    "purpose": "reconnect",
                ]
            )
        } catch {
            refuse(error.localizedDescription)
            return
        }
        pendingSave = chosen.flatMap { entryToKeep($0) }
        password = ""
        toCompare = nil
        let joined = "\(sealed["epk"] ?? "").\(sealed["iv"] ?? "").\(sealed["ct"] ?? "")"
        do {
            let answer = try await fleet.runSetup(job: begun.job, sealed: joined)
            guard answer.ok != false else {
                refuse(answer.text ?? "\(begun.hostId) did not take the sign-in.")
                return
            }
            reconnectJob = ReconnectJob(address: begun.address, reply: reply)
            reconnectCanStorage = begun.can.contains("reconnect-storage")
            hostId = begun.hostId
            progress = answer.xosetup
            job = begun.job
            self.begun = nil
            // ON THE LOCK SCREEN FROM HERE: a push's Reconnect is often
            // tapped from it, and the waiting for the pools takes minutes.
            XOSetupActivities.start(fleet: fleet, job: begun.job, hostId: begun.hostId, address: begun.address,
                                    progress: answer.xosetup, purpose: "reconnect")
        } catch {
            // The send may have arrived; then the machine reconnects anyway,
            // and the pool's page and the fleet's own push say how it went.
            refuse(error.localizedDescription)
        }
    }

    /// What the fleet said about a reconnect. What it did is opened the first
    /// time it is there and kept on screen; the key goes the moment the job
    /// is over, whichever way it ended.
    @MainActor
    private func applyReconnectState(_ state: Fleet.SetupState, job: String) {
        if outcome == nil, let sealed = state.result, let reconnectJob {
            if let opened = XOReconnect.open(sealed, job: job, address: reconnectJob.address, key: reconnectJob.reply) {
                withAnimation(Design.Motion.change) { outcome = opened }
                outcomeUnopened = false
            } else {
                outcomeUnopened = true
            }
        }
        if let now = state.state, !XOSetupWords.isLive(now) { reconnectJob = nil }
    }

    /// What the fleet said about a policy job. The inventory is opened the
    /// first time it is seen and never again, so a poll does not put back a
    /// choice the person is halfway through; and the keys go the moment the
    /// job is over, whichever way it ended.
    @MainActor
    private func applyPolicyState(_ state: Fleet.SetupState, job: String) async {
        if state.state == "choosing", inventory == nil, let sealed = state.inventory, let policyJob {
            if let opened = XOPolicy.open(sealed, job: job, address: policyJob.address, key: policyJob.reply) {
                withAnimation(Design.Motion.change) {
                    inventory = opened
                    choice = XOPolicy.Choice.initial(for: opened, anyWayOut: policyJob.anyWayOut)
                    choice.edgeDiskChoice = policyJob.edgeDisk
                    choice.imageChoice = policyJob.canImage
                    choice.imagesChoice = policyJob.canImages && opened.imageKinds != nil
                    choice.groupsChoice = policyJob.canGroups && opened.groups != nil
                    choice.holderChoice = policyJob.canHolder && opened.holders != nil
                    choice.holderAskChoice = choice.holderChoice && policyJob.canHolderAsk
                    choice.edgeBlockChoice = policyJob.canEdgeBlock
                    choice.edgeHaChoice = policyJob.canEdgeHa
                    choice.labsChoice = policyJob.canLabs && opened.labMax != nil
                    choice.labsEachChoice = choice.labsChoice && policyJob.canLabsEach
                    choice.imageManageChoice = choice.imagesChoice && policyJob.canImageManage
                    choice.grantsChoice = policyJob.canMachineGrants
                    choice.imageChannelChoice = choice.imagesChoice && policyJob.canImageChannel
                    // Where they were left: the answers this phone kept for
                    // the pool, or the image's own.
                    if let kept = XOSetupHandoff.machineGrants(address: policyJob.address) {
                        choice.machineUpdates = kept.upgrades
                        choice.machineReboot = kept.reboot
                    }
                    // OPENED TO MAKE THE POOL'S OWN MACHINE AGAIN, from its
                    // page under Machines: on from the start, exactly where
                    // the switch is drawn, so a pool with none, or a machine
                    // that cannot make one ask, opens as any policy change.
                    if makeHolderAgain, choice.holderAskChoice, opened.holder(on: choice.egress) != nil { choice.holderAgain = true }
                }
                // AND SENT, WITHOUT THE FORM, when that is what the person
                // came for and the switch could go on: the tap on the
                // machine's page and the sign-in were the asking, and nothing
                // else in the choice differs from what the pool has. Otherwise
                // the form, with one line on why nothing went by itself.
                if makeHolderAgain {
                    if choice.holderAgain, choice.problem(in: opened) == nil, let mine = opened.holder(on: choice.egress) {
                        straightName = mine.name
                        straightWayOut = opened.networks.first { $0.id == choice.egress }?.name ?? "its network"
                        straightThrough = true
                        await applyPolicy(opened, job: job)
                    } else {
                        result = straightRefusal(opened)
                        failed = false
                    }
                } else if fixEdge {
                    // THE SAME FOR A ROUTER SHORT OF MEMORY, from the pool's
                    // page: the choice is the pool as it stands, and the
                    // machine rebuilds a short router on any Apply. Sent only
                    // with a router on the uplink, its switch on, and nothing
                    // the machine would refuse; otherwise the form, with why.
                    if choice.edge, choice.problem(in: opened) == nil, opened.edge(on: choice.egress) != nil {
                        straightThrough = true
                        await applyPolicy(opened, job: job)
                    } else {
                        result = straightRefusal(opened)
                        failed = false
                    }
                }
            } else {
                // NOT SHOWN, AND LET GO: a pool this phone cannot read is not
                // one it can choose for, and the machine is holding a signed-in
                // session open waiting.
                refuse("Could not read the pool. Nothing was changed; try again.")
                _ = try? await fleet.cancelSetup(job: job)
                cancelRequested = true
            }
        }
        // EACH BOX'S OWN TOKEN, filed in the fleet for that box alone, and
        // the shared item dropped once the machine says every box has its
        // own: read while the job's key is still held, before it goes below.
        if state.state == "done", let sealed = state.boxHandoff, let policyJob,
           let said = await XOSetupHandoff.keepBoxUsers(sealed, job: job, address: policyJob.address, key: policyJob.reply, settings: settings) {
            result = said
        }
        // THE ROUTERS' KEY, kept with the pool's token and in the fleet, so
        // the machines holding the pool read the routers from now on.
        if state.state == "done", let sealed = state.watch, let policyJob,
           XOSetupHandoff.keepEdgeKey(sealed, job: job, address: policyJob.address, key: policyJob.reply) {
            _ = await XOSetupHandoff.keepInFleet(settings: settings, address: policyJob.address)
        }
        // WHAT ITS MACHINES MAY DO, kept with the pool's token and in the
        // fleet once the job is done, so every machine made from the pool's
        // record from now on is born with it.
        if state.state == "done", let sentGrants, let policyJob,
           XOSetupHandoff.keepMachineGrants(address: policyJob.address, upgrades: sentGrants.upgrades, reboot: sentGrants.reboot) {
            self.sentGrants = nil
            _ = await XOSetupHandoff.keepInFleet(settings: settings, address: policyJob.address)
        }
        if let now = state.state, !XOSetupWords.isLive(now), now != "choosing" {
            policyJob = nil
            inventory = nil
        }
    }

    /// The person's choice, sealed to the job's key under the policy binding
    /// and sent. A choice the machine refuses leaves the job waiting, and its
    /// sentence is shown under the form, which stays.
    @MainActor
    private func applyPolicy(_ inv: XOPolicy.Inventory, job: String) async {
        guard let policyJob, choice.problem(in: inv) == nil else { return }
        busy = true
        defer { busy = false }
        result = ""
        failed = false
        // THE SECRET THE NEW MACHINE ASKS TO JOIN WITH, made and kept here
        // before it is sent (HolderJoin). Nil when nothing is made, or the
        // Keychain would not keep it, and then the machine joins with its pin.
        let secret = choice.makesHolder(in: inv) ? HolderJoin.newSecret(for: policyJob.address) : nil
        // THE BOXES APPROVED FOR THIS POOL, each to be given a user of its
        // own, and whether the shared item may now be withdrawn: read from
        // the vault and the fleet's machines, only for a machine that reads
        // them. Nothing read is nothing named (XOPolicy.poolPlan).
        var plan: (boxes: [String], withdraw: Bool) = ([], false)
        if policyJob.canBoxUsers { plan = await XOPolicy.poolPlan(settings: settings, fleet: fleet, address: policyJob.address) }
        let sealed: [String: String]
        do {
            sealed = try Seal.seal(
                to: policyJob.key,
                aad: Seal.xosetupPolicyAAD(job: job, address: policyJob.address),
                payload: choice.payload(in: inv, holderSecret: secret, boxes: plan.boxes, retireShared: plan.withdraw)
            )
        } catch {
            refuse(error.localizedDescription)
            return
        }
        let joined = "\(sealed["epk"] ?? "").\(sealed["iv"] ?? "").\(sealed["ct"] ?? "")"
        do {
            // Before the answer, which can already say done.
            sentGrants = nil
            if choice.grantsChoice { sentGrants = (upgrades: choice.machineUpdates, reboot: choice.machineReboot) }
            let answer = try await fleet.setupPolicy(job: job, sealed: joined)
            if answer.ok == false { sentGrants = nil }
            if answer.ok != false {
                // ON THE LOCK SCREEN FROM HERE, while it applies and builds,
                // at the step it is on: the last, `apply`, of however many
                // the machine said there are.
                let of = answer.xosetup?.of ?? progress?.of ?? 0
                let applying = XOSetupAttributes.ContentState(step: max(of - 1, 0), of: of, phase: "apply", state: "running", since: Date())
                XOSetupActivities.start(fleet: fleet, job: job, hostId: hostId, address: policyJob.address,
                                        progress: answer.xosetup, purpose: "policy", otherwise: applying)
            }
            if let state = answer.xosetup { await apply(state) }
            if answer.ok == false { refuse(answer.text ?? "\(hostId) did not take that choice.") }
            // Refused straight through: the form, with the refusal under it,
            // as any Apply the machine refused.
            if answer.ok == false { straightThrough = false }
        } catch {
            refuse(error.localizedDescription)
            straightThrough = false
        }
    }

    /// Ask where the job is every few seconds while this screen is open and
    /// the job is live. `.task(id: job)` cancels this when the screen goes or
    /// the job changes, and Task.sleep throws on cancellation, so the loop
    /// ends by itself, the way SessionView's does.
    @MainActor
    private func follow() async {
        guard let job else { return }
        while !Task.isCancelled, running {
            guard (try? await Task.sleep(for: .seconds(3))) != nil else { return }
            guard let reply = try? await fleet.setupStatus(job: job) else { continue }
            if let state = reply.xosetup {
                await apply(state)
            } else if reply.ok == false {
                // The coordinator no longer knows the job: it restarted, or a
                // day passed. Said as what it is, and the asking stops.
                let text = reply.text ?? "This job is no longer listed."
                await apply(Fleet.SetupState(job: job, state: "failed", text: text))
            }
        }
    }

    /// What the fleet said, applied to the screen and to the Lock Screen
    /// alike, so the two never disagree.
    @MainActor
    private func apply(_ state: Fleet.SetupState) async {
        progress = state
        guard let job else { return }
        notePath(state)
        if isReconnect {
            applyReconnectState(state, job: job)
            await XOSetupActivities.apply(job: job, progress: state)
            return
        }
        if isPolicy {
            await applyPolicyState(state, job: job)
            // The Lock Screen hears it too once there is an activity, which
            // is from Apply on. Not while choosing: a poll that left before
            // Apply and lands after it would end the activity as not live.
            if state.state != "choosing" { await XOSetupActivities.apply(job: job, progress: state) }
            return
        }
        let (outcome, inFleet) = await XOSetupHandoff.collectAndKeep(job: job, state: state, settings: settings)
        if let outcome { handedBack = outcome }
        if let inFleet { fleetNote = inFleet }
        if state.state == "failed" || state.state == "cancelled" { XOSetupHandoff.forget(job: job) }
        // The fleet closes a relay when its job ends; this phone lets go too,
        // and a job that finished needs no word about the relay closing.
        if let now = state.state, !XOSetupWords.isLive(now) {
            endRelay()
            if now == "done" { relayNote = "" }
        }
        await XOSetupActivities.apply(job: job, progress: state)
    }

    private func reset() {
        endRelay()
        relayNote = ""
        job = nil
        progress = nil
        begun = nil
        cancelRequested = false
        handedBack = nil
        policyJob = nil
        inventory = nil
        choice = XOPolicy.Choice()
        straightThrough = false
        straightName = nil
        reconnectJob = nil
        outcome = nil
        outcomeUnopened = false
        toCompare = nil
        // A kept password comes back for the next try; a typed one does not.
        password = remembered?.login?.password ?? ""
        pendingSave = nil
        keepNote = ""
        result = ""
        failed = false
    }

    private func refuse(_ text: String) {
        // Nothing waits to be kept for a send that did not go.
        pendingSave = nil
        result = text
        failed = true
    }

}

/// What a certificate's problems and dates read as, in the same words on
/// Android (CertificateWords in HypervisorSheet.kt): the problems from
/// `narrowCertificate` in src/fleet/coordinator/core.js, one sentence each.
enum CertificateWords {
    static func problems(_ c: Fleet.Probe.Certificate?, address: String) -> [String] {
        guard let c else { return ["This machine could not read the certificate’s details."] }
        let lines = (c.problems ?? []).compactMap { key -> String? in
            switch key {
            case "self-signed": return "Self-signed: nothing but the server itself vouches for it."
            case "untrusted-issuer": return "Signed by an authority this machine does not trust."
            case "expired": return "Expired on \(date(c.notAfter) ?? "a date this machine did not say")."
            case "not-yet-valid": return "Not valid until \(date(c.notBefore) ?? "a date this machine did not say")."
            case "name-mismatch": return "Issued for a different name than \(address)."
            default: return nil
            }
        }
        // Not trusted and nothing named: the machine could not say why.
        return lines.isEmpty ? ["Not trusted by that machine, which did not say why."] : lines
    }

    static func validity(_ c: Fleet.Probe.Certificate) -> String? {
        switch (date(c.notBefore), date(c.notAfter)) {
        case let (from?, until?): return "\(from) to \(until)"
        case (nil, let until?): return "until \(until)"
        case (let from?, nil): return "from \(from)"
        default: return nil
        }
    }

    /// A medium date, from the ISO 8601 the coordinator writes (with
    /// milliseconds, which the plain formatter refuses), or nil.
    static func date(_ iso: String?) -> String? {
        guard let iso else { return nil }
        let precise = ISO8601DateFormatter()
        precise.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let when = precise.date(from: iso) ?? ISO8601DateFormatter().date(from: iso) else { return nil }
        return when.formatted(date: .abbreviated, time: .omitted)
    }
}

extension View {
    /// The forward step's style while it is the step, and quiet once a
    /// later step is on the page: one filled button at a time. For the
    /// setups that ask for an address and then a machine (this one, Xen
    /// Orchestra's install, the watchdog, Proxmox VE through a machine),
    /// where Find stays on the page after the next step has arrived.
    @ViewBuilder func stepStyle(primary: Bool) -> some View {
        if primary {
            buttonStyle(.fleetPrimary)
        } else {
            buttonStyle(.fleetQuiet)
        }
    }
}
