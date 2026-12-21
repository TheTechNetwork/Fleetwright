package network.thetech.fleetwright

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/**
 * What the fleet keeps of a start held until a new machine has joined
 * (`HELD_START_KEYS` in the coordinator), which is what the grant for that
 * start is made over. A checkpoint setting is among them: a grant that did
 * not name it would not cover it, and the machine would refuse the start.
 * The same list as iOS (Fleet.heldStartKeys).
 */
internal val HELD_START_KEYS = listOf("title", "brief", "mode", "task", "checkpointBranch", "checkpointEvery", "checkpointPublic")

/**
 * Talking to the coordinator.
 *
 * Deliberately HttpURLConnection rather than a client library. The whole API is
 * four endpoints returning flat JSON — §7 designed it that way so a Shortcut
 * could call it — and a dependency here would be carried for the life of the
 * app to save about thirty lines.
 */
class Fleet(
    private val settings: Settings,
    /**
     * Where a command goes when the fleet cannot be reached. Null for a Fleet
     * built for a one-off read, which carries no queue at all.
     */
    private val outbox: Outbox? = null,
) {

    /** A session as the coordinator reports it, with its host attached. */
    data class Session(
        val name: String,
        val title: String?,
        val status: String,
        val hostId: String?,
        val rcUrl: String?,
        val resumable: Boolean,
        /** Where the work is happening. Null from an older sidecar. */
        val cwd: String? = null,
        /**
         * When it started, epoch millis. A DURATION would be stale the moment
         * it was serialised; the arithmetic belongs here, where the clock is
         * live.
         */
        val startedAt: Long? = null,
        /** Whose Claude account it runs on: an email, or "shared". */
        val account: String? = null,
        /**
         * What it is asking, when it is asking. Present only while a prompt is
         * on screen; the id is what makes answering it later safe.
         */
        val prompt: Prompt? = null,
        /**
         * When this session's pane last changed, epoch millis.
         *
         * A timestamp rather than a duration, for the same reason [startedAt]
         * is: the phone doing the arithmetic is the only place it stays right
         * while a screen is open.
         *
         * Null for a session that is not running, and for one showing a
         * prompt: that pane is still because somebody has to answer it, which
         * is the opposite of idle.
         */
        val idleSince: Long? = null,
        /**
         * Is the pane showing the session's own prompt — finished, or between
         * things, and waiting for input?
         *
         * THE DIFFERENCE A TIMER CANNOT SEE. A finished session and a wedged
         * one both stop changing, and this app rendered both as "quiet for
         * 3h" — true of each, useful about neither, when which one it is is
         * the whole question somebody opens the app to ask.
         */
        val atRest: Boolean = false,
        /**
         * How full its window is: the tokens in context at the last assistant
         * turn, and the model that answered, as the host read them off the
         * transcript. No size and no percentage — the transcript does not say
         * how big the window is, and a table of models here would be wrong the
         * week one changed. Null is CANNOT TELL: not running, no turn yet, an
         * older host. Drawn as nothing, never as empty.
         */
        val context: ContextUsage? = null,
        /**
         * Since when it has been blocked on a person, epoch millis on the host's
         * clock, or null when it is not.
         *
         * THE "SINCE WHEN" THE STATE SENTENCE NEVER HAD. "Waiting for you" said
         * the same thing about a dialog that went up a moment ago and one that
         * has sat there since last night, and those are different errands. A
         * floor rather than a stopwatch: where only the pane showed it, the
         * host stamps the first look that saw it.
         *
         * Set even when the host could not read the question, so a session
         * waiting on something with no [prompt] still reads as waiting.
         */
        val awaitingSince: Long? = null,
        /**
         * How this run has spent its time — working, waiting on a person, at
         * its own prompt — from the session's own hooks. Closed totals and when
         * the open stretch began; the phone adds the open part, for the same
         * reason [startedAt] is a timestamp. Null is CANNOT TELL: an image older
         * than the hooks, a run that has said nothing yet.
         */
        val phases: Phases? = null,
        /**
         * What the conversation has cost, as Claude Code itself counted it. The
         * host reads the figure Claude Code writes into its transcript and never
         * prices anything; neither does this app. Null is CANNOT TELL and is
         * drawn as nothing, never as $0.00.
         */
        val spent: Spent? = null,
        /**
         * THE ARCHIVE (#346): the private repository it is pushed to before
         * it stops, and what happened the last time it was. All null on a
         * session with no archive and from a host older than archiving, and
         * nothing is drawn then: no archive is not "not archived".
         */
        val archive: String? = null,
        val archiveAt: Long? = null,
        val archiveOk: Boolean? = null,
        val archiveText: String? = null,
        /**
         * ITS CHECKPOINT COMMITS (protocol 35, docs/checkpoints.md): the
         * branch its checkout is pushed to, how often, whether a public
         * repository is allowed, the repository they go to once the machine
         * has seen the checkout, and how the last try went. All null for a
         * session with none and from a machine older than 35, and then
         * nothing is drawn: no checkpoints is not "none pushed".
         */
        val checkpointBranch: String? = null,
        val checkpointEvery: Int? = null,
        val checkpointPublic: Boolean? = null,
        val checkpointRepo: String? = null,
        val checkpointAt: Long? = null,
        val checkpointOk: Boolean? = null,
        val checkpointPushedAt: Long? = null,
        val checkpointCommit: String? = null,
        val checkpointText: String? = null,
        /**
         * THE MEMBER IT WAS STARTED AS, by the name it had at the start
         * (docs/members.md). Null for a session somebody started as
         * themselves and from a host older than protocol 19, and then
         * nothing is drawn.
         */
        val memberName: String? = null,
        /**
         * THE TASK IT IS WORK ON, by id, and the branch its box told it
         * (docs/tasks.md). Null for a session nobody started on a task and
         * from a host older than protocol 20, and then nothing is drawn: a
         * session with no task is not "no task yet".
         */
        val taskId: String? = null,
        val taskBranch: String? = null,
        /**
         * WHICH ENGINE IT IS ON, of the ones its member names, and how its
         * last turn ended (docs/engines.md): the list it was started with,
         * in order, which one its pane is on now, each move from one to the
         * next, oldest first, and the last turn's ending. [engines] is null
         * for a session whose machine named none, which is Claude Code as
         * before, and then nothing is drawn. The words are in Engines.kt.
         */
        val engines: List<EngineChoice>? = null,
        val engineAt: Int? = null,
        val engineLog: List<EngineMove> = emptyList(),
        val turn: Turn? = null,
        /**
         * ITS PLACE AMONG SESSIONS THAT START SESSIONS (protocol 26,
         * docs/session-trees.md): the tree it is in, how far below its
         * person's own session it is, and the session that started it, as
         * `<machine>/<name>`. All null for a session in no tree and from a
         * machine older than 26, and then nothing is drawn.
         */
        val tree: String? = null,
        val treeDepth: Int? = null,
        val treeParent: String? = null,
        /**
         * WHAT IT STARTED WITH ON THE INTERNET (docs/egress.md, [Egress]):
         * `allowlist`, `observe`, `open` or `none`, which can differ from its
         * machine's now, since a session keeps what it started with until it
         * restarts. Null is Unknown (C-5): a session recorded before its
         * machine said, or a machine too old to say.
         */
        val egress: String? = null,
        /**
         * WHETHER YOU MAY SEND THIS SESSION A MESSAGE (`send`, protocol 34),
         * as the fleet says it: true when its machine speaks 34 and the
         * session is yours, or runs as a member you may start as. The
         * fleet's own word, never the machine's. Null from a fleet older
         * than 34 and false for an admin looking at somebody else's: either
         * way no message field is drawn (C-2).
         */
        val maySend: Boolean? = null,
        /**
         * How many messages wait to be typed into it, as its machine counts
         * them. Null is CANNOT TELL (an older machine, or one that did not
         * say) and is never drawn as zero.
         */
        val queuedMessages: Int? = null,
        /**
         * Whether a message sent with an interrupt would stop what it is
         * doing, as its machine says: always for Claude Code, and for
         * another engine only in a session image that listens for it. Null
         * is cannot tell, and then no interrupt is offered.
         */
        val interruptible: Boolean? = null,
        /**
         * Whether it is in the middle of a turn, when its machine said
         * whether it is at its prompt. [atRest] reads a machine that said
         * nothing as false, which is right for a row and wrong for a
         * sentence that says "It's working": null here is cannot tell.
         */
        val midTurn: Boolean? = null,
    ) {
        /** One move from an engine to the member's next. [reason] is why the first one stopped: `limit`, `auth` or `model`. */
        data class EngineMove(val at: Long?, val from: String?, val to: String?, val reason: String?)

        /**
         * How its last turn ended. [reason] is one of `done`, `limit`, `auth`,
         * `model`, `refused`, `cut`, `cancelled` and `error`; [resetsAt] is
         * when a limit lifts, in epoch milliseconds, when the engine said.
         */
        data class Turn(val engine: String?, val reason: String?, val detail: String?, val model: String?, val resetsAt: Long?)

        /**
         * The engine's name for the session's row, only when it is not
         * Claude Code: every row would otherwise say the same thing and
         * mean nothing.
         */
        val engineOnRow: String? get() {
            val at = engineAt ?: return null
            val id = engines?.getOrNull(at)?.engine ?: return null
            return if (id == ENGINE_DEFAULT) null else engineName(id)
        }

        /**
         * "as Debbie", for a session started as a member, or null for one a
         * person started as themselves. Drawn where the account would be: a
         * member's session runs on the member's own sign-ins, and for an
         * agent that account is an address nobody holds. Same words as iOS.
         */
        val asMember: String? get() = memberName?.takeIf { it.isNotBlank() }?.let { "as $it" }

        /**
         * The archive line for the session's page, or null when it has none.
         * Before the first push it says so rather than implying one landed
         * (C-5); after, it is the host's own sentence about the last push.
         * Same words as iOS, held equal by test/linked-repos-in-apps.test.js.
         */
        val archiveLine: String? get() {
            val repo = archive?.takeIf { it.isNotBlank() } ?: return null
            if (archiveAt != null) archiveText?.takeIf { it.isNotBlank() }?.let { return it }
            return "Saves to $repo when it stops. Not saved yet."
        }

        /**
         * The checkpoint line for the session's page, or null when it has
         * none ([Checkpoints.line]). [now] is this phone's clock, in epoch
         * milliseconds. Same words as iOS, held equal by
         * test/fixtures/parity/checkpoint-line.json.
         */
        fun checkpointLine(now: Long = System.currentTimeMillis()): String? = Checkpoints.line(
            Checkpoints.Said(
                branch = checkpointBranch, every = checkpointEvery, allowPublic = checkpointPublic,
                repo = checkpointRepo, at = checkpointAt, ok = checkpointOk,
                pushedAt = checkpointPushedAt, commit = checkpointCommit, text = checkpointText,
            ),
            now,
        )

        // Not `Context`: android.content.Context is imported in this file, and a
        // nested class of the same name is a reading trap for whoever is next.
        data class ContextUsage(val tokens: Long?, val model: String?)

        /** Every field nullable, though the host always sends all six. */
        data class Phases(
            val since: Long?,
            val current: String?,
            val currentSince: Long?,
            val workingMs: Long?,
            val awaitingMs: Long?,
            val readyMs: Long?,
        )

        /**
         * The parts of Claude Code's figure this app draws. [complete] is false
         * when it said some model had no known price, which makes the dollars a
         * floor.
         */
        data class Spent(val usd: Double?, val complete: Boolean, val outputTokens: Long?, val asOf: Long?)

        /**
         * Blocked on a person: a question the host could read, or the host
         * saying it is waiting on one it could not.
         */
        val isWaitingOnYou: Boolean get() = prompt != null || awaitingSince != null || status == "awaiting-input"

        /**
         * "12m": how long it has waited on a person, or null under a minute and
         * when it is not waiting. Coarse, like [age], because the question is "a
         * moment or an hour", and the figure is a floor.
         */
        fun waitedFor(now: Long = System.currentTimeMillis()): String? {
            val since = awaitingSince?.takeIf { it > 0 } ?: return null
            val seconds = (now - since) / 1000
            if (seconds < 60) return null
            return coarse(seconds)
        }

        /**
         * "Worked 42m · waited on you 3m · at its prompt 1h 10m", or null.
         *
         * WORKING VERSUS WAITING, which is the question the stillness clock
         * cannot answer: forty minutes of work and two hours on a dialog look
         * the same on a pane. A stretch under a minute is left out rather than
         * drawn as noise, except the working one, which is the line's subject.
         * And when the host began counting well after the session started (a
         * restart of the box's hub), it says so instead of letting the missing
         * hours read as none. Same words as iOS, held equal by
         * test/telemetry-in-apps.test.js.
         */
        fun timeLine(now: Long = System.currentTimeMillis()): String? {
            if (!isRunning) return null
            val p = phases ?: return null
            val since = p.since ?: return null
            val current = p.current ?: return null
            val currentSince = p.currentSince ?: return null
            var working = p.workingMs ?: return null
            var waiting = p.awaitingMs ?: return null
            var ready = p.readyMs ?: return null
            val open = if (current == "ended") 0L else maxOf(0L, now - currentSince)
            when (current) {
                "working" -> working += open
                "awaiting" -> waiting += open
                "ready" -> ready += open
            }
            val parts = mutableListOf("Worked ${span(working)}")
            if (waiting >= 60_000) parts += "waited on you ${span(waiting)}"
            if (ready >= 60_000) parts += "at its prompt ${span(ready)}"
            val started = startedAt
            if (started != null && since - started >= 300_000) parts += "since ${span(now - since)} ago"
            return parts.joinToString(" · ")
        }

        /**
         * "$12.40 at API prices · 48k tokens out", or null.
         *
         * "AT API PRICES" because that is what the figure is: Claude Code prices
         * its own tokens at the API's list price, and on a Pro or Max sign-in
         * that is not what anybody is billed. A bare dollar sign would read as a
         * bill. "At least" when Claude Code said it could not price everything,
         * and "as of" when a running session's figure is from its last pause —
         * it is written when a turn ends, not during one. Same words as iOS.
         */
        fun spentLine(now: Long = System.currentTimeMillis()): String? {
            val s = spent ?: return null
            val parts = mutableListOf<String>()
            s.usd?.takeIf { it >= 0 }?.let { usd ->
                parts += "${if (s.complete) "" else "at least "}\$${String.format(java.util.Locale.ROOT, "%.2f", usd)} at API prices"
            }
            s.outputTokens?.takeIf { it >= 0 }?.let { out ->
                parts += "${compactTokens(out)}${if (out < 1000) "" else " tokens"} out"
            }
            if (parts.isEmpty()) return null
            val asOf = s.asOf
            if (isRunning && asOf != null && asOf > 0) {
                val age = (now - asOf) / 1000
                if (age >= 300) parts += "as of ${coarse(age)} ago"
            }
            return parts.joinToString(" · ")
        }

        /** What to show. The name is the identity; the title is for people. */
        val label: String get() = title?.takeIf { it.isNotBlank() } ?: name

        /**
         * "248k in context", or null when the host did not say. Same words as
         * iOS, held equal by test/context-and-usage-in-apps.test.js.
         */
        val contextLine: String? get() {
            if (!isRunning) return null
            val tokens = context?.tokens?.takeIf { it >= 0 } ?: return null
            return "${compactTokens(tokens)} in context"
        }

        companion object {
            /**
             * 412 → "412 tokens", 248_717 → "248k", 1_200_000 → "1.2M". Coarse
             * on purpose: the question is "how full", never the exact count.
             */
            fun compactTokens(tokens: Long): String = when {
                tokens < 1000 -> "$tokens tokens"
                tokens < 1_000_000 -> "${tokens / 1000}k"
                else -> String.format(java.util.Locale.ROOT, "%.1fM", tokens / 1_000_000.0)
            }

            /**
             * 42 minutes → "42m", 70 → "1h 10m", 120 → "2h". Finer than [age],
             * because "worked 1h" for seventy minutes hides most of an hour.
             */
            fun span(ms: Long): String {
                val minutes = ms / 60_000
                if (minutes < 1) return "under 1m"
                if (minutes < 60) return "${minutes}m"
                val rest = minutes % 60
                return if (rest == 0L) "${minutes / 60}h" else "${minutes / 60}h ${rest}m"
            }

            /** The same coarse units as [age]: "9m", "3h", "2d". */
            fun coarse(seconds: Long): String = when {
                seconds < 3600 -> "${seconds / 60}m"
                seconds < 86_400 -> "${seconds / 3600}h"
                else -> "${seconds / 86_400}d"
            }
        }

        val isRunning: Boolean get() = status == "running"

        /**
         * How long it has been quiet, once that is long enough to mean
         * something.
         *
         * "Running" was doing two jobs: a session mid-build and one that has
         * not moved since Tuesday looked identical, in the same font, and the
         * difference is the entire question somebody opens this app to ask.
         *
         * NOTHING UNDER FIVE MINUTES. A pane pauses constantly — waiting on a
         * network call, thinking, between tool calls — and a counter that
         * resets every few seconds is noise that trains people to ignore the
         * field. This answers "has it been stuck for an hour", which is the
         * anxiety in docs/psychology.md, not "is it typing".
         */
        val quietFor: String? get() {
            val howLong = idleFor ?: return null
            // TWO SENTENCES, BECAUSE THEY ARE TWO SITUATIONS. A session at its
            // own prompt finished, or is between things, and needs nothing —
            // saying "quiet" about it invites a person to worry at the most
            // common state in the fleet. A pane stopped mid-work with no
            // prompt on it is the one worth a second look.
            return if (atRest) "ready · idle $howLong" else "quiet for $howLong"
        }

        /**
         * How long the pane has been still, as "9m" / "3h" / "2d", or null
         * under five minutes and whenever the question does not apply: a
         * stopped session, or one showing a prompt, whose pane is still
         * because somebody has to answer it.
         */
        val idleFor: String? get() {
            if (!isRunning || prompt != null) return null
            val since = idleSince?.takeIf { it > 0 } ?: return null
            val seconds = (System.currentTimeMillis() - since) / 1000
            if (seconds < 300) return null
            return when {
                seconds < 3600 -> "${seconds / 60}m"
                seconds < 86_400 -> "${seconds / 3600}h"
                else -> "${seconds / 86_400}d"
            }
        }

        /**
         * The one sentence about what this session is doing, owned here and
         * nowhere else. Same words as iOS, held equal by
         * test/session-screen.test.js.
         *
         * Every sentence is a fact the frame carries, and nothing is promoted
         * to a claim the frame does not make: a pane at its own prompt is "at
         * its prompt", not "finished", because a session between two steps
         * looks exactly the same; a quiet pane with no prompt is "quiet", not
         * "stuck", for the same reason. `ended` is the one word the host
         * itself uses for a session that concluded.
         */
        val stateSentence: String get() {
            // HOW LONG, once it is long enough to say: the difference between a
            // question to answer now and a person who is not coming.
            if (isWaitingOnYou) return waitedFor()?.let { "Waiting for you · $it" } ?: "Waiting for you"
            if (isRunning) {
                if (atRest) return idleFor?.let { "At its prompt · idle $it" } ?: "At its prompt"
                idleFor?.let { return "Quiet for $it" }
                return "Working"
            }
            // "Ended", not "Finished": a crash and a success share this
            // status, and the screen cannot tell them apart (C-5).
            if (status == "ended") return "Ended"
            if (status == "stopped") return if (resumable) "Stopped · can be resumed" else "Stopped"
            return status
        }

        /**
         * Worth counting as "a session somebody might want to look at". A
         * finished one is not.
         */
        val looksStalled: Boolean get() = quietFor != null && !atRest

        /** The last path component — what a person recognises about a checkout. */
        val workspace: String? get() = cwd?.takeIf { it.isNotBlank() }?.trimEnd('/')?.substringAfterLast('/')

        /**
         * "3h" — coarse on purpose. The exact age of a session is never the
         * question; "since this morning" or "still going after two days" is.
         */
        val age: String? get() {
            val started = startedAt ?: return null
            if (started <= 0) return null
            val seconds = (System.currentTimeMillis() - started) / 1000
            return when {
                seconds < 60 -> "just now"
                seconds < 3600 -> "${seconds / 60}m"
                seconds < 86_400 -> "${seconds / 3600}h"
                else -> "${seconds / 86_400}d"
            }
        }
    }

    data class Prompt(
        val id: String?,
        val question: String?,
        val options: List<Option>,
    ) {
        data class Option(val index: Int, val label: String)
    }

    /**
     * What a box says about itself. Everything optional: an older sidecar
     * sends none of it, and the app must show a host with less information
     * rather than no host at all.
     */
    /**
     * A session that was forgotten and is still recoverable.
     *
     * `expiresAt` is a timestamp rather than a rendered string so the phone
     * does the arithmetic — "two days left" stays right while the screen is
     * open, and a server-rendered string would freeze the moment it was sent.
     */
    data class Binned(
        val name: String,
        val title: String?,
        val expiresAt: Long,
        /**
         * Who forgot it, as the fleet believes the box: `fleet:<address>`.
         * Read for one thing, whether a machine that pins its admins takes its
         * restore from this person ([FleetHost.mayRestore]). Null from an older
         * coordinator, and then it is nobody's as far as that goes.
         */
        val createdBy: String? = null,
    ) {
        /**
         * Whether this person forgot it. The box reads `fleet:<address>` or a
         * bare address as its owner (pinned-admins.js ownerOf), and so does
         * this.
         */
        fun isOwn(me: String): Boolean {
            val who = me.trim().lowercase()
            val by = createdBy?.lowercase() ?: return false
            return who.isNotEmpty() && (by == "fleet:$who" || by == who)
        }

        val remaining: String?
            get() {
                if (expiresAt <= 0L) return null
                val left = expiresAt - System.currentTimeMillis()
                if (left <= 0L) return "gone"
                if (left < 3_600_000L) return "goes within the hour"
                if (left < 86_400_000L) return "${left / 3_600_000L}h left"
                val days = left / 86_400_000L
                return "$days day${if (days == 1L) "" else "s"} left"
            }
    }

    /** A machine's pinned admins as this person may see them. Same fields as iOS's `HostHealth.Admins`. */
    data class PinnedAdmins(
        /** How many it pins. Zero is nobody: the fleet's word, as before. Null is a record the box cannot read, and then it takes those verbs from nobody. */
        val count: Int?,
        /** Whether this person is one of them. Null with [count]. */
        val you: Boolean?,
        /** Their addresses, sent only to somebody on the list and to the fleet's admin. */
        val pinned: List<String>?,
        /**
         * Said when the box pins somebody and takes those verbs from nobody:
         * every admin it pins left the fleet, none of them can sign, or it
         * cannot check a signature. The coordinator's sentence, never the
         * box's own (intents.js PIN_SENTENCES).
         */
        val left: String?,
        /** Said when the box cannot read its record. The coordinator's sentence too. */
        val problem: String?,
        /**
         * Why, beside [left]: `left`, `unlisted` or `unchecked`, always one of
         * the coordinator's three. Null from a coordinator too old to send it,
         * and then Restore is drawn as before.
         */
        val stranded: String? = null,
    ) {
        /**
         * Whether the box takes those verbs from this person. Not while it is
         * stranded, from anybody: a pinned person whose key the fleet does not
         * list cannot sign either (C-2).
         */
        val takesFromYou: Boolean get() = count == 0 || (you == true && left == null)

        /**
         * Whether the box can check anybody's signature, which a person's
         * restore of their own work needs. Not while it cannot read its
         * record, and not on `unchecked`: it holds no key list to check with,
         * so it refuses their own restore too.
         */
        val checksSignatures: Boolean get() = count != null && stranded != "unchecked"
    }

    /**
     * What a machine opens for a phone's web view (docs/browse.md): whether a
     * session's own ports can be opened, which every person is told; and the
     * web and the names its owner listed, which only people who administer
     * it are told, and which are off and empty for everybody else.
     */
    data class Browse(
        val sessions: Boolean,
        val web: Boolean,
        val hosts: List<String>,
    )

    /**
     * One entry of a machine's [FleetHost.engineSignins]: a member, an engine,
     * and since when. [member] is empty for a person's own sign-in (protocol
     * 25), which the machine names by [owner], `person.<tag>`, and never by
     * address; your fleet passes such an entry only to the person it is.
     */
    data class EngineSignedInThere(val member: String, val engine: String, val since: Long?, val owner: String? = null)

    /**
     * What the machine under a box is and what it can do from the fleet
     * (health `platform`, the macOS box contract; read by [parsePlatform]).
     *
     * EVERY FIELD IS NULL WHERE THE BOX DID NOT SAY IT, never a default
     * (C-5): a `reboot` this phone was not told is not "available", and a
     * `selfRestart` it was not told is not true. The words are the box's:
     * `os` "linux" or "darwin", `service` "systemd", "launchd" or "none",
     * and the three abilities "available" or "unavailable".
     *
     * [autoRevert] is the update watchdog that puts back a release that does
     * not start. No sentence on this phone claims that today; it is read so
     * the first one that does is gated on it, and on nothing else.
     */
    data class Platform(
        val os: String? = null,
        val service: String? = null,
        val selfRestart: Boolean? = null,
        val autoRevert: Boolean? = null,
        val sandbox: String? = null,
        val systemUpgrades: String? = null,
        val reboot: String? = null,
        /**
         * Whether it can run microVMs, as it measured from inside (protocol
         * 32, src/core/kvm.js): "available" or "unavailable", and why not
         * ([kvmWhy]). Null is not measured, never no.
         */
        val kvm: String? = null,
        val kvmWhy: String? = null,
    )

    data class FleetHost(
        val hostId: String,
        val state: String?,
        val reason: String?,
        /**
         * The code beside [reason] (registry.js), set in the same branches:
         * `ok`, `no_login`, `silent`, `connecting` and the rest. The row's
         * word comes from it ([ReasonWords.host]) and the sentence moves to
         * the page's Details. Null from a coordinator too old to send it,
         * and then the row shows the sentence as it always did.
         */
        val reasonCode: String? = null,
        val loggedIn: Boolean?,
        /**
         * How many people have connected a Claude account on this machine.
         *
         * The field that replaced [loggedIn] as the one worth judging a host
         * on: a machine has no Claude account of its own, so `loggedIn: false`
         * is the ordinary state of every box. Zero here is the real fault; null
         * is an older host and is not one.
         */
        val claudeAccounts: Int? = null,
        /**
         * On a runner, what a session there signs in with when nobody has
         * linked an account: "owner", "key" or "none". Null on a permanent box,
         * and on a runner that has not heard back yet.
         */
        val runnerAuth: String? = null,
        /** A runner: a machine somebody started for an hour, expected to vanish. */
        val ephemeral: Boolean = false,
        val accountEmail: String?,
        val accountPlan: String?,
        val accountOrg: String?,
        val version: String?,
        /**
         * What the box's disk holds, on a packaged box: the release `current`
         * points at, which is what the service would run after a restart.
         * Null on a checkout and on a host too old to say.
         *
         * When this differs from [version] the box is waiting on a restart and
         * nothing else. That is its own state; it used to read as "up to date",
         * because "up to date" was measuring what was left to download, which
         * was nothing, about a service fourteen releases behind its own disk.
         */
        val installed: String? = null,
        /**
         * Whether root's half of the box is this release's: "current",
         * "stale", or null for cannot tell (a checkout, a box with no helper,
         * or a host too old to say).
         *
         * The update helper is what every update runs as root, and the
         * installer is the only thing that writes it. A box whose helper the
         * installer never refreshed takes every update, restarts its services,
         * and refreshes nothing root owns: the units, the hook and the sudoers
         * rules stay as an earlier installer left them. The host compares the
         * two copies without root and says which.
         */
        val helper: String? = null,
        val behind: Int?,
        /**
         * What the operating system has waiting, already in prose from the host
         * — "4 packages (2 security)". Sent since maintenance shipped and shown
         * nowhere until now, which is why upgrade looked like a verb that could
         * only report and never act.
         */
        val systemUpdates: String?,
        val rebootRequired: Boolean,
        /**
         * What a release-installed box found waiting for it.
         *
         * NOT INTERCHANGEABLE with [behind], and only one is ever set: a
         * release has no git history to count, so `appBehind` is null on those
         * boxes — CANNOT TELL — which is why a packaged host showed nothing
         * here for as long as the packaging existed.
         */
        val release: Release? = null,
        /**
         * What the box allows from the app: system upgrades, and reboot. Each
         * is a root-owned sudoers rule on the machine, and a phone cannot
         * write that rule and must not be able to — so the app draws a button
         * only where it would work, and names the one line on the box that
         * turns it on elsewhere.
         *
         * NULL IS CANNOT TELL, from a host too old to say, and is not "off":
         * the buttons stay, and the host's own refusal explains.
         */
        val grantUpgrades: Boolean? = null,
        val grantReboot: Boolean? = null,
        /**
         * Forgotten, still recoverable. Empty on a host that has not been
         * updated — which renders as no section at all, the correct answer for
         * a box where forget still deletes.
         */
        val bin: List<Binned> = emptyList(),
        /**
         * What a session started on this box would actually be given.
         *
         * NOT THE SAME QUESTION AS [loggedIn], which is the distinction that
         * cost an evening: `loggedIn` reports on the box's own home directory,
         * while a sandboxed session runs on a copy of a credential file taken
         * when its volume was made. A box can report itself signed in and hand
         * every new session a token that expired hours ago.
         *
         * Null means the host could not tell — an older host, or one that does
         * not sandbox. Never rendered as a fault.
         */
        val credential: Credential? = null,
        /**
         * Which releases this box installs — "stable" or "rolling".
         *
         * NULL IS CANNOT TELL, not "stable". A host older than the channel verb
         * sends nothing, and labelling it stable would be the app asserting
         * something it was never told — the same rule [credential] is written
         * around.
         */
        val channel: String? = null,
        /**
         * The box's environment is forcing the channel, so the control is shown
         * as an answer rather than as a choice. Said before somebody taps,
         * rather than discovered by a refusal afterwards.
         */
        val channelPinned: Boolean = false,
        /**
         * Which image new sessions run in, and whether the box's environment
         * names it outright.
         *
         * NULL IS CANNOT TELL, the same rule as [channel] above. A host older
         * than the sandbox verb sends nothing, and rendering that as "minimal"
         * would tell somebody their box has no browser when it might.
         */
        val sandboxVariant: String? = null,
        val sandboxImage: String? = null,
        val sandboxPinned: Boolean = false,
        /**
         * Whether a session here is contained: the sandbox on, and nothing let
         * through that ends it (http.js #hostFacts). NOT [sandboxVariant],
         * which a box from before that report sent whether or not it used one.
         * The coordinator lets a member's session onto a machine they do not
         * administer only on true (hosts.js runsSessionsFor), so null, a box
         * too old to say, is read the way it reads it: not.
         */
        val sandboxed: Boolean? = null,
        /**
         * Why not, beside a false: `off`, `unsafe_args`, `userns_root`,
         * `userns_docker`, `userns_host` or `platform`, an operating system
         * with no sandbox, which nothing set on it turns on: a Mac
         * ([macSandboxLine]) (http.js uncontained). A box can
         * have its sandbox on and still not contain a session, run as root,
         * so the reason and its way on are the machine page's to name for its
         * admin; the session list says only that an admin can resume
         * ([resumeKept]). Null from a box too old to send it, read as off,
         * which is what such a box meant by false.
         */
        val sandboxedWhy: String? = null,
        /**
         * And every reason after it, in the box's order, because a box can
         * have two (root with its sandbox off) and fixing the first alone does
         * not open it. Empty from a box that gives only the first.
         */
        val sandboxedAlso: List<String> = emptyList(),
        /**
         * What the machine under the box is: its operating system, whether it
         * restarts itself onto an update, and whether it has a sandbox, system
         * upgrades and a reboot from the fleet ([Platform]).
         *
         * NULL IS CANNOT TELL: every box from before the Mac. A box that
         * sends none, and a Linux box, are drawn exactly as they were; nothing
         * on the page reads null as "available" or as "unavailable".
         */
        val platform: Platform? = null,
        /**
         * What `tag` matches on for this box: os, architecture, distribution,
         * whether its image has a browser, plus anything set from an app or in
         * FLEETWRIGHT_LABELS.
         */
        val labels: List<String> = emptyList(),
        /**
         * WHICH OF THOSE CAN BE TAKEN OFF. The flat list cannot say — `arm64`
         * and `gpu` look identical in it, and the host refuses to drop one of
         * them. Rendering the flat list would put a Remove on every chip and
         * let somebody discover by tapping which ones do nothing.
         */
        val setLabels: List<String> = emptyList(),
        /**
         * Which service journals this box can read: some of `hub`,
         * `coordinator`, `sidecar`, in the host's order. A button is drawn for
         * exactly these — a box that never ran a coordinator would otherwise
         * offer one that answers "no log entries", which reads as a broken
         * service rather than an absent one.
         *
         * NULL IS CANNOT TELL: a host older than this field. The verb works
         * there too, but this app has not been told which of the three will
         * say anything, so it says that instead of guessing.
         */
        val logs: List<String>? = null,
        /**
         * How many characters of house rules this box writes into every new
         * session as ~/.claude/CLAUDE.md. A NUMBER, not a flag: rules are read
         * on every turn of every session, so the size is the cost and the only
         * fact a person deciding about them needs.
         *
         * Three states. A count is what every new session here gets. Zero is a
         * rules file that is on the box and NOT in use, a fault somebody should
         * see rather than silence. Null is no file at all, the normal case and
         * also what a host too old to send this looks like; the sheet says
         * nothing for it rather than guessing.
         */
        val houseRules: Int? = null,
        /**
         * What a session started here with no mode does: "asks" before each
         * tool, or runs with permissions "bypassed" (FLEETWRIGHT_SKIP_PERMISSIONS
         * on the box, http.js #hostFacts). New session labels its "Box default"
         * choice from this, and offers "Permissions bypassed" only where every
         * machine it could land on says "bypassed", because a box that asks
         * refuses a start from the fleet that asks to bypass (commands.js
         * permissionCeiling), and null may be a box that asks.
         *
         * NULL IS CANNOT TELL: a box too old to say, and then the sheet says
         * nothing about which way the default goes.
         */
        val permissions: String? = null,
        /**
         * What this machine opens for a phone's web view (docs/browse.md).
         * Null is a machine older than protocol 18, which opens nothing, and
         * then neither Open a port nor Browse is drawn (C-2).
         */
        val browse: Browse? = null,
        /**
         * The engines this machine runs now (docs/engines.md). Null is a
         * machine that has reported nothing about itself, and one from
         * protocol 25 on that said `null`, which is its word for not knowing:
         * both are unknown. A list, empty included, is one that has: empty is
         * a machine from before engines, and it runs Claude Code alone
         * ([machineEngines]).
         */
        val engines: List<String>? = null,
        /**
         * The API providers OpenCode may bill on this machine, by id
         * (docs/api-engines.md). From protocol 25 the image and the machine's
         * own setting decide them, and before it its operator's word did.
         * Empty is none, as it always was.
         */
        val apiProviders: List<String> = emptyList(),
        /**
         * What this machine's session image can run (protocol 25,
         * `enginesImage`): both engines for an image with engines, none for
         * one without. NULL IS NOT NONE: it is a custom image, whose engines
         * come from the machine's own setting, and a machine too old to say.
         */
        val enginesImage: List<String>? = null,
        /**
         * The engines and the API providers turned off on this machine by its
         * own setting (protocol 25, `enginesOff`, `apiProvidersOff`): what its
         * admin narrowed with `boxengines`. Empty is none. Null is a machine
         * too old to say, which cannot be narrowed from here either, so no
         * switch is drawn for it (C-2).
         */
        val enginesOff: List<String>? = null,
        val apiProvidersOff: List<String>? = null,
        /**
         * The host's own answer to "is there something to apply", and the only
         * one that is right for every kind of box. Null from a host too old to
         * send it, and null from a host that could not find out.
         */
        val appPendingReported: Boolean? = null,
        /**
         * What the last update on this box did NOT finish, in the host's own
         * sentence (src/core/update-outcome.js): a session image it could not
         * pull, a root repair sudo refused. Null is both "it finished" and "a
         * host too old to say", neither a fault to draw, so the row says
         * "up to date" only when this is null and the page shows the sentence
         * when it is not.
         */
        val updateIncomplete: String? = null,
        /**
         * Whether a new session from this person would reach it now, by the
         * rule placement uses (core.js, takesSessions). Null from a coordinator
         * too old to say, and then a healthy machine is offered as before.
         */
        val takesSessions: Boolean? = null,
        /**
         * Whether this person may change this machine's releases, image and
         * labels, update or upgrade it, and reboot it: every machine for the
         * admin, a member's only on one that acts for them alone (hosts.js
         * administers, the rule placement refuses the rest with). False hides
         * those controls, because the coordinator would refuse them after the
         * tap. Null from a coordinator too old to say, and then they are
         * drawn as before: cannot tell is not no.
         */
        val administers: Boolean? = null,
        /** A pool's own machine: it holds the pool and runs no sessions. */
        val holder: Boolean = false,
        /**
         * The pool it holds, for the person whose pool it is (core.js
         * holdsFor): the address its page offers Make it again for. Null for
         * anybody else, for one that has not said, and from a coordinator too
         * old to say, each of which offers nothing (C-2, C-5).
         */
        val holds: String? = null,
        /**
         * What kind of place `holds` is, `xo` or `proxmox` (core.js
         * holdsFor), so the row can name the hypervisor (holderHolds). Null
         * beside a null `holds`, and from a coordinator too old to say, and
         * then the row names the address alone.
         */
        val holdsKind: String? = null,
        /**
         * A LASTING MACHINE (protocol 32): the hypervisor it was made on,
         * shown to its owner and the fleet's admin. Null for every other
         * machine.
         */
        val lasting: LastingPlace? = null,
        /**
         * WHO THIS MACHINE TAKES UPDATE, UPGRADE, REBOOT AND RESTORING
         * SOMEBODY ELSE'S WORK FROM, when it pins its own admins
         * (src/fleet/host/pinned-admins.js, shaped per person by core.js
         * adminsSeenBy). Null is a box that cannot pin, which is every box from
         * before this: nothing about pins is drawn there, and the buttons are
         * drawn as before.
         */
        val admins: PinnedAdmins? = null,
        /**
         * The protocol this machine speaks. 22 or more is a machine that can
         * sign an engine in (`enginesignin`, docs/engines.md); null is one
         * that did not say, which is not offered the verb.
         */
        val protocol: Int? = null,
        /**
         * Who is signed in to which engine on this machine, of the members
         * this person may see (docs/engines.md, "What a machine reports").
         *
         * NULL IS CANNOT TELL, NEVER SIGNED OUT (C-5): a machine older than
         * that report, or one that could not read its record. An empty list
         * is an answer: nobody this person may see is signed in there. It
         * carries no account; who is signed in comes from the machine's own
         * checked answer ([EngineSignin.verified]).
         */
        val engineSignins: List<EngineSignedInThere>? = null,
        /**
         * Whether a session here may start sessions of its own (protocol 26,
         * docs/session-trees.md): true only on a machine that runs them in a
         * container. NULL IS CANNOT TELL (C-5), a machine older than 26 or
         * one that has not said, and nothing is offered there.
         */
        val startsSessions: Boolean? = null,
        /**
         * What sessions started by sessions run on when they land here, as its
         * admins set it (protocol 26): `""` not set here, so the fleet's
         * setting applies; an engines line when set, which narrows there.
         * NULL IS CANNOT TELL, never "not set" (C-5): a machine older than 26,
         * or one that cannot read its own setting.
         */
        val spawnEngines: String? = null,
        /**
         * Whether this machine can push a session's checkpoints (protocol 35,
         * docs/checkpoints.md), and when it cannot, why, as a word: `no-git`
         * or `windows`. NULL IS CANNOT TELL (C-5), a machine older than 35 or
         * one that has not said, and nothing is offered there.
         */
        val checkpoints: Boolean? = null,
        val checkpointsWhy: String? = null,
        /**
         * What sessions here can reach on the internet, as the machine says
         * (docs/egress.md, [Egress]): `allowlist`, `observe`, `open` or
         * `none` (no container). Where that came from: `env`, `admins` or
         * `default`. And beside `open` that nobody chose, why: `docker`,
         * `args` or `machines`. NULL IS UNKNOWN, NEVER OPEN (C-5): a machine
         * too old to say, or a word this phone does not know.
         */
        val egress: String? = null,
        val egressSource: String? = null,
        val egressWhy: String? = null,
        /**
         * Which sites this machine's sessions asked its proxy for (protocol
         * 30, docs/egress.md, [EgressSites]), as this person may see them.
         * NULL IS UNKNOWN, NEVER "NONE REACHED" (C-5): a machine older than
         * 30, or one that has not said. Read leniently ([EgressSeen.parse]),
         * so one site this phone cannot read never blanks the machine.
         */
        val egressSeen: EgressSeen? = null,
        /**
         * What a phone allowed here (protocol 31, [EgressAllow]), as this
         * person may see it. NULL IS UNKNOWN (C-5), and a machine that has not
         * said offers no Allow. Read leniently ([EgressAllowed.parse]).
         */
        val egressAllowed: EgressAllowed? = null,
        /**
         * Whether this machine's sessions may reach its own network (protocol
         * 33, [EgressLan]): the one switch its admin turns. NULL IS NOTHING TO
         * SHOW (C-5): a machine older than 33, which never kept its sessions
         * off that network, one whose sessions go through no proxy, and one
         * that cannot say.
         */
        val egressLan: Boolean? = null,
    ) {
        /**
         * The row's word for why it is not healthy ([ReasonWords.host]), or
         * null: a healthy machine, a code never met, or an older coordinator
         * that sent none. Null puts the sentence on the row, as before.
         */
        val reasonWord: String? get() = ReasonWords.host(reasonCode)

        /**
         * What the Machines row shows under the state: the word where there
         * is one, else the sentence. The same rule as iOS's
         * `FleetHost.reasonRow`.
         */
        val reasonRow: String? get() = reasonWord ?: reason

        /**
         * Whether the box takes update, upgrade, reboot, a new channel and a
         * new image from this person as far as its pins go. True where it pins
         * nobody or cannot pin, so only the coordinator's rule decides there,
         * as before.
         */
        val boxWideAllowed: Boolean get() = admins?.takesFromYou ?: true

        /**
         * Whether the box takes this restore from this person: their own work
         * on their signature, anybody's from a pinned admin, nothing while it
         * cannot read its record or check a signature.
         */
        fun mayRestore(item: Binned, me: String): Boolean =
            boxWideAllowed || (admins?.checksSignatures == true && item.isOwn(me))

        /**
         * Two separate answers, because they are two actions on two things.
         *
         * THE FALLBACK IS WRONG ON A PACKAGED BOX and survives only for hosts
         * that predate [appPendingReported]. `behind` is null on a release —
         * there is no history to count — so `?: 0` reads CANNOT TELL as NOTHING
         * WAITING, and `release.available` is null both when nothing is waiting
         * and when the check could not reach GitHub. Two flavours of "we do not
         * know" rendering as "you are current", with the Apply button hidden.
         */
        /**
         * The release on disk that this service is not yet running, or null
         * when there is no gap or no way to know. A difference between two
         * strings, never a flag from the host: a phone cannot be told "restart
         * waiting" by a frame that does not also show its work.
         */
        val restartWaitingFor: String?
            get() = installed?.takeIf { it.isNotBlank() && version?.isNotBlank() == true && it != version }

        /**
         * True only when the host said so. Null and "current" both read as
         * nothing to say: a line about root's half being fine is a line about
         * a thing nobody is thinking about.
         */
        val rootHalfBehind: Boolean
            get() = helper == "stale"

        /**
         * A Mac, by the box's own word ([platform] `os` "darwin"). False for
         * Linux and for a box that has not said, which is every box from
         * before the Mac: a page that called one of those a Mac would be
         * making it up (C-5).
         */
        val onMac: Boolean
            get() = platform?.os == "darwin"

        /**
         * The machine page's sandbox line on a Mac, or null. Said where the
         * box says it is a Mac and that it has no sandbox, by either word it
         * has for that: `platform.sandbox` "unavailable", or `platform` among
         * its reasons for not containing a session ([sandboxedWhy],
         * [sandboxedAlso]).
         *
         * NO WAY ON, on purpose, as the coordinator's NOT_CONTAINED has none
         * for `platform` (scheduler.js): nothing set on a Mac gives it a
         * sandbox, so the line says who may start sessions there and stops.
         * Who may is unchanged, its admins (hosts.js runsSessionsFor).
         */
        val macSandboxLine: String?
            get() {
                val none = platform?.sandbox == "unavailable" || sandboxedWhy == "platform" || "platform" in sandboxedAlso
                return if (onMac && none) MacWords.NO_SANDBOX else null
            }

        /**
         * The box says it has no sandbox (`platform.sandbox` "unavailable": a
         * Mac), so its sessions run in no container and there is no session
         * image to choose; the hub refuses the choice. Only that word hides
         * the Session image section: absent is cannot tell, drawn as before.
         */
        val sandboxUnavailable: Boolean
            get() = platform?.sandbox == "unavailable"

        /**
         * The machine runs its sessions in no container, by its own word: no
         * sandbox at all (a Mac), or its sandbox turned off (`off`, and a
         * plain false from a box too old to give a reason, which meant off).
         * Another engine runs only in a container (engine-box.js), so on such
         * a machine it is "Needs sessions in a container". A sandbox that is
         * on and lets something through still runs one, and is not this.
         */
        val sessionsUncontained: Boolean
            get() = sandboxUnavailable ||
                (listOfNotNull(sandboxedWhy) + sandboxedAlso).any { it == "off" || it == "platform" } ||
                (sandboxed == false && sandboxedWhy == null)

        /**
         * The box says system upgrades are not done from the fleet here, and
         * the coordinator refuses `upgrade` on it unsent (`platform_unavailable`,
         * core.js cannotFromHere). Only the word "unavailable" takes the button
         * away: absent is cannot tell, and the button keeps its old rule.
         */
        val systemUpgradesUnavailable: Boolean
            get() = platform?.systemUpgrades == "unavailable"

        /** The same for a reboot: on a Mac, FileVault leaves it at its unlock screen with nobody there. */
        val rebootUnavailable: Boolean
            get() = platform?.reboot == "unavailable"

        /**
         * Whether Apply update asks the box to restart onto what it installs.
         *
         * ONLY WHERE IT SAYS IT CAN, once it says anything (`platform.selfRestart`
         * true: systemd, or the launchd plists). A box that reports a block and
         * not that is asked to install and not to restart, and the page then
         * says what is installed and not yet running ([restartWaitingFor]).
         * A box with no block at all is asked as it always was: the hub answers
         * for itself there (update.js restartSelf).
         */
        val restartsToApply: Boolean
            get() = platform == null || platform.selfRestart == true

        /**
         * Why a session here is not offered Resume, as the session's sheet
         * says it, or null where it is (C-2). The coordinator resumes a
         * session only on a machine whose sessions are sandboxed or that this
         * person administers (hosts.js runsSessionsFor, docs/security.md G8),
         * because without the sandbox a session is a pane under the account
         * that holds everyone's credentials there.
         *
         * THE SAME RULE, read off the same two answers the snapshot carries,
         * and the same words as iOS's `FleetHost.resumeKept`. A box that has
         * not said whether it is sandboxed is not, as the coordinator reads
         * it, and the line says it has not said rather than that it is off
         * (C-5). A coordinator too old to send [administers] is older than
         * the rule too, so null offers Resume as before, and a refusal still
         * says why.
         *
         * ONE SENTENCE, IN PERSON-WORDS. It named the box's reason
         * ([sandboxedWhy], [sandboxedAlso]: root, docker, an environment
         * variable) and what to change, in the coordinator's words, on every
         * card of the session list. That is the machine's business and its
         * admin's, so it belongs on the machine's page, which still reads the
         * two fields; here a person who cannot resume is told that, and who
         * can. The card says less still: [RESUME_KEPT_ROW].
         */
        val resumeKept: String?
            get() = when {
                administers != false || sandboxed == true -> null
                sandboxed == false -> "$hostId runs sessions without full isolation. Your admin can resume it."
                else -> "$hostId has not said whether it isolates sessions. Your admin can resume it."
            }

        companion object {
            /** The card's verdict where [resumeKept] is not null: the list says who can, and the sheet says why. */
            const val RESUME_KEPT_ROW = "Only an admin can resume this"
        }

        /**
         * Whether a running session here can have its ports opened on this
         * phone: the machine says it contains its sessions, and is new
         * enough to say so at all.
         */
        val opensSessionPorts: Boolean
            get() = browse?.sessions == true

        /**
         * Whether this person can open pages through this machine: they
         * administer it, and its owner listed something or turned on the
         * web. The coordinator refuses everybody else, so the button is not
         * drawn for them (C-2).
         */
        val opensPages: Boolean
            get() = administers == true && browse != null && (browse.web || browse.hosts.isNotEmpty())

        val appPending: Boolean
            get() = appPendingReported ?: ((behind ?: 0) > 0 || release?.available != null)

        /** Can this box answer the question at all? */
        val appStatusKnown: Boolean
            get() = appPendingReported != null || (behind ?: 0) > 0 || release?.available != null
        val systemPending: Boolean get() = !systemUpdates.isNullOrBlank()
    }

    /**
     * @property available the version waiting, or null for none — which is also
     *   what a box that could not reach GitHub reports. [message] is the only
     *   thing that knows the difference, which is why it travels.
     * @property configured whether this box knows where to look at all. False
     *   is the state of every box installed before the installer wrote the
     *   manifest URL, and cannot be told apart from "nothing waiting" by the
     *   version alone.
     */
    data class Release(
        val available: String?,
        val configured: Boolean,
        val message: String?,
    )

    /**
     * @property summary the host's own sentence, shown verbatim. It is written
     *   for a person rather than for a terminal, and it is the only place that
     *   knows which of the three states it is describing.
     */
    /**
     * How much of an account's limit is used, on the Claude row of a person's
     * connections: the four windows Claude Code's own /usage draws, or the
     * host's reason there is no answer. On the ACCOUNT's row and not on each
     * host, because an account is a person's — the same address linked on
     * three boxes is one plan with one window, and the coordinator keeps the
     * freshest box's answer. Null on the row is CANNOT TELL and is drawn as
     * nothing.
     */
    data class UsageReport(val checkedAt: Long?, val windows: Windows?, val why: String?) {
        data class Windows(val fiveHour: Window?, val sevenDay: Window?, val sevenDayOpus: Window?, val sevenDaySonnet: Window?)

        /**
         * @property used percent of the window used, 0-100, as the endpoint gave it
         * @property resetsAt when it resets, epoch millis; the phone does the arithmetic
         */
        data class Window(val used: Double?, val resetsAt: Long?)

        /**
         * Worth colouring: a window that is nearly spent. Ninety percent,
         * because the next session start is what a person is deciding on.
         */
        val isNearLimit: Boolean get() =
            listOf(windows?.fiveHour, windows?.sevenDay, windows?.sevenDayOpus, windows?.sevenDaySonnet).any { (it?.used ?: 0.0) >= 90.0 }
    }

    data class Credential(
        val state: String?,
        val expiresAt: Long?,
        val refreshable: Boolean?,
        val account: String?,
        val summary: String?,
    ) {
        /**
         * Worth interrupting somebody over. Deliberately narrow: an expired
         * token that can renew itself is the ordinary state of a box nobody
         * has touched for an hour.
         */
        val isDead: Boolean get() = state == "expired" && refreshable == false
    }

    /** Mirrors `waiting` in the host's `/updates` reply. */
    data class Waiting(
        val appKind: String? = null,
        val appPending: Boolean? = null,
        val appAvailable: String? = null,
        val appConfigured: Boolean? = null,
        val appBehind: Int? = null,
        val appText: String? = null,
        val systemPending: Boolean = false,
        val systemText: String? = null,
        /** What the box allows from the app, beside what is waiting; null when the host did not say. */
        val grantUpgrades: Boolean? = null,
        val grantReboot: Boolean? = null,
        /** What the last update left undone, as the frame's `updates.incomplete`. */
        val incomplete: String? = null,
        /**
         * The packages apt keeps back, which Apply system upgrade never
         * installs: `waiting.system.held`. NULL IS CANNOT TELL (the host could
         * not simulate the upgrade, or is too old to say) and the page then
         * says nothing about held packages; `[]` is none held.
         */
        val held: List<HeldPackage>? = null,
        /**
         * What upgrading them would do, exactly, and its id: what the
         * confirmation lists and what `upgrade` with `held` sends back. Null
         * when nothing is held or the host could not read the plan, and then
         * there is nothing to confirm and no button (C-2).
         */
        val heldPlan: HeldPlan? = null,
    )

    /** One package apt keeps back, as `waiting.system.held` lists it. */
    data class HeldPackage(val name: String, val from: String?, val to: String?)

    /**
     * What upgrading the held packages would do, as the host simulated it.
     *
     * @property id the plan's id, 16 hex characters: the host refuses an
     *   upgrade whose plan is no longer this one, so what a person confirmed
     *   is what runs, or nothing does.
     */
    data class HeldPlan(
        val id: String,
        val install: List<HeldStep>,
        val upgrade: List<HeldStep>,
        val remove: List<HeldStep>,
    )

    /** One line of a [HeldPlan]: `to` on an install, `from` on a remove, both on an upgrade. */
    data class HeldStep(val name: String, val from: String?, val to: String?)

    /** One Proxmox VE machine a box made, and how its join went, as the box kept it. */
    /** `build`: a machine image's build that stopped, kept with its console (pve-console.js, keepBuild); false from a box older than it. */
    data class BootMachine(val name: String, val address: String?, val at: Long?, val reading: Boolean, val joined: Boolean, val build: Boolean = false)

    data class Reply(
        val ok: Boolean,
        /**
         * WHAT THE HOST SAID, WHICH MAY BE NOTHING BUT WHITESPACE.
         *
         * `tmux capture-pane` returns every row of the visible region, so a
         * session that has printed nothing answers Output with forty newlines
         * rather than with the empty string. Screens here have always gated
         * their cards on `isNotBlank()`, so this app drew nothing rather than
         * drawing an empty card the height of the screen — which is better and
         * still not right: a button that reports nothing when it is pressed is
         * a button somebody presses again.
         *
         * Read it through [said], which takes the padding off and offers a
         * sentence for the case where there was never anything else.
         */
        val text: String,
        val sessions: List<Session>,
        /**
         * The machines a box made, from `logs` with `service = "boot"` and no
         * machine named (src/fleet/host/pve-console.js). Null from anything else.
         */
        val boot: List<BootMachine>? = null,
        /**
         * What could be connected and what is, when the reply is about
         * credentials. Never a token — the host does not send one and there is
         * no field here that could hold one.
         */
        val connections: Connections? = null,
        /** What a stored token can do, when it was just asked. Never the token. */
        val check: Check? = null,
        /** The sign-in page a machine started `claude setup-token` on. */
        val url: String? = null,
        /** The token that machine made, sealed to a key only this phone holds. Ciphertext the coordinator cannot read. */
        val sealed: JSONObject? = null,
        /**
         * A directory listing, as DATA. The rendered text is for a person;
         * parsing it back out of the prose is how an app breaks the first time
         * the wording changes — the same argument that put the authorization
         * URL in a field rather than in a message.
         */
        val entries: List<Entry> = emptyList(),
        /**
         * What a session could be started ON, as DATA and with the host each
         * one lives on. Same reasoning as [entries]: a picker built by parsing
         * the rendered text would be a picker built from column padding.
         *
         * NULL IS NOT EMPTY. Null means nobody answered the question — a
         * coordinator or a host too old to know the verb — and empty means this
         * fleet genuinely has no profiles. A picker has to tell those apart or
         * it offers "nothing yet" as if it were the fleet's answer.
         */
        val profiles: List<Profile>? = null,
        /**
         * The named secrets a session could be GRANTED, by name only, with the
         * host each one lives on. Same NULL-IS-NOT-EMPTY rule as [profiles]:
         * null is nobody-answered (a host too old to know the verb), empty is
         * this fleet holds none. The value is never here.
         */
        val secrets: List<Secret>? = null,
        /**
         * Which releases this box takes, when the reply is about that.
         *
         * IT TRAVELS SO THE APP DOES NOT HAVE TO WAIT. The fleet list is
         * rebuilt from the coordinator's cache, which is a health frame old —
         * so a picker that only trusted the list showed the value somebody had
         * just changed away from. This is the box's own answer about itself,
         * and the most recent thing anybody has.
         */
        val channel: String? = null,
        val channelPinned: Boolean = false,
        /**
         * Which image new sessions run in, after this reply, for the same
         * reason the channel travels: the list is rebuilt from a cache that is
         * a health frame old, so a control trusting only the list shows the
         * value somebody just changed away from.
         */
        val sandboxVariant: String? = null,
        val sandboxImage: String? = null,
        val sandboxPinned: Boolean = false,
        /**
         * The labels SET from an app, after this reply. Not the whole list: a
         * label the machine derives is not this verb's to report, and merging
         * the two here would let a reply put `arm64` into the removable set.
         */
        val setLabels: List<String>? = null,
        /**
         * The engines and the API providers turned off on the machine after a
         * `boxengines` reply, for the reason [sandboxVariant] travels: the
         * list is a health frame old. Null on every other reply, and empty
         * is none turned off.
         */
        val enginesOff: List<String>? = null,
        val apiProvidersOff: List<String>? = null,
        /**
         * And what sessions started by sessions run on there (protocol 26):
         * `""` not set on the machine, a line when set. Null on every other
         * reply, and from a machine that cannot read its own setting, whose
         * text then says so.
         */
        val spawnEngines: String? = null,
        /**
         * What a check found, as DATA. The host computes `{ app, system }`
         * precisely so a row can render a state instead of parsing a sentence,
         * and this reply carried none of it — so Check printed "main-57 →
         * main-63 (available)" into a text box while the row beside it went on
         * showing a fifteen-minute-old cache that said "up to date", with no
         * Apply button, because the button reads the row.
         */
        val waiting: Waiting? = null,
        /**
         * The held-package plan as it is now, beside a refusal of `upgrade`
         * with `held`: the plan changed between the person's look and their
         * yes, so nothing ran, and this is what to ask them again with.
         * Null on every other reply.
         */
        val heldPlan: HeldPlan? = null,
        /**
         * Which machine answered, when the coordinator says. `xosetup` names
         * it on every phase, so the screen can say where the setup is running
         * even after the app was closed and reopened on the job alone.
         */
        val hostId: String? = null,
        /**
         * What every permanent machine found at a Xen Orchestra address, one
         * entry each. NULL IS NOT EMPTY: null is a reply that was not about
         * probing (or a coordinator too old for the verb), empty is a fleet
         * with no permanent machine to ask.
         */
        val probes: List<Probe>? = null,
        /**
         * When no machine reached the address: one that can reach it through
         * this phone instead, named by the fleet only when one can (C-2).
         * Null offers nothing, which is also what an older fleet says.
         */
        val relayHost: String? = null,
        /** Where a hypervisor setup has got to, when the reply is about one. */
        val xosetup: Setup? = null,
        /**
         * The coordinator's `error.code` on a refusal, or null. A code, not a
         * sentence, because a screen that decides from the text decides from
         * whatever the wording is this week: `unknown_job` is what tells the
         * setup poll to stop asking.
         */
        val code: String? = null,
        /**
         * Which `host_unavailable` it is (scheduler.js, core.js): `offline`,
         * `not_yours`, `enrolled_by_other`, `pools_own`, `temporary_other` or
         * `no_credentials`. Null on every other code and from a coordinator
         * too old to say, which titles the refusal by its code alone.
         */
        val why: String? = null,
        /**
         * The approval a start is waiting on, when the fleet refused it for
         * want of one (`needs_approval`, docs/budgets.md). Null on every
         * other reply, on a start refused outright at a budget
         * (`over_budget`), and from a fleet older than approvals.
         */
        val approval: Approval? = null,
        /**
         * Where an engine's sign-in stands on the machine that answered
         * (`enginesignin`, docs/engines.md): `waiting`, `signed_in`,
         * `expired` and the rest. In the clear and unsigned, so it decides
         * which sentence is drawn and nothing a person relies on: the code,
         * its page and who is signed in come out of [sealed], checked
         * ([EngineSignin.verified]). Null on every other reply.
         */
        val state: String? = null,
        /**
         * The engine's own sentence for a sign-in that failed, as it arrives
         * beside the seal. NOT DRAWN: a fleet that lies can write a code of
         * its own here, so the sign-in block reads the reason from inside the
         * checked answer or says none ([EngineSignin.shown]). Null otherwise.
         */
        val detail: String? = null,
        /**
         * How many minutes a code that is out still lasts, as it arrives
         * beside the seal. Not drawn, for the same reason: the minutes are
         * worked out from the checked answer. Null otherwise.
         */
        val expiresInMinutes: Int? = null,
    ) {
        /**
         * The title over a refusal: its code's word ([ReasonWords.refusal]),
         * or `Refused` for a reply that carried no code. On the Sessions
         * status card and over a notification; the sentence is the card's
         * Details and the notification's body. The same words as iOS's
         * `Fleet.Reply.refusalTitle`.
         */
        val title: String
            get() = ReasonWords.refusal(code, why)

        /**
         * The title over a start the fleet refused. Two refusals are a
         * setting on the machine and not a fault in the asking, and asking
         * again changes neither: `unsandboxed`, a machine that does not
         * contain a session and so runs them only for its admins (G8), and
         * `host_outdated`, one too old to carry what was asked. Those are
         * titled as the reason, and the coordinator's sentence beneath says
         * which setting; anything else is titled by its code ([title]),
         * which was one sentence for every refusal before the codes had
         * words. The same words as iOS's `Fleet.Reply.refusedStartTitle`.
         */
        val refusedStartTitle: String
            get() = when (code) {
                "unsandboxed" -> "Not started: only admins run sessions there"
                "host_outdated" -> "Not started: the machine needs an update"
                else -> title
            }
    }

    /**
     * One machine's answer to `xoprobe`. `xo` is three-valued on purpose:
     * null is "answered, and it could not tell what by", which is not "not
     * Xen Orchestra". `cert` is the SHA-256 of the certificate that answered,
     * lowercase hex, and null when nothing did or nothing was TLS.
     * `certificate` is what that certificate says about itself and whether
     * the machine trusts it (core.js `narrowCertificate`); null is "could not
     * read it", which is shown as exactly that and never as "fine".
     */
    data class Probe(
        val hostId: String,
        val reachable: Boolean,
        val xo: Boolean?,
        val tls: Boolean,
        val cert: String?,
        val version: String?,
        val certificate: Certificate? = null,
        /**
         * What the machine found over SSH at the address, said when Xen
         * Orchestra did not answer there: what a pool with no Xen Orchestra is
         * added from. NULL IS A MACHINE THAT DID NOT SAY, too old to look or
         * one that found Xen Orchestra: never one that found nothing
         * (`narrowSsh` in src/fleet/coordinator/core.js).
         */
        val ssh: SshProbe? = null,
        /**
         * "phone" when the machine reached the address through this phone's
         * own network (a relay, XoRelay.kt) rather than its own. Null is its
         * own network, which is every probe from a fleet before relays.
         */
        val through: String? = null,
        /**
         * Whether Proxmox VE answered on its API port, so Add a hypervisor
         * tells the kind without asking. NULL IS A MACHINE THAT DID NOT SAY:
         * too old to look, or nothing answered there.
         */
        val pve: Boolean? = null,
        /**
         * Whether the machine looked for Proxmox VE at all. False or null is a
         * machine from before that look, which is told apart from one that
         * looked and found nothing there.
         */
        val pveLooked: Boolean? = null,
    )

    /**
     * `narrowSsh` is the shape. [reachable] and [deploy] keep null as cannot
     * tell: a machine without ssh-keyscan has not found the address
     * unreachable. [missing] is what it lacks to install with, by name.
     * [said] is the machine's own line for why it could not reach SSH there,
     * sent only beside a false: "Couldn't reach it over SSH" from machines
     * that reach the address over HTTPS said nothing about which part failed.
     * Null from a box or coordinator from before it, and then nothing is said.
     */
    data class SshProbe(val reachable: Boolean?, val keys: List<SshKey>, val deploy: Boolean?, val missing: List<String>, val said: String? = null)

    /**
     * One host key, as OpenSSH names its type and prints its fingerprint, and
     * the same digest in hex ([sha256]), which is the pin an install is begun with.
     */
    data class SshKey(val type: String, val fingerprint: String, val sha256: String)

    /**
     * A certificate as a probe describes it. `trusted` is true only when the
     * machine said so and named no problem; `problems` is a subset of
     * XoSetup.CERT_PROBLEMS, in the machine's order; the dates are ISO 8601;
     * every text field is null when the machine did not say.
     */
    data class Certificate(
        val trusted: Boolean,
        val problems: List<String>,
        val subject: String?,
        val issuer: String?,
        val notBefore: String?,
        val notAfter: String?,
        val names: List<String>,
    )

    /**
     * An `xosetup` answer. After `begin`: the job, the key the machine made
     * for it, the machine's signature over that key and the enrolment key
     * that made the signature (XoSetup.verifyKeySig). After anything else:
     * the step the machine is on, out of how many, by its key, and the
     * sentence the machine wrote about it.
     */
    /**
     * How far a build has got: stage of stages, and thousandths of the whole.
     * [build] is what it is a build of (`edge`, `image` or `holder`), null
     * from a machine before it said.
     */
    /**
     * [doing] is what the part's bytes are doing (XOBUILD_DOING: download,
     * read, keep, write) and [done] of [total] the megabytes, null together
     * while none move and from a machine before it said.
     */
    data class BuildPart(
        val stage: Int, val stages: Int, val fill: Int, val build: String? = null,
        val doing: String? = null, val done: Int? = null, val total: Int? = null,
    )

    data class Setup(
        val job: String,
        /** waiting, running, done, failed or cancelled. */
        val state: String,
        val step: Int?,
        val of: Int?,
        val phase: String?,
        val text: String?,
        val key: String?,
        val keySig: String?,
        val hostKey: JSONObject?,
        val fingerprint: String?,
        /**
         * Once done: the limited user's token, sealed by the machine to the
         * key this phone sent inside the sign-in, as epk.iv.ct. The machine
         * keeps no copy (XoHandoff).
         */
        val handoff: String? = null,
        /**
         * Once a policy job that named the boxes is done: each box's own
         * token, sealed the same way as [handoff] and under its binding, and
         * whether the shared item should now leave the vault
         * (XoHandoff.keepBoxUsers). A field of its own, so a phone from
         * before it never keeps a box's token as the pool's.
         */
        val boxHandoff: String? = null,
        /** Once a policy job is done: the key the fleet reads the pool's edge routers with, sealed the same way (XoHandoff.keepEdgeKey). */
        val watch: String? = null,
        /**
         * What else a job on this machine can be, from `begin`: "policy" on a
         * machine that can change what the fleet may use on a pool. EMPTY IS
         * A MACHINE OLDER THAN THAT, and the phone sends it no policy sign-in
         * at all rather than one it would run as a setup.
         */
        val can: List<String> = emptyList(),
        /**
         * A policy job waiting on the person (`choosing`): the pool's storage,
         * networks and capacity, sealed by the machine to the key this phone
         * sent inside the sign-in, as epk.iv.ct (XoPolicy.openInventory).
         */
        val inventory: String? = null,
        /**
         * Once a reconnect is done: what each of Xen Orchestra's servers came
         * to, and the pools the admin sign-in sees at the end, sealed by the
         * machine to the key this phone sent inside the sign-in, as
         * epk.iv.ct (XoReconnect.openResult). Null from an older machine.
         */
        val result: String? = null,
        /**
         * While a step that can say how far it has got is running (the edge
         * router's build): which stage of how many, and how far through the
         * whole build in thousandths. Null from an older machine.
         */
        val part: BuildPart? = null
    )

    /**
     * A task profile: a file on ONE host whose content becomes a new session's
     * first message.
     *
     * THE CONTENT IS NOT HERE AND NEVER WILL BE. The protocol carries a name;
     * the words live on the box and get there by somebody with a shell on it. A
     * phone that could supply them would be writing the instructions of an
     * agent running as root in a container — see docs/task-at-start.md.
     *
     * @property hostId which machine has it. Load-bearing rather than
     *   decorative: `start` on a host that does not have this profile is
     *   refused, so a picker that lost the attribution sends people at the
     *   wrong box.
     */
    data class Profile(
        val name: String,
        val summary: String = "",
        val chars: Int = 0,
        val hostId: String? = null,
    )

    /**
     * A named secret a session can be GRANTED at start. The NAME only: the value
     * stays on the host and reaches the session over the credential broker,
     * never through this app — see docs/trust.md. A phone that carried the value
     * would be the durable credential this design exists to withhold.
     *
     * @property hostId which machine holds it. Load-bearing like a profile's:
     *   `start --secret` on a host without it is refused, so a picker that lost
     *   the attribution aims at the wrong box.
     */
    data class Secret(
        val name: String,
        val hostId: String? = null,
    )

    /** One thing in a session's workspace. */
    data class Entry(
        val name: String,
        /**
         * "dir", "file" or "link". A string rather than an enum because the
         * host decides what kinds exist, and an app that crashed on an unknown
         * one could not be extended without a release.
         */
        val kind: String,
        val size: Long,
    ) {
        val isDirectory: Boolean get() = kind == "dir"
    }

    /**
     * @property granted scope names it HAS. Null where the provider will not
     *   say — a different fact from an empty list, and rendering it as "none"
     *   would be a lie about Cloudflare in particular.
     * @property missing asked for and not granted. Null means "cannot tell".
     */
    data class Check(
        val ok: Boolean,
        val account: String?,
        val granted: List<String>?,
        val missing: List<String>?,
        val message: String?,
        /** The machine that checked, when the coordinator asked every box and answered from one that holds the token. */
        val hostId: String? = null,
    )

    /**
     * The connector picker, rendered from what the HOST publishes.
     *
     * Deliberately not a hardcoded list of providers in the app. A provider
     * added to the host's table appears here on the next refresh, with its real
     * URL and its real scopes, without a Play release — which is the entire
     * reason the verbs are connect/link/unlink and not github/cloudflare.
     */
    data class Connections(
        val catalogue: List<Available> = emptyList(),
        val connected: List<Linked> = emptyList(),
    ) {
        data class Available(
            val provider: String,
            val label: String,
            /**
             * The provider's OWN token page with the scopes pre-ticked — or,
             * for Claude, the authorization URL this box just minted.
             *
             * Null for Claude until a flow has actually been started: there is
             * no static page to send anybody to, and null is the honest answer
             * rather than a missing field.
             */
            val url: String?,
            val hint: String,
            val env: List<String>,
            /**
             * What this asks for, when the provider will say what a token was
             * granted. Empty for Cloudflare, which will not.
             */
            val wants: List<String> = emptyList(),
            /**
             * `"app"` when the coordinator has rewritten this to a provider app
             * authorization. Absent means the paste route, which is the normal
             * case and not a lesser one.
             */
            val flow: String? = null,
        ) {
            /** Nothing to copy, so nothing to paste. The point of the App. */
            val isAppFlow: Boolean get() = flow == "app"
            /**
             * Claude is a sign-in; the rest are tokens to paste. Which one
             * decides the shape of the row, so it is asked once rather than at
             * four places in the UI.
             */
            val isSignIn: Boolean get() = provider == "claude"
        }

        /**
         * @property missing permissions this token does NOT have that are now
         *   asked for. Three states, and they are genuinely three: a list means
         *   "short by these", empty means "checked, nothing missing", and NULL
         *   means we cannot tell — an older record, or a provider that will not
         *   say. Rendering null as "fine" is how somebody finds out four hours
         *   into a session instead.
         */
        data class Linked(
            val provider: String,
            val label: String?,
            val account: String?,
            val updatedAt: Long,
            val missing: List<String>? = null,
            /**
             * This token can no longer renew itself.
             *
             * It still WORKS, which is what makes it worth saying early: an
             * eight-hour token that cannot renew stops within the day, and the
             * failure without this is "it worked yesterday" with nothing on any
             * screen explaining it. Set when the box swept renewal material it
             * could not use, and cleared the moment a fresh token is stored.
             */
            val needsReconnect: Boolean = false,
            /** What this account has left, on the Claude row. Null from a host that has not said. */
            val usage: UsageReport? = null,
        )

        fun linked(provider: String): Linked? = connected.firstOrNull { it.provider == provider }
    }

    suspend fun list(): Reply = intent("list")

    /**
     * Start a session.
     *
     * Everything past `name` is optional and stays optional: a spoken start
     * cannot open a text field, so there has to be a good outcome when none of
     * it is supplied.
     *
     * `title` and `brief` are prose and travel as intent PARAMETERS. On the far
     * side the sidecar keeps them out of the command line for the same reason a
     * title reading "refactor auth --dangerous" must never arrive as a flag.
     *
     * No `host`: the coordinator's dispatch() has no placement preference to
     * hand one to, so it would be accepted, ignored, and look like it worked.
     */
    suspend fun start(
        name: String? = null,
        title: String? = null,
        brief: String? = null,
        mode: String? = null,
        host: String? = null,
        profile: String? = null,
        secret: String? = null,
        task: String? = null,
        engines: String? = null,
        spawn: SessionTrees.Ask? = null,
        checkpoint: Checkpoints.Ask? = null,
        member: String? = null,
    ): Reply = intent(
        "start",
        buildMap {
            // CHECKPOINT COMMITS (protocol 35, docs/checkpoints.md): the
            // branch and whether a public repository is allowed, as words,
            // and beside them the minutes as a number (`numeric`, below).
            // Three parameters signed with the rest, so nothing after this
            // phone can turn one on.
            if (checkpoint != null) putAll(checkpoint.params - Checkpoints.EVERY_PARAM)
            if (!name.isNullOrBlank()) put("name", name)
            // AS A MEMBER OF THE ORGANIZATION (docs/members.md): the session
            // runs on that member's sign-ins and opens with its instructions.
            // A parameter like the others, so it is signed with them, and it
            // is in the delegation's match when no machine is named.
            if (!member.isNullOrBlank()) put("member", member)
            // OR THE PERSON'S OWN ENGINES (protocol 25, docs/engines.md), as
            // the one line a member's are written in: `codex=model,...`.
            // Signed like the rest, and never beside a member, whose engines
            // are the member's own: your fleet refuses the pair.
            if (member.isNullOrBlank() && !engines.isNullOrBlank()) put("engines", engines)
            if (!title.isNullOrBlank()) put("title", title)
            if (!brief.isNullOrBlank()) put("brief", brief)
            if (!mode.isNullOrBlank()) put("mode", mode)
            // WHAT THE SESSION WILL BE DOING, by name. Without it the session
            // comes up idle at an empty prompt — which is what every session
            // did before protocol v3, and what nothing said out loud.
            //
            // A NAME, never the words: the file is on the host. An unknown one
            // is refused by that host, listing what it does have, so a stale
            // picker fails with something a person can act on.
            if (!profile.isNullOrBlank()) put("profile", profile)
            // OR THE WORDS THEMSELVES (protocol v7): what to do, as the
            // session's first message, sent as typed. A host too old to take
            // one is refused by the coordinator rather than started idle.
            if (!task.isNullOrBlank()) put("task", task)
            // WHAT THE SESSION MAY REACH, by name. A NAME, never the value: the
            // host resolves it and the session fetches the value at runtime over
            // the broker, so nothing here carries a credential. An unknown name
            // is refused by the host, like a profile. See docs/trust.md.
            if (!secret.isNullOrBlank()) put("secret", secret)
            // A SESSION THAT MAY START SESSIONS (protocol 26,
            // docs/session-trees.md): the tree it heads, signed with the
            // rest, and beside the start the grant for that tree's sessions,
            // which `intent` signs. Never one without the other: the fleet
            // refuses a tree with no grant for it.
            if (spawn != null) put("tree", spawn.tree)
        },
        // The minutes between checkpoints, as the number the protocol types them.
        numeric = if (checkpoint == null) emptyMap() else mapOf(Checkpoints.EVERY_PARAM to checkpoint.every),
        // A placement PREFERENCE, beside the intent and never inside it —
        // `start` declares no host parameter, and a host receiving one would
        // refuse the whole intent. The coordinator refuses a bad pick by name.
        host = host,
        spawn = spawn,
    )

    // THE SESSION'S VERBS NAME ITS BOX: `host` here is the one this phone's
    // list showed the session on. The coordinator routes them to wherever the
    // session is whatever is named, so the name changes nothing about where
    // they go; it is what the phone signs for (DeviceSigning.kt), and the
    // signature travels only when the session is still there.
    suspend fun stop(name: String, host: String? = null): Reply = intent("stop", mapOf("name" to name), host = host)

    /**
     * Ask for a temporary machine — macOS, Windows, Linux or an Android emulator.
     *
     * It does NOT return a host. GitHub has to find hardware, boot it and
     * install what a session needs, so the runner appears in the fleet minutes
     * later as a temporary host owned by whoever asked. Anything it runs is
     * lost when it goes.
     *
     * `host` is which permanent box dispatches it, and matters only in a fleet
     * with several: the dispatch is made with that person's GitHub connection
     * on that machine, so the coordinator refuses rather than guessing when
     * more than one could. See docs/runner-central.md.
     */
    /**
     * Ask for a temporary machine, and optionally a session to start on it.
     *
     * `start` is the session the New session sheet described — title, brief
     * and mode — held by the coordinator with the dispatch and started on the
     * runner when it joins. It travels BESIDE the params, as `host` does: the
     * box that dispatches the run never sees it.
     */
    suspend fun provision(
        platform: String,
        minutes: Int? = null,
        host: String? = null,
        start: Map<String, String>? = null,
        template: String? = null,
        network: String? = null,
        group: String? = null,
        image: String? = null,
    ): Reply {
        // FROM THIS PHONE WHEN IT CAN, with no permanent box: signed in to
        // GitHub here, it makes the dispatch itself (PhoneGitHub.startRunner).
        // Otherwise a box with your GitHub connection does, as it always did.
        // A MACHINE FROM YOUR HYPERVISOR is never GitHub's: a box holding the
        // pool's token makes it (protocol 8, `template`).
        val phone = PhoneGitHub(settings)
        // NOR IS A LAB, which is a machine from your hypervisor in a lab.
        if (platform != "vm" && platform != "lab" && phone.signedIn) {
            return runCatching { phone.startRunner(this, platform, minutes, start, image) }
                .getOrElse { Reply(false, it.message ?: "that did not work", emptyList()) }
        }
        return intent(
            "provision",
            (if (template == null) mapOf("platform" to platform) else mapOf("platform" to platform, "template" to template)) +
                // A NETWORK OF YOUR POOL instead of behind the edge router (protocol 9).
                (if (network == null) emptyMap() else mapOf("network" to network)) +
                // AND A GROUP NETWORK beside it, to reach the others in that group (protocol 10).
                (if (group == null) emptyMap() else mapOf("group" to group)) +
                // THE GITHUB IMAGE, only when chosen (protocol 16): absent is the newest.
                (if (image == null) emptyMap() else mapOf("image" to image)),
            host,
            numeric = if (minutes == null) emptyMap() else mapOf("minutes" to minutes),
            extra = if (start == null) emptyMap() else mapOf("start" to JSONObject(start.toMap())),
        )
    }

    /**
     * End one of your runners before its minutes run out, by cancelling the
     * GitHub Actions run it is, with the same GitHub sign-in that started it.
     *
     * THE TWO WAYS [provision] STARTS ONE, IN THE SAME ORDER. Signed in to
     * GitHub here, the coordinator says which run is this person's
     * (`/api/runners/cancel`) and this phone asks GitHub itself
     * (PhoneGitHub.cancelRunner). A coordinator too old to have that route
     * answers 404, and then, as with no sign-in here, the fleet places
     * `endrunner` on a box with this person's GitHub connection, under the
     * same delegation `provision` carries there. The same as iOS.
     *
     * It does not end the machine here: the runner leaves the fleet when
     * GitHub has stopped it, and the list drops it then (C-5).
     */
    suspend fun endRunner(runner: String): Reply {
        val phone = PhoneGitHub(settings)
        if (phone.signedIn) {
            val asked = runCatching {
                withContext(Dispatchers.IO) { exchange("POST", "/api/runners/cancel", JSONObject().put("runner", runner)) }
            }.getOrElse { return Reply(false, it.message ?: "could not reach your fleet", emptyList()) }
            if (asked.first != 404) {
                val plan = runCatching { JSONObject(asked.second) }.getOrNull()
                    ?: return Reply(false, "The reply could not be read.", emptyList())
                return runCatching { phone.cancelRunner(this, plan) }
                    .getOrElse { Reply(false, it.message ?: "that did not work", emptyList()) }
            }
        }
        return intent("endrunner", mapOf("runner" to runner))
    }

    /** Where to start a runner from this phone, and the ticket to start it with. */
    suspend fun prepareRunnerDispatch(platform: String, minutes: Int?, start: Map<String, String>?, image: String? = null): JSONObject =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("platform", platform)
            if (minutes != null) body.put("minutes", minutes)
            if (image != null) body.put("image", image)
            if (start != null) body.put("start", JSONObject(start.toMap()))
            post("/api/runners/dispatch", body)
        }

    /** What this phone needs to open GitHub's sign-in page itself: the client id and the callback. */
    suspend fun githubDeviceStart(): JSONObject = withContext(Dispatchers.IO) { get("/api/github/device") }

    /** A sign-in or renewal sealed to the minter, relayed; the answer comes back sealed to this phone. */
    suspend fun githubDeviceToken(sealed: JSONObject): JSONObject =
        withContext(Dispatchers.IO) { post("/api/github/device", JSONObject().put("sealed", sealed)) }

    /** What this phone needs to open Cloudflare's sign-in page itself, for the person's vault. */
    suspend fun cloudflareDeviceStart(): JSONObject = withContext(Dispatchers.IO) { get("/api/cloudflare/device") }

    /** A request to the person's vault, sealed to the minter; the answer comes back sealed to this phone. */
    suspend fun vault(sealed: JSONObject): JSONObject =
        withContext(Dispatchers.IO) { post("/api/vault", JSONObject().put("sealed", sealed)) }

    /** The key the fleet says its minter has, to compare with the pin. */
    suspend fun claudeLoginKey(): JSONObject = withContext(Dispatchers.IO) { get("/api/claude-login") }

    /**
     * The minter's key from the minter itself, at the fleet's address. The
     * deploy routes this one path past the coordinator (worker/src/minter.js,
     * KEY_PATH), so it is a key to seal to that the coordinator did not
     * choose, and nobody has to paste a pin. Null when nothing there answers
     * with one: a fleet whose minter was given no route.
     */
    suspend fun minterOwnKey(): String? = withContext(Dispatchers.IO) {
        runCatching { send("GET", "/.well-known/fleetwright-minter", null, authenticated = false) }.getOrNull()
            ?.takeIf { it.optBoolean("ok") }
            ?.optString("key")
            ?.takeIf { Seal.KEY_RE.matches(it) }
    }

    /** A Claude login sealed to the minter, for your own runners. */
    suspend fun depositClaudeLogin(sealed: JSONObject): JSONObject =
        withContext(Dispatchers.IO) { send("PUT", "/api/claude-login", JSONObject().put("sealed", sealed)) }

    /**
     * What a runner repository check found, as data — so a screen shows each
     * answer rather than parsing the sentence. NULL IS "CANNOT TELL", not
     * "no": a personal GitHub token cannot see whether the Fleetwright app is
     * installed, and saying "not installed" would send somebody to reinstall
     * something that was never the problem.
     */
    data class RunnerRepoCheck(
        val repo: String,
        val isPublic: Boolean?,
        val installed: Boolean?,
        val actionsWrite: Boolean?,
        val platforms: List<String>,
        val missing: List<String>,
        val ok: Boolean,
        val message: String,
    )

    /** Your own runner repository, the fleet's beside it, and — after a set —
     * what the check found. `repo` null is an answer: you have not set one. */
    data class RunnerRepoSetting(
        val ok: Boolean?,
        val repo: String?,
        val fleet: String?,
        val text: String?,
        val runnerRepo: RunnerRepoCheck?,
        /** Whether your own repository's machines may be GitHub's larger ones; null from a coordinator older than the setting. */
        val large: Boolean? = null,
        /** Whether the fleet's may, which its operator decides. */
        val fleetLarge: Boolean? = null,
    )

    suspend fun runnerRepoSetting(): Result<RunnerRepoSetting> = withContext(Dispatchers.IO) {
        runCatching { parseRunnerRepoSetting(get("/api/runner-repo")) }
    }

    /** Saved only if a permanent box's check with YOUR GitHub connection
     * passes. The check comes back either way, so a refusal can say which
     * answer stopped it. */
    suspend fun setRunnerRepo(repo: String): Result<RunnerRepoSetting> = withContext(Dispatchers.IO) {
        runCatching { parseRunnerRepoSetting(send("PUT", "/api/runner-repo", JSONObject().put("repo", repo))) }
    }

    /** Let your runners be GitHub's larger machines, billed by the minute to
     * your runner repository's owner, or stop. Refused with a sentence when
     * you have no repository of your own. */
    suspend fun setRunnerLarge(allow: Boolean): Result<RunnerRepoSetting> = withContext(Dispatchers.IO) {
        runCatching { parseRunnerRepoSetting(send("PUT", "/api/runner-repo/large", JSONObject().put("allow", allow))) }
    }

    suspend fun clearRunnerRepo(): Result<RunnerRepoSetting> = withContext(Dispatchers.IO) {
        runCatching { parseRunnerRepoSetting(send("DELETE", "/api/runner-repo", null)) }
    }

    /**
     * What a linked-repository check found, for one role (#346). The same
     * "null is cannot tell" as the runner check: asked as the GitHub App, the
     * fleet cannot see whether YOU can push, and says so with a null.
     */
    data class LinkedRepoCheck(
        val role: String,
        val repo: String,
        val isPublic: Boolean?,
        val installed: Boolean?,
        /** "write", "read" or "none": what this connection can do with its files. */
        val contents: String?,
        val push: Boolean?,
        /** For templates: which of .claude, .github and default.json it carries. */
        val carries: List<String>?,
        val ok: Boolean,
        val message: String,
        /** For runners: the whole runner check, drawn the way Temporary machines draws it. */
        val runnerRepo: RunnerRepoCheck?,
    )

    /** Every role this person has linked, by role, and the fleet's runner
     * repository beside them: what they get for runners with none of their own. */
    data class LinkedRepos(val ok: Boolean?, val links: Map<String, String>, val fleetRunners: String?)

    /** The answer to linking or unlinking one role. */
    data class LinkedRepoReply(val ok: Boolean?, val role: String?, val repo: String?, val text: String?, val linkedRepo: LinkedRepoCheck?)

    suspend fun linkedRepos(): Result<LinkedRepos> = withContext(Dispatchers.IO) {
        runCatching {
            val json = get("/api/linked-repos")
            val links = mutableMapOf<String, String>()
            json.optJSONArray("links")?.let { a ->
                for (i in 0 until a.length()) {
                    val l = a.optJSONObject(i) ?: continue
                    val role = l.optString("role")
                    val repo = l.optString("repo")
                    if (role.isNotBlank() && repo.isNotBlank()) links[role] = repo
                }
            }
            LinkedRepos(
                ok = if (json.has("ok") && !json.isNull("ok")) json.optBoolean("ok") else null,
                links = links,
                fleetRunners = json.optJSONObject("fleet")?.optString("runners")?.takeIf { it.isNotBlank() && it != "null" },
            )
        }
    }

    /** Linked only if the role's check passes; the check comes back either
     * way, so a refusal says which answer stopped it. */
    suspend fun linkRepo(role: String, repo: String): Result<LinkedRepoReply> = withContext(Dispatchers.IO) {
        runCatching { parseLinkedRepoReply(send("PUT", "/api/linked-repos/$role", JSONObject().put("repo", repo))) }
    }

    suspend fun unlinkRepo(role: String): Result<LinkedRepoReply> = withContext(Dispatchers.IO) {
        runCatching { parseLinkedRepoReply(send("DELETE", "/api/linked-repos/$role", null)) }
    }

    /**
     * One member of the organization: a person or an agent with a role, a
     * place in a tree and standing instructions (docs/members.md). No
     * credential is ever in one. Everything past the four the coordinator
     * always sends is nullable or empty, so a field it stops sending is
     * absent here and not a list that fails to load.
     */
    data class Member(
        val id: String,
        val name: String,
        /** "person" or "agent". */
        val kind: String,
        val role: String,
        /** A person member's fleet address. Null for an agent. */
        val email: String? = null,
        val title: String? = null,
        /** The id of the member this one reports to, or null for nobody. */
        val reportsTo: String? = null,
        /** Fleet addresses an admin named as managers beside the tree. */
        val managers: List<String> = emptyList(),
        val description: String? = null,
        val workTypes: List<String> = emptyList(),
        val instructions: String? = null,
        /**
         * What runs it, in the order to try (docs/engines.md). Empty from a
         * fleet older than engines, and then nothing is drawn about them.
         */
        val engines: List<EngineChoice> = emptyList(),
        /** The machine tag that places it, or null. */
        val tag: String? = null,
        /**
         * A monthly budget, in dollars at API prices. The fleet counts
         * against it, and what happens when it is passed is the fleet's
         * setting (docs/budgets.md).
         */
        val budgetUsdMonth: Double? = null,
    ) {
        val isAgent: Boolean get() = kind == "agent"
    }

    /**
     * What the tree lets this person do: whether they are an admin, which
     * member is theirs, whom they manage, and whom they may start a session as.
     */
    data class Standing(val admin: Boolean, val member: String?, val manages: List<String>, val startAs: List<String>)

    /**
     * Everybody in the organization, and this person's standing. [members]
     * is null when the answer carried no list: a fleet older than members,
     * which is not the same as a fleet with none.
     */
    data class Members(val ok: Boolean?, val members: List<Member>?, val you: Standing?, val text: String?)

    /** The answer to saving, removing or importing one member. A refusal carries [text] and no member. */
    data class MemberReply(val ok: Boolean?, val member: Member?, val text: String?)

    /** One member as a markdown file: the record as front matter, the instructions as the body. */
    data class MemberFile(val name: String, val text: String)

    suspend fun members(): Result<Members> = withContext(Dispatchers.IO) {
        runCatching {
            val json = get("/api/members")
            val list = json.optJSONArray("members")
            val you = json.optJSONObject("you")
            Members(
                ok = if (json.has("ok") && !json.isNull("ok")) json.optBoolean("ok") else null,
                members = list?.let { a -> (0 until a.length()).mapNotNull { i -> a.optJSONObject(i)?.let { parseMember(it) } } },
                you = you?.let {
                    Standing(
                        admin = it.optBoolean("admin", false),
                        member = it.optString("member").takeIf { m -> m.isNotBlank() && m != "null" && !it.isNull("member") },
                        manages = memberStrings(it.optJSONArray("manages")),
                        startAs = memberStrings(it.optJSONArray("startAs")),
                    )
                },
                text = json.optString("text").takeIf { it.isNotBlank() && it != "null" },
            )
        }
    }

    /**
     * Make a member or change one. [fields] is the whole record without its
     * id: the coordinator rebuilds the record from what is sent, so a field
     * left out is cleared, not kept.
     */
    suspend fun saveMember(id: String, fields: JSONObject): Result<MemberReply> = withContext(Dispatchers.IO) {
        runCatching { parseMemberReply(send("PUT", "/api/members/$id", fields)) }
    }

    suspend fun removeMember(id: String): Result<MemberReply> = withContext(Dispatchers.IO) {
        runCatching { parseMemberReply(send("DELETE", "/api/members/$id", null)) }
    }

    suspend fun exportMembers(): Result<List<MemberFile>> = withContext(Dispatchers.IO) {
        runCatching {
            val files = get("/api/members/export").optJSONArray("files")
            (0 until (files?.length() ?: 0)).mapNotNull { i ->
                files?.optJSONObject(i)?.let { f ->
                    f.optString("name").takeIf { it.isNotBlank() }?.let { MemberFile(it, f.optString("text")) }
                }
            }
        }
    }

    /** One member file, made or changed under the rules of any other write. */
    suspend fun importMember(text: String): Result<MemberReply> = withContext(Dispatchers.IO) {
        runCatching { parseMemberReply(post("/api/members/import", JSONObject().put("text", text))) }
    }

    private fun memberStrings(array: JSONArray?): List<String> =
        (0 until (array?.length() ?: 0)).mapNotNull { i -> array?.optString(i)?.takeIf { it.isNotBlank() } }

    private fun parseMember(o: JSONObject): Member? {
        fun text(key: String): String? = if (o.isNull(key)) null else o.optString(key).takeIf { it.isNotBlank() }
        val id = text("id") ?: return null
        return Member(
            id = id,
            name = text("name") ?: id,
            kind = text("kind") ?: "person",
            role = text("role").orEmpty(),
            email = text("email"),
            title = text("title"),
            reportsTo = text("reportsTo"),
            managers = memberStrings(o.optJSONArray("managers")),
            description = text("description"),
            workTypes = memberStrings(o.optJSONArray("workTypes")),
            instructions = text("instructions"),
            engines = parseEngineChoices(o.optJSONArray("engines")),
            tag = o.optJSONObject("hosts")?.optString("tag")?.takeIf { it.isNotBlank() && it != "null" },
            // Null when absent, never optDouble's NaN or a 0 nobody set.
            budgetUsdMonth = if (o.has("budgetUsdMonth") && !o.isNull("budgetUsdMonth")) o.optDouble("budgetUsdMonth").takeIf { !it.isNaN() } else null,
        )
    }

    private fun parseMemberReply(json: JSONObject): MemberReply = MemberReply(
        ok = if (json.has("ok") && !json.isNull("ok")) json.optBoolean("ok") else null,
        member = json.optJSONObject("member")?.let { parseMember(it) },
        text = json.optString("text").takeIf { it.isNotBlank() && it != "null" },
    )

    /**
     * One task: a record above sessions, with a brief, one assignee, a
     * branch, the session that holds its lock, what came back, and every
     * change of hands (docs/tasks.md). No credential is ever in one.
     * Named as iOS names it (Fleet.OrgTask).
     *
     * Everything past the id and the state is nullable or empty, so a field
     * the coordinator stops sending is absent here and not a list that fails
     * to load.
     */
    data class OrgTask(
        val id: String,
        val title: String? = null,
        val brief: String? = null,
        val workType: String? = null,
        /** `owner/repo` the work is in, when the task names one. */
        val repo: String? = null,
        /** One member's id, or null for nobody. */
        val assignee: String? = null,
        /** "open", "working", "returned", "done" or "cancelled". */
        val state: String,
        /**
         * What its sessions are told to work on. An instruction and a
         * record: nothing checks that the branch exists.
         */
        val branch: String? = null,
        /** The task this one was delegated from. */
        val parent: String? = null,
        /** Why it was reopened, which its next session is told. */
        val note: String? = null,
        val lock: Lock? = null,
        val result: Returned? = null,
        /** Every change of hands, oldest first. */
        val handoffs: List<Handoff> = emptyList(),
        /**
         * This task's own routing mode: "auto", "manual" or "off"
         * (docs/routing.md). Null follows the fleet's setting, and is what
         * a fleet older than routing sends.
         */
        val routing: String? = null,
        /**
         * The last routing decision about it, or null when it was never
         * routed. Read, never written: the fleet decides and writes it down.
         */
        val route: Route? = null,
    ) {
        /**
         * How the fleet last decided whose this task is, as it wrote it on
         * the task. Everything is nullable or empty, so a decision from a
         * newer fleet still loads and is said as far as this build knows it.
         */
        data class Route(
            /** "pinned", "rule", "only", "model", "person", "waiting" or "nobody". */
            val how: String? = null,
            /** Who it chose, or null for nobody. */
            val member: String? = null,
            /** The mode it ran under: "manual" or "auto". */
            val mode: String? = null,
            /** The members it chose among, by id, at most twelve. */
            val candidates: List<String> = emptyList(),
            /** How many candidates are not listed. */
            val more: Int = 0,
            /** One sentence the fleet wrote: the rule, or what is being asked. */
            val why: String? = null,
            /** The address that was asked, while [how] is "waiting". */
            val asked: String? = null,
            val at: Long? = null,
            val by: String? = null,
        )

        /**
         * The session working on it. [session] is null between a start
         * being sent and its box answering.
         */
        data class Lock(
            val session: String?,
            val hostId: String?,
            val by: String?,
            val at: Long?,
            /** When the session came back to its prompt with no result. */
            val readyAt: Long?,
            /**
             * Whether its box is connected now. False is CANNOT TELL about
             * the session, never "released"; null is a coordinator that did
             * not say, and then nothing is claimed either way.
             */
            val connected: Boolean?,
            /**
             * Why its session stopped, when it came back with no result and
             * its turn did not simply end (docs/engines.md): which engine,
             * the reason, and when a limit lifts if the engine said. Null
             * when the turn ended, and from a fleet older than engines.
             */
            val stopped: Stopped? = null,
        ) {
            data class Stopped(val engine: String?, val reason: String?, val resetsAt: Long?)
        }

        /** What came back: the session's own account of the work. */
        data class Returned(
            /** "done", "blocked", "failed" or "unstated". */
            val outcome: String?,
            val summary: String,
            /** The summary was longer than the fleet keeps and is cut. */
            val truncated: Boolean,
            val session: String?,
            val hostId: String?,
            val at: Long?,
        )

        data class Handoff(
            val at: Long?,
            val by: String?,
            /**
             * "created", "assigned", "started", "returned", "released",
             * "accepted", "reopened", "cancelled" or "delegated", and
             * "engine" for a session that moved to its member's next
             * engine: then [from] and [to] are engines and [note] is why.
             * "routed" is a routing decision: [to] is who it chose, or
             * null, and [note] is how it decided (docs/routing.md).
             */
            val kind: String?,
            val from: String?,
            val to: String?,
            val note: String?,
            val session: String?,
            val hostId: String?,
            val task: String?,
        )
    }

    /**
     * The tasks this person may see, newest first. [tasks] is null when the
     * answer carried no list: a refusal, or a fleet older than tasks, which
     * is not the same as a fleet with none.
     */
    data class Tasks(val ok: Boolean?, val tasks: List<OrgTask>?, val text: String?)

    /**
     * One task, and what the fleet says about starting it. The answer to
     * reading, making, changing and acting on one. A refusal carries [text],
     * a sentence written for a person, and no task.
     *
     * [start] is `start`'s own parameters, ready to sign and send exactly as
     * given, or null when nobody can start the task now. The phone never
     * builds these: the words in `task` are the ones it shows and signs.
     */
    data class TaskReply(val ok: Boolean?, val task: OrgTask?, val start: Map<String, String>?, val text: String?)

    /**
     * The tasks in one state. Asked a state at a time on purpose: a fleet
     * keeps 500 tasks with their briefs and results, and the Tasks screen
     * opens on the unfinished ones only.
     */
    suspend fun tasks(state: String): Result<Tasks> = withContext(Dispatchers.IO) {
        runCatching {
            val json = get("/api/tasks?state=$state")
            val list = json.optJSONArray("tasks")
            Tasks(
                ok = if (json.has("ok") && !json.isNull("ok")) json.optBoolean("ok") else null,
                tasks = list?.let { a -> (0 until a.length()).mapNotNull { i -> a.optJSONObject(i)?.let { parseTask(it) } } },
                text = json.optString("text").takeIf { it.isNotBlank() && it != "null" },
            )
        }
    }

    suspend fun task(id: String): Result<TaskReply> = withContext(Dispatchers.IO) {
        runCatching { parseTaskReply(get("/api/tasks/$id")) }
    }

    suspend fun createTask(fields: JSONObject): Result<TaskReply> = withContext(Dispatchers.IO) {
        runCatching { parseTaskReply(post("/api/tasks", fields)) }
    }

    /** Change what a task says, or whose it is. Only the fields sent are changed. */
    suspend fun changeTask(id: String, fields: JSONObject): Result<TaskReply> = withContext(Dispatchers.IO) {
        runCatching { parseTaskReply(send("PUT", "/api/tasks/$id", fields)) }
    }

    /** Release, accept, reopen or cancel. */
    suspend fun actOnTask(id: String, action: String, note: String? = null): Result<TaskReply> = withContext(Dispatchers.IO) {
        runCatching {
            val body = JSONObject().put("action", action)
            if (!note.isNullOrBlank()) body.put("note", note)
            parseTaskReply(post("/api/tasks/$id/act", body))
        }
    }

    /**
     * Route a task now, or answer which member it goes to (docs/routing.md).
     *
     * WITH NO MEMBER the fleet decides, under the task's own mode or its
     * own. WITH ONE this is a person's answer: an assignment by hand, which
     * the fleet checks as one and writes down as the answer to its question.
     */
    suspend fun routeTask(id: String, member: String? = null): Result<TaskReply> = withContext(Dispatchers.IO) {
        runCatching {
            val body = JSONObject()
            if (!member.isNullOrBlank()) body.put("member", member)
            parseTaskReply(post("/api/tasks/$id/route", body))
        }
    }

    /** One kind of work, and the member it goes to. */
    data class RoutingRule(val workType: String, val member: String)

    /**
     * The fleet's routing record: a mode, and one rule a kind of work
     * (docs/routing.md). An admin writes it and everybody reads it.
     */
    data class Routing(
        /** "off", "manual" or "auto". */
        val mode: String,
        val rules: List<RoutingRule>,
        /** Who changed it last, and when. Null on a fleet that never set it. */
        val updatedBy: String?,
        val updatedAt: Long?,
    )

    /**
     * The answer to reading the routing record and to changing it.
     * [routing] is null when the answer carried none: a refusal, which has
     * [text], or a fleet older than routing, which has neither. [model] is
     * whether a pick among several members can be the fleet's model's, and
     * [admin] whether this person may change the record: null when the
     * answer did not say, which the answer to a change does not.
     */
    data class RoutingReply(val ok: Boolean?, val routing: Routing?, val model: Boolean?, val admin: Boolean?, val text: String?)

    suspend fun routing(): Result<RoutingReply> = withContext(Dispatchers.IO) {
        runCatching { parseRoutingReply(get("/api/routing")) }
    }

    /**
     * Change the fleet's routing, as an admin. THE WHOLE LIST OF RULES IS
     * SENT, because the fleet replaces the list it has with the one it is
     * given: a rule left out is a rule removed.
     */
    suspend fun setRouting(mode: String, rules: List<RoutingRule>): Result<RoutingReply> = withContext(Dispatchers.IO) {
        runCatching {
            val list = JSONArray()
            rules.forEach { list.put(JSONObject().put("workType", it.workType).put("member", it.member)) }
            parseRoutingReply(send("PUT", "/api/routing", JSONObject().put("mode", mode).put("rules", list)))
        }
    }

    private fun parseRoutingReply(json: JSONObject): RoutingReply {
        fun flag(from: JSONObject?, key: String): Boolean? =
            if (from != null && from.has(key) && !from.isNull(key)) from.optBoolean(key) else null
        return RoutingReply(
            ok = flag(json, "ok"),
            routing = json.optJSONObject("routing")?.let { r ->
                val rules = r.optJSONArray("rules")
                Routing(
                    mode = r.optString("mode").takeIf { it.isNotBlank() && it != "null" } ?: "off",
                    rules = (0 until (rules?.length() ?: 0)).mapNotNull { i ->
                        rules?.optJSONObject(i)?.let { rule ->
                            val workType = rule.optString("workType")
                            val member = rule.optString("member")
                            if (workType.isBlank() || member.isBlank()) null else RoutingRule(workType, member)
                        }
                    },
                    updatedBy = if (r.isNull("updatedBy")) null else r.optString("updatedBy").takeIf { it.isNotBlank() },
                    updatedAt = longOrNull(r, "updatedAt")?.takeIf { it > 0 },
                )
            },
            model = flag(json, "model"),
            admin = flag(json.optJSONObject("you"), "admin"),
            text = json.optString("text").takeIf { it.isNotBlank() && it != "null" },
        )
    }

    /**
     * Start a session on a task (docs/tasks.md, "Starting on a task").
     *
     * THE PARAMETERS ARE THE FLEET'S, SENT AS GIVEN. `GET /api/tasks/{id}`
     * answers with `start`: the member, the task's id, its branch, its
     * repository and the words. This signs and sends exactly that, through
     * the path every member start takes, so the words a person read on the
     * task's page are the words their phone signed. Nothing here rebuilds a
     * brief: a phone that composed its own would sign something the page
     * never showed.
     *
     * [host] is placement and rides beside the intent, as it does for any
     * start. With none, the fleet places it where the member runs.
     */
    suspend fun startOnTask(params: Map<String, String>, host: String? = null): Reply =
        intent("start", params, host = host)

    /**
     * What the fleet does at a member's budget, and what else it asks a
     * person about before a start (docs/budgets.md). An admin writes it and
     * everybody reads it.
     */
    data class BudgetSettings(
        /** "off", "ask" or "refuse". */
        val budgets: String,
        /** Whether a member start that skips permission prompts is asked about. */
        val dangerous: Boolean,
        /** The kinds of work whose tasks are asked about, at most 20. */
        val workTypes: List<String>,
        /** Who changed it last, and when. Null on a fleet that never set it. */
        val updatedBy: String?,
        val updatedAt: Long?,
        /**
         * Whether a start as a member with an engine on an API key is asked
         * about (docs/api-engines.md). NULL IS A FLEET FROM BEFORE THE
         * GUARD, which is unknown and never off: the switch is not drawn at
         * all for it (C-5).
         */
        val paidApi: Boolean? = null,
    )

    /**
     * What one member has spent this month, as the fleet says it.
     *
     * THE SENTENCE AND NOT THE FIGURES. The fleet sends the dollars beside
     * `words` and this does not read them: the sentence says "At least" when
     * a session reported no cost, and a line rebuilt here from a number
     * would say a floor as a total (C-5). So there is no field a screen
     * could rebuild one from.
     */
    data class MemberSpend(
        val member: String,
        /** Whether what was counted is at or past the member's budget. */
        val over: Boolean,
        val words: String?,
    )

    /**
     * The answer to reading the budgets and to changing the setting.
     * [settings] is null when the answer carried none: a refusal, which has
     * [text], or a fleet older than budgets, which has neither. [members]
     * lists only the members this person may see the spending of, and is
     * null when the answer carried no list. [admin] is whether this person
     * may change the setting: null when the answer did not say, which the
     * answer to a change does not.
     */
    data class BudgetsReply(
        val ok: Boolean?,
        val settings: BudgetSettings?,
        val members: List<MemberSpend>?,
        val admin: Boolean?,
        val text: String?,
    )

    suspend fun budgets(): Result<BudgetsReply> = withContext(Dispatchers.IO) {
        runCatching { parseBudgetsReply(get("/api/budgets")) }
    }

    /**
     * Change what a budget does and what needs approval, as an admin. All
     * three are sent, because the page that sends them shows all three.
     */
    suspend fun setBudgetSettings(budgets: String, dangerous: Boolean, workTypes: List<String>): Result<BudgetsReply> = withContext(Dispatchers.IO) {
        runCatching {
            val body = JSONObject().put("budgets", budgets).put("dangerous", dangerous).put("workTypes", JSONArray(workTypes))
            parseBudgetsReply(send("PUT", "/api/budgets/settings", body))
        }
    }

    /**
     * Change whether a start on a paid API key is asked about, as an admin.
     *
     * ALONE IN ITS REQUEST, because a field left out keeps what it was
     * (docs/budgets.md), and only a fleet that sent the switch is ever sent
     * it back: the three above go to every fleet with budgets, and this goes
     * only to one that has the guard.
     */
    suspend fun setPaidApiApproval(paidApi: Boolean): Result<BudgetsReply> = withContext(Dispatchers.IO) {
        runCatching {
            val body = JSONObject().put("paidApi", paidApi)
            parseBudgetsReply(send("PUT", "/api/budgets/settings", body))
        }
    }

    private fun parseBudgetsReply(json: JSONObject): BudgetsReply {
        fun flag(from: JSONObject?, key: String): Boolean? =
            if (from != null && from.has(key) && !from.isNull(key)) from.optBoolean(key) else null
        val listed = json.optJSONArray("members")
        return BudgetsReply(
            ok = flag(json, "ok"),
            settings = json.optJSONObject("settings")?.let { s ->
                BudgetSettings(
                    budgets = s.optString("budgets").takeIf { it.isNotBlank() && it != "null" } ?: "off",
                    dangerous = s.optBoolean("dangerous", false),
                    workTypes = memberStrings(s.optJSONArray("workTypes")),
                    updatedBy = if (s.isNull("updatedBy")) null else s.optString("updatedBy").takeIf { it.isNotBlank() },
                    updatedAt = longOrNull(s, "updatedAt")?.takeIf { it > 0 },
                    // Read only when it was sent: a missing switch is not one that is off.
                    paidApi = flag(s, "paidApi"),
                )
            },
            members = listed?.let { a ->
                (0 until a.length()).mapNotNull { i ->
                    a.optJSONObject(i)?.let { m ->
                        val member = m.optString("member")
                        if (member.isBlank()) {
                            null
                        } else {
                            MemberSpend(
                                member = member,
                                over = m.optBoolean("over", false),
                                words = if (m.isNull("words")) null else m.optString("words").takeIf { it.isNotBlank() },
                            )
                        }
                    }
                }
            },
            admin = flag(json.optJSONObject("you"), "admin"),
            text = json.optString("text").takeIf { it.isNotBlank() && it != "null" },
        )
    }

    /** One reason a start needs approval, with the fleet's sentence for it. */
    data class ApprovalReason(val kind: String, val text: String)

    /**
     * A start that waits for a person (docs/budgets.md, "An approval"): who
     * asked, as which member, on which task, why, and where it stands.
     * [mayAnswer] is whether it is this person's to answer: the fleet's
     * word, and the only thing Approve and Decline are drawn from (C-2).
     * [words] is the whole of it as one sentence, as the fleet wrote it.
     */
    data class Approval(
        val id: String,
        val member: String?,
        val memberName: String?,
        val task: String?,
        val reasons: List<ApprovalReason>,
        val askedBy: String?,
        val askedAt: Long?,
        /** "waiting", "approved", "declined", "used" or "expired". */
        val state: String?,
        val decidedBy: String?,
        val note: String?,
        val mayAnswer: Boolean,
        val words: String?,
    )

    /**
     * The approvals this person asked for and the ones they may answer,
     * newest first. [approvals] is null when the answer carried no list: a
     * refusal, which has [text], or a fleet older than approvals.
     */
    data class ApprovalsReply(val ok: Boolean?, val approvals: List<Approval>?, val text: String?)

    /** The answer to answering one. A refusal carries [text] and no approval. */
    data class ApprovalReply(val ok: Boolean?, val approval: Approval?, val text: String?)

    suspend fun approvals(): Result<ApprovalsReply> = withContext(Dispatchers.IO) {
        runCatching {
            val json = get("/api/approvals")
            val list = json.optJSONArray("approvals")
            ApprovalsReply(
                ok = if (json.has("ok") && !json.isNull("ok")) json.optBoolean("ok") else null,
                approvals = list?.let { a -> (0 until a.length()).mapNotNull { i -> a.optJSONObject(i)?.let { parseApproval(it) } } },
                text = json.optString("text").takeIf { it.isNotBlank() && it != "null" },
            )
        }
    }

    /**
     * Approve or decline one start. [answer] is "approve" or "decline", and
     * a note goes only when there is one. Who may answer is the fleet's to
     * check, and its refusal is a sentence.
     */
    suspend fun answerApproval(id: String, answer: String, note: String? = null): Result<ApprovalReply> = withContext(Dispatchers.IO) {
        runCatching {
            val body = JSONObject().put("answer", answer)
            if (!note.isNullOrBlank()) body.put("note", note)
            val json = post("/api/approvals/$id", body)
            ApprovalReply(
                ok = if (json.has("ok") && !json.isNull("ok")) json.optBoolean("ok") else null,
                approval = json.optJSONObject("approval")?.let { parseApproval(it) },
                text = json.optString("text").takeIf { it.isNotBlank() && it != "null" },
            )
        }
    }

    /**
     * READ FIELD BY FIELD, AND NEVER REFUSED past its id. One rides on a
     * start's reply beside the fleet's sentence, so a field that is absent
     * or of another shape is null here and the sentence is still shown.
     */
    private fun parseApproval(o: JSONObject): Approval? {
        fun text(key: String): String? = if (o.isNull(key)) null else o.optString(key).takeIf { it.isNotBlank() }
        val id = text("id") ?: return null
        val reasons = o.optJSONArray("reasons")
        return Approval(
            id = id,
            member = text("member"),
            memberName = text("memberName"),
            task = text("task"),
            reasons = (0 until (reasons?.length() ?: 0)).mapNotNull { i ->
                reasons?.optJSONObject(i)?.let { r ->
                    val said = r.optString("text")
                    if (said.isBlank()) null else ApprovalReason(r.optString("kind"), said)
                }
            },
            askedBy = text("askedBy"),
            askedAt = longOrNull(o, "askedAt")?.takeIf { it > 0 },
            state = text("state"),
            decidedBy = text("decidedBy"),
            note = text("note"),
            mayAnswer = o.optBoolean("mayAnswer", false),
            words = text("words"),
        )
    }

    private fun parseTask(o: JSONObject): OrgTask? {
        fun text(from: JSONObject, key: String): String? = if (from.isNull(key)) null else from.optString(key).takeIf { it.isNotBlank() }
        val id = text(o, "id") ?: return null
        val state = text(o, "state") ?: return null
        val handoffs = o.optJSONArray("handoffs")
        return OrgTask(
            id = id,
            title = text(o, "title"),
            brief = text(o, "brief"),
            workType = text(o, "workType"),
            repo = text(o, "repo"),
            assignee = text(o, "assignee"),
            state = state,
            branch = text(o, "branch"),
            parent = text(o, "parent"),
            note = text(o, "note"),
            lock = o.optJSONObject("lock")?.let { l ->
                OrgTask.Lock(
                    session = text(l, "session"),
                    hostId = text(l, "hostId"),
                    by = text(l, "by"),
                    at = longOrNull(l, "at")?.takeIf { it > 0 },
                    readyAt = longOrNull(l, "readyAt")?.takeIf { it > 0 },
                    // `has` first: a missing field read as false would be
                    // "its machine is not connected", which nobody said.
                    connected = if (l.has("connected") && !l.isNull("connected")) l.optBoolean("connected") else null,
                    stopped = l.optJSONObject("stopped")?.let { s ->
                        OrgTask.Lock.Stopped(
                            engine = text(s, "engine"),
                            reason = text(s, "reason"),
                            resetsAt = longOrNull(s, "resetsAt")?.takeIf { it > 0 },
                        )
                    },
                )
            },
            result = o.optJSONObject("result")?.let { r ->
                OrgTask.Returned(
                    outcome = text(r, "outcome"),
                    summary = if (r.isNull("summary")) "" else r.optString("summary"),
                    truncated = r.optBoolean("truncated", false),
                    session = text(r, "session"),
                    hostId = text(r, "hostId"),
                    at = longOrNull(r, "at")?.takeIf { it > 0 },
                )
            },
            handoffs = (0 until (handoffs?.length() ?: 0)).mapNotNull { i ->
                handoffs?.optJSONObject(i)?.let { h ->
                    OrgTask.Handoff(
                        at = longOrNull(h, "at")?.takeIf { it > 0 },
                        by = text(h, "by"),
                        kind = text(h, "kind"),
                        from = text(h, "from"),
                        to = text(h, "to"),
                        note = text(h, "note"),
                        session = text(h, "session"),
                        hostId = text(h, "hostId"),
                        task = text(h, "task"),
                    )
                }
            },
            routing = text(o, "routing"),
            route = o.optJSONObject("route")?.let { r ->
                val among = r.optJSONArray("candidates")
                OrgTask.Route(
                    how = text(r, "how"),
                    member = text(r, "member"),
                    mode = text(r, "mode"),
                    candidates = (0 until (among?.length() ?: 0)).mapNotNull { i -> among?.optString(i)?.takeIf { it.isNotBlank() } },
                    more = r.optInt("more", 0).coerceAtLeast(0),
                    why = text(r, "why"),
                    asked = text(r, "asked"),
                    at = longOrNull(r, "at")?.takeIf { it > 0 },
                    by = text(r, "by"),
                )
            },
        )
    }

    private fun parseTaskReply(json: JSONObject): TaskReply = TaskReply(
        ok = if (json.has("ok") && !json.isNull("ok")) json.optBoolean("ok") else null,
        task = json.optJSONObject("task")?.let { parseTask(it) },
        // EXACTLY AS GIVEN, OR NOT AT ALL. Every parameter the fleet sends is
        // text. One that is not could not be signed as it was sent, so the
        // whole start is dropped and the page offers none, instead of signing
        // a start with a piece missing.
        start = json.optJSONObject("start")?.let { s ->
            val keys = s.keys().asSequence().toList()
            if (keys.all { s.opt(it) is String }) keys.associateWith { s.optString(it) } else null
        },
        text = json.optString("text").takeIf { it.isNotBlank() && it != "null" },
    )

    private fun parseLinkedRepoReply(json: JSONObject): LinkedRepoReply {
        fun maybe(o: JSONObject, key: String): Boolean? =
            if (o.has(key) && !o.isNull(key)) o.optBoolean(key) else null
        fun text(o: JSONObject, key: String): String? = o.optString(key).takeIf { it.isNotBlank() && it != "null" }
        val check = json.optJSONObject("linkedRepo")?.let { c ->
            LinkedRepoCheck(
                role = c.optString("role"),
                repo = c.optString("repo"),
                isPublic = maybe(c, "public"),
                installed = maybe(c, "installed"),
                contents = text(c, "contents"),
                push = maybe(c, "push"),
                carries = c.optJSONArray("carries")?.let { a -> (0 until a.length()).mapNotNull { i -> a.optString(i).takeIf { it.isNotBlank() } } },
                ok = c.optBoolean("ok", false),
                message = c.optString("message"),
                // The runner check inside it, read the way the runner setting reads it.
                runnerRepo = c.optJSONObject("runnerRepo")?.let { parseRunnerRepoSetting(JSONObject().put("runnerRepo", it)).runnerRepo },
            )
        }
        return LinkedRepoReply(ok = maybe(json, "ok"), role = text(json, "role"), repo = text(json, "repo"), text = text(json, "text"), linkedRepo = check)
    }

    /**
     * What every host in the fleet can start a session on.
     *
     * Fans out, because a profile is a file on one box: asking a single machine
     * answers with whatever that machine happens to have and hides the one
     * somebody is looking for.
     *
     * Returns null when nobody answered the question — an old coordinator, or
     * hosts that refuse the verb by name. That is a different thing from a
     * fleet with no profiles, and the caller shows no picker rather than an
     * empty one.
     */
    suspend fun profiles(): List<Profile>? = runCatching { intent("profiles", emptyMap()).profiles }.getOrNull()

    /**
     * The named secrets the fleet holds, by name only. Null when nobody
     * answered — an old coordinator or a host that refuses the verb — which the
     * caller treats as "no picker" rather than "no secrets". The value is never
     * among the answer; it stays on the host behind the broker.
     */
    suspend fun secrets(): List<Secret>? = runCatching { intent("secrets", emptyMap()).secrets }.getOrNull()

    /** One session in detail, or the fleet when no name is given. */
    suspend fun status(name: String? = null): Reply =
        intent("status", buildMap { if (!name.isNullOrBlank()) put("name", name) })

    /**
     * Type a message into a running session's prompt, as its next
     * instructions (`send`, protocol 34).
     *
     * THE WORDS GO AS THEY WERE WRITTEN, line breaks and all, signed by this
     * phone for the session's machine like any request that names one. With
     * [interrupt] the session is stopped first, which only its machine can
     * say whether it did.
     *
     * NEVER HELD FOR LATER: `send` is not in [Outbox.HOLDABLE], so a send
     * that cannot reach the fleet answers not ok with no code, and the
     * caller keeps the words in its field. Sent an hour late, a message
     * would be typed into whatever the session was doing by then.
     */
    suspend fun sendMessage(name: String, text: String, interrupt: Boolean = false, host: String? = null): Reply =
        intent(
            "send",
            buildMap {
                put("name", name)
                put("text", text)
                if (interrupt) put("interrupt", "yes")
            },
            host = host,
        )

    /**
     * Answer a waiting prompt by selecting an option the HOST published.
     *
     * An ordinal, never text: send-keys into a pane reaches a root shell.
     * `promptId` is what the host checks against the live pane, so a
     * notification tapped four minutes late cannot answer a different question.
     */
    suspend fun answer(name: String, option: Int, promptId: String? = null, host: String? = null): Reply =
        intent(
            "answer",
            buildMap {
                put("name", name)
                if (!promptId.isNullOrBlank()) put("promptId", promptId)
            },
            host = host,
            numeric = mapOf("option" to option),
        )

    /** A service journal, or what a session printed. */
    /** What a Proxmox VE machine this box made showed as it booted: `machine` goes with `service = "boot"` (BootLogs.kt). */
    suspend fun logs(host: String? = null, session: String? = null, service: String? = null, machine: String? = null, lines: Int? = null): Reply =
        intent(
            "logs",
            buildMap {
                if (!session.isNullOrBlank()) put("name", session)
                if (!service.isNullOrBlank()) put("service", service)
                if (!machine.isNullOrBlank()) put("machine", machine)
            },
            host = host,
            numeric = buildMap { if (lines != null) put("lines", lines) },
        )

    /** Pull code on one box. Restarting is opt-in. */
    suspend fun update(host: String, restart: Boolean = false): Reply =
        intent("update", if (restart) mapOf("restart" to "yes") else emptyMap(), host = host)

    /**
     * What is waiting for a box — both this software and the operating system.
     *
     * ONE ROUND TRIP AND ONE ANSWER. Asking `update` and `upgrade` separately
     * is what produced a screen saying "The box is up to date." directly above
     * "1 commit behind": two true sentences about different subjects with
     * nothing saying which was which. It also forces the app-side check, which
     * otherwise reports from a cache refreshed every fifteen minutes.
     */
    suspend fun updates(host: String): Reply = intent("updates", emptyMap(), host = host)

    /**
     * Which releases a box installs — and, with [to], change it.
     *
     * Bare is a question. The verb exists because the channel used to be a line
     * in `/etc/fleetwright.env`, which meant a shell on the box — the one thing
     * somebody holding only a phone does not have.
     */
    suspend fun channel(host: String, to: String? = null): Reply =
        intent("channel", buildMap { if (!to.isNullOrBlank()) put("to", to) }, host = host)

    /**
     * Which image new sessions on a box run in — and, with [to], change it.
     *
     * [channel]'s sibling, and bare is a question for the same reason. The
     * browser variant shipped as a second tag and choosing it meant editing
     * FLEETWRIGHT_SANDBOX_IMAGE in a root-owned file and restarting the service.
     */
    suspend fun sandbox(host: String, to: String? = null): Reply =
        intent("sandbox", buildMap { if (!to.isNullOrBlank()) put("to", to) }, host = host)

    /**
     * The labels a box carries, and with [add] or [remove], change them.
     *
     * ONE AT A TIME AND NEVER A LIST, which is the verb's shape rather than a
     * simplification here: a call that replaced the whole list would make two
     * people editing labels from two phones a last-write-wins race over a value
     * neither of them read.
     *
     * A label the machine derives about itself is refused by the host, with the
     * reason. The screen does not offer it, but the refusal is what makes that
     * true rather than a convention this app happens to follow.
     */
    suspend fun labels(host: String, add: String? = null, remove: String? = null): Reply =
        intent(
            "labels",
            buildMap {
                if (!add.isNullOrBlank()) put("add", add)
                if (!remove.isNullOrBlank()) put("remove", remove)
            },
            host = host,
        )

    /**
     * What the OS has waiting, and optionally install it: [apply] for what
     * apt upgrades by itself, or [held] for the packages it keeps back, with
     * the id of the plan the person confirmed. Never both: the host refuses
     * the pair.
     */
    suspend fun upgrade(host: String, apply: Boolean = false, held: String? = null): Reply =
        intent(
            "upgrade",
            buildMap {
                if (apply) put("apply", "yes")
                if (!held.isNullOrBlank()) put("held", held)
            },
            host = host,
        )

    /**
     * Reboot a box. Two steps: bare asks for a pin and names what will die;
     * pin plus hostname does it.
     */
    suspend fun reboot(host: String, pin: String? = null, confirm: String? = null): Reply =
        intent(
            "reboot",
            buildMap {
                if (!pin.isNullOrBlank()) put("pin", pin)
                if (!confirm.isNullOrBlank()) put("confirm", confirm)
            },
            host = host,
        )

    /**
     * Add or remove an admin this machine pins (`pinadmin`).
     *
     * Only an admin the machine already pins may, signed for this one request;
     * the first is pinned on the machine itself, so a phone never offers it.
     * Named for the host so the phone signs it for that box.
     */
    suspend fun pinAdmin(host: String, email: String, add: Boolean): Reply =
        intent("pinadmin", mapOf("email" to email, "op" to if (add) "add" else "remove"), host = host)

    /**
     * Allow a site for this person's sessions on one machine, or for
     * everybody's there, or stop allowing it (`egressallow`, protocol 31).
     * SIGNED HERE FOR THAT MACHINE, AND ONLY SIGNED: a box takes it from
     * nothing else, and no delegation this phone makes may carry it. Named
     * for the host so the phone signs it for that box.
     */
    suspend fun egressAllow(host: String, site: String, kind: String, scope: String, add: Boolean): Reply =
        intent("egressallow", mapOf("site" to site, "kind" to kind, "scope" to scope, "op" to if (add) "add" else "remove"), host = host)

    /**
     * Let one machine's sessions reach its own network, or keep them off it
     * (`egresslan`, protocol 33): the switch only whoever runs the machine
     * may turn. Signed here for that machine, and only signed, as
     * `egressallow` is: no delegation carries it.
     */
    suspend fun egressLan(host: String, on: Boolean): Reply =
        intent("egresslan", mapOf("to" to if (on) "on" else "off"), host = host)

    /**
     * Make a lasting machine on your own hypervisor (`lasting`, protocol 32),
     * asked of the one machine the fleet named for it ([Hypervisor.lastingBy]).
     * SIGNED HERE FOR THAT MACHINE, AND ONLY SIGNED: a box takes it from
     * nothing else, and no delegation may carry it. The join token it joins
     * with is the fleet's to add (`token`), never signed.
     */
    suspend fun makeLasting(host: String, name: String, template: String, cpus: Int, memory: Int, disk: Int?, network: String?): Reply =
        intent(
            "lasting",
            buildMap {
                put("op", "make"); put("name", name); put("template", template)
                if (network != null) put("network", network)
            },
            host = host,
            numeric = buildMap {
                put("cpus", cpus); put("memory", memory)
                if (disk != null) put("disk", disk)
            },
        )

    /** Delete one, with its disk, the same way. */
    suspend fun removeLasting(host: String, name: String): Reply =
        intent("lasting", mapOf("op" to "remove", "name" to name), host = host)

    /**
     * The last lines of a session's pane — what it is actually doing.
     *
     * The verb that makes this more than a list of names. Everything else says
     * a session exists; this says whether it is stuck.
     */
    suspend fun peek(name: String, host: String? = null): Reply = intent("peek", mapOf("name" to name), host = host)

    // --- the workspace -------------------------------------------------------
    //
    // Five calls rather than one taking an operation, matching the five verbs.
    // Every one names a session, because a workspace belongs to one; and every
    // one carries the host explicitly, because a session lives on ONE box and a
    // browse that fanned out would read a directory that exists on two machines
    // with different contents in it.

    /** List one directory. Paths are relative to the workspace root. */
    suspend fun files(name: String, path: String = "", host: String? = null): Reply =
        intent("files", buildMap { put("name", name); if (path.isNotBlank()) put("path", path) }, host = host)

    /**
     * Read a text file. The host refuses binary and anything over 256KB and
     * says which, so the app shows its reason rather than an empty screen.
     */
    suspend fun readFile(name: String, path: String, host: String? = null): Reply =
        intent("readfile", mapOf("name" to name, "path" to path), host = host)

    /** Write a file, creating it and any missing directories. */
    suspend fun writeFile(name: String, path: String, content: String, host: String? = null): Reply =
        intent("writefile", mapOf("name" to name, "path" to path, "content" to content), host = host)

    /** Copy within the workspace. Both ends are confined by the host. */
    suspend fun copyFile(name: String, path: String, to: String, host: String? = null): Reply =
        intent("copyfile", mapOf("name" to name, "path" to path, "to" to to), host = host)

    /**
     * Delete. NOT recoverable — [forget] is the recoverable one and takes the
     * whole workspace, which is why the UI asks before calling this.
     */
    suspend fun deleteFile(name: String, path: String, host: String? = null): Reply =
        intent("deletefile", mapOf("name" to name, "path" to path), host = host)

    /** Forget a session and delete its volumes. Not undoable — the UI asks first. */
    /** Stop a session and put it in the bin. Recoverable — see [restore]. */
    suspend fun forget(name: String, host: String? = null): Reply = intent("forget", mapOf("name" to name), host = host)

    /**
     * Take a forgotten session back out of the bin.
     *
     * The volumes were never deleted, so this is a record move: the
     * conversation and the workspace come back exactly as they were. Pinned to
     * the box still holding them, which the coordinator resolves.
     */
    suspend fun restore(name: String, host: String? = null): Reply = intent("restore", mapOf("name" to name), host = host)

    /** Delete for good. What [forget] used to do, kept as its own word. */
    suspend fun purge(name: String, host: String? = null): Reply = intent("purge", mapOf("name" to name), host = host)

    /**
     * Ask the coordinator to send this device a notification now.
     *
     * Push fails silently by nature: a registration that never arrived and a
     * provider that was never configured look identical from a phone, which is
     * to say they look like nothing at all. This is the only way to find out
     * before the notification that matters.
     */
    suspend fun testPush(token: String?): Reply = withContext(Dispatchers.IO) {
        val body = JSONObject().apply { if (token != null) put("token", token) }
        runCatching {
            val json = post("/api/devices/test", body)
            Reply(ok = json.optBoolean("ok", false), text = json.optString("text"), sessions = emptyList())
        }.getOrElse { Reply(ok = false, text = it.message ?: "could not reach your fleet", sessions = emptyList()) }
    }

    /**
     * What can be connected on this box, and what already is.
     *
     * One round trip: the catalogue and the current state arrive together, so
     * a picker never renders its provider list from one answer and its status
     * from another.
     *
     * [offeringSignIn] is for the credentials screen, which can finish a
     * GitHub or Cloudflare sign-in ([finishSignIn]): only then does the
     * coordinator rewrite those entries to its own sign-in and mint a flow for
     * each. Everywhere else this is asked only to read what is connected, and
     * gets the paste route and mints nothing.
     */
    suspend fun connections(host: String? = null, offeringSignIn: Boolean = false): Reply =
        intent("connect", emptyMap(), host = host, extra = if (offeringSignIn) mapOf("oauthFinish" to true) else emptyMap())

    /**
     * Finish a GitHub or Cloudflare sign-in with what the provider's page
     * handed back, as the person signed in on this phone.
     *
     * THE COORDINATOR'S CALLBACK NO LONGER FINISHES IT, because the browser
     * that comes back there is not known to be the person who started it: a
     * forwarded sign-in link put one person's token under another's name. So
     * the page hands the code to this app, and this request carries the
     * credential that proves who is finishing. Somebody else's sign-in is
     * refused, in words that say so.
     */
    //
    // AND SIGNED FOR, so a box that takes only signed requests takes it: the
    // fleet finishes it by sending `exchange`, `link` and `renew` in this
    // person's name, and this phone delegates exactly those, for this provider,
    // to the box it was for ([host], or any when it was fleet-wide), for ten
    // minutes.
    suspend fun finishSignIn(provider: String, state: String, code: String?, sealed: String?, host: String? = null): Reply =
        withContext(Dispatchers.IO) {
            val body = JSONObject().put("provider", provider).put("state", state)
            if (sealed != null) body.put("sealed", sealed) else if (code != null) body.put("code", code)
            val hosts = listOf(host?.takeIf { it.isNotBlank() } ?: "*")
            val made = signingFleets(hosts).mapNotNull {
                DeviceSigning(settings, it).delegation(listOf("exchange", "link", "renew"), hosts, mapOf("provider" to provider), 600_000L)
            }
            keepBeside(made.drop(1))
            made.firstOrNull()?.let { body.put("delegation", it) }
            runCatching {
                val json = post("/api/oauth/finish", body)
                Reply(ok = json.optBoolean("ok", false), text = json.optString("text"), sessions = emptyList())
            }.getOrElse { Reply(ok = false, text = it.message ?: "could not reach your fleet", sessions = emptyList()) }
        }

    /**
     * Begin connecting a credential. Returns a URL to open — never a secret.
     *
     * `scope` is left off for a person's own credential, which needs no
     * permission: the HOST derives whose account it is from the verified
     * identity on the request, and there is no parameter that could name
     * somebody else. "host" logs THE BOX in and is admin-only.
     */
    suspend fun connect(host: String, provider: String, scope: String? = null): Reply =
        intent("connect", buildMap { put("provider", provider); if (scope != null) put("scope", scope) }, host = host)

    /**
     * Hand back the token or the authorization code.
     *
     * Goes to the SAME host `connect` was asked of, which the caller carries.
     * Claude's flow is a login waiting in a pane on that box; a code typed into
     * a different one would be a live credential landing where nothing asked
     * for it.
     */
    suspend fun link(host: String, provider: String, secret: String, scope: String? = null): Reply =
        intent(
            "link",
            buildMap { put("provider", provider); put("secret", secret); if (scope != null) put("scope", scope) },
            host = host,
        )

    /**
     * Store a token on EVERY box, because it is the person's and not any one
     * machine's. No host is named, so the coordinator fans it out.
     */
    suspend fun linkEverywhere(provider: String, secret: String): Reply =
        intent("link", mapOf("provider" to provider, "secret" to secret))

    /** Forget a token everywhere it was stored. */
    suspend fun unlinkEverywhere(provider: String): Reply = intent("unlink", mapOf("provider" to provider))

    /**
     * Ask the provider what a STORED credential can actually do.
     *
     * Different from checking at link time, which checks a value somebody just
     * pasted. A token can be revoked, expire, or have its permissions narrowed
     * at the provider long afterwards, and nothing here would know until a
     * session failed.
     */
    suspend fun verify(host: String? = null, provider: String): Reply =
        intent("verify", mapOf("provider" to provider), host = host)

    /**
     * Make a Claude token for your runners on one machine, which runs `claude
     * setup-token` in a pane there. With no code the reply carries the sign-in
     * page in `url`; with the code that page showed and [reply], it carries the
     * token sealed to [reply] in `sealed`.
     *
     * NEVER HELD. The outbox keeps what it holds on disk and replays it, and a
     * code is a live credential for the minutes it lasts. Passing an id is what
     * keeps a send that could not reach the fleet out of the outbox.
     */
    /** `kind = "login"` asks for the whole sign-in Remote Control needs, in place of a setup-token (protocol 15). */
    suspend fun setupToken(host: String, code: String? = null, reply: String? = null, kind: String? = null): Reply =
        intent(
            "setuptoken",
            buildMap {
                if (kind != null) put("kind", kind)
                if (code != null) put("code", code)
                if (reply != null) put("reply", reply)
            },
            host = host,
            idempotencyKey = "app-" + java.util.UUID.randomUUID().toString(),
        )

    /**
     * Ask every permanent machine whether it can reach a Xen Orchestra
     * address, and which certificate answered. The reply's [Reply.probes]
     * names each machine, so the setup can be offered only on one that can.
     * Admin only; the coordinator says so if not.
     *
     * Never held: a probe held overnight and replayed is a port scan nobody
     * asked for, and by then the person has put the phone down.
     */
    suspend fun xoprobe(address: String): Reply =
        intent("xoprobe", mapOf("address" to address), idempotencyKey = "app-" + java.util.UUID.randomUUID().toString())

    /**
     * The same question asked of ONE machine, through the relay this phone
     * holds open to the address (XoRelay.kt): the fleet sends it to the
     * relay's machine alone, and its answer is marked as through the phone.
     * Never held, for the reason [xoprobe] gives, and because the relay it
     * names lives only as long as the screen that opened it.
     */
    suspend fun xoprobeThrough(address: String, relay: String): Reply =
        intent("xoprobe", mapOf("address" to address, "relay" to relay), idempotencyKey = "app-" + java.util.UUID.randomUUID().toString())

    /**
     * One phase of onboarding a hypervisor. docs/hypervisors.md, and the verb
     * in src/fleet/protocol/intents.js.
     *
     * `begin` goes to the machine chosen ([host]) with the address and the
     * certificate fingerprint the person accepted, or, for a Xen Orchestra
     * that answers in plain HTTP, no [pin] and [plain] set to "accepted"
     * once the person has read what crosses that network. Every later phase
     * names the job alone: the coordinator routes it to the machine that
     * answered `begin`, whatever host this phone might name, because the key
     * is in that machine's memory and nowhere else.
     *
     * `policy` names the job and carries the person's choice of what the
     * fleet may use on the pool, sealed to the same key (XoPolicy.sealChoice);
     * the job is one whose sealed sign-in said so, which only the machine
     * can read.
     *
     * NEVER HELD, for the same reason as [setupToken] and more so: `run`
     * carries the admin sign-in, sealed, and a sealed sign-in on a phone's
     * disk waiting to be replayed is a credential kept. Passing an id is what
     * keeps a send that could not reach the fleet out of the outbox.
     */
    suspend fun xosetup(
        phase: String,
        job: String? = null,
        address: String? = null,
        pin: String? = null,
        sealed: String? = null,
        host: String? = null,
        trust: String? = null,
        plain: String? = null,
        relay: String? = null,
    ): Reply =
        intent(
            "xosetup",
            buildMap {
                put("phase", phase)
                if (job != null) put("job", job)
                if (address != null) put("address", address)
                if (pin != null) put("pin", pin)
                if (sealed != null) put("sealed", sealed)
                // ONLY WHEN THE PERSON SAID SO, and only about a certificate
                // that needed saying: the host refuses `connect` on one that
                // does not check out unless this is "accepted", and a trusted
                // one is never asked about (XoSetup.trustFor).
                if (trust != null) put("trust", trust)
                // THE SAME RULE FOR NO CERTIFICATE AT ALL. With no pin the
                // host refuses `begin` unless this is "accepted", which the
                // sheet sends only after the person ticked the box under the
                // sentence that says their password would cross the network
                // readable. Never beside a pin: the two are different setups.
                if (plain != null) put("plain", plain)
                // THROUGH THIS PHONE, for a machine that reached the address
                // only that way: the job runs on the relay's machine and every
                // connection it makes is TLS it opens over this phone.
                if (relay != null) put("relay", relay)
            },
            host = host,
            idempotencyKey = "app-" + java.util.UUID.randomUUID().toString(),
        )

    /** Forget a stored credential. Does NOT revoke it at the provider. */
    suspend fun unlink(host: String, provider: String, scope: String? = null): Reply =
        intent("unlink", buildMap { put("provider", provider); if (scope != null) put("scope", scope) }, host = host)

    suspend fun resume(name: String, choice: String? = null, host: String? = null): Reply =
        intent("resume", buildMap {
            put("name", name)
            if (choice != null) put("choice", choice)
        }, host = host)

    /**
     * Spend an ID token for a credential of this device's own.
     *
     * The reply is the ONLY time the credential exists in full — the
     * coordinator keeps a hash of it. Losing it means signing in again, which
     * is the correct cost: a coordinator that could hand back an existing
     * credential is a coordinator that could be made to.
     */
    suspend fun signIn(idToken: String, deviceName: String): Pair<String, String> = withContext(Dispatchers.IO) {
        val body = JSONObject().put("idToken", idToken).put("deviceName", deviceName)
        val json = post("/api/session", body, authenticated = false)
        if (!json.optBoolean("ok", false)) {
            throw IllegalStateException(json.optString("text").ifBlank { "The sign-in was refused." })
        }
        val token = json.optString("token")
        if (token.isBlank()) throw IllegalStateException("The sign-in gave no credential.")
        // The name it chose looks like "Pixel 9 (someone@example.com)". The
        // address inside it is what the app shows, so a phone signed into the
        // wrong account is visible rather than merely wrong.
        val label = json.optJSONObject("client")?.optString("name") ?: ""
        token to (Regex("\\(([^)]*@[^)]*)\\)").find(label)?.groupValues?.get(1) ?: "")
    }

    /**
     * Whether this fleet can start a temporary machine, and where from.
     *
     * The `runners` field of /api/hosts: the repository holding the runner
     * workflows, or null. NULL IS AN ANSWER — the coordinator knows it has no
     * runner repository — and an older coordinator that omits the field means
     * the same. A failed request is neither, which is why this is a [Result]
     * rather than a null that would quietly hide the control after one blink
     * of the network.
     */
    suspend fun runners(): Result<String?> = runnersNow().map { it?.repo }

    /**
     * The same field, with whether a machine started now may be one of
     * GitHub's larger ones. `large` false from a coordinator older than the
     * setting, which refuses nothing; offering fewer is the safe way round
     * for a choice that costs money.
     */
    data class RunnersNow(val repo: String, val large: Boolean)

    /**
     * The protocol this fleet says it speaks (`protocol` on `/api/hosts`), or
     * null from one that did not say. What a newer parameter is offered on:
     * a fleet older than the parameter would take the request and drop it
     * ([Checkpoints.offer]).
     */
    suspend fun speaks(): Result<Int?> = withContext(Dispatchers.IO) {
        runCatching {
            val json = get("/api/hosts")
            if (json.has("protocol") && !json.isNull("protocol")) json.optInt("protocol") else null
        }
    }

    suspend fun runnersNow(): Result<RunnersNow?> = withContext(Dispatchers.IO) {
        runCatching {
            val runners = get("/api/hosts").optJSONObject("runners")
            val repo = runners?.optString("repo")?.takeIf { it.isNotBlank() && it != "null" }
            repo?.let { RunnersNow(it, runners?.optBoolean("large", false) == true) }
        }
    }

    /**
     * A machine image on one of your pools: what a new machine from your own
     * hypervisor is cloned from (docs/hypervisors.md, "Machines from your
     * pool"). `template` is what `provision` takes.
     */
    data class VmImage(
        val template: String,
        val name: String,
        val pool: String?,
        val poolName: String?,
        val address: String,
        val hosts: List<String>,
        /** The pool's networks a machine from it can go on besides the uplink; null from an older coordinator. */
        val networks: List<VmNetwork>? = null,
        /** The pool's group networks, for machines that work together; null from an older coordinator. */
        val groups: List<VmNetwork>? = null,
        /**
         * The pool's labs (docs/hypervisors.md, "Labs"): networks of their own
         * on its edge router, open or closed; null from a coordinator older
         * than labs, and empty when the pool has none.
         */
        val labs: List<VmLab>? = null,
        /**
         * Which hypervisor it is on: `proxmox`, or `xo`; null from a
         * coordinator older than Proxmox, which is Xen Orchestra. `sandbox`
         * is a place that is no hypervisor, and [provider] is its name.
         */
        val kind: String? = null,
        val provider: String? = null,
        /**
         * A `sandbox` image on one of your own machines, which makes a
         * machine from it out of a container, and then [provider] is that
         * machine's name (docs/api-engines.md, "A machine on a box of your
         * own"). Null from a coordinator older than those; a `sandbox` image
         * without a `true` here is not read at all ([vmImages]).
         */
        val own: Boolean? = null,
        /**
         * WHETHER A LASTING MACHINE CAN BE MADE FROM IT (protocol 32): its
         * machines can have nested virtualization ("yes"), cannot ("no", and
         * [nestedWhy]), or nobody could tell (null). And its disk, in GB.
         */
        val nested: String? = null,
        val nestedWhy: String? = null,
        val nestedNode: String? = null,
        val disk: Int? = null,
    ) {
        /**
         * "New machine from Fleetwright Ubuntu 24.04 on Proxmox", or "… on
         * XCP-ng", for a picker. Asked: "Is it on proxmox or on xcp where is it
         * going to go?" A Proxmox VE pool is always `fleetwright`, so its name
         * told nothing, and the kind alone is enough: "if we need sub pickers
         * from there we can do it". The coordinator says it the same way
         * (core.js, imageWhere).
         */
        val label: String get() = "New machine from $name on ${if (onProxmox) "Proxmox" else "XCP-ng"}"

        /** The first free lab of that kind, or null when none is. */
        fun freeLab(open: Boolean): VmLab? = labs?.firstOrNull { it.open == open && it.free }

        /** On Proxmox VE, where a machine is behind the cluster's firewall and a lab is a network on the cluster, not on an edge router. */
        val onProxmox: Boolean get() = kind == "proxmox"

        /** At a sandbox place, which is no hypervisor of yours: no network of yours to go on. */
        val onSandbox: Boolean get() = kind == "sandbox"

        /** On one of your own machines. Only a `true` the fleet sent makes it so. */
        val onOwnBox: Boolean get() = onSandbox && own == true

        /**
         * Where a machine from it goes, in a word, exactly as the fleet says
         * it (core.js, imageWhere): one of your own machines by its own
         * name, and the kind of hypervisor otherwise.
         */
        val whereWord: String
            get() = if (onOwnBox) provider ?: SandboxWords.OWN_UNNAMED else if (onProxmox) "Proxmox" else "XCP-ng"

        /**
         * "New machine from Linux on deb132" for an image on one of your own
         * machines in a picker; null for an image on a hypervisor, which
         * [label] says.
         */
        val sandboxLabel: String? get() = if (onOwnBox) "New machine from $name on $whereWord" else null
    }

    /**
     * A lab on the pool's edge router: open reaches the internet, closed only
     * the fleet and Claude. Free is what the box saw, never assumed.
     */
    data class VmLab(val id: String, val name: String, val open: Boolean, val free: Boolean)

    private fun labsOf(a: JSONArray?): List<VmLab>? = a?.let {
        (0 until it.length()).mapNotNull { j ->
            val l = it.optJSONObject(j) ?: return@mapNotNull null
            val id = l.optString("id").takeIf { s -> s.isNotBlank() } ?: return@mapNotNull null
            // Free only when the coordinator said so in so many words.
            VmLab(id, l.optString("name").ifBlank { id }, l.optBoolean("open", false), l.opt("free") == true)
        }
    }

    /**
     * The machine images you can start a machine from: the `vmImages` field of
     * /api/hosts, one per image, from the boxes holding a pool token you kept
     * in your vault. Empty is an answer (none of yours); an older coordinator
     * omits the field, which reads the same.
     */
    private fun networksOf(a: JSONArray?): List<VmNetwork>? = a?.let {
        (0 until it.length()).mapNotNull { j ->
            val n = it.optJSONObject(j) ?: return@mapNotNull null
            val id = n.optString("id").takeIf { s -> s.isNotBlank() } ?: return@mapNotNull null
            VmNetwork(id, n.optString("name").ifBlank { id })
        }
    }

    /**
     * One of your hypervisors, of either kind, as the boxes holding its token
     * last saw it: the `hypervisors` field of /api/hosts. A Proxmox VE
     * cluster's token lives in the vault and on boxes alone, so this is how
     * this phone knows one exists (docs/hypervisors.md, "One page").
     */
    data class Hypervisor(
        val address: String,
        /**
         * `proxmox`, or `xo` for Xen Orchestra. `sandbox` is a place that
         * is no hypervisor, and then [provider] is its name.
         */
        val kind: String,
        val boxes: List<HypervisorBox>,
        val pools: List<String>,
        val version: String?,
        /** Null is no box could tell, never "supported". */
        val supported: Boolean?,
        val fenced: Boolean?,
        val images: Int?,
        val machines: Int?,
        /** ITS OWN MACHINE (docs/proxmox.md): null is no box said, never none. */
        val holder: OwnMachine? = null,
        /** ITS EDGE ROUTER (docs/proxmox.md): null is no box said, never none. */
        val edge: EdgeRouter? = null,
        val provider: String? = null,
        /**
         * A `sandbox` place that is one of your own machines, making
         * machines out of its own containers, and then [provider] is that
         * machine's name (docs/api-engines.md, "A machine on a box of your
         * own"). Null from an older coordinator; a `sandbox` place without a
         * `true` here is not read at all ([hypervisors]).
         */
        val own: Boolean? = null,
        /**
         * ITS LASTING MACHINES (protocol 32, docs/hypervisors.md "A lasting
         * machine"). Null is no box that could say did, never none, and then
         * only [lastingWhy] is drawn; empty is none.
         */
        val lasting: List<LastingMachine>? = null,
        /** The machine to sign a `lasting` request for, null when none can be asked. */
        val lastingBy: String? = null,
        /** Why none can be made here, or null when one can ([LastingWords.why]). */
        val lastingWhy: String? = null,
        /** Whether its image's machines can nest, and where it was measured. */
        val nested: Nested? = null,
        /** Whether its token may make a disk larger than the image's; null is not said. */
        val diskResize: Boolean? = null,
    ) {
        val onProxmox: Boolean get() = kind == "proxmox"

        /**
         * Not a hypervisor of yours at all: it has images and machines, and
         * no pools, no version, no edge router and no machine of its own.
         */
        val onSandbox: Boolean get() = kind == "sandbox"

        /**
         * One of your own machines, which is a place of this kind: no key
         * was kept for it, and its operator turns it on there. Only a `true`
         * the fleet sent makes it so.
         */
        val onOwnBox: Boolean get() = onSandbox && own == true
    }

    /**
     * One lasting machine as the box managing its hypervisor last saw it.
     * Every field but the name may be null, and null is cannot tell.
     * [memory] and [disk] are bytes; [joined] is "yes", "no" (not yet, or
     * never) or "revoked".
     */
    data class LastingMachine(
        val name: String,
        val state: String? = null,
        val cpus: Int? = null,
        val memory: Double? = null,
        val disk: Double? = null,
        val network: String? = null,
        val behind: String? = null,
        val node: String? = null,
        val vmid: Int? = null,
        val madeAt: Double? = null,
        val joined: String? = null,
    )

    /** Whether a hypervisor's image's machines can nest, as measured, and where. */
    data class Nested(val state: String?, val why: String?, val node: String?, val vendor: String?)

    /** Where a lasting machine was made. */
    data class LastingPlace(val kind: String, val address: String)

    /** A box looked and saw none ([name] null), or the machine and whether it is up. */
    data class OwnMachine(val name: String?, val running: Boolean)

    /** A box looked and saw none ([there] false), or the router, whether it is up, and whether it drops. */
    /** `pair`: two of them, sharing the gateway (docs/proxmox.md, "Two of them"). */
    data class EdgeRouter(val there: Boolean, val running: Boolean, val blocks: Boolean, val pair: Boolean = false)

    /**
     * What one box holding a hypervisor last saw: null is it has not looked
     * yet, never no. [problem] is why not, in the box's words: it could not
     * reach the place, or, for one of your own machines and while
     * [reachable] is true, it has no image to offer yet.
     */
    data class HypervisorBox(val hostId: String, val reachable: Boolean?, val problem: String?)

    /**
     * Your hypervisors. Null from a coordinator too old to send the field:
     * cannot tell, not none.
     *
     * A `sandbox` place that is not one of your own machines is left out.
     * This release makes machines at no other, so the phone cannot tell what
     * one would be and draws nothing for it (C-5), as the fleet does
     * (core.js). The same for an image ([vmImages]) and a machine
     * ([vmMachines]).
     */
    suspend fun hypervisors(): Result<List<Hypervisor>?> = withContext(Dispatchers.IO) {
        runCatching {
            val list = get("/api/hosts").optJSONArray("hypervisors") ?: return@runCatching null
            val flag = { o: JSONObject, k: String -> if (o.has(k) && !o.isNull(k)) o.optBoolean(k) else null }
            val text = { o: JSONObject, k: String -> o.optString(k).takeIf { o.has(k) && !o.isNull(k) && it.isNotBlank() } }
            val count = { o: JSONObject, k: String -> if (o.has(k) && !o.isNull(k)) o.optInt(k) else null }
            (0 until list.length()).mapNotNull { i ->
                val o = list.optJSONObject(i) ?: return@mapNotNull null
                val address = o.optString("address").takeIf { it.isNotBlank() } ?: return@mapNotNull null
                val boxes = o.optJSONArray("boxes")
                val pools = o.optJSONArray("pools")
                Hypervisor(
                    address = address,
                    // One of three, and Xen Orchestra for one that did not
                    // say, as every row was before the other two.
                    kind = when (o.optString("kind")) {
                        "proxmox" -> "proxmox"
                        "sandbox" -> "sandbox"
                        else -> "xo"
                    },
                    provider = text(o, "provider"),
                    // Absent is null, and then the place is left out below.
                    own = flag(o, "own"),
                    boxes = if (boxes == null) emptyList() else (0 until boxes.length()).mapNotNull { j ->
                        val b = boxes.optJSONObject(j) ?: return@mapNotNull null
                        HypervisorBox(b.optString("hostId"), flag(b, "reachable"), text(b, "problem"))
                    },
                    pools = if (pools == null) emptyList() else (0 until pools.length()).map { pools.optString(it) },
                    version = text(o, "version"),
                    supported = flag(o, "supported"),
                    fenced = flag(o, "fenced"),
                    images = count(o, "images"),
                    machines = count(o, "machines"),
                    edge = o.opt("edge").let { e ->
                        when {
                            e == false -> EdgeRouter(false, false, false)
                            e is JSONObject -> EdgeRouter(true, e.optBoolean("running", false), e.optBoolean("blocks", false), e.optBoolean("pair", false))
                            else -> null
                        }
                    },
                    holder = o.opt("holder").let { h ->
                        when {
                            h == false -> OwnMachine(null, false)
                            h is JSONObject && h.optString("name").isNotBlank() -> OwnMachine(h.optString("name"), h.optBoolean("running", false))
                            else -> null
                        }
                    },
                    // A LASTING MACHINE (protocol 32): absent is null, never none.
                    lasting = o.optJSONArray("lasting")?.let { a ->
                        (0 until a.length()).mapNotNull { j ->
                            val m = a.optJSONObject(j) ?: return@mapNotNull null
                            val name = text(m, "name") ?: return@mapNotNull null
                            val number = { k: String -> if (m.has(k) && !m.isNull(k)) m.optDouble(k).takeIf { !it.isNaN() } else null }
                            LastingMachine(
                                name = name,
                                state = text(m, "state"),
                                cpus = count(m, "cpus"),
                                memory = number("memory"),
                                disk = number("disk"),
                                network = text(m, "network"),
                                behind = text(m, "behind"),
                                node = text(m, "node"),
                                vmid = count(m, "vmid"),
                                madeAt = number("madeAt"),
                                joined = text(m, "joined"),
                            )
                        }
                    },
                    lastingBy = text(o, "lastingBy"),
                    lastingWhy = text(o, "lastingWhy"),
                    nested = o.optJSONObject("nested")?.let { n -> Nested(text(n, "state"), text(n, "why"), text(n, "node"), text(n, "vendor")) },
                    diskResize = flag(o, "diskResize"),
                )
            }.filter { !it.onSandbox || it.onOwnBox }
        }
    }

    suspend fun vmImages(): Result<List<VmImage>> = withContext(Dispatchers.IO) {
        runCatching {
            val list = get("/api/hosts").optJSONArray("vmImages") ?: return@runCatching emptyList()
            (0 until list.length()).mapNotNull { i ->
                val o = list.optJSONObject(i) ?: return@mapNotNull null
                val template = o.optString("template").takeIf { it.isNotBlank() } ?: return@mapNotNull null
                val hosts = o.optJSONArray("hosts")
                val kind = o.optString("kind").takeIf { it.isNotBlank() && it != "null" }
                // AN IMAGE ON ONE OF YOUR OWN MACHINES IS OFFERED WITH NO
                // NETWORK, GROUP OR LAB, whatever was sent: a container there
                // is on that machine's network, and a network, a group and a
                // lab need a hypervisor, so there is no such choice to draw
                // for it (C-2).
                val boxed = kind == "sandbox"
                VmImage(
                    template = template,
                    name = o.optString("name").ifBlank { "Machine image" },
                    pool = o.optString("pool").takeIf { it.isNotBlank() && it != "null" },
                    poolName = o.optString("poolName").takeIf { it.isNotBlank() && it != "null" },
                    address = o.optString("address"),
                    hosts = if (hosts == null) emptyList() else (0 until hosts.length()).map { hosts.optString(it) },
                    networks = if (boxed) null else networksOf(o.optJSONArray("networks")),
                    groups = if (boxed) null else networksOf(o.optJSONArray("groups")),
                    labs = if (boxed) null else labsOf(o.optJSONArray("labs")),
                    kind = kind,
                    provider = o.optString("provider").takeIf { it.isNotBlank() && it != "null" },
                    // Absent is null, and then the image is left out below.
                    own = if (o.has("own") && !o.isNull("own")) o.optBoolean("own") else null,
                    nested = o.optString("nested").takeIf { it == "yes" || it == "no" },
                    nestedWhy = o.optString("nestedWhy").takeIf { it.isNotBlank() && it != "null" },
                    nestedNode = o.optString("nestedNode").takeIf { it.isNotBlank() && it != "null" },
                    disk = if (o.has("disk") && !o.isNull("disk")) o.optInt("disk").takeIf { it > 0 } else null,
                )
            }.filter { !it.onSandbox || it.onOwnBox }
        }
    }

    /** A network of your pool a new machine can go on. */
    data class VmNetwork(val id: String, val name: String)

    /**
     * A machine made on one of your pools, as the box holding the pool last
     * saw it (docs/hypervisors.md, "Working a machine"). Every field but the
     * name may be null, and null is CANNOT TELL: Xen Orchestra had not said,
     * or the box had not looked since.
     */
    data class VmMachine(
        val name: String,
        /** Its id in Xen Orchestra, for the console link. */
        val vm: String?,
        /** Xen Orchestra's power state: Running, Halted, Suspended, Paused. */
        val state: String?,
        val ip: String?,
        /** When it is removed, ms since the epoch. */
        val until: Long?,
        val madeAt: Long?,
        val cpus: Int?,
        /** Bytes. */
        val memory: Long?,
        val image: String?,
        val network: String?,
        /** What it sent and received, as the hypervisor counted it; null is cannot tell, and a stopped machine has none. */
        val net: Traffic?,
        /** The Xen Orchestra it is on. */
        val address: String,
        /** Kept ready, and not yet taken by a session. */
        val standby: Boolean = false,
        /** The group network it is also on, by name, and its address there; null when in none, or from an older coordinator. */
        val group: String? = null,
        val groupIp: String? = null,
        /** The lab it is in, and whether that lab is open; null when in none, or from an older coordinator. */
        val lab: InLab? = null,
        /** `proxmox`, or `xo` for Xen Orchestra; null from a coordinator older than Proxmox VE, which is Xen Orchestra. */
        val kind: String? = null,
        /** On Proxmox VE, the node and number its own console is opened by. */
        val node: String? = null,
        val vmid: Int? = null,
        /** For a machine at a place that is no hypervisor (`kind` is `sandbox`), that place's name. */
        val provider: String? = null,
        /**
         * A `sandbox` machine that is a container on one of your own
         * machines, and then [provider] is that machine's name. Null from an
         * older coordinator; a `sandbox` machine without a `true` here is
         * not read at all ([vmMachines]).
         */
        val own: Boolean? = null,
    ) {
        data class InLab(val name: String, val open: Boolean)

        val onProxmox: Boolean get() = kind == "proxmox"

        /**
         * At a sandbox place, which is no hypervisor of yours: it has a
         * state and a timer, and no console, address, restart or size.
         */
        val onSandbox: Boolean get() = kind == "sandbox"

        /**
         * A container on one of your own machines (docs/api-engines.md, "A
         * machine on a box of your own"): the short page, in its own words.
         * Only a `true` the fleet sent makes it so.
         */
        val onOwnBox: Boolean get() = onSandbox && own == true

        /** Which of your own machines a container is on, by the name the fleet sent. */
        val providerName: String get() = provider ?: SandboxWords.OWN_UNNAMED

        /** The hypervisor's own name for itself, which is where its console opens and where you sign in. */
        val hypervisorName: String get() = if (onProxmox) "Proxmox VE" else "Xen Orchestra"

        /**
         * Bytes a second through the machine's network interfaces, one point
         * an interval, oldest first, as Xen Orchestra's `vm.stats` counted
         * them. A null point is a sample nobody counted, never a zero.
         */
        data class Traffic(
            /** Seconds between points. */
            val interval: Double,
            /** When the newest point was counted, ms since the epoch. */
            val end: Long,
            val rx: List<Double?>,
            val tx: List<Double?>,
        ) {
            /** The whole span the points cover, in minutes. */
            val minutes: Int get() = Math.round(rx.size * interval / 60).toInt()
            /** Bytes over the span: each counted point times its interval. */
            val received: Double get() = rx.filterNotNull().sum() * interval
            val sent: Double get() = tx.filterNotNull().sum() * interval
            /** Points neither side counted. */
            val gaps: Int get() = rx.zip(tx).count { (r, t) -> r == null && t == null }
        }

        /**
         * The console in Xen Orchestra's own web UI, which signs you in there,
         * so it needs no token on this phone: what the machine's page offers
         * where this phone does not hold the pool's token. Where it does, the
         * page opens the console in the app (ConsolePage).
         */
        val consoleUrl: String?
            get() = when {
                address.isBlank() -> null
                // ON PROXMOX VE its own noVNC console, by node and number: Xen
                // Orchestra's path on a Proxmox VE address opened no machine.
                onProxmox -> if (node == null || vmid == null) null else
                    "https://$address/?console=kvm&novnc=1&vmid=$vmid&node=${java.net.URLEncoder.encode(node, "UTF-8")}"
                vm == null -> null
                else -> "https://$address/#/vms/$vm/console"
            }

        /** `ssh fleetwright@192.168.1.40`, or null without an address. */
        val sshCommand: String? get() = ip?.let { "ssh fleetwright@$it" }

        companion object {
            /** The longest a machine lives, from when it was made (xo-pools.js). */
            const val MAX_MINUTES = 350
        }
    }

    /** A machine's `net`, or null for anything that is not a whole one: the same rule the coordinator keeps. */
    private fun traffic(o: JSONObject): VmMachine.Traffic? {
        val interval = o.optDouble("interval").takeIf { it > 0 } ?: return null
        val end = o.optDouble("end").takeIf { it > 0 }?.toLong() ?: return null
        fun points(k: String): List<Double?>? {
            val a = o.optJSONArray(k) ?: return null
            return (0 until a.length()).map { i -> if (a.isNull(i)) null else a.optDouble(i).takeIf { !it.isNaN() && it >= 0 } }
        }
        val rx = points("rx") ?: return null
        val tx = points("tx") ?: return null
        return if (rx.size == tx.size) VmMachine.Traffic(interval, end, rx, tx) else null
    }

    /**
     * The machines on your pools: the `vmMachines` field of /api/hosts.
     * Empty is an answer (none); an older coordinator omits the field.
     */
    /**
     * One pool's edge routers, as the machine reading them last did
     * (src/fleet/host/edge-watch.js). Every flag is true, false or null, and
     * null is cannot tell.
     */
    data class VmEdges(val address: String, val hostId: String, val at: Long, val listening: Boolean?, val routers: List<Router>, val events: List<Event>) {
        data class Router(
            val name: String,
            val address: String?,
            val reached: Boolean?,
            /** master, backup or init on the uplink's shared address; null for one router alone. */
            val role: String?,
            val dns: Boolean?,
            val gateway: Boolean?,
            val leases: Int?,
            /** Measured by a router built to (edge-router.js, MEASURED): its way out's latency (ms) and loss (percent), the names answered and refused since `since`, and the names refused most. Null before that, and null is cannot tell. */
            val delay: Double?,
            val loss: Double?,
            val answered: Int?,
            val blocked: Int?,
            val since: Long?,
            val topBlocked: List<Pair<String, Int>>?,
            val heardAt: Long?,
            val problem: String?,
            /** Bytes of memory the hypervisor gives it, and the bytes the machine reading it would build it with (EDGE.memory in edge-router.js). Null is not read, or a machine from before it said either, and null is cannot tell. */
            val memory: Long? = null,
            val needs: Long? = null,
        ) {
            /**
             * IT HAS LESS MEMORY THAN IT NEEDS, which it crashes with: the
             * one thing its page offers a fix for. Only when both numbers
             * were read. Either one missing is cannot tell, which is never
             * short and never fine (C-5), so nothing is drawn for it. Same
             * as iOS (Fleet.VMEdges.Router.short).
             */
            val short: Boolean get() = memory != null && needs != null && memory < needs
        }
        data class Event(val at: Long, val router: String, val kind: String, val text: String)
    }

    /**
     * How your pools' edge routers are: the `vmEdges` field of /api/hosts.
     * Empty is an answer (no machine reads any of them); null is a
     * coordinator from before it, which can tell nothing.
     */
    suspend fun vmEdges(): Result<List<VmEdges>?> = withContext(Dispatchers.IO) {
        runCatching {
            val list = get("/api/hosts").optJSONArray("vmEdges") ?: return@runCatching null
            fun JSONObject.str(k: String) = optString(k).takeIf { has(k) && !isNull(k) && it.isNotBlank() }
            fun JSONObject.flag(k: String) = if (has(k) && !isNull(k)) optBoolean(k) else null
            fun JSONObject.num(k: String) = if (has(k) && !isNull(k)) optDouble(k).takeIf { !it.isNaN() } else null
            (0 until list.length()).mapNotNull { i ->
                val o = list.optJSONObject(i) ?: return@mapNotNull null
                val routers = o.optJSONArray("routers")?.let { a ->
                    (0 until a.length()).mapNotNull { j ->
                        val r = a.optJSONObject(j) ?: return@mapNotNull null
                        VmEdges.Router(
                            name = r.str("name") ?: return@mapNotNull null,
                            address = r.str("address"),
                            reached = r.flag("reached"),
                            role = r.str("role"),
                            dns = r.flag("dns"),
                            gateway = r.flag("gateway"),
                            leases = r.num("leases")?.toInt(),
                            delay = r.num("delay"),
                            loss = r.num("loss"),
                            answered = r.num("answered")?.toInt(),
                            blocked = r.num("blocked")?.toInt(),
                            since = r.num("since")?.toLong(),
                            topBlocked = r.optJSONArray("topBlocked")?.let { t ->
                                (0 until t.length()).mapNotNull { k ->
                                    val n = t.optJSONObject(k) ?: return@mapNotNull null
                                    val name = n.str("name") ?: return@mapNotNull null
                                    name to (n.num("count")?.toInt() ?: return@mapNotNull null)
                                }
                            },
                            heardAt = r.num("heardAt")?.toLong(),
                            problem = r.str("problem"),
                            memory = r.num("memory")?.toLong(),
                            needs = r.num("needs")?.toLong(),
                        )
                    }
                } ?: emptyList()
                val events = o.optJSONArray("events")?.let { a ->
                    (0 until a.length()).mapNotNull { j ->
                        val e = a.optJSONObject(j) ?: return@mapNotNull null
                        VmEdges.Event(e.num("at")?.toLong() ?: return@mapNotNull null, e.str("router") ?: return@mapNotNull null, e.str("kind") ?: "system", e.str("text") ?: return@mapNotNull null)
                    }
                } ?: emptyList()
                VmEdges(o.str("address") ?: return@mapNotNull null, o.str("hostId") ?: "", o.num("at")?.toLong() ?: return@mapNotNull null, o.flag("listening"), routers, events)
            }
        }
    }

    suspend fun vmMachines(): Result<List<VmMachine>> = withContext(Dispatchers.IO) {
        runCatching {
            val list = get("/api/hosts").optJSONArray("vmMachines") ?: return@runCatching emptyList()
            fun JSONObject.str(k: String) = optString(k).takeIf { has(k) && !isNull(k) && it.isNotBlank() }
            fun JSONObject.num(k: String) = if (has(k) && !isNull(k)) optDouble(k).takeIf { !it.isNaN() } else null
            (0 until list.length()).mapNotNull { i ->
                val o = list.optJSONObject(i) ?: return@mapNotNull null
                VmMachine(
                    name = o.str("name") ?: return@mapNotNull null,
                    vm = o.str("vm"),
                    state = o.str("state"),
                    ip = o.str("ip"),
                    until = o.num("until")?.toLong(),
                    madeAt = o.num("madeAt")?.toLong(),
                    cpus = o.num("cpus")?.toInt(),
                    memory = o.num("memory")?.toLong(),
                    image = o.str("image"),
                    network = o.str("network"),
                    net = o.optJSONObject("net")?.let { traffic(it) },
                    address = o.optString("address"),
                    standby = o.optBoolean("standby", false),
                    group = o.str("group"),
                    groupIp = o.str("groupIp"),
                    lab = o.optJSONObject("lab")?.let { l ->
                        val name = l.optString("name").takeIf { it.isNotBlank() }
                        if (name == null || !l.has("open")) null else VmMachine.InLab(name, l.optBoolean("open", false))
                    },
                    kind = o.str("kind"),
                    node = o.str("node"),
                    vmid = o.num("vmid")?.toInt(),
                    provider = o.str("provider"),
                    // Absent is null, and then the machine is left out below.
                    own = if (o.has("own") && !o.isNull("own")) o.optBoolean("own") else null,
                )
            }.filter { !it.onSandbox || it.onOwnBox }
        }
    }

    /**
     * What you keep ready on your hypervisor (docs/hypervisors.md, "Machines
     * kept ready"): an image, how many, its network, and how many are ready
     * now and being made.
     */
    data class VmStandby(
        val template: String,
        val count: Int,
        val network: String?,
        val ready: Int,
        val starting: Int,
        /** When the oldest one being made was asked for, epoch ms; null when none is, and from an older coordinator. */
        val since: Long? = null,
        /** Why the last one did not come, kept until one does. */
        val failed: Failure? = null,
    ) {
        /**
         * [code] is which way it failed (vm-standby.js): `not_joined`,
         * `refused` or `unreachable`, worded by [ReasonWords.standby] with
         * [text] under Details. Null from an older coordinator shows the text.
         */
        data class Failure(val at: Long, val text: String, val code: String? = null) {
            /** The line's word, or the sentence where there is none. */
            val word: String get() = ReasonWords.standby(code) ?: text
        }
    }

    /**
     * The pools' own machines waiting on you: the names the fleet holds for
     * the ones your policy jobs made, each with the requests made under it
     * (HolderJoin). An older coordinator has no such route; that is none.
     */
    internal suspend fun holders(): Result<List<HolderJoin.Waiting>> = withContext(Dispatchers.IO) {
        runCatching {
            // A FAILED REQUEST IS NOT NOBODY WAITING: it fails, and Machines keeps what it had.
            val list = get("/api/holders").optJSONArray("holders") ?: JSONArray()
            (0 until list.length()).mapNotNull { i -> list.optJSONObject(i)?.let(HolderJoin::waitingFrom) }
        }
    }

    /**
     * A PIN AND A NAME for a Proxmox VE cluster's own machine this phone's own
     * setup of the node is about to make, reserved for [address], the one its
     * line will carry (docs/proxmox.md, "A machine of its own").
     */
    suspend fun holderPin(address: String): Result<Pair<String, String>> = withContext(Dispatchers.IO) {
        runCatching {
            val json = post("/api/holders", JSONObject().put("address", address))
            val pin = json.optString("pin", "")
            val hostId = json.optString("hostId", "")
            if (!json.optBoolean("ok", false) || pin.isEmpty() || hostId.isEmpty()) {
                throw IllegalStateException(json.optString("text", "").ifBlank { "Your fleet gave no pin for the cluster’s own machine. Update it, or set the cluster up without one." })
            }
            pin to hostId
        }
    }

    /** Let one in, by the key of the request this phone checked. Holding its pool is the vault's, next. */
    suspend fun approveHolder(hostId: String, key: String): Result<Reply> = withContext(Dispatchers.IO) {
        runCatching {
            val json = post("/api/holders/${URLEncoder.encode(hostId, "UTF-8")}/approve", JSONObject().put("key", key))
            Reply(ok = json.optBoolean("ok", false), text = json.optString("text", ""), sessions = emptyList())
        }
    }

    /** Not this request. The name stays held for the right one. */
    suspend fun declineHolder(hostId: String, key: String): Result<Reply> = withContext(Dispatchers.IO) {
        runCatching {
            val json = post("/api/holders/${URLEncoder.encode(hostId, "UTF-8")}/decline", JSONObject().put("key", key))
            Reply(ok = json.optBoolean("ok", false), text = json.optString("text", ""), sessions = emptyList())
        }
    }

    /**
     * What you keep ready: the `vmStandby` field of /api/hosts. Null is
     * keeping none, and so is an older coordinator, which omits it.
     */
    suspend fun vmStandby(): Result<VmStandby?> = withContext(Dispatchers.IO) {
        runCatching {
            readVmStandby()
        }.onSuccess { renewKeepReady(it) }
    }

    /**
     * What keeping machines ready needs this phone to have signed: ending
     * machines, always, and making them from [template] when there is one.
     */
    fun keepReadyDelegations(template: String?, fleet: String?): List<JSONObject> {
        val signing = DeviceSigning(settings, fleet)
        val month = 30L * 24 * 3600 * 1000
        return listOfNotNull(
            signing.delegation(listOf("vmctl"), listOf("*"), mapOf("action" to "stop"), month),
            template?.let { signing.delegation(listOf("provision"), listOf("*"), mapOf("platform" to "vm", "template" to it), month) },
        )
    }

    /**
     * Signed again once a day while machines are kept ready, so the month a
     * delegation runs never ends under somebody who still wants them. The
     * coordinator keeps the newest of two that cover the same thing.
     */
    private suspend fun renewKeepReady(standby: VmStandby?) {
        if (standby == null || standby.count <= 0 || standby.template.isBlank()) return
        val now = System.currentTimeMillis()
        if (now - settings.keepReadyRenewedAt < 24 * 3600 * 1000L) return
        var sent = false
        for (signedFor in signingFleets(listOf("*"))) {
            for (d in keepReadyDelegations(standby.template, signedFor)) {
                if (runCatching { post("/api/delegations", JSONObject().put("delegation", d)) }.isSuccess) sent = true
            }
        }
        if (sent) settings.keepReadyRenewedAt = now
    }

    private fun readVmStandby(): VmStandby? {
        val o = get("/api/hosts").optJSONObject("vmStandby") ?: return null
        return VmStandby(
            template = o.optString("template"),
            count = o.optInt("count", 0),
            network = o.optString("network").takeIf { o.has("network") && !o.isNull("network") && it.isNotBlank() },
            ready = o.optInt("ready", 0),
            starting = o.optInt("starting", 0),
            since = o.optLong("since", 0L).takeIf { it > 0 },
            failed = o.optJSONObject("failed")?.let { f ->
                f.optString("text").takeIf { it.isNotBlank() }?.let {
                    VmStandby.Failure(
                        at = f.optLong("at", 0L),
                        text = it,
                        code = f.optString("code").takeIf { c -> c.isNotBlank() && c != "null" },
                    )
                }
            },
        )
    }

    /**
     * Keep [count] machines from [template] ready on [network] (null is behind
     * the edge router), or none with 0. The fleet ends the ones no longer wanted.
     */
    suspend fun setVmStandby(template: String?, count: Int, network: String?): Result<Reply> = withContext(Dispatchers.IO) {
        runCatching {
            val body = JSONObject().put("count", count).put("network", network ?: JSONObject.NULL)
            if (template != null) body.put("template", template)
            // The fleet makes and ends those machines with nobody holding the
            // phone, so this phone delegates that, for a month (keepReadyDelegations).
            val forms = signingFleets(listOf("*"))
            val delegations = keepReadyDelegations(if (count > 0) template else null, forms.first())
            // THE OTHER WAY, AFTER THE ONES ASKED FOR (keepAskedFirst), and both
            // kept before the setting, which makes the first machine at once:
            // the request below keeps the first ones again, which changes nothing.
            val beside = forms.drop(1).flatMap { keepReadyDelegations(if (count > 0) template else null, it) }
            if (beside.isNotEmpty()) keepAskedFirst(delegations, beside) { keepGrant(it) }
            if (delegations.isNotEmpty()) body.put("delegations", JSONArray(delegations))
            val json = send("PUT", "/api/vm-standby", body)
            Reply(ok = json.optBoolean("ok", false), text = json.optString("text", ""), sessions = emptyList())
        }
    }

    /**
     * Work a machine on your pool: `reboot`, `extend` by [minutes], `resize`
     * to [cpus] and [memoryGib], or `stop`, which removes it.
     *
     * NEVER HELD on this phone: a restart or an end replayed hours later, when
     * the fleet answers again, is not what anybody asked for. The key is what
     * keeps it out of the outbox.
     */
    suspend fun vmctl(name: String, action: String, minutes: Int? = null, cpus: Int? = null, memoryGib: Int? = null): Reply =
        intent(
            "vmctl",
            mapOf("name" to name, "action" to action),
            numeric = listOfNotNull(minutes?.let { "minutes" to it }, cpus?.let { "cpus" to it }, memoryGib?.let { "memory" to it }).toMap(),
            idempotencyKey = "app-" + java.util.UUID.randomUUID().toString(),
        )

    /**
     * Ask one machine about an engine's sign-in for a member
     * (`enginesignin`, docs/engines.md, "Signing in on the machine"):
     * [action] is `start`, `status`, `cancel` or `signout`, and [engine] is
     * `codex` or `opencode`, which is the GitHub Copilot sign-in.
     *
     * [reply] IS ALWAYS SENT: the public half of a key made for this one
     * request ([Seal.newKey]), so the machine seals the page, the code and
     * who is signed in to it and the fleet between carries what it cannot
     * read. It is a parameter, so it is in what this phone signs, and the
     * fleet cannot put a key of its own in its place. [id] is the caller's,
     * because the machine signs its answer over it and the caller checks
     * that ([EngineSignin.verified]).
     *
     * NEVER HELD, as a setup-token's code is not: an id is given, which
     * keeps a send that could not reach the fleet out of the outbox, and a
     * sign-in asked for an hour ago is not one anybody is waiting on.
     *
     * AN EMPTY [member] IS THE PERSON'S OWN (protocol 25): the engine is
     * signed in for whoever signs this, and no `member` is sent at all,
     * because an empty one is not an id and your fleet refuses it. The
     * machine signs its answer over an empty member, which is what the
     * caller checks it against.
     */
    suspend fun engineSignIn(member: String, engine: String, action: String, host: String, reply: String, id: String): Reply =
        if (member.isEmpty()) {
            intent("enginesignin", mapOf("engine" to engine, "action" to action, "reply" to reply), host = host, idempotencyKey = id)
        } else {
            intent(
                "enginesignin",
                mapOf("member" to member, "engine" to engine, "action" to action, "reply" to reply),
                host = host,
                idempotencyKey = id,
            )
        }

    /**
     * What a machine has turned off of what its image runs, and with [engines]
     * or [providers], change it (`boxengines`, protocol 25,
     * docs/engines.md). Each is the whole comma list turned OFF, "" for none,
     * so a second phone's change is replaced and never half merged. Bare is
     * a question, as [sandbox] is. Only the machine's admins may change it,
     * and the page offers the switch to nobody else.
     */
    suspend fun boxEngines(host: String, engines: String? = null, providers: String? = null): Reply =
        intent(
            "boxengines",
            buildMap {
                if (engines != null) put("engines", engines)
                if (providers != null) put("providers", providers)
            },
            host = host,
        )

    /**
     * What sessions started by sessions run on when they land on that
     * machine (`boxengines` with `spawnEngines`, protocol 26): an engines
     * line, or "" to leave it to the fleet's setting. Sent alone: a list left
     * out of `boxengines` is left as it was. Its admins' alone, as the page
     * draws the field.
     */
    suspend fun boxEngines(host: String, spawnEngines: String): Reply =
        intent("boxengines", mapOf("spawnEngines" to spawnEngines), host = host)

    /**
     * A pool's page, read by one of your machines that holds its token, for
     * this phone away from the pool's network: sealed to [reply], a key made
     * for this one look (PoolWatch). Never held: an old page is no page.
     */
    suspend fun xolook(address: String, reply: String): Reply =
        intent("xolook", mapOf("address" to address, "reply" to reply), idempotencyKey = "app-" + java.util.UUID.randomUUID().toString())

    /** One of the pool page's actions, done by that machine: [method] and the JSON of what the page would have sent. Never held, like [vmctl]. */
    suspend fun xoact(address: String, method: String, args: String): Reply =
        intent("xoact", mapOf("address" to address, "method" to method, "args" to args), idempotencyKey = "app-" + java.util.UUID.randomUUID().toString())

    /**
     * Whether the person this credential belongs to is the fleet's admin.
     *
     * The same flag the coordinator's destructive-route guard reads, so a row
     * drawn from it cannot disagree with the refusal. A failure (an older
     * coordinator that does not serve it) is CANNOT TELL, not "no".
     */
    suspend fun me(): Result<Boolean> = withContext(Dispatchers.IO) {
        // A reply without the field is an older coordinator's "no such route",
        // which is not an answer about this person.
        runCatching {
            val reply = get("/api/me")
            // WHICH FLEET THIS IS (protocol 27), `fleet: { id, slug, origin }`,
            // for what this phone signs (SigningFleet), before the admin
            // answer is checked, and kept as none when absent: a coordinator
            // with one fleet, or an older one.
            SigningFleet.heardFleet(settings.coordinatorUrl, reply.optJSONObject("fleet")?.optString("id")?.takeIf { it.isNotBlank() && it != "null" })
            check(reply.has("admin")) { "This fleet does not say who is an admin." }
            reply.optBoolean("admin", false)
        }
    }

    /**
     * WHETHER THIS FLEET MOVED, from `GET /api/me` on its old address (`moved`,
     * docs/tenancy.md "Moving to fltwrt.com"), and the fleet's id to check it
     * against. No offer: nothing said, which is every fleet that did not move
     * and every reply from the new address. A `moved` that is not in its shape
     * is an offer no check passes, so it is said as unknown ([Moving.follow]).
     */
    suspend fun movedOffer(): Result<Moving.Asked> = withContext(Dispatchers.IO) {
        runCatching {
            val reply = get("/api/me")
            val fleetId = reply.optJSONObject("fleet")?.opt("id") as? String
            val moved = reply.optJSONObject("moved")
            val offer = moved?.let { Moving.Offer(it.optJSONObject("move") ?: JSONObject(), it.opt("signature") as? String ?: "") }
            Moving.Asked(offer, fleetId)
        }
    }

    /**
     * What still uses the fleet's old address, for its admin (`GET
     * /api/moving`). The status beside the body: a coordinator from before
     * the route answers 404, which is no move to show ([Moving.loaded]).
     */
    suspend fun moving(): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("GET", "/api/moving", null) }
    }

    /**
     * Ask one machine to follow the fleet to its new address (protocol 28).
     * Signed by this phone, which says only that it asked: the coordinator
     * writes the move the minter signed, and the machine checks it.
     */
    suspend fun relocate(host: String): Reply = intent("relocate", host = host)

    /**
     * A COPY OF THIS WHOLE FLEET, for its admin (`GET /api/tenant/export`,
     * tenant-export.js). The status and the body as they came: the phone keeps
     * the body unchanged, and a 403 is an answer about this person, not a
     * failure to reach anybody. [FleetExport] reads them.
     */
    suspend fun tenantExport(): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("GET", "/api/tenant/export", null) }
    }

    // A FLEET OF ITS OWN, AS ITS ADMINS LOOK AFTER IT (protocol 29). Each with
    // the status beside the body, as moving and tenantExport are: a coordinator
    // from before the route answers 404, and a refusal carries its own
    // sentence, and neither is the answer itself. What each reply means is
    // OperatorAccess's to say (OperatorAccess.kt).

    /**
     * WHETHER THE OPERATOR MAY LOOK AT THIS FLEET (`GET /api/operator`), for
     * any member: `applies` false where there is no operator at all.
     */
    suspend fun operatorAccess(): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("GET", "/api/operator", null) }
    }

    /** Turn operator access on with a grant this phone signed ([OperatorAccess.signed]). */
    suspend fun grantOperator(signed: JSONObject): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("POST", "/api/operator", signed) }
    }

    /** Turn operator access off now. */
    suspend fun revokeOperator(): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("DELETE", "/api/operator", null) }
    }

    /** What the operator did here, newest first, for an admin: fifty rows, or the fifty before row [before]. */
    suspend fun operatorAudit(before: Long? = null): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("GET", "/api/operator/audit?limit=50" + (before?.let { "&before=$it" } ?: ""), null) }
    }

    /**
     * WHETHER THIS FLEET IS BEING DELETED (`GET /api/tenant/deletion`), for any
     * member; an admin confirms with POST and cancels with DELETE.
     */
    suspend fun deletion(): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("GET", "/api/tenant/deletion", null) }
    }

    suspend fun confirmDeletion(): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("POST", "/api/tenant/deletion", JSONObject()) }
    }

    suspend fun cancelDeletion(): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("DELETE", "/api/tenant/deletion", null) }
    }

    /** An admin asking the operator to delete this fleet, and withdrawing it. */
    suspend fun askDeletion(): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("POST", "/api/tenant/delete-request", JSONObject()) }
    }

    suspend fun withdrawDeletionAsk(): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("DELETE", "/api/tenant/delete-request", null) }
    }

    /**
     * THE GITHUB ORGANIZATIONS THIS FLEET'S RUNNERS ARE GIVEN TOKENS FOR
     * (`GET /api/github/orgs`), for an admin.
     */
    suspend fun githubOrgs(): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("GET", "/api/github/orgs", null) }
    }

    /**
     * Add one, with a GitHub sign-in made for this add alone, sealed to the
     * minter's key with this fleet's id inside ([Seal.ORG_PROOF_AAD]): the
     * coordinator relays it unopened, and the minter exchanges the code,
     * checks the account is an owner of the organization and that the app is
     * installed there, revokes the token and keeps the organization.
     */
    suspend fun addGitHubOrg(sealed: JSONObject): Result<Pair<Int, String>> =
        withContext(Dispatchers.IO) {
            runCatching { exchange("POST", "/api/github/orgs", JSONObject().put("sealed", sealed)) }
        }

    suspend fun removeGitHubOrg(org: String): Result<Pair<Int, String>> = withContext(Dispatchers.IO) {
        runCatching { exchange("DELETE", "/api/github/orgs/" + URLEncoder.encode(org, "UTF-8"), null) }
    }

    /**
     * THE FLEET'S ID as `/api/me` says it, asked when it has not said in the
     * last ten minutes (SigningFleet). Null from a fleet that names none, and
     * from a read that failed: nothing is made for a fleet then (C-5).
     *
     * A FAILED READ IS NOT "NO FLEET". It records nothing, and a fleet not
     * known, or known as none, is asked again: a vault request sealed with no
     * fleet is refused by a fleet of its own as if the app were old.
     */
    suspend fun fleetId(): String? {
        val here = settings.coordinatorUrl
        if (!SigningFleet.knowsFleet(here) || SigningFleet.fleet(here) == null) me()
        return SigningFleet.fleet(here)
    }

    /**
     * The fleet's id, or why it could not be read: the network's own words
     * when /api/me did not come back, and null for both when it said no fleet.
     */
    suspend fun fleetIdOrWhy(): Pair<String?, String?> {
        val here = settings.coordinatorUrl
        SigningFleet.fleet(here)?.takeIf { SigningFleet.knowsFleet(here) }?.let { return it to null }
        // A reply that named the fleet and then failed a later check still
        // named it: what was heard wins over the failure.
        val failed = me().exceptionOrNull()
        if (SigningFleet.knowsFleet(here) || failed == null) return SigningFleet.fleet(here) to null
        return null to (failed.message?.takeIf { it.isNotBlank() } ?: failed.javaClass.simpleName)
    }

    /**
     * Whether this coordinator said, in /api/me, that it names no fleet: a
     * coordinator that holds one fleet, or one from before fleets. A read that
     * failed is not that.
     */
    suspend fun saysNoFleet(): Boolean {
        val here = settings.coordinatorUrl
        if (!SigningFleet.knowsFleet(here)) me()
        return SigningFleet.knowsFleet(here) && SigningFleet.fleet(here) == null
    }

    /** The machines in this fleet, with their key fingerprints. */
    suspend fun enrolledHosts(): List<Host> = withContext(Dispatchers.IO) {
        runCatching {
            val json = get("/api/hosts/enrolled")
            val array = json.optJSONArray("hosts") ?: return@runCatching emptyList<Host>()
            (0 until array.length()).mapNotNull { i ->
                val o = array.optJSONObject(i) ?: return@mapNotNull null
                Host(
                    hostId = o.optString("hostId"),
                    fingerprint = o.optString("fingerprint"),
                    revoked = o.optLong("revokedAt", 0L) > 0L,
                    lastSeenAt = o.optLong("lastSeenAt", 0L).takeIf { it > 0L },
                    publicJwk = o.optJSONObject("publicJwk"),
                    ephemeral = o.optBoolean("ephemeral", false),
                    owner = o.optString("owner").takeIf { it.isNotBlank() && it != "null" },
                )
            }
        }.getOrDefault(emptyList())
    }

    /**
     * Mint a six-digit pin for a machine to join with.
     *
     * This is how a host gets in now: no shared token to copy onto every box,
     * one pin, ten minutes, single use.
     *
     * @param ephemeral admits a host that is EXPECTED to vanish — a CI runner.
     *   Decided here, when the pin is minted, rather than claimed by the host:
     *   a machine that could declare itself temporary is a machine that could
     *   decline to be cleaned up. See docs/ephemeral-hosts.md.
     * @param hostId BINDS the pin to one machine's name, which is what
     *   readmitting or re-keying an existing host requires. An unbound pin is
     *   handed out to ADD a box and must not be spendable on taking over one
     *   that already exists, so the coordinator refuses both cases unless the
     *   pin names the host.
     * @param readmit additionally permits bringing back a host that was
     *   revoked, so undoing a removal is a decision somebody makes rather than
     *   a side effect of holding a pin.
     * @param runAs the local account a NEW machine runs as, named under Add a
     *   machine. The coordinator stores it with the pin and its install line
     *   carries it as FLEETWRIGHT_USER; the installer checks it again on the
     *   machine, which is the only check that knows whether the account
     *   exists. Trimmed here, and left out of the request when blank, because
     *   blank means what it always did: whoever runs the line.
     */
    suspend fun mintHostPin(
        ephemeral: Boolean = false,
        hostId: String? = null,
        readmit: Boolean = false,
        runAs: String? = null,
    ): MintedPin = withContext(Dispatchers.IO) {
        val body = JSONObject().put("kind", "host").put("ephemeral", ephemeral)
        // OMITTED WHEN ABSENT rather than sent as null: a null hostId binds the
        // pin to nothing and reads, on the wire, as somebody having meant to.
        if (!hostId.isNullOrBlank()) body.put("hostId", hostId).put("readmit", readmit)
        // The same for the account: an empty one sent is an account somebody
        // meant, which the coordinator would then have to read as none.
        if (!runAs.isNullOrBlank()) body.put("runAs", runAs.trim())
        val sent = if (runAs.isNullOrBlank()) null else runAs.trim()
        val json = post("/api/enroll", body)
        val code = json.optString("code").ifBlank {
            throw IllegalStateException(json.optString("text").ifBlank { "Could not mint a pin." })
        }
        // `isNull` first: org.json's optString renders a JSON null as the
        // string "null", which would be shown as a command to paste.
        val install = if (json.isNull("install")) null else json.optString("install").ifBlank { null }
        // AN OLDER COORDINATOR IS TOLD BY ITS ECHO. A new one always answers
        // `runAs` (null when there is none) and echoes a name exactly or
        // refuses it. An older one never heard of the field: it mints the pin
        // anyway and answers without it, which `isNull` reads as null. A name
        // sent and not echoed was dropped, and the install line beside it
        // would run the machine as whoever pastes it, so the screen does not
        // show that line.
        val echoed = if (json.isNull("runAs")) null else json.optString("runAs").ifBlank { null }
        MintedPin(code, install, echoed, accountDropped = sent != null && echoed != sent)
    }

    /**
     * A pin, and — when the coordinator publishes an installer — the one line
     * that installs a fresh box and joins it with that pin. `install` is null
     * on a coordinator that does not (its /install answers 404, so the line
     * would too) and on an older coordinator that omits the field; the screen
     * then shows the two-step form and nothing that would fail. C-5.
     *
     * `runAs` is the account the coordinator says the pin carries, null for
     * none. `accountDropped` is an account asked for and not carried, which
     * only a coordinator older than the field does: the screen then shows the
     * pin and the enrol command, never `install`, and says why.
     */
    data class MintedPin(val code: String, val install: String?, val runAs: String?, val accountDropped: Boolean)

    /** A join token waiting to be used, as GET /api/join-tokens lists it: the machine it will add and until when. */
    data class WaitingJoin(val id: String, val hostId: String, val runAs: String?, val expiresAt: Long)

    /**
     * The join tokens waiting, or null when this fleet offers none to make.
     *
     * NULL IS "NOT OFFERED", the C-2 answer: an older fleet answers 404 and a
     * failed request answers nothing, and either way Add a machine draws no
     * Set up a machine later rather than a section that errors on tap.
     */
    suspend fun joinTokens(): List<WaitingJoin>? = withContext(Dispatchers.IO) {
        runCatching {
            val (status, text) = exchange("GET", "/api/join-tokens", null)
            if (status != 200) return@runCatching null
            val json = JSONObject(text)
            if (!json.optBoolean("ok", false)) return@runCatching null
            val list = json.optJSONArray("tokens") ?: return@runCatching null
            (0 until list.length()).mapNotNull { i ->
                val o = list.optJSONObject(i) ?: return@mapNotNull null
                val id = o.optString("id").ifBlank { return@mapNotNull null }
                val hostId = o.optString("hostId").ifBlank { return@mapNotNull null }
                WaitingJoin(id, hostId, if (o.isNull("runAs")) null else o.optString("runAs").ifBlank { null }, o.optLong("expiresAt"))
            }
        }.getOrNull()
    }

    /**
     * A join token just made, with the two ways to use it. `install` and
     * `cloudInit` are null when the fleet publishes no installer, and when an
     * account was sent and not echoed: a command that would install the
     * machine as somebody else is not shown (C-5).
     */
    data class MadeJoin(
        val id: String,
        val token: String,
        val hostId: String,
        val runAs: String?,
        val expiresAt: Long,
        val install: String?,
        val cloudInit: String?,
    )

    /** Make a join token for one new machine (POST /api/join-tokens). Its refusals are thrown in the fleet's own sentence. */
    suspend fun makeJoinToken(hostId: String, hours: Int, runAs: String? = null): MadeJoin = withContext(Dispatchers.IO) {
        // The account only when there is one, trimmed, as the pin's is sent.
        val sent = if (runAs.isNullOrBlank()) null else runAs.trim()
        val fields = mutableMapOf<String, Any>("hostId" to hostId.trim(), "hours" to hours)
        if (sent != null) fields["runAs"] = sent
        val body = JSONObject(fields as Map<*, *>)
        val json = post("/api/join-tokens", body)
        val token = json.optString("token")
        val id = json.optString("id")
        val name = json.optString("hostId")
        if (!JoinToken.isToken(token) || id.isBlank() || name.isBlank() || !json.has("expiresAt")) {
            throw IllegalStateException(json.optString("text").ifBlank { "Could not make a join token." })
        }
        // `isNull` first: org.json's optString renders a JSON null as "null".
        val echoed = if (json.isNull("runAs")) null else json.optString("runAs").ifBlank { null }
        val dropped = sent != null && echoed != sent
        val reply = if (json.isNull("install")) null else json.optString("install").ifBlank { null }
        val install = if (dropped) null else JoinToken.checkedInstall(reply, token)
        val cloud = if (json.isNull("cloudInit")) null else json.optString("cloudInit").ifBlank { null }
        MadeJoin(
            id = id,
            token = token,
            hostId = name,
            runAs = if (dropped) null else echoed,
            expiresAt = json.optLong("expiresAt"),
            install = install,
            cloudInit = if (install == null) null else JoinToken.cloudInit(cloud, install, token),
        )
    }

    /** Cancel a waiting join token by its listed id. Null when it is gone; otherwise the fleet's sentence. */
    suspend fun cancelJoinToken(id: String): String? = withContext(Dispatchers.IO) {
        runCatching {
            val (status, text) = exchange("DELETE", "/api/join-tokens/$id", null)
            if (status == 200) null else runCatching { JSONObject(text).optString("text") }.getOrNull()?.ifBlank { null } ?: "Could not cancel it."
        }.getOrElse { it.message ?: "Could not cancel it." }
    }

    /** Remove a machine from the fleet. It is disconnected as well as revoked. */
    suspend fun revokeHost(hostId: String): Reply = withContext(Dispatchers.IO) {
        runCatching {
            val json = send("DELETE", "/api/hosts/" + hostId, null)
            Reply(json.optBoolean("ok", false), json.optString("text"), emptyList())
        }.getOrElse { Reply(false, it.message ?: "could not reach your fleet", emptyList()) }
    }

    /**
     * A member of the fleet, reporting or not. `lastSeenAt` is milliseconds
     * since the epoch, or null for a box that enrolled and never connected —
     * which is a different fact from one that went away, and is shown as one.
     */
    /**
     * `publicJwk` is the box's own public key, which a phone approves for its
     * person's vault by (PhoneVault): null from a coordinator too old to list it.
     */
    data class Host(
        val hostId: String,
        val fingerprint: String,
        val revoked: Boolean,
        val lastSeenAt: Long? = null,
        val publicJwk: JSONObject? = null,
        val ephemeral: Boolean = false,
        /**
         * Whose temporary machine this is, by email. The coordinator shows a
         * member only their own and null for anybody else's (core.js
         * enrolledHostsFor), and an admin every one, so a page compares it
         * with who is signed in rather than reading present as "mine".
         */
        val owner: String? = null,
    )

    /**
     * A device that holds a credential for this fleet. No secret in it — the
     * coordinator keeps a hash, which is what makes them worth hashing.
     */
    data class Client(
        val id: String,
        val name: String?,
        /**
         * The person it was minted for. Null on a credential from before
         * sign-in carried one, which is worth showing as absent rather than
         * attributed to whoever happens to be looking.
         */
        val email: String?,
        val createdAt: Long?,
        /**
         * Null means it has never been used — not "used long ago". Somebody
         * deciding what to revoke needs those two to look different.
         */
        val lastSeenAt: Long?,
    )

    /** One thing that happened, as the fleet recorded it. */
    data class Event(
        val event: String,
        val at: Long,
        val hostId: String?,
        val name: String?,
        val text: String?,
        /**
         * The verified email of whoever asked. Null for events the fleet
         * originated itself — "the fleet did this" and "somebody did this" are
         * not the same news.
         */
        val actor: String?,
        val verb: String?,
        val url: String?,
    )

    /**
     * WHICH DEVICES CAN REACH THIS FLEET.
     *
     * Documented on both coordinators since devices existed, implemented by
     * neither app: a phone that was lost could be revoked only by somebody with
     * a terminal, which is the one thing this product exists not to require.
     * Sign-in mints one credential per device on purpose — so revoking one
     * leaves every other alone — and that is worth nothing while nobody can see
     * the list.
     */
    suspend fun clients(): List<Client> = withContext(Dispatchers.IO) {
        runCatching {
            val json = get("/api/clients")
            val arr = json.optJSONArray("clients") ?: return@runCatching emptyList<Client>()
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                Client(
                    id = o.optString("id"),
                    name = o.optString("name").takeIf { it.isNotBlank() && it != "null" },
                    email = o.optString("email").takeIf { it.isNotBlank() && it != "null" },
                    createdAt = o.optLong("createdAt", 0L).takeIf { it > 0L },
                    // `has` first: optLong would turn a missing field into 0,
                    // and "never used" must not render as 1970.
                    lastSeenAt = o.takeIf { it.has("lastSeenAt") && !it.isNull("lastSeenAt") }?.optLong("lastSeenAt"),
                )
            }
        }.getOrDefault(emptyList())
    }

    /**
     * Somebody allowed to sign in, by address. Permission to attempt a sign-in,
     * not a credential: there is nothing here to replay or steal into an
     * account. Matches the iOS `Fleet.Invite` field for field.
     */
    data class Invite(
        val email: String,
        val invitedBy: String?,
        val at: Long?,
        val note: String?,
    )

    /**
     * Who has been invited. Admin only, in every direction including reading —
     * a list of who has been invited is a list of colleagues — and the refusal
     * is thrown rather than turned into an empty list, because an empty list
     * is a lie a member would believe.
     */
    suspend fun invites(): List<Invite> = withContext(Dispatchers.IO) {
        val json = get("/api/invites")
        if (!json.optBoolean("ok", true)) throw java.io.IOException(json.optString("text").ifBlank { "refused" })
        val arr = json.optJSONArray("invites") ?: return@withContext emptyList<Invite>()
        (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            Invite(
                email = o.optString("email"),
                invitedBy = o.optString("invitedBy").takeIf { it.isNotBlank() && it != "null" },
                at = o.takeIf { it.has("at") && !it.isNull("at") }?.optLong("at"),
                note = o.optString("note").takeIf { it.isNotBlank() && it != "null" },
            )
        }
    }

    suspend fun invite(email: String, note: String?): Reply = withContext(Dispatchers.IO) {
        val body = JSONObject().put("email", email)
        if (!note.isNullOrBlank()) body.put("note", note)
        runCatching {
            val json = post("/api/invites", body)
            Reply(json.optBoolean("ok", false), json.optString("text"), emptyList())
        }.getOrElse { Reply(false, it.message ?: "could not reach your fleet", emptyList()) }
    }

    suspend fun uninvite(email: String): Reply = withContext(Dispatchers.IO) {
        runCatching {
            // The address in the body, as invite sends it, never in the URL:
            // a path is what proxies, servers and crash reports log.
            val json = send("DELETE", "/api/invites", JSONObject().put("email", email))
            Reply(json.optBoolean("ok", false), json.optString("text"), emptyList())
        }.getOrElse { Reply(false, it.message ?: "could not reach your fleet", emptyList()) }
    }

    /**
     * Who may sign in to this fleet and what it is called, and where both are
     * kept (GET /api/settings, for its admins; PeopleSheet.kt).
     *
     * [from] is `fleet` for a fleet that keeps its own, which its admins
     * change here, and `environment` for the deployment's settings, changed
     * where it is deployed, where a change here is refused. Anything else is
     * cannot tell.
     */
    data class FleetSettings(val allow: List<String>, val name: String?, val from: String?) {
        /** Whether the fleet takes a change from here (C-2). */
        val changeable: Boolean get() = from == "fleet"
    }

    /** What a change answers: the settings as they are now, and the fleet's sentence about it, or its refusal. */
    data class FleetSettingsReply(val ok: Boolean, val text: String, val settings: FleetSettings?)

    private fun parseFleetSettings(o: JSONObject): FleetSettings = FleetSettings(
        allow = o.optJSONArray("allow")?.let { a -> (0 until a.length()).mapNotNull { i -> a.optString(i).takeIf { it.isNotBlank() } } } ?: emptyList(),
        name = o.optString("name").takeIf { o.has("name") && !o.isNull("name") && it.isNotBlank() },
        from = o.optString("from").takeIf { o.has("from") && !o.isNull("from") && it.isNotBlank() },
    )

    /**
     * The fleet's settings, or null from a coordinator older than them, which
     * has no such route (404) and so nothing to show or change. A refusal, or
     * a reply without them, is thrown in the fleet's own words: could not load
     * is never shown as an empty list (C-5).
     */
    suspend fun fleetSettings(): FleetSettings? = withContext(Dispatchers.IO) {
        val (status, text) = exchange("GET", "/api/settings", null)
        if (status == 404) return@withContext null
        val json = runCatching { JSONObject(text) }.getOrNull()
        val shown = json?.optJSONObject("settings") ?: throw java.io.IOException(
            json?.optString("text")?.takeIf { it.isNotBlank() } ?: "No list of who may sign in came back (HTTP $status).",
        )
        parseFleetSettings(shown)
    }

    private fun settingsReply(json: JSONObject) = FleetSettingsReply(
        ok = json.optBoolean("ok", false),
        text = json.optString("text"),
        settings = json.optJSONObject("settings")?.let { parseFleetSettings(it) },
    )

    /** Replace who may sign in with [allow], the whole list. */
    suspend fun setSignInAllow(allow: List<String>): FleetSettingsReply = withContext(Dispatchers.IO) {
        runCatching { settingsReply(send("PUT", "/api/settings/allow", JSONObject().put("allow", JSONArray(allow)))) }
            .getOrElse { FleetSettingsReply(false, it.message ?: "could not reach your fleet", null) }
    }

    /** Give the fleet [name], the one an invitation calls it. */
    suspend fun setFleetName(name: String): FleetSettingsReply = withContext(Dispatchers.IO) {
        runCatching { settingsReply(send("PUT", "/api/settings/name", JSONObject().put("name", name))) }
            .getOrElse { FleetSettingsReply(false, it.message ?: "could not reach your fleet", null) }
    }

    /** What this person signed for the fleet to send in their name later (docs/signed-intents.md, "Delegations"). */
    data class Delegation(
        val id: String,
        val verbs: List<String>,
        val hosts: List<String>,
        val issuedAt: Long,
        val expires: Long,
        /** The members a start under it may name, by id. Empty when the grant names none, and from a fleet older than the field. */
        val members: List<String> = emptyList(),
        /**
         * FOR A SESSION THAT MAY START SESSIONS (protocol 26): the tree, how
         * deep, how many a day and the mode, as signed. Null on every other
         * grant and from a fleet older than 26.
         */
        val spawn: Spawn? = null,
        /**
         * Beside a grant with [spawn] only, and not signed: the session it was
         * made with, as the fleet recorded it, by name. Null when not known.
         */
        val sessionName: String? = null,
        /**
         * THE OTHER FORM OF A GRANT MADE BOTH WAYS (protocol 27), beside the
         * row and not signed: this phone signs a grant for the fleet and
         * without it while it cannot tell that every box speaks 27, and the
         * fleet keeps the two as one delegation and lists the one made for
         * the fleet. Null for a grant made one way, and from a fleet older
         * than the field.
         */
        val twin: Form? = null,
    ) {
        data class Spawn(val depth: Int, val mode: String, val perDay: Int, val tree: String)

        /** One signed form of a delegation: what the minter revokes it by, and until when. */
        data class Form(val id: String, val expires: Long)

        /**
         * What revoking it asks the minter to list as revoked: this grant, and
         * its other form when there is one. Either alone leaves a box taking
         * the other. The same on iOS (Fleet.Delegation.forms).
         */
        val forms: List<Form> get() = listOf(Form(id, expires)) + listOfNotNull(twin)
    }

    suspend fun delegations(): Result<List<Delegation>> = withContext(Dispatchers.IO) {
        runCatching {
            val arr = get(delegationPath()).optJSONArray("delegations") ?: return@runCatching emptyList<Delegation>()
            (0 until arr.length()).mapNotNull { i -> arr.optJSONObject(i)?.let(::parseDelegation) }
        }
    }

    /**
     * Let an MCP client act as you, on any box, for [days]. [members] are the
     * members it may start sessions as, by id: none unless the person chose
     * them, and then they are in what this phone signs.
     *
     * `send` IS ITS OWN GRANT, AND ONLY WHEN ASKED FOR. Typing words into a
     * running session is not among [MCP_DELEGATED_VERBS], so the grant above
     * never covers it; with [send] true a second grant is signed that names
     * that one verb and nothing else, for the same time and the same
     * members. It is kept after the first, and a refusal of it is what is
     * answered.
     */
    suspend fun allowMcp(days: Int, members: List<String> = emptyList(), send: Boolean = false): Reply = withContext(Dispatchers.IO) {
        val fleets = signingFleets(listOf("*"))
        val lifetime = days * 24L * 3600 * 1000
        val made = fleets.mapNotNull {
            DeviceSigning(settings, it).delegation(MCP_DELEGATED_VERBS, listOf("*"), emptyMap(), lifetime, members)
        }
        val d = made.firstOrNull()
            ?: return@withContext Reply(false, SessionTreesWords.NOT_LISTED, emptyList())
        runCatching {
            // The one asked for first, and the other way beside it after.
            val json = keepAskedFirst(listOf(d), made.drop(1)) { keepGrant(it) } ?: JSONObject()
            val allowed = Reply(json.optBoolean("ok", false), json.optString("text"), emptyList())
            if (!send || !allowed.ok) return@runCatching allowed
            val sending = fleets.mapNotNull {
                DeviceSigning(settings, it).delegation(MCP_SEND_VERBS, listOf("*"), emptyMap(), lifetime, members)
            }
            val s = sending.firstOrNull() ?: return@runCatching allowed
            val kept = keepAskedFirst(listOf(s), sending.drop(1)) { keepGrant(it) } ?: return@runCatching allowed
            if (kept.optBoolean("ok", false)) allowed else Reply(false, kept.optString("text"), emptyList())
        }.getOrElse { Reply(false, it.message ?: "could not reach your fleet", emptyList()) }
    }

    /**
     * What sessions started by sessions run on, as the fleet's admins set it
     * (protocol 26, `GET /api/spawning`): an engines line, or null for none
     * set, and [text], the fleet's sentence for it. The page says its own
     * ([SessionTreesWords.fleetSays]), which adds that a change reaches only
     * leave given after it; a refusal's sentence is read from [text].
     */
    data class Spawning(val ok: Boolean, val engines: String?, val updatedBy: String?, val text: String?)

    private fun parseSpawning(json: JSONObject) = Spawning(
        ok = json.optBoolean("ok", false),
        engines = json.takeIf { it.has("engines") && !it.isNull("engines") }?.optString("engines"),
        updatedBy = json.optString("updatedBy").takeIf { it.isNotBlank() && it != "null" },
        text = json.optString("text").takeIf { it.isNotBlank() && it != "null" },
    )

    /**
     * The fleet's setting, or null when the fleet did not answer it: a fleet
     * older than 26, which cannot start a session from a session, and then
     * nothing about it is drawn (C-2). A failure to reach it is a failure.
     */
    suspend fun spawning(): Result<Spawning?> = withContext(Dispatchers.IO) {
        runCatching {
            val (status, text) = exchange("GET", "/api/spawning", null)
            val json = if (status == 200) runCatching { JSONObject(text) }.getOrNull() else null
            json?.let { parseSpawning(it) }?.takeIf { it.ok }
        }
    }

    /** Change it, as a fleet admin: an engines line, or null for the default. A refusal comes back with `ok` false and the fleet's sentence. */
    suspend fun setSpawning(engines: String?): Result<Spawning> = withContext(Dispatchers.IO) {
        runCatching { parseSpawning(send("PUT", "/api/spawning", JSONObject().put("engines", engines ?: JSONObject.NULL))) }
    }

    /**
     * Take one back: at the minter first, which is what makes boxes refuse it,
     * every form of it ([Delegation.forms]), and then here, which stops the
     * coordinator carrying it. The minter's answer to the first is what is
     * said.
     */
    suspend fun revokeDelegation(d: Delegation): Reply = withContext(Dispatchers.IO) {
        val vault = PhoneVault(settings)
        runCatching { d.forms.map { vault.revokeDelegation(this@Fleet, it.id, it.expires).getOrThrow() }.first() }.fold(
            onSuccess = { said ->
                runCatching { send("DELETE", delegationPath(d.id), null) }
                Reply(true, said, emptyList())
            },
            onFailure = { Reply(false, it.message ?: "not revoked yet, so your machines still accept it", emptyList()) },
        )
    }

    suspend fun revokeClient(id: String): Reply = withContext(Dispatchers.IO) {
        runCatching {
            val json = send("DELETE", "/api/clients/" + id, null)
            Reply(json.optBoolean("ok", false), json.optString("text"), emptyList())
        }.getOrElse { Reply(false, it.message ?: "could not reach your fleet", emptyList()) }
    }

    /**
     * The runner tokens that are yours — every one for an admin.
     *
     * The same row as a device credential, because it is one: the coordinator
     * keeps them in a second registry with a different prefix so that one can
     * never authenticate a request. `email` is who a run using it is
     * attributed to. Throws on a refusal, so the screen shows the reason
     * rather than an empty list.
     */
    suspend fun runnerTokens(): List<Client> = withContext(Dispatchers.IO) {
        val json = get("/api/runner-tokens")
        if (!json.optBoolean("ok", true)) throw java.io.IOException(json.optString("text").ifBlank { "refused" })
        val arr = json.optJSONArray("tokens") ?: return@withContext emptyList<Client>()
        (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            Client(
                id = o.optString("id"),
                name = o.optString("name").takeIf { it.isNotBlank() && it != "null" },
                email = o.optString("email").takeIf { it.isNotBlank() && it != "null" },
                createdAt = o.optLong("createdAt", 0L).takeIf { it > 0L },
                lastSeenAt = o.takeIf { it.has("lastSeenAt") && !it.isNull("lastSeenAt") }?.optLong("lastSeenAt"),
            )
        }
    }

    /**
     * Mint one for a repository. THE TOKEN IS RETURNED ONCE and the
     * coordinator keeps a hash, like every other secret it issues. Returns
     * id to token; throws with the coordinator's own sentence on a refusal.
     */
    suspend fun mintRunnerToken(name: String): Pair<String, String> = withContext(Dispatchers.IO) {
        val json = post("/api/runner-tokens", JSONObject().put("name", name))
        val token = json.optString("token")
        if (token.isBlank()) throw java.io.IOException(json.optString("text").ifBlank { "could not mint a runner token" })
        json.optString("id") to token
    }

    suspend fun revokeRunnerToken(id: String): Reply = withContext(Dispatchers.IO) {
        runCatching {
            val json = send("DELETE", "/api/runner-tokens/" + id, null)
            Reply(json.optBoolean("ok", false), json.optString("text"), emptyList())
        }.getOrElse { Reply(false, it.message ?: "could not reach your fleet", emptyList()) }
    }

    /**
     * What happened while you were asleep.
     *
     * Push wakes a phone; this is what it missed. Half of that pair shipped —
     * the notification arrives, and an app that has been closed since yesterday
     * has no way to find out what it was about beyond whatever sentence fitted
     * on the lock screen.
     */
    suspend fun events(): List<Event> = withContext(Dispatchers.IO) {
        runCatching {
            val json = get("/api/events")
            val arr = json.optJSONArray("events") ?: return@runCatching emptyList<Event>()
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                Event(
                    event = o.optString("event"),
                    at = o.optLong("at", 0L),
                    hostId = o.optString("hostId").takeIf { it.isNotBlank() && it != "null" },
                    name = o.optString("name").takeIf { it.isNotBlank() && it != "null" },
                    text = o.optString("text").takeIf { it.isNotBlank() && it != "null" },
                    actor = o.optString("actor").takeIf { it.isNotBlank() && it != "null" },
                    verb = o.optString("verb").takeIf { it.isNotBlank() && it != "null" },
                    url = o.optString("url").takeIf { it.isNotBlank() && it != "null" },
                )
            }
        }.getOrDefault(emptyList())
    }

    /**
     * Register this device for push.
     *
     * Called with whatever token the messaging SDK hands us. Kept separate from
     * the SDK on purpose: the server side of push is finished and testable, and
     * this is the single line that connects it once Firebase exists.
     */
    suspend fun registerDevice(token: String): Boolean = withContext(Dispatchers.IO) {
        // THE KEY THIS INSTALL OPENS WITH, so its notifications are sealed to
        // it (docs/push-encryption.md). A keystore that did not answer does
        // not stop the registration: it goes with the last key this phone
        // sent, because the coordinator keeps a key only when one is sent and
        // this phone must never go back to plaintext, nor stop sending a new
        // FCM address. Null only on a phone that has never sent a key and
        // cannot use one now (PushKey.forRegistration).
        val pushKey = PushKey.forRegistration(settings)
        val body = JSONObject()
            .put("platform", "android")
            .put("token", token)
        pushKey?.let { body.put("pushKey", it) }
        runCatching { post("/api/devices", body).optBoolean("ok", false) }.getOrDefault(false)
    }

    /**
     * Every action is one intent. The coordinator decides which host it lands
     * on — an app that picked the host would have to know which box holds which
     * session, which is exactly the thing the coordinator exists to know.
     */
    /**
     * @param numeric keys the protocol types as `int`. They must be sent as
     *   JSON NUMBERS — validateIntent requires a safe integer and refuses
     *   `"2"`, and that refusal would arrive AFTER the version handshake had
     *   already agreed, which is the worst-shaped failure this protocol has.
     */
    /** Send a held command again, under the id it was queued with. */
    suspend fun resend(entry: Outbox.Held): Reply =
        intent(entry.verb, entry.params, entry.host, idempotencyKey = entry.id)

    private suspend fun intent(
        verb: String,
        params: Map<String, String> = emptyMap(),
        host: String? = null,
        numeric: Map<String, Int> = emptyMap(),
        idempotencyKey: String? = null,
        extra: Map<String, Any> = emptyMap(),
        spawn: SessionTrees.Ask? = null,
    ): Reply =
        withContext(Dispatchers.IO) {
            // THE GRANT FOR A TREE'S SESSIONS, signed before anything is
            // sent: a start that names a tree without it is refused, so one
            // this phone cannot sign is not sent at all, and says why.
            val spawnGrant = spawn?.let { ask ->
                val signing = DeviceSigning(settings, signingFleet(listOf("*")))
                signing.delegation(ask) ?: run {
                    signing.listIfNeeded(this@Fleet)
                    signing.delegation(ask)
                } ?: return@withContext Reply(false, SessionTreesWords.NOT_LISTED, emptyList())
            }
            val id = idempotencyKey ?: ("app-" + java.util.UUID.randomUUID().toString())
            val body = JSONObject()
                .put("verb", verb)
                .put("params", JSONObject(params.toMap()).also { p -> numeric.forEach { (k, v) -> p.put(k, v) } })
                .put("actor", "app:android")
                // An idempotency key the SERVER honours: a retry of `start`
                // returns the original outcome instead of a second session.
                // Supplied by the caller when this command has been HELD, so
                // a retry carries the id it was queued under. Minted here only
                // for a command being sent for the first time.
                .put("id", id)
            if (!host.isNullOrBlank()) {
                body.put("host", host)
                // SIGNED BY THIS PHONE, for the box it names, over exactly what
                // is sent (DeviceSigning.kt). Signed at sending, so a held
                // command sent again later carries a fresh time.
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
                // the key is listed before the first tap that needs it. The
                // same as iOS (Fleet.swift).
                //
                // FOR THE FLEET AS WELL, when this box can check that
                // (protocol 27, SigningFleet), and then `fleet` goes beside
                // `sig`: the coordinator compares the bytes it would rebuild,
                // and only this says which ones were signed.
                val signedFor = if (verb in IntentSigning.unsignedVerbs) null else signingFleet(listOf(host))
                val signing = DeviceSigning(settings, signedFor)
                val over = buildMap<String, Any> { putAll(params); putAll(numeric) }
                var signed = signing.signature(verb, over, id, host)
                if (signed == null) {
                    if (verb in IntentSigning.unsignedVerbs) {
                        CoroutineScope(Dispatchers.IO).launch { signing.listIfNeeded(this@Fleet) }
                    } else {
                        signing.listIfNeeded(this@Fleet)
                        signed = signing.signature(verb, over, id, host)
                    }
                }
                if (signed != null) {
                    body.put("sig", signed.sig).put("kid", signed.kid).put("issuedAt", signed.issuedAt)
                    if (signedFor != null) body.put("fleet", signedFor)
                }
                // The grant for the tree's sessions rides beside the signed start.
                if (spawnGrant != null) body.put("delegation", JSONArray().put(spawnGrant))
            } else if (verb !in IntentSigning.unsignedVerbs) {
                // PLACED BY THE FLEET, so no box to sign for: a delegation
                // instead, for exactly this verb with exactly these parameters,
                // to whichever box it lands on, for ten minutes. A start held
                // until the machine a provision makes has joined gets its own,
                // for an hour, over the fields the coordinator keeps of it
                // (docs/signed-intents.md).
                //
                // A START AS A MEMBER NAMES THAT MEMBER IN ITS GRANT, beside
                // the parameter it must match: a box takes a delegated start
                // as a member only from a grant that names it. Any other
                // request names none, and signs what it always did.
                //
                // EACH WAY THE FLEET NEEDS (signingFleets): the first carried,
                // the other kept for this person ahead of it (keepBeside).
                val startsAs = if (verb == "start") params["member"].orEmpty() else ""
                val match = buildMap<String, Any> { putAll(params); putAll(numeric) }
                val forms = signingFleets(listOf("*"))
                for (other in forms.drop(1)) keepBeside(placedGrants(other, verb, match, startsAs, extra))
                val delegations = JSONArray(placedGrants(forms.first(), verb, match, startsAs, extra))
                // AND THE GRANT FOR A TREE'S SESSIONS beside the placed one:
                // the fleet keeps two a request carries, and these are the two.
                if (spawnGrant != null) delegations.put(spawnGrant)
                if (delegations.length() > 0) body.put("delegation", delegations)
            }
            extra.forEach { (k, v) -> body.put(k, v) }
            try {
                val json = post("/api/intent", body)
                Reply(
                    ok = json.optBoolean("ok", false),
                    text = json.optString("text", ""),
                    code = json.optJSONObject("error")?.optString("code")?.takeIf { it.isNotBlank() && it != "null" },
                    why = json.optJSONObject("error")?.optString("why")?.takeIf { it.isNotBlank() && it != "null" },
                    approval = json.optJSONObject("approval")?.let { parseApproval(it) },
                    sessions = parseSessions(json.optJSONArray("sessions")),
                    boot = json.optJSONObject("boot")?.optJSONArray("machines")?.let { a ->
                        (0 until a.length()).mapNotNull { i ->
                            val m = a.optJSONObject(i) ?: return@mapNotNull null
                            val name = m.optString("name").takeIf { it.isNotBlank() } ?: return@mapNotNull null
                            BootMachine(
                                name = name,
                                address = m.optString("address").takeIf { it.isNotBlank() && it != "null" },
                                at = if (m.has("at") && !m.isNull("at")) m.optLong("at") else null,
                                reading = m.optBoolean("reading", false),
                                joined = m.optBoolean("joined", false),
                                build = m.optBoolean("build", false),
                            )
                        }
                    },
                    connections = parseConnections(json.optJSONObject("connections")),
                    entries = json.optJSONArray("entries")?.let { a ->
                        (0 until a.length()).mapNotNull { i ->
                            a.optJSONObject(i)?.let { e ->
                                val n = e.optString("name")
                                if (n.isBlank()) null
                                else Entry(n, e.optString("kind", "file"), e.optLong("size", 0L))
                            }
                        }
                    } ?: emptyList(),
                    // ABSENT STAYS NULL. `optJSONArray` returns null for a
                    // missing key and for an explicit null alike, which is
                    // exactly the distinction wanted here: no key means nobody
                    // answered, `[]` means nothing to offer.
                    channel = json.optString("channel").takeIf { it.isNotBlank() && it != "null" },
                    channelPinned = json.optBoolean("channelPinned"),
                    sandboxVariant = json.optJSONObject("sandbox")?.optString("variant")?.takeIf { it.isNotBlank() && it != "null" },
                    sandboxImage = json.optJSONObject("sandbox")?.optString("image")?.takeIf { it.isNotBlank() && it != "null" },
                    sandboxPinned = json.optJSONObject("sandbox")?.optBoolean("pinned") == true,
                    // ABSENT STAYS NULL, present-and-empty is a real answer.
                    // `optJSONArray` returns null for both a missing key and an
                    // explicit null, which is the distinction wanted: no key
                    // means this reply was not about labels, `[]` means none are
                    // set here — and the second one must clear the last chip.
                    setLabels = json.optJSONArray("setLabels")?.let { arr ->
                        (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() } }
                    },
                    // ABSENT STAYS NULL, as setLabels: no key is a reply that
                    // was not about engines, and `[]` is none turned off.
                    enginesOff = json.optJSONArray("enginesOff")?.let { arr ->
                        (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() && it != "null" } }
                    },
                    apiProvidersOff = json.optJSONArray("apiProvidersOff")?.let { arr ->
                        (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() && it != "null" } }
                    },
                    // `""` IS AN ANSWER (not set there), so it is kept; absent
                    // and null both stay null.
                    spawnEngines = json.takeIf { it.has("spawnEngines") && !it.isNull("spawnEngines") }?.optString("spawnEngines"),
                    waiting = json.optJSONObject("waiting")?.let { w ->
                        val a = w.optJSONObject("app")
                        val sy = w.optJSONObject("system")
                        Waiting(
                            appKind = a?.optString("kind")?.takeIf { it.isNotBlank() && it != "null" },
                            // `has` first: optBoolean turns a missing field into
                            // false, and "nobody could find out" is not "nothing
                            // is waiting".
                            appPending = a?.takeIf { it.has("pending") && !it.isNull("pending") }?.optBoolean("pending"),
                            appAvailable = a?.optString("available")?.takeIf { it.isNotBlank() && it != "null" },
                            appConfigured = a?.takeIf { it.has("configured") && !it.isNull("configured") }?.optBoolean("configured"),
                            appBehind = a?.optInt("behind", -1)?.takeIf { it >= 0 },
                            appText = a?.optString("text")?.takeIf { it.isNotBlank() && it != "null" },
                            systemPending = sy?.optBoolean("pending") == true,
                            systemText = sy?.optString("text")?.takeIf { it.isNotBlank() && it != "null" },
                            // `has` first, for the same reason as `pending`: a
                            // missing grant is a host that did not say, not off.
                            grantUpgrades = w.optJSONObject("grants")?.takeIf { it.has("upgrades") && !it.isNull("upgrades") }?.optBoolean("upgrades"),
                            grantReboot = w.optJSONObject("grants")?.takeIf { it.has("reboot") && !it.isNull("reboot") }?.optBoolean("reboot"),
                            incomplete = w.optString("incomplete")?.takeIf { it.isNotBlank() && it != "null" },
                            held = parseHeld(sy),
                            heldPlan = parseHeldPlan(sy?.optJSONObject("heldPlan")),
                        )
                    },
                    profiles = json.optJSONArray("profiles")?.let { a ->
                        (0 until a.length()).mapNotNull { i ->
                            a.optJSONObject(i)?.let { p ->
                                val n = p.optString("name")
                                if (n.isBlank()) null
                                else Profile(
                                    name = n,
                                    summary = p.optString("summary", ""),
                                    chars = p.optInt("chars", 0),
                                    hostId = p.optString("hostId").takeIf { it.isNotBlank() && it != "null" },
                                )
                            }
                        }
                    },
                    secrets = json.optJSONArray("secrets")?.let { a ->
                        (0 until a.length()).mapNotNull { i ->
                            a.optJSONObject(i)?.let { s ->
                                val n = s.optString("name")
                                if (n.isBlank()) null
                                else Secret(
                                    name = n,
                                    hostId = s.optString("hostId").takeIf { it.isNotBlank() && it != "null" },
                                )
                            }
                        }
                    },
                    check = json.optJSONObject("check")?.let { c ->
                        fun list(key: String): List<String>? =
                            if (!c.has(key) || c.isNull(key)) null
                            else c.optJSONArray(key)?.let { a ->
                                (0 until a.length()).mapNotNull { i -> a.optString(i).takeIf { it.isNotBlank() } }
                            } ?: emptyList()
                        Check(
                            ok = c.optBoolean("ok", false),
                            account = c.optString("account").takeIf { it.isNotBlank() && it != "null" },
                            granted = list("granted"),
                            missing = list("missing"),
                            message = c.optString("message").takeIf { it.isNotBlank() && it != "null" },
                            hostId = c.optString("hostId").takeIf { it.isNotBlank() && it != "null" },
                        )
                    },
                    url = json.optString("url").takeIf { it.isNotBlank() && it != "null" },
                    sealed = json.optJSONObject("sealed"),
                    heldPlan = parseHeldPlan(json.optJSONObject("heldPlan")),
                    hostId = json.optString("hostId").takeIf { it.isNotBlank() && it != "null" },
                    state = json.optString("state").takeIf { it.isNotBlank() && it != "null" },
                    detail = json.optString("detail").takeIf { it.isNotBlank() && it != "null" },
                    // `has` first: a missing number is not zero minutes.
                    expiresInMinutes = json.takeIf { it.has("expiresInMinutes") && !it.isNull("expiresInMinutes") }?.optInt("expiresInMinutes"),
                    probes = json.optJSONArray("probes")?.let { a ->
                        (0 until a.length()).mapNotNull { i ->
                            a.optJSONObject(i)?.let { p ->
                                val id = p.optString("hostId")
                                if (id.isBlank()) null
                                else Probe(
                                    hostId = id,
                                    reachable = p.optBoolean("reachable", false),
                                    // `has` and `isNull` first: optBoolean would
                                    // turn "could not tell" into "not Xen
                                    // Orchestra", which is a different answer.
                                    xo = p.takeIf { it.has("xo") && !it.isNull("xo") }?.optBoolean("xo"),
                                    tls = p.optBoolean("tls", false),
                                    cert = p.optString("cert").takeIf { XoSetup.PIN_RE.matches(it) },
                                    version = p.optString("version").takeIf { it.isNotBlank() && it != "null" },
                                    certificate = XoSetup.certificate(p.optJSONObject("certificate")),
                                    ssh = p.optJSONObject("ssh")?.let { s ->
                                        // `has` and `isNull` first, for the reason `xo` gives.
                                        fun maybe(key: String): Boolean? = s.takeIf { it.has(key) && !it.isNull(key) }?.optBoolean(key)
                                        SshProbe(
                                            reachable = maybe("reachable"),
                                            keys = s.optJSONArray("keys")?.let { a ->
                                                (0 until a.length()).mapNotNull { i ->
                                                    a.optJSONObject(i)?.let { k ->
                                                        val fp = k.optString("fingerprint")
                                                        val hex = k.optString("sha256")
                                                        if (XoDeploy.SSH_KEY_RE.matches(fp) && XoSetup.PIN_RE.matches(hex)) SshKey(k.optString("type"), fp, hex) else null
                                                    }
                                                }
                                            } ?: emptyList(),
                                            deploy = maybe("deploy"),
                                            missing = s.optJSONArray("missing")?.let { a ->
                                                (0 until a.length()).mapNotNull { i -> a.optString(i, "").takeIf { it.isNotBlank() && !a.isNull(i) } }
                                            } ?: emptyList(),
                                            // One line of at most 160, the box's own bound, kept to it here too.
                                            said = s.takeIf { it.has("said") && !it.isNull("said") }?.optString("said")?.trim()?.take(160)?.takeIf { it.isNotEmpty() },
                                        )
                                    },
                                    through = p.optString("through").takeIf { it == "phone" },
                                    pve = if (p.has("pve") && !p.isNull("pve")) p.optBoolean("pve") else null,
                                    pveLooked = if (p.has("pveLooked") && !p.isNull("pveLooked")) p.optBoolean("pveLooked") else null,
                                )
                            }
                        }
                    },
                    relayHost = json.optJSONObject("relay")?.optString("hostId")?.takeIf { it.isNotBlank() && it != "null" },
                    xosetup = json.optJSONObject("xosetup")?.let { s ->
                        val job = s.optString("job")
                        if (!XoSetup.JOB_RE.matches(job)) null
                        else Setup(
                            job = job,
                            state = s.optString("state").takeIf { it.isNotBlank() && it != "null" } ?: "waiting",
                            step = s.optInt("step", -1).takeIf { it >= 0 },
                            of = s.optInt("of", -1).takeIf { it >= 1 },
                            phase = s.optString("phase").takeIf { it.isNotBlank() && it != "null" },
                            text = s.optString("text").takeIf { it.isNotBlank() && it != "null" },
                            key = s.optString("key").takeIf { it.isNotBlank() && it != "null" },
                            keySig = s.optString("keySig").takeIf { it.isNotBlank() && it != "null" },
                            hostKey = s.optJSONObject("hostKey"),
                            fingerprint = s.optString("fingerprint").takeIf { it.isNotBlank() && it != "null" },
                            handoff = s.optString("handoff").takeIf { it.split(".").size == 3 },
                            boxHandoff = s.optString("boxHandoff").takeIf { it.split(".").size == 3 },
                            watch = s.optString("watch").takeIf { it.split(".").size == 3 },
                            can = s.optJSONArray("can")?.let { a ->
                                (0 until a.length()).mapNotNull { i -> a.optString(i, "").takeIf { it.isNotBlank() && !a.isNull(i) } }
                            } ?: emptyList(),
                            inventory = s.optString("inventory").takeIf { it.split(".").size == 3 },
                            result = s.optString("result").takeIf { it.split(".").size == 3 },
                            part = s.optJSONObject("part")?.let { p ->
                                val stage = p.optInt("stage", -1)
                                val stages = p.optInt("stages", -1)
                                val fill = p.optInt("fill", -1)
                                val build = p.optString("build").takeIf { it.isNotBlank() && !p.isNull("build") }
                                val doing = p.optString("doing").takeIf { it.isNotBlank() && !p.isNull("doing") }
                                val done = p.optInt("done", -1)
                                val total = p.optInt("total", -1)
                                val moving = doing != null && total >= 1 && done in 0..total
                                if (stage in 1..stages && fill in 0..1000) {
                                    BuildPart(stage, stages, fill, build, doing.takeIf { moving }, done.takeIf { moving }, total.takeIf { moving })
                                } else null
                            },
                        )
                    },
                )
            } catch (e: Exception) {
                // HELD, NOT LOST — but only when the fleet could not be
                // REACHED. A refusal is an answer, and replaying an answer is
                // how somebody's revoked credential retries all night. See
                // isDeliveryFailure.
                // NOT HELD WHEN IT CARRIES MORE THAN PARAMS: the outbox
                // replays verb, params and host, and a replay that dropped a
                // session request would start a machine nobody is waiting on,
                // and one that dropped a tree's grant would be refused for the
                // tree it kept.
                val entry =
                    if (idempotencyKey == null && extra.isEmpty() && isDeliveryFailure(e) && spawnGrant == null) outbox?.hold(verb, params, host) else null
                if (entry != null) {
                    Reply(
                        ok = true,
                        text = "Held on this phone. ${entry.summary} will be sent once the connection is back.",
                        sessions = emptyList(),
                    )
                } else {
                    Reply(ok = false, text = e.message ?: "could not reach your fleet", sessions = emptyList())
                }
            }
        }

    /**
     * What every machine is reporting right now.
     *
     * /api/hosts, not /api/hosts/enrolled: enrolled is the membership list
     * (fingerprints, who added it), this is what they are SAYING. Both are
     * shown in settings; they answer different questions.
     */
    suspend fun fleetHosts(): List<FleetHost> = withContext(Dispatchers.IO) {
        runCatching {
            val json = get("/api/hosts")
            val arr = json.optJSONArray("hosts") ?: return@runCatching emptyList()
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                val health = o.optJSONObject("health")
                val account = health?.optJSONObject("account")
                val updates = health?.optJSONObject("updates")
                FleetHost(
                    hostId = o.optString("hostId"),
                    state = o.optString("state").takeIf { it.isNotBlank() },
                    reason = o.optString("reason").takeIf { it.isNotBlank() && it != "null" },
                    reasonCode = o.optString("reasonCode").takeIf { it.isNotBlank() && it != "null" },
                    loggedIn = if (health?.has("loggedIn") == true) health.optBoolean("loggedIn") else null,
                    claudeAccounts = if (health?.has("claudeAccounts") == true && !health.isNull("claudeAccounts")) {
                        health.optInt("claudeAccounts")
                    } else null,
                    runnerAuth = health?.optString("runnerAuth")?.takeIf { it == "owner" || it == "key" || it == "none" },
                    ephemeral = o.optBoolean("ephemeral", false),
                    accountEmail = account?.optString("email")?.takeIf { it.isNotBlank() && it != "null" },
                    accountPlan = account?.optString("plan")?.takeIf { it.isNotBlank() && it != "null" },
                    accountOrg = account?.optString("org")?.takeIf { it.isNotBlank() && it != "null" },
                    version = health?.optJSONObject("version")?.optString("head")?.takeIf { it.isNotBlank() },
                    installed = health?.optJSONObject("version")?.optString("installed")?.takeIf { it.isNotBlank() },
                    // Only the two words the host uses; anything else, and a
                    // missing field, is null. "null" as a string is what
                    // optString makes of a JSON null, and it must not become
                    // a third state.
                    helper = health?.optJSONObject("version")?.optString("helper")?.takeIf { it == "current" || it == "stale" },
                    behind = updates?.optInt("appBehind", -1)?.takeIf { it >= 0 },
                    // `has` first: optBoolean would turn a missing field into
                    // false, which is the difference between "nothing waiting"
                    // and "nobody could find out" — the whole point of the field.
                    appPendingReported =
                        updates?.takeIf { it.has("appPending") && !it.isNull("appPending") }?.optBoolean("appPending"),
                    updateIncomplete = updates?.optString("incomplete")?.takeIf { it.isNotBlank() && it != "null" },
                    systemUpdates = updates?.optString("system")?.takeIf { it.isNotBlank() && it != "null" },
                    rebootRequired = updates?.optBoolean("rebootRequired") == true,
                    release = updates?.optJSONObject("release")?.let { r ->
                        Release(
                            available = r.optString("available").takeIf { it.isNotBlank() && it != "null" },
                            configured = r.optBoolean("configured"),
                            message = r.optString("message").takeIf { it.isNotBlank() && it != "null" },
                        )
                    },
                    // `has` first: optBoolean turns a missing grant into false,
                    // and a host too old to say is not a host that refuses.
                    grantUpgrades = updates?.optJSONObject("grants")?.takeIf { it.has("upgrades") && !it.isNull("upgrades") }?.optBoolean("upgrades"),
                    grantReboot = updates?.optJSONObject("grants")?.takeIf { it.has("reboot") && !it.isNull("reboot") }?.optBoolean("reboot"),
                    channel = health?.optString("channel")?.takeIf { it.isNotBlank() && it != "null" },
                    channelPinned = health?.optBoolean("channelPinned") == true,
                    sandboxVariant = health?.optJSONObject("sandbox")?.optString("variant")?.takeIf { it.isNotBlank() && it != "null" },
                    sandboxImage = health?.optJSONObject("sandbox")?.optString("image")?.takeIf { it.isNotBlank() && it != "null" },
                    sandboxPinned = health?.optJSONObject("sandbox")?.optBoolean("pinned") == true,
                    // `has` first: optBoolean turns a missing answer into false,
                    // and a box too old to say has not said it is off.
                    sandboxed = health?.takeIf { it.has("sandboxed") && !it.isNull("sandboxed") }?.optBoolean("sandboxed"),
                    sandboxedWhy = health?.optString("sandboxedWhy")?.takeIf { it.isNotBlank() && it != "null" },
                    // Every entry kept: one dropped would leave a shorter list
                    // read as complete, and the coordinator sends only codes.
                    sandboxedAlso = health?.optJSONArray("sandboxedAlso")?.let { arr ->
                        (0 until arr.length()).map { i -> arr.optString(i) }
                    } ?: emptyList(),
                    // ABSENT STAYS NULL, and so does every field in it the box
                    // did not say in its own words (parsePlatform).
                    platform = parsePlatform(health?.optJSONObject("platform")),
                    labels =health?.optJSONArray("labels")?.let { arr ->
                        (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() } }
                    } ?: emptyList(),
                    setLabels = health?.optJSONArray("setLabels")?.let { arr ->
                        (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() } }
                    } ?: emptyList(),
                    bin = health?.optJSONArray("bin")?.let { arr ->
                        (0 until arr.length()).mapNotNull { i ->
                            arr.optJSONObject(i)?.let { b ->
                                val n = b.optString("name")
                                if (n.isBlank()) null
                                else Binned(
                                    name = n,
                                    title = b.optString("title").takeIf { it.isNotBlank() && it != "null" },
                                    expiresAt = b.optLong("expiresAt", 0L),
                                    createdBy = b.optString("createdBy").takeIf { it.isNotBlank() && it != "null" },
                                )
                            }
                        }
                    } ?: emptyList(),
                    credential = health?.optJSONObject("credential")?.let { c ->
                        Credential(
                            state = c.optString("state").takeIf { it.isNotBlank() && it != "null" },
                            expiresAt = c.optLong("expiresAt", 0L).takeIf { it > 0L },
                            refreshable = if (c.has("refreshable")) c.optBoolean("refreshable") else null,
                            account = c.optString("account").takeIf { it.isNotBlank() && it != "null" },
                            summary = c.optString("summary").takeIf { it.isNotBlank() && it != "null" },
                        )
                    },
                    // ABSENT STAYS NULL, and present-and-empty is a real
                    // answer: a box with none of the three units installed.
                    logs = health?.optJSONArray("logs")?.let { arr ->
                        (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() } }
                    },
                    // ABSENT AND JSON-NULL BOTH STAY NULL, and 0 is kept as 0:
                    // optInt would read a missing key as 0, which is the one
                    // collapse this field exists to prevent — "no file" drawn
                    // as "a file that is not in use".
                    houseRules = health?.takeIf { it.has("houseRules") && !it.isNull("houseRules") }?.optInt("houseRules"),
                    // Only the two words the host uses; a missing field, and
                    // the "null" optString makes of a JSON null, stay null.
                    permissions = health?.optString("permissions")?.takeIf { it == "asks" || it == "bypassed" },
                    // ABSENT STAYS NULL: a machine older than protocol 18.
                    browse = health?.optJSONObject("browse")?.let { b ->
                        Browse(
                            sessions = b.optBoolean("sessions", false),
                            web = b.optBoolean("web", false),
                            hosts = b.optJSONArray("hosts")?.let { arr ->
                                (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() } }
                            } ?: emptyList(),
                        )
                    },
                    // NULL ONLY WHEN THE MACHINE REPORTED NOTHING. With its
                    // health present and no list in it, it is a machine from
                    // before engines, and the empty list says so.
                    // (And null where it said null: below, once it is built.)
                    engines = health?.let { reported ->
                        reported.optJSONArray("engines")?.let { arr ->
                            (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() && it != "null" } }
                        } ?: emptyList()
                    },
                    apiProviders = health?.optJSONArray("apiProviders")?.let { arr ->
                        (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() && it != "null" } }
                    } ?: emptyList(),
                    // ABSENT AND NULL BOTH STAY NULL, and `[]` is an answer:
                    // an image with no engines, a machine with none turned off.
                    enginesImage = health?.optJSONArray("enginesImage")?.let { arr ->
                        (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() && it != "null" } }
                    },
                    enginesOff = health?.optJSONArray("enginesOff")?.let { arr ->
                        (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() && it != "null" } }
                    },
                    apiProvidersOff = health?.optJSONArray("apiProvidersOff")?.let { arr ->
                        (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() && it != "null" } }
                    },
                    // `has` first, for the same reason as appPending: a
                    // coordinator too old to say is not one that said no.
                    takesSessions = o.takeIf { it.has("takesSessions") && !it.isNull("takesSessions") }?.optBoolean("takesSessions"),
                    administers = o.takeIf { it.has("administers") && !it.isNull("administers") }?.optBoolean("administers"),
                    holder = o.optBoolean("holder", false),
                    holds = o.optString("holds").takeIf { it.isNotBlank() && it != "null" },
                    holdsKind = o.optString("holdsKind").takeIf { it.isNotBlank() && it != "null" },
                    lasting = o.optJSONObject("lasting")?.let { l ->
                        val kind = l.optString("kind").takeIf { it == "proxmox" || it == "xo" }
                        val address = l.optString("address").takeIf { it.isNotBlank() && it != "null" }
                        if (kind != null && address != null) LastingPlace(kind, address) else null
                    },
                    // ABSENT STAYS NULL: a box that cannot pin. `has` first
                    // inside it, for the reason everywhere else here: optInt
                    // reads a JSON null as 0, which would turn a record the box
                    // cannot read into nobody pinned.
                    admins = health?.optJSONObject("admins")?.let { a ->
                        PinnedAdmins(
                            count = a.takeIf { it.has("count") && !it.isNull("count") }?.optInt("count"),
                            you = a.takeIf { it.has("you") && !it.isNull("you") }?.optBoolean("you"),
                            pinned = a.optJSONArray("pinned")?.let { arr ->
                                (0 until arr.length()).mapNotNull { i -> arr.optString(i).takeIf { it.isNotBlank() } }
                            },
                            left = a.optString("left").takeIf { it.isNotBlank() && it != "null" },
                            problem = a.optString("problem").takeIf { it.isNotBlank() && it != "null" },
                            stranded = a.optString("stranded").takeIf { it.isNotBlank() && it != "null" },
                        )
                    },
                    // `has` first: optInt reads a missing number as 0, and a
                    // machine that did not say is not one that said zero.
                    protocol = health?.takeIf { it.has("protocol") && !it.isNull("protocol") }?.optInt("protocol"),
                    // `has` first, and `""` kept: it is an answer (not set
                    // there), where absent and null are cannot tell.
                    startsSessions = health?.takeIf { it.has("startsSessions") && !it.isNull("startsSessions") }?.optBoolean("startsSessions"),
                    spawnEngines = health?.takeIf { it.has("spawnEngines") && !it.isNull("spawnEngines") }?.optString("spawnEngines"),
                    // `has` first: a machine that did not say is not one that
                    // said it cannot (C-5).
                    checkpoints = health?.takeIf { it.has("checkpoints") && !it.isNull("checkpoints") }?.optBoolean("checkpoints"),
                    checkpointsWhy = health?.optString("checkpointsWhy")?.takeIf { it.isNotBlank() && it != "null" },
                    // EACH HELD TO ITS WORDS, and anything else null, which is
                    // Unknown: `has` first, since optString reads a JSON null
                    // as "null", and a word this phone does not know is not
                    // the nearest one it does (Egress.kt).
                    egress = Egress.word(Egress.FACTS, health?.takeIf { it.has("egress") && !it.isNull("egress") }?.optString("egress")),
                    egressSource = Egress.word(Egress.SOURCES, health?.takeIf { it.has("egressSource") && !it.isNull("egressSource") }?.optString("egressSource")),
                    egressWhy = Egress.word(Egress.WHYS, health?.takeIf { it.has("egressWhy") && !it.isNull("egressWhy") }?.optString("egressWhy")),
                    // ABSENT AND NULL STAY NULL: Unknown, never "none reached".
                    egressSeen = health?.takeIf { it.has("egressSeen") && !it.isNull("egressSeen") }?.optJSONObject("egressSeen")?.let(EgressSeen::parse),
                    // ABSENT AND NULL STAY NULL: no Allow on a machine that has not said.
                    egressAllowed = health?.takeIf { it.has("egressAllowed") && !it.isNull("egressAllowed") }?.optJSONObject("egressAllowed")?.let(EgressAllowed::parse),
                    // ABSENT AND NULL STAY NULL, and so does anything that is
                    // not a boolean: no row, rather than a guess at one.
                    egressLan = health?.takeIf { it.has("egressLan") && !it.isNull("egressLan") }?.opt("egressLan") as? Boolean,
                    // ABSENT STAYS NULL: cannot tell, never "signed out".
                    engineSignins = health?.optJSONArray("engineSignins")?.let { arr ->
                        (0 until arr.length()).mapNotNull { i ->
                            arr.optJSONObject(i)?.let { e ->
                                val member = if (e.isNull("member")) "" else e.optString("member")
                                val engine = if (e.isNull("engine")) "" else e.optString("engine")
                                // A PERSON'S OWN, from protocol 25: no member,
                                // and the machine's name for its owner.
                                val owner = if (e.isNull("owner")) "" else e.optString("owner")
                                if ((member.isBlank() && !owner.startsWith("person.")) || engine.isBlank()) null
                                else EngineSignedInThere(member, engine, e.optLong("since", 0L).takeIf { it > 0L }, owner.takeIf { member.isBlank() })
                            }
                        }
                    },
                )
                    // NULL WHERE IT SAID NULL. From protocol 25 a machine that
                    // cannot work out what it runs sends `engines: null`
                    // (C-5), which is not a machine from before engines: read
                    // as the empty list above, it would be drawn as Claude
                    // Code alone, a claim nobody made.
                    .let { parsed -> if (health != null && health.has("engines") && health.isNull("engines")) parsed.copy(engines = null) else parsed }
            }
        }
            // What each box speaks, for whether this phone signs for the fleet
            // (SigningFleet): null for one that has not said, which counts as
            // older. Only from a list that was read: a failure is no answer.
            .onSuccess { hosts -> SigningFleet.heardBoxes(settings.coordinatorUrl, hosts.associate { it.hostId to it.protocol }) }
            .getOrDefault(emptyList())
    }

    /**
     * The fleet this phone signs for when what it signs can reach [boxes]
     * (`["*"]` for wherever the fleet places it), or null to sign v1, as before
     * protocol 27. [SigningFleet] has the rule; this asks the fleet for what it
     * has not said in the last ten minutes. A read that fails is no answer,
     * and then nothing is signed for a fleet (C-5).
     */
    suspend fun signingFleet(boxes: List<String>): String? {
        val here = settings.coordinatorUrl
        // A FAILED READ IS NOT "NO FLEET": nothing is recorded, nothing is
        // signed for a fleet this once (C-5), and the next ask tries again.
        if (!SigningFleet.knowsFleet(here)) me()
        val fleet = SigningFleet.fleet(here) ?: return null
        if (!SigningFleet.knowsBoxes(here)) fleetHosts()
        return SigningFleet.choose(fleet, SigningFleet.speaks(boxes, here))
    }

    /**
     * The fleets a grant to [boxes] is made for, one grant each
     * ([SigningFleet.forms]): for every box, both ways while any is older than
     * 27; for boxes named, the one way [signingFleet] chooses for them.
     */
    suspend fun signingFleets(boxes: List<String>): List<String?> {
        if ("*" !in boxes) return listOf(signingFleet(boxes))
        val here = settings.coordinatorUrl
        // A FAILED READ IS NOT "NO FLEET": nothing is recorded, nothing is
        // signed for a fleet this once (C-5), and the next ask tries again.
        if (!SigningFleet.knowsFleet(here)) me()
        val fleet = SigningFleet.fleet(here) ?: return listOf(null)
        if (!SigningFleet.knowsBoxes(here)) fleetHosts()
        return SigningFleet.forms(fleet, SigningFleet.speaks(boxes, here))
    }

    /**
     * What a request the fleet places is delegated with, signed for [fleet]
     * (null is v1): exactly this verb with exactly these parameters, to
     * whichever box it lands on, for ten minutes; and a start held until the
     * machine a provision makes has joined, for an hour, over the fields the
     * coordinator keeps of it. A start as a member names that member.
     */
    private fun placedGrants(fleet: String?, verb: String, match: Map<String, Any>, startsAs: String, extra: Map<String, Any>): List<JSONObject> {
        val signing = DeviceSigning(settings, fleet)
        val made = mutableListOf<JSONObject>()
        signing.delegation(
            listOf(verb), listOf("*"), match, 600_000L,
            if (startsAs.isEmpty()) emptyList() else listOf(startsAs),
        )?.let { made.add(it) }
        val start = extra["start"] as? JSONObject
        if (verb == "provision" && start != null) {
            // Over what the fleet keeps of it, a checkpoint setting included.
            val kept = HELD_START_KEYS
                .mapNotNull { k -> start.optString(k).takeIf { it.isNotEmpty() && start.has(k) }?.let { k to it } }.toMap()
            signing.delegation(listOf("start"), listOf("*"), kept, 3_600_000L)?.let { made.add(it) }
        }
        return made
    }

    /**
     * Grants made the other way beside the ones a request carries, kept for
     * this person ahead of it (`POST /api/delegations`), so the request stays
     * within the two grants the fleet keeps from one. A grant that is not
     * kept, the fleet's allowance being full, leaves the boxes it was for to
     * refuse what it would have carried, as before it was made.
     */
    private fun keepBeside(grants: List<JSONObject>) {
        for (d in grants) runCatching { post("/api/delegations", JSONObject().put("delegation", d)) }
    }

    /** Keep one grant for this person (`POST /api/delegations`), with what the fleet said. */
    private fun keepGrant(d: JSONObject): JSONObject = post("/api/delegations", JSONObject().put("delegation", d))

    /**
     * Never throws and never half-parses: a malformed row is dropped, because a
     * picker missing one provider is recoverable and a crash on the settings
     * screen is not.
     */
    private fun parseConnections(o: JSONObject?): Connections? {
        if (o == null) return null
        val catalogue = o.optJSONArray("catalogue")
        val connected = o.optJSONArray("connected")
        return Connections(
            catalogue = (0 until (catalogue?.length() ?: 0)).mapNotNull { i ->
                catalogue?.optJSONObject(i)?.let { c ->
                    val provider = c.optString("provider")
                    if (provider.isBlank()) return@let null
                    val env = c.optJSONArray("env")
                    Connections.Available(
                        provider = provider,
                        label = c.optString("label", provider),
                        // optString turns a JSON null into the string "null",
                        // which would be rendered as a link somebody could tap.
                        url = c.optString("url").takeIf { it.isNotBlank() && it != "null" },
                        hint = c.optString("hint", ""),
                        env = (0 until (env?.length() ?: 0)).mapNotNull { k -> env?.optString(k) },
                        wants = c.optJSONArray("wants")?.let { w ->
                            (0 until w.length()).mapNotNull { k -> w.optString(k).takeIf { it.isNotBlank() } }
                        } ?: emptyList(),
                        flow = c.optString("flow").takeIf { it.isNotBlank() && it != "null" },
                    )
                }
            },
            connected = (0 until (connected?.length() ?: 0)).mapNotNull { i ->
                connected?.optJSONObject(i)?.let { c ->
                    val provider = c.optString("provider")
                    if (provider.isBlank()) return@let null
                    Connections.Linked(
                        provider = provider,
                        label = c.optString("label").takeIf { it.isNotBlank() && it != "null" },
                        account = c.optString("account").takeIf { it.isNotBlank() && it != "null" },
                        updatedAt = c.optLong("updatedAt", 0L),
                        // has("missing") distinguishes null — "cannot tell" —
                        // from an empty array, which means "checked, nothing
                        // missing". optJSONArray alone collapses the two.
                        missing = if (!c.has("missing") || c.isNull("missing")) null
                        else c.optJSONArray("missing")?.let { m ->
                            (0 until m.length()).mapNotNull { k -> m.optString(k).takeIf { it.isNotBlank() } }
                        } ?: emptyList(),
                        needsReconnect = c.optBoolean("needsReconnect"),
                        // A window the host did not send, or sent as null,
                        // stays null rather than reading as 0% used.
                        usage = c.optJSONObject("usage")?.let { u ->
                            fun window(o: JSONObject?, key: String): UsageReport.Window? =
                                o?.optJSONObject(key)?.let { w ->
                                    UsageReport.Window(
                                        used = w.takeIf { it.has("used") && !it.isNull("used") }?.optDouble("used"),
                                        resetsAt = w.optLong("resetsAt", 0L).takeIf { it > 0L },
                                    )
                                }
                            val w = u.optJSONObject("windows")
                            UsageReport(
                                checkedAt = u.optLong("checkedAt", 0L).takeIf { it > 0L },
                                windows = w?.let {
                                    UsageReport.Windows(
                                        fiveHour = window(it, "fiveHour"),
                                        sevenDay = window(it, "sevenDay"),
                                        sevenDayOpus = window(it, "sevenDayOpus"),
                                        sevenDaySonnet = window(it, "sevenDaySonnet"),
                                    )
                                },
                                why = u.optString("why").takeIf { it.isNotBlank() && it != "null" },
                            )
                        },
                    )
                }
            },
        )
    }

    /** A number the host sent, or null when it sent none — never optLong's 0. */
    private fun longOrNull(o: JSONObject, key: String): Long? =
        if (o.has(key) && !o.isNull(key)) o.optLong(key) else null

    private fun parseSessions(array: JSONArray?): List<Session> {
        if (array == null) return emptyList()
        return (0 until array.length()).mapNotNull { i ->
            val o = array.optJSONObject(i) ?: return@mapNotNull null
            Session(
                name = o.optString("name"),
                title = o.optString("title").takeIf { it.isNotBlank() && it != "null" },
                status = o.optString("status", "unknown"),
                hostId = o.optString("hostId").takeIf { it.isNotBlank() },
                rcUrl = o.optString("rcUrl").takeIf { it.isNotBlank() && it != "null" },
                resumable = o.optBoolean("resumable", o.optString("uuid").isNotBlank()),
                cwd = o.optString("cwd").takeIf { it.isNotBlank() && it != "null" },
                startedAt = o.optLong("startedAt").takeIf { it > 0 },
                account = o.optString("account").takeIf { it.isNotBlank() && it != "null" },
                prompt = o.optJSONObject("prompt")?.let { pr ->
                    val opts = pr.optJSONArray("options")
                    Prompt(
                        id = pr.optString("id").takeIf { it.isNotBlank() },
                        question = pr.optString("question").takeIf { it.isNotBlank() && it != "null" },
                        options = if (opts == null) emptyList() else (0 until opts.length()).mapNotNull { k ->
                            opts.optJSONObject(k)?.let { Prompt.Option(it.optInt("index"), it.optString("label")) }
                        },
                    )
                },
                idleSince = o.optLong("idleSince").takeIf { it > 0 },
                atRest = o.optBoolean("atRest"),
                // A count the host read, or null — never 0 for a missing key:
                // optLong would read absent as 0, and "empty window" is a
                // claim the host did not make.
                context = o.optJSONObject("context")?.let { c ->
                    Session.ContextUsage(
                        tokens = c.takeIf { it.has("tokens") && !it.isNull("tokens") }?.optLong("tokens"),
                        model = c.optString("model").takeIf { it.isNotBlank() && it != "null" },
                    )
                },
                // Each number null when absent, never optLong's 0: a session
                // that "worked 0m" or "cost $0.00" is a claim the host did not
                // make.
                awaitingSince = longOrNull(o, "awaitingSince")?.takeIf { it > 0 },
                phases = o.optJSONObject("phases")?.let { p ->
                    Session.Phases(
                        since = longOrNull(p, "since"),
                        current = p.optString("current").takeIf { it.isNotBlank() && it != "null" },
                        currentSince = longOrNull(p, "currentSince"),
                        workingMs = longOrNull(p, "workingMs"),
                        awaitingMs = longOrNull(p, "awaitingMs"),
                        readyMs = longOrNull(p, "readyMs"),
                    )
                },
                spent = o.optJSONObject("spent")?.let { s ->
                    Session.Spent(
                        usd = s.takeIf { it.has("usd") && !it.isNull("usd") }?.optDouble("usd")?.takeIf { !it.isNaN() },
                        complete = s.optBoolean("complete", false),
                        outputTokens = longOrNull(s, "outputTokens"),
                        asOf = longOrNull(s, "asOf"),
                    )
                },
                archive = o.optString("archive").takeIf { it.isNotBlank() && it != "null" },
                archiveAt = o.optLong("archiveAt").takeIf { it > 0 },
                // `has` first, for the same reason as everywhere else: a
                // missing field read as false would be "the push failed".
                archiveOk = if (o.has("archiveOk") && !o.isNull("archiveOk")) o.optBoolean("archiveOk") else null,
                archiveText = o.optString("archiveText").takeIf { it.isNotBlank() && it != "null" },
                // ITS CHECKPOINT COMMITS. `has` first for every one that is
                // not a word: a missing number is not zero, and a missing
                // `checkpointOk` is not "the push failed".
                checkpointBranch = o.optString("checkpointBranch").takeIf { it.isNotBlank() && it != "null" },
                checkpointEvery = if (o.has("checkpointEvery") && !o.isNull("checkpointEvery")) o.optInt("checkpointEvery") else null,
                checkpointPublic = if (o.has("checkpointPublic") && !o.isNull("checkpointPublic")) o.optBoolean("checkpointPublic") else null,
                checkpointRepo = o.optString("checkpointRepo").takeIf { it.isNotBlank() && it != "null" },
                checkpointAt = o.optLong("checkpointAt").takeIf { it > 0 },
                checkpointOk = if (o.has("checkpointOk") && !o.isNull("checkpointOk")) o.optBoolean("checkpointOk") else null,
                checkpointPushedAt = o.optLong("checkpointPushedAt").takeIf { it > 0 },
                checkpointCommit = o.optString("checkpointCommit").takeIf { it.isNotBlank() && it != "null" },
                checkpointText = o.optString("checkpointText").takeIf { it.isNotBlank() && it != "null" },
                memberName = o.optString("memberName").takeIf { it.isNotBlank() && it != "null" },
                taskId = o.optString("taskId").takeIf { it.isNotBlank() && it != "null" },
                taskBranch = o.optString("taskBranch").takeIf { it.isNotBlank() && it != "null" },
                // NULL WHEN ITS MACHINE NAMED NO ENGINES, and an empty list
                // the same: that session is Claude Code, as before, and
                // nothing about an engine is drawn for it.
                engines = parseEngineChoices(o.optJSONArray("engines")).takeIf { it.isNotEmpty() },
                // `has` first: optInt would read a missing index as 0, which
                // is "on its first engine", and nobody said so.
                engineAt = if (o.has("engineAt") && !o.isNull("engineAt")) o.optInt("engineAt", -1).takeIf { it >= 0 } else null,
                engineLog = o.optJSONArray("engineLog")?.let { log ->
                    (0 until log.length()).mapNotNull { i ->
                        log.optJSONObject(i)?.let { m ->
                            Session.EngineMove(
                                at = longOrNull(m, "at")?.takeIf { it > 0 },
                                from = m.optString("from").takeIf { it.isNotBlank() && it != "null" },
                                to = m.optString("to").takeIf { it.isNotBlank() && it != "null" },
                                reason = m.optString("reason").takeIf { it.isNotBlank() && it != "null" },
                            )
                        }
                    }
                } ?: emptyList(),
                turn = o.optJSONObject("turn")?.let { t ->
                    Session.Turn(
                        engine = t.optString("engine").takeIf { it.isNotBlank() && it != "null" },
                        reason = t.optString("reason").takeIf { it.isNotBlank() && it != "null" },
                        detail = t.optString("detail").takeIf { it.isNotBlank() && it != "null" },
                        model = t.optString("model").takeIf { it.isNotBlank() && it != "null" },
                        resetsAt = longOrNull(t, "resetsAt")?.takeIf { it > 0 },
                    )
                },
                tree = o.optString("tree").takeIf { it.isNotBlank() && it != "null" },
                // `has` first: optInt would read a missing depth as 0.
                treeDepth = if (o.has("treeDepth") && !o.isNull("treeDepth")) o.optInt("treeDepth", 0).takeIf { it > 0 } else null,
                treeParent = o.optString("treeParent").takeIf { it.isNotBlank() && it != "null" },
                // Held to its words, and anything else Unknown (Egress.kt).
                egress = Egress.word(Egress.FACTS, o.takeIf { it.has("egress") && !it.isNull("egress") }?.optString("egress")),
                // Each only as the thing it is: a real yes or no, a whole
                // number. `optBoolean` would read a missing field as false,
                // which for maySend is right by luck and for the others
                // would turn "did not say" into an answer.
                maySend = o.opt("maySend") as? Boolean,
                queuedMessages = (o.opt("queuedMessages") as? Int)?.takeIf { it >= 0 },
                interruptible = o.opt("interruptible") as? Boolean,
                midTurn = (o.opt("atRest") as? Boolean)?.let { !it },
            )
        }
    }

    private fun parseRunnerRepoSetting(json: JSONObject): RunnerRepoSetting {
        /** `has` first: optBoolean turns a missing or null field into false,
         * and "nobody could tell" is not "no". */
        fun maybe(o: JSONObject, key: String): Boolean? =
            if (o.has(key) && !o.isNull(key)) o.optBoolean(key) else null
        fun words(o: JSONObject, key: String): List<String> =
            o.optJSONArray(key)?.let { a -> (0 until a.length()).mapNotNull { i -> a.optString(i).takeIf { it.isNotBlank() } } }
                ?: emptyList()
        fun text(o: JSONObject, key: String): String? = o.optString(key).takeIf { it.isNotBlank() && it != "null" }
        val check = json.optJSONObject("runnerRepo")?.let { c ->
            RunnerRepoCheck(
                repo = c.optString("repo"),
                isPublic = maybe(c, "public"),
                installed = maybe(c, "installed"),
                actionsWrite = maybe(c, "actionsWrite"),
                platforms = words(c, "platforms"),
                missing = words(c, "missing"),
                ok = c.optBoolean("ok", false),
                message = c.optString("message"),
            )
        }
        return RunnerRepoSetting(
            ok = maybe(json, "ok"),
            repo = text(json, "repo"),
            fleet = text(json, "fleet"),
            text = text(json, "text"),
            runnerRepo = check,
            large = maybe(json, "large"),
            fleetLarge = maybe(json, "fleetLarge"),
        )
    }

    private fun post(path: String, body: JSONObject, authenticated: Boolean = true): JSONObject =
        send("POST", path, body, authenticated)

    private fun get(path: String): JSONObject = send("GET", path, null)

    /**
     * Somewhere cleartext cannot escape to: the device, or the emulator's route
     * to the machine hosting it.
     *
     * A TAILNET ADDRESS IS NOT ON THIS LIST, deliberately. WireGuard encrypts
     * it, which is a good argument at the wrong layer — the app cannot tell a
     * tailnet IP from anything else in that range, and Tailscale issues real
     * HTTPS certificates for ts.net names anyway. `tailscale cert` serves that
     * workflow; an exception here would serve every other plain-http address
     * too.
     */
    private fun isLocal(host: String?): Boolean = when (host?.lowercase()) {
        "localhost", "127.0.0.1", "::1", "[::1]", "10.0.2.2" -> true
        else -> false
    }

    private fun send(
        method: String,
        path: String,
        body: JSONObject?,
        authenticated: Boolean = true,
    ): JSONObject {
        val (status, text) = exchange(method, path, body, authenticated)
        return runCatching { JSONObject(text) }
            .getOrElse { throw IllegalStateException("Unexpected reply (HTTP $status)") }
    }

    /**
     * [send], with the status beside the body, for the callers that have to
     * tell a route this coordinator does not have (404), or a refusal, from
     * its answer.
     */
    private fun exchange(
        method: String,
        path: String,
        body: JSONObject?,
        authenticated: Boolean = true,
    ): Pair<Int, String> {
        val base = settings.coordinatorUrl.trimEnd('/')
        val url = URL("$base$path")
        // NOT OVER CLEARTEXT — see res/xml/network_security_config.xml, which
        // enforces the same rule one layer down. Both exist because they fail
        // differently: the platform refuses the socket with a stack trace, and
        // this refuses the request with a sentence somebody can act on.
        if (!url.protocol.equals("https", ignoreCase = true) && !isLocal(url.host)) {
            throw IllegalStateException(
                "Refusing to send your credential over plain http. Use https:// for ${url.host}.",
            )
        }
        val connection = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = method
            doOutput = body != null
            // Long, because a `start` waits out the Remote Control check on the
            // host — up to about twenty seconds — and a short timeout here
            // reports a working fleet as unreachable.
            connectTimeout = 15_000
            readTimeout = 120_000
            setRequestProperty("content-type", "application/json")
            if (authenticated && settings.credential.isNotBlank()) {
                setRequestProperty("authorization", "Bearer ${settings.credential}")
                // AN ADMIN SEEING THE FLEET AS A MEMBER: the coordinator answers
                // this as a member's request, so every list and refusal is the
                // one a member gets, not an imitation of it drawn here.
                if (settings.viewAsMember) setRequestProperty("x-fleetwright-view", "member")
            }
        }
        if (body != null) connection.outputStream.use { it.write(body.toString().toByteArray()) }
        val status = connection.responseCode
        val text = (if (status in 200..299) connection.inputStream else connection.errorStream)
            ?.bufferedReader()?.use { it.readText() } ?: ""
        if (status == 401) {
            // A credential is revoked by somebody deliberately removing this
            // device. Clearing it here is what turns "every request fails" into
            // "sign in again", which is the actual remedy.
            if (authenticated && settings.credential.isNotBlank()) {
                settings.credential = ""
                settings.signedInAs = ""
                throw IllegalStateException("This device is no longer allowed in. Sign in again.")
            }
            throw IllegalStateException(
                runCatching { JSONObject(text).optString("text") }.getOrNull()?.ifBlank { null }
                    ?: "That was refused.",
            )
        }
        return status to text
    }
}

