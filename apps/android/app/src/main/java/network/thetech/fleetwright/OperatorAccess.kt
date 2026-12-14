package network.thetech.fleetwright

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.unit.dp
import java.security.SecureRandom
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/**
 * A FLEET OF ITS OWN, AS ITS ADMINS LOOK AFTER IT, under You (protocol 29,
 * docs/tenancy.md): whether the operator who runs the coordinator may look at
 * it, and what they did; whether it is being deleted; and which GitHub
 * organizations its runners are given tokens for. OperatorAccess.swift is the
 * same on iOS, in the same sentences (test/helpers/operator-access-words.js).
 *
 * OPERATOR ACCESS IS OFF UNTIL AN ADMIN SIGNS IT ON. The grant is signed here
 * with this phone's own key ([DeviceKey]), over the bytes
 * src/fleet/protocol/operator-grant.js builds, for one level and one of three
 * lengths, and the coordinator keeps the signature as evidence of who allowed
 * it. It checks the grant on every request the operator makes, so the end is
 * the end; Turn off now ends it sooner.
 *
 * A STATE THIS PHONE COULD NOT READ IS SAID AS UNKNOWN (C-5). A failed
 * request, a timeout and a coordinator that does not know the route are all
 * "unknown" with Try again, and never "Off": off is a claim, and only the
 * coordinator's answer makes it.
 *
 * BUTTONS ONLY WHERE THE ACTION EXISTS (C-2): a member sees the state and
 * nothing to press, and an admin sees the one action the state allows.
 */
object OperatorAccess {
    // WORDS, the same on iOS.
    const val SECTION_TITLE = "Operator access"
    const val OFF = "Off. The operator cannot see or change this fleet."
    const val TURN_ON = "Turn on…"
    const val TURN_OFF = "Turn off now"
    const val UNKNOWN = "Whether operator access is on is unknown."
    const val TRY_AGAIN = "Try again"
    const val LOOK = "Look"
    const val FIX = "Look and fix"
    const val LOOK_BODY = "The operator can see this fleet's machines, sessions and their states, events, people, budgets and tasks. Not what any session says or holds, and nothing changes."
    const val FIX_BODY = "Everything Look shows, and the operator can stop a session, remove a machine, update, upgrade or reboot one that does not pin its admins, cancel a pin and send an invitation again. Never start or read a session, or touch anybody's sign-ins."
    const val FOOTNOTE = "The operator runs this coordinator and could change the code that keeps this promise. Machines that pin their own admins and set FLEETWRIGHT_REQUIRE_SIGNED=all take nothing from the operator either way."
    const val SHEET_TITLE = "Turn on operator access"
    const val LEVEL_HEAD = "What the operator may do"
    const val DURATION_HEAD = "For how long"
    const val ONE_HOUR = "1 hour"
    const val ONE_DAY = "24 hours"
    const val ONE_WEEK = "7 days"
    const val TURN_ON_BUTTON = "Turn on"
    const val CANCEL = "Cancel"
    const val NOT_SIGNED = "This phone could not sign the grant, so operator access is still off."
    const val NO_FLEET_ID = "This fleet did not say its id, so this phone cannot make a grant for it."
    const val AUDIT_TITLE = "What the operator did"
    const val AUDIT_EMPTY = "Nothing yet."
    const val AUDIT_UNKNOWN = "What the operator did is unknown."
    const val AUDIT_MORE = "Show older"
    const val AUDIT_EXPIRED = "Operator access ended."
    const val AUDIT_DONE = "done"
    const val AUDIT_ALREADY = "nothing to change"
    const val AUDIT_REFUSED_OFF = "refused: operator access was off"
    const val AUDIT_REFUSED_LEVEL = "refused: that needs Look and fix"
    const val AUDIT_REFUSED_NEVER = "refused: operator access never reaches that"
    const val AUDIT_NOT_INVITED = "done, no invitation sent"

    /** On, and who turned it on; with nobody to name, the sentence ends at the time. */
    fun on(level: String, until: String, by: String): String =
        if (by.isBlank()) "On: $level, until $until." else "On: $level, until $until, turned on by $by."
    fun grantEnds(until: String): String = "Ends $until."
    fun auditLine(time: String, rest: String): String = "$time · $rest"
    fun auditGranted(who: String, level: String): String = "$who turned operator access on, at $level."
    fun auditRefusedGrant(who: String): String = "$who tried to turn operator access on, and the grant was refused."
    fun auditRevoked(who: String): String = "$who turned operator access off."
    fun auditRefused(code: String): String = "refused ($code)"
    /** The same read or refusal again within a minute is one row, with how many and the last. */
    fun auditRepeated(rest: String, count: Int, last: String): String = "$rest ×$count, last at $last"
    fun answered(status: Int): String = "The request came back with status $status."

    /** A level as a person reads it. */
    fun levelName(level: String?): String = if (level == "fix") FIX else LOOK

    // THE GRANT.

    /** A length a grant can have, as operator-grant.js GRANT_DURATIONS_MS has it, and what it is called. */
    class Length(val name: String, val ms: Long)

    val DURATIONS = listOf(Length(ONE_HOUR, 3_600_000L), Length(ONE_DAY, 86_400_000L), Length(ONE_WEEK, 604_800_000L))

    /**
     * What is signed: `{ v, fleet, level, from, until, by, nonce }`, from
     * [nowMs], for [ms], in this admin's name. Pure, so OperatorGrantTest can
     * hold it to test/fixtures/parity/operator-grant.json.
     */
    fun grant(fleet: String, level: String, ms: Long, by: String, nowMs: Long, nonce: String): JSONObject =
        JSONObject()
            .put("v", 1)
            .put("fleet", fleet)
            .put("level", level)
            .put("from", nowMs)
            .put("until", nowMs + ms)
            .put("by", by.trim().lowercase())
            .put("nonce", nonce)

    /** The bytes a grant is signed over (operator-grant.js `grantInput`). */
    fun grantInput(grant: JSONObject): String = IntentSigning.signingInput("operator-grant", grant)

