package network.thetech.fleetwright

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.util.Log
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.ui.semantics.Role
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.lifecycleScope
import com.google.firebase.FirebaseApp
import com.google.firebase.installations.FirebaseInstallations
import kotlinx.coroutines.launch

/**
 * The whole app.
 *
 * One screen: what is running, and the three things you would want to do about
 * it from a phone. Everything it knows comes from the coordinator, and every
 * action it takes is an intent — the app never talks to a host directly, so it
 * never has to know which box holds which session.
 */
class MainActivity : ComponentActivity() {

    private val askForNotifications =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { /* declined is fine */ }

    /**
     * Tell the coordinator where to send notifications.
     *
     * On every launch rather than once: registration is keyed by the token, so
     * repeating it is an update rather than a duplicate, and "once" would mean
     * a phone that was configured after its first launch never registers at
     * all. Messaging.onRegistered covers rotation in between.
     *
     * THE FIREBASE INSTALLATION ID, not an FCM registration token. FCM is
     * moving to addressing a message by FID, and firebase-messaging 25.1.0
     * deprecated getToken along with onNewToken. FirebaseInstallations is where
     * that value comes from and is not deprecated.
     *
     * Silent when the app has no coordinator yet — there is nowhere to send it,
     * and an error about that on first launch would be noise in front of the
     * settings screen the person is about to fill in.
     *
     * AND SILENT WHEN THERE IS NO FIREBASE, which used to be a crash.
     * `FirebaseInstallations.getInstance()` reaches for the default FirebaseApp
     * and THROWS when there is not one —
     *
     *     IllegalStateException: Default FirebaseApp is not initialized in this
     *     process network.thetech.fleetwright. Make sure to call
     *     FirebaseApp.initializeApp(Context) first.
     *
     * — which arrived as a fatal from a Play install on 0.2.3+441, and arrived
     * at the worst possible moment. This runs twice: once from `onCreate`,
     * where an unconfigured app returns at the line above without touching
     * Firebase, and once from `onSignedIn`. So the first launch survives, the
     * person fills the settings in, signs in, and the app dies on the last tap
     * of its own onboarding.
     *
     * THERE ARE TWO WAYS TO HAVE NO DEFAULT APP and this repository deliberately
     * ships one of them. `app/build.gradle.kts` applies the Google Services
     * plugin only `if (file("google-services.json").exists())`, so that a fork
     * or a self-hoster can build at all — "push simply does nothing for them,
     * which is the honest outcome rather than a broken build" is the comment
     * there, and it was not true: nothing was doing nothing, this line was
     * killing the app. The other way is the provider that normally does this
     * not having run, which is what a virtualised or cloned app container does
     * to a manifest's ContentProviders.
     *
     * `FirebaseApp.initializeApp` RATHER THAN A try/catch, because it answers
     * both. It is idempotent and returns the app that is already there when the
     * provider did its job; it initialises one when the provider did not, which
     * REPAIRS the second case rather than merely surviving it; and it returns
     * null rather than throwing when there is genuinely no configuration to
     * read, which is the fork, and is the one case where doing nothing is
     * right. A catch would have turned all three into the same shrug.
     *
     * Not fatal, and not hidden either: a fleet app that cannot wake you is
     * still a fleet app you can read, and "Send a test notification" in the
     * settings is where somebody finds out that it cannot — which is the answer
     * this screen already had for a registration that never arrived.
     */
    private fun registerForPush() {
        val settings = Settings(applicationContext)
        if (!settings.configured) return
        val firebase = FirebaseApp.initializeApp(applicationContext)
        if (firebase == null) {
            Log.w("Fleetwright", "no Firebase configuration in this build, so push is off")
            return
        }
        FirebaseInstallations.getInstance(firebase).id.addOnCompleteListener { task ->
            val token = task.result
            if (!task.isSuccessful || token.isNullOrBlank()) {
                Log.w("Fleetwright", "no Firebase installation ID: ${task.exception?.message}")
                return@addOnCompleteListener
            }
            lifecycleScope.launch {
                runCatching { Fleet(settings).registerDevice(token) }
                    .onFailure { Log.w("Fleetwright", "could not register for push: ${it.message}") }
            }
        }
    }