private const val SETTINGS_PREFS = "fleetwright-settings"
private const val LEGACY_SETTINGS_PREFS = "agent-fleet"

/**
 * The settings file, carried over from its name before the rename the first
 * time it is opened. Every type SharedPreferences can hold is copied; the old
 * file is cleared only after the copy has been committed, so a crash between
 * the two leaves the settings in both places rather than in neither.
 */
private fun migrated(context: Context): android.content.SharedPreferences {
    val prefs = context.getSharedPreferences(SETTINGS_PREFS, Context.MODE_PRIVATE)
    val legacy = context.getSharedPreferences(LEGACY_SETTINGS_PREFS, Context.MODE_PRIVATE)
    if (prefs.all.isNotEmpty() || legacy.all.isEmpty()) return prefs
    val edit = prefs.edit()
    for ((key, value) in legacy.all) {
        when (value) {
            is String -> edit.putString(key, value)
            is Boolean -> edit.putBoolean(key, value)
            is Int -> edit.putInt(key, value)
            is Long -> edit.putLong(key, value)
            is Float -> edit.putFloat(key, value)
            is Set<*> -> edit.putStringSet(key, value.filterIsInstance<String>().toSet())
        }
    }
    if (edit.commit()) legacy.edit().clear().apply()
    return prefs
}