    /** The grant, its signature and the key that checks it, as POST /api/operator takes them. */
    fun signed(grant: JSONObject, key: DeviceKey): JSONObject {
        val sig = key.sign(grantInput(grant))
        return JSONObject().put("grant", grant).put("sig", sig).put("kid", key.kid).put("key", key.jwk)
    }

    /** Sixteen random bytes, base64url: what makes two grants made in the same millisecond two grants. */
    fun nonce(): String = IntentSigning.b64(ByteArray(16).also { SecureRandom().nextBytes(it) })

    // TIMES, in this phone's own zone, the same way iOS writes them.

    /** A moment: a grant's end, an audit row, a deletion. */
    fun moment(ms: Long?): String =
        if (ms == null) "" else DateTimeFormatter.ofPattern("EEE d MMM HH:mm", Locale.ENGLISH).withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(ms))

    /**
     * A moment with this phone's zone named beside it: the deletion, which the
     * daily push names in UTC, so the two visibly say the same moment.
     */
    fun zoned(ms: Long): String =
        DateTimeFormatter.ofPattern("EEE d MMM HH:mm O", Locale.ENGLISH).withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(ms))

    /** A day, for when an organization was added. */
    fun day(ms: Long): String =
        DateTimeFormatter.ofPattern("EEE d MMM yyyy", Locale.ENGLISH).withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(ms))

    // WHAT THE COORDINATOR SAID.

    data class Access(val applies: Boolean, val on: Boolean, val level: String?, val until: Long?, val grantedBy: String?)

    sealed interface State {
        /** Not answered yet: nothing drawn. */
        object Asking : State
        /** A coordinator with no operator at all (a 404 where /api/me names no fleet): nothing drawn. */
        object Hidden : State
        data class Known(val access: Access) : State
        /** Could not be read: said as unknown, never as off. */
        data class Unknown(val why: String) : State
    }

    /**
     * A reply read. Anything but a 200 that reads as one is unknown, a 404
     * included: what a 404 means needs /api/me, which [FleetOfItsOwn] asks.
     */
    fun read(status: Int, body: String): State {
        val o = json(body)
        if (status != 200 || o == null || o.opt("ok") != true) return State.Unknown(refusal(status, body))
        return State.Known(
            Access(
                applies = o.opt("applies") == true,
                on = o.opt("on") == true,
                level = o.opt("level") as? String,
                until = whole(o.opt("until")),
                grantedBy = o.opt("grantedBy") as? String,
            ),
        )
    }

    /** One row; [count] and [lastAt] when the same read or refusal came again within a minute. */
    data class AuditRow(
        val seq: Long, val at: Long, val by: String?, val level: String?, val route: String, val target: String?, val result: String,
        val count: Int? = null, val lastAt: Long? = null,
    )

    sealed interface Audit {
        object Hidden : Audit
        data class Rows(val rows: List<AuditRow>, val more: Boolean) : Audit
        data class Unknown(val why: String) : Audit
    }

    fun readAudit(status: Int, body: String): Audit {
        val o = json(body)
        if (status != 200 || o == null || o.opt("ok") != true) return Audit.Unknown(refusal(status, body))
        return Audit.Rows(
            objects(o.optJSONArray("rows")).mapNotNull { r ->
                val at = whole(r.opt("at")) ?: return@mapNotNull null
                AuditRow(
                    whole(r.opt("seq")) ?: 0L, at, r.opt("operator") as? String, r.opt("level") as? String, r.optString("route"), r.opt("target") as? String, r.optString("result"),
                    whole(r.opt("count"))?.toInt(), whole(r.opt("lastAt")),
                )
            },
            o.opt("more") == true,
        )
    }

    /**
     * One row of what the operator did, as a sentence. The operator's own
     * requests name the operator, what was asked and how it ended; an admin's
     * grant and revoke, and an expiry, are said as what happened, with nobody
     * put in the operator's place.
     */
    fun auditLine(row: AuditRow): String {
        val target = row.target ?: ""
        val by = row.by
        val rest = if (!by.isNullOrBlank()) {
            listOf(by, listOf(row.route, targetWords(row)).filter { it.isNotEmpty() }.joinToString(" "), resultWords(row.result)).filter { it.isNotEmpty() }.joinToString(" · ")
        } else {
            when (row.route) {
                "grant" -> if (row.result.startsWith("bad_grant")) auditRefusedGrant(target) else auditGranted(target, levelName(row.level))
                "revoke" -> auditRevoked(target)
                "expired" -> AUDIT_EXPIRED
                else -> listOf(row.route, targetWords(row), resultWords(row.result)).filter { it.isNotEmpty() }.joinToString(" · ")
            }
        }
        val count = row.count
        if (count != null && count > 1) return auditLine(moment(row.at), auditRepeated(rest, count, moment(row.lastAt)))
        return auditLine(moment(row.at), rest)
    }

    /** What a row was about: a scheduled deletion's day in this phone's time, and anything else as written. */
    fun targetWords(row: AuditRow): String {
        val target = row.target ?: ""
        if (row.route != "delete") return target
        return runCatching { zoned(Instant.parse(target).toEpochMilli()) }.getOrDefault(target)
    }

    /** How a request ended, in words: done, nothing to change, or refused and why. */
    fun resultWords(result: String): String = when (result) {
        "ok", "done", "named", "invited", "scheduled", "cancelled" -> AUDIT_DONE
        "not_invited" -> AUDIT_NOT_INVITED
        "already", "already_admin", "already_made", "none" -> AUDIT_ALREADY
        "operator_access_off" -> AUDIT_REFUSED_OFF
        "operator_access_level" -> AUDIT_REFUSED_LEVEL
        "not_for_operator" -> AUDIT_REFUSED_NEVER
        "" -> ""
        else -> auditRefused(result)
    }

    /**
     * Why a reply was not the answer: the coordinator's own sentence when it
     * sent one ("This fleet is suspended.", "This fleet was deleted."), and
     * its status otherwise.
     */
    fun refusal(status: Int, body: String): String =
        (json(body)?.opt("text") as? String)?.trim()?.takeIf { it.isNotBlank() } ?: answered(status)

    /** A fleet that answers everything with one sentence, suspended (503) or deleted (410): said once. */
    fun halted(status: Int, body: String): String? = if (status == 503 || status == 410) refusal(status, body) else null

    /** Why a request did not come back, in its own words: the network's, never a guess. */
    fun failure(e: Throwable): String = e.message?.takeIf { it.isNotBlank() } ?: e.javaClass.simpleName

    internal fun json(body: String): JSONObject? = runCatching { JSONObject(body) }.getOrNull()

    internal fun whole(v: Any?): Long? = when (v) {
        is Int -> v.toLong()
        is Long -> v
        is Double -> v.toLong()
        else -> null
    }

    internal fun objects(a: JSONArray?): List<JSONObject> =
        if (a == null) emptyList() else (0 until a.length()).mapNotNull { a.optJSONObject(it) }
}