    /**
     * Coming back from a provider.
     *
     * `singleTask` means the redirect resumes THIS activity rather than
     * stacking a second copy, so the callback arrives here and not in
     * onCreate. The manifest has claimed `fleetwright://connected` since the
     * GitHub App round and nothing consumed it, which is why the screen that
     * started the flow needed a "Done" button: the app was being told by hand
     * about a callback it had already received and dropped.
     */
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        WebAuth.deliver(intent)
        notifiedSession.value = sessionNamedBy(intent)
        notifiedHost.value = hostNamedBy(intent)
        notifiedSetup.value = setupNamedBy(intent)
        notifiedHolder.value = holderNamedBy(intent)
        notifiedPool.value = poolNamedBy(intent)
        if (custodyNamedBy(intent)) notifiedCustody.value += 1
        notifiedTask.value = taskNamedBy(intent)
        budgetPageNamedBy(intent)?.let {
            notifiedBudgetPage.value = it
            notifiedBudgetTaps.value += 1
        }
    }

    /**
     * A task waiting for a member to be chosen, from a tapped notification,
     * by id, or null: You opens on that task's page, where the members to
     * choose among are buttons (docs/routing.md). It carries no session
     * name, so it is never taken for a session below.
     *
     * THE ID IS HELD TO A TASK'S SHAPE (taskPageId): this activity is
     * exported, so another app can start it with the same extras, and the id
     * goes into a request's path.
     */
    private val notifiedTask = mutableStateOf<String?>(null)

    private fun taskNamedBy(intent: Intent?): String? {
        if (intent?.getStringExtra("kind") != "task") return null
        return taskPageId(TASK_PAGE_PREFIX + intent.getStringExtra("taskId").orEmpty())
    }

    /**
     * The page under You a tapped notification about a budget asked for
     * (docs/budgets.md), or null: Approvals, when a start waits on this
     * person or their own ask was answered, and a member's page, when it is
     * near or past its budget. Counted as well as named, so a second tap
     * for the same page opens it again. Neither carries a session name, so
     * neither is taken for a session below.
     *
     * THE MEMBER'S ID IS HELD TO A MEMBER'S SHAPE (memberPageId): this
     * activity is exported, so another app can start it with the same
     * extras.
     */
    private val notifiedBudgetPage = mutableStateOf<String?>(null)
    private val notifiedBudgetTaps = mutableStateOf(0)

    private fun budgetPageNamedBy(intent: Intent?): String? = when (intent?.getStringExtra("kind")) {
        "approval" -> APPROVALS_PAGE
        "budget" -> memberPageId(MEMBER_PAGE_PREFIX + intent?.getStringExtra("member").orEmpty())?.let { MEMBER_PAGE_PREFIX + it }
        else -> null
    }

    /**
     * A manager changed this person's vault, from a tapped notification:
     * You opens on Credentials, where what they changed is listed and the
     * switch that allows it is. A count and not a flag, so a second tap
     * opens it again. It carries no session name, so it is never taken for
     * a session below.
     */
    private val notifiedCustody = mutableStateOf(0)

    private fun custodyNamedBy(intent: Intent?): Boolean = intent?.getStringExtra("kind") == "vault-custody"

    /**
     * The hypervisor setup a tapped progress notification was about
     * (XoSetupNotice), by job, or null. Opens Machines on its progress.
     */
    private val notifiedSetup = mutableStateOf<String?>(null)

    private fun setupNamedBy(intent: Intent?): String? {
        if (intent?.getStringExtra(XoSetupNotice.EXTRA_KIND) != XoSetupNotice.KIND) return null
        return intent.getStringExtra(XoSetupNotice.EXTRA_JOB)?.takeIf { XoSetup.JOB_RE.matches(it) }
    }

    /**
     * The session a tapped notification was about, or null.
     *
     * FCM delivers a tray notification's `data` keys as extras on the launcher
     * intent when the tap opens the app, so this needs no PendingIntent of its
     * own: the coordinator sends `event`, `name` and `hostId` beside every
     * notification for exactly this. Until this existed a tap opened the app
     * to whatever was on screen last — the settings, as often as not — and
     * the session that had just asked was two taps further on.
     *
     * A value, not a fact: the list is refreshed from the coordinator, and a
     * name that is no longer there is simply not there.
     */
    private val notifiedSession = mutableStateOf<String?>(null)

    private fun sessionNamedBy(intent: Intent?): String? {
        if (intent?.hasExtra("event") != true) return null
        if (intent.getStringExtra("event").orEmpty().startsWith("host.")) return null
        return intent.getStringExtra("name")?.takeIf { it.isNotBlank() }
    }

    /**
     * The machine a tapped notification was about, for a host event. "deb132
     * cannot start sessions" used to land on the session list, two screens and
     * a scroll from the page that could do something about it.
     */
    private val notifiedHost = mutableStateOf<String?>(null)

    private fun hostNamedBy(intent: Intent?): String? {
        if (intent?.getStringExtra("event")?.startsWith("host.") != true) return null
        return intent.getStringExtra("hostId")?.takeIf { it.isNotBlank() }
    }

    /**
     * A pool's own machine asking to join, by name, from a tapped
     * notification: Machines opens, where it is the first card and Let it in
     * is (HolderAskingCard). It carries no `event`, so it is never taken for
     * a session above.
     */
    private val notifiedHolder = mutableStateOf<String?>(null)

    private fun holderNamedBy(intent: Intent?): String? {
        if (intent?.getStringExtra("kind") != "holder-join") return null
        return intent.getStringExtra("hostId")?.takeIf { it.isNotBlank() }
    }

    /**
     * A pool Xen Orchestra stopped showing, or showed again, from a tapped
     * notification (PoolNotice): its page, or the reconnect for it from the
     * Reconnect button, on the machine that noticed. It carries no `event`,
     * so it is never taken for a session above.
     *
     * ONLY FROM A NOTIFICATION THIS APP DREW: this activity is exported, so
     * another app can start it with the same extras, and without the word
     * PoolNotice put in its own notification that intent names no pool.
     */
    private val notifiedPool = mutableStateOf<PoolTap?>(null)

    private fun poolNamedBy(intent: Intent?): PoolTap? {
        if (!PoolNotice.redeem(this, intent?.getStringExtra(PoolNotice.EXTRA_NONCE))) return null
        return PoolNotice.tap(
            intent?.getStringExtra(PoolNotice.EXTRA_KIND),
            intent?.getStringExtra(PoolNotice.EXTRA_ADDRESS),
            intent?.getStringExtra(PoolNotice.EXTRA_HOST),
            intent?.getStringExtra(PoolNotice.EXTRA_ACTION),
        )
    }

    /**
     * Android 13+ shows nothing until this is granted. Asked once there is a
     * fleet to be notified about: asking on a first launch, before anything is
     * set up, is asking for a permission nobody can yet see a reason for.
     */
    private fun askForNotificationsOnce() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            askForNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // A SCREENSHOT RUN STARTS ON THE DEMO, so the pictures show a fleet
        // rather than an empty state with a Connect button. Debug builds only —
        // see Screenshots.kt for why Android has to be stricter here than iOS.
        //
        // ONLY HERE, not in onNewIntent, which carries the same two lines
        // below. Seeding is a launch-time act: doing it per Intent would
        // rewrite somebody's coordinator and credential every time a
        // notification opened the app.
        if (Screenshots.seedIfAsked(intent, Settings(this))) {
            Log.i("Fleetwright", "screenshots: seeded onto ${Demo.LABEL}")
        }

        // The cold-start case: the app was not running when the browser
        // redirected, so the callback is the launch Intent rather than a new
        // one. Same delivery, and the flow filters anything that is not ours.
        WebAuth.deliver(intent)
        notifiedSession.value = sessionNamedBy(intent)
        notifiedHost.value = hostNamedBy(intent)
        notifiedSetup.value = setupNamedBy(intent)
        notifiedHolder.value = holderNamedBy(intent)
        notifiedPool.value = poolNamedBy(intent)
        if (custodyNamedBy(intent)) notifiedCustody.value += 1
        notifiedTask.value = taskNamedBy(intent)
        budgetPageNamedBy(intent)?.let {
            notifiedBudgetPage.value = it
            notifiedBudgetTaps.value += 1
        }

        // A fleet app that cannot tell you a session is waiting has lost its
        // main reason to exist, so this is asked as soon as there is a fleet.
        if (Settings(this).configured) askForNotificationsOnce()

        registerForPush()

        setContent {
            // MaterialTheme with no argument is lightColorScheme() forever, which
            // is how this app had a dark theme in the manifest and a white screen
            // in the hand. It was then dynamic colour — the wallpaper's palette —
            // which fixed the white screen and cost the app any colour of its
            // own: the same screen came out teal on one phone and mauve on
            // another, none of it agreed with the console, and "amber means
            // something is waiting for you" cannot be true when amber is
            // whatever the wallpaper had.
            //
            // FleetwrightTheme is the palette, the type scale and the radius
            // hierarchy from Design.kt, which is the same table the console and
            // the iOS app are built from.
            FleetwrightTheme {
                FleetScreen(
                    onSignedIn = {
                        askForNotificationsOnce()
                        registerForPush()
                    },
                    // Read once, from the intent that started this activity. A
                    // shortcut tap is the only thing that sets it.
                    launchKindId = intent?.getStringExtra(SessionKinds.EXTRA_KIND_ID),
                    notifiedSession = notifiedSession.value,
                    notifiedHost = notifiedHost.value,
                    notifiedSetup = notifiedSetup.value,
                    notifiedHolder = notifiedHolder.value,
                    notifiedPool = notifiedPool.value,
                    notifiedCustody = notifiedCustody.value,
                    notifiedTask = notifiedTask.value,
                    notifiedBudgetPage = notifiedBudgetPage.value,
                    notifiedBudgetTaps = notifiedBudgetTaps.value,
                )
            }
        }
    }
}

/**
 * WHAT A START SENT FROM A MEMBER'S PAGE OR A TASK'S SAID, for that page to
 * draw: the start that was sent, the fleet's sentence, and the refusal that
 * can be acted on when it was one of those (RefusedStart).
 *
 * THE ANSWER IS DRAWN WHERE THE START WAS PRESSED, as iOS draws it
 * (OrgView.swift, TasksView.swift). Android used to move the person to
 * Sessions instead, off the member or the task they were looking at. The
 * request is still sent from FleetScreen, which outlives the page, so the
 * answer is kept here, where a page that is open can read it, and not
 * handed down through every screen between them.
 */
internal data class PageStart(val request: StartRequest, val text: String, val refused: RefusedStart?)