/**
 * Where the coordinator is and how to authenticate to it.
 *
 * §5 is explicit that a credential must never be baked into an app binary — it
 * is public the moment somebody pulls the APK — so this is entered once and
 * kept on the device.
 */
class Settings(context: Context) {
    // The file name, NOT a label. Renaming it orphans the settings on every
    // phone that already has the app — a stored URL and credential silently
    // gone, on the one screen where losing input costs the most. So when it
    // WAS renamed (it was "agent-fleet" before the project was Fleetwright
    // everywhere), the old file is copied across once, the first time this
    // runs, and only then emptied. Not "fleetwright": SessionKind already has
    // that file, and two owners of one file is how a key gets overwritten.
    /**
     * Where a pool's page is kept as it was last seen (Manage.savedPage): app
     * storage that Android leaves out of backups, never preferences.
     */
    val poolPages: java.io.File = java.io.File(context.noBackupFilesDir, "pool-pages")
    private val prefs = migrated(context)

    /** Not sensitive: an origin, and the app talks to no other. */
    /**
     * Normalised on BOTH sides of the store: on write so nothing malformed is
     * ever persisted, and on read so a value written by an older build — which
     * predates the tidying — cannot reach an HTTP client unrepaired.
     */
    var coordinatorUrl: String
        get() = CoordinatorUrl.normalise(prefs.getString("coordinatorUrl", "") ?: "")
        set(value) = prefs.edit().putString("coordinatorUrl", CoordinatorUrl.normalise(value)).apply()