/**
 * THE FLEET'S DELETION, as the operator scheduled it or an admin asked for
 * it. A scheduled deletion is drawn first under You, for everybody, with
 * Cancel deletion (which asks first) and Agree to the deletion for an admin;
 * the purge is on its day whatever is agreed, and any admin's cancel stops it.
 */
object FleetDeletion {
    const val SECTION_TITLE = "Deleting this fleet"
    const val CANCEL = "Cancel deletion"
    const val AGREE = "Agree to the deletion"
    const val CANCEL_TITLE = "Cancel this fleet's deletion?"
    const val CANCEL_BODY = "Every admin is told it was cancelled. To delete this fleet after all, the operator has to schedule it again, and it then takes another seven days."
    const val KEEP_SCHEDULED = "Keep it scheduled"
    const val WHAT_GOES = "On that day this fleet's list of machines, its people, settings, events and tasks are deleted, and machines that are connected then and up to date are told it is gone. It works as usual until then. To keep a copy, use Export a copy of this fleet under You."
    /** The same for a member, who has no Export: they are told who has. */
    const val WHAT_GOES_MEMBER = "On that day this fleet's list of machines, its people, settings, events and tasks are deleted, and machines that are connected then and up to date are told it is gone. It works as usual until then. To keep a copy, ask one of this fleet's admins for one."
    const val UNDER_WAY = "This fleet is being deleted now."
    const val ASK = "Ask the operator to delete this fleet…"
    const val ASK_TITLE = "Ask the operator to delete this fleet?"
    const val ASK_BODY = "The operator can then delete it, seven days after they schedule it, and every admin is told each day until then. Take a copy first with Export a copy of this fleet."
    const val ASK_BUTTON = "Ask the operator"
    const val WITHDRAW = "Withdraw the request"
    const val UNKNOWN = "Whether this fleet is being deleted is unknown."
    fun scheduled(moment: String): String = "This fleet will be deleted on $moment."
    fun agreedBy(who: String): String = "Agreed to by $who."
    fun asked(by: String): String = "$by asked the operator to delete this fleet."

    // DATA CLASSES, so a reload with the same content is the same state and
    // nothing crossfades for it.
    data class Asked(val by: String?, val at: Long?)
    /** [purging]: the purge has begun, and nothing can cancel it now. */
    data class Deleting(val purgeAt: Long, val confirmedBy: List<String>, val purging: Boolean = false)
    data class Deletion(val applies: Boolean, val requested: Asked?, val deleting: Deleting?)

    sealed interface State {
        /** Nothing to draw: not asked yet, or a coordinator from before the route. */
        object Hidden : State
        data class Known(val deletion: Deletion) : State
        data class Unknown(val why: String) : State
    }

    fun read(status: Int, body: String): State {
        if (status == 404) return State.Hidden
        val o = OperatorAccess.json(body)
        if (status != 200 || o == null || o.opt("ok") != true) return State.Unknown(OperatorAccess.refusal(status, body))
        val asked = o.optJSONObject("requested")?.let { Asked(it.opt("by") as? String, OperatorAccess.whole(it.opt("at"))) }
        val deleting = o.optJSONObject("deleting")?.let { d ->
            OperatorAccess.whole(d.opt("purgeAt"))?.let { purgeAt ->
                val who = d.optJSONArray("confirmedBy")
                Deleting(purgeAt, if (who == null) emptyList() else (0 until who.length()).mapNotNull { who.opt(it) as? String }, d.opt("purging") == true)
            }
        }
        return State.Known(Deletion(o.opt("applies") == true, asked, deleting))
    }
}

/**
 * THE GITHUB ORGANIZATIONS THIS FLEET'S RUNNERS ARE GIVEN TOKENS FOR, set by
 * its own admins. Adding one asks GitHub for a sign-in made for that add
 * alone, sealed to the minter: the minter checks with it that the person owns
 * the organization and that the app is installed there, then revokes it. The
 * coordinator only carries it. Any admin removes one.
 */
object GitHubOrgs {
    const val SECTION_TITLE = "GitHub organizations"
    const val ABOUT = "This fleet's runners can be given GitHub tokens for these organizations."
    const val NONE = "None yet."
    const val ADD = "Add an organization…"
    const val SHEET_TITLE = "Add an organization"
    const val FIELD = "Organization name"
    const val WHY = "GitHub asks you to sign in, so this fleet can check that you are an owner of the organization and that Fleetwright's GitHub App is installed on it."
    const val SIGN_IN_AND_ADD = "Sign in to GitHub and add"
    const val WORKING = "Checking with GitHub…"
    const val REMOVE = "Remove"
    const val UNKNOWN = "Which GitHub organizations this fleet uses is unknown."
    const val NO_SIGN_IN = "This fleet cannot start a GitHub sign-in."
    const val NO_FLEET_ID = "This fleet did not say which fleet it is, so nothing was added. Try again."
    fun addedBy(by: String, day: String): String = "Added by $by on $day"
    fun removeAsk(org: String): String = "Stop giving this fleet's runners tokens for $org?"

    data class Org(val org: String, val addedBy: String?, val addedAt: Long?)

