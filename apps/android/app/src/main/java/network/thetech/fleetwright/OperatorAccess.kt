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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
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
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.CancellationException
import kotlinx.coroutines.Dispatchers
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
    fun on(level: String, until: String, by: String): String = "On: $level, until $until, turned on by $by."
    fun auditRow(time: String, who: String, route: String, result: String): String = "$time · $who · $route · $result"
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

    /** When a grant ends, or an audit row happened, in this phone's own time, the same way iOS writes it. */
    fun until(ms: Long?): String =
        if (ms == null) "" else DateTimeFormatter.ofPattern("EEE d MMM HH:mm", Locale.ENGLISH).withZone(ZoneId.systemDefault()).format(Instant.ofEpochMilli(ms))

    // WHAT THE COORDINATOR SAID.

    data class Access(val applies: Boolean, val on: Boolean, val level: String?, val until: Long?, val grantedBy: String?)

    sealed interface State {
        /** Not answered yet: nothing drawn. */
        object Asking : State
        data class Known(val access: Access) : State
        /** Could not be read: said as unknown, never as off. */
        data class Unknown(val why: String) : State
    }

    /**
     * A reply read. Anything but a 200 that reads as one is unknown, a 404
     * included: an older coordinator's "no such route" is not an answer about
     * this fleet.
     */
    fun read(status: Int, body: String): State {
        val o = json(body)
        if (status != 200 || o == null || o.opt("ok") != true) return State.Unknown(answered(status))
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

    class AuditRow(val at: Long, val by: String?, val route: String, val target: String?, val result: String)

    sealed interface Audit {
        object Hidden : Audit
        data class Rows(val rows: List<AuditRow>) : Audit
        data class Unknown(val why: String) : Audit
    }

    fun readAudit(status: Int, body: String): Audit {
        val o = json(body)
        if (status != 200 || o == null || o.opt("ok") != true) return Audit.Unknown(answered(status))
        return Audit.Rows(
            objects(o.optJSONArray("rows")).mapNotNull { r ->
                val at = whole(r.opt("at")) ?: return@mapNotNull null
                AuditRow(at, r.opt("operator") as? String, r.optString("route"), r.opt("target") as? String, r.optString("result"))
            },
        )
    }

    /** The coordinator's own sentence for a refusal, or the status. */
    fun refusal(status: Int, body: String): String =
        (json(body)?.opt("text") as? String)?.takeIf { it.isNotBlank() } ?: answered(status)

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
 * it. A scheduled deletion is shown to everybody, with Cancel deletion and
 * Confirm for an admin; the purge is on its day whatever is confirmed, and any
 * admin's cancel stops it.
 */
object FleetDeletion {
    const val SECTION_TITLE = "Deleting this fleet"
    const val CANCEL = "Cancel deletion"
    const val CONFIRM = "Confirm"
    const val ASK = "Ask the operator to delete this fleet…"
    const val ASK_TITLE = "Ask the operator to delete this fleet?"
    const val ASK_BODY = "The operator can then delete it, seven days after they schedule it, and every admin is told each day until then. Take a copy first with Export a copy of this fleet."
    const val ASK_BUTTON = "Ask the operator"
    const val WITHDRAW = "Withdraw the request"
    const val UNKNOWN = "Whether this fleet is being deleted is unknown."
    fun scheduled(day: String): String = "This fleet will be deleted on $day."
    fun confirmedBy(who: String): String = "Confirmed by $who."
    fun asked(by: String): String = "$by asked the operator to delete this fleet."

    /** The day, in UTC, as the daily push writes it (lifecycle.js `dayOf`). */
    fun day(ms: Long): String =
        DateTimeFormatter.ofPattern("EEE d MMM yyyy", Locale.ENGLISH).withZone(ZoneOffset.UTC).format(Instant.ofEpochMilli(ms))

    class Asked(val by: String?, val at: Long?)
    class Deleting(val purgeAt: Long, val confirmedBy: List<String>)
    class Deletion(val applies: Boolean, val requested: Asked?, val deleting: Deleting?)

    sealed interface State {
        /** Nothing to draw: not asked yet, or a coordinator from before the route. */
        object Hidden : State
        data class Known(val deletion: Deletion) : State
        data class Unknown(val why: String) : State
    }

    fun read(status: Int, body: String): State {
        if (status == 404) return State.Hidden
        val o = OperatorAccess.json(body)
        if (status != 200 || o == null || o.opt("ok") != true) return State.Unknown(OperatorAccess.answered(status))
        val asked = o.optJSONObject("requested")?.let { Asked(it.opt("by") as? String, OperatorAccess.whole(it.opt("at"))) }
        val deleting = o.optJSONObject("deleting")?.let { d ->
            OperatorAccess.whole(d.opt("purgeAt"))?.let { purgeAt ->
                val who = d.optJSONArray("confirmedBy")
                Deleting(purgeAt, if (who == null) emptyList() else (0 until who.length()).mapNotNull { who.opt(it) as? String })
            }
        }
        return State.Known(Deletion(o.opt("applies") == true, asked, deleting))
    }
}

/**
 * THE GITHUB ORGANIZATIONS THIS FLEET'S RUNNERS ARE GIVEN TOKENS FOR, set by
 * its own admins. Adding one asks GitHub for a sign-in made for that add
 * alone: the coordinator checks with it that the person owns the organization
 * and that the app is installed there, then lets it go. Any admin removes one.
 */
object GitHubOrgs {
    const val SECTION_TITLE = "GitHub organizations"
    const val ABOUT = "This fleet's runners can be given GitHub tokens for these organizations."
    const val NONE = "None yet."
    const val ADD = "Add an organization…"
    const val SHEET_TITLE = "Add an organization"
    const val FIELD = "Organization name"
    const val WHY = "GitHub asks you to sign in, so this fleet can check that you are an owner of the organization and that the Fleetwright app is installed on it."
    const val SIGN_IN_AND_ADD = "Sign in to GitHub and add"
    const val WORKING = "Checking with GitHub…"
    const val REMOVE = "Remove"
    const val UNKNOWN = "Which GitHub organizations this fleet uses is unknown."
    const val NO_SIGN_IN = "This fleet cannot start a GitHub sign-in."
    fun addedBy(by: String, day: String): String = "Added by $by on $day"
    fun removeAsk(org: String): String = "Stop giving this fleet's runners tokens for $org?"

    class Org(val org: String, val addedBy: String?, val addedAt: Long?)

    sealed interface State {
        /** Nothing to draw: not asked yet, a member, or a coordinator from before the route. */
        object Hidden : State
        data class Known(val applies: Boolean, val orgs: List<Org>, val text: String?) : State
        data class Unknown(val why: String) : State
    }

    fun read(status: Int, body: String): State {
        if (status == 404 || status == 403) return State.Hidden
        val o = OperatorAccess.json(body)
        if (status != 200 || o == null || o.opt("ok") != true) return State.Unknown(OperatorAccess.answered(status))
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
 * The three sections under You, each drawn only once the coordinator said it
 * applies: operator access (with what the operator did, for an admin), the
 * fleet's deletion, and its GitHub organizations (admins only). A fleet the
 * coordinator was made for, and every fleet in single mode, says it does not
 * apply, and then nothing is drawn.
 */
@Composable
fun FleetOfItsOwnSections(settings: Settings, admin: Boolean) {
    val scope = rememberCoroutineScope()
    var access by remember { mutableStateOf<OperatorAccess.State>(OperatorAccess.State.Asking) }
    var audit by remember { mutableStateOf<OperatorAccess.Audit>(OperatorAccess.Audit.Hidden) }
    var deletion by remember { mutableStateOf<FleetDeletion.State>(FleetDeletion.State.Hidden) }
    var orgs by remember { mutableStateOf<GitHubOrgs.State>(GitHubOrgs.State.Hidden) }
    // Bumped by Try again and after a grant, which asks everything again.
    var asked by remember { mutableIntStateOf(0) }
    var granting by remember { mutableStateOf(false) }
    var addingOrg by remember { mutableStateOf(false) }
    var askingDelete by remember { mutableStateOf(false) }
    var removing by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var said by remember { mutableStateOf<Said?>(null) }
    val me = settings.signedInAs.trim().lowercase()

    LaunchedEffect(admin, asked, settings.coordinatorUrl) {
        val fleet = Fleet(settings)
        val got = fleet.operatorAccess()
        if (got.exceptionOrNull() is CancellationException) return@LaunchedEffect
        val now = got.fold({ (status, body) -> OperatorAccess.read(status, body) }, { OperatorAccess.State.Unknown(it.message ?: "no answer") })
        access = now
        audit = if (admin && (now as? OperatorAccess.State.Known)?.access?.applies == true) {
            fleet.operatorAudit().fold({ (status, body) -> OperatorAccess.readAudit(status, body) }, { OperatorAccess.Audit.Unknown(it.message ?: "no answer") })
        } else {
            OperatorAccess.Audit.Hidden
        }
        deletion = fleet.deletion().fold({ (status, body) -> FleetDeletion.read(status, body) }, { FleetDeletion.State.Unknown(it.message ?: "no answer") })
        orgs = if (admin) {
            fleet.githubOrgs().fold({ (status, body) -> GitHubOrgs.read(status, body) }, { GitHubOrgs.State.Unknown(it.message ?: "no answer") })
        } else {
            GitHubOrgs.State.Hidden
        }
    }

    fun turnOff() {
        scope.launch {
            busy = true
            Fleet(settings).revokeOperator()
                .onSuccess { (status, body) ->
                    val read = OperatorAccess.read(status, body)
                    if (read is OperatorAccess.State.Known) {
                        access = read
                        said = null
                        asked++
                    } else {
                        said = Said("operator", OperatorAccess.refusal(status, body), true)
                    }
                }
                .onFailure { said = Said("operator", it.message ?: "", true) }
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
                        deletion = read
                        said = null
                    } else {
                        said = Said("deletion", OperatorAccess.refusal(status, body), true)
                    }
                }
                .onFailure { said = Said("deletion", it.message ?: "", true) }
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
                        orgs = read
                        said = Said("orgs", read.text ?: "", false)
                    } else {
                        said = Said("orgs", OperatorAccess.refusal(status, body), true)
                    }
                }
                .onFailure { said = Said("orgs", it.message ?: "", true) }
            busy = false
        }
    }

    // OPERATOR ACCESS.
    when (val a = access) {
        OperatorAccess.State.Asking -> {}
        is OperatorAccess.State.Unknown -> {
            SectionHead(OperatorAccess.SECTION_TITLE)
            UnknownLine(OperatorAccess.UNKNOWN, a.why)
            QuietButton(OperatorAccess.TRY_AGAIN, onClick = { asked++ })
        }
        is OperatorAccess.State.Known -> if (a.access.applies) {
            SectionHead(OperatorAccess.SECTION_TITLE)
            AnimatedContent(
                targetState = a.access,
                transitionSpec = { fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change()) },
                label = "operator access",
            ) { now ->
                Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                    if (now.on) {
                        Text(
                            OperatorAccess.on(OperatorAccess.levelName(now.level), OperatorAccess.until(now.until), now.grantedBy ?: ""),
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
    when (val got = audit) {
        OperatorAccess.Audit.Hidden -> {}
        is OperatorAccess.Audit.Unknown -> {
            SectionHead(OperatorAccess.AUDIT_TITLE)
            UnknownLine(OperatorAccess.AUDIT_UNKNOWN, got.why)
            QuietButton(OperatorAccess.TRY_AGAIN, onClick = { asked++ })
        }
        is OperatorAccess.Audit.Rows -> {
            SectionHead(OperatorAccess.AUDIT_TITLE)
            if (got.rows.isEmpty()) Hint(OperatorAccess.AUDIT_EMPTY)
            Column {
                got.rows.forEachIndexed { i, row ->
                    if (i > 0) RowHairline()
                    SelectionContainer {
                        Text(
                            OperatorAccess.auditRow(OperatorAccess.until(row.at), row.by ?: row.target ?: "", row.route, row.result),
                            style = Design.Style.label,
                            color = Design.Palette.ink.now,
                            modifier = Modifier.padding(vertical = Design.Space.hair),
                        )
                    }
                }
            }
        }
    }

    // THE FLEET'S DELETION.
    when (val d = deletion) {
        FleetDeletion.State.Hidden -> {}
        is FleetDeletion.State.Unknown -> if (admin) {
            SectionHead(FleetDeletion.SECTION_TITLE)
            UnknownLine(FleetDeletion.UNKNOWN, d.why)
            QuietButton(OperatorAccess.TRY_AGAIN, onClick = { asked++ })
        }
        is FleetDeletion.State.Known -> if (d.deletion.applies) {
            val deleting = d.deletion.deleting
            if (deleting != null) {
                SectionHead(FleetDeletion.SECTION_TITLE)
                Text(FleetDeletion.scheduled(FleetDeletion.day(deleting.purgeAt)), style = Design.Style.bodyStrong, color = Design.Palette.attention.now)
                if (deleting.confirmedBy.isNotEmpty()) Hint(FleetDeletion.confirmedBy(deleting.confirmedBy.joinToString(", ")))
                if (admin) {
                    QuietButton(FleetDeletion.CANCEL, onClick = { deletionAct { it.cancelDeletion() } }, enabled = !busy)
                    if (me !in deleting.confirmedBy) {
                        QuietButton(FleetDeletion.CONFIRM, onClick = { deletionAct { it.confirmDeletion() } }, enabled = !busy, destructive = true)
                    }
                }
                SaidLine(said, "deletion")
            } else if (admin) {
                SectionHead(FleetDeletion.SECTION_TITLE)
                val request = d.deletion.requested
                if (request != null) {
                    Text(FleetDeletion.asked(request.by ?: ""), style = Design.Style.label, color = Design.Palette.ink.now)
                    QuietButton(FleetDeletion.WITHDRAW, onClick = { deletionAct { it.withdrawDeletionAsk() } }, enabled = !busy)
                } else {
                    QuietButton(FleetDeletion.ASK, onClick = { askingDelete = true }, enabled = !busy, destructive = true)
                }
                SaidLine(said, "deletion")
            }
        }
    }

    // THE GITHUB ORGANIZATIONS, for an admin.
    when (val o = orgs) {
        GitHubOrgs.State.Hidden -> {}
        is GitHubOrgs.State.Unknown -> {
            SectionHead(GitHubOrgs.SECTION_TITLE)
            UnknownLine(GitHubOrgs.UNKNOWN, o.why)
            QuietButton(OperatorAccess.TRY_AGAIN, onClick = { asked++ })
        }
        is GitHubOrgs.State.Known -> if (o.applies) {
            SectionHead(GitHubOrgs.SECTION_TITLE)
            Hint(GitHubOrgs.ABOUT)
            if (o.orgs.isEmpty()) Hint(GitHubOrgs.NONE)
            Column {
                o.orgs.forEachIndexed { i, org ->
                    if (i > 0) RowHairline()
                    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(org.org, style = Design.Style.body, color = Design.Palette.ink.now)
                            val who = org.addedBy
                            val at = org.addedAt
                            if (who != null && at != null) {
                                Text(GitHubOrgs.addedBy(who, FleetDeletion.day(at)), style = Design.Style.label, color = Design.Palette.inkDim.now)
                            }
                        }
                        QuietButton(GitHubOrgs.REMOVE, onClick = { removing = org.org }, enabled = !busy, destructive = true)
                    }
                }
            }
            QuietButton(GitHubOrgs.ADD, onClick = { addingOrg = true }, enabled = !busy)
            SaidLine(said, "orgs")
        }
    }

    if (granting) {
        OperatorGrantDialog(settings, onDone = { granting = false; asked++ }, onDismiss = { granting = false })
    }
    if (addingOrg) {
        AddGitHubOrgDialog(settings, onDone = { got -> addingOrg = false; orgs = got }, onDismiss = { addingOrg = false })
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
 * TURNING OPERATOR ACCESS ON: a level, a length, and the grant signed here.
 * Look is chosen until an admin chooses more, and an hour until they choose
 * longer.
 */
@Composable
private fun OperatorGrantDialog(settings: Settings, onDone: () -> Unit, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var level by remember { mutableStateOf("look") }
    var ms by remember { mutableLongStateOf(3_600_000L) }
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf<String?>(null) }

    /**
     * Make the grant for this fleet and this admin, sign it with this phone's
     * key, and send it. Nothing is sent that is not signed.
     */
    fun turnOn() {
        scope.launch {
            busy = true
            val fleet = Fleet(settings)
            val id = fleet.fleetId()
            if (id == null) {
                failed = OperatorAccess.NO_FLEET_ID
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
                        failed = OperatorAccess.refusal(status, body)
                    }
                }
                .onFailure { failed = it.message ?: OperatorAccess.NOT_SIGNED }
            busy = false
        }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(OperatorAccess.SHEET_TITLE) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                SectionHead(OperatorAccess.LEVEL_HEAD)
                GrantChoice(OperatorAccess.LOOK, OperatorAccess.LOOK_BODY, level == "look") { level = "look" }
                GrantChoice(OperatorAccess.FIX, OperatorAccess.FIX_BODY, level == "fix") { level = "fix" }
                SectionHead(OperatorAccess.DURATION_HEAD)
                OperatorAccess.DURATIONS.forEach { d -> GrantChoice(d.name, null, ms == d.ms) { ms = d.ms } }
                Text(OperatorAccess.FOOTNOTE, style = Design.Style.micro, color = Design.Palette.inkDim.now)
                AnimatedVisibility(visible = failed != null, enter = fadeIn(Design.Motion.change()), exit = fadeOut(Design.Motion.change())) {
                    SelectionContainer { Hint(failed ?: "", color = Design.Palette.bad.now) }
                }
            }
        },
        confirmButton = { QuietButton(OperatorAccess.TURN_ON_BUTTON, onClick = { turnOn() }, enabled = !busy) },
        dismissButton = { QuietButton(OperatorAccess.CANCEL, onClick = onDismiss) },
    )
}

/**
 * ADDING AN ORGANIZATION: its name, then a GitHub sign-in made for this add
 * alone, whose code goes to the coordinator to check and is not kept.
 */
@Composable
private fun AddGitHubOrgDialog(settings: Settings, onDone: (GitHubOrgs.State.Known) -> Unit, onDismiss: () -> Unit) {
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
                fleet.addGitHubOrg(name, back.code, back.verifier, back.redirectUri).getOrThrow()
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
                .onFailure { if (it !is CancellationException) failed = it.message ?: GitHubOrgs.NO_SIGN_IN }
            busy = false
        }
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(GitHubOrgs.SHEET_TITLE) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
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
                AnimatedVisibility(visible = failed != null, enter = fadeIn(Design.Motion.change()), exit = fadeOut(Design.Motion.change())) {
                    SelectionContainer { Hint(failed ?: "", color = Design.Palette.bad.now) }
                }
            }
        },
        confirmButton = {
            QuietButton(if (busy) GitHubOrgs.WORKING else GitHubOrgs.SIGN_IN_AND_ADD, onClick = { add() }, enabled = !busy && name.isNotEmpty())
        },
        dismissButton = { QuietButton(OperatorAccess.CANCEL, onClick = onDismiss) },
    )
}