    /**
     * Where this app was pointed before somebody tapped into the demo, so that
     * leaving puts them back rather than making them re-type a URL to undo a tap.
     */
    var urlBeforeDemo: String
        get() = prefs.getString("urlBeforeDemo", "") ?: ""
        set(value) = prefs.edit().putString("urlBeforeDemo", value.trim()).apply()

    /**
     * This device's own credential, encrypted with a key held in the Android
     * Keystore that never leaves it.
     *
     * The same reasoning as the iOS keychain: this credential can start and
     * stop sessions on every machine in the fleet. MODE_PRIVATE keeps other
     * apps out on a healthy device, but the file is plain text on disk —
     * readable with root, in some backup configurations, and by anything that
     * gets at the data directory. The ciphertext is still kept in
     * SharedPreferences; only the key is special, and it is not extractable.
     *
     * NOTHING IS CARRIED OVER from the build that asked for an admin token.
     * That token was the fleet's break-glass credential and every phone had the
     * same one; silently promoting it to this device's credential would
     * preserve exactly what this replaces. It is deleted, and the app asks the
     * person to sign in.
     */
    var credential: String
        get() = prefs.getString("credential.enc", null)?.let { decrypt(it) } ?: ""
        set(value) {
            val trimmed = value.trim()
            prefs.edit().apply {
                if (trimmed.isEmpty()) remove("credential.enc") else putString("credential.enc", encrypt(trimmed))
                // Swept on every write, so an upgrade removes the old one the
                // first time anybody signs in.
                remove("apiToken")
                remove("apiToken.enc")
            }.apply()
        }

