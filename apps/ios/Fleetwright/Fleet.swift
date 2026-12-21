import Foundation
import Security

/// Talking to the coordinator.
///
/// Deliberately URLSession and Codable, with no package dependencies. The whole
/// API is a handful of endpoints returning flat JSON — §7 designed it that way
/// so a Shortcut could call it — and a dependency here would be carried for the
/// life of the app to save very little.
struct Fleet {
    let settings: Settings
    /// Where a command goes when the fleet cannot be reached. Optional so a
    /// Fleet built for a one-off read carries no queue at all.
    var outbox: Outbox?

    struct Session: Codable, Identifiable, Hashable {
        let name: String
        let title: String?
        let status: String
        let hostId: String?
        let rcUrl: String?
        let uuid: String?
        /// Where the work is happening. Optional because an older sidecar does
        /// not send it — every field added this round degrades to absent
        /// rather than to an error.
        let cwd: String?
        /// When it started, as a timestamp in milliseconds. A DURATION would
        /// be stale the moment it was serialised; the arithmetic belongs here,
        /// where the clock is live.
        let startedAt: Double?
        /// Whose Claude account it runs on: an email, or "shared".
        let account: String?
        /// When this session's pane last changed, as epoch milliseconds.
        ///
        /// A timestamp rather than a duration: the phone doing the arithmetic
        /// is the only place it stays right while a screen is open — the same
        /// reason `startedAt` travels this way.
        ///
        /// Nil for a session that is not running, and for one showing a
        /// prompt: that pane is still because somebody has to answer it, which
        /// is the opposite of idle.
        let idleSince: Double?
        /// Is the pane showing the session's own prompt — finished, or between
        /// things, and waiting for input?
        ///
        /// THE DIFFERENCE A TIMER CANNOT SEE. A finished session and a wedged
        /// one both stop changing, and this app rendered both as "quiet for
        /// 3h" — true of each, useful about neither, when which one it is is
        /// the whole question somebody opens the app to ask.
        let atRest: Bool?
        /// What it is asking, when it is asking. Present only while a prompt
        /// is on screen — and the id is what makes answering it later safe.
        let prompt: Prompt?
        /// How full its window is: the tokens in context at the last
        /// assistant turn, and the model that answered, as the host read them
        /// off the transcript. No size and no percentage — the transcript
        /// does not say how big the window is, and a table of models here
        /// would be wrong the week one changed. Nil is CANNOT TELL: not
        /// running, no turn yet, an older host. Drawn as nothing, never as
        /// empty.
        let context: Context?
        /// Since when it has been blocked on a person, as epoch milliseconds
        /// on the host's clock, or nil when it is not.
        ///
        /// THE "SINCE WHEN" THE STATE SENTENCE NEVER HAD. "Waiting for you"
        /// said the same thing about a dialog that went up a moment ago and
        /// one that has sat there since last night, and those are different
        /// errands. A floor rather than a stopwatch: where only the pane
        /// showed it, the host stamps the first look that saw it.
        ///
        /// Set even when the host could not read the question, so a session
        /// waiting on something with no `prompt` still reads as waiting.
        let awaitingSince: Double?
        /// How this run has spent its time — working, waiting on a person,
        /// at its own prompt — from the session's own hooks. Closed totals
        /// and when the open stretch began; the phone adds the open part, for
        /// the same reason `startedAt` is a timestamp. Nil is CANNOT TELL: an
        /// image older than the hooks, a run that has said nothing yet.
        let phases: Phases?
        /// What the conversation has cost, as Claude Code itself counted it.
        /// The host reads the figure Claude Code writes into its transcript
        /// and never prices anything; neither does this app. Nil is CANNOT
        /// TELL and is drawn as nothing, never as $0.00.
        let spent: Spent?
        /// THE ARCHIVE (#346): the private repository it is pushed to before
        /// it stops, and what happened the last time it was. All nil on a
        /// session with no archive and from a host older than archiving, and
        /// nothing is drawn then: no archive is not "not archived".
        let archive: String?
        let archiveBranch: String?
        let archiveAt: Double?
        let archiveOk: Bool?
        let archiveText: String?
        /// THE MEMBER IT WAS STARTED AS, by the name it had at the start
        /// (docs/members.md). Nil for a session somebody started as
        /// themselves and from a host older than protocol 19, and then
        /// nothing is drawn.
        let memberName: String?
        /// THE TASK IT IS WORK ON, by id, and the branch its box told it
        /// (docs/tasks.md). Nil for a session nobody started on a task and
        /// from a host older than protocol 20, and then nothing is drawn: a
        /// session with no task is not "no task yet".
        let taskId: String?
        let taskBranch: String?
        /// WHICH ENGINE IT IS ON, of the ones its member names, and how its
        /// last turn ended (docs/engines.md): the list it was started with,
        /// in order, which one its pane is on now, each move from one to the
        /// next, oldest first, and the last turn's ending. All nil for a
        /// session whose machine named no engines, which is Claude Code as
        /// before, and then nothing is drawn. The words are in Engines.swift.
        let engines: [Engine]?
        let engineAt: Int?
        let engineLog: [EngineMove]?
        let turn: Turn?
        /// ITS PLACE AMONG SESSIONS THAT START SESSIONS (protocol 26,
        /// docs/session-trees.md): the tree it is in, how far below its
        /// person's own session it is, and the session that started it, as
        /// `<machine>/<name>`. All nil for a session in no tree and from a
        /// machine older than 26, and then nothing is drawn. `var`s with a
        /// default, so they are decoded like the rest and nothing that builds
        /// a session has to name them.
        var tree: String? = nil
        var treeDepth: Int? = nil
        var treeParent: String? = nil
        /// WHAT IT CAN REACH ON THE INTERNET, as it started (docs/egress.md):
        /// `allowlist`, `observe`, `open` or `none`, the same words as its
        /// machine's `egress`, written by the machine at every launch. Nil
        /// for a session from before a machine said, which is "Internet:
        /// unknown" and never what its machine says now (EgressWords). A
        /// `var` with a default, for the reason `tree` is one.
        var egress: String? = nil
        /// WHETHER YOU MAY SEND THIS SESSION A MESSAGE (`send`, protocol 34),
        /// as the fleet says it: true when its machine speaks 34 and the
        /// session is yours, or runs as a member you may start as. The
        /// fleet's own word, never the machine's. Nil from a fleet older
        /// than 34 and false for an admin looking at somebody else's: either
        /// way no message field is drawn (C-2).
        var maySend: Bool? = nil
        /// How many messages wait to be typed into it, as its machine counts
        /// them. Nil is CANNOT TELL (an older machine, or one that did not
        /// say) and is never drawn as zero.
        var queuedMessages: Int? = nil
        /// Whether a message sent with an interrupt would stop what it is
        /// doing, as its machine says: always for Claude Code, and for
        /// another engine only in a session image that listens for it. Nil
        /// is cannot tell, and then no interrupt is offered.
        var interruptible: Bool? = nil
        /// ITS CHECKPOINT COMMITS (protocol 35, docs/checkpoints.md): the
        /// branch its checkout is pushed to, how often, whether a public
        /// repository is allowed, the repository they go to once the machine
        /// has seen the checkout, and how the last try went. All nil for a
        /// session with none and from a machine older than 35, and then
        /// nothing is drawn: no checkpoints is not "none pushed". `var`s with
        /// a default, for the reason `tree` is one.
        var checkpointBranch: String? = nil
        var checkpointEvery: Int? = nil
        var checkpointPublic: Bool? = nil
        var checkpointRepo: String? = nil
        var checkpointAt: Double? = nil
        var checkpointOk: Bool? = nil
        var checkpointPushedAt: Double? = nil
        var checkpointCommit: String? = nil
        var checkpointText: String? = nil

        /// Every field optional, though a machine always sends the engine:
        /// a field the decoder insisted on would fail the whole list over
        /// one line on one page.
        struct Engine: Codable, Hashable {
            let engine: String?
            let model: String?
        }

        /// One move from an engine to the member's next. `reason` is why
        /// the first one stopped: `limit`, `auth` or `model`.
        struct EngineMove: Codable, Hashable {
            let at: Double?
            let from: String?
            let to: String?
            let reason: String?
        }

        /// How its last turn ended. `reason` is one of `done`, `limit`,
        /// `auth`, `model`, `refused`, `cut`, `cancelled` and `error`;
        /// `resetsAt` is when a limit lifts, in epoch milliseconds, when the
        /// engine said.
        struct Turn: Codable, Hashable {
            let engine: String?
            let reason: String?
            let detail: String?
            let model: String?
            let resetsAt: Double?
        }

        /// "as Debbie", for a session started as a member, or nil for one a
        /// person started as themselves. Drawn where the account would be:
        /// a member's session runs on the member's own sign-ins, and for an
        /// agent that account is an address nobody holds. Same words as Android.
        var asMember: String? {
            guard let memberName, !memberName.isEmpty else { return nil }
            return "as \(memberName)"
        }

        /// The archive line for the session's page, or nil when it has none.
        /// Before the first push it says so rather than implying one landed
        /// (C-5); after, it is the host's own sentence about the last push.
        /// Same words as Android, held equal by test/linked-repos-in-apps.test.js.
        var archiveLine: String? {
            guard let archive, !archive.isEmpty else { return nil }
            if archiveAt != nil, let text = archiveText, !text.isEmpty { return text }
            return "Saves to \(archive) when it stops. Not saved yet."
        }

        /// The checkpoint line for the session's page, or nil when it has
        /// none (Checkpoints.line). `now` is this phone's clock, in epoch
        /// milliseconds. Same words as Android, held equal by
        /// test/fixtures/parity/checkpoint-line.json.
        func checkpointLine(now: Double = Date().timeIntervalSince1970 * 1000) -> String? {
            Checkpoints.line(Checkpoints.Said(
                branch: checkpointBranch, every: checkpointEvery, allowPublic: checkpointPublic,
                repo: checkpointRepo, at: checkpointAt, ok: checkpointOk,
                pushedAt: checkpointPushedAt, commit: checkpointCommit, text: checkpointText
            ), now: now)
        }

        struct Prompt: Codable, Hashable {
            let id: String?
            let question: String?
            let options: [Option]?
            struct Option: Codable, Hashable, Identifiable {
                let index: Int
                let label: String
                var id: Int { index }
            }
        }

        struct Context: Codable, Hashable {
            let tokens: Int?
            let model: String?
        }

        /// Every field optional, though the host always sends all six: a
        /// field the decoder insisted on would fail the whole list reply over
        /// one line on one page.
        struct Phases: Codable, Hashable {
            let since: Double?
            let current: String?
            let currentSince: Double?
            let workingMs: Double?
            let awaitingMs: Double?
            let readyMs: Double?
        }

        /// The parts of Claude Code's figure this app draws. `complete` is
        /// false when it said some model had no known price, which makes the
        /// dollars a floor.
        struct Spent: Codable, Hashable {
            let usd: Double?
            let complete: Bool?
            let outputTokens: Int?
            let asOf: Double?
        }

        /// Blocked on a person: a question the host could read, or the host
        /// saying it is waiting on one it could not.
        var isWaitingOnYou: Bool { prompt != nil || awaitingSince != nil || status == "awaiting-input" }

        /// "12m": how long it has waited on a person, or nil under a minute
        /// and when it is not waiting. Coarse, like `age`, because the
        /// question is "a moment or an hour", and the figure is a floor.
        func waitedFor(now: Date = Date()) -> String? {
            guard let awaitingSince, awaitingSince > 0 else { return nil }
            let seconds = now.timeIntervalSince1970 - awaitingSince / 1000
            guard seconds >= 60 else { return nil }
            return Self.coarse(seconds)
        }

        /// "Worked 42m · waited on you 3m · at its prompt 1h 10m", or nil.
        ///
        /// WORKING VERSUS WAITING, which is the question the stillness clock
        /// cannot answer: forty minutes of work and two hours on a dialog
        /// look the same on a pane. A stretch under a minute is left out
        /// rather than drawn as noise, except the working one, which is the
        /// line's subject. And when the host began counting well after the
        /// session started (a restart of the box's hub), it says so instead
        /// of letting the missing hours read as none. Same words as Android,
        /// held equal by test/telemetry-in-apps.test.js.
        func timeLine(now: Date = Date()) -> String? {
            guard isRunning, let p = phases, let since = p.since, let current = p.current,
                  let currentSince = p.currentSince, var working = p.workingMs,
                  var waiting = p.awaitingMs, var ready = p.readyMs else { return nil }
            let nowMs = now.timeIntervalSince1970 * 1000
            let open = current == "ended" ? 0 : max(0, nowMs - currentSince)
            switch current {
            case "working": working += open
            case "awaiting": waiting += open
            case "ready": ready += open
            default: break
            }
            var parts = ["Worked \(Self.span(working))"]
            if waiting >= 60_000 { parts.append("waited on you \(Self.span(waiting))") }
            if ready >= 60_000 { parts.append("at its prompt \(Self.span(ready))") }
            if let startedAt, since - startedAt >= 300_000 { parts.append("since \(Self.span(nowMs - since)) ago") }
            return parts.joined(separator: " · ")
        }

        /// "$12.40 at API prices · 48k tokens out", or nil.
        ///
        /// "AT API PRICES" because that is what the figure is: Claude Code
        /// prices its own tokens at the API's list price, and on a Pro or Max
        /// sign-in that is not what anybody is billed. A bare dollar sign
        /// would read as a bill. "At least" when Claude Code said it could
        /// not price everything, and "as of" when a running session's figure
        /// is from its last pause — it is written when a turn ends, not
        /// during one. Same words as Android.
        func spentLine(now: Date = Date()) -> String? {
            guard let spent else { return nil }
            var parts: [String] = []
            if let usd = spent.usd, usd >= 0 {
                parts.append("\(spent.complete == true ? "" : "at least ")$\(String(format: "%.2f", usd)) at API prices")
            }
            if let out = spent.outputTokens, out >= 0 {
                parts.append("\(Self.compactTokens(out))\(out < 1000 ? "" : " tokens") out")
            }
            guard !parts.isEmpty else { return nil }
            if isRunning, let asOf = spent.asOf, asOf > 0 {
                let age = now.timeIntervalSince1970 - asOf / 1000
                if age >= 300 { parts.append("as of \(Self.coarse(age)) ago") }
            }
            return parts.joined(separator: " · ")
        }

        /// 42 minutes → "42m", 70 → "1h 10m", 120 → "2h". Finer than `age`,
        /// because "worked 1h" for seventy minutes hides most of an hour.
        static func span(_ ms: Double) -> String {
            let minutes = Int(ms / 60_000)
            if minutes < 1 { return "under 1m" }
            if minutes < 60 { return "\(minutes)m" }
            let rest = minutes % 60
            return rest == 0 ? "\(minutes / 60)h" : "\(minutes / 60)h \(rest)m"
        }

        /// The same coarse units as `age`: "9m", "3h", "2d".
        static func coarse(_ seconds: Double) -> String {
            seconds < 3600 ? "\(Int(seconds / 60))m"
                : seconds < 86_400 ? "\(Int(seconds / 3600))h"
                : "\(Int(seconds / 86_400))d"
        }

        /// "248k in context", or nil when the host did not say. Same words
        /// as Android, held equal by test/context-and-usage-in-apps.test.js.
        var contextLine: String? {
            guard isRunning, let tokens = context?.tokens, tokens >= 0 else { return nil }
            return "\(Self.compactTokens(tokens)) in context"
        }

        /// 412 → "412 tokens", 248_717 → "248k", 1_200_000 → "1.2M". Coarse
        /// on purpose: the question is "how full", never the exact count.
        static func compactTokens(_ tokens: Int) -> String {
            if tokens < 1000 { return "\(tokens) tokens" }
            if tokens < 1_000_000 { return "\(tokens / 1000)k" }
            return String(format: "%.1fM", Double(tokens) / 1_000_000)
        }

        var id: String { "\(hostId ?? "?")/\(name)" }
        /// What to show. The name is the identity; the title is for people.
        var label: String { (title?.isEmpty == false ? title! : name) }
        var isRunning: Bool { status == "running" }
        var isResumable: Bool { uuid?.isEmpty == false }

        /// The last path component, which is what a person recognises. The
        /// full path is long, and the part that identifies a checkout is at
        /// the end of it.
        var workspace: String? {
            guard let cwd, !cwd.isEmpty else { return nil }
            return URL(fileURLWithPath: cwd).lastPathComponent
        }

        /// How long it has been quiet, once that is long enough to mean
        /// something.
        ///
        /// "Running" was doing two jobs: a session mid-build and one that has
        /// not moved since Tuesday looked identical, in the same font, and the
        /// difference is the entire question somebody opens this app to ask.
        ///
        /// NOTHING UNDER FIVE MINUTES. A pane pauses constantly — waiting on a
        /// network call, thinking, between tool calls — and a counter that
        /// resets every few seconds is noise that trains people to ignore the
        /// field. This is meant to answer "has it been stuck for an hour",
        /// which is the anxiety in docs/psychology.md, not "is it typing".
        var quietFor: String? {
            guard let howLong = idleFor else { return nil }
            // TWO SENTENCES, BECAUSE THEY ARE TWO SITUATIONS. A session at its
            // own prompt finished, or is between things, and needs nothing —
            // saying "quiet" about it invites a person to worry at the most
            // common state in the fleet. A pane stopped mid-work with no
            // prompt on it is the one worth a second look.
            return atRest == true ? "ready · idle \(howLong)" : "quiet for \(howLong)"
        }

        /// How long the pane has been still, as "9m" / "3h" / "2d", or nil
        /// under five minutes and whenever the question does not apply — a
        /// stopped session, or one showing a prompt, whose pane is still
        /// because somebody has to answer it.
        var idleFor: String? {
            guard isRunning, prompt == nil, let idleSince, idleSince > 0 else { return nil }
            let seconds = Date().timeIntervalSince1970 - idleSince / 1000
            guard seconds >= 300 else { return nil }
            return seconds < 3600 ? "\(Int(seconds / 60))m"
                : seconds < 86_400 ? "\(Int(seconds / 3600))h"
                : "\(Int(seconds / 86_400))d"
        }

        /// The one sentence about what this session is doing, owned here and
        /// nowhere else.
        ///
        /// THE STATE VOCABULARY, IN EXACTLY ONE PLACE. The registry has three
        /// storage states, the watcher has a timestamp and a flag, and a
        /// badge, a row, a notification and a page each rendering their own
        /// reading of those would drift apart on the first change. This is
        /// the reading; the session page sets it in the title size, and any
        /// other surface that wants the words takes them from here.
        ///
        /// Every sentence is a fact the frame carries, and nothing here is
        /// promoted to a claim the frame does not make: a pane at its own
        /// prompt is "at its prompt", not "finished", because a session
        /// between two steps looks exactly the same; a quiet pane with no
        /// prompt is "quiet", not "stuck", for the same reason. `ended` is
        /// the one word the host itself uses for a session that concluded.
        var stateSentence: String {
            // HOW LONG, once it is long enough to say: the difference between
            // a question to answer now and a person who is not coming.
            if isWaitingOnYou { return waitedFor().map { "Waiting for you · \($0)" } ?? "Waiting for you" }
            if isRunning {
                if atRest == true { return idleFor.map { "At its prompt · idle \($0)" } ?? "At its prompt" }
                if let idle = idleFor { return "Quiet for \(idle)" }
                return "Working"
            }
            // "ENDED", NOT "FINISHED". A session that crashed ends with the
            // same status as one that did its job, and "Finished" picked the
            // kinder reading of a fact this app cannot tell apart (C-5).
            // Output says which it was.
            if status == "ended" { return "Ended" }
            if status == "stopped" { return isResumable ? "Stopped · can be resumed" : "Stopped" }
            return status
        }

        /// Worth counting as "a session somebody might want to look at". A
        /// finished one is not.
        var looksStalled: Bool { quietFor != nil && atRest != true }

        /// "3h" — coarse on purpose. The exact age of a session is never the
        /// question; "since this morning" or "still going after two days" is.
        var age: String? {
            guard let startedAt, startedAt > 0 else { return nil }
            let seconds = Date().timeIntervalSince1970 - startedAt / 1000
            guard seconds > 60 else { return "just now" }
            if seconds < 3600 { return "\(Int(seconds / 60))m" }
            if seconds < 86_400 { return "\(Int(seconds / 3600))h" }
            return "\(Int(seconds / 86_400))d"
        }
    }

    /// What a stored credential can do, straight from the provider.
    struct Check: Codable, Hashable {
        let ok: Bool?
        let account: String?
        /// Scope names it HAS. Nil where the provider will not say — which is
        /// a different fact from an empty list, and rendering it as "none"
        /// would be a lie about Cloudflare in particular.
        let granted: [String]?
        /// Scope names this project asks for.
        let wants: [String]?
        /// Asked for and not granted. Nil means "cannot tell".
        let missing: [String]?
        let message: String?
        /// The machine that checked, when the coordinator asked every box
        /// and answered from one that holds the token.
        let hostId: String?
    }

    struct Reply: Codable {
        let ok: Bool?
        /// WHAT THE HOST SAID, WHICH MAY BE WHITESPACE — see `String.isBlank`.
        /// Every screen that quotes this asks whether there is anything here,
        /// and `isEmpty` is not that question.
        let text: String?
        let sessions: [Session]?
        var check: Check?
        /// The machines a box made, from `logs` with `service: "boot"` and no
        /// machine named (src/fleet/host/pve-console.js). Nil from anything else.
        var boot: Boot?
        /// What could be connected and what is, when the reply is about
        /// credentials. Never a token — the host does not send one and there
        /// is no field here that could hold one.
        var connections: Connections?
        /// A directory listing, as DATA. The rendered text is for a person;
        /// parsing it back out of the prose is how an app breaks the first time
        /// the wording changes — the same argument that put the authorization
        /// URL in a field rather than in a message.
        var entries: [Entry]?
        /// What a session could be started ON, as DATA and with the host each
        /// one lives on. Same reasoning as `entries`: a picker built by parsing
        /// the rendered text would be a picker built from column padding.
        var profiles: [Profile]?
        /// The named secrets a session could be GRANTED, as DATA and by name
        /// only, with the host each one lives on. Same reasoning as `profiles`:
        /// a picker built by parsing prose breaks on a reword, and the value is
        /// never here to begin with.
        var secrets: [Secret]?
        /// Which releases this box installs. A field rather than a sentence for
        /// the same reason as everything above it: a picker that had to find
        /// the word "rolling" in the prose would break on a rewording.
        var channel: String?
        /// The box's environment is forcing the channel, so the control is
        /// shown as an answer and not as a choice. Said up front rather than
        /// discovered by a refusal.
        var channelPinned: Bool?
        /// Which image new sessions run in, after this reply. A field for the
        /// same reason as the channel above it, and the segmented control is
        /// rendered straight from it rather than from the next health frame —
        /// which is fifteen seconds away, on the one screen where the person is
        /// looking directly at the thing they just changed.
        var sandbox: HostHealth.Sandbox?
        /// The labels set from an app, after this reply. Not the whole list: a
        /// label the machine derives is not this verb's to report, and merging
        /// the two here would let a reply put `arm64` into the removable set.
        var setLabels: [String]?
        /// The engines and the API providers the machine's own setting turns
        /// off, after a `boxengines` reply (protocol 25), for the switch on
        /// the machine page to stay where it was moved. Nil on every other.
        var enginesOff: [String]?
        var apiProvidersOff: [String]?
        /// And what sessions started by sessions run on there (protocol 26):
        /// `""` not set on the machine, a line when set. Nil on every other
        /// reply, and from a machine that cannot read its own setting, whose
        /// `text` then says so.
        var spawnEngines: String?
        /// What a check found, as DATA. The host computes `{ app, system }`
        /// precisely so a row can render a state instead of parsing a sentence
        /// — and this reply carried it while both apps rendered the sentence
        /// into a text box and left the row showing a fifteen-minute-old cache.
        var waiting: HostHealth.Waiting?
        /// THE PLAN AS IT IS NOW, beside a refusal to upgrade held-back
        /// packages because what apt would do is no longer what the person
        /// was shown. The page asks again with this one. Nil on every other
        /// reply.
        var heldPlan: HostHealth.HeldPlan?
        /// What a reboot would cost, so the screen asks for as much as the loss
        /// is worth: a fingerprint when nothing is running, the box's pin when
        /// something is.
        var reboot: RebootCost?
        /// The sign-in page a machine started `claude setup-token` on.
        var url: String?
        /// The token that machine made, sealed to a key only this phone holds.
        /// Ciphertext: the coordinator relays it and cannot read it.
        var sealed: [String: String]?
        /// Which machine answered, when the coordinator placed the request on
        /// one and the screen has to carry on with that same machine: every
        /// phase of a hypervisor setup after `begin`.
        var hostId: String?
        /// What every permanent machine found at a Xen Orchestra address
        /// (`xoprobe`), one entry per machine, so the screen offers only the
        /// ones that reached it.
        var probes: [Probe]?
        /// When no machine reached the address: one that can reach it through
        /// this phone instead, named by the fleet only when one can (C-2).
        var relay: RelayOffer?
        /// Where a hypervisor setup has got to, or what `begin` handed back.
        var xosetup: SetupState?
        /// The coordinator's `error.code` on a refusal, as DATA, for the same
        /// reason as everything above: a screen that decided from the sentence
        /// would decide from this week's wording.
        var error: Refusal?
        /// The approval a start is waiting on, when the fleet refused it for
        /// want of one (`needs_approval`, docs/budgets.md). Nil on every
        /// other reply, on a start refused outright at a budget
        /// (`over_budget`), and from a fleet older than approvals.
        var approval: Approval?
        /// Where an engine's sign-in stands on the machine that answered
        /// (`enginesignin`, docs/engines.md): `waiting`, `signed_in`,
        /// `expired` and the rest. In the clear and unsigned, so it decides
        /// which sentence is drawn and nothing a person relies on: the code,
        /// its page and who is signed in come out of `sealed`, checked
        /// (EngineSignin.verified). Nil on every other reply.
        var state: Said?
        /// The engine's own sentence for a sign-in that failed, as it arrives
        /// beside the seal. NOT DRAWN: a fleet that lies can write a code of
        /// its own here, so the sign-in block reads the reason from inside
        /// the checked answer or says none (EngineSignin.shown). Nil otherwise.
        var detail: Said?
        /// How many minutes a code that is out still lasts, as it arrives
        /// beside the seal. Not drawn, for the same reason: the minutes are
        /// worked out from the checked answer. Nil otherwise.
        var expiresInMinutes: Count?

        /// A word or a sentence of a reply, read as text or not at all.
        ///
        /// NEVER A REASON A REPLY DOES NOT DECODE. `state` is a short name
        /// that other answers may come to carry in another shape, and a
        /// reply that failed to decode over a field it does not need would
        /// lose the text that it does (as `Refusal` below is read).
        struct Said: Codable, Hashable {
            let text: String?

            init(from decoder: Decoder) throws {
                text = try? decoder.singleValueContainer().decode(String.self)
            }
        }

        /// A whole number of a reply, read as one or not at all, for the
        /// reason `Said` is.
        struct Count: Codable, Hashable {
            let value: Int?

            init(from decoder: Decoder) throws {
                value = try? decoder.singleValueContainer().decode(Int.self)
            }
        }

        struct Refusal: Codable, Hashable {
            let code: String?
            /// Which `host_unavailable` it is (scheduler.js, core.js):
            /// `offline`, `not_yours`, `enrolled_by_other`, `pools_own`,
            /// `temporary_other` or `no_credentials`. Nil on every other code
            /// and from a coordinator too old to say, which titles the
            /// refusal by its code alone.
            let why: String?

            /// AN OBJECT ON THE FLEET'S OWN REFUSALS, `{ code, why }`, and a
            /// bare sentence on a few older routes, which carry no code. Read
            /// either way, because a reply that failed to decode over the
            /// shape of a field it does not need would lose the text that it
            /// does.
            init(from decoder: Decoder) throws {
                let keyed = try? decoder.container(keyedBy: CodingKeys.self)
                code = (try? keyed?.decodeIfPresent(String.self, forKey: .code)) ?? nil
                why = (try? keyed?.decodeIfPresent(String.self, forKey: .why)) ?? nil
            }

            /// The title over this refusal, from its code and why
            /// (ReasonWords.refusal): the row's word, with the coordinator's
            /// sentence under Details. The same words as Android.
            var title: String { ReasonWords.refusal(code: code, why: why) }
        }

        /// The title over a refusal: its code's word, or `Refused` for a reply
        /// that carried no code (ReasonWords.refused). On the Sessions status
        /// card and over a notification; the sentence is the card's Details
        /// and the notification's body.
        var refusalTitle: String { error?.title ?? ReasonWords.refused }

        /// The title over a start the fleet refused. Two refusals are a setting
        /// on the machine and not a fault in the asking, and asking again
        /// changes neither: `unsandboxed`, a machine that does not contain a
        /// session and so runs them only for its admins (G8), and `host_outdated`, one
        /// too old to carry what was asked. Those are titled as the reason, and
        /// the coordinator's sentence beneath says which setting; anything else
        /// is titled by its code (`refusalTitle`), which was one sentence for
        /// every refusal before the codes had words.
        var refusedStartTitle: String {
            switch error?.code {
            case "unsandboxed": return "Not started: only admins run sessions there"
            case "host_outdated": return "Not started: the machine needs an update"
            default: return refusalTitle
            }
        }

        struct RelayOffer: Codable, Hashable {
            let hostId: String
        }

        struct RebootCost: Codable, Hashable {
            let sessions: Int
            let pinRequired: Bool
            let hostname: String
        }
    }

    /// A task profile: a file on ONE host whose content becomes a new session's
    /// first message.
    ///
    /// THE CONTENT IS NOT HERE AND NEVER WILL BE. The protocol carries a name;
    /// the words live on the box and get there by somebody with a shell on it.
    /// A phone that could supply them would be writing the instructions of an
    /// agent running as root in a container — see docs/task-at-start.md.
    struct Profile: Codable, Hashable, Identifiable {
        let name: String
        /// The first line of the file, for a list. Not the task — the task is
        /// the whole file, which stays on the host.
        var summary: String = ""
        var chars: Int = 0
        /// Which machine has it. Load-bearing rather than decorative: `start`
        /// on a host that does not have this profile is refused, so a picker
        /// that lost the attribution would send people at the wrong box.
        var hostId: String?
        /// Two hosts may both have a profile called "reviewer" and they are not
        /// the same file, so the name alone is not an identity.
        var id: String { "\(hostId ?? "")/\(name)" }
    }

    /// A named secret a session can be GRANTED at start. The NAME only: the
    /// value stays on the host and reaches the session over the credential
    /// broker, never through this app — see docs/trust.md. A phone that carried
    /// the value would be the durable credential this design exists to withhold.
    struct Secret: Codable, Hashable, Identifiable {
        let name: String
        /// Which machine holds it. Load-bearing like a profile's: `start` with a
        /// secret on a host that does not hold it is refused, so a picker that
        /// lost the attribution would aim at the wrong box.
        var hostId: String?
        /// Two hosts may both hold a "github-deploy" and they are not the same
        /// file, so the name alone is not an identity.
        var id: String { "\(hostId ?? "")/\(name)" }
    }

    /// One thing in a session's workspace.
    struct Entry: Codable, Hashable, Identifiable {
        var name: String
        /// "dir", "file" or "link". A string rather than an enum because the
        /// host decides what kinds exist and an app that crashed on an unknown
        /// one would be an app that cannot be extended without a release.
        var kind: String
        var size: Int
        var id: String { name }
        var isDirectory: Bool { kind == "dir" }
    }

    /// The connector picker, rendered from what the HOST publishes.
    ///
    /// Deliberately not a hardcoded list of providers in the app. A provider
    /// added to the host's table appears here on the next refresh, with its
    /// real URL and its real scopes, without an App Store release — which is
    /// the entire reason the verbs are connect/link/unlink and not
    /// github/cloudflare.
    struct Connections: Codable, Hashable {
        var catalogue: [Available] = []
        var connected: [Linked] = []
        /// Every machine that answered, so "missing" has something to mean.
        var hosts: [String]?