/**
 * The one such start whose page is open. A page sets it by sending a start
 * and clears it when it is left, so an answer is never drawn on a page
 * opened afterwards; the notification says it then, as it always did.
 */
internal object PageStarts {
    var last by mutableStateOf<PageStart?>(null)
}

/**
 * The app, as three places rather than one screen with a panel on top.
 *
 * It was a session list with everything else behind a Settings button that
 * swapped the list for an 1,100-line panel: the build number, the coordinator
 * URL, every host card with six buttons on it, Siri, People, the sign-in, the
 * pin, the runner repository, this phone's GitHub sign-in, the vault, a
 * temporary machine, runner tokens, the same hosts again, devices, activity,
 * and a test notification. Every other screen was a dialog on top of that.
 *
 * Three places, one job each, the same three as iOS:
 *
 *   Sessions   what is running, and answering what is asking
 *   Machines   is each machine well, and doing something about one
 *   You        who you are here, what your sessions may use, and setup
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FleetScreen(
    onSignedIn: () -> Unit = {},
    launchKindId: String? = null,
    notifiedSession: String? = null,
    notifiedHost: String? = null,
    notifiedSetup: String? = null,
    notifiedHolder: String? = null,
    notifiedPool: PoolTap? = null,
    notifiedCustody: Int = 0,
    notifiedTask: String? = null,
    notifiedBudgetPage: String? = null,
    notifiedBudgetTaps: Int = 0,
) {
    val context = LocalContext.current
    val settings = remember { Settings(context) }
    val outbox = remember { Outbox(context) }
    val fleet = remember { Fleet(settings, outbox) }
    // What is waiting, so the pending row can say how many; and what expired
    // unsent, so each can be said and dismissed.
    var pending by remember { mutableStateOf(outbox.waiting.size) }
    var expired by remember { mutableStateOf(outbox.expired) }
    val scope = rememberCoroutineScope()

    // rememberSaveable, not remember: a rotation destroys and recreates the
    // activity, and plain `remember` state does not survive that. An
    // unconfigured app opens on You, where the fleet's address and the sign-in
    // now sit together.
    var tab by rememberSaveable { mutableStateOf(if (settings.configured) "sessions" else "you") }
    var signedIn by remember { mutableStateOf(settings.configured) }
    // WHETHER THIS PERSON IS AN ADMIN. Null is cannot tell (not asked yet, or a
    // coordinator too old to say), and admin-only rows are drawn only for true:
    // a member never meets a control that only answers "needs an admin".
    var admin by remember { mutableStateOf<Boolean?>(null) }
    // An admin viewing the fleet as a member: every request says so and the
    // coordinator answers it as a member's (see Settings.viewAsMember).
    var viewAsMember by remember { mutableStateOf(settings.viewAsMember) }
    val showsAdmin = admin == true && !viewAsMember
    // The machine a notification or the reassurance line asked to open.
    var openHost by remember { mutableStateOf<String?>(null) }
    var showStart by rememberSaveable { mutableStateOf(false) }
    var showActivity by rememberSaveable { mutableStateOf(false) }
    // The kind a launcher shortcut asked for, consumed once.
    var pendingKindId by rememberSaveable { mutableStateOf<String?>(null) }
    var status by rememberSaveable { mutableStateOf("") }
    // THE TITLE OVER A REFUSAL (Fleet.Reply.title), when the status is one:
    // the card then leads with the word and keeps the coordinator's sentence
    // under Details, collapsed. Null for anything else the card quotes, which
    // is drawn as it always was. Set beside every `status` a refusal can set.
    var statusTitle by rememberSaveable { mutableStateOf<String?>(null) }
    // A START YOUR FLEET REFUSED AT A BUDGET OR FOR WANT OF APPROVAL
    // (docs/budgets.md), with the start that was sent, so the same one can
    // be sent again. Drawn in the status card's place while its sentence is
    // still the status, and gone with it. Not saved: it is an offer to send
    // something, and one restored after the process died would be stale.
    var refusedStart by remember { mutableStateOf<RefusedStart?>(null) }
    // The session list is deliberately NOT saved: it is a cache of what the
    // coordinator said, and a stale list restored across a rotation would show
    // sessions that may since have stopped.
    var sessions by remember { mutableStateOf(listOf<Fleet.Session>()) }
    // Hosts, for the bin — which is fleet-wide and therefore needs them all.
    var binHosts by remember { mutableStateOf(listOf<Fleet.FleetHost>()) }
    // Whether the fleet has answered for binHosts at all: false until the
    // first answer, and what the reassurance line says instead of "no
    // machines are reporting" of a list that is only empty because nothing
    // has filled it yet (Reassurance.heard).
    var hostsHeard by remember { mutableStateOf(false) }
    var showBin by rememberSaveable { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    // Eggs.kt: when the list was pulled to refresh, in seconds. Not saved, so
    // a new visit starts calm.
    var pulls by remember { mutableStateOf(listOf<Long>()) }
    /** The session whose workspace is open, if any. */
    var browsing by remember { mutableStateOf<Fleet.Session?>(null) }
    // The session whose sheet is open: the state sentence, the pane watched,
    // Files, Output and Forget.
    var inspecting by remember { mutableStateOf<Fleet.Session?>(null) }
    // The task whose page is open over a session's sheet, by id (docs/tasks.md).
    var taskFor by remember { mutableStateOf<String?>(null) }
    // A RUNNING SESSION'S PORT, ON THIS PHONE (docs/browse.md): which port
    // is asked first, then the page opens on http://localhost:<port>/.
    var portFor by remember { mutableStateOf<Fleet.Session?>(null) }
    var pageFor by remember { mutableStateOf<Pair<Fleet.Session, String>?>(null) }
    // Whether this person's Claude login is kept for their runners (ClaudeSetup.kt).
    var claude by remember { mutableStateOf<ClaudeKept?>(null) }
    var claudePutOff by remember { mutableStateOf(settings.claudeSetupPutOff) }
    var settingUpClaude by remember { mutableStateOf(false) }

    /**
     * @param keepStatus keep whatever is already on screen if the list call
     *   succeeds. Set after an action, whose reply text is the only
     *   confirmation the coordinator ever gives.
     */
    val haptic = LocalHapticFeedback.current
    val reduced = Design.Motion.reduced()

    suspend fun reload(keepStatus: Boolean = false) {
        if (!settings.configured) return
        busy = true
        val reply = fleet.list()
        sessions = reply.sessions
        // A failure is shown, never swallowed: "nothing here" and "I could
        // not reach the coordinator" look identical otherwise.
        status = if (!reply.ok) reply.text.said() else if (keepStatus) status else ""
        statusTitle = if (!reply.ok) reply.title else if (keepStatus) statusTitle else null
        // THE BIN'S CONTENTS, which `list` does not carry. Falls back to what
        // we already had: a fleet call that fails must not blank the list.
        // HEARD is what the reassurance line reads: a failed ask with nothing
        // held leaves it unheard, and said.
        runCatching { fleet.fleetHosts() }
            .onSuccess { binHosts = it; hostsHeard = true }
            // The verdict, then the error on its own line: it is quoted
            // evidence, not the sentence.
            .onFailure { if (!hostsHeard && status.isBlank()) status = "Couldn't load machines.\n${it.message ?: "no answer"}" }
        pending = outbox.waiting.size
        expired = outbox.expired
        busy = false
    }

    fun refresh(keepStatus: Boolean = false) {
        scope.launch { reload(keepStatus) }
    }

    /**
     * Run one verb and quote what came back, then re-list.
     *
     * FELT, NOT ONLY SEEN. Stop, Resume and an answer each say in the hand
     * whether the fleet took them, and a refusal feels different from a yes:
     * the quoted reply is at the top of a list read at arm's length at night.
     */
    fun act(work: suspend () -> Fleet.Reply) {
        scope.launch {
            busy = true
            val reply = work()
            status = reply.text.said()
            statusTitle = if (reply.ok) null else reply.title
            haptic.performHapticFeedback(if (reply.ok) HapticFeedbackType.Confirm else HapticFeedbackType.Reject)
            busy = false
            reload(keepStatus = true)
        }
    }

    /**
     * Start a session without making anybody watch it happen. THE SHEET
     * CLOSES ON TAP, and the coroutine is owned HERE, because a job scoped to a
     * dismissed composable is one that may not finish.
     */
    fun startInBackground(request: StartRequest) {
        // Whether a member's page or a task's sent this, and is still open
        // to draw the answer (PageStarts).
        fun fromPage() = PageStarts.last?.request == request
        // ON A MACHINE THAT DOES NOT EXIST YET. The coordinator holds the
        // session with the dispatch and starts it when the runner joins.
        request.platform?.let { platform ->
            val label = request.imageLabel ?: newMachineChoices.firstOrNull { it.platform == platform }?.label ?: "New machine"
            val lowered = label.replaceFirstChar { it.lowercase() }
            status = if (platform == "lab") {
                "Making a $lowered in a lab of its own. Your session starts when it's ready."
            } else if (platform == "vm") {
                "Making a $lowered. Your session starts when it's ready."
            } else {
                "Starting a $lowered on GitHub. Your session starts when it's ready."
            }
            val start = buildMap {
                request.title?.let { put("title", it) }
                request.brief?.let { put("brief", it) }
                request.mode?.let { put("mode", it) }
                request.task?.let { put("task", it) }
                // ITS CHECKPOINT SETTING, held with the rest and signed into
                // the grant for the start this becomes (HELD_START_KEYS).
                request.checkpoint?.let { putAll(it.params) }
            }
            scope.launch {
                val reply = fleet.provision(platform, minutes = request.minutes, start = start, template = request.template, network = request.network, group = request.group, image = request.runnerImage)
                val text = reply.text.ifBlank { "Asked for it." }
                // TITLED BY WHICH REFUSAL (Fleet.Reply.title), with the
                // coordinator's sentence as the body: "No machine available"
                // and "Not your machine" are different news, and one title
                // for every refusal made them the same. Same as iOS.
                LocalNotice.post(context, if (reply.ok) "Machine on its way" else reply.title, text)
                status = text
                statusTitle = if (reply.ok) null else reply.title
                reload(keepStatus = true)
            }
            return
        }
        // SAID DIFFERENTLY WHEN IT HAS NOTHING TO DO: a session with no profile
        // is waiting for a person.
        status = if (request.profile == null && request.task == null) {
            "Starting a session. It will come up idle, waiting for you."
        } else {
            "Starting a session. You will get a notification when it is ready."
        }
        refusedStart = null
        if (fromPage()) PageStarts.last = PageStart(request, status, null)
        scope.launch {
            val text = try {
                // ON A TASK: the fleet's own start parameters, signed and
                // sent as it gave them, with the machine beside them
                // (docs/tasks.md). Nothing of the request's own is put in.
                val onTask = request.onTask
                val reply = if (onTask != null) {
                    fleet.startOnTask(onTask, host = request.host)
                } else {
                    fleet.start(
                        title = request.title,
                        brief = request.brief,
                        mode = request.mode,
                        host = request.host,
                        profile = request.profile,
                        secret = request.secret,
                        task = request.task,
                        member = request.member,
                        engines = request.engines,
                        spawn = request.spawn,
                        checkpoint = request.checkpoint,
                    )
                }
                // BY WHAT THE FLEET SAID, not by whether it answered: a refusal
                // is an answer, and "Session ready" over "unknown (connected, no
                // health report yet)" sent somebody looking for a session that
                // did not exist.
                // And by WHICH refusal: one that is a setting on the machine
                // is titled as that, not as a failure to try again.
                LocalNotice.post(context, if (reply.ok) "Session ready" else reply.refusedStartTitle, reply.text.ifBlank { "Started." })
                statusTitle = if (reply.ok) null else reply.refusedStartTitle
                // WAITING FOR APPROVAL, OR STOPPED AT A BUDGET: kept with
                // the start that was sent, so the card can offer to approve
                // it and send the same one again. Null for any other answer.
                refusedStart = refusedStartOf(request, reply, reply.text.ifBlank { "Started." })
                reply.text.ifBlank { "Started." }
            } catch (e: Exception) {
                statusTitle = null
                // A TIMEOUT IS NOT A FAILURE: `start` carries an idempotency
                // key, so the session may well exist.
                val message = e.message.orEmpty()
                val timedOut = e is java.net.SocketTimeoutException || message.contains("timeout", true)
                // From a member's page or a task's there is nothing to pull:
                // the session, if there is one, is under Sessions. The same
                // two sentences as iOS, each where iOS says it.
                val out = if (timedOut) {
                    if (fromPage()) "Not sure it started. Look under Sessions." else "Not sure it started. Pull to refresh."
                } else {
                    message.ifBlank { "could not start" }
                }
                LocalNotice.post(context, if (timedOut) "Session may be starting" else "Could not start a session", out)
                out
            }
            status = text
            if (fromPage()) PageStarts.last = PageStart(request, text, refusedStart)
            reload(keepStatus = true)
        }
    }

    // Launched from a shortcut: open the sheet with that kind already chosen.
    LaunchedEffect(launchKindId) {
        if (launchKindId != null) {
            pendingKindId = launchKindId
            tab = "sessions"
            showStart = true
        }
    }

    // A tapped notification lands where it is about: the session's sheet, or
    // a machine's page for a host event.
    LaunchedEffect(notifiedSession) {
        if (notifiedSession != null) {
            tab = "sessions"
            refresh()
        }
    }
    LaunchedEffect(notifiedHost) {
        if (notifiedHost != null) {
            openHost = notifiedHost
            tab = "machines"
        }
    }
    // A pool's own machine asking to join, tapped: Machines, where it is first.
    LaunchedEffect(notifiedHolder) {
        if (notifiedHolder != null) tab = "machines"
    }
    // A manager's change to this person's vault, tapped: You, on Credentials.
    var openYou by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(notifiedCustody) {
        if (notifiedCustody > 0) {
            openYou = "credentials"
            tab = "you"
        }
    }
    // A task waiting for a member to be chosen, tapped: You, on that task's
    // page, where the members to choose among are.
    LaunchedEffect(notifiedTask) {
        if (notifiedTask != null) {
            openYou = TASK_PAGE_PREFIX + notifiedTask
            tab = "you"
        }
    }
    // A start waiting on this person, their own ask answered, or a member
    // near or past its budget, tapped: You, on Approvals or on that member.
    LaunchedEffect(notifiedBudgetTaps) {
        if (notifiedBudgetTaps > 0 && notifiedBudgetPage != null) {
            openYou = notifiedBudgetPage
            tab = "you"
        }
    }
    // A hypervisor setup's progress notification, tapped: Machines, with the
    // job's progress open, rather than whatever was on screen last.
    var openSetup by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(notifiedSetup) {
        if (notifiedSetup != null) {
            openSetup = notifiedSetup
            tab = "machines"
        }
    }
    // A pool's notification, tapped: Machines, with its page or its
    // reconnect open, rather than whatever was on screen last.
    var openPool by remember { mutableStateOf<PoolTap?>(null) }
    LaunchedEffect(notifiedPool) {
        if (notifiedPool != null) {
            openPool = notifiedPool
            tab = "machines"
        }
    }
    // AND THE SESSION THE NOTIFICATION WAS ABOUT IS OPENED, once per tap,
    // from the fresh list once it has arrived and still holds the name.
    var openedFor by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(notifiedSession, sessions) {
        if (notifiedSession != null && notifiedSession != openedFor) {
            sessions.firstOrNull { it.name == notifiedSession }?.let {
                inspecting = it
                openedFor = notifiedSession
            }
        }
    }

    // BACK IN FRONT. This used to collect only a Proxmox VE line that ended
    // while the app was away, so a phone that sat in a pocket while a session
    // changed state showed the pocket's list until somebody pulled, and a
    // command held through the outage waited for the next sign-in to be
    // sent. The fleet is asked again, what was held goes, and the handoff is
    // still collected. The first resume is the launch, which the sign-in
    // effect below already covers.
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var resumes by remember { mutableStateOf(0) }
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_RESUME) resumes++ }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(resumes) {
        if (resumes > 1 && signedIn) {
            reload(keepStatus = true)
            val sent = outbox.flush { entry ->
                runCatching {
                    val reply = fleet.resend(entry)
                    // A REFUSAL COUNTS AS DELIVERED: the fleet answered.
                    if (!reply.ok) { status = reply.text.said(); statusTitle = reply.title }
                }
            }
            pending = outbox.waiting.size
            expired = outbox.expired
            if (sent > 0) reload(keepStatus = true)
            // Every kind of setup this phone is owed a result from, not only
            // Proxmox: a Xen Orchestra setup that finished while the app was
            // away was collected only at the next launch or on its own screen.
            XoHandoff.collectPending(settings, fleet)
            ProxmoxThroughHandoff.collectPending(settings, fleet)
            ProxmoxDirectHandoff.collectPending(settings)
        }
    }

    // WHETHER THE FLEET MOVED TO AN ADDRESS OF ITS OWN, and following it when
    // every check holds (Moving.follow), beside the loads below rather than
    // before them: on sign-in and launch, and each time the app comes back to
    // the front, as iOS does. Nothing happens otherwise.
    LaunchedEffect(signedIn, resumes) {
        if (signedIn) Moving.follow(context, settings)
    }
    // FLUSHED ON EVERY SIGN-IN AND LAUNCH, which is the moment we learn the
    // fleet answers. Not on a timer: a timer retries into an outage.
    LaunchedEffect(signedIn, viewAsMember) {
        admin = if (signedIn) fleet.me().getOrNull() else null
        claude = if (signedIn) claudeKept(settings) else null
        if (!signedIn) {
            sessions = emptyList()
            binHosts = emptyList()
            hostsHeard = false
            return@LaunchedEffect
        }
        reload()
        val sent = outbox.flush { entry ->
            runCatching {
                val reply = fleet.resend(entry)
                // A REFUSAL COUNTS AS DELIVERED: the fleet answered.
                if (!reply.ok) status = reply.text.said()
            }
        }
        pending = outbox.waiting.size
        expired = outbox.expired
        if (sent > 0) reload(keepStatus = true)
        // A token a finished hypervisor setup handed back while the app was
        // closed is collected now (XoHandoff).
        XoHandoff.collectPending(settings, fleet)
        // And a Proxmox VE line whose screen was closed is kept in the vault:
        // sealed back by a machine (ProxmoxThroughHandoff), or left on the
        // node by a run this phone started (ProxmoxDirectHandoff).
        ProxmoxThroughHandoff.collectPending(settings, fleet)
        ProxmoxDirectHandoff.collectPending(settings)
    }

    if (showStart) {
        StartSheet(
            settings = settings,
            preselectedKindId = pendingKindId,
            onDismiss = {
                showStart = false
                pendingKindId = null
            },
            onStart = { request -> startInBackground(request) },
        )
    }
    browsing?.let { session ->
        FilesSheet(
            fleet = fleet,
            session = session.name,
            // The host explicitly: a session lives on ONE box.
            host = session.hostId,
            onDismiss = { browsing = null },
        )
    }
    if (settingUpClaude) {
        ClaudeSetupScreen(settings, onDismiss = {
            settingUpClaude = false
            scope.launch { claude = claudeKept(settings) }
        })
    }
    // THE TASK A SESSION IS WORK ON, opened from that session's sheet. A
    // start from its page closes both and is sent like any other.
    taskFor?.let { id ->
        TaskPage(
            settings = settings,
            id = id,
            onDismiss = { taskFor = null },
            onStart = { request ->
                taskFor = null
                inspecting = null
                startInBackground(request)
            },
        )
    }
    inspecting?.let { session ->
        SessionSheet(
            fleet = fleet,
            initial = session,
            resumeKept = binHosts.firstOrNull { it.hostId == session.hostId }?.resumeKept,
            machineEgress = binHosts.firstOrNull { it.hostId == session.hostId }?.egress,
            onDismiss = { inspecting = null },
            onChanged = { refresh(keepStatus = true) },
            onFiles = { browsing = session },
            onTask = { id -> taskFor = id },
            machineSeen = binHosts.firstOrNull { it.hostId == session.hostId }?.egressSeen,
            machineAllow = EgressAllow.machine(binHosts.firstOrNull { it.hostId == session.hostId }),
            // Only where the session's machine opens its sessions' ports (C-2).
            onOpenPort = if (binHosts.firstOrNull { it.hostId == session.hostId }?.opensSessionPorts == true) {
                { portFor = session }
            } else {
                null
            },
        )
    }
    portFor?.let { session ->
        BrowsePortDialog(
            session = session.name,
            host = session.hostId ?: "",
            onOpen = { url ->
                portFor = null
                pageFor = session to url
            },
            onDismiss = { portFor = null },
        )
    }
    pageFor?.let { (session, url) ->
        session.hostId?.let { host ->
            BrowsePage(settings, host, session.name, start = url) { pageFor = null }
        }
    }
    if (showBin) {
        RecycleBinSheet(settings = settings, hosts = binHosts, onDismiss = { showBin = false }, onChanged = { refresh(keepStatus = true) })
    }
    if (showActivity) ActivitySheet(settings, onDismiss = { showActivity = false })

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text(when (tab) { "machines" -> "Machines"; "you" -> "You"; else -> "Fleetwright" }) },
                actions = {
                    if (tab == "sessions" && settings.configured) {
                        // THE BIN, WITH THE SESSIONS, reachable when empty too:
                        // a safety net nobody can find until they need it does
                        // not reassure anybody.
                        val bin = binHosts.sumOf { it.bin.size }
                        TextButton(onClick = { showBin = true }) { Text(if (bin > 0) "Bin ($bin)" else "Bin") }
                        // WHAT HAPPENED WHILE THE APP WAS CLOSED, beside the bin.
                        TextButton(onClick = { showActivity = true }) { Text("Activity") }
                    }
                },
            )
        },
        bottomBar = {
            // THE SHORT BAR, Material 3's current one: shorter than the old
            // NavigationBar, with the mark above its word. The marks were empty
            // slots, so the three tabs read as three words; they are now the
            // same list, rack and person iOS shows in the same places.
            ShortNavigationBar {
                listOf(
                    Triple("sessions", "Sessions", NavIcons.sessions),
                    Triple("machines", "Machines", NavIcons.machines),
                    Triple("you", "You", NavIcons.you),
                ).forEach { (key, label, mark) ->
                    ShortNavigationBarItem(
                        selected = tab == key,
                        onClick = { tab = key },
                        icon = { Icon(mark, contentDescription = null) },
                        label = { Text(label) },
                    )
                }
            }
        },
        floatingActionButton = {
            if (settings.configured && tab == "sessions") {
                ExtendedFloatingActionButton(
                    text = { Text("New session") },
                    icon = {},
                    // Opens the sheet rather than starting immediately: a
                    // session nobody described is one nobody recognises later.
                    onClick = { showStart = true },
                )
            }
        },
    ) { padding ->
        // THE BOTTOM BAR'S HEIGHT IS RESERVED, so the last card is never
        // under it.
        val inner = Modifier.padding(padding).fillMaxSize()
        when (tab) {
            "machines" -> MachinesScreen(
                settings = settings,
                admin = showsAdmin,
                viewAsMember = viewAsMember,
                opening = openHost,
                onOpened = { openHost = null },
                modifier = inner,
                resumingSetup = openSetup,
                onResumed = { openSetup = null },
                poolTap = openPool,
                onPoolTapped = { openPool = null },
            )
            "you" -> YouScreen(
                settings = settings,
                admin = admin,
                viewAsMember = viewAsMember,
                onViewAsMember = {
                    settings.viewAsMember = it
                    viewAsMember = it
                },
                onSignedIn = {
                    signedIn = true
                    // Signing in is what makes push registration possible at
                    // all — before it there is no credential to POST with.
                    onSignedIn()
                },
                onSignedOut = {
                    settings.viewAsMember = false
                    viewAsMember = false
                    signedIn = false
                },
                modifier = inner,
                opening = openYou,
                onOpened = { openYou = null },
                // A START FROM A MEMBER'S PAGE OR A TASK'S is sent like any
                // other, and its answer is drawn on that page, where the
                // person is (PageStarts). They are not moved to Sessions.
                onStart = { request ->
                    PageStarts.last = PageStart(request, "", null)
                    startInBackground(request)
                },
            )
            else -> PullToRefreshBox(
                isRefreshing = refreshing,
                onRefresh = {
                    pulls = pulls + System.currentTimeMillis() / 1000
                    scope.launch {
                        refreshing = true
                        reload()
                        refreshing = false
                    }
                },
                modifier = inner,
            ) {
                // ONLY A SESSION THAT IS ASKING IS A CARD; THE REST ARE ROWS.
                // The asking ones first, then the others, each in the order
                // the fleet sent them: no sort is added here.
                val asking = sessions.filter { it.prompt != null }
                val calm = sessions.filter { it.prompt == null }
                // NO SPACING FROM THE LIST ITSELF. It put 16dp between every
                // item, which is right between cards and wrong between rows,
                // which sit together with a hairline; each item says its own.
                LazyColumn(
                    Modifier.padding(horizontal = Design.Space.page),
                ) {
                    item {
                        Column(
                            Modifier.padding(top = Design.Space.groupTight, bottom = Design.Space.groupTight),
                            verticalArrangement = Arrangement.spacedBy(Design.Space.groupTight),
                        ) {
                            if (busy && !refreshing) LinearProgressIndicator(Modifier.fillMaxWidth())
                            // SAID WHERE IT IS SEEN. An admin viewing as a
                            // member is looking at a smaller fleet than theirs.
                            if (viewAsMember) {
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .fleetCard(radius = Design.Radius.row, fill = Design.Palette.inner.now)
                                        .padding(horizontal = Design.Space.inside),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text("Viewing as a member", style = Design.Style.bodySmall, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
                                    TextButton(
                                        onClick = { settings.viewAsMember = false; viewAsMember = false },
                                        modifier = Modifier.heightIn(min = 48.dp),
                                    ) { Text("Switch back") }
                                }
                            }
                            // FIRST, ALWAYS, ABOVE THE LIST. "Nothing needs you"
                            // is the most important state in the system.
                            //
                            // AND IT GOES WHERE IT POINTS: one unwell machine
                            // opens its page; several open the list.
                            val summary = Reassurance.of(sessions, binHosts, hostsHeard)
                            val unwell = binHosts.filter { it.state != "healthy" }.map { it.hostId }
                            if (unwell.isEmpty()) {
                                ReassuranceBanner(summary)
                            } else {
                                Box(
                                    Modifier.clickable(role = Role.Button) {
                                        openHost = unwell.singleOrNull()
                                        tab = "machines"
                                    },
                                ) { ReassuranceBanner(summary) }
                            }
                            // Eggs.kt: pulled four times in a minute. Under the
                            // assurance line, where the pull happened and the
                            // eye is, in the dimmest ink, and never on the line
                            // itself. It sat under the last card, off screen
                            // while pulling on a fleet of any size.
                            Eggs.pullLine(pulls)?.let { line ->
                                Text(line, style = Design.Style.bodySmall, color = Design.Palette.inkDim.now)
                            }
                            // THE ONBOARDING ASK, under the line that says
                            // whether anything needs you. A session runs on its
                            // starter's own Claude account, and a runner started
                            // with none kept refused the session it was started
                            // for, with nothing on the way there having asked.
                            if (!claudePutOff && (claude == ClaudeKept.Missing || claude == ClaudeKept.NeedsGitHub) &&
                                settings.configured && !Demo.isActive(settings.coordinatorUrl)
                            ) {
                                ClaudeSetupCard(
                                    onSetUp = { settingUpClaude = true },
                                    onPutOff = { settings.claudeSetupPutOff = true; claudePutOff = true },
                                )
                            }
                            // A START THAT WAITS FOR APPROVAL, OR STOPPED AT A
                            // BUDGET, is its sentence in full and what can be
                            // done about it (RefusedStartCard), in the status
                            // card's place while that sentence is the status.
                            val refusedNow = refusedStart?.takeIf { it.text == status }
                            if (refusedNow != null) {
                                RefusedStartCard(settings, refusedNow) { startInBackground(refusedNow.request) }
                            } else if (status.isNotBlank()) {
                                // Evidence quoted from somewhere else, on an
                                // inner surface rather than a card of its own.
                                // A REFUSAL LEADS WITH ITS TITLE (statusTitle),
                                // the one to three words for its code, and
                                // keeps the coordinator's sentence under
                                // Details, collapsed: the row says the verdict,
                                // the mechanism waits to be asked for
                                // (docs/design-system.md, Words). Same as iOS.
                                val title = statusTitle
                                if (title != null) {
                                    Column(
                                        Modifier
                                            .fillMaxWidth()
                                            .fleetCard(radius = Design.Radius.row, fill = Design.Palette.inner.now)
                                            .padding(Design.Space.inside),
                                    ) {
                                        Text(title, style = Design.Style.body, color = Design.Palette.ink.now)
                                        Details(status)
                                    }
                                } else {
                                    Text(
                                        status,
                                        Modifier
                                            .fillMaxWidth()
                                            .fleetCard(radius = Design.Radius.row, fill = Design.Palette.inner.now)
                                            .padding(Design.Space.inside),
                                        fontFamily = FontFamily.Monospace,
                                        style = Design.Style.label,
                                        color = Design.Palette.ink.now,
                                    )
                                }
                            }
                            // WHAT IS WAITING, because a queue nobody can see is
                            // a surprise arriving later. Where it waits and what
                            // sends it (Outbox) is mechanism, not news.
                            if (pending > 0) {
                                Text(
                                    if (pending == 1) "1 action waiting to send."
                                    else "$pending actions waiting to send.",
                                    Modifier
                                        .fillMaxWidth()
                                        .fleetCard(radius = Design.Radius.row, fill = Design.Palette.inner.now)
                                        .padding(Design.Space.inside),
                                    style = Design.Style.bodySmall,
                                    color = Design.Palette.inkDim.now,
                                )
                            }
                            // AND WHAT WAS NOT SENT. A held command that outlived
                            // its twelve hours used to be deleted on the next
                            // flush, so a start queued on the train was gone the
                            // next afternoon and the list got shorter: a queue
                            // that forgets is a queue that lies (Outbox). Each
                            // stays, in the person's own words, until dismissed.
                            // Same words as iOS.
                            expired.forEach { entry ->
                                Row(
                                    Modifier
                                        .fillMaxWidth()
                                        .fleetCard(radius = Design.Radius.row, fill = Design.Palette.inner.now)
                                        .padding(Design.Space.inside),
                                    horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
                                    verticalAlignment = Alignment.Top,
                                ) {
                                    Column(Modifier.weight(1f)) {
                                        Text("Not sent: ${entry.summary}", style = Design.Style.bodySmall, color = Design.Palette.attention.now)
                                        Text(
                                            "Held for more than 12 hours with no connection, so it was not sent. Ask again if you still want it.",
                                            style = Design.Style.label,
                                            color = Design.Palette.inkDim.now,
                                        )
                                    }
                                    TextButton(onClick = { outbox.drop(entry.id); expired = outbox.expired }) { Text("Dismiss") }
                                }
                            }
                            if (sessions.isEmpty() && !busy) {
                                EmptySessions(
                                    configured = settings.configured,
                                    // TWO DIFFERENT EMPTY SCREENS, as on iOS. A
                                    // person with nowhere to run anything is
                                    // looking at a setup step, not an empty list,
                                    // and whether they are is their vault's
                                    // answer (ClaudeKept): null and CannotTell
                                    // say nothing.
                                    needsSetup = binHosts.isNotEmpty() && (claude == ClaudeKept.Missing || claude == ClaudeKept.NeedsGitHub),
                                    onSetUp = { settingUpClaude = true },
                                    onSignIn = { tab = "you" },
                                )
                            }
                        }
                    }
                    // Every session was the same tall card with its own Stop
                    // and Remote Control, so a calm fleet of eight was eight
                    // control panels and the one asking differed from the rest
                    // only by its ring. Now the asking ones are cards and the
                    // rest are rows, and the list's only buttons are answers.
                    //
                    // STOP, RESUME, FILES, OUTPUT AND FORGET ARE ON THE
                    // SESSION'S PAGE, and only there. Stop and Resume were one
                    // tap from the list and are now two; that is the trade,
                    // made on purpose (docs/app-parity.md).
                    //
                    // A CARD MOVES TO WHERE IT NOW BELONGS: a new one arrives,
                    // a forgotten one leaves, and a session that starts asking
                    // leaves the rows and arrives as a card at the top, because
                    // the key says which it is. No travel when animations are off.
                    items(asking + calm, key = { (if (it.prompt != null) "ask/" else "row/") + "${it.hostId}/${it.name}" }) { session ->
                        val motion = Modifier.animateItem(
                            fadeInSpec = Design.Motion.change(),
                            placementSpec = Design.Motion.settle(reduced),
                            fadeOutSpec = Design.Motion.change(),
                        )
                        if (session.prompt != null) {
                            AskCard(
                                modifier = motion.padding(bottom = Design.Space.groupTight),
                                session = session,
                                busy = busy,
                                onAnswer = { option -> act { fleet.answer(session.name, option, session.prompt?.id, session.hostId) } },
                                onInspect = { inspecting = session },
                                onOpen = { url -> context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) },
                            )
                        } else {
                            Column(motion) {
                                // The list's separator, between two rows only.
                                if (session != calm.first()) RowHairline()
                                SessionListRow(
                                    session = session,
                                    resumeKept = binHosts.firstOrNull { it.hostId == session.hostId }?.resumeKept,
                                    onInspect = { inspecting = session },
                                )
                            }
                        }
                    }
                    item { Spacer(Modifier.heightIn(min = 88.dp)) }
                }
            }
        }
    }
}