    sealed interface State {
        /** Nothing to draw: not asked yet, a member, or a coordinator from before the route. */
        object Hidden : State
        data class Known(val applies: Boolean, val orgs: List<Org>, val text: String?) : State
        data class Unknown(val why: String) : State
    }

    fun read(status: Int, body: String): State {
        if (status == 404 || status == 403) return State.Hidden
        val o = OperatorAccess.json(body)
        if (status != 200 || o == null || o.opt("ok") != true) return State.Unknown(OperatorAccess.refusal(status, body))
        val orgs = OperatorAccess.objects(o.optJSONArray("orgs")).mapNotNull { r ->
            val name = r.opt("org") as? String ?: return@mapNotNull null
            Org(name, r.opt("addedBy") as? String, OperatorAccess.whole(r.opt("addedAt")))
        }
        return State.Known(o.opt("applies") == true, orgs, (o.opt("text") as? String)?.takeIf { it.isNotBlank() })
    }
}

/** What the last action came back with, under the section it was in. */
private class Said(val section: String, val text: String, val bad: Boolean)

/**
 * WHAT THE SECTIONS KNOW, asked by You and read by [ScheduledDeletionSection]
 * at the top and [FleetOfItsOwnSections] below: one ask for both, so the
 * deletion at the top and the rest agree.
 */
@Stable
class FleetOfItsOwn {
    var access by mutableStateOf<OperatorAccess.State>(OperatorAccess.State.Asking)
    var audit by mutableStateOf<OperatorAccess.Audit>(OperatorAccess.Audit.Hidden)
    var deletion by mutableStateOf<FleetDeletion.State>(FleetDeletion.State.Hidden)
    var orgs by mutableStateOf<GitHubOrgs.State>(GitHubOrgs.State.Hidden)
    /** Bumped by Try again, after a grant, and when a grant shown as on ends: everything is asked again. */
    var asked by mutableIntStateOf(0)
    /** The one sentence a suspended or deleted fleet answers everything with, said once. */
    var halted by mutableStateOf<String?>(null)
    /** An older page being asked for: one at a time, so two taps add it once. */
    var loadingOlder by mutableStateOf(false)
    /** Why the last older page did not come, said under the rows. */
    var olderFailed by mutableStateOf<String?>(null)
    /** The end it last asked again at; still reported after it, ask less often. */
    var askedAtEnd: Long? = null

    /** Everything, for whoever is looking; what is an admin's, only for an admin. */
    suspend fun load(settings: Settings, admin: Boolean) {
        val fleet = Fleet(settings)
        val got = fleet.operatorAccess()
        if (got.exceptionOrNull() is CancellationException) return
        val answer = got.getOrNull()
        val now: OperatorAccess.State = when {
            answer == null -> OperatorAccess.State.Unknown(OperatorAccess.failure(got.exceptionOrNull() ?: IllegalStateException("no answer")))
            // THE ONE 404 THAT IS AN ANSWER: a coordinator whose /api/me
            // names no fleet has no operator at all, an older self-hosted
            // one, and draws nothing. Any other 404 is unknown.
            answer.first == 404 && fleet.saysNoFleet() -> OperatorAccess.State.Hidden
            else -> OperatorAccess.read(answer.first, answer.second)
        }
        // SUSPENDED OR DELETED: one sentence, the fleet's, and nothing else
        // is asked of it as if it might answer.
        val stopped = answer?.let { OperatorAccess.halted(it.first, it.second) }
        halted = stopped
        if (stopped != null) {
            access = OperatorAccess.State.Hidden
            audit = OperatorAccess.Audit.Hidden
            orgs = GitHubOrgs.State.Hidden
            val d = fleet.deletion().getOrNull()?.let { (status, body) -> FleetDeletion.read(status, body) }
            deletion = if (d is FleetDeletion.State.Known) d else FleetDeletion.State.Hidden
            return
        }
        access = now
        audit = if (admin && (now as? OperatorAccess.State.Known)?.access?.applies == true) {
            fleet.operatorAudit(null).fold({ (status, body) -> OperatorAccess.readAudit(status, body) }, { OperatorAccess.Audit.Unknown(OperatorAccess.failure(it)) })
        } else {
            OperatorAccess.Audit.Hidden
        }
        deletion = fleet.deletion().fold({ (status, body) -> FleetDeletion.read(status, body) }, { FleetDeletion.State.Unknown(OperatorAccess.failure(it)) })
        orgs = if (admin) {
            fleet.githubOrgs().fold({ (status, body) -> GitHubOrgs.read(status, body) }, { GitHubOrgs.State.Unknown(OperatorAccess.failure(it)) })
        } else {
            GitHubOrgs.State.Hidden
        }
    }

    /** The page of rows before the oldest shown, added under them. */
    suspend fun loadOlder(settings: Settings) {
        val shown = audit as? OperatorAccess.Audit.Rows ?: return
        if (loadingOlder) return
        loadingOlder = true
        try {
            Fleet(settings).operatorAudit(shown.rows.lastOrNull()?.seq)
                .onSuccess { (status, body) ->
                    when (val got = OperatorAccess.readAudit(status, body)) {
                        is OperatorAccess.Audit.Rows -> {
                            // A ROW ONCE: a page that overlaps what is shown adds only the new rows.
                            val seen = shown.rows.map { it.seq }.toSet()
                            audit = OperatorAccess.Audit.Rows(shown.rows + got.rows.filter { it.seq !in seen }, got.more)
                            olderFailed = null
                        }
                        is OperatorAccess.Audit.Unknown -> olderFailed = got.why
                        OperatorAccess.Audit.Hidden -> {}
                    }
                }
                .onFailure { if (it !is CancellationException) olderFailed = OperatorAccess.failure(it) }
        } finally {
            loadingOlder = false
        }
    }

    fun clear() {
        halted = null
        olderFailed = null
        access = OperatorAccess.State.Asking
        audit = OperatorAccess.Audit.Hidden
        deletion = FleetDeletion.State.Hidden
        orgs = GitHubOrgs.State.Hidden
    }
}