        struct Available: Codable, Hashable, Identifiable {
            let provider: String
            let label: String
            /// The provider's OWN token page, with the scopes pre-ticked —
            /// or, for Claude, the authorization URL this box just minted.
            ///
            /// Optional because Claude has no static page to send anybody to:
            /// its URL exists only once a flow has been started, and `null`
            /// there is the honest answer rather than a missing field.
            let url: String?
            let hint: String
            let env: [String]
            /// What this asks for, when the provider will say what a token was
            /// granted. Absent for Cloudflare, which will not.
            let wants: [String]?
            /// `"app"` when the coordinator has rewritten this to a provider
            /// app authorization. Absent means the paste route, which is the
            /// normal case and not a lesser one.
            let flow: String?
            var id: String { provider }

            /// Nothing to copy, so nothing to paste. The whole point of the App.
            var isAppFlow: Bool { flow == "app" }
            /// Claude is a sign-in; the rest are tokens to paste. Which one
            /// decides the shape of the row, so it is asked once here rather
            /// than at four places in the view.
            var isSignIn: Bool { provider == "claude" }
        }

        struct Linked: Codable, Hashable, Identifiable {
            let provider: String
            let label: String?
            /// Who the token belongs to at the provider — `@octocat`. Not a
            /// token, and there is no field for one.
            let account: String?
            let updatedAt: Double?
            /// This token can no longer renew itself.
            ///
            /// It still WORKS, which is what makes it worth saying early: an
            /// eight-hour token that cannot renew stops within the day, and the
            /// failure without this is "it worked yesterday" with nothing on
            /// any screen explaining it. Set when the box swept renewal
            /// material it could not use, and cleared the moment a fresh token
            /// is stored.
            let needsReconnect: Bool?
            /// Which machines actually have it, and which do not.
            ///
            /// A credential reaches the hosts that were reachable when it was
            /// stored, so a machine enrolled later has none — and a screen that
            /// says "connected" without saying where implies a uniformity the
            /// fleet does not have.
            ///
            /// `absentFrom`, not `missing`: this type already has a `missing`
            /// for PERMISSIONS, and one word for both absences is how a screen
            /// ends up telling somebody the wrong thing about their token.
            let hosts: [String]?
            let absentFrom: [String]?
            /// Permissions this token does NOT have that are now asked for.
            ///
            /// Not to be confused with `missing` on the coverage side, which is
            /// about MACHINES. Two different absences, and conflating them
            /// would put "missing workflow" and "missing deb14" in one line.
            ///
            /// Three states, and they are genuinely three: a list means "short
            /// by these", empty means "checked, nothing missing", and **nil
            /// means we cannot tell** — an older record, or a provider that
            /// will not say. Rendering nil as "fine" is how somebody finds out
            /// four hours into a session instead.
            let missing: [String]?
            /// How much of this account's limit is used, on the Claude row —
            /// the four windows Claude Code's own /usage draws, or the host's
            /// reason there is no answer. On the ACCOUNT's row and not on
            /// each host, because an account is a person's: the same address
            /// linked on three boxes is one plan with one window, and the
            /// coordinator keeps the freshest box's answer. Nil is CANNOT
            /// TELL — the check is off, has not run, or an older host — and
            /// is drawn as nothing.
            let usage: UsageReport?
            var id: String { provider }
        }

        struct UsageReport: Codable, Hashable {
            let checkedAt: Double?
            let windows: Windows?
            /// The host's reason when `windows` is nil: an expired credential,
            /// a refused token, an answer in a shape it does not read.
            let why: String?

            struct Windows: Codable, Hashable {
                let fiveHour: Window?
                let sevenDay: Window?
                let sevenDayOpus: Window?
                let sevenDaySonnet: Window?
            }
            struct Window: Codable, Hashable {
                /// Percent of the window used, 0-100, as the endpoint gave it.
                let used: Double?
                /// When it resets, epoch milliseconds. The phone does the
                /// arithmetic, so "resets in 2h" stays right on screen.
                let resetsAt: Double?
            }

            /// Worth colouring: a window that is nearly spent. Ninety percent,
            /// because the next session start is what a person is deciding on.
            var isNearLimit: Bool {
                [windows?.fiveHour, windows?.sevenDay, windows?.sevenDayOpus, windows?.sevenDaySonnet]
                    .contains { ($0?.used ?? 0) >= 90 }
            }
        }

        func linked(_ provider: String) -> Linked? { connected.first { $0.provider == provider } }
    }

    func list() async throws -> Reply { try await intent("list") }
    /// Start a session.
    ///
    /// Everything past `name` is optional and stays optional. A spoken start
    /// cannot open a text field, so there has to be a good outcome when none of
    /// it is supplied — see docs/naming.md.
    ///
    /// `title` and `brief` are prose, and they travel as intent PARAMETERS, not
    /// glued into a name. On the far side the sidecar keeps them out of the
    /// command line for the same reason: a title reading "refactor auth
    /// --dangerous" must never arrive as a flag.
    /// No `host` parameter yet, deliberately. The coordinator's `dispatch()`
    /// has no placement preference to hand it to, so a host argument here would
    /// be accepted, sent, ignored, and look like it worked — which is the
    /// failure mode this project keeps paying for. Choosing a host is real work
    /// in the scheduler and lands with that, not as a field that does nothing.
    func start(
        name: String?,
        title: String? = nil,
        brief: String? = nil,
        mode: String? = nil,
        host: String? = nil,
        profile: String? = nil,
        secret: String? = nil,
        task: String? = nil,
        spawn: SessionTrees.Ask? = nil,
        checkpoint: Checkpoints.Ask? = nil,
        engines: String? = nil,
        member: String? = nil
    ) async throws -> Reply {
        var params: [String: String] = [:]
        if let name { params["name"] = name }
        // AS A MEMBER OF THE ORGANIZATION (docs/members.md): the session runs
        // on that member's sign-ins and opens with its instructions. A
        // parameter like the others, so it is signed with them, and it is in
        // the delegation's match when no machine is named.
        if let member, !member.isEmpty { params["member"] = member }
        // OR ON AN ENGINE OF YOUR OWN (protocol 25): your session, on your
        // own sign-in or key for that engine, signed like the rest. NEVER
        // BESIDE A MEMBER, which runs on that member's engines and is refused
        // with both. Nil is Claude Code, which a machine of any age runs.
        else if let engines, !engines.isEmpty { params["engines"] = engines }
        if let title, !title.isEmpty { params["title"] = title }
        if let brief, !brief.isEmpty { params["brief"] = brief }
        if let mode, !mode.isEmpty { params["mode"] = mode }
        // WHAT THE SESSION WILL BE DOING, by name. Without it the session comes
        // up idle at an empty prompt — which is what every session did before
        // protocol v3, and what nothing said out loud.
        //
        // A NAME, never the words: the file is on the host. An unknown one is
        // refused by that host, listing what it does have, so a stale picker
        // fails with something a person can act on rather than starting a
        // session that sits there.
        if let profile, !profile.isEmpty { params["profile"] = profile }
        // OR THE WORDS THEMSELVES (protocol v7): what to do, as the session's
        // first message. Sent as typed, lines and all. A host too old to take
        // one is refused by the coordinator with a sentence rather than
        // started idle.
        if let task, !task.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { params["task"] = task }
        // WHAT THE SESSION MAY REACH, by name. A NAME, never the value: the host
        // resolves it and the session fetches the value at runtime over the
        // broker, so nothing here carries a credential. An unknown name is
        // refused by the host, like a profile. See docs/trust.md.
        if let secret, !secret.isEmpty { params["secret"] = secret }
        // A SESSION THAT MAY START SESSIONS (protocol 26,
        // docs/session-trees.md): the tree it heads, signed with the rest, and
        // beside the start the grant for that tree's sessions, which `intent`
        // signs. Never one without the other: the fleet refuses a tree with
        // no grant for it.
        if let spawn { params["tree"] = spawn.tree }
        // CHECKPOINT COMMITS (protocol 35, docs/checkpoints.md): the branch,
        // the minutes between them and whether a public repository is
        // allowed, as three parameters signed with the rest, so nothing after
        // this phone can turn one on. The minutes travel as a number.
        if let checkpoint { params.merge(checkpoint.params) { _, new in new } }
        // `host` is a placement PREFERENCE and rides beside the intent, never
        // inside it — `start` declares no host parameter, and a host receiving
        // one would refuse the whole intent. The coordinator refuses a bad
        // choice by name ("small-box is full: 5/5"), and that text must reach
        // the screen: a picker that looked healthy plus a silent failure is
        // exactly the shape of the night this feature was built after.
        return try await intent("start", params: params, host: host, numeric: Checkpoints.numeric, spawn: spawn)
    }
    // THE SESSION'S VERBS NAME ITS BOX: `host` here is the one this phone's
    // list showed the session on. The coordinator routes them to wherever the
    // session is whatever is named, so the name changes nothing about where
    // they go; it is what the phone signs for (DeviceSigning.swift), and the
    // signature travels only when the session is still there.
    func stop(_ name: String, host: String? = nil) async throws -> Reply {
        try await intent("stop", params: ["name": name], host: host)
    }

    /// Ask for a temporary machine — macOS, Windows, Linux or an Android emulator.
    ///
    /// It does NOT return a host. GitHub has to find hardware, boot it and
    /// install what a session needs, so the runner appears in the fleet minutes
    /// later as a temporary host owned by whoever asked. Anything it runs is
    /// lost when it goes.
    ///
    /// `host` is which permanent box dispatches it, and matters only in a fleet
    /// with several: the dispatch is made with that person's GitHub connection
    /// on that machine, so the coordinator refuses rather than guessing when
    /// more than one could. See docs/runner-central.md.
    /// Ask for a temporary machine, and optionally a session to start on it.
    ///
    /// `start` is the session the New session sheet described — title, brief
    /// and mode — held by the coordinator with the dispatch and started on the
    /// runner when it joins. It travels BESIDE the params, as `host` does: the
    /// box that dispatches the run never sees it.
    func provision(platform: String, minutes: Int? = nil, host: String? = nil,
                   start: [String: String]? = nil, template: String? = nil, network: String? = nil,
                   group: String? = nil, image: String? = nil) async throws -> Reply {
        // FROM THIS PHONE WHEN IT CAN, with no permanent box: signed in to
        // GitHub here, it makes the dispatch itself (PhoneGitHub.startRunner).
        // Otherwise a box with your GitHub connection does, as it always did.
        // A MACHINE FROM YOUR HYPERVISOR is never GitHub's: a box holding the
        // pool's token makes it (protocol 8, `template`).
        let phone = PhoneGitHub(settings: settings)
        // NOR IS A LAB, which is a machine from your hypervisor in a lab.
        if platform != "vm", platform != "lab", phone.signedIn {
            do {
                return try await phone.startRunner(self, platform: platform, minutes: minutes, image: image, start: start)
            } catch {
                return Reply(ok: false, text: error.localizedDescription, sessions: nil)
            }
        }
        var params: [String: String] = ["platform": platform]
        if let minutes { params["minutes"] = String(minutes) }
        // THE GITHUB IMAGE, only when chosen (protocol 16): absent is the newest.
        if let image { params["image"] = image }
        if let template { params["template"] = template }
        // A NETWORK OF YOUR POOL instead of behind the edge router (protocol 9).
        if let network { params["network"] = network }
        // AND A GROUP NETWORK beside it, to reach the others in that group (protocol 10).
        if let group { params["group"] = group }
        return try await intent("provision", params: params, host: host, numeric: ["minutes"],
                                extra: start.map { ["start": $0] } ?? [:])
    }

    /// End one of your runners before its minutes run out, by cancelling the
    /// GitHub Actions run it is, with the same GitHub sign-in that started it.
    ///
    /// THE TWO WAYS `provision` STARTS ONE, IN THE SAME ORDER. Signed in to
    /// GitHub here, the coordinator says which run is this person's
    /// (`/api/runners/cancel`) and this phone asks GitHub itself
    /// (PhoneGitHub.cancelRunner). A coordinator too old to have that route
    /// answers 404, and then, as with no sign-in here, the fleet places
    /// `endrunner` on a box with this person's GitHub connection, under the
    /// same delegation `provision` carries there.
    ///
    /// It does not end the machine here: the runner leaves the fleet when
    /// GitHub has stopped it, and the list drops it then (C-5).
    func endRunner(_ runner: String) async throws -> Reply {
        let phone = PhoneGitHub(settings: settings)
        if phone.signedIn {
            do {
                let asked = try await exchange("POST", "/api/runners/cancel", body: ["runner": runner])
                if asked.status != 404 {
                    return try await phone.cancelRunner(self, plan: Self.object(asked.data))
                }
            } catch {
                return Reply(ok: false, text: error.localizedDescription, sessions: nil)
            }
        }
        return try await intent("endrunner", params: ["runner": runner])
    }

    /// What a runner repository check found, as data — so a screen shows each
    /// answer rather than parsing the sentence. NIL IS "CANNOT TELL", not
    /// "no": a personal GitHub token cannot see whether the Fleetwright app is
    /// installed, and saying "not installed" would send somebody to reinstall
    /// something that was never the problem.
    struct RunnerRepoCheck: Codable, Hashable {
        let repo: String
        let isPublic: Bool?
        let installed: Bool?
        let actionsWrite: Bool?
        let platforms: [String]
        let missing: [String]
        let ok: Bool
        let message: String

        enum CodingKeys: String, CodingKey {
            case repo, installed, actionsWrite, platforms, missing, ok, message
            case isPublic = "public"
        }
    }

    /// Your own runner repository, the fleet's beside it, and — after a set —
    /// what the check found. `repo` nil is an answer: you have not set one.
    struct RunnerRepoSetting: Codable {
        let ok: Bool?
        let repo: String?
        let fleet: String?
        let text: String?
        let runnerRepo: RunnerRepoCheck?
        /// Whether your own repository's machines may be GitHub's larger
        /// ones; nil from a coordinator older than the setting.
        var large: Bool? = nil
        /// Whether the fleet's may, which its operator decides.
        var fleetLarge: Bool? = nil
    }

    func runnerRepoSetting() async throws -> RunnerRepoSetting {
        try JSONDecoder().decode(RunnerRepoSetting.self, from: try await get("/api/runner-repo"))
    }

    /// Saved only if the check passes: the minting Worker's, as the GitHub
    /// App, or a permanent box's with YOUR GitHub connection where there is no
    /// minter. The check comes back either way, so a refusal can say which
    /// answer stopped it.
    func setRunnerRepo(_ repo: String) async throws -> RunnerRepoSetting {
        let data = try await send("PUT", "/api/runner-repo", body: ["repo": repo])
        return try JSONDecoder().decode(RunnerRepoSetting.self, from: data)
    }

    /// Let your runners be GitHub's larger machines, billed by the minute to
    /// your runner repository's owner, or stop. Refused with a sentence when
    /// you have no repository of your own.
    func setRunnerLarge(_ allow: Bool) async throws -> RunnerRepoSetting {
        try JSONDecoder().decode(RunnerRepoSetting.self, from: try await send("PUT", "/api/runner-repo/large", body: ["allow": allow]))
    }

    func clearRunnerRepo() async throws -> RunnerRepoSetting {
        try JSONDecoder().decode(RunnerRepoSetting.self, from: try await send("DELETE", "/api/runner-repo", body: nil))
    }

    /// What a linked-repository check found, for one role (#346). The same
    /// "nil is cannot tell" as the runner check: asked as the GitHub App, the
    /// fleet cannot see whether YOU can push, and says so with a nil.
    struct LinkedRepoCheck: Codable, Hashable {
        let role: String
        let repo: String
        let isPublic: Bool?
        let installed: Bool?
        /// "write", "read" or "none" — what this connection can do with its files.
        let contents: String?
        let push: Bool?
        /// For templates: which of .claude, .github and default.json it carries.
        let carries: [String]?
        let ok: Bool
        let message: String
        /// For runners: the whole runner check, drawn the way Temporary machines draws it.
        let runnerRepo: RunnerRepoCheck?

        enum CodingKeys: String, CodingKey {
            case role, repo, installed, contents, push, carries, ok, message, runnerRepo
            case isPublic = "public"
        }
    }

    /// One link: a role, and the repository linked for it.
    struct LinkedRepo: Codable, Hashable {
        let role: String
        let repo: String
        let setAt: Double?
    }

    /// Every role this person has linked, and the fleet's runner repository
    /// beside them — what they get for `runners` with none of their own.
    struct LinkedRepos: Codable {
        let ok: Bool?
        let links: [LinkedRepo]?
        let fleet: FleetRepos?
        struct FleetRepos: Codable { let runners: String? }
    }

    /// The answer to linking or unlinking one role.
    struct LinkedRepoReply: Codable {
        let ok: Bool?
        let role: String?
        let repo: String?
        let text: String?
        let linkedRepo: LinkedRepoCheck?
    }

    func linkedRepos() async throws -> LinkedRepos {
        try JSONDecoder().decode(LinkedRepos.self, from: try await get("/api/linked-repos"))
    }

    /// Linked only if the role's check passes; the check comes back either
    /// way, so a refusal says which answer stopped it.
    func linkRepo(role: String, repo: String) async throws -> LinkedRepoReply {
        let data = try await send("PUT", "/api/linked-repos/\(role)", body: ["repo": repo])
        return try JSONDecoder().decode(LinkedRepoReply.self, from: data)
    }

    func unlinkRepo(role: String) async throws -> LinkedRepoReply {
        try JSONDecoder().decode(LinkedRepoReply.self, from: try await send("DELETE", "/api/linked-repos/\(role)", body: nil))
    }

    /// One member of the organization: a person or an agent with a role, a
    /// place in a tree and standing instructions (docs/members.md). No
    /// credential is ever in one. Everything past the four the coordinator
    /// always sends is optional, so a field it stops sending is absent here
    /// and not a list that fails to load.
    struct Member: Codable, Hashable, Identifiable {
        let id: String
        let name: String
        /// "person" or "agent".
        let kind: String
        let role: String
        /// A person member's fleet address. Nil for an agent.
        let email: String?
        let title: String?
        /// The id of the member this one reports to, or nil for nobody.
        let reportsTo: String?
        /// Fleet addresses an admin named as managers beside the tree.
        let managers: [String]?
        let description: String?
        let workTypes: [String]?
        let instructions: String?
        let engines: [Engine]?
        let hosts: Placement?
        /// A monthly budget, in dollars at API prices. The fleet counts
        /// against it, and what happens when it is passed is the fleet's
        /// setting (docs/budgets.md).
        let budgetUsdMonth: Double?

        struct Engine: Codable, Hashable {
            let engine: String
            let model: String?
        }

        /// Where it runs: a machine tag, or nothing.
        struct Placement: Codable, Hashable {
            let tag: String?
        }

        var isAgent: Bool { kind == "agent" }
    }

    /// Everybody in the organization, and what the tree lets this person do:
    /// whether they are an admin, which member is theirs, whom they manage,
    /// and whom they may start a session as.
    struct Members: Codable {
        let ok: Bool?
        let members: [Member]?
        let you: Standing?
        /// The fleet's sentence when it refused to list them.
        let text: String?

        struct Standing: Codable, Hashable {
            let admin: Bool?
            let member: String?
            let manages: [String]?
            let startAs: [String]?
        }
    }

    /// The answer to saving, removing or importing one member. A refusal
    /// carries `text` and no member.
    struct MemberReply: Codable {
        let ok: Bool?
        let member: Member?
        let created: Bool?
        let text: String?
    }

    /// Every member as a markdown file: the record as front matter, the
    /// instructions as the body.
    struct MemberFiles: Codable {
        let ok: Bool?
        let files: [File]?

        struct File: Codable, Hashable {
            let name: String
            let text: String
        }
    }

    func members() async throws -> Members {
        try JSONDecoder().decode(Members.self, from: try await get("/api/members"))
    }

    /// Make a member or change one. `fields` is the whole record without its
    /// id: the coordinator rebuilds the record from what is sent, so a field
    /// left out is cleared, not kept.
    func saveMember(id: String, fields: [String: Any]) async throws -> MemberReply {
        try JSONDecoder().decode(MemberReply.self, from: try await send("PUT", "/api/members/\(id)", body: fields))
    }

    func removeMember(id: String) async throws -> MemberReply {
        try JSONDecoder().decode(MemberReply.self, from: try await send("DELETE", "/api/members/\(id)", body: nil))
    }

    func exportMembers() async throws -> MemberFiles {
        try JSONDecoder().decode(MemberFiles.self, from: try await get("/api/members/export"))
    }

    /// One member file, made or changed under the rules of any other write.
    func importMember(text: String) async throws -> MemberReply {
        try JSONDecoder().decode(MemberReply.self, from: try await post("/api/members/import", body: ["text": text]))
    }

    /// One task: a record above sessions, with a brief, one assignee, a
    /// branch, the session that holds its lock, what came back, and every
    /// change of hands (docs/tasks.md). No credential is ever in one.
    ///
    /// NAMED OrgTask, NOT Task: a `Task` nested here would hide Swift's own
    /// inside this type, where `Task { }` is how every signed request starts
    /// its key listing.
    ///
    /// Everything past the id and the state is optional, so a field the
    /// coordinator stops sending is absent here and not a list that fails to
    /// load.
    struct OrgTask: Codable, Hashable, Identifiable {
        let id: String
        let title: String?
        let brief: String?
        let workType: String?
        /// `owner/repo` the work is in, when the task names one.
        let repo: String?
        /// One member's id, or nil for nobody.
        let assignee: String?
        /// "open", "working", "returned", "done" or "cancelled".
        let state: String
        /// What its sessions are told to work on. An instruction and a
        /// record: nothing checks that the branch exists.
        let branch: String?
        /// The task this one was delegated from.
        let parent: String?
        /// Why it was reopened, which its next session is told.
        let note: String?
        let lock: Lock?
        let result: Returned?
        /// Every change of hands, oldest first.
        let handoffs: [Handoff]?
        let createdBy: String?
        let createdAt: Double?
        let updatedAt: Double?
        /// This task's own routing mode: "auto", "manual" or "off"
        /// (docs/routing.md). Nil follows the fleet's setting, and is what a
        /// fleet older than routing sends.
        var routing: String?
        /// The last routing decision about it, or nil when it was never
        /// routed. Read, never written: the fleet decides and writes it down.
        var route: Route?

        /// How the fleet last decided whose this task is, as it wrote it on
        /// the task. Every field is optional, so a decision from a newer
        /// fleet still loads and is said as far as this build knows it.
        struct Route: Codable, Hashable {
            /// "pinned", "rule", "only", "model", "person", "waiting" or "nobody".
            let how: String?
            /// Who it chose, or nil for nobody.
            let member: String?
            /// The mode it ran under: "manual" or "auto".
            let mode: String?
            /// The members it chose among, by id, at most twelve.
            let candidates: [String]?
            /// How many candidates are not listed.
            let more: Int?
            /// One sentence the fleet wrote: the rule, or what is being asked.
            let why: String?
            /// The address that was asked, while `how` is "waiting".
            let asked: String?
            let at: Double?
            let by: String?
        }

        /// The session working on it. `session` is nil between a start
        /// being sent and its box answering.
        struct Lock: Codable, Hashable {
            let session: String?
            let hostId: String?
            let member: String?
            let by: String?
            let at: Double?
            /// When the session came back to its prompt with no result.
            let readyAt: Double?
            /// Whether its box is connected now. False is CANNOT TELL about
            /// the session, never "released"; nil is a coordinator that did
            /// not say, and then nothing is claimed either way.
            let connected: Bool?
            /// Why its session stopped, when it came back with no result and
            /// its turn did not simply end (docs/engines.md): which engine,
            /// the reason, and when a limit lifts if the engine said. Nil
            /// when the turn ended, and from a fleet older than engines.
            let stopped: Stopped?

            struct Stopped: Codable, Hashable {
                let engine: String?
                let reason: String?
                let resetsAt: Double?
            }
        }

        /// What came back: the session's own account of the work. Named
        /// Returned because `Result` is Swift's.
        struct Returned: Codable, Hashable {
            /// "done", "blocked", "failed" or "unstated".
            let outcome: String?
            let summary: String?
            /// The summary was longer than the fleet keeps and is cut.
            let truncated: Bool?
            let session: String?
            let hostId: String?
            let member: String?
            let at: Double?
        }

        struct Handoff: Codable, Hashable {
            let at: Double?
            let by: String?
            /// "created", "assigned", "started", "returned", "released",
            /// "accepted", "reopened", "cancelled" or "delegated", and
            /// "engine" for a session that moved to its member's next
            /// engine: then `from` and `to` are engines and `note` is why.
            /// "routed" is a routing decision: `to` is who it chose, or nil,
            /// and `note` is how it decided (docs/routing.md).
            let kind: String?
            let from: String?
            let to: String?
            let note: String?
            let session: String?
            let hostId: String?
            let task: String?
        }
    }

    /// The tasks this person may see, newest first. `tasks` is nil when the
    /// answer carried no list: a refusal, or a fleet older than tasks, which
    /// is not the same as a fleet with none.
    struct Tasks: Codable {
        let ok: Bool?
        let tasks: [OrgTask]?
        /// The fleet's sentence when it refused to list them.
        let text: String?
    }

    /// One task, and what the fleet says about starting it. The answer to
    /// reading, making, changing and acting on one. A refusal carries `text`,
    /// a sentence written for a person, and no task.
    struct TaskReply: Codable {
        let ok: Bool?
        let task: OrgTask?
        /// `start`'s own parameters, ready to sign and send exactly as
        /// given, or nil when nobody can start the task now. The phone never
        /// builds these: the words in `task` are the ones it shows and signs.
        let start: [String: String]?
        let text: String?
    }

    /// The tasks in one state. Asked a state at a time on purpose: a fleet
    /// keeps 500 tasks with their briefs and results, and the Tasks screen
    /// opens on the unfinished ones only.
    func tasks(state: String) async throws -> Tasks {
        try JSONDecoder().decode(Tasks.self, from: try await get("/api/tasks?state=\(state)"))
    }

    func task(id: String) async throws -> TaskReply {
        try JSONDecoder().decode(TaskReply.self, from: try await get("/api/tasks/\(id)"))
    }

    func createTask(fields: [String: Any]) async throws -> TaskReply {
        try JSONDecoder().decode(TaskReply.self, from: try await post("/api/tasks", body: fields))
    }

    /// Change what a task says, or whose it is. Only the fields sent are
    /// changed.
    func changeTask(id: String, fields: [String: Any]) async throws -> TaskReply {
        try JSONDecoder().decode(TaskReply.self, from: try await send("PUT", "/api/tasks/\(id)", body: fields))
    }

    /// Release, accept, reopen or cancel.
    func actOnTask(id: String, action: String, note: String? = nil) async throws -> TaskReply {
        var body: [String: Any] = ["action": action]
        if let note, !note.isBlank { body["note"] = note }
        return try JSONDecoder().decode(TaskReply.self, from: try await post("/api/tasks/\(id)/act", body: body))
    }

    /// Route a task now, or answer which member it goes to (docs/routing.md).
    ///
    /// WITH NO MEMBER the fleet decides, under the task's own mode or its
    /// own. WITH ONE this is a person's answer: an assignment by hand, which
    /// the fleet checks as one and writes down as the answer to its question.
    func routeTask(id: String, member: String? = nil) async throws -> TaskReply {
        var body: [String: Any] = [:]
        if let member, !member.isEmpty { body["member"] = member }
        return try JSONDecoder().decode(TaskReply.self, from: try await post("/api/tasks/\(id)/route", body: body))
    }

    /// The fleet's routing record: a mode, and one rule a kind of work
    /// (docs/routing.md). An admin writes it and everybody reads it.
    struct Routing: Codable, Hashable {
        /// "off", "manual" or "auto".
        let mode: String?
        let rules: [Rule]?
        /// Who changed it last, and when. Nil on a fleet that never set it.
        let updatedBy: String?
        let updatedAt: Double?

        /// One kind of work, and the member it goes to.
        struct Rule: Codable, Hashable {
            let workType: String
            let member: String
        }
    }

    /// The answer to reading the routing record and to changing it.
    /// `routing` is nil when the answer carried none: a refusal, which has
    /// `text`, or a fleet older than routing, which has neither.
    struct RoutingReply: Codable {
        let ok: Bool?
        let routing: Routing?
        /// Whether a pick among several members can be the fleet's model's.
        let model: Bool?
        let you: Standing?
        let text: String?

        struct Standing: Codable, Hashable {
            let admin: Bool?
        }
    }

    func routing() async throws -> RoutingReply {
        try JSONDecoder().decode(RoutingReply.self, from: try await get("/api/routing"))
    }

    /// Change the fleet's routing, as an admin. THE WHOLE LIST OF RULES IS
    /// SENT, because the fleet replaces the list it has with the one it is
    /// given: a rule left out is a rule removed.
    func setRouting(mode: String, rules: [Routing.Rule]) async throws -> RoutingReply {
        let list: [[String: String]] = rules.map { ["workType": $0.workType, "member": $0.member] }
        let body: [String: Any] = ["mode": mode, "rules": list]
        return try JSONDecoder().decode(RoutingReply.self, from: try await send("PUT", "/api/routing", body: body))
    }

    /// Start a session on a task (docs/tasks.md, "Starting on a task").
    ///
    /// THE PARAMETERS ARE THE FLEET'S, SENT AS GIVEN. `GET /api/tasks/{id}`
    /// answers with `start`: the member, the task's id, its branch, its
    /// repository and the words. This signs and sends exactly that, through
    /// the path every member start takes, so the words a person read on the
    /// task's page are the words their phone signed. Nothing here rebuilds
    /// a brief: a phone that composed its own would sign something the page
    /// never showed.
    ///
    /// `host` is placement and rides beside the intent, as it does for any
    /// start. With none, the fleet places it where the member runs.
    func startOnTask(_ params: [String: String], host: String? = nil) async throws -> Reply {
        try await intent("start", params: params, host: host)
    }

    /// What the fleet does at a member's budget, and what else it asks a
    /// person about before a start (docs/budgets.md). An admin writes it and
    /// everybody reads it.
    struct BudgetSettings: Codable, Hashable {
        /// "off", "ask" or "refuse".
        let budgets: String?
        /// Whether a member start that skips permission prompts is asked about.
        let dangerous: Bool?
        /// The kinds of work whose tasks are asked about, at most 20.
        let workTypes: [String]?
        /// Who changed it last, and when. Nil on a fleet that never set it.
        let updatedBy: String?
        let updatedAt: Double?
        /// Whether a start as a member with an engine on an API key is
        /// asked about (docs/api-engines.md). NIL IS A FLEET FROM BEFORE
        /// THE GUARD, which is unknown and never off: the switch is not
        /// drawn at all for it (C-5).
        var paidApi: Bool? = nil
    }

    /// What one member has spent this month, as the fleet says it.
    ///
    /// THE SENTENCE AND NOT THE FIGURES. The fleet sends the dollars beside
    /// `words` and this does not read them: the sentence says "At least"
    /// when a session reported no cost, and a line rebuilt here from a
    /// number would say a floor as a total (C-5). So there is no field a
    /// screen could rebuild one from.
    struct MemberSpend: Codable, Hashable {
        let member: String?
        /// Whether what was counted is at or past the member's budget.
        let over: Bool?
        let words: String?
    }

    /// The answer to reading the budgets and to changing the setting.
    /// `settings` is nil when the answer carried none: a refusal, which has
    /// `text`, or a fleet older than budgets, which has neither. `members`
    /// lists only the members this person may see the spending of.
    struct BudgetsReply: Codable {
        let ok: Bool?
        let settings: BudgetSettings?
        let members: [MemberSpend]?
        let you: Standing?
        let text: String?

        struct Standing: Codable, Hashable {
            let admin: Bool?
        }
    }

    func budgets() async throws -> BudgetsReply {
        try JSONDecoder().decode(BudgetsReply.self, from: try await get("/api/budgets"))
    }