/**
 * Nothing in the list, said as one of three different situations: not signed
 * in, nothing set up for you yet, or simply nothing running.
 */
@Composable
private fun EmptySessions(
    configured: Boolean,
    needsSetup: Boolean,
    onSetUp: () -> Unit,
    onSignIn: () -> Unit,
) {
    Column(
        Modifier.padding(top = Design.Space.group),
        verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
    ) {
        when {
            !configured -> {
                Text("Not signed in", style = Design.Style.section, color = Design.Palette.ink.now)
                Hint("Sign in to a fleet under You, and its sessions are listed here.")
                // THE ONE THING TO DO NEXT on an empty list, so the filled button.
                PrimaryButton(text = "Go to You", onClick = onSignIn)
            }
            needsSetup -> {
                Text("Set up Claude to start sessions", style = Design.Style.section, color = Design.Palette.ink.now)
                Hint("Sessions use your Claude account. You sign in once.")
                // THE VAULT'S CLAUDE ROWS, the same as Set up Claude everywhere
                // else: one login a person, not one a machine.
                PrimaryButton(text = "Set up Claude", onClick = onSetUp)
            }
            // The title is the whole of it: the reassurance line above has
            // already said nothing is running, and New session is on screen.
            else -> Text("No sessions", style = Design.Style.section, color = Design.Palette.ink.now)
        }
    }
}