    /**
     * This phone's own GitHub sign-in (PhoneGitHub), encrypted under the same
     * Keystore key as the fleet credential: a token that starts your runners.
     */
    var githubSignIn: String
        get() = prefs.getString("githubSignIn.enc", null)?.let { decrypt(it) } ?: ""
        set(value) {
            prefs.edit().apply {
                if (value.isBlank()) remove("githubSignIn.enc") else putString("githubSignIn.enc", encrypt(value))
            }.apply()
        }

    /**
     * The minting Worker's public key, as whoever runs the fleet gave it to
     * you. Not a secret: it is what this phone checks before sealing anything.
     */
    var minterPin: String
        get() = prefs.getString("minterPin", "") ?: ""
        set(value) = prefs.edit().putString("minterPin", value.trim()).apply()

    /**
     * An admin looking at the fleet as a member would, sent with every request
     * (see `send`). Kept across launches, and said on the session list, so an
     * admin cannot forget they are in it. Cleared with the credential.
     */
    var viewAsMember: Boolean
        get() = prefs.getBoolean("viewAsMember", false)
        set(value) = prefs.edit().putBoolean("viewAsMember", value).apply()

    /**
     * "Not now" on the Claude setup card on Sessions, remembered on this phone:
     * a card that cannot be put away is a card people learn not to read.
     */
    var claudeSetupPutOff: Boolean
        get() = prefs.getBoolean("claudeSetupPutOff", false)
        set(value) = prefs.edit().putBoolean("claudeSetupPutOff", value).apply()