    /// Change what a budget does and what needs approval, as an admin. All
    /// three are sent, because the page that sends them shows all three.
    func setBudgetSettings(budgets: String, dangerous: Bool, workTypes: [String]) async throws -> BudgetsReply {
        let body: [String: Any] = ["budgets": budgets, "dangerous": dangerous, "workTypes": workTypes]
        return try JSONDecoder().decode(BudgetsReply.self, from: try await send("PUT", "/api/budgets/settings", body: body))
    }

    /// Change whether a start on a paid API key is asked about, as an admin.
    ///
    /// ALONE IN ITS REQUEST, because a field left out keeps what it was
    /// (docs/budgets.md), and only a fleet that sent the switch is ever sent
    /// it back: the three above go to every fleet with budgets, and this
    /// goes only to one that has the guard.
    func setPaidApiApproval(_ paidApi: Bool) async throws -> BudgetsReply {
        let body: [String: Any] = ["paidApi": paidApi]
        return try JSONDecoder().decode(BudgetsReply.self, from: try await send("PUT", "/api/budgets/settings", body: body))
    }

    /// A start that waits for a person (docs/budgets.md, "An approval"):
    /// who asked, as which member, on which task, why, and where it stands.
    ///
    /// READ FIELD BY FIELD, AND NEVER REFUSED. One rides on a start's reply
    /// beside the fleet's sentence, and a reply that failed to decode over
    /// the shape of an approval would lose that sentence. A field that is
    /// absent or of another shape is nil here.
    struct Approval: Codable, Hashable, Identifiable {
        let id: String
        let member: String?
        let memberName: String?
        let task: String?
        let reasons: [Reason]?
        let askedBy: String?
        let askedAt: Double?
        /// "waiting", "approved", "declined", "used" or "expired".
        let state: String?
        let decidedBy: String?
        let note: String?
        /// Whether it is this person's to answer. The fleet's word, and the
        /// only thing Approve and Decline are drawn from (C-2).
        let mayAnswer: Bool?
        /// The whole of it as one sentence, as the fleet wrote it.
        let words: String?

        /// One reason a start needs approval, with the fleet's sentence for it.
        struct Reason: Codable, Hashable {
            let kind: String?
            let text: String?
        }

        init(from decoder: Decoder) throws {
            let keyed = try? decoder.container(keyedBy: CodingKeys.self)
            id = ((try? keyed?.decodeIfPresent(String.self, forKey: .id)) ?? nil) ?? ""
            member = (try? keyed?.decodeIfPresent(String.self, forKey: .member)) ?? nil
            memberName = (try? keyed?.decodeIfPresent(String.self, forKey: .memberName)) ?? nil
            task = (try? keyed?.decodeIfPresent(String.self, forKey: .task)) ?? nil
            reasons = (try? keyed?.decodeIfPresent([Reason].self, forKey: .reasons)) ?? nil
            askedBy = (try? keyed?.decodeIfPresent(String.self, forKey: .askedBy)) ?? nil
            askedAt = (try? keyed?.decodeIfPresent(Double.self, forKey: .askedAt)) ?? nil
            state = (try? keyed?.decodeIfPresent(String.self, forKey: .state)) ?? nil
            decidedBy = (try? keyed?.decodeIfPresent(String.self, forKey: .decidedBy)) ?? nil
            note = (try? keyed?.decodeIfPresent(String.self, forKey: .note)) ?? nil
            mayAnswer = (try? keyed?.decodeIfPresent(Bool.self, forKey: .mayAnswer)) ?? nil
            words = (try? keyed?.decodeIfPresent(String.self, forKey: .words)) ?? nil
        }
    }

    /// The approvals this person asked for and the ones they may answer,
    /// newest first. `approvals` is nil when the answer carried no list: a
    /// refusal, which has `text`, or a fleet older than approvals.
    struct ApprovalsReply: Codable {
        let ok: Bool?
        let approvals: [Approval]?
        let text: String?
    }

    /// The answer to answering one. A refusal carries `text` and no approval.
    struct ApprovalReply: Codable {
        let ok: Bool?
        let approval: Approval?
        let text: String?
    }

    func approvals() async throws -> ApprovalsReply {
        try JSONDecoder().decode(ApprovalsReply.self, from: try await get("/api/approvals"))
    }

    /// Approve or decline one start. `answer` is "approve" or "decline", and
    /// a note goes only when there is one. Who may answer is the fleet's to
    /// check, and its refusal is a sentence.
    func answerApproval(id: String, answer: String, note: String? = nil) async throws -> ApprovalReply {
        var body: [String: Any] = ["answer": answer]
        if let note, !note.isBlank { body["note"] = note }
        return try JSONDecoder().decode(ApprovalReply.self, from: try await post("/api/approvals/\(id)", body: body))
    }

    /// Where to start a runner from this phone, and the ticket to start it with.
    func prepareRunnerDispatch(platform: String, minutes: Int?, image: String?, start: [String: String]?) async throws -> [String: Any] {
        var body: [String: Any] = ["platform": platform]
        if let minutes { body["minutes"] = minutes }
        if let image { body["image"] = image }
        if let start { body["start"] = start }
        return try Self.object(try await post("/api/runners/dispatch", body: body))
    }

    /// What this phone needs to open GitHub's sign-in page itself: the client id and the callback.
    struct GitHubDeviceStart: Codable {
        let ok: Bool?
        let clientId: String?
        let redirectUri: String?
        let statePrefix: String?
        let text: String?
    }

    func githubDeviceStart() async throws -> GitHubDeviceStart {
        try JSONDecoder().decode(GitHubDeviceStart.self, from: try await get("/api/github/device"))
    }

    /// A sign-in or renewal sealed to the minter, relayed; the answer comes back sealed to this phone.
    func githubDeviceToken(sealed: [String: String]) async throws -> [String: Any] {
        try Self.object(try await post("/api/github/device", body: ["sealed": sealed]))
    }

    /// What this phone needs to open Cloudflare's sign-in page itself, for the person's vault.
    struct CloudflareDeviceStart: Codable {
        let ok: Bool?
        let clientId: String?
        let redirectUri: String?
        let authorizeUrl: String?
        let scopes: String?
        let statePrefix: String?
        let text: String?
    }

    func cloudflareDeviceStart() async throws -> CloudflareDeviceStart {
        try JSONDecoder().decode(CloudflareDeviceStart.self, from: try await get("/api/cloudflare/device"))
    }

    /// A request to the person's vault, sealed to the minter; the answer comes back sealed to this phone.
    func vault(sealed: [String: String]) async throws -> [String: Any] {
        try Self.object(try await post("/api/vault", body: ["sealed": sealed]))
    }

    /// The key the fleet says its minter has, to compare with the pin.
    struct MinterKey: Codable {
        let ok: Bool?
        let key: String?
        let text: String?
        /// Why there is no key, as a code: `no_minter` and `no_deposit_key`
        /// are a fleet that keeps no vault (PhoneVault.isKept).
        var error: Reply.Refusal? = nil
    }

    func claudeLoginKey() async throws -> MinterKey {
        try JSONDecoder().decode(MinterKey.self, from: try await get("/api/claude-login"))
    }

    /// The minter's key from the minter itself, at the fleet's address. The
    /// deploy routes this one path past the coordinator (worker/src/minter.js,
    /// KEY_PATH), so it is a key to seal to that the coordinator did not
    /// choose, and nobody has to paste a pin. Nil when nothing there answers
    /// with one: a fleet whose minter was given no route.
    func minterOwnKey() async -> String? {
        guard let data = try? await send("GET", "/.well-known/fleetwright-minter", body: nil, authenticated: false),
              let said = try? JSONDecoder().decode(MinterKey.self, from: data),
              said.ok == true, let key = said.key, Seal.isKey(key)
        else { return nil }
        return key
    }

    /// A Claude login sealed to the minter, for your own runners.
    func depositClaudeLogin(sealed: [String: String]) async throws -> Reply {
        try JSONDecoder().decode(Reply.self, from: try await send("PUT", "/api/claude-login", body: ["sealed": sealed]))
    }