/**
 * A session that is asking something: the one kind of card on this list.
 *
 * It was every session's card, with a status chip, Stop or Resume, and Remote
 * Control, so it carried the same controls whether the session wanted a person
 * or not. Now only a session with a published prompt is drawn as one, and it
 * carries what answering needs: the question, its options, and Remote Control
 * when there is a link. Stop and Resume are on the session's page. The chip is
 * gone: the state sentence leads the meta line instead, in the same words a row
 * uses, so the phones and the console no longer disagree on words.
 */
@Composable
private fun AskCard(
    modifier: Modifier = Modifier,
    session: Fleet.Session,
    busy: Boolean,
    onAnswer: (Int) -> Unit,
    onOpen: (String) -> Unit,
    /** The session's own page: the pane, Stop, Resume, Files, Output and Forget. */
    onInspect: () -> Unit,
) {
    // NO BORDER, AND A RING THAT MEANS SOMETHING. The one card that wears a
    // tone is the one asking a question.
    //
    // AND IT TAKES THE TONE ON as the card arrives, rather than arriving
    // already lit: a session that started asking is a change of state, and it
    // reads as one. Saved with the item, so scrolling the card away and back
    // does not light it a second time.
    var lit by rememberSaveable { mutableStateOf(false) }
    LaunchedEffect(Unit) { lit = true }
    val ring by animateColorAsState(
        if (lit) Design.Palette.attention.now else Design.Palette.ring.now,
        Design.Motion.change(),
        label = "ring",
    )
    Column(
        modifier
            .fillMaxWidth()
            .fleetCard(radius = Design.Radius.cardSmall, ring = ring)
            .padding(Design.Space.groupTight),
        verticalArrangement = Arrangement.spacedBy(Design.Space.hair),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            // THE TITLE IS THE WAY IN, 48dp tall whatever the type size, and a
            // button to TalkBack, because it is one.
            Row(
                Modifier
                    .weight(1f)
                    .heightIn(min = 48.dp)
                    .clickable(role = Role.Button, onClick = onInspect),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    session.label,
                    style = Design.Style.bodyStrong,
                    color = Design.Palette.ink.now,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(" ›", style = Design.Style.bodyStrong, color = Design.Palette.inkDim.now)
            }
        }
        if (session.label != session.name) {
            Text(session.name, style = Design.Style.micro, fontFamily = FontFamily.Monospace, color = Design.Palette.inkDim.now)
        }
        // THE STATE, IN WORDS, AT THE HEAD OF THE META LINE, where the chip's
        // raw status ("awaiting-input") used to sit apart on the title line.
        // "Waiting for you · 12m" in the attention tone, then where, how long
        // and whose account in the dim ink, wrapping rather than cut off.
        val context = listOfNotNull(
            session.hostId?.let { "on $it" },
            session.workspace,
            session.age,
            // STARTED AS A MEMBER: whose it runs as, in place of the account,
            // which for an agent is an address nobody holds.
            session.asMember ?: session.account?.takeIf { it != "shared" },
            // WHICH ENGINE, only when it is not Claude Code: on a fleet that
            // runs nothing else this would be the same word on every row.
            session.engineOnRow,
            session.contextLine,
        )
        Row {
            Text(session.stateSentence, style = Design.Style.micro, color = Design.Palette.attention.now)
            if (context.isNotEmpty()) {
                Text(
                    " · " + context.joinToString(" · "),
                    Modifier.weight(1f, fill = false),
                    style = Design.Style.micro,
                    color = Design.Palette.inkDim.now,
                )
            }
        }
        // WHAT IT IS ASKING, and the answer as rows. The options are the ones
        // the HOST published; an ordinal is sent, never text.
        // A NEW QUESTION ON A CARD STILL ASKING crossfades in over the one it
        // replaces, rather than swapping in place.
        session.prompt?.let { asked ->
        AnimatedContent(
            targetState = asked,
            transitionSpec = { fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change()) },
            label = "question",
        ) { prompt ->
            if (prompt.options.isNotEmpty()) {
                Column(
                    Modifier.padding(top = Design.Space.insideTight),
                    verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
                ) {
                    // THE QUESTION IS THE TITLE HERE.
                    prompt.question?.let { Text(it, style = Design.Style.title, color = Design.Palette.ink.now) }
                    prompt.options.forEach { option ->
                        // A row, not a TextButton: 48dp of target whatever the
                        // label's length.
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(Design.Radius.row))
                                .clickable(enabled = !busy, role = Role.Button) { onAnswer(option.index) }
                                .background(Design.Palette.inner.now)
                                .border(1.dp, Design.Palette.ring.now, RoundedCornerShape(Design.Radius.row))
                                .heightIn(min = 48.dp)
                                .padding(horizontal = Design.Space.inside),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
                        ) {
                            Text(
                                "${option.index}",
                                Modifier
                                    .background(Design.Palette.track.now, RoundedCornerShape(Design.Radius.chip))
                                    .padding(horizontal = Design.Space.insideTight),
                                style = Design.Style.label,
                                fontFamily = FontFamily.Monospace,
                                color = Design.Palette.inkDim.now,
                            )
                            Text(option.label, style = Design.Style.bodySmall, color = Design.Palette.ink.now)
                        }
                    }
                }
            } else {
                // A permission dialog names a command, so without the fleet
                // switch its labels do not leave the machine. The meta line
                // already says it is waiting; this says why it cannot be
                // answered here, in the page's own sentence.
                Text(
                    "It's asking something this app can't show.",
                    Modifier.padding(top = Design.Space.insideTight),
                    style = Design.Style.bodySmall,
                    color = Design.Palette.inkDim.now,
                )
            }
        }
        }

        // ONE THING, at 48dp: the way to drive the session from Claude, when
        // there is a link. Stop and Resume left the list for the session's
        // page; an answer is the only other control a card offers.
        session.rcUrl?.let { url ->
            // The button that turns a notification into actually driving the
            // session. The same words as its page.
            TextButton(onClick = { onOpen(url) }, modifier = Modifier.heightIn(min = 48.dp)) { Text("Continue in Remote Control") }
        }
    }
}