/**
 * The model You holds, asked when it is shown and again whenever [FleetOfItsOwn.asked]
 * moves; and a grant shown as on is asked about again when it reaches its end,
 * so the screen does not go on saying on after the coordinator stopped
 * honouring it.
 */
@Composable
fun rememberFleetOfItsOwn(settings: Settings, admin: Boolean, shown: Boolean): FleetOfItsOwn {
    val model = remember { FleetOfItsOwn() }
    LaunchedEffect(shown, admin, model.asked, settings.coordinatorUrl) {
        if (shown) model.load(settings, admin) else model.clear()
    }
    val until = ((model.access as? OperatorAccess.State.Known)?.access)?.takeIf { it.on }?.until
    LaunchedEffect(until, model.asked) {
        if (until == null) return@LaunchedEffect
        // ASKED AT THIS END ALREADY and still on: the coordinator's clock is
        // behind this phone's. Ask again in a minute, not every second.
        val again = model.askedAtEnd == until
        delay(if (again) 60_000L else (until - System.currentTimeMillis() + 1_000L).coerceAtLeast(1_000L))
        model.askedAtEnd = until
        model.asked++
    }
    return model
}

/**
 * A SCHEDULED DELETION, FIRST UNDER YOU: trouble comes forward
 * (docs/design-system.md). The moment in this phone's own time, what goes and
 * that the fleet works until then, who agreed, and for an admin Cancel
 * deletion, which asks first, and Agree to the deletion, which records
 * consent and changes nothing else.
 */
@Composable
fun ScheduledDeletionSection(settings: Settings, admin: Boolean, model: FleetOfItsOwn) {
    val scope = rememberCoroutineScope()
    var cancelling by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var said by remember { mutableStateOf<Said?>(null) }
    val me = settings.signedInAs.trim().lowercase()
    val known = (model.deletion as? FleetDeletion.State.Known)?.deletion?.takeIf { it.applies }?.deleting

    fun act(call: suspend (Fleet) -> Result<Pair<Int, String>>) {
        scope.launch {
            busy = true
            call(Fleet(settings))
                .onSuccess { (status, body) ->
                    val read = FleetDeletion.read(status, body)
                    if (status == 200 && read is FleetDeletion.State.Known) {
                        model.deletion = read
                        said = null
                    } else {
                        said = Said("deletion", OperatorAccess.refusal(status, body), true)
                    }
                }
                .onFailure { said = Said("deletion", OperatorAccess.failure(it), true) }
            busy = false
        }
    }

    AnimatedContent(
        targetState = known,
        transitionSpec = { (fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change())).using(null) },
        label = "scheduled deletion",
    ) { deleting ->
        if (deleting != null) {
            Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                SectionHead(FleetDeletion.SECTION_TITLE)
                Text(FleetDeletion.scheduled(OperatorAccess.zoned(deleting.purgeAt)), style = Design.Style.bodyStrong, color = Design.Palette.attention.now)
                if (deleting.purging) {
                    // UNDER WAY: nothing left to cancel or agree to.
                    Hint(FleetDeletion.UNDER_WAY, color = Design.Palette.bad.now)
                } else {
                    Hint(if (admin) FleetDeletion.WHAT_GOES else FleetDeletion.WHAT_GOES_MEMBER)
                }
                if (deleting.confirmedBy.isNotEmpty()) Hint(FleetDeletion.agreedBy(deleting.confirmedBy.joinToString(", ")))
                if (admin && !deleting.purging) {
                    QuietButton(FleetDeletion.CANCEL, onClick = { cancelling = true }, enabled = !busy)
                    if (me !in deleting.confirmedBy) {
                        QuietButton(FleetDeletion.AGREE, onClick = { act { it.confirmDeletion() } }, enabled = !busy)
                    }
                }
                SaidLine(said, "deletion")
            }
        }
    }
    if (cancelling) {
        AlertDialog(
            onDismissRequest = { cancelling = false },
            title = { Text(FleetDeletion.CANCEL_TITLE) },
            text = { Text(FleetDeletion.CANCEL_BODY) },
            confirmButton = { QuietButton(FleetDeletion.CANCEL, onClick = { cancelling = false; act { it.cancelDeletion() } }) },
            dismissButton = { QuietButton(FleetDeletion.KEEP_SCHEDULED, onClick = { cancelling = false }) },
        )
    }
}

/**
 * The sections under You, each drawn only once the coordinator said it
 * applies: operator access (with what the operator did, for an admin), an
 * admin's way to ask for a deletion when none is scheduled, and the fleet's
 * GitHub organizations (admins only). A fleet the coordinator was made for,
 * and every fleet in single mode, says they do not apply, and then nothing is
 * drawn. A scheduled deletion is [ScheduledDeletionSection], at the top.
 */