    /**
     * A secret kept by name, encrypted under the same Keystore key as the
     * fleet credential: a hypervisor's token, and the key it comes back to
     * (XoHandoff). An empty value removes it.
     */
    fun putSecret(name: String, value: String) {
        prefs.edit().apply {
            if (value.isEmpty()) remove("secret.$name.enc") else putString("secret.$name.enc", encrypt(value))
        }.apply()
    }

    fun secret(name: String): String? = prefs.getString("secret.$name.enc", null)?.let { decrypt(it) }

    /**
     * EVERY HYPERVISOR CREDENTIAL THIS PHONE HOLDS, GONE: what signing out
     * does (YouScreen). They are kept by address, not by account: the pool
     * tokens setup sealed to this phone (`secret.hypervisor.*`), the admin
     * sign-ins kept behind the fingerprint (`xoSaved.*`), the keys a running
     * setup's token or line comes back to, a Proxmox node's root password
     * while a run is followed, the secrets this phone lets a pool's own
     * machines in with (`holderSecrets.*`), and the lists that name them.
     * Signing out removed the fleet credential and left all of that, so the
     * next person to sign in on this phone could reach every pool the last
     * one had, phone-direct and past the coordinator (docs/manage.md). A
     * pool kept in the fleet is still in its owner's vault; one kept only
     * here is set up again.
     */
    fun forgetHypervisors() {
        val prefixes = listOf(
            "secret.hypervisor.", "secret.xosetup-reply.", "secret.pvesetup-reply.",
            "secret.pvedirect-password.", "secret.pvedirect-line.", "xoSaved.", "holderSecrets.",
            "secret.proxmox-record.", "secret.ssh-phone-key", "secret.ssh-host-keys",
        )
        val whole = setOf("xoHeld", "xoPending", "pveDirectPending", "pvePending", "xoVia", "xoLooked", "pveHeld")
        val gone = prefs.all.keys.filter { k -> k in whole || prefixes.any { k.startsWith(it) } }
        prefs.edit().apply { gone.forEach { remove(it) } }.apply()
    }