/**
 * A session that is not asking anything: a row that opens its page (ListRow,
 * Rows.kt). Line two is the state sentence, where, how long, and the engine
 * when it is not Claude Code. Nothing else: the name, the workspace, the
 * account and the context count are on the page.
 */
@Composable
private fun SessionListRow(
    modifier: Modifier = Modifier,
    session: Fleet.Session,
    /** Why Resume is not offered on the page, or null where it is (Fleet.FleetHost.resumeKept). */
    resumeKept: String?,
    /** The session's own page. */
    onInspect: () -> Unit,
) {
    // "STOPPED · CAN BE RESUMED" is true for whoever may resume it, and where
    // the fleet would refuse this person it is a claim with no answer behind
    // it (C-5). So the row says "Stopped" and, in place of a Resume the fleet
    // would refuse (C-2), who can. The sentence (resumeKept) is the page's.
    val kept = session.status == "stopped" && session.resumable && resumeKept != null
    ListRow(
        mark = session.rowGlyph,
        tone = session.rowTone(),
        name = session.label,
        state = if (kept) "Stopped" else session.stateSentence,
        rest = listOfNotNull(
            if (kept) Fleet.FleetHost.RESUME_KEPT_ROW else null,
            session.hostId,
            session.age,
            session.engineOnRow,
        ).joinToString(" · "),
        onOpen = onInspect,
        modifier = modifier,
    )
}