@Composable
fun FleetOfItsOwnSections(settings: Settings, admin: Boolean, model: FleetOfItsOwn) {
    val scope = rememberCoroutineScope()
    var granting by remember { mutableStateOf(false) }
    var addingOrg by remember { mutableStateOf(false) }
    var askingDelete by remember { mutableStateOf(false) }
    var removing by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var said by remember { mutableStateOf<Said?>(null) }

    fun turnOff() {
        scope.launch {
            busy = true
            Fleet(settings).revokeOperator()
                .onSuccess { (status, body) ->
                    val read = OperatorAccess.read(status, body)
                    if (read is OperatorAccess.State.Known) {
                        model.access = read
                        said = null
                        model.asked++
                    } else {
                        said = Said("operator", OperatorAccess.refusal(status, body), true)
                    }
                }
                .onFailure { said = Said("operator", OperatorAccess.failure(it), true) }
            busy = false
        }
    }

    fun deletionAct(call: suspend (Fleet) -> Result<Pair<Int, String>>) {
        scope.launch {
            busy = true
            call(Fleet(settings))
                .onSuccess { (status, body) ->
                    val read = FleetDeletion.read(status, body)
                    if (status == 200 && read is FleetDeletion.State.Known) {
                        model.deletion = read
                        said = null
                    } else {
                        said = Said("deletion", OperatorAccess.refusal(status, body), true)
                    }
                }
                .onFailure { said = Said("deletion", OperatorAccess.failure(it), true) }
            busy = false
        }
    }

    fun removeOrg(org: String) {
        scope.launch {
            busy = true
            Fleet(settings).removeGitHubOrg(org)
                .onSuccess { (status, body) ->
                    val read = GitHubOrgs.read(status, body)
                    if (status == 200 && read is GitHubOrgs.State.Known) {
                        model.orgs = read
                        said = Said("orgs", read.text ?: "", false)
                    } else {
                        said = Said("orgs", OperatorAccess.refusal(status, body), true)
                    }
                }
                .onFailure { said = Said("orgs", OperatorAccess.failure(it), true) }
            busy = false
        }
    }

    // A FLEET THAT ANSWERS EVERYTHING WITH ONE SENTENCE, suspended or deleted:
    // that sentence once, in operator access's place.
    // It comes and goes with a crossfade, as every change of state does here
    // and as iOS draws it (MOTION 2).
    AnimatedContent(
        targetState = model.halted,
        transitionSpec = { (fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change())).using(null) },
        label = "halted",
    ) { stopped ->
        if (stopped != null) {
            Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                SectionHead(OperatorAccess.SECTION_TITLE)
                SelectionContainer { Hint(stopped, color = Design.Palette.bad.now) }
            }
        }
    }

    // OPERATOR ACCESS.
    when (val a = model.access) {
        OperatorAccess.State.Asking, OperatorAccess.State.Hidden -> {}
        is OperatorAccess.State.Unknown -> {
            SectionHead(OperatorAccess.SECTION_TITLE)
            UnknownLine(OperatorAccess.UNKNOWN, a.why)
            QuietButton(OperatorAccess.TRY_AGAIN, onClick = { model.asked++ })
        }
        is OperatorAccess.State.Known -> if (a.access.applies) {
            SectionHead(OperatorAccess.SECTION_TITLE)
            AnimatedContent(
                targetState = a.access,
                transitionSpec = { (fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change())).using(null) },
                label = "operator access",
            ) { now ->
                Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                    if (now.on) {
                        Text(
                            OperatorAccess.on(OperatorAccess.levelName(now.level), OperatorAccess.moment(now.until), now.grantedBy ?: ""),
                            style = Design.Style.label,
                            color = Design.Palette.attention.now,
                        )
                        if (admin) QuietButton(OperatorAccess.TURN_OFF, onClick = { turnOff() }, enabled = !busy, destructive = true)
                    } else {
                        Text(OperatorAccess.OFF, style = Design.Style.label, color = Design.Palette.inkDim.now)
                        if (admin) QuietButton(OperatorAccess.TURN_ON, onClick = { granting = true }, enabled = !busy)
                    }
                }
            }
            SaidLine(said, "operator")
            Text(OperatorAccess.FOOTNOTE, style = Design.Style.micro, color = Design.Palette.inkDim.now)
        }
    }

    // WHAT THE OPERATOR DID, for an admin.
    when (val got = model.audit) {
        OperatorAccess.Audit.Hidden -> {}
        is OperatorAccess.Audit.Unknown -> {
            SectionHead(OperatorAccess.AUDIT_TITLE)
            UnknownLine(OperatorAccess.AUDIT_UNKNOWN, got.why)
            QuietButton(OperatorAccess.TRY_AGAIN, onClick = { model.asked++ })
        }
        is OperatorAccess.Audit.Rows -> {
            SectionHead(OperatorAccess.AUDIT_TITLE)
            if (got.rows.isEmpty()) Hint(OperatorAccess.AUDIT_EMPTY)
            Column {
                got.rows.forEachIndexed { i, row ->
                    if (i > 0) RowHairline()
                    SelectionContainer {
                        Text(
                            OperatorAccess.auditLine(row),
                            style = Design.Style.label,
                            color = Design.Palette.ink.now,
                            modifier = Modifier.padding(vertical = Design.Space.hair),
                        )
                    }
                }
            }
            // MORE THAN FITS ON ONE PAGE IS SAID, never cut off quietly; one
            // page at a time, and a page that did not come says why.
            if (got.more) QuietButton(OperatorAccess.AUDIT_MORE, onClick = { scope.launch { model.loadOlder(settings) } }, enabled = !model.loadingOlder)
            model.olderFailed?.let { UnknownLine(OperatorAccess.AUDIT_UNKNOWN, it) }
        }
    }

    // ASKING FOR A DELETION, before one is scheduled, for an admin.
    when (val d = model.deletion) {
        FleetDeletion.State.Hidden -> {}
        is FleetDeletion.State.Unknown -> if (admin) {
            SectionHead(FleetDeletion.SECTION_TITLE)
            UnknownLine(FleetDeletion.UNKNOWN, d.why)
            QuietButton(OperatorAccess.TRY_AGAIN, onClick = { model.asked++ })
        }
        is FleetDeletion.State.Known -> if (d.deletion.applies && d.deletion.deleting == null && admin) {
            SectionHead(FleetDeletion.SECTION_TITLE)
            AnimatedContent(
                targetState = d.deletion.requested,
                transitionSpec = { (fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change())).using(null) },
                label = "deletion",
            ) { request ->
                Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                    if (request != null) {
                        Text(FleetDeletion.asked(request.by ?: ""), style = Design.Style.label, color = Design.Palette.ink.now)
                        QuietButton(FleetDeletion.WITHDRAW, onClick = { deletionAct { it.withdrawDeletionAsk() } }, enabled = !busy)
                    } else {
                        QuietButton(FleetDeletion.ASK, onClick = { askingDelete = true }, enabled = !busy, destructive = true)
                    }
                }
            }
            SaidLine(said, "deletion")
        }
    }

    // THE GITHUB ORGANIZATIONS, for an admin: the model asks only for an
    // admin, and the view draws them only for one, so neither alone decides.
    when (val o = model.orgs) {
        GitHubOrgs.State.Hidden -> {}
        is GitHubOrgs.State.Unknown -> if (admin) {
            SectionHead(GitHubOrgs.SECTION_TITLE)
            UnknownLine(GitHubOrgs.UNKNOWN, o.why)
            QuietButton(OperatorAccess.TRY_AGAIN, onClick = { model.asked++ })
        }
        is GitHubOrgs.State.Known -> if (admin && o.applies) {
            SectionHead(GitHubOrgs.SECTION_TITLE)
            Hint(GitHubOrgs.ABOUT)
            AnimatedContent(
                targetState = o.orgs,
                transitionSpec = { (fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change())).using(null) },
                label = "organizations",
            ) { list ->
                Column {
                    if (list.isEmpty()) Hint(GitHubOrgs.NONE)
                    list.forEachIndexed { i, org ->
                        if (i > 0) RowHairline()
                        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(org.org, style = Design.Style.body, color = Design.Palette.ink.now)
                                val who = org.addedBy
                                val at = org.addedAt
                                if (who != null && at != null) {
                                    Text(GitHubOrgs.addedBy(who, OperatorAccess.day(at)), style = Design.Style.label, color = Design.Palette.inkDim.now)
                                }
                            }
                            QuietButton(GitHubOrgs.REMOVE, onClick = { removing = org.org }, enabled = !busy, destructive = true)
                        }
                    }
                }
            }
            QuietButton(GitHubOrgs.ADD, onClick = { addingOrg = true }, enabled = !busy)
            SaidLine(said, "orgs")
        }
    }

    if (granting) {
        // CLOSED MID-REQUEST, the grant may still land: access is asked again
        // either way, so the section says what the coordinator now holds.
        OperatorGrantPage(settings, onDone = { granting = false; model.asked++ }, onDismiss = { granting = false; model.asked++ })
    }
    if (addingOrg) {
        AddGitHubOrgPage(settings, onDone = { got -> addingOrg = false; model.orgs = got }, onDismiss = { addingOrg = false })
    }
    if (askingDelete) {
        AlertDialog(
            onDismissRequest = { askingDelete = false },
            title = { Text(FleetDeletion.ASK_TITLE) },
            text = { Text(FleetDeletion.ASK_BODY) },
            confirmButton = {
                QuietButton(FleetDeletion.ASK_BUTTON, onClick = { askingDelete = false; deletionAct { it.askDeletion() } }, destructive = true)
            },
            dismissButton = { QuietButton(OperatorAccess.CANCEL, onClick = { askingDelete = false }) },
        )
    }
    removing?.let { org ->
        AlertDialog(
            onDismissRequest = { removing = null },
            title = { Text(GitHubOrgs.removeAsk(org)) },
            confirmButton = {
                QuietButton(GitHubOrgs.REMOVE, onClick = { removing = null; removeOrg(org) }, destructive = true)
            },
            dismissButton = { QuietButton(OperatorAccess.CANCEL, onClick = { removing = null }) },
        )
    }
}