    /**
     * The Xen Orchestra addresses this phone keeps a token for, as XoHandoff
     * writes them: a JSON array of strings. Not a secret: the token is kept
     * apart, encrypted, and this is the list Machines shows them from.
     */
    var xoHeld: String
        get() = prefs.getString("xoHeld", "") ?: ""
        set(value) = prefs.edit().apply { if (value.isEmpty()) remove("xoHeld") else putString("xoHeld", value) }.apply()

    /**
     * The Proxmox VE addresses this phone keeps the cluster's record for, as
     * ProxmoxKept writes them: a JSON array of strings. Not a secret: the
     * record is kept apart, encrypted.
     */
    var pveHeld: String
        get() = prefs.getString("pveHeld", "") ?: ""
        set(value) = prefs.edit().apply { if (value.isEmpty()) remove("pveHeld") else putString("pveHeld", value) }.apply()

    /** The hypervisor setups still owed a token, as XoHandoff writes them. Not a secret. */
    var xoPending: String
        get() = prefs.getString("xoPending", "") ?: ""
        set(value) = prefs.edit().apply { if (value.isEmpty()) remove("xoPending") else putString("xoPending", value) }.apply()

    /** The Proxmox VE runs this phone started on a node and still follows, as ProxmoxDirectHandoff writes them. Not a secret. */
    var pveDirectPending: String
        get() = prefs.getString("pveDirectPending", "") ?: ""
        set(value) = prefs.edit().apply { if (value.isEmpty()) remove("pveDirectPending") else putString("pveDirectPending", value) }.apply()