/**
 * A row's mark: the console's glyph for the state (src/web/console/state.js),
 * so the state is a shape as well as a word. Waiting for a person is `!`
 * whatever the raw status.
 */
private val Fleet.Session.rowGlyph: String
    get() = when {
        isWaitingOnYou -> "!"
        isRunning && atRest -> "."
        isRunning -> ">"
        status == "stopped" -> "="
        status == "ended" -> "o"
        else -> "?"
    }

/**
 * The tone of a row's mark and state words, as reinforcement only: the words
 * are always beside it. "Working" is `active`, "Waiting for you" is
 * `attention`, everything else is `inkDim`.
 *
 * Nothing in this app is distinguishable by colour alone, which matters for the
 * eight percent of men with a colour vision deficiency and for anybody using the
 * phone outdoors.
 */
@Composable
private fun Fleet.Session.rowTone(): Color = when {
    isWaitingOnYou -> Design.Palette.attention.now
    // `active`, not the accent: the accent means "you can tap this", and a
    // state is not an action. Exactly when stateSentence says "Working":
    // running, not at its own prompt, and not quiet for five minutes or more.
    isRunning && !atRest && idleFor == null -> Design.Palette.active.now
    // NOT `ok`: an ended session may have crashed, and green would say it did
    // its job. And not `idle`, which is a tone for a mark rather than for
    // words and fails 4.5:1 as text in light; `inkDim` is the palette's colour
    // for "stopped" and clears it on the ground in both themes (6.3:1 dark,
    // 5.6:1 light).
    else -> Design.Palette.inkDim.now
}