/** A state that could not be read, and why, in the section's place. */
@Composable
private fun UnknownLine(sentence: String, why: String) {
    Hint(sentence, color = Design.Palette.bad.now)
    SelectionContainer {
        Text(why, style = Design.Style.micro, color = Design.Palette.inkDim.now)
    }
}

/** The answer arriving under the button is a change of state, so it moves, as a crossfade. */
@Composable
private fun SaidLine(said: Said?, section: String) {
    AnimatedVisibility(
        visible = said != null && said.section == section && said.text.isNotBlank(),
        enter = fadeIn(Design.Motion.change()),
        exit = fadeOut(Design.Motion.change()),
    ) {
        if (said != null) SelectionContainer { Hint(said.text, if (said.bad) Design.Palette.bad.now else Design.Palette.inkDim.now) }
    }
}

/**
 * One choice of several: 48dp tall, its radio button saying which is chosen,
 * and said to TalkBack as one choice of several.
 */
@Composable
private fun GrantChoice(title: String, body: String?, picked: Boolean, onPick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).selectable(selected = picked, role = Role.RadioButton, onClick = onPick),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        RadioButton(selected = picked, onClick = null)
        Column(Modifier.weight(1f)) {
            Text(title, style = Design.Style.bodyStrong, color = Design.Palette.ink.now)
            if (body != null) Text(body, style = Design.Style.label, color = Design.Palette.inkDim.now)
        }
    }
}

/**
 * TURNING OPERATOR ACCESS ON: a level, a length, and the grant signed here, on
 * a page of its own, as iOS's sheet is (docs/design-system.md: a list is a
 * page, never a dialog). Look is chosen until an admin chooses more, and an
 * hour until they choose longer; the page says when it would end before Turn
 * on, the one filled button.
 */