    /** The Proxmox VE setups still owed a line, as ProxmoxThroughHandoff writes them. Not a secret. */
    var pvePending: String
        get() = prefs.getString("pvePending", "") ?: ""
        set(value) = prefs.edit().apply { if (value.isEmpty()) remove("pvePending") else putString("pvePending", value) }.apply()

    /**
     * The machine that last got through to each Xen Orchestra address, as
     * XoSaved writes it: a JSON object of address to host. Not a secret.
     */
    var xoVia: String
        get() = prefs.getString("xoVia", "") ?: ""
        set(value) = prefs.edit().apply { if (value.isEmpty()) remove("xoVia") else putString("xoVia", value) }.apply()

    /**
     * The public key the last registration with one sent
     * (PushKey.forRegistration). Not a secret: it is the half the
     * coordinator already holds. It goes with the app, as the Keystore entry
     * does.
     */
    internal var pushKeySent: String?
        get() = prefs.getString("pushKeySent", null)
        set(value) = prefs.edit().apply { if (value == null) remove("pushKeySent") else putString("pushKeySent", value) }.apply()

    /**
     * Registrations in a row the push key failed, and when the first was
     * (PushKey.forRegistration, PushKeyRule). Null once one gets as far as
     * the key. Not a secret: two numbers.
     */
    internal var pushKeyFailures: PushKeyRule.Failures?
        get() = prefs.getInt("pushKeyFailures", 0).takeIf { it > 0 }
            ?.let { PushKeyRule.Failures(it, prefs.getLong("pushKeyFirstFailure", 0L)) }
        set(value) = prefs.edit().apply {
            if (value == null) {
                remove("pushKeyFailures")
                remove("pushKeyFirstFailure")
            } else {
                putInt("pushKeyFailures", value.count)
                putLong("pushKeyFirstFailure", value.firstAt)
            }
        }.apply()

    /**
     * What this phone knows about opening what is sealed to it
     * (PushKeyRule.Evidence): written by PushKey after each registration and
     * each sealed notification, read by You. Null until it has learnt
     * anything. Not a secret: a word and a time.
     */
    internal var pushKeyEvidence: PushKeyRule.Evidence?
        get() {
            if (!prefs.contains("pushKeyEvidenceAt")) return null
            val doubt = prefs.getString("pushKeyDoubt", null)
                ?.let { name -> PushKeyRule.Doubt.entries.firstOrNull { it.name == name } }
            return PushKeyRule.Evidence(doubt, prefs.getLong("pushKeyEvidenceAt", 0L))
        }
        set(value) = prefs.edit().apply {
            if (value == null) {
                remove("pushKeyEvidenceAt")
                remove("pushKeyDoubt")
            } else {
                putLong("pushKeyEvidenceAt", value.at)
                if (value.doubt == null) remove("pushKeyDoubt") else putString("pushKeyDoubt", value.doubt.name)
            }
        }.apply()

    /**
     * When this phone last looked at each pool it manages directly, as Manage
     * writes it: a JSON object of address to epoch milliseconds. Not a secret;
     * it is what the screen says in place of a picture nobody is watching.
     */
    var xoLooked: String
        get() = prefs.getString("xoLooked", "") ?: ""
        set(value) = prefs.edit().apply { if (value.isEmpty()) remove("xoLooked") else putString("xoLooked", value) }.apply()

    /**
     * A Xen Orchestra sign-in the person chose to keep, as XoSaved sealed it
     * under its own fingerprint-bound key: ciphertext here, and nothing this
     * class can open. An empty value removes it.
     */
    fun xoSaved(address: String): String? = prefs.getString("xoSaved.$address", null)

    fun putXoSaved(address: String, sealed: String) {
        prefs.edit().apply { if (sealed.isEmpty()) remove("xoSaved.$address") else putString("xoSaved.$address", sealed) }.apply()
    }

    /**
     * The secrets this phone gave policy jobs for pools' own machines at
     * [address], newest first, each encrypted to HolderJoin's Keystore key:
     * ciphertext here, and nothing this class can open.
     */
    fun holderSecrets(address: String): List<String> = runCatching {
        val a = JSONArray(prefs.getString("holderSecrets.$address", "[]") ?: "[]")
        (0 until a.length()).map { a.getString(it) }
    }.getOrDefault(emptyList())

    fun putHolderSecrets(address: String, sealed: List<String>) {
        prefs.edit().apply {
            if (sealed.isEmpty()) remove("holderSecrets.$address") else putString("holderSecrets.$address", JSONArray(sealed).toString())
        }.apply()
    }

    /** Who this device is signed in as. Not a secret — it is displayed. */
    var signedInAs: String
        get() = prefs.getString("signedInAs", "") ?: ""
        set(value) = prefs.edit().putString("signedInAs", value).apply()

    /**
     * Which key the minter listed for which account, as the SHA-256 of
     * "<kid> <email>" in hex (DeviceSigning.listedDigest): this phone signs
     * only for the account its key is listed under. A digest and not the pair
     * itself, because the pair put the address in the preference store a
     * second time (CodeQL, "Cleartext storage of sensitive information in an
     * application preference store"; it is there once as `signedInAs`, which
     * the app displays), and the marker only ever answers whether this pair
     * is the one listed, which a digest answers as well. The same on iOS
     * (DeviceSigning.swift).
     */
    var deviceKeyListedDigest: String
        get() = prefs.getString("deviceKeyListedDigest", "") ?: ""
        set(value) = prefs.edit().putString("deviceKeyListedDigest", value).apply()

    /** The pair itself, as it was kept before the digest: removed the next time listing is considered, so an upgraded phone does not carry it on. */
    fun forgetDeviceKeyListedPair() = prefs.edit().remove("deviceKeyListed").apply()

    /** When listing this phone's key was last tried, so a minter that is down is not asked on every tap. */
    var deviceKeyListTriedAt: Long
        get() = prefs.getLong("deviceKeyListTriedAt", 0L)
        set(value) = prefs.edit().putLong("deviceKeyListTriedAt", value).apply()

    /** When the delegations for keeping machines ready were last signed again (Fleet.renewKeepReady). */
    var keepReadyRenewedAt: Long
        get() = prefs.getLong("keepReadyRenewedAt", 0L)
        set(value) = prefs.edit().putLong("keepReadyRenewedAt", value).apply()

    /**
     * Reachable AND allowed in. Both matter: a URL with no credential gets a
     * 401 on every call, which reads as a broken fleet rather than as a phone
     * that has not signed in.
     */
    val configured: Boolean get() = coordinatorUrl.isNotBlank() && credential.isNotBlank()
    val hasCoordinator: Boolean get() = coordinatorUrl.isNotBlank()

    // --- AES-GCM with a non-extractable Keystore key -------------------------
    //
    // No dependency, in keeping with the rest of this app. androidx.security's
    // EncryptedSharedPreferences would do the same job, but it has sat in alpha
    // for years and is a large surface for one string.

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getEntry(KEY_ALIAS, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                // Deliberately NOT setUserAuthenticationRequired: a push
                // notification has to be actionable on a locked phone, which is
                // the entire point of the app.
                .build(),
        )
        return generator.generateKey()
    }

    /** iv:ciphertext, both base64. The IV is not a secret and must not repeat. */
    private fun encrypt(value: String): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key())
        val bytes = cipher.doFinal(value.toByteArray())
        return Base64.encodeToString(cipher.iv, Base64.NO_WRAP) + ":" +
            Base64.encodeToString(bytes, Base64.NO_WRAP)
    }

    private fun decrypt(stored: String): String? = runCatching {
        val (iv, body) = stored.split(":", limit = 2)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(
            Cipher.DECRYPT_MODE,
            key(),
            GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)),
        )
        String(cipher.doFinal(Base64.decode(body, Base64.NO_WRAP)))
    }.getOrNull() // A key lost to a backup restore or a reinstall means re-entering the token, not a crash.

    private companion object {
        const val KEY_ALIAS = "fleetwright.credential"
    }
}

/**
 * What the host said, with the terminal's padding off — or [nothing] when it
 * said nothing at all.
 *
 * The host stopped sending a pane of empty rows in its own change. This is
 * here because a phone in somebody's pocket talks to whatever host that fleet
 * is running, which is not always the newest one, and because trimming alone
 * would leave the opposite problem: a button that does nothing visible when it
 * is pressed. iOS spells the same rule `String.isBlank` and a `nothingSaid`
 * argument; Kotlin already has `ifEmpty`, so this is the whole of it.
 */
fun String.said(nothing: String = ""): String = trim().ifEmpty { nothing }

/** Where this person's machines come from, as a row's status: the repository
 * in use, or that none is linked. How to link one is the screen's footer, said
 * once. The same words on both phones; test/runner-repo-in-apps.test.js holds
 * them together. */
fun describeRunnerRepoSetting(saved: String?, fleet: String?): String = when {
    saved != null -> "Using $saved"
    fleet != null -> "Using the fleet's: $fleet"
    else -> "Nothing linked"
}

/** What a runner repository check found, one answer per fact. "can't tell"
 * is kept apart from "no" (C-5): a personal GitHub token cannot see whether
 * the app is installed, and that is not the same as it not being installed. */
fun describeRunnerCheck(check: Fleet.RunnerRepoCheck): String {
    fun word(value: Boolean?): String = when (value) {
        true -> "yes"
        false -> "no"
        null -> "can't tell"
    }
    val machines = if (check.platforms.isEmpty()) "none" else check.platforms.joinToString(", ")
    return "Public: ${word(check.isPublic)} · GitHub app: ${word(check.installed)} · " +
        "Actions write: ${word(check.actionsWrite)} · Machines: $machines"
}

/**
 * "5h 42% · resets in 2h · 7d 12%", or the reason there is no number.
 *
 * EVERY FIGURE IS THE ENDPOINT'S. The percentages are what the account's own
 * usage endpoint said, the reset is its timestamp with the phone doing the
 * arithmetic, and a report with no answer says so in the host's words rather
 * than drawing 0% — which would be the one reading worse than nothing. Drawn
 * under "connected as you@…" on the credentials sheet: an account's fact, on
 * the account's row, once. Same words as iOS, held equal by
 * test/context-and-usage-in-apps.test.js.
 */
fun describeUsage(report: Fleet.UsageReport, now: Long = System.currentTimeMillis()): String {
    val windows = report.windows ?: return buildString {
        append("usage not reported")
        report.why?.takeIf { it.isNotBlank() }?.let { append(" — ").append(it) }
    }
    val parts = mutableListOf<String>()
    windows.fiveHour?.let { w ->
        w.used?.let { used ->
            parts.add("5h ${Math.round(used)}%")
            w.resetsAt?.takeIf { it > 0 }?.let { parts.add("resets in ${describeUntil(it, now)}") }
        }
    }
    windows.sevenDay?.used?.let { parts.add("7d ${Math.round(it)}%") }
    windows.sevenDayOpus?.used?.let { parts.add("Opus 7d ${Math.round(it)}%") }
    windows.sevenDaySonnet?.used?.let { parts.add("Sonnet 7d ${Math.round(it)}%") }
    if (parts.isEmpty()) return "usage not reported"
    return parts.joinToString(" · ")
}

/**
 * "now" / "9m" / "2h" / "3d" until an epoch-millisecond instant. Coarse: the
 * question is whether to wait, not when to set an alarm.
 */
fun describeUntil(epochMs: Long, now: Long = System.currentTimeMillis()): String {
    val seconds = (epochMs - now) / 1000
    return when {
        seconds <= 0 -> "now"
        seconds < 3600 -> "${maxOf(1, seconds / 60)}m"
        seconds < 86_400 -> "${seconds / 3600}h"
        else -> "${seconds / 86_400}d"
    }
}

/**
 * Where this phone lists and withdraws delegations, `?pairs=1` on both: it
 * revokes both forms of a grant made both ways at the minter
 * ([Fleet.Delegation.forms]), so it asks the fleet for one row with `twin`
 * and to withdraw both. Without it the fleet lists each form as a row and
 * withdraws only the one named, for an app that revokes one id at a time.
 * The same on iOS (Fleet.delegationPath).
 */
internal fun delegationPath(id: String? = null): String {
    if (id == null) return "/api/delegations?pairs=1"
    val encoded = id.toByteArray(Charsets.UTF_8).joinToString("") { b ->
        val c = (b.toInt() and 0xff).toChar()
        if (c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9') c.toString() else "%%%02X".format(b.toInt() and 0xff)
    }
    return "/api/delegations/$encoded?pairs=1"
}

/**
 * One row of `GET /api/delegations`: the fields iOS decodes too
 * (Fleet.Delegation).
 */
internal fun parseDelegation(o: JSONObject): Fleet.Delegation {
    val strings = { key: String -> o.optJSONArray(key)?.let { a -> (0 until a.length()).map { a.optString(it) } } ?: emptyList() }
    // `has` first: optInt would read a missing limit as 0.
    val spawn = o.optJSONObject("spawn")?.let { sp ->
        if (sp.has("depth") && sp.has("perDay")) {
            Fleet.Delegation.Spawn(sp.optInt("depth"), sp.optString("mode"), sp.optInt("perDay"), sp.optString("tree"))
        } else {
            null
        }
    }
    // AN OBJECT WITH A STRING ID AND A NUMBER FOR ITS EXPIRY, or left out
    // and the row kept, exactly as iOS decodes it (Fleet.Delegation). optLong
    // would read a missing expiry as 0, which the minter would keep for no
    // time at all, and optString would read an id of 7 as "7".
    val twin = o.optJSONObject("twin")?.let { t ->
        val twinId = t.opt("id") as? String
        val until = t.opt("expires") as? Number
        if (!twinId.isNullOrEmpty() && until != null) Fleet.Delegation.Form(twinId, until.toLong()) else null
    }
    return Fleet.Delegation(
        o.optString("id"), strings("verbs"), strings("hosts"), o.optLong("issuedAt"), o.optLong("expires"), strings("members"),
        spawn = spawn,
        sessionName = o.optJSONObject("session")?.optString("name")?.takeIf { it.isNotBlank() && it != "null" },
        twin = twin,
    )
}

/**
 * The verbs an MCP client offers that a box would want signed: what
 * src/mcp/tools.js offers by default, less `exchange` (finishing a sign-in,
 * which an MCP client never does) and `update` (restarting a box somebody else
 * is working on). Fleet.swift `mcpVerbs` is the same list.
 */
internal val MCP_DELEGATED_VERBS = listOf(
    "peek", "start", "channel", "sandbox", "secrets", "resume", "stop", "logs", "files", "readfile",
    "forget", "verify", "provision", "vmctl", "endrunner", "runnerrepo", "linkrepo", "xoprobe",
)

/**
 * The one verb the grant behind "Send messages to my sessions" names
 * (src/fleet/protocol/intent-signature.js, MCP_OWN_GRANT_VERBS). Kept apart
 * from [MCP_DELEGATED_VERBS] so that no grant covers it by accident.
 * Fleet.swift `mcpSendVerbs` is the same list.
 */
internal val MCP_SEND_VERBS = listOf("send")

/**
 * GRANTS THAT STAND ON THEIR OWN, NOT CARRIED WITH A REQUEST ([Fleet.allowMcp],
 * [Fleet.setVmStandby]): the ones asked for kept first, and the other way
 * beside them after, once those are kept. The other way round, an allowance
 * with room for one more kept the grant made without the fleet and refused the
 * one asked for (`too_many`), which left an MCP client with a grant only the
 * boxes below 27 read. Now what was asked for stands whatever happens to the
 * other, which is kept if there is room.
 *
 * A grant carried with a request (`keepBeside`) is the other way round on
 * purpose: the other form has to be kept before the request it is for
 * arrives, and both are short, which make room by giving way rather than
 * being refused (delegations.js `put`).
 *
 * [keep] keeps one and returns what the fleet answered. The answer here is the
 * first refusal of what was asked for, or what keeping the last of it said;
 * nothing beside is kept after a refusal. The same on iOS
 * (Fleet.keepAskedFirst).
 */
internal fun keepAskedFirst(asked: List<JSONObject>, beside: List<JSONObject>, keep: (JSONObject) -> JSONObject): JSONObject? {
    var said: JSONObject? = null
    for (d in asked) {
        val answer = keep(d)
        if (!answer.optBoolean("ok", false)) return answer
        said = answer
    }
    for (d in beside) runCatching { keep(d) }
    return said
}