    private static func object(_ data: Data) throws -> [String: Any] {
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw FleetError.message("The reply could not be read.")
        }
        return object
    }

    /// What every host in the fleet can start a session on.
    ///
    /// Fans out, because a profile is a file on one box: asking a single
    /// machine answers with whatever that machine happens to have and hides the
    /// one somebody is looking for. Each entry carries its `hostId` for the
    /// same reason.
    ///
    /// An empty list is an ANSWER — this fleet has no profiles, so every
    /// session starts idle. A host too old to know the verb refuses it by name
    /// (`unknown_verb`), and that is a different thing, which is why the sheet
    /// treats a throw as "no picker" rather than as "no profiles".
    func profiles() async throws -> [Profile] {
        try await intent("profiles", params: [:]).profiles ?? []
    }

    /// The named secrets the fleet holds, by name only. An empty list is an
    /// ANSWER — no box holds any — while a host too old to know the verb refuses
    /// it (`unknown_verb`), which is why the sheet treats a throw as "no picker"
    /// rather than as "no secrets".
    func secrets() async throws -> [Secret] {
        try await intent("secrets", params: [:]).secrets ?? []
    }

    /// One host in detail, or the fleet when no name is given.
    func status(_ name: String? = nil) async throws -> Reply {
        try await intent("status", params: name.map { ["name": $0] } ?? [:])
    }

    /// Answer a waiting prompt by selecting an option the HOST published.
    ///
    /// An ordinal, never text: `send-keys` into a pane reaches a root shell,
    /// so what crosses this boundary is a digit. `promptId` is what the host
    /// checks against the live pane — a notification tapped four minutes late
    /// must not answer a different question.
    func answer(_ name: String, option: Int, promptId: String? = nil, host: String? = nil) async throws -> Reply {
        var params = ["name": name, "option": String(option)]
        if let promptId, !promptId.isEmpty { params["promptId"] = promptId }
        return try await intent("answer", params: params, host: host, numeric: ["option"])
    }

    /// Type a message into a running session's prompt, as its next
    /// instructions (`send`, protocol 34).
    ///
    /// THE WORDS GO AS THEY WERE WRITTEN, line breaks and all, signed by this
    /// phone for the session's machine like any request that names one. With
    /// `interrupt` the session is stopped first, which only its machine can
    /// say whether it did (the reply's `interrupted`).
    ///
    /// NEVER HELD FOR LATER: `send` is not in `Outbox.holdable`, so a send
    /// that cannot reach the fleet throws, and the caller keeps the words in
    /// its field. Sent an hour late, a message would be typed into whatever
    /// the session was doing by then.
    func sendMessage(_ name: String, text: String, interrupt: Bool = false, host: String? = nil) async throws -> Reply {
        var params = ["name": name, "text": text]
        if interrupt { params["interrupt"] = "yes" }
        return try await intent("send", params: params, host: host)
    }

    /// What a box kept of the Proxmox VE machines it made, as they booted.
    struct Boot: Codable {
        let machines: [BootMachine]?
    }

    struct BootMachine: Codable, Hashable {
        let name: String
        let address: String?
        /// When it was made, in milliseconds.
        let at: Double?
        /// Still reading its console.
        let reading: Bool?
        /// It said it joined.
        let joined: Bool?
        /// A machine image's build that stopped, kept with its console
        /// (pve-console.js, keepBuild): not a machine that boots, so never
        /// "Didn’t join". Absent from a box older than it.
        let build: Bool?
        let lines: Int?
    }

    /// A service journal, or what a session printed.
    ///
    /// `name` and `service` are alternatives — naming a session is the more
    /// specific request and the host prefers it.
    ///
    /// `machine` goes with `service: "boot"`: what that Proxmox VE machine
    /// printed as it booted, kept by the box that made it (BootLogsView).
    func logs(host: String? = nil, session: String? = nil, service: String? = nil, machine: String? = nil, lines: Int? = nil) async throws -> Reply {
        var params: [String: String] = [:]
        if let session, !session.isEmpty { params["name"] = session }
        if let service, !service.isEmpty { params["service"] = service }
        if let machine, !machine.isEmpty { params["machine"] = machine }
        if let lines { params["lines"] = String(lines) }
        return try await intent("logs", params: params, host: host, numeric: ["lines"])
    }

    /// Pull code on one box. `restart` is opt-in: an update that does not
    /// restart leaves the box on old code and says so.
    func update(host: String, restart: Bool = false) async throws -> Reply {
        try await intent("update", params: restart ? ["restart": "yes"] : [:], host: host)
    }

    /// What is waiting for a box — both this software and the operating system.
    ///
    /// ONE ROUND TRIP AND ONE ANSWER, which is the point. Asking `update` and
    /// `upgrade` separately is what produced a screen saying "The box is up to
    /// date." directly above "1 commit behind": two true sentences about
    /// different subjects, rendered next to each other with nothing saying
    /// which was which.
    ///
    /// It also FORCES the app-side check. The commit count in a health frame
    /// comes from a cache refreshed every fifteen minutes, which is right for a
    /// frame sent every fifteen seconds and wrong for somebody who just pressed
    /// a button labelled Check.
    func updates(host: String) async throws -> Reply {
        try await intent("updates", params: [:], host: host)
    }

    /// Which releases a box installs — and, with `to`, change it.
    ///
    /// Bare is a question. This is the whole point of the verb: an update
    /// channel used to be a line in `/etc/fleetwright.env`, which meant a shell
    /// on the box, which is the one thing somebody with only a phone does not
    /// have.
    func channel(host: String, to: String? = nil) async throws -> Reply {
        var params: [String: String] = [:]
        if let to, !to.isEmpty { params["to"] = to }
        return try await intent("channel", params: params, host: host)
    }

    /// Which image new sessions on a box run in — and, with `to`, change it.
    ///
    /// `channel`'s sibling, and bare is a question for the same reason. The
    /// browser variant shipped as a second tag and choosing it meant editing
    /// FLEETWRIGHT_SANDBOX_IMAGE in a root-owned file and restarting the service.
    func sandbox(host: String, to: String? = nil) async throws -> Reply {
        var params: [String: String] = [:]
        if let to, !to.isEmpty { params["to"] = to }
        return try await intent("sandbox", params: params, host: host)
    }

    /// The labels a box carries, and with `add` or `remove`, change them.
    ///
    /// ONE AT A TIME AND NEVER A LIST, which is the verb's shape rather than a
    /// simplification here: a call that replaced the whole list would make two
    /// people editing labels from two phones a last-write-wins race over a
    /// value neither of them read.
    ///
    /// A label the machine derives about itself is refused by the host, with
    /// the reason. The screen does not offer it, but the refusal is what makes
    /// that true rather than a convention this app happens to follow.
    func labels(host: String, add: String? = nil, remove: String? = nil) async throws -> Reply {
        var params: [String: String] = [:]
        if let add, !add.isEmpty { params["add"] = add }
        if let remove, !remove.isEmpty { params["remove"] = remove }
        return try await intent("labels", params: params, host: host)
    }

    /// What the operating system has waiting, and optionally install it.
    func upgrade(host: String, apply: Bool = false) async throws -> Reply {
        try await intent("upgrade", params: apply ? ["apply": "yes"] : [:], host: host)
    }

    /// Upgrade the packages a plain upgrade keeps back, as the plan `plan`
    /// names (`upgrade` with `held`, protocol 24).
    ///
    /// ONLY THE ID TRAVELS. The host recomputes the plan and runs it only if
    /// it is still the one with this id, so what the person confirmed is
    /// what happens or nothing does. Never with `apply`, which the host
    /// refuses beside it: a call of its own, so the two cannot be sent
    /// together.
    func upgradeHeld(host: String, plan: String) async throws -> Reply {
        try await intent("upgrade", params: ["held": plan], host: host)
    }

    /// Reboot a box. TWO STEPS, and deliberately so.
    ///
    /// Bare is step one: the host names every session that will die and issues
    /// a six-digit pin. Pin plus hostname is step two. A boolean confirmation
    /// would be one tap from a phone in a pocket.
    func reboot(host: String, pin: String? = nil, confirm: String? = nil) async throws -> Reply {
        var params: [String: String] = [:]
        if let pin, !pin.isEmpty { params["pin"] = pin }
        if let confirm, !confirm.isEmpty { params["confirm"] = confirm }
        return try await intent("reboot", params: params, host: host)
    }

    /// Add or remove an admin this machine pins (`pinadmin`).
    ///
    /// Only an admin the machine already pins may, signed for this one
    /// request; the first is pinned on the machine itself, so a phone never
    /// offers it. Named for the host so the phone signs it for that box.
    func pinAdmin(host: String, email: String, add: Bool) async throws -> Reply {
        try await intent("pinadmin", params: ["email": email, "op": add ? "add" : "remove"], host: host)
    }

    /// Allow a site for this person's sessions on one machine, or for
    /// everybody's there, or stop allowing it (`egressallow`, protocol 31).
    ///
    /// SIGNED HERE FOR THAT MACHINE, AND ONLY SIGNED: a box takes it from
    /// nothing else, and no delegation this phone makes may carry it
    /// (intent-signature.js NEVER_DELEGATED_VERBS). Named for the host, so
    /// `intent` signs it for that box.
    func egressAllow(host: String, site: String, kind: String, scope: String, add: Bool) async throws -> Reply {
        try await intent("egressallow", params: ["site": site, "kind": kind, "scope": scope, "op": add ? "add" : "remove"], host: host)
    }

    /// Let one machine's sessions reach its own network, or keep them off
    /// it (`egresslan`, protocol 33): the switch only whoever runs the
    /// machine may turn. Signed here for that machine, and only signed, as
    /// `egressallow` is: no delegation carries it.
    func egressLan(host: String, on: Bool) async throws -> Reply {
        try await intent("egresslan", params: ["to": on ? "on" : "off"], host: host)
    }

    /// Make a lasting machine on your own hypervisor (`lasting`, protocol 32),
    /// asked of the one machine the fleet named for it (`lastingBy`).
    ///
    /// SIGNED HERE FOR THAT MACHINE, AND ONLY SIGNED: a box takes it from
    /// nothing else, and no delegation may carry it. The join token it
    /// joins with is the fleet's to add (`token`), never signed.
    func makeLasting(host: String, name: String, template: String, cpus: Int, memory: Int, disk: Int?, network: String?) async throws -> Reply {
        var params = ["op": "make", "name": name, "template": template, "cpus": String(cpus), "memory": String(memory)]
        if let disk { params["disk"] = String(disk) }
        if let network { params["network"] = network }
        return try await intent("lasting", params: params, host: host, numeric: ["cpus", "memory", "disk"])
    }

    /// Remove one, with its disk, the same way.
    func removeLasting(host: String, name: String) async throws -> Reply {
        try await intent("lasting", params: ["op": "remove", "name": name], host: host)
    }

    /// What can be connected on this box, and what already is.
    ///
    /// One round trip: the catalogue and the current state arrive together, so
    /// a picker never renders a provider list from one answer and its status
    /// from another.
    ///
    /// `offeringSignIn` is for the credentials screen, which can finish a
    /// GitHub or Cloudflare sign-in (`finishSignIn`): only then does the
    /// coordinator rewrite those entries to its own sign-in and mint a flow
    /// for each. Everywhere else this is asked only to read what is connected,
    /// and gets the paste route and mints nothing.
    func connections(host: String? = nil, offeringSignIn: Bool = false) async throws -> Reply {
        // No host means fleet-wide: the coordinator fans it out and merges the
        // answers, which is the only way to see WHERE a credential is.
        try await intent("connect", params: [:], host: host, extra: offeringSignIn ? ["oauthFinish": true] : [:])
    }

    /// Finish a GitHub or Cloudflare sign-in with what the provider's page
    /// handed back, as the person signed in on this phone.
    ///
    /// THE COORDINATOR'S CALLBACK NO LONGER FINISHES IT, because the browser
    /// that comes back there is not known to be the person who started it: a
    /// forwarded sign-in link put one person's token under another's name. So
    /// the page hands the code to this app, and this request carries the
    /// credential that proves who is finishing. Somebody else's sign-in is
    /// refused, in words that say so.
    ///
    /// AND SIGNED FOR, so a box that takes only signed requests takes it: the
    /// fleet finishes it by sending `exchange`, `link` and `renew` in this
    /// person's name, and this phone delegates exactly those, for this
    /// provider, to the box it was for (`host`, or any when it was fleet-wide),
    /// for ten minutes.
    func finishSignIn(provider: String, state: String, code: String?, sealed: String?, host: String? = nil) async throws -> Reply {
        var body: [String: Any] = ["provider": provider, "state": state]
        if let sealed { body["sealed"] = sealed } else if let code { body["code"] = code }
        let hosts = host.map { $0.isEmpty ? ["*"] : [$0] } ?? ["*"]
        let made = await signingFleets(for: hosts).compactMap {
            DeviceSigning(settings: settings, fleet: $0).delegation(
                verbs: ["exchange", "link", "renew"], hosts: hosts, match: ["provider": provider], lifetime: 600,
            )
        }
        await keepBeside(Array(made.dropFirst()))
        if let d = made.first { body["delegation"] = d }
        return try JSONDecoder().decode(Reply.self, from: try await post("/api/oauth/finish", body: body))
    }

    /// Begin connecting a credential. Returns a URL to open — never a secret.
    ///
    /// `scope` is left off for a person's own credential, which needs no
    /// permission: the HOST derives whose account it is from the verified
    /// identity on the request, and there is no parameter that could name
    /// somebody else. `.host` logs the BOX in and is admin-only.
    func connect(host: String? = nil, provider: String, scope: Scope = .me) async throws -> Reply {
        var params = ["provider": provider]
        if scope == .host { params["scope"] = "host" }
        return try await intent("connect", params: params, host: host)
    }

    /// Hand back the token or the authorization code.
    ///
    /// Goes to the SAME host `connect` was asked of, which the caller carries.
    /// Claude's flow is a login waiting in a pane on that box; a code typed
    /// into a different one would be a live credential landing where nothing
    /// asked for it.
    func link(host: String? = nil, provider: String, secret: String, scope: Scope = .me) async throws -> Reply {
        var params = ["provider": provider, "secret": secret]
        if scope == .host { params["scope"] = "host" }
        return try await intent("link", params: params, host: host)
    }

    /// Store a token on EVERY box, because it is the person's and not any one
    /// machine's. No host is named, so the coordinator fans it out.
    func linkEverywhere(provider: String, secret: String) async throws -> Reply {
        try await intent("link", params: ["provider": provider, "secret": secret])
    }

    /// Forget a token everywhere it was stored.
    func unlinkEverywhere(provider: String) async throws -> Reply {
        try await intent("unlink", params: ["provider": provider])
    }

    /// Ask the provider what a STORED credential can actually do.
    ///
    /// Different from checking at link time, which checks a value somebody
    /// just pasted. A token can be revoked, expire, or have its permissions
    /// narrowed at the provider long afterwards, and nothing here would know
    /// until a session failed.
    func verify(host: String? = nil, provider: String) async throws -> Reply {
        try await intent("verify", params: ["provider": provider], host: host)
    }

    /// Make a Claude token for your runners on one machine, which runs
    /// `claude setup-token` in a pane there. With no code the reply carries
    /// the sign-in page in `url`; with the code that page showed and `reply`,
    /// it carries the token sealed to `reply` in `sealed`.
    ///
    /// NEVER HELD. The outbox keeps what it holds on disk and replays it, and a
    /// code is a live credential for the minutes it lasts. Passing an id is
    /// what keeps a send that could not reach the fleet out of the outbox.
    /// `kind: "login"` asks for the whole sign-in `claude auth login` makes,
    /// which Remote Control needs, in place of a setup-token (protocol 15).
    func setupToken(host: String, code: String? = nil, reply: String? = nil, kind: String? = nil) async throws -> Reply {
        var params: [String: String] = [:]
        if let kind { params["kind"] = kind }
        if let code { params["code"] = code }
        if let reply { params["reply"] = reply }
        return try await intent("setuptoken", params: params, host: host, idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// Ask one machine about an engine's sign-in for a member
    /// (`enginesignin`, docs/engines.md, "Signing in on the machine"):
    /// `action` is `start`, `status`, `cancel` or `signout`, and `engine`
    /// is `codex` or `opencode`, which is the GitHub Copilot sign-in.
    ///
    /// `reply` IS ALWAYS SENT: the public half of a key made for this one
    /// request (Seal.newKey), so the machine seals the page, the code and
    /// who is signed in to it and the fleet between carries what it cannot
    /// read. It is a parameter, so it is in what this phone signs, and the
    /// fleet cannot put a key of its own in its place. `id` is the
    /// caller's, because the machine signs its answer over it and the
    /// caller checks that (EngineSignin.verified).
    ///
    /// NEVER HELD, as a setup-token's code is not: an id is given, which
    /// keeps a send that could not reach the fleet out of the outbox, and
    /// a sign-in asked for an hour ago is not one anybody is waiting on.
    ///
    /// AN EMPTY `member` IS YOUR OWN SIGN-IN (protocol 25), for a person
    /// with no member: sent with no `member` at all, which a machine reads
    /// as the signer's own engines, and answered over `member: ""`, which
    /// is what EngineSignin.verified checks it against.
    func engineSignIn(member: String, engine: String, action: String, host: String, reply: String, id: String) async throws -> Reply {
        if member.isEmpty {
            return try await intent("enginesignin", params: ["engine": engine, "action": action, "reply": reply],
                                    host: host, idempotencyKey: id)
        }
        return try await intent("enginesignin", params: ["member": member, "engine": engine, "action": action, "reply": reply],
                                host: host, idempotencyKey: id)
    }

    /// The engines and API providers one machine's own setting turns off
    /// (`boxengines`, protocol 25), set to these two lists: what is off once
    /// the switch on its page has moved. Empty is none off. Both are sent
    /// every time, so one is never cleared by being left out. Its admins'
    /// alone, as the page draws the switch.
    func boxEngines(host: String, enginesOff: [String], providersOff: [String]) async throws -> Reply {
        try await intent("boxengines", params: ["engines": enginesOff.joined(separator: ","), "providers": providersOff.joined(separator: ",")],
                         host: host)
    }

    /// What sessions started by sessions run on when they land on that
    /// machine (`boxengines` with `spawnEngines`, protocol 26): an engines
    /// line, or `""` to leave it to the fleet's setting. Sent alone: a list
    /// left out of `boxengines` is left as it was. Its admins' alone, as the
    /// page draws the field.
    func boxEngines(host: String, spawnEngines: String) async throws -> Reply {
        try await intent("boxengines", params: ["spawnEngines": spawnEngines], host: host)
    }

    /// One machine's answer to "can you reach this Xen Orchestra address".
    /// `narrowProbe` in src/fleet/coordinator/core.js is the shape.
    struct Probe: Codable, Hashable, Identifiable {
        let hostId: String
        /// Something answered at the address.
        let reachable: Bool?
        /// It looks like Xen Orchestra. NIL IS CANNOT TELL: a machine that
        /// reached something it could not identify has not said no.
        let xo: Bool?
        /// It answered over HTTPS, so there is a certificate to pin and the
        /// password travels under it. False is plain HTTP: setup can still
        /// run, but only once the person has read that the password and the
        /// token would cross that network unencrypted and said to go on.
        let tls: Bool?
        /// SHA-256 of that certificate, lowercase hex, for the person to
        /// accept and `begin` to pin. Nil over plain HTTP.
        let cert: String?
        /// What that certificate says about itself and whether the machine
        /// trusts it. NIL IS COULD NOT READ IT, which the screen says in those
        /// words and then asks about, exactly as it asks about one that does
        /// not check out: the doubtful case lands on the side that asks.
        let certificate: Certificate?
        let version: String?
        /// What the machine found over SSH at the address, said when Xen
        /// Orchestra did not answer there: what a pool with no Xen Orchestra
        /// is added from. NIL IS A MACHINE THAT DID NOT SAY, too old to look
        /// or one that found Xen Orchestra: never one that found nothing
        /// (`narrowSsh` in src/fleet/coordinator/core.js).
        var ssh: SSH? = nil
        /// Whether Proxmox VE answered on its API port, so Add a hypervisor
        /// tells the kind without asking. NIL IS A MACHINE THAT DID NOT SAY:
        /// too old to look, or nothing answered there.
        var pve: Bool? = nil
        /// Whether the machine looked for Proxmox VE at all. False or nil is
        /// a machine from before that look, which is told apart from one that
        /// looked and found nothing there.
        var pveLooked: Bool? = nil
        /// "phone" when this machine reached the address through this phone's
        /// own network (a relay, PhoneRelay) rather than its own. Absent is
        /// its own network, which is every probe from a fleet before relays.
        var through: String? = nil
        var id: String { hostId }

        /// It reached the address over this phone's network, not its own.
        var throughPhone: Bool { through == "phone" }

        /// `narrowSsh` is the shape. `reachable` and `deploy` keep nil as
        /// cannot tell: a machine without ssh-keyscan has not found the
        /// address unreachable.
        struct SSH: Codable, Hashable {
            let reachable: Bool?
            let keys: [Key]?
            /// It has everything installing needs.
            let deploy: Bool?
            /// What it lacks to install with, by name.
            let missing: [String]?
            /// WHY IT COULD NOT REACH IT, one printable line of at most 160
            /// characters: ssh-keyscan's own words ("connect to host … port
            /// 22: Connection refused") or that nothing answered in 5
            /// seconds. Sent only beside `reachable: false` (`narrowSsh`).
            /// It exists because "Couldn't reach … over SSH" named no
            /// machine and no reason, in a fleet where some of them reached
            /// the same address over HTTPS. Nil is a box or coordinator from
            /// before it, and the row then says Unreachable alone.
            let said: String?

            /// One host key, as OpenSSH names its type and prints its
            /// fingerprint (`SHA256:` and unpadded base64), and the same
            /// digest in hex, which is the pin an install is begun with.
            struct Key: Codable, Hashable {
                let type: String
                let fingerprint: String
                let sha256: String
            }
        }

        /// Setup can be run from this machine with a certificate pinned: it
        /// reached the address over HTTPS and saw one.
        var canRunSetup: Bool { reachable == true && tls == true && cert != nil }

        /// It reached the address, and what answered spoke plain HTTP. The
        /// machine said so in as many words (`tls: false`); a machine that
        /// did not say either way is neither this nor `canRunSetup`.
        var plainHTTP: Bool { reachable == true && tls == false }

        /// The machine vouched for the certificate and named nothing wrong
        /// with it. Anything less is asked about before `begin`.
        var certificateTrusted: Bool { certificate?.trusted == true }

        /// `narrowCertificate` in src/fleet/coordinator/core.js is the shape.
        /// Every field optional, because the screen shows what it was given
        /// and says what it was not, rather than refusing a reply that is
        /// missing a date.
        struct Certificate: Codable, Hashable {
            /// True only when the machine said so AND named no problem.
            let trusted: Bool?
            /// From CERT_PROBLEMS: `self-signed`, `untrusted-issuer`,
            /// `expired`, `not-yet-valid`, `name-mismatch`.
            let problems: [String]?
            let subject: String?
            let issuer: String?
            /// ISO 8601, as the coordinator writes it.
            let notBefore: String?
            let notAfter: String?
            /// The names it was issued for.
            let names: [String]?
        }
    }

    /// Where a hypervisor setup is, in the shape every `xosetup` phase and
    /// POST /api/xosetup/activity answer with. The key fields are present only
    /// in `begin`'s answer; the step fields only once it is running.
    struct SetupState: Codable, Hashable {
        let job: String?
        /// `waiting`, `running`, `done`, `failed` or `cancelled`; and for a
        /// policy job, `choosing` while the machine waits on the person.
        let state: String?
        var step: Int?
        var of: Int?
        var phase: String?
        /// One sentence from the machine about the step, for the screen.
        var text: String?
        /// A P-256 key the machine made for this job alone, to seal the
        /// sign-in to. Trusted only once `keySig` checks out (XOSetupKey).
        var key: String?
        /// The machine's signature over that key, with its enrolment key.
        var keySig: String?
        /// The machine's enrolment key, whose fingerprint the person can
        /// compare with what the box prints.
        var hostKey: Host.PublicKey?
        var fingerprint: String?
        /// Once done: the limited user's token, sealed by the machine to the
        /// key this phone sent inside the sign-in, as epk.iv.ct. The machine
        /// keeps no copy (XOSetupHandoff).
        var handoff: String?
        /// Once a policy job that named the boxes is done: each box's own
        /// token, sealed the same way as `handoff` and under its binding, and
        /// whether the shared item should now leave the vault
        /// (XOSetupHandoff.keepBoxUsers). A field of its own, so a phone from
        /// before it never keeps a box's token as the pool's.
        var boxHandoff: String?
        /// Once a policy job is done: the key the fleet reads the pool's edge
        /// routers with, sealed the same way (XOSetupHandoff.keepEdgeKey).
        var watch: String?
        /// In `begin`'s answer: what else a job on this machine can be, so a
        /// policy change is sent only to a machine that knows what one is.
        /// Nil is a machine older than the question, and is read as no.
        var can: [String]?
        /// While a policy job is `choosing`: the pool's storage, networks and
        /// capacity, sealed by the machine to the key this phone sent inside
        /// the policy sign-in, as epk.iv.ct (XOPolicy.open).
        var inventory: String?
        /// Once a reconnect job has reconnected what it could: what it did to
        /// each server and the pools Xen Orchestra shows at the end, sealed
        /// by the machine to the key this phone sent inside the sign-in, as
        /// epk.iv.ct (XOReconnect.open).
        var result: String?
        /// While a step that can say how far it has got is running (the edge
        /// router's build): which stage of how many, and how far through
        /// the whole build in thousandths. Nil from an older machine.
        var part: Part?

        struct Part: Codable, Hashable {
            let stage: Int
            let stages: Int
            let fill: Int
            /// `edge`, `image` or `holder`; absent from a host before it said.
            var build: String?
            /// What the part's bytes are doing (XOBUILD_DOING) and the
            /// megabytes moved and in all; absent while none move, and from
            /// a host before it said.
            var doing: String?
            var done: Int?
            var total: Int?
        }
    }

    /// Ask every permanent machine whether it can reach a Xen Orchestra
    /// address, and with which certificate. Admin only; the coordinator says
    /// so. Not held in the outbox: a probe replayed hours later answers a
    /// question nobody is still asking.
    func xoprobe(address: String) async throws -> Reply {
        try await intent("xoprobe", params: ["address": address], idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// The same question asked of ONE machine, through the relay this phone
    /// holds open to the address (PhoneRelay): the fleet sends it to the
    /// relay's machine alone, and its answer is marked as through the phone.
    func xoprobeThrough(address: String, relay: String) async throws -> Reply {
        try await intent("xoprobe", params: ["address": address, "relay": relay], idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// Begin installing Xen Orchestra on ONE chosen machine (`deploy`),
    /// pinned to the SHA-256 of the pool master's SSH host key the person
    /// compared, in hex. The reply carries the key to seal both passwords to,
    /// signed by the machine under the install's own context
    /// (XOSetupKey.isSignedForDeploy). Every later phase is a setup's:
    /// `runSetup`, `setupStatus`, `cancelSetup`. Never through a relay: an
    /// install needs a machine that reaches the pool.
    func beginDeploy(address: String, pin: String, host: String) async throws -> Reply {
        try await intent("xosetup", params: ["phase": "deploy", "address": address, "pin": pin], host: host,
                         idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// Begin adding the reconnect watchdog to a Xen Orchestra that predates
    /// it (`watchdog`), on ONE chosen machine, through the pool master that
    /// runs its VM: pinned as an install is, to the SHA-256 of the pool
    /// master's SSH host key the person compared. The reply's key is signed
    /// under the watchdog's own context (XOSetupKey.isSignedForWatchdog), and
    /// every later phase is a setup's. A host older than the phase answers
    /// `host_outdated`, with words that say so.
    /// Begin setting up a Proxmox VE node on ONE chosen machine that reaches
    /// it over SSH, pinned to the host key the person compared
    /// (src/fleet/host/pve-setup.js). The reply carries the key to seal the
    /// root password to, signed by the machine under `pvesetup-key`.
    func beginPve(address: String, pin: String, host: String) async throws -> Reply {
        try await intent("xosetup", params: ["phase": "pve", "address": address, "pin": pin], host: host,
                         idempotencyKey: "app-\(UUID().uuidString)")
    }

    func beginWatchdog(address: String, pin: String, host: String) async throws -> Reply {
        try await intent("xosetup", params: ["phase": "watchdog", "address": address, "pin": pin], host: host,
                         idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// Begin onboarding a hypervisor on ONE chosen machine, pinning the
    /// certificate `xoprobe` saw there. The reply carries the key to seal the
    /// sign-in to, signed by the machine (SetupState).
    ///
    /// `trust` is "accepted" only when the certificate did not check out and
    /// the person was shown why and said so; the machine refuses to connect
    /// to such a certificate without it (src/fleet/host/xo-setup.js, the
    /// connect step). Nothing is sent for one that checks out: the word means
    /// a person accepted something, and nobody was asked.
    ///
    /// `plain` is the other thing a person can accept: no HTTPS at all. It
    /// goes as `plain: accepted` with NO pin, because there is no certificate
    /// to pin, and the machine then signs the job's key over an empty pin
    /// (XOSetupKey). A begin with neither a pin nor `plain` is refused by the
    /// fleet, and the screen never sends one: either there is a certificate,
    /// or the person said to go without.
    ///
    /// `relay` is the relay this phone carries for a machine that reached the
    /// address only through it: the job then runs on that machine and every
    /// connection it makes goes through this phone, as TLS it opens itself.
    func beginSetup(address: String, pin: String?, host: String, trust: String? = nil, plain: Bool = false, relay: String? = nil) async throws -> Reply {
        var params = ["phase": "begin", "address": address]
        if let pin { params["pin"] = pin }
        if let trust { params["trust"] = trust }
        if plain { params["plain"] = "accepted" }
        if let relay { params["relay"] = relay }
        return try await intent("xosetup", params: params, host: host, idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// The admin sign-in, sealed on this phone to the job's key as
    /// `epk.iv.ct`. The coordinator routes it to the machine that answered
    /// `begin`, whatever host is named here, so none is.
    ///
    /// NEVER HELD, for the reason `setupToken` gives: the outbox writes what it
    /// holds to disk, and a sealed sign-in replayed into a job that has ended
    /// is a credential on a disk for nothing.
    func runSetup(job: String, sealed: String) async throws -> Reply {
        try await intent("xosetup", params: ["phase": "run", "job": job, "sealed": sealed],
                         idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// The person's choice for a policy job, sealed on this phone to the
    /// job's key as `epk.iv.ct` once they have seen the pool (XOPolicy).
    /// Never held, for the reason `runSetup` gives, and because the machine
    /// stops waiting for it after ten minutes: a choice replayed later lands
    /// on a job that has let go, or on nothing.
    func setupPolicy(job: String, sealed: String) async throws -> Reply {
        try await intent("xosetup", params: ["phase": "policy", "job": job, "sealed": sealed],
                         idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// Where the job has got to, for a screen that is open.
    func setupStatus(job: String) async throws -> Reply {
        try await intent("xosetup", params: ["phase": "status", "job": job], idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// Stop between steps.
    func cancelSetup(job: String) async throws -> Reply {
        try await intent("xosetup", params: ["phase": "cancel", "job": job], idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// What the coordinator answers when a Live Activity's push token is
    /// registered: where the job already is, so an activity that starts late
    /// starts right.
    struct SetupActivityRegistration: Codable {
        let ok: Bool?
        let text: String?
        let hostId: String?
        let progress: SetupState?
    }

    /// Tell the coordinator where this job's Live Activity updates go: the
    /// activity's push token, hex. Only the job's owner may.
    ///
    /// A REFUSAL IS AN ANSWER HERE, NOT A THROW: the coordinator sends it as
    /// a 4xx with `ok: false` in the body, and `send` throws only on a 401 or
    /// on not reaching the fleet at all. Nobody shows the sentence either
    /// way. The caller (XOSetupActivities) skips the answer and keeps the
    /// activity where it was, because the screen keeps polling and the job
    /// keeps running without the Lock Screen.
    func registerSetupActivity(job: String, token: String) async throws -> SetupActivityRegistration {
        let data = try await post("/api/xosetup/activity", body: ["job": job, "token": token])
        return try JSONDecoder().decode(SetupActivityRegistration.self, from: data)
    }

    /// Forget a stored credential. Does NOT revoke it at the provider.
    func unlink(host: String? = nil, provider: String, scope: Scope = .me) async throws -> Reply {
        var params = ["provider": provider]
        if scope == .host { params["scope"] = "host" }
        return try await intent("unlink", params: params, host: host)
    }

    enum Scope: String { case me, host }

    func resume(_ name: String, choice: String? = nil, host: String? = nil) async throws -> Reply {
        var params = ["name": name]
        if let choice { params["choice"] = choice }
        return try await intent("resume", params: params, host: host)
    }

    /// Hand APNs' device token to the coordinator so it can wake this phone.
    ///
    /// The token arrives as Data from the system and must be hex — sending the
    /// Data's description is the classic mistake, and produces a registration
    /// that silently never delivers.
    /// The last lines of a session's pane — what it is actually doing.
    ///
    /// The verb that makes the app more than a list of names. Everything else
    /// tells you a session exists; this tells you whether it is stuck.
    func peek(_ name: String, host: String? = nil) async throws -> Reply {
        try await intent("peek", params: ["name": name], host: host)
    }

    // MARK: - The workspace
    //
    // Five calls rather than one taking an operation, matching the five verbs.
    // Every one names a session, because a workspace belongs to one — there is
    // no fleet-wide filesystem here and nothing addresses one.
    //
    // The host is carried explicitly on all of them. A session lives on ONE
    // box, and a browse that fanned out would be reading a directory that
    // exists on two machines with different contents in it.

    /// List one directory. Paths are relative to the workspace root; empty is
    /// the root itself.
    func files(_ name: String, path: String = "", host: String? = nil) async throws -> Reply {
        var params = ["name": name]
        if !path.isEmpty { params["path"] = path }
        return try await intent("files", params: params, host: host)
    }

    /// Read a text file. The host refuses binary and anything over 256KB, and
    /// says which — so the app shows its reason rather than an empty screen.
    func readFile(_ name: String, path: String, host: String? = nil) async throws -> Reply {
        try await intent("readfile", params: ["name": name, "path": path], host: host)
    }

    /// Write a file, creating it and any missing directories.
    func writeFile(_ name: String, path: String, content: String, host: String? = nil) async throws -> Reply {
        try await intent("writefile", params: ["name": name, "path": path, "content": content], host: host)
    }

    /// Copy within the workspace. Both ends are confined by the host.
    func copyFile(_ name: String, path: String, to: String, host: String? = nil) async throws -> Reply {
        try await intent("copyfile", params: ["name": name, "path": path, "to": to], host: host)
    }

    /// Delete. NOT recoverable — `forget` is the recoverable one and takes the
    /// whole workspace, which is why the UI asks before calling this.
    func deleteFile(_ name: String, path: String, host: String? = nil) async throws -> Reply {
        try await intent("deletefile", params: ["name": name, "path": path], host: host)
    }

    /// Forget a session and delete its volumes. Not undoable, which is why the
    /// UI asks first.
    /// Stop a session and put it in the bin. Recoverable — see `restore`.
    func forget(_ name: String, host: String? = nil) async throws -> Reply {
        try await intent("forget", params: ["name": name], host: host)
    }

    /// Take a forgotten session back out of the bin.
    ///
    /// The volumes were never deleted, so this is a record move: the
    /// conversation and the workspace come back exactly as they were. Pinned
    /// to the box still holding them, which the coordinator resolves.
    func restore(_ name: String, host: String? = nil) async throws -> Reply {
        try await intent("restore", params: ["name": name], host: host)
    }

    /// Delete for good. What `forget` used to do, kept as its own word.
    func purge(_ name: String, host: String? = nil) async throws -> Reply {
        try await intent("purge", params: ["name": name], host: host)
    }

    /// Ask the coordinator to send this device a notification now.
    ///
    /// Push fails silently by nature: a registration that never arrived and a
    /// provider that is not configured look identical from a phone, which is
    /// to say they look like nothing at all. This is the only way to find out
    /// before the notification that matters.
    func testPush(token: Data?) async throws -> Reply {
        var body: [String: Any] = [:]
        if let token { body["token"] = token.map { String(format: "%02x", $0) }.joined() }
        let data = try await post("/api/devices/test", body: body)
        let decoded = try JSONDecoder().decode(Reply.self, from: data)
        return decoded
    }

    /// Spend an ID token for a credential of this device's own.
    ///
    /// The reply is the ONLY time the credential exists in full — the
    /// coordinator keeps a hash. Losing it means signing in again, which is the
    /// correct cost: a coordinator that could tell you an existing credential
    /// is a coordinator that could be made to.
    func signIn(idToken: String, deviceName: String) async throws -> (token: String, email: String) {
        let data = try await post(
            "/api/session",
            body: ["idToken": idToken, "deviceName": deviceName],
            authenticated: false
        )
        struct Issued: Codable {
            struct Client: Codable { let name: String? }
            let ok: Bool?
            let text: String?
            let token: String?
            let client: Client?
        }
        let reply = try JSONDecoder().decode(Issued.self, from: data)
        guard reply.ok == true, let token = reply.token else {
            throw FleetError.message(reply.text ?? "The sign-in was refused.")
        }
        // The name it chose looks like "iPhone (someone@example.com)" — the
        // address inside it is what the app shows, so a phone signed into the
        // wrong account is visible rather than merely wrong.
        let email = reply.client?.name.flatMap(Self.emailIn) ?? ""
        return (token, email)
    }

    /// `Someone's iPhone (a@b.com)` -> `a@b.com`
    private static func emailIn(_ label: String) -> String? {
        guard let open = label.lastIndex(of: "("), let close = label.lastIndex(of: ")"), open < close else { return nil }
        let inner = String(label[label.index(after: open)..<close])
        return inner.contains("@") ? inner : nil
    }

    /// What every machine is reporting right now — state, account, version.
    ///
    /// /api/hosts, not /api/hosts/enrolled: enrolled is the membership list
    /// (fingerprints, who added it), this is what they are SAYING. The
    /// settings screen wants both and they answer different questions.
    func fleetHosts() async throws -> [FleetHost] {
        let data = try await get("/api/hosts")
        struct Reply: Codable { let hosts: [FleetHost]? }
        let hosts = try JSONDecoder().decode(Reply.self, from: data).hosts ?? []
        // What each box speaks, for whether this phone signs for the fleet
        // (SigningFleet): nil for one that has not said, which counts as older.
        SigningFleet.heard(boxes: Dictionary(hosts.map { ($0.hostId, $0.health?.`protocol`) }, uniquingKeysWith: { first, _ in first }),
                           at: settings.coordinatorURL)
        return hosts
    }

    /// The fleet this phone signs for when what it signs can reach `boxes`
    /// (`["*"]` for wherever the fleet places it), or nil to sign v1, as
    /// before protocol 27. SigningFleet has the rule; this asks the fleet for
    /// what it has not said in the last ten minutes. A read that fails is no
    /// answer, and then nothing is signed for a fleet (C-5).
    func signingFleet(for boxes: [String]) async -> String? {
        let here = settings.coordinatorURL
        // A FAILED READ IS NOT "NO FLEET": nothing is recorded, nothing is
        // signed for a fleet this once (C-5), and the next ask tries again.
        if !SigningFleet.knowsFleet(at: here) { _ = try? await me() }
        guard let fleet = SigningFleet.fleet(at: here) else { return nil }
        if !SigningFleet.knowsBoxes(at: here) { _ = try? await fleetHosts() }
        return SigningFleet.choose(fleet: fleet, boxes: SigningFleet.speaks(boxes, at: here))
    }

    /// The fleets a grant to `boxes` is made for, one grant each
    /// (SigningFleet.forms): for every box, both ways while any is older than
    /// 27; for boxes named, the one way `signingFleet` chooses for them.
    func signingFleets(for boxes: [String]) async -> [String?] {
        guard boxes.contains("*") else { return [await signingFleet(for: boxes)] }
        let here = settings.coordinatorURL
        // A FAILED READ IS NOT "NO FLEET": nothing is recorded, nothing is
        // signed for a fleet this once (C-5), and the next ask tries again.
        if !SigningFleet.knowsFleet(at: here) { _ = try? await me() }
        guard let fleet = SigningFleet.fleet(at: here) else { return [nil] }
        if !SigningFleet.knowsBoxes(at: here) { _ = try? await fleetHosts() }
        return SigningFleet.forms(fleet: fleet, boxes: SigningFleet.speaks(boxes, at: here))
    }

    /// What a request the fleet places is delegated with, signed for `fleet`
    /// (nil is v1): exactly this verb with exactly these parameters, to
    /// whichever box it lands on, for ten minutes; and a start held until the
    /// machine a provision makes has joined, for an hour, over the fields the
    /// coordinator keeps of it. A start as a member names that member.
    /// What the fleet keeps of a start held until a new machine has joined
    /// (`HELD_START_KEYS`), which is what the grant for that start is made
    /// over. A checkpoint setting is among them: a grant that did not name
    /// it would not cover it, and the machine would refuse the start.
    static let heldStartKeys = ["title", "brief", "mode", "task", "checkpointBranch", "checkpointEvery", "checkpointPublic"]

    private func placedGrants(fleet: String?, verb: String, match: [String: Any], startsAs: String, extra: [String: Any]) -> [[String: Any]] {
        let signing = DeviceSigning(settings: settings, fleet: fleet)
        var made: [[String: Any]] = []
        if let d = signing.delegation(verbs: [verb], hosts: ["*"], match: match, lifetime: 600,
                                      members: startsAs.isEmpty ? [] : [startsAs]) { made.append(d) }
        if verb == "provision", let start = extra["start"] as? [String: String] {
            let kept = start.filter { Self.heldStartKeys.contains($0.key) && !$0.value.isEmpty }
            if let d = signing.delegation(verbs: ["start"], hosts: ["*"], match: kept, lifetime: 3600) { made.append(d) }
        }
        return made
    }

    /// Grants made the other way beside the ones a request carries, kept for
    /// this person ahead of it (`POST /api/delegations`), so the request
    /// stays within the two grants the fleet keeps from one. A grant that is
    /// not kept, the fleet's allowance being full, leaves the boxes it was
    /// for to refuse what it would have carried, as before it was made.
    private func keepBeside(_ grants: [[String: Any]]) async {
        for d in grants { _ = try? await post("/api/delegations", body: ["delegation": d]) }
    }

    /// GRANTS THAT STAND ON THEIR OWN, NOT CARRIED WITH A REQUEST (allowMCP,
    /// setVMStandby): the ones asked for kept first, and the other way beside
    /// them after, once those are kept. The other way round, an allowance
    /// with room for one more kept the grant made without the fleet and
    /// refused the one asked for (`too_many`), which left an MCP client with
    /// a grant only the boxes below 27 read. Now what was asked for stands
    /// whatever happens to the other, which is kept if there is room.
    ///
    /// A grant carried with a request (`keepBeside`) is the other way round
    /// on purpose: the other form has to be kept before the request it is
    /// for arrives, and both are short, which make room by giving way rather
    /// than being refused (delegations.js `put`).
    ///
    /// `keep` keeps one and says what the fleet answered. The answer here is
    /// the first refusal of what was asked for, or what keeping the last of
    /// it said; nothing beside is kept after a refusal. The same on Android.
    static func keepAskedFirst(
        _ asked: [[String: Any]], beside: [[String: Any]],
        keep: ([String: Any]) async throws -> Reply
    ) async throws -> Reply? {
        var said: Reply? = nil
        for d in asked {
            let answer = try await keep(d)
            if answer.ok != true { return answer }
            said = answer
        }
        for d in beside { _ = try? await keep(d) }
        return said
    }

    /// Keep one grant for this person (`POST /api/delegations`), with what the fleet said.
    private func keepGrant(_ d: [String: Any]) async throws -> Reply {
        try JSONDecoder().decode(Reply.self, from: try await post("/api/delegations", body: ["delegation": d]))
    }

    /// The machines in this fleet, and their key fingerprints.
    func enrolledHosts() async throws -> [Host] {
        let data = try await get("/api/hosts/enrolled")
        struct Reply: Codable { let hosts: [Host]? }
        return try JSONDecoder().decode(Reply.self, from: data).hosts ?? []
    }

    /// Mint a six-digit pin for a machine to join with.
    ///
    /// This is how a host gets in now: no shared token to copy, one pin, ten
    /// minutes, single use.
    /// - Parameter ephemeral: admits a host that is EXPECTED to vanish — a CI
    ///   runner. Decided here, when the pin is minted, rather than claimed by
    ///   the host: a machine that could declare itself temporary is a machine
    ///   that could decline to be cleaned up. See docs/ephemeral-hosts.md.
    /// - Parameter hostId: BINDS the pin to one machine's name, which is what
    ///   readmitting or re-keying an existing host requires. An unbound pin is
    ///   handed out to ADD a box and must not be spendable on taking over one
    ///   that already exists — so the coordinator refuses both cases unless the
    ///   pin names the host.
    /// - Parameter readmit: additionally permits bringing back a host that was
    ///   revoked, so that undoing a removal is a decision somebody makes rather
    ///   than a side effect of holding a pin.
    /// - Parameter runAs: the local account the machine is to run as (RunAs).
    ///   Trimmed here, and left out of the request when blank: an absent key
    ///   is today's behaviour, whoever runs the line. The coordinator checks
    ///   the name again, and its refusal (400, or 409 where it has no install
    ///   command to carry it) arrives with no code and its own sentence, which
    ///   is what this throws.
    func mintHostPin(ephemeral: Bool = false, hostId: String? = nil, readmit: Bool = false, runAs: String? = nil) async throws -> MintedPin {
        /// A dictionary rather than a struct because the optional keys are
        /// omitted entirely when absent — sending `hostId: null` would bind the
        /// pin to nothing and read, on the wire, as somebody having meant to.
        var body: [String: Any] = ["kind": "host", "ephemeral": ephemeral]
        if let hostId, !hostId.isEmpty {
            body["hostId"] = hostId
            body["readmit"] = readmit
        }
        let account = RunAs.trimmed(runAs ?? "")
        if !account.isEmpty { body["runAs"] = account }
        let data = try await post("/api/enroll", body: body)
        struct Reply: Codable { let ok: Bool?; let code: String?; let text: String?; let install: String?; let runAs: String? }
        let reply = try JSONDecoder().decode(Reply.self, from: data)
        guard let code = reply.code else { throw FleetError.message(reply.text ?? "Could not mint a pin.") }
        return MintedPin(
            code: code,
            install: reply.install,
            runAs: reply.runAs,
            accountDropped: RunAs.dropped(sent: account.isEmpty ? nil : account, echoed: reply.runAs)
        )
    }

    /// A pin, and — when the coordinator publishes an installer — the one line
    /// that installs a fresh box and joins it with that pin. `install` is nil
    /// on a coordinator that does not (its /install answers 404, so the line
    /// would too) and on an older coordinator that omits the field; the screen
    /// then shows the two-step form and nothing that would fail. C-5.
    ///
    /// `runAs` is the account the reply says the code carries, nil for none.
    /// `accountDropped` is true when one was sent and the reply did not echo
    /// it: an older coordinator, whose install line would run as whoever
    /// pastes it, so the screen shows no install line (RunAs.dropped).
    struct MintedPin {
        let code: String
        let install: String?
        let runAs: String?
        let accountDropped: Bool
    }

    /// A join token waiting to be used, as GET /api/join-tokens lists it: the
    /// machine it will add and until when. Nothing of the token itself.
    struct WaitingJoin: Codable, Identifiable, Hashable {
        let id: String
        let hostId: String
        let runAs: String?
        let expiresAt: Double
    }

    /// The join tokens waiting, or nil when this fleet offers none to make.
    ///
    /// NIL IS "NOT OFFERED", the C-2 answer: an older fleet answers 404 and a
    /// failed request answers nothing, and either way Add a machine draws no
    /// Set up a machine later rather than a section that errors on tap.
    func joinTokens() async throws -> [WaitingJoin]? {
        let (data, status) = try await exchange("GET", "/api/join-tokens", body: nil)
        guard status == 200 else { return nil }
        struct Reply: Codable { let ok: Bool?; let tokens: [WaitingJoin]? }
        guard let reply = try? JSONDecoder().decode(Reply.self, from: data), reply.ok == true else { return nil }
        return reply.tokens
    }

    /// A join token just made, with the two ways to use it. `install` and
    /// `cloudInit` are nil when the fleet publishes no installer, and when an
    /// account was sent and not echoed (RunAs.dropped): a command that would
    /// install the machine as somebody else is not shown (C-5).
    struct MadeJoin {
        let id: String
        let token: String
        let hostId: String
        let runAs: String?
        let expiresAt: Double
        let install: String?
        let cloudInit: String?
    }

    /// Make a join token for one new machine (POST /api/join-tokens). Its
    /// refusals arrive as the fleet's own sentence, which is what this throws.
    func makeJoinToken(hostId: String, hours: Int, runAs: String? = nil) async throws -> MadeJoin {
        var body: [String: Any] = ["hostId": JoinToken.trimmed(hostId), "hours": hours]
        let account = RunAs.trimmed(runAs ?? "")
        if !account.isEmpty { body["runAs"] = account }
        let data = try await post("/api/join-tokens", body: body)
        struct Reply: Codable {
            let ok: Bool?; let text: String?; let id: String?; let token: String?; let hostId: String?
            let runAs: String?; let expiresAt: Double?; let install: String?; let cloudInit: String?
        }
        let reply = try JSONDecoder().decode(Reply.self, from: data)
        guard let token = reply.token, JoinToken.isToken(token), let id = reply.id, let name = reply.hostId, let until = reply.expiresAt else {
            throw FleetError.message(reply.text ?? "Could not make a join token.")
        }
        let dropped = RunAs.dropped(sent: account.isEmpty ? nil : account, echoed: reply.runAs)
        let install = dropped ? nil : JoinToken.checkedInstall(reply.install, token: token)
        return MadeJoin(
            id: id,
            token: token,
            hostId: name,
            runAs: dropped ? nil : reply.runAs,
            expiresAt: until,
            install: install,
            cloudInit: install == nil ? nil : JoinToken.cloudInit(reply: reply.cloudInit, install: install, token: token)
        )
    }

    /// Cancel a waiting join token by its listed id. Answers the fleet's sentence when it refused.
    func cancelJoinToken(id: String) async throws -> String? {
        let (data, status) = try await exchange("DELETE", "/api/join-tokens/\(id)", body: nil)
        if status == 200 { return nil }
        struct Reply: Codable { let text: String? }
        return (try? JSONDecoder().decode(Reply.self, from: data))?.text ?? "Could not cancel it."
    }

    /// Remove a machine from the fleet. It is disconnected as well as revoked —
    /// a revoked host with a live socket is still in the fleet.
    /// Somebody the admin has let into this fleet.
    ///
    /// An invitation is NOT a credential. It is permission to attempt a
    /// sign-in, and the sign-in still has to produce a verified email from a
    /// provider the coordinator trusts — so there is nothing here to redeem,
    /// replay, or steal into an account.
    struct Invite: Codable, Identifiable, Hashable {
        let email: String
        let invitedBy: String?
        let at: Double?
        let note: String?
        var id: String { email }
    }

    func invites() async throws -> [Invite] {
        let data = try await get("/api/invites")
        struct Reply: Codable { let invites: [Invite]? }
        return try JSONDecoder().decode(Reply.self, from: data).invites ?? []
    }

    func invite(_ email: String, note: String? = nil) async throws -> Reply {
        var body: [String: Any] = ["email": email]
        if let note, !note.isEmpty { body["note"] = note }
        return try JSONDecoder().decode(Reply.self, from: try await send("POST", "/api/invites", body: body))
    }

    func uninvite(_ email: String) async throws -> Reply {
        // THE ADDRESS IN THE BODY, as `invite` sends it, never in the URL:
        // a path is what proxies, servers and crash reports log.
        return try JSONDecoder().decode(Reply.self, from: try await send("DELETE", "/api/invites", body: ["email": email]))
    }

    /// Who may sign in to this fleet and what it is called, and where both
    /// are kept (GET /api/settings, for its admins; FleetSettings.swift).
    struct FleetSettings: Codable, Hashable {
        /// Whole addresses, and `@domain` for everybody at one.
        let allow: [String]?
        let name: String?
        /// `fleet`: the fleet keeps its own and its admins change them here.
        /// `environment`: they are the deployment's settings, changed where
        /// it is deployed, and a change here is refused. Anything else is
        /// cannot tell.
        let from: String?

        /// Whether the fleet takes a change from here (C-2).
        var changeable: Bool { from == "fleet" }
    }

    /// What a change answers: the settings as they are now, and the fleet's
    /// sentence about it, or its refusal.
    struct FleetSettingsReply: Codable {
        let ok: Bool?
        let settings: FleetSettings?
        let text: String?
    }

    /// The fleet's settings, or nil from a coordinator older than them, which
    /// has no such route (404) and so nothing to show or change. A refusal,
    /// or a reply without them, is thrown in the fleet's own words: could not
    /// load is never shown as an empty list (C-5).
    func fleetSettings() async throws -> FleetSettings? {
        let (data, status) = try await exchange("GET", "/api/settings", body: nil)
        if status == 404 { return nil }
        let reply = try? JSONDecoder().decode(FleetSettingsReply.self, from: data)
        if let shown = reply?.settings { return shown }
        throw FleetError.message(reply?.text ?? "No list of who may sign in came back (HTTP \(status)).")
    }

    /// Replace who may sign in with `allow`, the whole list.
    func setSignInAllow(_ allow: [String]) async throws -> FleetSettingsReply {
        try JSONDecoder().decode(FleetSettingsReply.self, from: try await send("PUT", "/api/settings/allow", body: ["allow": allow]))
    }

    /// Give the fleet `name`, the one an invitation calls it.
    func setFleetName(_ name: String) async throws -> FleetSettingsReply {
        try JSONDecoder().decode(FleetSettingsReply.self, from: try await send("PUT", "/api/settings/name", body: ["name": name]))
    }

    func revokeHost(_ hostId: String) async throws -> Reply {
        let data = try await send("DELETE", "/api/hosts/\(hostId)", body: nil)
        return try JSONDecoder().decode(Reply.self, from: data)
    }

    /// WHICH DEVICES CAN REACH THIS FLEET. Never a credential — the coordinator
    /// keeps a hash, which is what makes them worth hashing.
    ///
    /// Documented on both coordinators since devices existed, implemented by
    /// neither app: a phone that was lost could be revoked only by somebody
    /// with a terminal, which is the one thing this product exists not to
    /// require. Sign-in mints one of these per device on purpose — so that
    /// revoking one leaves every other alone — and that is worth nothing while
    /// nobody can see the list.
    func clients() async throws -> [Client] {
        let data = try await get("/api/clients")
        struct Reply: Codable { let clients: [Client]? }
        return try JSONDecoder().decode(Reply.self, from: data).clients ?? []
    }

    /// Who this credential is, and whether the fleet treats them as an admin.
    ///
    /// The same flag the coordinator's destructive-route guard reads, so a row
    /// drawn from it cannot disagree with the refusal. Throws on an older
    /// coordinator that does not serve it, which leaves the answer unknown.
    func me() async throws -> (email: String?, admin: Bool) {
        let data = try await get("/api/me")
        struct Reply: Codable { let email: String?; let admin: Bool? }
        // WHICH FLEET THIS IS (protocol 27), `fleet: { id, slug, origin }`,
        // for what this phone signs (SigningFleet). Read on its own, so a
        // malformed one costs the admin answer nothing, and kept as none
        // when absent: a coordinator with one fleet, or an older one.
        //
        // ONLY FROM AN ANSWER THAT IS JSON: a 200 that is not (a captive
        // portal's sign-in page, a proxy's) is no answer, and recording "no
        // fleet" from it signed every intent for no fleet. It throws, as a
        // failure does, and nothing is recorded; Android reads it the same.
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            throw FleetError.message("This fleet’s answer about who you are could not be read.")
        }
        let id = ((object["fleet"] as? [String: Any])?["id"] as? String).flatMap { $0.isEmpty || $0 == "null" ? nil : $0 }
        SigningFleet.heard(fleet: id, at: settings.coordinatorURL)
        let reply = try JSONDecoder().decode(Reply.self, from: data)
        // A reply without the field is an older coordinator's "no such route",
        // which is not an answer about this person.
        guard let admin = reply.admin else { throw FleetError.message("This fleet does not say who is an admin.") }
        return (reply.email, admin)
    }

    /// WHETHER THIS FLEET MOVED, from `GET /api/me` on its old address
    /// (`moved`, docs/tenancy.md "Moving to fltwrt.com"), and the fleet's
    /// id to check it against. Nil offer: nothing said, which is every
    /// fleet that did not move and every reply from the new address. A
    /// `moved` that is not in its shape is an offer no check passes, so it
    /// is said as cannot tell (Moving.follow).
    func movedOffer() async throws -> (offer: Moving.Offer?, fleetId: String?) {
        let data = try await get("/api/me")
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw FleetError.message("The reply could not be read.")
        }
        let fleetId = (object["fleet"] as? [String: Any])?["id"] as? String
        guard let moved = object["moved"] as? [String: Any] else { return (nil, fleetId) }
        let move = moved["move"] as? [String: Any] ?? [:]
        let signature = moved["signature"] as? String ?? ""
        return (Moving.Offer(move: move, signature: signature, retiresAt: (moved["retiresAt"] as? NSNumber)?.doubleValue), fleetId)
    }

    /// What still uses the fleet's old address, for its admin
    /// (`GET /api/moving`). The status beside the body: a coordinator from
    /// before the route answers 404, which is no move to show.
    func moving() async throws -> (data: Data, status: Int) {
        try await exchange("GET", "/api/moving", body: nil)
    }

    /// Ask one machine to follow the fleet to its new address (protocol 28).
    /// Signed by this phone, which says only that it asked: the coordinator
    /// writes the move the minter signed, and the machine checks it.
    func relocate(host: String) async throws -> Reply {
        try await intent("relocate", host: host)
    }

    /// What `GET /api/moving` answers once the fleet moved.
    struct MovingReply: Codable, Equatable {
        let ok: Bool?
        let moved: Bool?
        let from: String?
        let to: String?
        let since: Double?
        let retiresAt: Double?
        let hosts: [MovingHost]?
        let devices: [MovingClient]?
        let mcp: [MovingClient]?
    }

    /// A machine not seen at the new address since the move.
    struct MovingHost: Codable, Equatable, Identifiable {
        let hostId: String
        /// What it last said it speaks; nil when it has not said.
        let protocolVersion: Int?
        let lastLegacyAt: Double?
        let seenSinceMove: Bool?
        /// At 28 or above and connected: `relocate` can move it.
        let canMove: Bool?
        /// Below 28: the line that changes its address on the machine.
        let handEdit: String?
        var id: String { hostId }

        enum CodingKeys: String, CodingKey {
            case hostId, lastLegacyAt, seenSinceMove, canMove, handEdit
            case protocolVersion = "protocol"
        }
    }

    /// A phone or an MCP client not seen at the new address since the move.
    struct MovingClient: Codable, Equatable, Identifiable {
        let id: String
        /// What the phone or client called itself; nil when it said nothing.
        let name: String?
        let email: String?
        let lastLegacyAt: Double?
        let seenSinceMove: Bool?
    }

    /// A COPY OF THIS WHOLE FLEET, for its admin (`GET /api/tenant/export`,
    /// tenant-export.js). The status and the body as they came: the phone
    /// keeps the body byte for byte, and a 403 is an answer about this
    /// person, not a failure to reach anybody. FleetExport reads them.
    func tenantExport() async throws -> (data: Data, status: Int) {
        try await exchange("GET", "/api/tenant/export", body: nil)
    }

    // MARK: - a fleet of its own, as its admins look after it (protocol 29)
    //
    // Each with the status beside the body, as `moving` and `tenantExport`
    // are: a coordinator from before the route answers 404, and a refusal
    // carries its own sentence, and neither is the answer itself. What each
    // reply means is OperatorAccess's to say (OperatorAccess.swift).

    /// WHETHER THE OPERATOR MAY LOOK AT THIS FLEET (`GET /api/operator`),
    /// for any member: `applies` false where there is no operator at all.
    func operatorAccess() async throws -> (data: Data, status: Int) {
        try await exchange("GET", "/api/operator", body: nil)
    }

    /// Turn operator access on with a grant this phone signed
    /// (OperatorAccess.signed): `grant`, `sig`, `kid` and `key`.
    func grantOperator(_ signed: [String: Any]) async throws -> (data: Data, status: Int) {
        try await exchange("POST", "/api/operator", body: signed)
    }

    /// Turn operator access off now.
    func revokeOperator() async throws -> (data: Data, status: Int) {
        try await exchange("DELETE", "/api/operator", body: nil)
    }

    /// What the operator did here, newest first, for an admin: fifty rows, or
    /// the fifty before row `before`.
    func operatorAudit(before: Int? = nil) async throws -> (data: Data, status: Int) {
        try await exchange("GET", "/api/operator/audit?limit=50" + (before.map { "&before=\($0)" } ?? ""), body: nil)
    }

    /// WHETHER THIS FLEET IS BEING DELETED (`GET /api/tenant/deletion`), for
    /// any member; an admin confirms with POST and cancels with DELETE.
    func deletion() async throws -> (data: Data, status: Int) {
        try await exchange("GET", "/api/tenant/deletion", body: nil)
    }

    func confirmDeletion() async throws -> (data: Data, status: Int) {
        try await exchange("POST", "/api/tenant/deletion", body: [:])
    }

    func cancelDeletion() async throws -> (data: Data, status: Int) {
        try await exchange("DELETE", "/api/tenant/deletion", body: nil)
    }

    /// An admin asking the operator to delete this fleet, and withdrawing it.
    func askDeletion() async throws -> (data: Data, status: Int) {
        try await exchange("POST", "/api/tenant/delete-request", body: [:])
    }

    func withdrawDeletionAsk() async throws -> (data: Data, status: Int) {
        try await exchange("DELETE", "/api/tenant/delete-request", body: nil)
    }

    /// THE GITHUB ORGANIZATIONS THIS FLEET'S RUNNERS ARE GIVEN TOKENS FOR
    /// (`GET /api/github/orgs`), for an admin.
    func githubOrgs() async throws -> (data: Data, status: Int) {
        try await exchange("GET", "/api/github/orgs", body: nil)
    }

    /// Add one, with a GitHub sign-in made for this add alone, sealed to the
    /// minter's key with this fleet's id inside (Seal.orgProofAAD): the
    /// coordinator relays it unopened, and the minter exchanges the code,
    /// checks the account is an owner of the organization and that the app
    /// is installed there, revokes the token and keeps the organization.
    func addGitHubOrg(sealed: [String: String]) async throws -> (data: Data, status: Int) {
        try await exchange("POST", "/api/github/orgs", body: ["sealed": sealed])
    }

    func removeGitHubOrg(_ org: String) async throws -> (data: Data, status: Int) {
        let name = org.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? org
        return try await exchange("DELETE", "/api/github/orgs/\(name)", body: nil)
    }

    /// THE FLEET'S ID as `/api/me` says it, asked when it has not said in the
    /// last ten minutes (SigningFleet). Nil from a fleet that names none,
    /// and from a read that failed: nothing is made for a fleet then (C-5).
    ///
    /// A FAILED READ IS NOT "NO FLEET". It records nothing, and a fleet not
    /// known, or known as none, is asked again: a vault request sealed with
    /// no fleet is refused by a fleet of its own as if the app were old.
    func fleetId() async -> String? {
        let here = settings.coordinatorURL
        if !SigningFleet.knowsFleet(at: here) || SigningFleet.fleet(at: here) == nil { _ = try? await me() }
        return SigningFleet.fleet(at: here)
    }

    /// The fleet's id, or why it could not be read: the network's own words
    /// when /api/me did not come back, and nil for both when it said no fleet.
    func fleetIdOrWhy() async -> (id: String?, why: String?) {
        let here = settings.coordinatorURL
        if SigningFleet.knowsFleet(at: here), let id = SigningFleet.fleet(at: here) { return (id, nil) }
        // A reply that named the fleet and then failed a later check still
        // named it: what was heard wins over the failure.
        do { _ = try await me() } catch {
            if !SigningFleet.knowsFleet(at: here) { return (nil, error.localizedDescription) }
        }
        return (SigningFleet.fleet(at: here), nil)
    }

    /// Whether this coordinator said, in /api/me, that it names no fleet: a
    /// coordinator that holds one fleet, or one from before fleets. A read
    /// that failed is not that.
    func saysNoFleet() async -> Bool {
        let here = settings.coordinatorURL
        if !SigningFleet.knowsFleet(at: here) { _ = try? await me() }
        return SigningFleet.knowsFleet(at: here) && SigningFleet.fleet(at: here) == nil
    }

    /// What `GET /api/operator` answers.
    struct OperatorAccessReply: Codable, Equatable {
        let ok: Bool?
        /// False where this fleet has no operator: hidden.
        let applies: Bool?
        let on: Bool?
        /// `look` or `fix`.
        let level: String?
        let from: Double?
        let until: Double?
        let grantedBy: String?
        let text: String?
    }

    /// What `GET /api/operator/audit` answers.
    struct OperatorAuditReply: Codable {
        let ok: Bool?
        let rows: [OperatorAuditRow]?
        let more: Bool?
    }

    /// One thing done: by the operator under a grant, or an admin's grant,
    /// revoke or an expiry, which name nobody as the operator.
    struct OperatorAuditRow: Codable, Equatable, Identifiable {
        let seq: Int
        let at: Double
        /// The operator's address; nil on an admin's row.
        let by: String?
        let level: String?
        let route: String
        let target: String?
        let result: String
        /// The same read or refusal again within a minute is this one row:
        /// how many times, and when the last was.
        let count: Int?
        let lastAt: Double?
        var id: Int { seq }

        enum CodingKeys: String, CodingKey {
            case seq, at, level, route, target, result, count, lastAt
            case by = "operator"
        }
    }

    /// What the deletion routes answer.
    struct DeletionReply: Codable, Equatable {
        let ok: Bool?
        /// False for a fleet the coordinator was made for, and in single mode.
        let applies: Bool?
        let requested: DeletionAsk?
        let deleting: Deleting?
        let text: String?
    }

    /// An admin asked the operator to delete this fleet.
    struct DeletionAsk: Codable, Equatable {
        let at: Double?
        let by: String?
    }

    /// A deletion the operator scheduled: on `purgeAt`, unless an admin cancels.
    struct Deleting: Codable, Equatable {
        let at: Double?
        let purgeAt: Double
        let by: String?
        let confirmedBy: [String]?
        /// True from the moment the purge has begun: it can no longer be cancelled.
        let purging: Bool?
    }

    /// What the organization routes answer.
    struct GitHubOrgsReply: Codable, Equatable {
        let ok: Bool?
        /// False for the fleet the coordinator was made for, whose list is a setting.
        let applies: Bool?
        let orgs: [GitHubOrg]?
        let text: String?
    }

    struct GitHubOrg: Codable, Equatable, Identifiable {
        let org: String
        let addedBy: String?
        let addedAt: Double?
        var id: String { org }
    }

    /// Whether this fleet can start a temporary machine, and where from.
    ///
    /// The `runners` field of /api/hosts: the repository holding the runner
    /// workflows, or nil. NIL IS AN ANSWER — the coordinator knows it has no
    /// runner repository — and an older coordinator that omits the field
    /// means the same thing. Either way there is nowhere to start one and the
    /// control is not drawn, rather than drawn and refused on tap.
    func runners() async throws -> String? {
        try await runnersNow()?.repo
    }

    /// The same field, with whether a machine started now may be one of
    /// GitHub's larger ones. `large` false from a coordinator older than the
    /// setting, which refuses nothing and offered them before; offering
    /// fewer is the safe way round for a choice that costs money.
    struct RunnersNow: Codable {
        let repo: String?
        var large: Bool? = nil
    }

    /// The protocol this fleet says it speaks (`protocol` on `/api/hosts`),
    /// or nil from one that did not say. What a newer parameter is offered
    /// on: a fleet older than the parameter would take the request and drop
    /// it (Checkpoints.offer).
    func speaks() async throws -> Int? {
        let data = try await get("/api/hosts")
        struct Reply: Codable { let `protocol`: Int? }
        return try JSONDecoder().decode(Reply.self, from: data).`protocol`
    }

    func runnersNow() async throws -> RunnersNow? {
        let data = try await get("/api/hosts")
        struct Reply: Codable { let runners: RunnersNow? }
        guard let got = try JSONDecoder().decode(Reply.self, from: data).runners, got.repo != nil else { return nil }
        return got
    }

    /// A machine image on one of your pools: what a new machine from your own
    /// hypervisor is cloned from (docs/hypervisors.md, "Machines from your
    /// pool"). `template` is what `provision` takes.
    struct VMImage: Codable, Hashable, Identifiable {
        let template: String
        let name: String
        let pool: String?
        let poolName: String?
        let address: String
        let hosts: [String]
        /// The pool's networks a machine from it can go on besides the
        /// uplink; nil from a coordinator older than the choice.
        var networks: [Network]? = nil
        /// The pool's group networks, for machines that work together; nil
        /// from a coordinator older than them.
        var groups: [Network]? = nil
        /// The pool's labs (docs/hypervisors.md, "Labs"): networks of their
        /// own on its edge router, open or closed; nil from a coordinator
        /// older than labs, and empty when the pool has none.
        var labs: [Lab]? = nil
        /// Which hypervisor it is on: `proxmox`, or `xo` for Xen Orchestra;
        /// nil from a coordinator older than Proxmox, which is Xen Orchestra.
        /// `sandbox` is a place that is no hypervisor, and `provider` is
        /// its name.
        var kind: String? = nil
        var provider: String? = nil
        /// A `sandbox` image on one of your own machines, which makes a
        /// machine from it out of a container, and then `provider` is that
        /// machine's name (docs/api-engines.md, "A machine on a box of your
        /// own"). Nil from a coordinator older than those; a `sandbox` image
        /// without a `true` here is not read at all (`vmImages`).
        var own: Bool? = nil
        /// WHETHER A LASTING MACHINE CAN BE MADE FROM IT (protocol 32): its
        /// machines can have nested virtualization (`yes`), cannot (`no`,
        /// and `nestedWhy`), or nobody could tell (nil). And its disk, in GB.
        var nested: String? = nil
        var nestedWhy: String? = nil
        var nestedNode: String? = nil
        var disk: Int? = nil
        var id: String { template }
        /// On Proxmox VE, where a machine is behind the cluster's firewall and
        /// a lab is a network on the cluster, not on an edge router.
        var onProxmox: Bool { kind == "proxmox" }
        /// At a sandbox place, which is no hypervisor of yours: no network
        /// of yours to go on.
        var onSandbox: Bool { kind == "sandbox" }
        /// On one of your own machines. Only a `true` the fleet sent makes
        /// it so.
        var onOwnBox: Bool { onSandbox && own == true }

        /// Where a machine from it goes, in a word, exactly as the fleet
        /// says it (core.js, imageWhere): one of your own machines by its
        /// own name, and the kind of hypervisor otherwise.
        var whereWord: String {
            if onOwnBox { return provider ?? SandboxWords.ownUnnamed }
            return onProxmox ? "Proxmox" : "XCP-ng"
        }

        /// "New machine from Linux on deb132" for an image on one of your
        /// own machines in a picker; nil for an image on a hypervisor, which
        /// `label` says.
        var sandboxLabel: String? {
            onOwnBox ? "New machine from \(name) on \(whereWord)" : nil
        }

        /// The image as New session offers it. AN IMAGE ON ONE OF YOUR OWN
        /// MACHINES IS OFFERED WITH NO NETWORK, GROUP OR LAB, whatever was
        /// sent: a container there is on that machine's network, and a
        /// network, a group and a lab need a hypervisor, so there is no such
        /// choice to draw for it (C-2).
        var offered: VMImage {
            guard onSandbox else { return self }
            var out = self
            out.networks = nil
            out.groups = nil
            out.labs = nil
            return out
        }

        struct Network: Codable, Hashable, Identifiable {
            let id: String
            let name: String
        }

        struct Lab: Codable, Hashable, Identifiable {
            let id: String
            let name: String
            /// It reaches the internet; closed, only the fleet and Claude.
            let open: Bool
            /// No machine on it at the box's last look, and none just asked
            /// for: free is what the box saw, never assumed.
            let free: Bool
        }

        /// The first free lab of that kind, or nil when none is.
        func freeLab(open: Bool) -> Lab? { labs?.first { $0.open == open && $0.free } }

        /// "New machine from Fleetwright Ubuntu 24.04 on Proxmox", or "… on
        /// XCP-ng", for a picker. Asked: "Is it on proxmox or on xcp where is
        /// it going to go?" A Proxmox VE pool is always `fleetwright`, so its
        /// name told nothing, and the kind alone is enough: "if we need sub
        /// pickers from there we can do it". The coordinator says it the same
        /// way (core.js, imageWhere).
        var label: String { "New machine from \(name) on \(onProxmox ? "Proxmox" : "XCP-ng")" }
    }

    /// One of your hypervisors, of either kind, as the boxes holding its
    /// token last saw it: the `hypervisors` field of /api/hosts. A Proxmox
    /// VE cluster's token lives in the vault and on boxes alone, so this is
    /// how this phone knows one exists (docs/hypervisors.md, "One page").
    struct Hypervisor: Codable, Hashable, Identifiable {
        let address: String
        /// `proxmox`, or `xo` for Xen Orchestra. `sandbox` is a place that
        /// is no hypervisor, and then `provider` is its name.
        let kind: String
        var provider: String? = nil
        /// A `sandbox` place that is one of your own machines, making
        /// machines out of its own containers, and then `provider` is that
        /// machine's name (docs/api-engines.md, "A machine on a box of your
        /// own"). Nil from an older coordinator; a `sandbox` place without
        /// a `true` here is not read at all (`hypervisors`).
        var own: Bool? = nil
        let boxes: [Box]
        let pools: [String]?
        let version: String?
        /// Nil is no box could tell, never "supported".
        let supported: Bool?
        let fenced: Bool?
        let images: Int?
        let machines: Int?
        /// ITS OWN MACHINE (docs/proxmox.md, "A machine of its own"). Nil is
        /// no box said, from an older box or coordinator, never "none".
        var holder: OwnMachine? = nil
        /// ITS EDGE ROUTER (docs/proxmox.md, "The edge router"). Nil is no
        /// box said, never "none".
        var edge: Edge? = nil
        /// ITS LASTING MACHINES (protocol 32, docs/hypervisors.md "A lasting
        /// machine"). Nil is no box that could say did, never none, and
        /// then only `lastingWhy` is drawn; empty is none.
        var lasting: [LastingMachine]? = nil
        /// The machine to sign a `lasting` request for, nil when none can be asked.
        var lastingBy: String? = nil
        /// Why none can be made here, or nil when one can (LastingWords.why).
        var lastingWhy: String? = nil
        /// Whether its image's machines can nest, and where it was measured.
        var nested: Nested? = nil
        /// Whether its token may make a disk larger than the image's; nil is not said.
        var diskResize: Bool? = nil
        var id: String { "\(kind) \(address)" }

        struct LastingMachine: Codable, Hashable, Identifiable {
            let name: String
            var state: String? = nil
            var cpus: Int? = nil
            /// Bytes, as the hypervisor counts them.
            var memory: Double? = nil
            var disk: Double? = nil
            var network: String? = nil
            /// `edge`, `fence` or `chosen`.
            var behind: String? = nil
            var node: String? = nil
            var vmid: Int? = nil
            var madeAt: Double? = nil
            /// `yes`, `no` (not yet, or never), or `revoked`.
            var joined: String? = nil
            var id: String { name }
        }

        struct Nested: Codable, Hashable {
            var state: String? = nil
            var why: String? = nil
            var node: String? = nil
            var vendor: String? = nil
        }

        /// `false` from a box that looked and saw none, or the router.
        enum Edge: Codable, Hashable {
            case none
            /// `pair`: two of them, sharing the gateway (docs/proxmox.md, "Two of them").
            case there(running: Bool, blocks: Bool, pair: Bool)

            private struct Seen: Codable { let running: Bool?; let blocks: Bool?; let pair: Bool? }

            init(from decoder: Decoder) throws {
                let c = try decoder.singleValueContainer()
                if let seen = try? c.decode(Bool.self), seen == false { self = .none; return }
                let r = try c.decode(Seen.self)
                self = .there(running: r.running == true, blocks: r.blocks == true, pair: r.pair == true)
            }

            func encode(to encoder: Encoder) throws {
                var c = encoder.singleValueContainer()
                switch self {
                case .none: try c.encode(false)
                case let .there(running, blocks, pair): try c.encode(Seen(running: running, blocks: blocks, pair: pair))
                }
            }
        }
        var onProxmox: Bool { kind == "proxmox" }
        /// Not a hypervisor of yours at all: it has images and machines, and
        /// no pools, no version, no edge router and no machine of its own.
        var onSandbox: Bool { kind == "sandbox" }
        /// One of your own machines, which is a place of this kind: no key
        /// was kept for it, and its operator turns it on there. Only a
        /// `true` the fleet sent makes it so.
        var onOwnBox: Bool { onSandbox && own == true }

        /// `false` from a box that looked and saw none, or the machine.
        enum OwnMachine: Codable, Hashable {
            case none
            case there(name: String, running: Bool)

            private struct Named: Codable { let name: String; let running: Bool? }

            init(from decoder: Decoder) throws {
                let c = try decoder.singleValueContainer()
                if let seen = try? c.decode(Bool.self), seen == false { self = .none; return }
                let named = try c.decode(Named.self)
                self = .there(name: named.name, running: named.running == true)
            }

            func encode(to encoder: Encoder) throws {
                var c = encoder.singleValueContainer()
                switch self {
                case .none: try c.encode(false)
                case let .there(name, running): try c.encode(Named(name: name, running: running))
                }
            }
        }

        struct Box: Codable, Hashable {
            let hostId: String
            /// What that box last saw. Nil is "has not looked yet", never "no".
            let reachable: Bool?
            /// Why not, in the box's words: it could not reach the place, or,
            /// for one of your own machines and while `reachable` is true,
            /// it has no image to offer yet.
            let problem: String?
        }
    }

    /// Your hypervisors. Nil from a coordinator too old to send the field,
    /// which is cannot tell and not none.
    ///
    /// A `sandbox` place that is not one of your own machines is left out.
    /// This release makes machines at no other, so the phone cannot tell
    /// what one would be and draws nothing for it (C-5), as the fleet does
    /// (core.js). The same for an image (`vmImages`) and a machine
    /// (`vmMachines`).
    func hypervisors() async throws -> [Hypervisor]? {
        let data = try await get("/api/hosts")
        struct Reply: Codable { let hypervisors: [Hypervisor]? }
        return try JSONDecoder().decode(Reply.self, from: data).hypervisors?.filter { !$0.onSandbox || $0.onOwnBox }
    }

    /// The machine images you can start a machine from: the `vmImages` field
    /// of /api/hosts, one per image, from the boxes holding a pool token you
    /// kept in your vault. Empty is an answer (none of yours); an older
    /// coordinator omits the field, which reads the same.
    func vmImages() async throws -> [VMImage] {
        let data = try await get("/api/hosts")
        struct Reply: Codable { let vmImages: [VMImage]? }
        return (try JSONDecoder().decode(Reply.self, from: data).vmImages ?? []).filter { !$0.onSandbox || $0.onOwnBox }.map(\.offered)
    }

    /// A machine made on one of your pools, as the box holding the pool last
    /// saw it (docs/hypervisors.md, "Working a machine"). Every field but the
    /// name may be nil, and nil is CANNOT TELL: Xen Orchestra had not said,
    /// or the box had not looked since.
    /// One pool's edge routers, as the machine reading them last did
    /// (src/fleet/host/edge-watch.js). Every flag is true, false or nil, and
    /// nil is cannot tell.
    struct VMEdges: Codable, Hashable {
        let address: String
        /// The machine that read them.
        let hostId: String
        /// When, ms since the epoch.
        let at: Double
        /// Whether the machine holds the port the routers' log lines come to; nil from a machine before it said.
        let listening: Bool?
        let routers: [Router]
        /// What they logged lately, oldest first.
        let events: [Event]

        struct Router: Codable, Hashable {
            let name: String
            let address: String?
            let reached: Bool?
            /// master, backup or init on the uplink's shared address; nil for one router alone.
            let role: String?
            let dns: Bool?
            let gateway: Bool?
            let leases: Int?
            /// Measured by a router built to (edge-router.js, MEASURED): its way out's latency (ms) and loss (percent), the names answered and refused since `since`, and the names refused most. Nil before that, and nil is cannot tell.
            let delay: Double?
            let loss: Double?
            let answered: Int?
            let blocked: Int?
            let since: Double?
            let topBlocked: [Refused]?
            let heardAt: Double?
            let problem: String?
            /// Bytes of memory the hypervisor gives it, and the bytes the machine reading it would build it with (EDGE.memory in edge-router.js). Nil is not read, or a machine from before it said either, and nil is cannot tell.
            let memory: Double?
            let needs: Double?

            /// IT HAS LESS MEMORY THAN IT NEEDS, which it crashes with: the
            /// one thing its page offers a fix for. Only when both numbers
            /// were read. Either one missing is cannot tell, which is never
            /// short and never fine (C-5), so nothing is drawn for it.
            var short: Bool {
                guard let memory, let needs else { return false }
                return memory < needs
            }
        }

        struct Refused: Codable, Hashable {
            let name: String
            let count: Int
        }

        struct Event: Codable, Hashable {
            let at: Double
            let router: String
            let kind: String
            let text: String
        }
    }

    struct VMMachine: Codable, Hashable, Identifiable {
        let name: String
        /// Its id in Xen Orchestra, for the console link.
        let vm: String?
        /// Xen Orchestra's power state: Running, Halted, Suspended, Paused.
        let state: String?
        let ip: String?
        /// When it is removed, ms since the epoch.
        let until: Double?
        let madeAt: Double?
        let cpus: Int?
        /// Bytes.
        let memory: Double?
        let image: String?
        let network: String?
        /// What it sent and received, as the hypervisor counted it; nil is
        /// cannot tell, and a stopped machine has none.
        let net: Traffic?
        /// The group network it is also on, by name, and its address there;
        /// nil when it is in none, or from an older coordinator.
        var group: String? = nil
        var groupIp: String? = nil
        /// The lab it is in, and whether that lab is open; nil when it is in
        /// none, or from an older coordinator.
        var lab: InLab? = nil
        /// The Xen Orchestra it is on.
        let address: String
        /// Kept ready, and not yet taken by a session; nil from an older coordinator.
        var standby: Bool? = nil
        /// `proxmox`, or `xo` for Xen Orchestra; nil from a coordinator older
        /// than Proxmox VE, which is Xen Orchestra. On Proxmox VE, the node
        /// and number its own console is opened by. `sandbox` is a machine
        /// at a place that is no hypervisor, and then `provider` is that
        /// place's name.
        var kind: String? = nil
        var provider: String? = nil
        /// A `sandbox` machine that is a container on one of your own
        /// machines, and then `provider` is that machine's name. Nil from
        /// an older coordinator; a `sandbox` machine without a `true` here
        /// is not read at all (`vmMachines`).
        var own: Bool? = nil
        var node: String? = nil
        var vmid: Int? = nil
        var id: String { name }

        var onProxmox: Bool { kind == "proxmox" }
        /// At a sandbox place, which is no hypervisor of yours: it has a
        /// state and a timer, and no console, address, restart or size.
        var onSandbox: Bool { kind == "sandbox" }
        /// A container on one of your own machines (docs/api-engines.md, "A
        /// machine on a box of your own"): the short page, in its own words.
        /// Only a `true` the fleet sent makes it so.
        var onOwnBox: Bool { onSandbox && own == true }
        /// Which of your own machines a container is on, by the name the
        /// fleet sent.
        var providerName: String { provider ?? SandboxWords.ownUnnamed }

        /// The hypervisor's own name for itself, which is where its console
        /// opens and where you sign in.
        var hypervisorName: String { onProxmox ? "Proxmox VE" : "Xen Orchestra" }

        struct InLab: Codable, Hashable {
            let name: String
            let open: Bool
        }

        /// Bytes a second through the machine's network interfaces, one point
        /// an interval, oldest first, as Xen Orchestra's `vm.stats` counted
        /// them. A nil point is a sample nobody counted, never a zero.
        struct Traffic: Codable, Hashable {
            /// Seconds between points.
            let interval: Double
            /// When the newest point was counted, ms since the epoch.
            let end: Double
            let rx: [Double?]
            let tx: [Double?]

            /// The whole span the points cover, in minutes.
            var minutes: Int { Int((Double(rx.count) * interval / 60).rounded()) }
            /// Bytes over the span: each counted point times its interval.
            var received: Double { rx.compactMap { $0 }.reduce(0, +) * interval }
            var sent: Double { tx.compactMap { $0 }.reduce(0, +) * interval }
            /// Points neither side counted.
            var gaps: Int { zip(rx, tx).filter { $0.0 == nil && $0.1 == nil }.count }
        }

        /// The console in Xen Orchestra's own web UI, which signs you in
        /// there, so it needs no token on this phone: what the machine's
        /// page offers where this phone does not hold the pool's token. Where
        /// it does, the page opens the console in the app (VMConsoleView).
        ///
        /// ON PROXMOX VE it is that one's own noVNC console, by node and
        /// number (`?console=kvm&novnc=1`): Xen Orchestra's path on a Proxmox
        /// VE address opened its web interface at no machine at all.
        var consoleURL: URL? {
            guard !address.isEmpty else { return nil }
            if onProxmox {
                guard let node, let vmid else { return nil }
                var parts = URLComponents(string: "https://\(address)/")
                parts?.queryItems = [
                    URLQueryItem(name: "console", value: "kvm"), URLQueryItem(name: "novnc", value: "1"),
                    URLQueryItem(name: "vmid", value: String(vmid)), URLQueryItem(name: "node", value: node),
                ]
                return parts?.url
            }
            guard let vm else { return nil }
            return URL(string: "https://\(address)/#/vms/\(vm)/console")
        }

        /// `ssh fleetwright@192.168.1.40`, or nil without an address.
        var sshCommand: String? { ip.map { "ssh fleetwright@\($0)" } }

        /// The longest a machine lives, from when it was made (xo-pools.js).
        static let maxMinutes = 350
    }

    /// What you keep ready on your hypervisor (docs/hypervisors.md, "Machines
    /// kept ready"): an image, how many, its network, and how many are ready
    /// now and being made.
    struct VMStandby: Codable, Hashable {
        let template: String
        let count: Int
        let network: String?
        let ready: Int
        let starting: Int
        /// When the oldest one being made was asked for, in epoch
        /// milliseconds; nil when none is, and from an older coordinator.
        var since: Double? = nil
        /// Why the last one did not come, kept until one does.
        var failed: Failure? = nil

        struct Failure: Codable, Hashable {
            let at: Double
            let text: String
            /// Which way it failed (vm-standby.js): `not_joined`, `refused`
            /// or `unreachable`, worded by ReasonWords.standby, with `text`
            /// under Details. Nil from an older coordinator shows the text.
            var code: String? = nil

            /// The line's word, or the sentence where there is none.
            var word: String { ReasonWords.standby(code) ?? text }
        }
    }

    /// The pools' own machines waiting on you: the names the fleet holds for
    /// the ones your policy jobs made, each with the requests made under it
    /// (HolderJoin). An older coordinator has no such route; that is none.
    func holders() async throws -> [HolderJoin.Waiting] {
        let data = try await get("/api/holders")
        struct Reply: Decodable { let holders: [HolderJoin.Waiting]? }
        return (try? JSONDecoder().decode(Reply.self, from: data))?.holders ?? []
    }

    /// A PIN AND A NAME for a Proxmox VE cluster's own machine this phone's
    /// own setup of the node is about to make, reserved for `address`, the
    /// one its line will carry (docs/proxmox.md, "A machine of its own").
    func holderPin(address: String) async throws -> (pin: String, hostId: String) {
        struct Given: Decodable { let ok: Bool?; let pin: String?; let hostId: String?; let text: String? }
        let given = try JSONDecoder().decode(Given.self, from: try await post("/api/holders", body: ["address": address]))
        guard given.ok == true, let pin = given.pin, let hostId = given.hostId else {
            throw FleetError.message(given.text ?? "Your fleet gave no pin for the cluster’s own machine. Update it, or set the cluster up without one.")
        }
        return (pin, hostId)
    }

    /// Let one in, by the key of the request this phone checked: it joins
    /// the fleet. Holding its pool is the vault's, next (PhoneVault).
    func approveHolder(_ hostId: String, key: String) async throws -> Reply {
        let path = "/api/holders/\(hostId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? hostId)/approve"
        return try JSONDecoder().decode(Reply.self, from: try await post(path, body: ["key": key]))
    }

    /// Not this request. The name stays held for the right one.
    func declineHolder(_ hostId: String, key: String) async throws -> Reply {
        let path = "/api/holders/\(hostId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? hostId)/decline"
        return try JSONDecoder().decode(Reply.self, from: try await post(path, body: ["key": key]))
    }

    /// What you keep ready: the `vmStandby` field of /api/hosts. Nil is
    /// keeping none, and so is an older coordinator, which omits it.
    func vmStandby() async throws -> VMStandby? {
        let data = try await get("/api/hosts")
        struct Reply: Codable { let vmStandby: VMStandby? }
        let standby = try JSONDecoder().decode(Reply.self, from: data).vmStandby
        await renewKeepReady(standby)
        return standby
    }

    /// What keeping machines ready needs this phone to have signed: ending
    /// machines, always, and making them from `template` when there is one.
    func keepReadyDelegations(template: String?, fleet: String?) -> [[String: Any]] {
        let signing = DeviceSigning(settings: settings, fleet: fleet)
        let month: TimeInterval = 30 * 24 * 3600
        var out: [[String: Any]] = []
        if let d = signing.delegation(verbs: ["vmctl"], hosts: ["*"], match: ["action": "stop"], lifetime: month) { out.append(d) }
        if let template, let d = signing.delegation(verbs: ["provision"], hosts: ["*"], match: ["platform": "vm", "template": template], lifetime: month) {
            out.append(d)
        }
        return out
    }

    /// Signed again once a day while machines are kept ready, so the month a
    /// delegation runs never ends under somebody who still wants them. The
    /// coordinator keeps the newest of two that cover the same thing.
    private func renewKeepReady(_ standby: VMStandby?) async {
        guard let standby, standby.count > 0, !standby.template.isEmpty else { return }
        let template = standby.template
        let key = "keepReadyRenewedAt"
        let now = Date().timeIntervalSince1970
        guard now - UserDefaults.standard.double(forKey: key) > 24 * 3600 else { return }
        var sent = false
        for signedFor in await signingFleets(for: ["*"]) {
            for d in keepReadyDelegations(template: template, fleet: signedFor) {
                if (try? await post("/api/delegations", body: ["delegation": d])) != nil { sent = true }
            }
        }
        if sent { UserDefaults.standard.set(now, forKey: key) }
    }

    /// Keep `count` machines from `template` ready on `network` (nil is
    /// behind the edge router), or none with 0. The fleet ends the ones no
    /// longer wanted.
    ///
    /// The fleet makes and ends those machines with nobody holding the phone,
    /// so this phone delegates that, for a month: making machines from this
    /// image, and ending machines. `keepReadyDelegations` signs them, and
    /// `vmStandby` renews them once a day while machines are kept ready.
    func setVMStandby(template: String?, count: Int, network: String?) async throws -> Reply {
        var body: [String: Any] = ["count": count]
        if let template { body["template"] = template }
        body["network"] = network.map { $0 as Any } ?? NSNull()
        let forms = await signingFleets(for: ["*"])
        let delegations = keepReadyDelegations(template: count > 0 ? template : nil, fleet: forms[0])
        // THE OTHER WAY, AFTER THE ONES ASKED FOR (keepAskedFirst), and both
        // kept before the setting, which makes the first machine at once:
        // the request below keeps the first ones again, which changes nothing.
        let beside = forms.dropFirst().flatMap { keepReadyDelegations(template: count > 0 ? template : nil, fleet: $0) }
        if !beside.isEmpty { _ = try await Self.keepAskedFirst(delegations, beside: beside, keep: keepGrant) }
        if !delegations.isEmpty { body["delegations"] = delegations }
        return try JSONDecoder().decode(Reply.self, from: try await send("PUT", "/api/vm-standby", body: body))
    }

    /// How your pools' edge routers are: the `vmEdges` field of /api/hosts.
    /// Empty is an answer (no machine reads any of them); nil is a
    /// coordinator from before it, which can tell nothing.
    func vmEdges() async throws -> [VMEdges]? {
        let data = try await get("/api/hosts")
        struct Reply: Codable { let vmEdges: [VMEdges]? }
        return try JSONDecoder().decode(Reply.self, from: data).vmEdges
    }

    /// The machines on your pools: the `vmMachines` field of /api/hosts.
    /// Empty is an answer (none); an older coordinator omits the field.
    func vmMachines() async throws -> [VMMachine] {
        let data = try await get("/api/hosts")
        struct Reply: Codable { let vmMachines: [VMMachine]? }
        return (try JSONDecoder().decode(Reply.self, from: data).vmMachines ?? []).filter { !$0.onSandbox || $0.onOwnBox }
    }

    /// Work a machine on your pool: `reboot`, `extend` by `minutes`,
    /// `resize` to `cpus` and `memory` GiB, or `stop`, which removes it.
    ///
    /// NEVER HELD on this phone: a restart or an end replayed hours later,
    /// when the fleet answers again, is not what anybody asked for. The key
    /// is what keeps it out of the outbox.
    func vmctl(_ name: String, action: String, minutes: Int? = nil, cpus: Int? = nil, memoryGiB: Int? = nil) async throws -> Reply {
        var params: [String: String] = ["name": name, "action": action]
        if let minutes { params["minutes"] = String(minutes) }
        if let cpus { params["cpus"] = String(cpus) }
        if let memoryGiB { params["memory"] = String(memoryGiB) }
        return try await intent("vmctl", params: params, numeric: ["minutes", "cpus", "memory"],
                                idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// A pool's page, read by one of your machines that holds its token, for
    /// this phone away from the pool's network: sealed to `reply`, a key made
    /// for this one look (PoolWatch). Never held: an old page is no page.
    func xolook(_ address: String, reply: String) async throws -> Reply {
        try await intent("xolook", params: ["address": address, "reply": reply], idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// One of the pool page's actions, done by that machine: `method` and the
    /// JSON of what the page would have sent it. Never held, like `vmctl`.
    func xoact(_ address: String, method: String, args: String) async throws -> Reply {
        try await intent("xoact", params: ["address": address, "method": method, "args": args],
                         idempotencyKey: "app-\(UUID().uuidString)")
    }

    /// What this person signed for the fleet to send in their name later
    /// (docs/signed-intents.md, "Delegations"), as the coordinator keeps them.
    struct Delegation: Codable, Hashable, Identifiable {
        let id: String
        let verbs: [String]
        let hosts: [String]
        let issuedAt: Double
        let expires: Double
        /// The members a start under it may name, by id. Nil when the grant
        /// names none, and from a fleet older than the field.
        let members: [String]?
        /// FOR A SESSION THAT MAY START SESSIONS (protocol 26): the tree,
        /// how deep, how many a day and the mode, as signed. Nil on every
        /// other grant and from a fleet older than 26. `var`s with a default,
        /// so a grant from before them decodes as it did.
        var spawn: Spawn? = nil
        /// Beside a grant with `spawn` only, and not signed: the session it
        /// was made with, as the fleet recorded it. Nil when not known.
        var session: Where? = nil
        /// THE OTHER FORM OF A GRANT MADE BOTH WAYS (protocol 27), beside
        /// the row and not signed: this phone signs a grant for the fleet
        /// and without it while it cannot tell that every box speaks 27, and
        /// the fleet keeps the two as one delegation and lists the one made
        /// for the fleet. Nil for a grant made one way, and from a fleet
        /// older than the field.
        var twin: Form? = nil

        /// One signed form of a delegation: what the minter revokes it by,
        /// and until when.
        struct Form: Codable, Hashable {
            let id: String
            let expires: Double
        }

        /// READ AS IT WAS, BUT `twin` LENIENTLY: one that is not an object
        /// with an id and an expiry is left out, and the row is kept. It
        /// failed the whole list before, where Android kept the row; the two
        /// now agree (parseDelegation). Every other field as decoding would
        /// have read it.
        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            id = try c.decode(String.self, forKey: .id)
            verbs = try c.decode([String].self, forKey: .verbs)
            hosts = try c.decode([String].self, forKey: .hosts)
            issuedAt = try c.decode(Double.self, forKey: .issuedAt)
            expires = try c.decode(Double.self, forKey: .expires)
            members = try c.decodeIfPresent([String].self, forKey: .members)
            spawn = try c.decodeIfPresent(Spawn.self, forKey: .spawn)
            session = try c.decodeIfPresent(Where.self, forKey: .session)
            let other = (try? c.decodeIfPresent(Form.self, forKey: .twin)) ?? nil
            twin = other.flatMap { $0.id.isEmpty ? nil : $0 }
        }

        /// What revoking it asks the minter to list as revoked: this grant,
        /// and its other form when there is one. Either alone leaves a box
        /// taking the other. The same on Android (Fleet.Delegation.forms).
        var forms: [Form] { [Form(id: id, expires: expires)] + (twin.map { [$0] } ?? []) }

        struct Spawn: Codable, Hashable {
            let depth: Int
            let mode: String
            let perDay: Int
            let tree: String
        }

        struct Where: Codable, Hashable {
            let name: String?
            let hostId: String?
        }
    }

    /// Where this phone lists and withdraws delegations, `?pairs=1` on both:
    /// it revokes both forms of a grant made both ways at the minter
    /// (`Delegation.forms`), so it asks the fleet for one row with `twin` and
    /// to withdraw both. Without it the fleet lists each form as a row and
    /// withdraws only the one named, for an app that revokes one id at a
    /// time. The same on Android (Fleet.delegationPath).
    static func delegationPath(_ id: String? = nil) -> String {
        guard let id else { return "/api/delegations?pairs=1" }
        return "/api/delegations/\(id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? id)?pairs=1"
    }

    func delegations() async throws -> [Delegation] {
        let data = try await get(Self.delegationPath())
        struct Reply: Codable { let delegations: [Delegation]? }
        return try JSONDecoder().decode(Reply.self, from: data).delegations ?? []
    }

    /// The verbs an MCP client offers that a box would want signed: what
    /// src/mcp/tools.js offers by default, less `exchange` (finishing a
    /// sign-in, which an MCP client never does) and `update` (restarting a box
    /// somebody else is working on).
    static let mcpVerbs = [
        "peek", "start", "channel", "sandbox", "secrets", "resume", "stop", "logs", "files", "readfile",
        "forget", "verify", "provision", "vmctl", "endrunner", "runnerrepo", "linkrepo", "xoprobe",
    ]

    /// Let an MCP client act as you, on any box, for `days`. `members` are
    /// the members it may start sessions as, by id: none unless the person
    /// chose them, and then they are in what this phone signs.
    ///
    /// `send` IS ITS OWN GRANT, AND ONLY WHEN ASKED FOR. Typing words into a
    /// running session is not among `mcpVerbs`, so the grant above never
    /// covers it; with `send` true a second grant is signed that names that
    /// one verb and nothing else, for the same time and the same members.
    /// It is kept after the first, and a refusal of it is what is answered.
    func allowMCP(days: Int, members: [String] = [], send: Bool = false) async throws -> Reply {
        let fleets = await signingFleets(for: ["*"])
        let lifetime = TimeInterval(days) * 24 * 3600
        let made = fleets.compactMap {
            DeviceSigning(settings: settings, fleet: $0).delegation(
                verbs: Self.mcpVerbs, hosts: ["*"], match: [:], lifetime: lifetime, members: members,
            )
        }
        guard let d = made.first else {
            return Reply(ok: false, text: SessionTrees.notListed, sessions: nil)
        }
        // The one asked for first, and the other way beside it after.
        let allowed = try await Self.keepAskedFirst([d], beside: Array(made.dropFirst()), keep: keepGrant)
            ?? Reply(ok: false, text: nil, sessions: nil)
        guard send, allowed.ok == true else { return allowed }
        let sending = fleets.compactMap {
            DeviceSigning(settings: settings, fleet: $0).delegation(
                verbs: Self.mcpSendVerbs, hosts: ["*"], match: [:], lifetime: lifetime, members: members,
            )
        }
        guard let s = sending.first else { return allowed }
        let kept = try await Self.keepAskedFirst([s], beside: Array(sending.dropFirst()), keep: keepGrant)
        return kept?.ok == true ? allowed : (kept ?? allowed)
    }

    /// The one verb the grant behind "Send messages to my sessions" names
    /// (src/fleet/protocol/intent-signature.js, MCP_OWN_GRANT_VERBS). Kept
    /// apart from `mcpVerbs` so that no grant covers it by accident.
    static let mcpSendVerbs = ["send"]

    /// What sessions started by sessions run on, as the fleet's admins set
    /// it (protocol 26, `GET /api/spawning`): an engines line, or nil for
    /// none set, and `text`, the sentence to show for it.
    struct Spawning: Codable, Hashable {
        let ok: Bool?
        let engines: String?
        let updatedBy: String?
        let updatedAt: Double?
        /// The fleet's sentence for it. The page says its own (SessionTrees.fleetSays),
        /// which adds that a change reaches only leave given after it; a
        /// refusal's sentence is read from here.
        let text: String?
    }

    /// The fleet's setting, or nil when the fleet did not answer it: a fleet
    /// older than 26, which cannot start a session from a session, and then
    /// nothing about it is drawn (C-2). A failure to reach it throws.
    func spawning() async throws -> Spawning? {
        let got = try await exchange("GET", "/api/spawning", body: nil)
        guard got.status == 200, let read = try? JSONDecoder().decode(Spawning.self, from: got.data), read.ok == true else { return nil }
        return read
    }

    /// Change it, as a fleet admin: an engines line, or nil for the default.
    /// A refusal comes back with `ok` false and the fleet's sentence.
    func setSpawning(engines: String?) async throws -> Spawning {
        let body: [String: Any] = ["engines": engines.map { $0 as Any } ?? NSNull()]
        return try JSONDecoder().decode(Spawning.self, from: try await send("PUT", "/api/spawning", body: body))
    }

    /// Take one back: at the minter first, which is what makes boxes refuse
    /// it, every form of it (`Delegation.forms`), and then here, which stops
    /// the coordinator carrying it. The minter's answer to the first is what
    /// is said.
    func revokeDelegation(_ d: Delegation) async throws -> Reply {
        let vault = PhoneVault(settings: settings)
        var said: String? = nil
        for form in d.forms {
            let text = try await vault.revokeDelegation(self, id: form.id, until: form.expires)
            if said == nil { said = text }
        }
        _ = try? await send("DELETE", Self.delegationPath(d.id), body: nil)
        return Reply(ok: true, text: said, sessions: nil)
    }

    func revokeClient(_ id: String) async throws -> Reply {
        let path = "/api/clients/\(id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? id)"
        return try JSONDecoder().decode(Reply.self, from: try await send("DELETE", path, body: nil))
    }

    /// The runner tokens that are yours — every one for an admin.
    ///
    /// The same row shape as a device credential, because it is one: the
    /// coordinator keeps them in a second registry with a different prefix so
    /// that one can never authenticate a request. `email` is who a run using
    /// it is attributed to.
    func runnerTokens() async throws -> [Client] {
        let data = try await get("/api/runner-tokens")
        struct Reply: Codable { let tokens: [Client]? }
        return try JSONDecoder().decode(Reply.self, from: data).tokens ?? []
    }

    /// Mint one for a repository. THE TOKEN IS RETURNED ONCE and the
    /// coordinator keeps a hash, like every other secret it issues.
    func mintRunnerToken(name: String) async throws -> (id: String, token: String) {
        let data = try await post("/api/runner-tokens", body: ["name": name])
        struct Reply: Codable { let id: String; let token: String }
        let minted = try JSONDecoder().decode(Reply.self, from: data)
        return (minted.id, minted.token)
    }

    func revokeRunnerToken(_ id: String) async throws -> Reply {
        let path = "/api/runner-tokens/\(id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? id)"
        return try JSONDecoder().decode(Reply.self, from: try await send("DELETE", path, body: nil))
    }

    /// What happened while you were asleep.
    ///
    /// Push wakes a phone; this is what it missed. Half of that pair shipped —
    /// the notification arrives, and an app that has been closed since
    /// yesterday has no way to find out what it was about beyond whatever
    /// sentence fitted on the lock screen.
    func events() async throws -> [Event] {
        let data = try await get("/api/events")
        struct Reply: Codable { let events: [Event]? }
        return try JSONDecoder().decode(Reply.self, from: data).events ?? []
    }

    /// A device that holds a credential for this fleet. No secret in it.
    struct Client: Codable, Identifiable, Hashable {
        let id: String
        let name: String?
        /// The person it was minted for. Nil on a credential from before
        /// sign-in carried one, which is worth showing as absent rather than
        /// attributed to whoever is looking.
        let email: String?
        let createdAt: Double?
        /// Nil means it has never been used — not "used long ago". Somebody
        /// deciding what to revoke needs those to look different.
        let lastSeenAt: Double?
    }

    /// One thing that happened, as the fleet recorded it.
    ///
    /// Every field but `event` and `at` is optional, because they describe
    /// different kinds of occurrence: a session ending names a session, a host
    /// being revoked names a host, and an intent names a verb and an actor.
    struct Event: Codable, Identifiable, Hashable {
        let event: String
        let at: Double
        let hostId: String?
        let name: String?
        let text: String?
        /// The verified email of whoever asked. Null for events the fleet
        /// originated itself, which is a real distinction: "the fleet did this"
        /// and "somebody did this" are not the same news.
        let actor: String?
        let verb: String?
        let url: String?
        var id: String { "\(event)-\(at)-\(name ?? hostId ?? "")" }
    }

    /// What a box says about itself. Every field optional: an older sidecar
    /// sends none of them, and the app must show a host with less information
    /// rather than no host at all.
    /// A session that was forgotten and is still recoverable.
    struct Binned: Codable, Hashable, Identifiable {
        let name: String
        let title: String?
        /// When it goes. Sent as a timestamp so the phone does the arithmetic
        /// — "two days left" computed here stays right while the screen is
        /// open, and a server-rendered string would freeze the moment it was
        /// sent.
        let expiresAt: Double?
        /// Who forgot it, as the fleet believes the box: `fleet:<address>`.
        /// Read for one thing, whether a machine that pins its admins takes
        /// its restore from this person (HostHealth.mayRestore). Nil from an
        /// older coordinator, and then it is nobody's as far as that goes.
        let createdBy: String?
        var id: String { name }

        /// Whether this person forgot it. The box reads `fleet:<address>` or a
        /// bare address as its owner (pinned-admins.js ownerOf), and so does
        /// this.
        func isOwn(_ me: String) -> Bool {
            let who = me.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard !who.isEmpty, let by = createdBy?.lowercased() else { return false }
            return by == "fleet:\(who)" || by == who
        }

        /// "2 days left", "5h left", or "goes within the hour".
        var remaining: String? {
            guard let expiresAt else { return nil }
            let left = expiresAt / 1000 - Date().timeIntervalSince1970
            if left <= 0 { return "gone" }
            if left < 3600 { return "goes within the hour" }
            if left < 86_400 { return "\(Int(left / 3600))h left" }
            let days = Int(left / 86_400)
            return "\(days) day\(days == 1 ? "" : "s") left"
        }
    }

    struct HostHealth: Codable, Hashable {
        struct Account: Codable, Hashable {
            let email: String?
            let plan: String?
            let org: String?
        }
        struct Version: Codable, Hashable {
            /// What the service sending this frame is RUNNING.
            let head: String?
            let branch: String?
            /// What the box's disk holds, on a packaged box: the release
            /// `current` points at, which is what the service would run after
            /// a restart. Nil on a checkout and on a host too old to say.
            ///
            /// When this differs from `head` the box is waiting on a restart
            /// and nothing else, and that is a state of its own. It used to
            /// read as "up to date", because "up to date" was measuring what
            /// was left to download, which was nothing, about a service
            /// fourteen releases behind its own disk.
            let installed: String?
            /// Whether root's half of the box is this release's: `"current"`,
            /// `"stale"`, or nil for cannot tell (a checkout, a box with no
            /// helper, or a host too old to say).
            ///
            /// The update helper is what every update runs as root, and the
            /// installer is the only thing that writes it. A box whose helper
            /// the installer never refreshed takes every update, restarts its
            /// services, and refreshes nothing root owns: the units, the hook
            /// and the sudoers rules stay as an earlier installer left them.
            /// The host compares the two copies without root and says which.
            let helper: String?

            /// The release on disk that this service is not yet running, or
            /// nil when there is no gap or no way to know.
            var restartWaitingFor: String? {
                guard let installed, !installed.isEmpty, let head, !head.isEmpty, installed != head else { return nil }
                return installed
            }

            /// True only when the host said so. Nil and "current" both read as
            /// nothing to say: a line about root's half being fine is a line
            /// about a thing nobody is thinking about.
            var rootHalfBehind: Bool { helper == "stale" }
        }
        struct Updates: Codable, Hashable {
            let appBehind: Int?
            /// What the operating system has waiting, already in prose from the
            /// host — "4 packages (2 security)". Sent since maintenance
            /// shipped and shown nowhere until now, which is why upgrade
            /// looked like it could only report and never act.
            let system: String?
            let rebootRequired: Bool?
            /// A packaged box's answer to the same question the commit count
            /// answers for a checkout.
            ///
            /// THEY ARE NOT INTERCHANGEABLE and only one is ever set. A release
            /// has no git history to count, so `appBehind` is nil on those
            /// boxes — which is CANNOT TELL, and is why a packaged host showed
            /// nothing here for as long as the packaging existed.
            let release: Release?
            /// THE HOST'S OWN ANSWER, and the only one that is right for every
            /// kind of box. Nil from a host too old to send it, in which case
            /// the derivation below stands in.
            let appPending: Bool?
            /// What the box allows from the app: system upgrades, and reboot.
            /// Each is a root-owned sudoers rule on the machine, and a phone
            /// cannot write that rule and must not be able to — so the app's
            /// part is to draw a button only where it would work, and to name
            /// the one line on the box that turns it on elsewhere.
            ///
            /// NIL IS CANNOT TELL, from a host too old to say, and is not
            /// "off": the buttons stay, and the host's own refusal explains.
            let grants: Grants?
            /// What the last update on this box did NOT finish, in the host's
            /// own sentence (src/core/update-outcome.js): a session image it
            /// could not pull, a root repair sudo refused. Nil is both "it
            /// finished" and "a host too old to say", neither of which is a
            /// fault to draw, so the row says "up to date" only when this is
            /// nil and the page shows the sentence when it is not.
            let incomplete: String?

            /// Is there anything to apply? Two separate answers, because they
            /// are two different actions on two different things.
            ///
            /// THE FALLBACK IS WRONG ON A PACKAGED BOX and is kept only for
            /// hosts that predate `appPending`. `appBehind` is nil on a release
            /// — there is no history to count — so `?? 0` reads CANNOT TELL as
            /// NOTHING WAITING, and `release.available` is nil both when
            /// nothing is waiting and when the check could not reach GitHub.
            /// Two flavours of "we do not know" rendering as "you are current".
            var appUpdatePending: Bool { appPending ?? ((appBehind ?? 0) > 0 || release?.available != nil) }
            /// Can this box answer the question at all? Nil `appPending` from a
            /// host that sends it means no check has finished or none could.
            var appStatusKnown: Bool { appPending != nil || (appBehind ?? 0) > 0 || release?.available != nil }
            var systemPending: Bool { !(system ?? "").isEmpty }
        }
        /// What the box allows from the app. `false` hides the button and
        /// shows the line; `nil` inside says the host did not say.
        struct Grants: Codable, Hashable {
            let upgrades: Bool?
            let reboot: Bool?
        }
        /// What a release-installed box found waiting for it.
        struct Release: Codable, Hashable {
            /// The version waiting, or nil for none. Nil is also what a box
            /// that could not reach GitHub reports — `message` is the only
            /// thing that knows the difference, which is why it travels.
            let available: String?
            /// Whether this box knows where to look at all. False is the state
            /// of every box installed before the installer wrote the manifest
            /// URL, and it is worth showing: it cannot be told apart from
            /// "checked, nothing waiting" by the version alone.
            let configured: Bool?
            /// The host's own sentence. Shown verbatim — it is the only place
            /// that knows which of the several answers this is.
            let message: String?
        }

        /// What a session started on this box would actually be given.
        ///
        /// NOT THE SAME QUESTION AS `loggedIn`, which is the distinction that
        /// cost an evening: `loggedIn` reports on the box's own home
        /// directory, while a sandboxed session runs on a copy of a credential
        /// file taken when its volume was made. A box can report itself signed
        /// in and hand every new session a token that expired hours ago.
        ///
        /// `state` is one of fresh / expired / unknown, and UNKNOWN IS NOT A
        /// PROBLEM — it means the host could not tell, which is what an older
        /// host and an unsandboxed one both look like.
        struct Credential: Codable, Hashable {
            let state: String?
            let expiresAt: Double?
            let refreshable: Bool?
            let account: String?
            let plan: String?
            /// The host's own sentence about it. Shown verbatim: this one is
            /// written for a person rather than for a terminal, and it is the
            /// only place that knows which of the three states it is in.
            let summary: String?

            /// Worth interrupting somebody over. Deliberately narrow: an
            /// expired token that can renew itself is the ordinary state of a
            /// box nobody has touched for an hour.
            var isDead: Bool { state == "expired" && refreshable == false }
        }
        let account: Account?
        let credential: Credential?
        let version: Version?
        let updates: Updates?
        let loggedIn: Bool?
        /// How many people have connected a Claude account on this machine.
        ///
        /// The field that replaced `loggedIn` as the one worth judging a host
        /// on: a machine has no Claude account of its own, so `loggedIn: false`
        /// is the ordinary state of every box. Zero here is the real fault;
        /// nil is an older host and is not one.
        let claudeAccounts: Int?
        /// On a runner, what a session there signs in with when nobody has
        /// linked an account: "owner" (the login its owner keeps for runners),
        /// "key" (the runner repository's API key) or "none". Nil on a
        /// permanent box, and on a runner that has not heard back yet.
        let runnerAuth: String?
        let running: Int?
        let maxSessions: Int?
        /// Forgotten, still recoverable. Absent on a host that has not been
        /// updated, which decodes as nil and renders as no section at all —
        /// the correct answer for a box where forget still deletes.
        let bin: [Binned]?
        /// Which releases this box installs — "stable" or "rolling".
        ///
        /// NIL IS CANNOT TELL, not "stable". A host older than the channel
        /// verb sends nothing, and labelling it as stable would be the app
        /// asserting something it was never told; the row simply shows no
        /// channel, which is the honest answer and matches how `credential`
        /// and `updates` treat an older box.
        let channel: String?
        /// The box's environment is forcing it, so the picker is shown as an
        /// answer rather than as a choice. Said before somebody taps, rather
        /// than discovered by a refusal afterwards.
        let channelPinned: Bool?
        /// Which image new sessions run in, and whether the box's environment
        /// names it outright.
        ///
        /// NIL IS CANNOT TELL, the same as `channel` above. A host older than
        /// the sandbox verb sends nothing, and rendering that as "minimal"
        /// would tell somebody their box has no browser when it might.
        struct Sandbox: Codable, Hashable {
            let variant: String?
            let image: String?
            let pinned: Bool?
        }
        let sandbox: Sandbox?
        /// Whether a session here is contained: the sandbox on, and nothing
        /// let through that ends it (http.js #hostFacts). NOT `sandbox`
        /// above, which a box from before that report sent whether or not it
        /// used one. The coordinator lets a member's session onto a machine
        /// they do not administer only on true (hosts.js runsSessionsFor), so
        /// nil, a box too old to say, is read the way it reads it: not.
        let sandboxed: Bool?
        /// Why not, beside a false: `off`, `unsafe_args`, `userns_root`,
        /// `userns_docker`, `userns_host`, or `platform`, an operating system
        /// with no sandbox here, which nothing set on the box turns on
        /// (http.js uncontained, scheduler.js NOT_CONTAINED). A box can
        /// have its sandbox on and still not contain a session, run as root,
        /// so the reason and its way on are the machine page's to name for
        /// its admin; the session list says only that an admin can resume
        /// (`resumeKept`). Nil from a box too old to send it, read as off,
        /// which is what such a box meant by false.
        let sandboxedWhy: String?
        /// And every reason after it, in the box's order, because a box can
        /// have two (root with its sandbox off) and fixing the first alone
        /// does not open it. Nil from a box that gives only the first. The
        /// coordinator holds both to codes, so neither can fail this decode.
        let sandboxedAlso: [String]?
        /// What `tag` matches on for this box: os, architecture, distribution,
        /// whether its image has a browser, plus anything set here or in
        /// FLEETWRIGHT_LABELS.
        let labels: [String]?
        /// WHICH OF THOSE CAN BE TAKEN OFF. The flat list cannot say — `arm64`
        /// and `gpu` look identical in it, and the host refuses to drop one of
        /// them. Rendering the flat list would put a Remove on every chip and
        /// let somebody discover by tapping which ones do nothing.
        let setLabels: [String]?
        /// Which service journals this box can read: some of `hub`,
        /// `coordinator`, `sidecar`, in the host's order. A button is drawn
        /// for exactly these — a box that never ran a coordinator would
        /// otherwise offer one that answers "no log entries", which reads as a
        /// broken service rather than an absent one.
        ///
        /// NIL IS CANNOT TELL: a host older than this field. The verb works
        /// there too, but the app has not been told which of the three will
        /// say anything, so it says that instead of guessing.
        let logs: [String]?
        /// How many characters of house rules this box writes into every new
        /// session as `~/.claude/CLAUDE.md`. A NUMBER, not a flag: rules are
        /// read on every turn of every session, so the size is the cost and
        /// the only fact a person deciding about them needs.
        ///
        /// Three states. A count is what every new session here gets. Zero is
        /// a rules file that is on the box and NOT in use, which is a fault
        /// somebody should see rather than silence. Nil is no file at all,
        /// which is the normal case and also what a host too old to send this
        /// looks like; the screen says nothing for it rather than guessing.
        let houseRules: Int?
        /// WHO THIS MACHINE TAKES UPDATE, UPGRADE, REBOOT AND RESTORING
        /// SOMEBODY ELSE'S WORK FROM, when it pins its own admins
        /// (src/fleet/host/pinned-admins.js, shaped per person by core.js
        /// adminsSeenBy). Nil is a box that cannot pin, which is every box
        /// from before this: nothing about pins is drawn there, and the
        /// buttons are drawn as before.
        let admins: Admins?

        struct Admins: Codable, Hashable {
            /// How many it pins. Zero is nobody, and the box takes the fleet's
            /// word as before. Nil is a record the box cannot read, and then
            /// it takes those verbs from nobody.
            let count: Int?
            /// Whether this person is one of them. Nil with `count`.
            let you: Bool?
            /// Their addresses, sent only to somebody on the list and to the
            /// fleet's admin.
            let pinned: [String]?
            /// Said when the box pins somebody and takes those verbs from
            /// nobody: every admin it pins left the fleet, none of them can
            /// sign, or it cannot check a signature. The coordinator's
            /// sentence, never the box's own (intents.js PIN_SENTENCES).
            let left: String?
            /// Why, beside `left`: `left`, `unlisted` or `unchecked`, always
            /// one of the coordinator's three. Nil from a coordinator too old
            /// to send it, and then Restore is drawn as before.
            let stranded: String?
            /// Said when the box cannot read its record. The coordinator's
            /// sentence too.
            let problem: String?

            /// Whether the box takes those verbs from this person. Not while
            /// it is stranded, from anybody: a pinned person whose key the
            /// fleet does not list cannot sign either (C-2).
            var takesFromYou: Bool { count == 0 || (you == true && left == nil) }

            /// Whether the box can check anybody's signature, which a person's
            /// restore of their own work needs. Not while it cannot read its
            /// record, and not on `unchecked`: it holds no key list to check
            /// with, so it refuses their own restore too.
            var checksSignatures: Bool { count != nil && stranded != "unchecked" }
        }

        /// Whether the box takes update, upgrade, reboot, a new channel and a
        /// new image from this person as far as its pins go. True where it
        /// pins nobody or cannot pin, so only the coordinator's rule decides
        /// there, as before.
        var boxWideAllowed: Bool { admins?.takesFromYou ?? true }

        /// Whether the box takes this restore from this person: their own
        /// work on their signature, anybody's from a pinned admin, nothing
        /// while it cannot read its record or check a signature.
        func mayRestore(_ item: Binned, as me: String) -> Bool {
            boxWideAllowed || (admins?.checksSignatures == true && item.isOwn(me))
        }

        /// What a session started here with no mode does: "asks" before each
        /// tool, or runs with permissions "bypassed" (FLEETWRIGHT_SKIP_PERMISSIONS
        /// on the box, http.js #hostFacts). New session labels its "Box
        /// default" choice from this, and offers "Permissions bypassed" only
        /// where every machine it could land on says "bypassed", because a box
        /// that asks refuses a start from the fleet that asks to bypass
        /// (commands.js permissionCeiling), and nil may be a box that asks.
        ///
        /// NIL IS CANNOT TELL: a box too old to say, and then the sheet says
        /// nothing about which way the default goes. A `var` with a default,
        /// so it is decoded like the rest and every rebuild below that does
        /// not name it still compiles.
        var permissions: String? = nil

        /// What this machine opens for a phone's web view (docs/browse.md).
        /// Nil is a machine older than protocol 18, which opens nothing, and
        /// then neither Open a port nor Browse is drawn (C-2). A `var` with a
        /// default for the reason `permissions` is one.
        var browse: Browse? = nil

        struct Browse: Codable, Hashable {
            /// Whether a session's own ports can be opened: whether its
            /// sessions run in containers. Every person is told this.
            let sessions: Bool?
            /// Whether its owner turned on the public web. False for anybody
            /// who does not administer the machine, who is not told.
            let web: Bool?
            /// The names, addresses and ranges its owner listed, as written.
            /// Empty for anybody who does not administer the machine.
            let hosts: [String]?
        }

        /// The engines this machine runs (docs/engines.md). Nil with the
        /// rest of its health present is a machine from before engines, and
        /// it runs Claude Code alone: said as that, never as unknown
        /// (machineRunsLine). FROM 25 ON, NIL IS UNKNOWN: a machine that
        /// cannot tell which it runs sends null, and its page's Engines
        /// section says Unknown (MachineEngines.swift). A `var` with a
        /// default for the reason `permissions` is one.
        var engines: [String]? = nil

        /// The API providers this machine's operator turned on, by id
        /// (docs/api-engines.md). Nil or empty is none: off is what a
        /// machine is until its operator says otherwise, so there is no
        /// third state to tell apart here.
        var apiProviders: [String]? = nil

        /// The engines this machine's session image can run, from 25 on
        /// (docs/engines.md): Codex and OpenCode in an image with engines,
        /// none in one without. Nil for a custom image, whose engines its
        /// operator names on the machine, and from a machine older than 25.
        var enginesImage: [String]? = nil

        /// The engines, and the API providers, this machine's own setting
        /// turned off (`boxengines`). Empty is none; nil is a machine older
        /// than 25, which has no such setting.
        var enginesOff: [String]? = nil
        var apiProvidersOff: [String]? = nil

        /// The protocol this machine speaks. 22 or more is a machine that
        /// can sign an engine in (`enginesignin`, docs/engines.md); nil is
        /// one that did not say, which is not offered the verb. A `var`
        /// with a default for the reason `permissions` is one.
        var `protocol`: Int? = nil

        /// Who is signed in to which engine on this machine, of the members
        /// this person may see (docs/engines.md, "What a machine reports").
        ///
        /// NIL IS CANNOT TELL, NEVER SIGNED OUT (C-5): a machine older than
        /// that report, or one that could not read its record. An empty
        /// list is an answer: nobody this person may see is signed in
        /// there. It carries no account; who is signed in comes from the
        /// machine's own checked answer (EngineSignin.verified).
        var engineSignins: [EngineSignedInThere]? = nil

        struct EngineSignedInThere: Codable, Hashable {
            let member: String?
            let engine: String?
            let since: Double?
        }

        /// What the machine under the box is, and what it can do from the
        /// fleet (the macOS box contract: the hub's `/api/state` and the
        /// sidecar's `factsFrom`, held to its words by the coordinator,
        /// registry.js platformShape).
        ///
        /// NIL IS CANNOT TELL, NEVER "AVAILABLE" AND NEVER "UNAVAILABLE"
        /// (C-5): every box from before it sends none, and then each control
        /// it decides is drawn exactly as it was. A field the box did not
        /// send, or sent in a shape this phone does not know, is nil on its
        /// own, and is read as not said.
        ///
        /// A `var` with a default for the reason `permissions` is one, and
        /// carried by every rebuild below, so a Check does not forget it.
        var platform: Platform? = nil

        /// Whether a session here may start sessions of its own (protocol
        /// 26, docs/session-trees.md): true only on a machine that runs them
        /// in a container. NIL IS CANNOT TELL (C-5), a machine older than 26
        /// or one that has not said, and nothing is offered there.
        var startsSessions: Bool? = nil

        /// What sessions started by sessions run on when they land here, as
        /// its admins set it (protocol 26): `""` not set here, so the fleet's
        /// setting applies; an engines line when set, which wins here. NIL IS
        /// CANNOT TELL, never "not set" (C-5): a machine older than 26, or one
        /// that cannot read its own setting.
        var spawnEngines: String? = nil

        /// Whether this machine can push a session's checkpoints (protocol
        /// 35, docs/checkpoints.md), and when it cannot, why, as a word:
        /// `no-git` or `windows`. NIL IS CANNOT TELL (C-5), a machine older
        /// than 35 or one that has not said, and nothing is offered there. A
        /// `var` with a default for the reason `permissions` is one, and
        /// carried by every rebuild below.
        var checkpoints: Bool? = nil
        var checkpointsWhy: String? = nil

        /// What this machine's sessions can reach on the internet
        /// (docs/egress.md, Egress.swift): `allowlist`, `observe`, `open`,
        /// or `none` where nothing on the machine limits them (no container).
        /// Where it came from (`egressSource`: `env`, `admins`, `default`),
        /// and beside `open` why nobody chose it (`egressWhy`: `docker`,
        /// `args`). Strings, not enums, so a word this phone does not know
        /// is read as Unknown rather than failing the machine's whole page.
        ///
        /// NIL IS UNKNOWN, NEVER OPEN (C-5): a machine too old to say. A
        /// `var` with a default for the reason `permissions` is one, and
        /// carried by every rebuild below.
        var egress: String? = nil
        var egressSource: String? = nil
        var egressWhy: String? = nil

        /// Which sites this machine's sessions asked its proxy for
        /// (protocol 30, docs/egress.md, EgressSites.swift), as this person
        /// may see them: their own sessions', or everybody's for whoever
        /// administers the machine.
        ///
        /// NIL IS UNKNOWN, NEVER "NONE REACHED" (C-5): a machine older than
        /// 30, or one that has not said. Decoded leniently: an entry this
        /// phone cannot read is dropped and a word it does not know is kept
        /// as said, which EgressSites reads as Unknown, so one odd site
        /// never blanks the machine's page. A `var` with a default for the
        /// reason `permissions` is one, and carried by every rebuild below.
        var egressSeen: EgressSeen? = nil

        struct EgressSeen: Codable, Hashable {
            /// Whether the machine's proxies record what they are asked
            /// for. False from a machine that could not build the proxy that
            /// records; nil where it did not say.
            var recording: Bool? = nil
            /// When the machine last read its proxies, in ms.
            var readAt: Double? = nil
            var people: [Person] = []

            struct Person: Codable, Hashable, Identifiable {
                /// `person.<tag>`, or `box` for sessions started on the
                /// machine itself.
                var owner: String? = nil
                /// For whoever administers the machine: the address the
                /// fleet has for `owner`.
                var who: String? = nil
                /// Whether this is the asker's own.
                var you: Bool? = nil
                var since: Double? = nil
                /// Sites reached and not kept, because the record was full.
                var overflow: Int? = nil
                /// Sites kept on the machine and not sent.
                var more: Int? = nil
                var sites: [Site] = []

                var id: String { owner ?? "" }

                private enum CodingKeys: String, CodingKey { case owner, who, you, since, overflow, more, sites }

                init(owner: String? = nil, who: String? = nil, you: Bool? = nil, since: Double? = nil, overflow: Int? = nil, more: Int? = nil, sites: [Site] = []) {
                    self.owner = owner; self.who = who; self.you = you; self.since = since
                    self.overflow = overflow; self.more = more; self.sites = sites
                }

                init(from decoder: Decoder) throws {
                    let c = try decoder.container(keyedBy: CodingKeys.self)
                    owner = try? c.decodeIfPresent(String.self, forKey: .owner)
                    who = try? c.decodeIfPresent(String.self, forKey: .who)
                    you = try? c.decodeIfPresent(Bool.self, forKey: .you)
                    since = try? c.decodeIfPresent(Double.self, forKey: .since)
                    overflow = try? c.decodeIfPresent(Int.self, forKey: .overflow)
                    more = try? c.decodeIfPresent(Int.self, forKey: .more)
                    sites = ((try? c.decodeIfPresent([Lenient<Site>].self, forKey: .sites)) ?? []).compactMap(\.value)
                }
            }

            struct Site: Codable, Hashable, Identifiable {
                let host: String
                let port: Int
                /// `connect` or `http`.
                let kind: String
                var first: Double? = nil
                var last: Double? = nil
                /// How many times it was let through.
                var n: Int? = nil
                var refused: Int? = nil
                var lastRefused: Double? = nil
                /// SEEN_WHY, SEEN_WOULD and ALLOWED_BY words, kept as said.
                var why: String? = nil
                var would: String? = nil
                var allowedBy: String? = nil
                var sessions: [String] = []

                var id: String { "\(host)|\(port)|\(kind)" }

                private enum CodingKeys: String, CodingKey { case host, port, kind, first, last, n, refused, lastRefused, why, would, allowedBy, sessions }

                init(host: String, port: Int, kind: String, first: Double? = nil, last: Double? = nil, n: Int? = nil, refused: Int? = nil, lastRefused: Double? = nil, why: String? = nil, would: String? = nil, allowedBy: String? = nil, sessions: [String] = []) {
                    self.host = host; self.port = port; self.kind = kind; self.first = first; self.last = last
                    self.n = n; self.refused = refused; self.lastRefused = lastRefused
                    self.why = why; self.would = would; self.allowedBy = allowedBy; self.sessions = sessions
                }

                /// The site, port and kind or nothing: without them no other
                /// field means anything, so Lenient drops the entry.
                init(from decoder: Decoder) throws {
                    let c = try decoder.container(keyedBy: CodingKeys.self)
                    host = try c.decode(String.self, forKey: .host)
                    port = try c.decode(Int.self, forKey: .port)
                    kind = try c.decode(String.self, forKey: .kind)
                    first = try? c.decodeIfPresent(Double.self, forKey: .first)
                    last = try? c.decodeIfPresent(Double.self, forKey: .last)
                    n = try? c.decodeIfPresent(Int.self, forKey: .n)
                    refused = try? c.decodeIfPresent(Int.self, forKey: .refused)
                    lastRefused = try? c.decodeIfPresent(Double.self, forKey: .lastRefused)
                    why = try? c.decodeIfPresent(String.self, forKey: .why)
                    would = try? c.decodeIfPresent(String.self, forKey: .would)
                    allowedBy = try? c.decodeIfPresent(String.self, forKey: .allowedBy)
                    sessions = (try? c.decodeIfPresent([String].self, forKey: .sessions)) ?? []
                }
            }

            private enum CodingKeys: String, CodingKey { case recording, readAt, people }

            init(recording: Bool? = nil, readAt: Double? = nil, people: [Person] = []) {
                self.recording = recording; self.readAt = readAt; self.people = people
            }

            init(from decoder: Decoder) throws {
                let c = try decoder.container(keyedBy: CodingKeys.self)
                recording = try? c.decodeIfPresent(Bool.self, forKey: .recording)
                readAt = try? c.decodeIfPresent(Double.self, forKey: .readAt)
                people = ((try? c.decodeIfPresent([Lenient<Person>].self, forKey: .people)) ?? []).compactMap(\.value)
            }

            /// One element of a list, or nil where it cannot be read, so the
            /// rest of the list still is.
            private struct Lenient<T: Decodable>: Decodable {
                let value: T?
                init(from decoder: Decoder) throws { value = try? T(from: decoder) }
            }
        }

        /// Whether this machine's sessions may reach its own network
        /// (protocol 33, docs/egress.md "The machine's own network",
        /// EgressLan in Egress.swift): the one switch its admin turns.
        ///
        /// NIL IS NOTHING TO SHOW (C-5): a machine older than 33, which
        /// never kept its sessions off that network, one whose sessions go
        /// through no proxy, and one that cannot say. Only true or false
        /// draws a row. The fleet holds it to a boolean or null
        /// (egress.js lanShape), so nothing else reaches a phone.
        var egressLan: Bool? = nil

        /// What a phone allowed on this machine (protocol 31, docs/egress.md
        /// "Allowing a site from the phone", EgressAllow in Egress.swift):
        /// the sites allowed for everybody's sessions here and, as this
        /// person may see them, their own or everybody's.
        ///
        /// NIL IS UNKNOWN (C-5), and a machine that has not said is one this
        /// phone offers no Allow on: older than 31, or one that cannot read
        /// its record. Decoded leniently, and never throws, so an odd entry
        /// costs that entry and never the machine's page.
        var egressAllowed: EgressAllowed? = nil

        struct EgressAllowed: Codable, Hashable {
            /// Allowed for every person's sessions here; nil where the fleet
            /// does not show it to this person, or cannot tell.
            var machine: Lists? = nil
            var people: [Person] = []

            /// Sites over HTTPS (a tunnel to port 443) and over plain HTTP.
            struct Lists: Codable, Hashable {
                var https: [String] = []
                var http: [String] = []

                private enum CodingKeys: String, CodingKey { case https, http }

                init(https: [String] = [], http: [String] = []) { self.https = https; self.http = http }

                init(from decoder: Decoder) throws {
                    let c = try? decoder.container(keyedBy: CodingKeys.self)
                    https = ((try? c?.decodeIfPresent([Lenient<String>].self, forKey: .https)) ?? nil)?.compactMap(\.value) ?? []
                    http = ((try? c?.decodeIfPresent([Lenient<String>].self, forKey: .http)) ?? nil)?.compactMap(\.value) ?? []
                }

                /// The list for a site's kind as the record says it (`connect` or `http`).
                func list(_ kind: String) -> [String] { kind == "http" ? http : https }
            }

            struct Person: Codable, Hashable, Identifiable {
                /// `person.<tag>`, as in egressSeen.
                var owner: String? = nil
                /// For whoever administers the machine: the address the fleet has for `owner`.
                var who: String? = nil
                /// Whether this is the asker's own.
                var you: Bool? = nil
                var https: [String] = []
                var http: [String] = []
                /// Allowed for them and not sent.
                var more: Int? = nil

                var id: String { owner ?? "" }

                private enum CodingKeys: String, CodingKey { case owner, who, you, https, http, more }

                init(owner: String? = nil, who: String? = nil, you: Bool? = nil, https: [String] = [], http: [String] = [], more: Int? = nil) {
                    self.owner = owner; self.who = who; self.you = you; self.https = https; self.http = http; self.more = more
                }

                init(from decoder: Decoder) throws {
                    let c = try decoder.container(keyedBy: CodingKeys.self)
                    owner = try? c.decodeIfPresent(String.self, forKey: .owner)
                    who = try? c.decodeIfPresent(String.self, forKey: .who)
                    you = try? c.decodeIfPresent(Bool.self, forKey: .you)
                    https = ((try? c.decodeIfPresent([Lenient<String>].self, forKey: .https)) ?? nil)?.compactMap(\.value) ?? []
                    http = ((try? c.decodeIfPresent([Lenient<String>].self, forKey: .http)) ?? nil)?.compactMap(\.value) ?? []
                    more = try? c.decodeIfPresent(Int.self, forKey: .more)
                }

                func list(_ kind: String) -> [String] { kind == "http" ? http : https }
            }

            private enum CodingKeys: String, CodingKey { case machine, people }

            init(machine: Lists? = nil, people: [Person] = []) { self.machine = machine; self.people = people }

            init(from decoder: Decoder) throws {
                let c = try? decoder.container(keyedBy: CodingKeys.self)
                machine = (try? c?.decodeIfPresent(Lists.self, forKey: .machine)) ?? nil
                people = ((try? c?.decodeIfPresent([Lenient<Person>].self, forKey: .people)) ?? nil)?.compactMap(\.value) ?? []
            }

            /// This person's own entry, when the fleet sent it.
            var yours: Person? { people.first { $0.you == true } }

            /// One element of a list, or nil where it cannot be read.
            private struct Lenient<T: Decodable>: Decodable {
                let value: T?
                init(from decoder: Decoder) throws { value = try? T(from: decoder) }
            }
        }

        struct Platform: Codable, Hashable {
            /// `linux` or `darwin`.
            let os: String?
            /// `systemd`, `launchd` or `none`.
            let service: String?
            /// The hub restarts itself to apply an update (systemd, or the
            /// launchd plists). Only true draws a restart from here.
            let selfRestart: Bool?
            /// The update watchdog is installed and puts back a release that
            /// does not start. Only true may say so; nothing on this phone
            /// says it today, and the host's own reply says it only when its
            /// watchdog is armed (commands.js, `trialNote`).
            let autoRevert: Bool?
            /// `available` or `unavailable`, each of the three.
            let sandbox: String?
            let systemUpgrades: String?
            let reboot: String?
            /// Whether it can run microVMs, as it measured from inside
            /// (protocol 32, src/core/kvm.js): `available` or `unavailable`,
            /// and why not (`kvmWhy`). Nil is not measured, never no.
            let kvm: String?
            let kvmWhy: String?

            /// WRITTEN OUT, not left to synthesis: a synthesised CodingKeys is
            /// not visible to name lookup in this type's own member
            /// signatures, so `word` below resolved `CodingKeys` to
            /// HostHealth's and the build failed. Encoding still synthesises
            /// from this.
            enum CodingKeys: String, CodingKey {
                case os, service, selfRestart, autoRevert, sandbox, systemUpgrades, reboot, kvm, kvmWhy
            }

            /// READ OR LEFT NIL, field by field, for the reason
            /// `Waiting.System` gives: a box that sends one field in a shape
            /// this phone does not know must not cost the page the whole
            /// health report, and must not have that field read as either
            /// answer. AND HELD TO THE CONTRACT'S WORDS, as the coordinator
            /// holds them (registry.js PLATFORM_WORDS) and Android reads
            /// them (parsePlatform): a word outside them is not said.
            init(from decoder: Decoder) throws {
                let c = try? decoder.container(keyedBy: Platform.CodingKeys.self)
                os = Platform.word(c, .os, ["linux", "darwin"])
                service = Platform.word(c, .service, ["systemd", "launchd", "none"])
                selfRestart = (try? c?.decodeIfPresent(Bool.self, forKey: .selfRestart)) ?? nil
                autoRevert = (try? c?.decodeIfPresent(Bool.self, forKey: .autoRevert)) ?? nil
                sandbox = Platform.word(c, .sandbox, Platform.ability)
                systemUpgrades = Platform.word(c, .systemUpgrades, Platform.ability)
                reboot = Platform.word(c, .reboot, Platform.ability)
                kvm = Platform.word(c, .kvm, Platform.ability)
                kvmWhy = Platform.word(c, .kvmWhy, ["platform", "no_cpu", "no_module", "no_access", "no_vm"])
            }

            private static let ability: Set<String> = ["available", "unavailable"]

            /// The box's word under `key` if it is one of `words`, else nil.
            private static func word(_ c: KeyedDecodingContainer<Platform.CodingKeys>?, _ key: Platform.CodingKeys, _ words: Set<String>) -> String? {
                guard let said = (try? c?.decodeIfPresent(String.self, forKey: key)) ?? nil, words.contains(said) else { return nil }
                return said
            }

            /// A Mac, as the box said, and only as it said.
            var isMac: Bool { os == "darwin" }

            /// Whether anything in the block could be read. A block with no
            /// word this phone knows (`{"os":"windows"}`, from a coordinator
            /// that does not hold it to its words) says nothing.
            var saysAnything: Bool {
                os != nil || service != nil || selfRestart != nil || autoRevert != nil
                    || sandbox != nil || systemUpgrades != nil || reboot != nil || kvm != nil
            }
        }

        /// The block, or nil where the box sent none OR NOTHING IN IT COULD
        /// BE READ: both are cannot tell, and both are drawn as an older box
        /// is. Android drops such a block to null when it parses it; this
        /// is the same rule, read here because the decode cannot return nil.
        var platformSaid: Platform? { platform.flatMap { $0.saysAnything ? $0 : nil } }

        /// Whether the box says system upgrades from the fleet are not
        /// available, which the coordinator then refuses unsent
        /// (`platform_unavailable`). Only that word: nil asks as before.
        var upgradesUnavailable: Bool { platform?.systemUpgrades == "unavailable" }

        /// The same for a reboot.
        var rebootUnavailable: Bool { platform?.reboot == "unavailable" }

        /// Whether Apply update asks the box to restart onto what it fetched.
        /// A box that says nothing about its platform (`platformSaid`) is an
        /// older one, and is asked as before; one that says is asked only
        /// where it restarts itself, since anywhere else the restart is a hub
        /// that stops and does not come back. There the update installs without it, and the
        /// page's "installed and not yet running" line says what is left.
        /// The same rule as Android's.
        var restartsToApply: Bool { platformSaid.map { $0.selfRestart == true } ?? true }

        /// Whether the box says it has no sandbox to choose an image for:
        /// the hub refuses `sandbox` on a Mac, so the Session image section
        /// is not drawn (C-2). Only that word; nil draws it as before.
        var sandboxUnavailable: Bool { platform?.sandbox == "unavailable" }

        /// A Mac that runs its sessions with no sandbox, in its own words:
        /// `platform` among its uncontained reasons, or its sandbox said to
        /// be unavailable. Said only of a box that says it is a Mac.
        var macWithoutSandbox: Bool {
            let none = sandboxUnavailable || sandboxedWhy == "platform" || (sandboxedAlso ?? []).contains("platform")
            return platform?.isMac == true && none
        }

        /// Mirrors `waiting` in the host's `/updates` reply.
        struct Waiting: Codable, Hashable {
            struct App: Codable, Hashable {
                /// `checkout`, `release`, `migratable` or `unknown` — which
                /// question this box's answer is an answer to.
                let kind: String?
                let pending: Bool?
                let available: String?
                let configured: Bool?
                let behind: Int?
                let text: String?
            }
            struct System: Codable, Hashable {
                let supported: Bool?
                let pending: Bool?
                let count: Int?
                let text: String?
                /// WHAT APT KEEPS BACK, by name, with the version it has and
                /// the one waiting: a package `apt list --upgradable` counts
                /// and a plain upgrade never installs, because the new
                /// version needs another package added or removed. The count
                /// above includes them, so without this the page offered an
                /// upgrade that could never install them (C-5).
                ///
                /// NIL IS CANNOT TELL (a host too old to say, or one whose
                /// apt simulation failed) and is never drawn as none. Empty
                /// is an answer: nothing is held back.
                let held: [HeldPackage]?
                /// What upgrading them would install, upgrade and remove,
                /// exactly, and the id the host checks it against before it
                /// does any of it. Nil when nothing is held or the plan could
                /// not be read; then there is nothing to offer.
                let heldPlan: HeldPlan?

                /// THE FOUR FIELDS THIS ALWAYS HAD ARE READ AS BEFORE, and
                /// the two held ones are read or left nil: a host that sends
                /// them in a shape this phone does not know must not cost the
                /// reply its text, which is what a check is for.
                init(from decoder: Decoder) throws {
                    let c = try decoder.container(keyedBy: CodingKeys.self)
                    supported = try c.decodeIfPresent(Bool.self, forKey: .supported)
                    pending = try c.decodeIfPresent(Bool.self, forKey: .pending)
                    count = try c.decodeIfPresent(Int.self, forKey: .count)
                    text = try c.decodeIfPresent(String.self, forKey: .text)
                    held = (try? c.decodeIfPresent([HeldPackage].self, forKey: .held)) ?? nil
                    heldPlan = (try? c.decodeIfPresent(HeldPlan.self, forKey: .heldPlan)) ?? nil
                }
            }
            let app: App?
            let system: System?
            /// What the box allows from the app, beside what is waiting.
            let grants: Grants?
            /// What the last update left undone, as `Updates.incomplete`.
            let incomplete: String?
        }

        /// One package in what the host says about held-back packages: in
        /// `held`, its name, the version installed and the one waiting; in a
        /// plan, as much of that as the entry has (an install has no `from`,
        /// a removal no `to`). Every field optional, so an entry missing one
        /// is drawn with what it has and never makes the reply fail to
        /// decode.
        struct HeldPackage: Codable, Hashable {
            let name: String?
            let from: String?
            let to: String?
        }

        /// What upgrading the held-back packages would do, as the host
        /// simulated it (`apt-get -s install --only-upgrade`), and the id the
        /// host recomputes and compares before it runs anything. The phone
        /// shows exactly this and sends back only the id: if what apt would
        /// do has changed since, the host refuses and sends the plan as it is
        /// now, and the person is asked again.
        struct HeldPlan: Codable, Hashable {
            let id: String?
            let install: [HeldPackage]?
            let upgrade: [HeldPackage]?
            let remove: [HeldPackage]?

            /// READ OR LEFT NIL, field by field, for the reason `System`
            /// gives. A list that does not decode is nil, and shows nothing.
            init(from decoder: Decoder) throws {
                let c = try? decoder.container(keyedBy: CodingKeys.self)
                id = (try? c?.decodeIfPresent(String.self, forKey: .id)) ?? nil
                install = (try? c?.decodeIfPresent([HeldPackage].self, forKey: .install)) ?? nil
                upgrade = (try? c?.decodeIfPresent([HeldPackage].self, forKey: .upgrade)) ?? nil
                remove = (try? c?.decodeIfPresent([HeldPackage].self, forKey: .remove)) ?? nil
            }

            /// WHETHER THIS IS A PLAN THE PERSON CAN BE SHOWN. The id is the
            /// host's sixteen lowercase hex characters, which is all the
            /// host will take; at least one list has something in it, since
            /// a confirmation of nothing asks nothing; and every entry has a
            /// name, since a row with no name is not a package anybody can
            /// weigh. Anything else is not offered at all (C-5). The same
            /// rule as Android's.
            var isWhole: Bool {
                guard let id, id.count == 16, id.allSatisfy({ $0.isHexDigit && !$0.isUppercase }) else { return false }
                let all = (install ?? []) + (upgrade ?? []) + (remove ?? [])
                return !all.isEmpty && all.allSatisfy { !($0.name ?? "").isEmpty }
            }

            /// Whether saying yes removes anything, which is what makes the
            /// confirming button destructive.
            var removes: Bool { !(remove ?? []).isEmpty }
        }

        /// The same health with a channel the host has just confirmed.
        ///
        /// Every field is `let`, so this rebuilds rather than mutates — which is
        /// the point: a struct nobody can half-update cannot drift into a state
        /// the host never reported.
        /// The same rebuild, for what a check just found.
        ///
        /// A CHECK IS THE FRESHEST THING ANYBODY HAS ABOUT THIS BOX, and it was
        /// being rendered into a text box and then discarded while the row went
        /// on showing a cache. `rebootRequired` is carried over rather than
        /// invented: the check does not report it, and false would clear a real
        /// pending reboot.
        func withUpdates(_ w: Waiting) -> HostHealth {
            let app = w.app
            let sys = w.system
            let next = Updates(
                appBehind: app?.kind == "checkout" ? app?.behind : nil,
                // `text` is a sentence either way — "No system packages are
                // waiting." is a fine answer and a terrible value for a field
                // whose emptiness hides the Apply upgrade button.
                system: sys?.pending == true ? sys?.text : nil,
                rebootRequired: updates?.rebootRequired,
                release: app?.kind == "release"
                    ? Release(available: app?.available, configured: app?.configured, message: app?.text)
                    : nil,
                appPending: app?.pending,
                // Carried over when the reply does not say: an older host's
                // check must not clear what its frame reported.
                grants: w.grants ?? updates?.grants,
                // A Check reads the same record the frame does, so what it
                // says replaces what the frame said, nil included.
                incomplete: w.incomplete,
            )
            return HostHealth(
                account: account, credential: credential, version: version, updates: next,
                loggedIn: loggedIn, claudeAccounts: claudeAccounts, runnerAuth: runnerAuth, running: running,
                maxSessions: maxSessions, bin: bin, channel: channel, channelPinned: channelPinned,
                sandbox: sandbox, sandboxed: sandboxed, sandboxedWhy: sandboxedWhy, sandboxedAlso: sandboxedAlso, labels: labels, setLabels: setLabels, logs: logs, houseRules: houseRules, admins: admins,
                permissions: permissions, browse: browse, engines: engines, apiProviders: apiProviders,
                enginesImage: enginesImage, enginesOff: enginesOff, apiProvidersOff: apiProvidersOff,
                `protocol`: `protocol`, engineSignins: engineSignins, platform: platform,
                startsSessions: startsSessions, spawnEngines: spawnEngines,
                checkpoints: checkpoints, checkpointsWhy: checkpointsWhy,
                egress: egress, egressSource: egressSource, egressWhy: egressWhy, egressSeen: egressSeen, egressLan: egressLan, egressAllowed: egressAllowed,
            )
        }

        func withChannel(_ channel: String, pinned: Bool) -> HostHealth {
            HostHealth(
                account: account, credential: credential, version: version, updates: updates,
                loggedIn: loggedIn, claudeAccounts: claudeAccounts, runnerAuth: runnerAuth, running: running,
                maxSessions: maxSessions, bin: bin, channel: channel, channelPinned: pinned,
                sandbox: sandbox, sandboxed: sandboxed, sandboxedWhy: sandboxedWhy, sandboxedAlso: sandboxedAlso, labels: labels, setLabels: setLabels, logs: logs, houseRules: houseRules, admins: admins,
                permissions: permissions, browse: browse, engines: engines, apiProviders: apiProviders,
                enginesImage: enginesImage, enginesOff: enginesOff, apiProvidersOff: apiProvidersOff,
                `protocol`: `protocol`, engineSignins: engineSignins, platform: platform,
                startsSessions: startsSessions, spawnEngines: spawnEngines,
                checkpoints: checkpoints, checkpointsWhy: checkpointsWhy,
                egress: egress, egressSource: egressSource, egressWhy: egressWhy, egressSeen: egressSeen, egressLan: egressLan, egressAllowed: egressAllowed,
            )
        }

        /// The same health with an image the host has just confirmed.
        ///
        /// A REBUILD AND NOT A MUTATION, like the two above: a struct nobody can
        /// half-update cannot drift into a state the host never reported.
        func withSandbox(_ sandbox: Sandbox) -> HostHealth {
            HostHealth(
                account: account, credential: credential, version: version, updates: updates,
                loggedIn: loggedIn, claudeAccounts: claudeAccounts, runnerAuth: runnerAuth, running: running,
                maxSessions: maxSessions, bin: bin, channel: channel, channelPinned: channelPinned,
                sandbox: sandbox, sandboxed: sandboxed, sandboxedWhy: sandboxedWhy, sandboxedAlso: sandboxedAlso, labels: labels, setLabels: setLabels, logs: logs, houseRules: houseRules, admins: admins,
                permissions: permissions, browse: browse, engines: engines, apiProviders: apiProviders,
                enginesImage: enginesImage, enginesOff: enginesOff, apiProvidersOff: apiProvidersOff,
                `protocol`: `protocol`, engineSignins: engineSignins, platform: platform,
                startsSessions: startsSessions, spawnEngines: spawnEngines,
                checkpoints: checkpoints, checkpointsWhy: checkpointsWhy,
                egress: egress, egressSource: egressSource, egressWhy: egressWhy, egressSeen: egressSeen, egressLan: egressLan, egressAllowed: egressAllowed,
            )
        }

        /// The same health with labels the host has just confirmed.
        ///
        /// BOTH LISTS MOVE TOGETHER. Updating `setLabels` and leaving `labels`
        /// alone would draw a chip that is gone, or hide one that is there,
        /// until the next health frame fifteen seconds later — and the person
        /// is looking straight at the thing they just changed.
        func withLabels(all: [String], set: [String]) -> HostHealth {
            HostHealth(
                account: account, credential: credential, version: version, updates: updates,
                loggedIn: loggedIn, claudeAccounts: claudeAccounts, runnerAuth: runnerAuth, running: running,
                maxSessions: maxSessions, bin: bin, channel: channel, channelPinned: channelPinned,
                sandbox: sandbox, sandboxed: sandboxed, sandboxedWhy: sandboxedWhy, sandboxedAlso: sandboxedAlso, labels: all, setLabels: set, logs: logs, houseRules: houseRules, admins: admins,
                permissions: permissions, browse: browse, engines: engines, apiProviders: apiProviders,
                enginesImage: enginesImage, enginesOff: enginesOff, apiProvidersOff: apiProvidersOff,
                `protocol`: `protocol`, engineSignins: engineSignins, platform: platform,
                startsSessions: startsSessions, spawnEngines: spawnEngines,
                checkpoints: checkpoints, checkpointsWhy: checkpointsWhy,
                egress: egress, egressSource: egressSource, egressWhy: egressWhy, egressSeen: egressSeen, egressLan: egressLan, egressAllowed: egressAllowed,
            )
        }
    }

    /// A host as the fleet snapshot describes it — state, reason, and whatever
    /// the box last reported about itself.
    struct FleetHost: Codable, Identifiable, Hashable {
        let hostId: String
        let state: String?
        let reason: String?
        /// The code beside `reason` (registry.js), set in the same branches:
        /// `ok`, `no_login`, `silent`, `connecting` and the rest. The row's
        /// word comes from it (ReasonWords.host) and the sentence moves to
        /// the page's Details. Nil from a coordinator too old to send it,
        /// and then the row shows the sentence as it always did.
        var reasonCode: String?
        let health: HostHealth?
        /// A runner: a machine somebody started for an hour, expected to vanish.
        var ephemeral: Bool?
        /// Whether a new session from this person would reach it now, by the
        /// rule placement uses (core.js, takesSessions). Nil from a coordinator
        /// too old to say, and then a healthy machine is offered as before.
        var takesSessions: Bool?
        /// A pool's own machine: it holds the pool and runs no sessions.
        var holder: Bool?
        /// The pool it holds, for the person whose pool it is (core.js
        /// holdsFor): the address its page offers Make it again for. Nil for
        /// anybody else, for one that has not said, and from a coordinator
        /// too old to say, each of which offers nothing (C-2, C-5).
        var holds: String?
        /// What kind of place `holds` is, `xo` or `proxmox` (core.js
        /// holdsFor), so the row can name the hypervisor (holderHolds). Nil
        /// beside a nil `holds`, and from a coordinator too old to say, and
        /// then the row names the address alone.
        var holdsKind: String?
        /// A LASTING MACHINE (protocol 32): the hypervisor it was made on,
        /// shown to its owner and the fleet's admin. Nil for every other machine.
        var lasting: LastingPlace?

        struct LastingPlace: Codable, Hashable {
            let kind: String
            let address: String
        }

        /// Whether this person may change its releases, image or labels,
        /// update or upgrade it, or reboot it, by the rule placement refuses
        /// those verbs with (hosts.js administers): every machine for the
        /// admin, and for a member only one that runs their work alone. Nil
        /// from a coordinator too old to say, which is cannot tell, so the
        /// controls are drawn as before and a refusal says why.
        var administers: Bool?
        var id: String { hostId }

        /// Whether its page draws those controls (C-2): not where the
        /// coordinator said no, because there they are refused. Nil draws
        /// them as before, since hiding a control on a guess is a claim the
        /// page cannot back (C-5).
        var mayAdminister: Bool { administers != false }

        /// Why a session here is not offered Resume, as the session's page
        /// says it, or nil where it is (C-2). The coordinator resumes a
        /// session only on a machine whose sessions are sandboxed or that this
        /// person administers (hosts.js runsSessionsFor, docs/security.md G8),
        /// because without the sandbox a session is a pane under the account
        /// that holds everyone's credentials there.
        ///
        /// THE SAME RULE, read off the same two answers the snapshot carries.
        /// A box that has not said whether it is sandboxed is not, as the
        /// coordinator reads it, and the line says it has not said rather than
        /// that it is off (C-5). A coordinator too old to send `administers`
        /// is older than the rule too, so nil offers Resume as before, and a
        /// refusal still says why.
        ///
        /// ONE SENTENCE, IN PERSON-WORDS. It named the box's reason
        /// (`sandboxedWhy`, `sandboxedAlso`: root, docker, an environment
        /// variable) and what to change, in the coordinator's words, on every
        /// row of the session list. That is the machine's business and its
        /// admin's, so it belongs on the machine's page, which still reads
        /// the two fields; here a person who cannot resume is told that, and
        /// who can. The row says less still: `resumeKeptRow`. The same words
        /// as Android.
        ///
        /// `platform`, A MAC, GETS THE SAME SENTENCE and no fix, as the
        /// coordinator's NOT_CONTAINED entry has none: "your admin can resume
        /// it" is true there, and there is nothing else a person could do.
        /// The machine's page says why (MacWords.noSandbox).
        var resumeKept: String? {
            guard administers == false, health?.sandboxed != true else { return nil }
            guard health?.sandboxed == false else {
                return "\(hostId) has not said whether it isolates sessions. Your admin can resume it."
            }
            return "\(hostId) runs sessions without full isolation. Your admin can resume it."
        }

        /// The row's verdict where `resumeKept` is not nil: the list says who
        /// can, and the page says why.
        static let resumeKeptRow = "Only an admin can resume this"

        /// Whether a running session here can have its ports opened on this
        /// phone (docs/browse.md): the machine says it contains its sessions,
        /// and is new enough to say so at all.
        var opensSessionPorts: Bool { health?.browse?.sessions == true }

        /// Whether this person can open pages through this machine: they
        /// administer it, and its owner listed something or turned on the
        /// web. The coordinator refuses everybody else, so the button is not
        /// drawn for them (C-2).
        var opensPages: Bool {
            guard administers == true, let b = health?.browse else { return false }
            return b.web == true || !(b.hosts ?? []).isEmpty
        }

        /// Is there anything of ours to apply? Asked once, so the version line
        /// and the buttons cannot disagree about whether this box is current.
        var updatePending: Bool { health?.updates?.appUpdatePending == true }

        /// The row's word for why it is not healthy (ReasonWords.host), or
        /// nil: a healthy machine, a code never met, or an older coordinator
        /// that sent none. Nil puts the sentence on the row, as before.
        var reasonWord: String? { ReasonWords.host(reasonCode) }

        /// What the Machines row shows under the state: the word where there
        /// is one, else the sentence. The same rule as Android's
        /// `FleetHost.reasonRow`.
        var reasonRow: String? { reasonWord ?? reason }
    }

    struct Host: Codable, Identifiable, Hashable {
        let hostId: String
        let fingerprint: String
        let enrolledBy: String?
        let enrolledAt: Double?
        let lastSeenAt: Double?
        let revokedAt: Double?
        /// The box's own public key, which a phone approves for its person's
        /// vault by (PhoneVault). Nil from a coordinator too old to list it.
        var publicJwk: PublicKey?
        var ephemeral: Bool?
        /// Whose temporary machine this is, by email. The coordinator shows a
        /// member only their own and nil for anybody else's (core.js
        /// enrolledHostsFor), and an admin every one, so a page compares it
        /// with who is signed in rather than reading present as "mine".
        var owner: String?

        struct PublicKey: Codable, Hashable {
            let kty: String
            let crv: String
            let x: String
            let y: String
        }

        var id: String { hostId }
        var isRevoked: Bool { (revokedAt ?? 0) > 0 }
    }

    func registerDevice(token: Data) async throws {
        let hex = token.map { String(format: "%02x", $0) }.joined()
        var body: [String: Any] = ["platform": "ios", "token": hex]
        // THE KEY THIS INSTALL OPENS WITH, so its notifications are sealed to
        // it (docs/push-encryption.md). A keychain that is locked or busy
        // does not stop the registration: it goes with the last key this
        // phone sent, because the coordinator keeps a key only when one is
        // sent and this phone must never go back to plaintext, nor stop
        // sending a new APNs token. Absent only on a phone with no key sent on
        // record that cannot use one now: one that has never sent a key, or a
        // reinstalled app, whose record went with its defaults while the
        // keychain item stayed, meeting a keychain error on its first
        // registration. That one goes as plaintext until the next registration
        // reads the key (PushKey.registrationKey).
        if let pushKey = PushKey.registrationKey() {
            body["pushKey"] = pushKey
        }
        _ = try await post("/api/devices", body: body)
    }

    /// - Parameter numeric: keys the protocol types as `int`. They travel as
    ///   Swift Strings for convenience and must be sent as JSON NUMBERS —
    ///   `validateIntent` requires a safe integer and refuses `"2"`, which
    ///   would be a rejection after the version handshake had already agreed.
    /// Send a held command again, under the id it was queued with.
    func resend(_ entry: Outbox.Held) async throws -> Reply {
        try await intent(
            entry.verb,
            params: entry.params,
            host: entry.host,
            numeric: Set(entry.numeric),
            idempotencyKey: entry.id
        )
    }

    /// What the person asked for, in their words, for the pending list.
    static func describe(verb: String, params: [String: String]) -> String {
        let name = params["name"] ?? ""
        switch verb {
        case "start": return name.isEmpty ? "Starting a session" : "Starting \(name)"
        case "stop": return "Stopping \(name)"
        case "resume": return "Resuming \(name)"
        case "forget": return "Forgetting \(name)"
        case "restore": return "Restoring \(name)"
        case "purge": return "Purging \(name)"
        case "answer": return "Answering \(name)"
        case "send": return "Sending \(name) a message"
        case "provision":
            if params["platform"] == "lab" { return "Asking your hypervisor for a machine in a lab" }
            return params["platform"] == "vm" ? "Asking your hypervisor for a machine" : "Asking for a \(params["platform"] ?? "temporary") machine"
        case "writefile": return "Writing \(params["path"] ?? "a file") in \(name)"
        case "copyfile": return "Copying \(params["path"] ?? "a file") in \(name)"
        case "deletefile": return "Deleting \(params["path"] ?? "a file") in \(name)"
        default: return verb
        }
    }

    private func intent(
        _ verb: String,
        params: [String: String] = [:],
        host: String? = nil,
        numeric: Set<String> = [],
        idempotencyKey: String? = nil,
        extra: [String: Any] = [:],
        spawn: SessionTrees.Ask? = nil
    ) async throws -> Reply {
        var typed: [String: Any] = [:]
        for (key, value) in params {
            typed[key] = numeric.contains(key) ? (Int(value) ?? 0) : value
        }
        // THE GRANT FOR A TREE'S SESSIONS, signed before anything is sent:
        // a start that names a tree without it is refused, so one this phone
        // cannot sign is not sent at all, and says why.
        var spawnGrant: [String: Any]?
        if let spawn {
            let signing = DeviceSigning(settings: settings, fleet: await signingFleet(for: ["*"]))
            spawnGrant = signing.delegation(spawn)
            if spawnGrant == nil {
                await signing.listIfNeeded(self)
                spawnGrant = signing.delegation(spawn)
            }
            guard spawnGrant != nil else { return Reply(ok: false, text: SessionTrees.notListed, sessions: nil) }
        }
        let id = idempotencyKey ?? "app-\(UUID().uuidString)"
        var body: [String: Any] = [
            "verb": verb,
            "params": typed,
            "actor": "app:ios",
            // An idempotency key the SERVER honours: a retry of `start` returns
            // the original outcome rather than starting a second session.
            //
            // Supplied by the caller when this command has been HELD, so a
            // retry carries the id it was queued under. Minted here only for a
            // command being sent for the first time.
            "id": id,
        ]
        if let host, !host.isEmpty {
            body["host"] = host
            // SIGNED BY THIS PHONE, for the box it names, over exactly what is
            // sent (DeviceSigning.swift). Signed at sending, so a held command
            // sent again later carries a fresh time.
            //
            // LISTED FIRST, WHEN IT IS NOT YET. This started the listing in
            // the background and sent the tap unsigned, so the first Apply
            // update after a GitHub sign-in reached a box that enforces a
            // quarter of a second before the minter listed the key, and was
            // refused as not signed, with the refusal's steps pointing at a
            // delegation that could not have carried it. Now a verb a box
            // would want signed waits for the listing, at most once in ten
            // minutes (listIfNeeded), and is signed if it landed. One that
            // goes unsigned anyway (list, status) still only starts it, so
            // the key is listed before the first tap that needs it.
            //
            // FOR THE FLEET AS WELL, when this box can check that (protocol
            // 27, SigningFleet), and then `fleet` goes beside `sig`: the
            // coordinator compares the bytes it would rebuild, and only this
            // says which ones were signed.
            var signedFor: String?
            if !IntentSigning.unsignedVerbs.contains(verb) { signedFor = await signingFleet(for: [host]) }
            let signing = DeviceSigning(settings: settings, fleet: signedFor)
            var signed = signing.signature(verb: verb, params: typed, id: id, host: host)
            if signed == nil {
                if IntentSigning.unsignedVerbs.contains(verb) {
                    let fleet = self
                    Task { await signing.listIfNeeded(fleet) }
                } else {
                    await signing.listIfNeeded(self)
                    signed = signing.signature(verb: verb, params: typed, id: id, host: host)
                }
            }
            if let signed {
                body["sig"] = signed.sig
                body["kid"] = signed.kid
                body["issuedAt"] = signed.issuedAt
                if let signedFor { body["fleet"] = signedFor }
            }
            // The grant for the tree's sessions rides beside the signed start.
            if let spawnGrant { body["delegation"] = [spawnGrant] }
        } else if !IntentSigning.unsignedVerbs.contains(verb) {
            // PLACED BY THE FLEET, so no box to sign for: a delegation instead,
            // for exactly this verb with exactly these parameters, to whichever
            // box it lands on, for ten minutes. A start held until the machine
            // a provision makes has joined gets its own, for an hour, over the
            // fields the coordinator keeps of it (docs/signed-intents.md).
            //
            // A START AS A MEMBER NAMES THAT MEMBER IN ITS GRANT, beside the
            // parameter it must match: a box takes a delegated start as a
            // member only from a grant that names it. Any other request
            // names none, and signs what it always did.
            //
            // EACH WAY THE FLEET NEEDS (signingFleets): the first carried, the
            // other kept for this person ahead of it (keepBeside).
            let startsAs = verb == "start" ? (params["member"] ?? "") : ""
            let forms = await signingFleets(for: ["*"])
            for other in forms.dropFirst() {
                await keepBeside(placedGrants(fleet: other, verb: verb, match: typed, startsAs: startsAs, extra: extra))
            }
            var delegations = placedGrants(fleet: forms[0], verb: verb, match: typed, startsAs: startsAs, extra: extra)
            // AND THE GRANT FOR A TREE'S SESSIONS beside the placed one: the
            // fleet keeps two a request carries, and these are the two.
            if let spawnGrant { delegations.append(spawnGrant) }
            if !delegations.isEmpty { body["delegation"] = delegations }
        }
        for (key, value) in extra { body[key] = value }
        do {
            let data = try await post("/api/intent", body: body)
            return try JSONDecoder().decode(Reply.self, from: data)
        } catch {
            // HELD, NOT LOST — but only when the fleet could not be REACHED.
            // A refusal is an answer, and replaying an answer is how somebody's
            // revoked credential retries all night. See isDeliveryFailure.
            // NOT HELD WHEN IT CARRIES MORE THAN PARAMS: the outbox replays
            // verb, params and host, and a replay that dropped a session
            // request would start a machine nobody is waiting on, and one that
            // dropped a tree's grant would be refused for the tree it kept.
            guard idempotencyKey == nil,
                  extra.isEmpty,
                  spawnGrant == nil,
                  isDeliveryFailure(error),
                  let outbox,
                  let entry = outbox.hold(verb: verb, params: params, numeric: numeric, host: host,
                                          summary: Self.describe(verb: verb, params: params))
            else { throw error }
            return Reply(
                ok: true,
                text: "Held on this phone. \(entry.summary) will be sent once the connection is back.",
                sessions: nil
            )
        }
    }

    private func post(_ path: String, body: [String: Any], authenticated: Bool = true) async throws -> Data {
        try await send("POST", path, body: body, authenticated: authenticated)
    }

    private func get(_ path: String) async throws -> Data {
        try await send("GET", path, body: nil)
    }

    private func send(
        _ method: String,
        _ path: String,
        body: [String: Any]?,
        authenticated: Bool = true
    ) async throws -> Data {
        try await exchange(method, path, body: body, authenticated: authenticated).data
    }

    /// `send`, with the status beside the body, for the callers that have to
    /// tell a route this coordinator does not have (404), or a refusal, from
    /// its answer.
    private func exchange(
        _ method: String,
        _ path: String,
        body: [String: Any]?,
        authenticated: Bool = true
    ) async throws -> (data: Data, status: Int) {
        // Already normalised by Settings — scheme present, no whitespace, no
        // trailing slash — so this is a parse, not a repair.
        guard let url = URL(string: settings.coordinatorURL + path) else {
            throw FleetError.message("That fleet address is not a URL")
        }
        // NOT OVER CLEARTEXT. Every request from here carries a Bearer
        // credential, and the replies carry session names, prompts and the
        // email of whoever is signed in. On plain http all of that is readable
        // by anything between the phone and the box, and the credential is
        // replayable — a passive listener does not have to break anything, only
        // be present.
        //
        // Loopback and .local are exempt because they cannot leave the device
        // or the link, and a coordinator on the same machine is how this gets
        // developed. That is exactly the exemption Apple carved out as
        // NSAllowsLocalNetworking, so the app's ATS entry and this check agree.
        //
        // ATS was already refusing everything else — this changes the failure
        // from an opaque "could not connect" into a sentence naming the cause,
        // which is the difference between a person fixing their URL and a
        // person concluding the fleet is down.
        if url.scheme?.lowercased() != "https", !Self.isLocal(url.host) {
            throw FleetError.message(
                "Refusing to send your credential over plain http. Use https:// for \(url.host ?? "that address")."
            )
        }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        if authenticated, !settings.credential.isEmpty {
            request.setValue("Bearer \(settings.credential)", forHTTPHeaderField: "authorization")
            // AN ADMIN SEEING THE FLEET AS A MEMBER: the coordinator answers
            // this as a member's request, so every list and refusal is the one
            // a member gets, not an imitation of it drawn here.
            if settings.viewAsMember { request.setValue("member", forHTTPHeaderField: "x-fleetwright-view") }
        }
        // Long, because a `start` waits out the Remote Control check on the
        // host. A short timeout reports a working fleet as unreachable.
        request.timeoutInterval = 120
        if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body) }

        let (data, response) = try await URLSession.shared.data(for: request)
        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
            // A credential is revoked by somebody deliberately removing this
            // device. Clearing it here is what turns "every request fails" into
            // "sign in again", which is the actual remedy.
            if authenticated, !settings.credential.isEmpty {
                await MainActor.run { settings.signOut() }
                throw FleetError.message("This device is no longer allowed in. Sign in again.")
            }
            throw FleetError.message("That was refused.")
        }
        return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
    }
}

extension Bundle {
    /// The two numbers that identify a build, for the settings screen. The
    /// short version is what the App Store shows and is the same for every
    /// build of a release; CFBundleVersion is the one that differs.
    var shortVersion: String { infoDictionary?["CFBundleShortVersionString"] as? String ?? "?" }
    var buildNumber: String { infoDictionary?["CFBundleVersion"] as? String ?? "?" }
}

extension Fleet {
    /// Somewhere cleartext cannot escape to: the device itself, or the local
    /// link. Matches ATS's NSAllowsLocalNetworking rather than inventing a
    /// second definition of "local" that would disagree with the platform.
    ///
    /// A TAILNET ADDRESS IS NOT ON THIS LIST, deliberately. It is encrypted by
    /// WireGuard, which is a good argument and the wrong layer: this app cannot
    /// tell a tailnet IP from any other address in that range, and Tailscale
    /// hands out real HTTPS certificates for ts.net names anyway. The workflow
    /// is served by `tailscale cert`, not by an exception here.
    static func isLocal(_ host: String?) -> Bool {
        guard let host = host?.lowercased(), !host.isEmpty else { return false }
        return host == "localhost"
            || host == "127.0.0.1"
            || host == "::1"
            || host == "[::1]"
            || host.hasSuffix(".local")
    }
}

enum FleetError: LocalizedError {
    case message(String)
    var errorDescription: String? {
        switch self { case .message(let text): return text }
    }
}

/// Where the coordinator is, and this device's own credential.
///
/// §5 is explicit that a credential must never be baked into an app binary — it
/// is public the moment somebody pulls the IPA. It is also not typed in any
/// more: signing in mints one for THIS device, which is what makes losing a
/// phone one revocation instead of a fleet-wide rotation.
@Observable
final class Settings {
    /// Not sensitive: an origin, and the app refuses to talk to any other.
    /// Normalised ON WRITE, so every reader gets something usable and no
    /// caller has to remember. Assigning inside `didSet` does not re-enter it.
    var coordinatorURL: String {
        didSet {
            let tidy = CoordinatorURL.normalise(coordinatorURL)
            if tidy != coordinatorURL { coordinatorURL = tidy }
            UserDefaults.standard.set(coordinatorURL, forKey: "coordinatorURL")
        }
    }

    /// THE FLEET SAID IT MOVED, AND THIS PHONE COULD NOT CHECK IT, so it kept
    /// its address (Moving.follow). Shown under You until a check passes or
    /// the fleet says nothing. Not kept across launches: the next one asks.
    var moveDoubt = false

    /// Where this app was pointed before somebody tapped into the demo, so
    /// leaving it puts them back rather than making them re-type a URL.
    var urlBeforeDemo: String {
        didSet { UserDefaults.standard.set(urlBeforeDemo, forKey: "urlBeforeDemo") }
    }

    /// The keychain, not UserDefaults.
    ///
    /// This credential can start and stop sessions on every machine in the
    /// fleet. UserDefaults is a plist in the app container: not readable by
    /// other apps on a healthy device, but it is plain text on disk, it goes
    /// into an unencrypted backup, and it is there for anything that gets file
    /// access to the container. None of that is an acceptable place for a
    /// credential with this reach, and CodeQL was right to say so.
    var credential: String {
        didSet { Keychain.set(credential, for: Self.credentialKey) }
    }

    /// Who this device is signed in as. Not a secret — it is displayed — and
    /// deliberately not the thing that authorises anything.
    var signedInAs: String {
        didSet { UserDefaults.standard.set(signedInAs, forKey: "signedInAs") }
    }

    /// The phrase somebody chose for themselves.
    ///
    /// Stored even though iOS will not let us register it: the app shows it
    /// back, so returning to that screen shows their choice rather than an
    /// empty field that looks like it was forgotten. Not a claim that Siri
    /// knows it — only that they told us.
    var customPhrase: String {
        didSet { UserDefaults.standard.set(customPhrase, forKey: "customPhrase") }
    }

    /// This phone's own GitHub sign-in (PhoneGitHub.swift), as JSON, in the
    /// keychain beside the fleet credential: it is a token that starts your
    /// runners, so it gets the same care.
    var githubSignIn: String {
        didSet { Keychain.set(githubSignIn, for: "githubSignIn") }
    }

    /// Take up what the keychain holds now, if another `Settings` changed it.
    ///
    /// A Shortcut and a notification action each build their own `Settings`,
    /// and a renewal made through one of them spends the refresh token this
    /// one still holds: GitHub's work once. Read before renewing, so this one
    /// renews with the token that is actually current.
    func reloadGithubSignIn() {
        let stored = Keychain.get("githubSignIn") ?? ""
        if stored != githubSignIn { githubSignIn = stored }
    }

    /// The minting Worker's public key, as whoever runs the fleet gave it to
    /// you. Not a secret: it is what this phone checks before sealing anything.
    var minterPin: String {
        didSet { UserDefaults.standard.set(minterPin, forKey: "minterPin") }
    }

    /// Whether the person signed in is this fleet's admin. NIL IS CANNOT TELL:
    /// not asked yet, or a coordinator too old to say. Admin-only rows are
    /// drawn only for `true`, so not knowing draws nothing rather than a
    /// control that answers "needs an admin credential". Not stored: it is
    /// the coordinator's to say, and it is asked again on every launch.
    var admin: Bool? = nil

    /// An admin looking at the fleet as a member would. Sent with every
    /// request (see `send`), so the coordinator answers as it would a member:
    /// fewer sessions, other people's machines without their accounts, and the
    /// refusals. Kept across launches, and said on the session list, so an
    /// admin cannot forget they are in it.
    var viewAsMember: Bool {
        didSet { UserDefaults.standard.set(viewAsMember, forKey: "viewAsMember") }
    }

    /// Whether admin-only rows are drawn: an admin, not viewing as a member.
    var showsAdmin: Bool { admin == true && !viewAsMember }

    private static let credentialKey = "credential"

    init() {
        // Normalised on the way IN as well as on the way out: a value stored by
        // an older build predates the tidying, and the first thing that happens
        // to it should not be a request to a URL that cannot parse.
        // `didSet` does not run during init, so this is explicit.
        coordinatorURL = CoordinatorURL.normalise(UserDefaults.standard.string(forKey: "coordinatorURL") ?? "")
        urlBeforeDemo = UserDefaults.standard.string(forKey: "urlBeforeDemo") ?? ""
        credential = Keychain.get(Self.credentialKey) ?? ""
        signedInAs = UserDefaults.standard.string(forKey: "signedInAs") ?? ""
        customPhrase = UserDefaults.standard.string(forKey: "customPhrase") ?? ""
        githubSignIn = Keychain.get("githubSignIn") ?? ""
        minterPin = UserDefaults.standard.string(forKey: "minterPin") ?? ""
        viewAsMember = UserDefaults.standard.bool(forKey: "viewAsMember")

        // Nothing is carried over from the build that asked for an admin token.
        // That token is the fleet's break-glass credential and every phone had
        // the same one; silently promoting it to this device's credential would
        // preserve exactly what this replaces. It is deleted instead, and the
        // app asks to sign in.
        Keychain.set("", for: "apiToken")
        UserDefaults.standard.removeObject(forKey: "apiToken")
    }

    @MainActor
    func signOut() {
        credential = ""
        signedInAs = ""
        admin = nil
        viewAsMember = false
        // THE HYPERVISOR CREDENTIALS GO WITH THE SIGN-IN. They are kept by
        // address, not by account: the pool tokens setup sealed to this
        // phone, the admin sign-ins kept behind Face ID, the keys a running
        // setup's token comes back to, a Proxmox node's root password while
        // a run is followed, and the secrets this phone lets a pool's own
        // machines in with. Signing out removed the fleet credential and
        // left all of that, so the next person to sign in on this phone
        // could reach every pool the last one had, phone-direct and past
        // the coordinator (docs/manage.md). A pool kept in the fleet is
        // still in its owner's vault; one kept only here is set up again.
        XOSetupHandoff.forgetAll()
        XOSaved.forgetAll()
        ProxmoxDirectHandoff.forgetAll()
        ProxmoxThroughHandoff.forgetAll()
        ProxmoxKept.forgetAll()
        PhoneSSHKey.forgetAll()
        HolderJoin.forgetAll()
    }

    /// Ask the fleet whether this person is an admin. A failure keeps what
    /// was known, the way every list here does, rather than forgetting it
    /// because the network blinked.
    @MainActor
    func refreshAdmin() async {
        guard configured else {
            admin = nil
            return
        }
        if let me = try? await Fleet(settings: self).me() { admin = me.admin }
    }

    /// Reachable AND allowed in. Both matter: a URL with no credential gets a
    /// 401 on every call, which reads as a broken fleet rather than a phone
    /// that has not signed in.
    var configured: Bool { !coordinatorURL.isEmpty && !credential.isEmpty }
    var hasCoordinator: Bool { !coordinatorURL.isEmpty }
}

/// The smallest keychain wrapper that is correct.
///
/// No dependency, in keeping with the rest of this app: a generic-password
/// item is three Security calls, and a library to make them shorter would be
/// carried for the life of the app.
enum Keychain {
    private static let service = "network.thetech.fleetwright"

    private static func query(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }

    /// @param value an empty string deletes the item rather than storing "".
    static func set(_ value: String, for account: String) {
        SecItemDelete(query(account) as CFDictionary)
        guard !value.isEmpty, let data = value.data(using: .utf8) else { return }

        var item = query(account)
        item[kSecValueData as String] = data
        // ThisDeviceOnly keeps it out of backups and off any other device;
        // AfterFirstUnlock so a notification arriving on a locked phone can
        // still be acted on. `WhenUnlocked` would be stricter and would break
        // exactly that.
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(item as CFDictionary, nil)
    }

    static func get(_ account: String) -> String? {
        var item = query(account)
        item[kSecReturnData as String] = true
        item[kSecMatchLimit as String] = kSecMatchLimitOne

        var out: CFTypeRef?
        guard SecItemCopyMatching(item as CFDictionary, &out) == errSecSuccess,
              let data = out as? Data,
              let string = String(data: data, encoding: .utf8)
        else { return nil }
        return string
    }
}

extension String {
    /// Nothing here but whitespace.
    ///
    /// NOT THE SAME QUESTION AS `isEmpty`, and the difference was a whole
    /// screen. `tmux capture-pane` returns every row of the visible region, so
    /// a session that has printed nothing answers Output with forty newlines
    /// rather than with nothing at all. That string is not empty, so every
    /// gate on this side let it through, and the app drew it exactly as asked:
    /// a card the height of the phone with nothing on it. The person who found
    /// it reasonably guessed a broken image.
    ///
    /// The host no longer sends that (see src/core/logs.js), and this is here
    /// because a phone in somebody's pocket talks to whatever host that fleet
    /// is running, which is not always the newest one. A screen should be able
    /// to tell "said nothing" from "said something" without depending on the
    /// other end to have been fixed.
    ///
    /// Android has always spelled this `isNotBlank`, from the Kotlin standard
    /// library, and drew no card at all on the reply that broke this one.
    var isBlank: Bool { trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}