@Composable
private fun OperatorGrantPage(settings: Settings, onDone: () -> Unit, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var level by remember { mutableStateOf("look") }
    var ms by remember { mutableLongStateOf(3_600_000L) }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf<String?>(null) }

    /**
     * Make the grant for this fleet and this admin, sign it with this phone's
     * key, and send it. Nothing is sent that is not signed; a request that did
     * not come back says why, in its own words.
     */
    fun turnOn() {
        scope.launch {
            busy = true
            val fleet = Fleet(settings)
            // THE REAL CAUSE when /api/me did not come back: the network's
            // words, not "this fleet did not say".
            val (id, why) = fleet.fleetIdOrWhy()
            if (id == null) {
                failed = why ?: OperatorAccess.NO_FLEET_ID
                busy = false
                return@launch
            }
            // THIS PHONE'S KEY, LISTED FIRST. The fleet takes a grant only
            // from a key its admin listed, and this signed and sent whatever
            // the minter held, so a phone signed in to GitHub whose key had
            // never been listed was refused with nothing here saying why.
            // Listed now, whatever the ten minutes say; when that is refused
            // and this phone has never had it listed, the vault's own reason
            // is the line and nothing is sent.
            val signing = DeviceSigning(settings)
            val listed = signing.listNow(fleet)
            if (listed.isFailure && !withContext(Dispatchers.IO) { signing.signs }) {
                failed = KeyListing.grantStopped(KeyListing.refusal)
                busy = false
                return@launch
            }
            val grant = OperatorAccess.grant(id, level, ms, settings.signedInAs, System.currentTimeMillis(), OperatorAccess.nonce())
            val signed = withContext(Dispatchers.IO) { runCatching { OperatorAccess.signed(grant, DeviceKey.load()) }.getOrNull() }
            if (signed == null) {
                failed = OperatorAccess.NOT_SIGNED
                busy = false
                return@launch
            }
            fleet.grantOperator(signed)
                .onSuccess { (status, body) ->
                    if (status == 200 && OperatorAccess.read(status, body) is OperatorAccess.State.Known) {
                        onDone()
                    } else {
                        // THE MINTER DOES NOT HOLD THE KEY this phone marked
                        // listed: the mark is stale, and goes, so the next
                        // tap lists it again rather than trusting it.
                        if (OperatorAccess.json(body)?.optJSONObject("error")?.optString("code") == "not_listed") signing.forgetListed()
                        failed = OperatorAccess.refusal(status, body)
                    }
                }
                .onFailure { failed = OperatorAccess.failure(it) }
            busy = false
        }
    }

    FullScreen(OperatorAccess.SHEET_TITLE, onDismiss, dismissLabel = OperatorAccess.CANCEL) {
        SectionHead(OperatorAccess.LEVEL_HEAD)
        GrantChoice(OperatorAccess.LOOK, OperatorAccess.LOOK_BODY, level == "look") { level = "look" }
        GrantChoice(OperatorAccess.FIX, OperatorAccess.FIX_BODY, level == "fix") { level = "fix" }
        SectionHead(OperatorAccess.DURATION_HEAD)
        OperatorAccess.DURATIONS.forEach { d -> GrantChoice(d.name, null, ms == d.ms) { ms = d.ms } }
        // WHEN IT ENDS, before it is turned on, in this phone's time.
        AnimatedContent(
            targetState = ms,
            transitionSpec = { (fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change())).using(null) },
            label = "grant end",
        ) { length ->
            Hint(OperatorAccess.grantEnds(OperatorAccess.moment(System.currentTimeMillis() + length)))
        }
        Text(OperatorAccess.FOOTNOTE, style = Design.Style.micro, color = Design.Palette.inkDim.now)
        PrimaryButton(OperatorAccess.TURN_ON_BUTTON, onClick = { turnOn() }, enabled = !busy)
        AnimatedVisibility(visible = failed != null, enter = fadeIn(Design.Motion.change()), exit = fadeOut(Design.Motion.change())) {
            SelectionContainer { Hint(failed ?: "", color = Design.Palette.bad.now) }
        }
    }
}

/**
 * ADDING AN ORGANIZATION, on a page of its own as iOS's sheet is: its name,
 * then a GitHub sign-in made for this add alone, whose code and verifier are
 * sealed to the minter with this fleet's id ([Seal.ORG_PROOF_AAD]). The
 * coordinator relays them and cannot open them; the minter checks with
 * GitHub, keeps nothing of the sign-in, and adds the organization.
 */
@Composable
private fun AddGitHubOrgPage(settings: Settings, onDone: (GitHubOrgs.State.Known) -> Unit, onDismiss: () -> Unit) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var org by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf<String?>(null) }
    val name = org.trim()

    fun add() {
        scope.launch {
            busy = true
            failed = null
            val fleet = Fleet(settings)
            val outcome = runCatching {
                // SEALED TO THE MINTER, naming this fleet inside: the fleet
                // that carries it cannot use the code, and the minter adds the
                // organization to no other fleet (src/fleet/minter/org-proof.js).
                val pin = PhoneGitHub(settings).minterKey(fleet)
                val (fleetId, why) = fleet.fleetIdOrWhy()
                if (fleetId == null) error(why ?: GitHubOrgs.NO_FLEET_ID)
                val start = fleet.githubDeviceStart()
                if (start.optBoolean("ok") != true) error(start.optString("text").ifBlank { GitHubOrgs.NO_SIGN_IN })
                val back = DeviceSignIn.run(
                    context,
                    authorize = "https://github.com/login/oauth/authorize",
                    clientId = start.getString("clientId"),
                    redirectUri = start.getString("redirectUri"),
                    statePrefix = start.optString("statePrefix", "d."),
                    host = "github",
                )
                val proof = JSONObject()
                    .put("v", 1).put("org", name).put("code", back.code).put("verifier", back.verifier).put("redirectUri", back.redirectUri)
                    .put("fleet", fleetId).put("at", System.currentTimeMillis())
                fleet.addGitHubOrg(Seal.seal(pin, Seal.ORG_PROOF_AAD, proof)).getOrThrow()
            }
            outcome
                .onSuccess { (status, body) ->
                    val read = GitHubOrgs.read(status, body)
                    if (status == 200 && read is GitHubOrgs.State.Known) {
                        onDone(read)
                    } else {
                        failed = OperatorAccess.refusal(status, body)
                    }
                }
                .onFailure { if (it !is CancellationException) failed = OperatorAccess.failure(it) }
            busy = false
        }
    }

    FullScreen(GitHubOrgs.SHEET_TITLE, onDismiss, dismissLabel = OperatorAccess.CANCEL) {
        OutlinedTextField(
            value = org,
            onValueChange = { org = it },
            label = { Text(GitHubOrgs.FIELD) },
            singleLine = true,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        Hint(GitHubOrgs.WHY)
        PrimaryButton(if (busy) GitHubOrgs.WORKING else GitHubOrgs.SIGN_IN_AND_ADD, onClick = { add() }, enabled = !busy && name.isNotEmpty())
        AnimatedVisibility(visible = failed != null, enter = fadeIn(Design.Motion.change()), exit = fadeOut(Design.Motion.change())) {
            SelectionContainer { Hint(failed ?: "", color = Design.Palette.bad.now) }
        }
    }
}
