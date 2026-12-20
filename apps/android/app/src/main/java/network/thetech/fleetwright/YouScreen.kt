package network.thetech.fleetwright

import android.os.Build
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

/**
 * The You tab: who you are on this fleet, what your sessions may use, how the
 * app reaches you, and the setup that is done once.
 *
 * FIRST RUN IS ONE BLOCK, IN ORDER: the fleet's address, the sign-in under it,
 * and the demo. It was a Save button that closed the panel and said "Now sign
 * in." to nobody, then three sections (Fleet, Siri, People) between the URL and
 * the sign-in, then two near-identical hints about the URL drawn together.
 * Signed in, the address is a fact with "Sign out to change it".
 *
 * Each finished piece of setup is one row: Credentials, Temporary machines,
 * Linked repositories, Organization, Devices. What only an admin can do (People,
 * and Export a copy of this fleet) is drawn for an admin and nobody else.
 */
@Composable
fun YouScreen(
    settings: Settings,
    /** The real role, which is what offers the switch. */
    admin: Boolean?,
    viewAsMember: Boolean,
    onViewAsMember: (Boolean) -> Unit,
    onSignedIn: () -> Unit,
    onSignedOut: () -> Unit,
    modifier: Modifier = Modifier,
    /**
     * The page a notification asked to open, by name: "credentials", when a
     * manager changed this person's vault; "task:" and a task's id, when
     * one waits for this person to choose its member; "approvals", when a
     * start waits on this person or their own ask was answered; or
     * "member:" and a member's id, when it is near or past its budget.
     * Opened once, then [onOpened].
     */
    opening: String? = null,
    onOpened: () -> Unit = {},
    /** A start described from a member's page or confirmed on a task's, handed to whoever sends starts. */
    onStart: (StartRequest) -> Unit = {},
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    // Saved, so a rotation mid-typing does not reset the field.
    var url by rememberSaveable { mutableStateOf(settings.coordinatorUrl) }
    var signedIn by rememberSaveable { mutableStateOf(settings.credential.isNotBlank()) }
    var identity by rememberSaveable { mutableStateOf(settings.signedInAs) }
    var signInResult by rememberSaveable { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var pushResult by rememberSaveable { mutableStateOf("") }
    // Why this phone does not know it can open what is sealed to it, or null
    // when it does (PushKeyRule.Evidence), read when You appears.
    var pushDoubt by remember { mutableStateOf<PushKeyRule.Doubt?>(null) }
    var runnersAnswered by remember { mutableStateOf(false) }
    var runnersSaved by remember { mutableStateOf<String?>(null) }
    var runnersFleet by remember { mutableStateOf<String?>(null) }
    // How many roles this person has linked a repository for, once the fleet
    // has said; null until then, and the row is not drawn.
    var linkedCount by remember { mutableStateOf<Int?>(null) }
    // How many members the organization has, once the fleet has said; null
    // until then and from a fleet older than members, and the row is not drawn.
    var orgCount by remember { mutableStateOf<Int?>(null) }
    // How many tasks have come back and wait on somebody, once the fleet has
    // said; null until then and from a fleet older than tasks, and the row
    // is not drawn.
    var tasksBack by remember { mutableStateOf<Int?>(null) }
    // Why the organization could not be loaded, when it could not: the
    // request failed, or the fleet refused in a sentence. Null otherwise,
    // and for a fleet from before members, which has none to load.
    var orgFailed by remember { mutableStateOf<String?>(null) }
    // The same for tasks.
    var tasksFailed by remember { mutableStateOf<String?>(null) }
    // Bumped by Try again on the Organization row, which asks again.
    var orgAsked by remember { mutableIntStateOf(0) }
    // Bumped when the Tasks screen closes, so the count beside its row is
    // asked again: an accepted task would otherwise go on being counted.
    var tasksAsked by remember { mutableIntStateOf(0) }
    var open by rememberSaveable { mutableStateOf<String?>(null) }
    // Eggs.kt: taps on the build line. Not saved, so leaving You hides it again.
    var buildTaps by remember { mutableIntStateOf(0) }
    // Taking a copy of this fleet: under way, or how it ended. Null until the
    // button is pressed, and the line says what the copy is.
    var exportSaid by remember { mutableStateOf<FleetExport.Said?>(null) }
    // WHAT STILL USES THE OLD ADDRESS, once the fleet moved (GET /api/moving):
    // hidden while it has not, or before it was asked, which draws nothing.
    var moving by remember { mutableStateOf<Moving.Loaded>(Moving.Loaded.Hidden) }
    // Bumped by Try again, and after a machine was moved, which asks again.
    var movingAsked by remember { mutableIntStateOf(0) }
    // Read here so the address under This fleet is the one this phone
    // followed to, the moment it follows (Moving.follow).
    val followed = Moving.followed
    val inDemo = signedIn && Demo.isActive(settings.coordinatorUrl)

    LaunchedEffect(Unit) { pushDoubt = settings.pushKeyEvidence?.doubt }
    LaunchedEffect(signedIn, orgAsked) {
        if (!signedIn) return@LaunchedEffect
        Fleet(settings).runnerRepoSetting().onSuccess { got ->
            if (got.ok != false) {
                runnersAnswered = true
                runnersSaved = got.repo
                runnersFleet = got.fleet
            }
        }
        Fleet(settings).linkedRepos().onSuccess { got ->
            if (got.ok != false) linkedCount = got.links.size
        }
        // Only from an answer that carries the list: a fleet older than
        // members answers without one, and "no members yet" would be a claim.
        // A REQUEST THAT FAILED, OR A REFUSAL IN A SENTENCE, IS NEITHER: the
        // row then says it could not be loaded, and why. An answer with no
        // list and no sentence is what a fleet from before members sends,
        // and that fleet has no row.
        Fleet(settings).members()
            .onSuccess { got ->
                val list = got.members
                if (got.ok != false && list != null) {
                    orgCount = list.size
                    orgFailed = null
                } else {
                    orgFailed = got.text
                }
            }
            .onFailure { if (it !is java.util.concurrent.CancellationException) orgFailed = it.message ?: "no answer" }
    }
    // The same rule for tasks: only an answer that carries the list. The
    // ones that came back are asked for alone, since they are the count this
    // row shows and a fleet keeps hundreds of the others.
    LaunchedEffect(signedIn, tasksAsked) {
        if (!signedIn) return@LaunchedEffect
        Fleet(settings).tasks("returned")
            .onSuccess { got ->
                val list = got.tasks
                if (got.ok != false && list != null) {
                    tasksBack = list.size
                    tasksFailed = null
                } else {
                    tasksFailed = got.text
                }
            }
            .onFailure { if (it !is java.util.concurrent.CancellationException) tasksFailed = it.message ?: "no answer" }
    }
    // Asked of an admin alone, and asked again when this phone follows the
    // fleet to its new address. A request that failed is said as that, with a
    // way to ask again, and never as nothing to show.
    LaunchedEffect(signedIn, admin, viewAsMember, followed, movingAsked) {
        if (!signedIn || admin != true || viewAsMember || inDemo) {
            moving = Moving.Loaded.Hidden
            return@LaunchedEffect
        }
        Fleet(settings).moving()
            .onSuccess { (status, body) -> moving = Moving.loaded(status, body) }
            .onFailure { if (it !is java.util.concurrent.CancellationException) moving = Moving.Loaded.Failed(it.message ?: "no answer") }
    }
    // A tapped notification about this person's vault lands on Credentials.
    LaunchedEffect(opening) {
        if (opening != null && signedIn) {
            open = opening
            onOpened()
        }
    }

    // A TASK'S PAGE, asked for by id from a notification, which the page then
    // asks the fleet about itself.
    taskPageId(open)?.let { id ->
        TaskPage(
            settings = settings,
            id = id,
            onDismiss = {
                open = null
                tasksAsked++
            },
            onStart = onStart,
        )
    }
    // A MEMBER'S PAGE, asked for by id from a notification about its budget:
    // the Organization, with that member's page open over it.
    memberPageId(open)?.let { id ->
        OrgScreen(settings, onDismiss = { open = null }, onStart = onStart, opening = id)
    }
    when (open) {
        // APPROVALS, where the one a notification was about is first if it
        // waits on this person.
        APPROVALS_PAGE -> ApprovalsScreen(settings, onDismiss = { open = null }, onStart = onStart)
        "credentials" -> CredentialsScreen(settings, onDismiss = { open = null })
        "temporary" -> TemporaryMachinesSheet(settings, onDismiss = { open = null })
        "linked" -> LinkedReposSheet(settings, onDismiss = { open = null })
        "org" -> OrgScreen(settings, onDismiss = { open = null }, onStart = onStart)
        "tasks" -> TasksScreen(
            settings,
            onDismiss = {
                open = null
                tasksAsked++
            },
            onStart = onStart,
        )
        "devices" -> DevicesSheet(settings, if (viewAsMember) false else admin, onDismiss = { open = null })
        "delegations" -> DelegationsSheet(settings, onDismiss = { open = null })
        "kinds" -> KindsSheet(settings = settings, onDismiss = { open = null })
        "people" -> PeopleSheet(settings = settings, onDismiss = { open = null })
    }

    fun signOut() {
        settings.credential = ""
        settings.signedInAs = ""
        // And the hypervisor credentials kept by address, which the fleet
        // credential's removal did not touch (Settings.forgetHypervisors).
        settings.forgetHypervisors()
        signedIn = false
        identity = ""
        // And Google's memory of which account signed in here, so the next
        // sign-in asks afresh (SignIn.forgetAccount).
        scope.launch { SignIn.forgetAccount(context) }
        onSignedOut()
    }

    // A FLEET OF ITS OWN (protocol 29), asked once for the deletion drawn at
    // the top and the sections below (OperatorAccess.kt).
    val fleetOfItsOwn = rememberFleetOfItsOwn(settings, admin = admin == true && !viewAsMember, shown = signedIn && !inDemo)

    Column(
        modifier
            .verticalScroll(rememberScrollState())
            .padding(horizontal = Design.Space.page, vertical = Design.Space.groupTight),
        verticalArrangement = Arrangement.spacedBy(Design.Space.inside),
    ) {
        // A SCHEDULED DELETION FIRST: trouble comes forward
        // (docs/design-system.md), and nothing else under You matters as much
        // while it stands.
        if (signedIn && !inDemo) ScheduledDeletionSection(settings, admin = admin == true && !viewAsMember, model = fleetOfItsOwn)
        if (!signedIn) {
            SectionHead("Your fleet")
            OutlinedTextField(
                value = url,
                onValueChange = { url = it },
                label = { Text("Coordinator URL") },
                placeholder = { Text("https://yourname.fltwrt.com") },
                singleLine = true,
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
                colors = fleetFieldColors(),
                modifier = Modifier.fillMaxWidth(),
            )
            // THE PAGE'S ONE STEP FORWARD on first run.
            PrimaryButton(
                text = "Sign in with Google",
                enabled = url.isNotBlank() && !busy,
                onClick = {
                    scope.launch {
                        busy = true
                        signInResult = "signing in…"
                        // Saved first: signing in against a URL that has been
                        // typed but not saved would sign in to the wrong fleet.
                        settings.coordinatorUrl = url
                        try {
                            val idToken = SignIn.googleIdToken(context)
                            val (token, email) = Fleet(settings).signIn(
                                idToken = idToken,
                                deviceName = "${Build.MANUFACTURER} ${Build.MODEL}",
                            )
                            settings.credential = token
                            settings.signedInAs = email
                            signedIn = true
                            identity = email
                            signInResult = ""
                            onSignedIn()
                        } catch (e: SignIn.Cancelled) {
                            signInResult = ""
                        } catch (e: Exception) {
                            signInResult = e.message ?: "sign-in failed"
                        }
                        busy = false
                    }
                },
            )
            // WHY IT IS GREY, SAID OUT LOUD, about the field that really is just
            // above it now. Sign-in exchanges an identity with one fleet.
            if (url.isBlank()) {
                Hint("Enter your fleet's address to sign in.")
            }
            if (signInResult.isNotBlank()) Hint(signInResult)
            // ONE TAP INTO A FLEET THAT ISN'T REAL. The real coordinator is
            // REMEMBERED rather than discarded.
            QuietButton(text = "Look around the demo fleet", onClick = {
                if (settings.coordinatorUrl.isNotBlank() && !Demo.isActive(settings.coordinatorUrl)) {
                    settings.urlBeforeDemo = settings.coordinatorUrl
                }
                settings.coordinatorUrl = Demo.COORDINATOR_URL
                url = Demo.COORDINATOR_URL
                settings.signedInAs = Demo.LABEL
                settings.credential = Demo.CREDENTIAL
                identity = Demo.LABEL
                signedIn = true
                onSignedIn()
            })
            // Said before somebody taps and gets a refusal they cannot
            // interpret. What this device is given, and how it is kept, is
            // Devices' to say.
            Hint("A fleet allows people by email address.")
        } else if (inDemo) {
            SectionHead("You")
            // Said plainly, and never as "signed in".
            Text("Demo — invented hosts and sessions", style = Design.Style.body, color = Design.Palette.ink.now)
            QuietButton(text = "Leave the demo", onClick = {
                settings.coordinatorUrl = settings.urlBeforeDemo
                url = settings.urlBeforeDemo
                settings.urlBeforeDemo = ""
                signOut()
            })
        } else {
            SectionHead("Account")
            Text("Signed in as ${identity.ifBlank { "this device" }}", style = Design.Style.body, color = Design.Palette.ink.now)
            // THE SETTINGS ROWS: each opens its page, with the list's
            // hairline between two rows and never above or below them.
            Column {
                OpenRow("Devices") { open = "devices" }
                RowHairline()
                OpenRow("Delegations") { open = "delegations" }
            }
            QuietButton(text = "Sign out", destructive = true, onClick = { signOut() })
            // SAID BEFORE THE TAP, because it is the one thing signing out
            // takes that the next sign-in does not give back by itself.
            // Same words as iOS.
            Hint("Signing out also removes the hypervisor tokens and saved sign-ins this phone holds. A pool whose token you saved to your fleet is still there; one kept only on this phone will need setting up again.")

            // THE OTHER ACCOUNT THIS PHONE HOLDS. It starts your temporary
            // machines and it is how your saved credentials know you. The
            // view says what it is for when it offers the sign-in, so the
            // header is only the name.
            SectionHead("GitHub")
            PhoneGitHubSignIn(settings)

            Column {
                OpenRow("Credentials") { open = "credentials" }
                RowHairline()
                OpenRow(
                    "Temporary machines",
                    value = if (runnersAnswered) describeTemporaryMachines(runnersSaved, runnersFleet) else null,
                ) { open = "temporary" }
                // THE THREE ROLES A REPOSITORY CAN BE LINKED FOR, in one place
                // (#346). Drawn only once the fleet has answered for this
                // person: an older coordinator, or a credential that is not a
                // person's, has nothing it could link.
                if (linkedCount != null) RowHairline()
                linkedCount?.let { count ->
                    OpenRow("Linked repositories", value = describeLinkedRepos(count)) { open = "linked" }
                }
                // WHO DOES WHAT HERE, for everybody in the fleet: the
                // members, the tree they sit in, and for a manager their
                // team (docs/members.md). Drawn only once the list answered.
                if (orgCount != null) RowHairline()
                orgCount?.let { count ->
                    OpenRow("Organization", value = describeOrganization(count)) { open = "org" }
                }
                // COULD NOT BE LOADED IS NOT "THIS FLEET HAS NONE" (C-5).
                // Both used to draw no row at all.
                val orgWhy = orgFailed
                if (orgCount == null && orgWhy != null) {
                    CouldNotLoadRow("Could not load the organization.", orgWhy) { orgAsked++ }
                }
                // THE WORK HANDED TO THE ORGANIZATION, beside it: tasks, the
                // ones that came back first (docs/tasks.md). Drawn only once
                // the fleet answered with a list, and the row says how many
                // are waiting on somebody, or nothing.
                if (tasksBack != null) RowHairline()
                tasksBack?.let { back ->
                    OpenRow("Tasks", value = describeTasks(back)) { open = "tasks" }
                }
                val tasksWhy = tasksFailed
                if (tasksBack == null && tasksWhy != null) {
                    CouldNotLoadRow("Could not load the tasks.", tasksWhy) { tasksAsked++ }
                }
            }
        }

        if (signedIn) {
            SectionHead("Notifications")
            QuietButton(
                text = "Send a test notification",
                onClick = {
                    scope.launch {
                        pushResult = "sending…"
                        pushResult = Fleet(settings).testPush(null).text
                    }
                },
            )
            if (pushResult.isNotBlank()) Hint(pushResult)
            // A KEY THIS PHONE COULD NOT USE, OR A SEAL IT DID NOT OPEN, SAID
            // WHERE NOTIFICATIONS ARE. Nothing else would say it: the
            // coordinator seals to the key it was sent, FCM delivers, and the
            // notification is the fallback sentence with no buttons. Gone once
            // a sealed notification opens or a registration uses a key this
            // phone holds. The same sentences as iOS.
            AnimatedVisibility(
                visible = pushDoubt != null,
                enter = fadeIn(Design.Motion.change()),
                exit = fadeOut(Design.Motion.change()),
            ) {
                pushDoubt?.let { Hint(describePushDoubt(it), color = Design.Palette.attention.now) }
            }
        }

        OpenRow("Siri and Assistant") { open = "kinds" }

        if (signedIn) {
            SectionHead("This fleet")
            SelectionContainer {
                Text(settings.coordinatorUrl, style = Design.Style.label, color = Design.Palette.ink.now)
            }
            // THE FLEET SAID IT MOVED AND THIS PHONE COULD NOT CHECK IT, so it
            // kept the address above (Moving.follow). Never a silent switch,
            // and never a claim it cannot back.
            if (Moving.doubt) Hint(Moving.CANNOT_TELL, color = Design.Palette.bad.now)
            // WHO ELSE IS ALLOWED IN, for the one person who can say. A member
            // was shown this and refused after the tap.
            if (admin == true && !viewAsMember && !inDemo) OpenRow("People") { open = "people" }
            // A COPY OF THE WHOLE FLEET, for the one person who can take it: a
            // member is refused it (GET /api/tenant/export), so a member is not
            // shown it, and neither is the demo, which has no fleet to copy
            // (C-2). The same place, words and states as iOS.
            if (admin == true && !viewAsMember && !inDemo) {
                QuietButton(
                    FleetExport.BUTTON,
                    enabled = exportSaid != FleetExport.Said.Working,
                    onClick = {
                        exportSaid = FleetExport.Said.Working
                        scope.launch { exportSaid = FleetExport.take(context, settings) }
                    },
                )
                // WHAT TAKING A COPY CAME TO, in words (C-5): what the copy is
                // before anything is pressed, then that it is being taken, how
                // many rows it holds, that only an admin may take one, or that
                // it was not taken and why, smaller under it.
                AnimatedContent(
                    targetState = exportSaid,
                    transitionSpec = { fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change()) },
                    label = "fleet export",
                ) { said ->
                    Column(verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
                        when (said) {
                            null -> Hint(FleetExport.ABOUT)
                            FleetExport.Said.Working -> Hint(FleetExport.WORKING)
                            is FleetExport.Said.Taken -> Hint(said.sentence, color = Design.Palette.ink.now)
                            FleetExport.Said.Refused -> Hint(FleetExport.NOT_ADMIN, color = Design.Palette.bad.now)
                            is FleetExport.Said.Failed -> {
                                Hint(FleetExport.NOT_TAKEN, color = Design.Palette.bad.now)
                                SelectionContainer {
                                    Text(said.why, style = Design.Style.micro, color = Design.Palette.inkDim.now)
                                }
                            }
                        }
                    }
                }
            }
            // WHAT THE PEOPLE YOU INVITE SEE, for the one person who can ask.
            // The coordinator answers as it would a member, so this is their
            // view rather than this one with rows hidden.
            if (admin == true && !inDemo) {
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("View as a member", style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
                    Switch(checked = viewAsMember, onCheckedChange = onViewAsMember)
                }
                if (viewAsMember) {
                    Hint("Showing the app as a member sees it. You are still an admin.")
                }
            }
            Hint("Sign out to point this app at a different fleet.")
        }
        // THE FLEET'S NEW ADDRESS, for an admin, and only once the fleet moved
        // (C-2): what still uses the old one, and moving it.
        if (signedIn && admin == true && !viewAsMember && !inDemo) {
            when (val got = moving) {
                is Moving.Loaded.Moved -> FleetAddressSection(settings, got.reply) { movingAsked++ }
                is Moving.Loaded.Failed -> {
                    SectionHead(Moving.SECTION_TITLE)
                    Hint(Moving.FAILED, color = Design.Palette.bad.now)
                    SelectionContainer {
                        Text(got.why, style = Design.Style.micro, color = Design.Palette.inkDim.now)
                    }
                    QuietButton(Moving.TRY_AGAIN, onClick = { movingAsked++ })
                }
                Moving.Loaded.Hidden -> {}
            }
        }
        // A FLEET OF ITS OWN (protocol 29): operator access, its deletion and
        // its GitHub organizations, each drawn only once the fleet says it
        // applies (OperatorAccess.kt).
        if (signedIn && !inDemo) FleetOfItsOwnSections(settings, admin = admin == true && !viewAsMember, model = fleetOfItsOwn)
        // WHICH BUILD THIS IS. versionName is the same across every build of a
        // release; versionCode is the number that differs.
        // Eggs.kt. A tap detector rather than clickable, so TalkBack does not
        // announce a button that does nothing anybody needs.
        Text(
            "Fleetwright ${BuildConfig.VERSION_NAME} (build ${BuildConfig.VERSION_CODE})",
            style = Design.Style.micro,
            color = Design.Palette.inkDim.now,
            modifier = Modifier.pointerInput(Unit) { detectTapGestures { buildTaps += 1 } },
        )
        AnimatedVisibility(
            visible = Eggs.buildLine(buildTaps) != null,
            enter = fadeIn(Design.Motion.change()),
            exit = fadeOut(Design.Motion.change()),
        ) {
            Text(Eggs.LINE, style = Design.Style.micro, color = Design.Palette.inkDim.now)
        }
    }
}

/**
 * Credentials: everything a session of yours may use, in one place, VAULT
 * FIRST. Android had no fleet-wide screen at all: "Your credentials" opened
 * from one host's card and fanned tokens out to every box from there.
 *
 * YOUR MANAGERS, when the organization gives this person any
 * (docs/members.md, "Custodians of a person member"). A person's vault holds
 * their own sign-ins, so a manager manages it only after the person turns
 * that on here, from their own device, and what a manager then changes is
 * listed under the switch. Drawn from the vault's own answer and from nothing
 * the fleet says: a vault that could not be asked draws no section. The same
 * words as iOS (CredentialsHome.swift).
 */
@Composable
private fun CredentialsScreen(settings: Settings, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var linked by remember { mutableStateOf(false) }
    var sshKeys by remember { mutableStateOf(false) }
    // Bumped by the sign-in below, so the vault appears the moment it can.
    var generation by remember { mutableIntStateOf(0) }
    // Who else may manage this vault, as the vault last said. Null until it
    // has, and from a vault older than the organization.
    var custody by remember { mutableStateOf<PhoneVault.Custody?>(null) }
    var custodyBusy by remember { mutableStateOf(false) }
    var custodyResult by remember { mutableStateOf("") }
    var custodyFailed by remember { mutableStateOf(false) }
    if (linked) CredentialsSheet(settings, host = null, onDismiss = { linked = false }, linkedOnly = true)
    if (sshKeys) SshKeysScreen(settings, onDismiss = { sshKeys = false })
    FullScreen(title = "Credentials", onDismiss = onDismiss) {
        SectionHead("Your vault")
        if (generation >= 0 && PhoneGitHub(settings).signedIn) {
            YourVault(settings, onListed = { custody = it.custody })
            // FOR THE MACHINES ON YOUR HYPERVISOR: kept like any secret,
            // given its own row because it is pasted, not typed.
            OpenRow("SSH keys") { sshKeys = true }
            // ONLY FOR SOMEBODY SOMEBODY ELSE MAY MANAGE: a member of their
            // own in the vault's tree, and whoever added them or a manager
            // above it. Anybody else has nothing here to read or switch (C-2).
            val held = custody
            if (held != null && held.member != null && !(held.custodians.isEmpty() && held.managers.isEmpty())) {
                SectionHead("Your managers")
                // WHOEVER ADDED THEM MANAGES WHAT THEY KEEP, with no switch:
                // said first, where they keep things, so it is read before
                // anything is kept. Not theirs to end, so no control is
                // drawn for it (C-2); the sentence says whose it is.
                held.custodians.forEach { address ->
                    SelectionContainer {
                        Text(
                            "$address added you, and manages your credentials.",
                            style = Design.Style.body,
                            color = Design.Palette.ink.now,
                        )
                    }
                }
                if (held.custodians.isNotEmpty()) Hint(ADDED_SENTENCE)
                // EVERY OTHER MANAGER waits on this switch, which is theirs alone.
                if (held.managers.isNotEmpty()) {
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 48.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            if (held.custodians.isEmpty()) "Let my managers manage my credentials" else "Let my other managers manage my credentials",
                            style = Design.Style.body,
                            color = Design.Palette.ink.now,
                            modifier = Modifier.weight(1f),
                        )
                        Switch(
                            checked = held.allow,
                            enabled = !custodyBusy,
                            onCheckedChange = { allow ->
                                scope.launch {
                                    custodyBusy = true
                                    val vault = PhoneVault(settings)
                                    val r = vault.setCustody(Fleet(settings), allow)
                                    custodyFailed = r.isFailure
                                    custodyResult = r.getOrElse { it.message ?: "That did not work." }
                                    // Custody as the vault now holds it, so
                                    // the switch stays where the vault left it.
                                    runCatching { vault.list(Fleet(settings)) }.onSuccess { custody = it.custody }
                                    custodyBusy = false
                                }
                            },
                        )
                    }
                    Hint(CUSTODY_SENTENCE)
                    held.managers.forEach { address ->
                        SelectionContainer {
                            Text(address, style = Design.Style.body, color = Design.Palette.ink.now)
                        }
                    }
                }
                // WHAT THEY CHANGED, newest first, by name and never by
                // value. The vault keeps this beside what it holds, so it is
                // here whether or not a notification arrived.
                Text("What they changed", style = Design.Style.bodyStrong, color = Design.Palette.ink.now)
                if (held.log.isEmpty()) {
                    Hint("Nothing yet.")
                } else {
                    held.log.sortedByDescending { it.at }.forEach { change ->
                        Text(
                            PhoneVault.custodyLine(change, relative(change.at).toString()),
                            style = Design.Style.bodySmall,
                            color = Design.Palette.ink.now,
                        )
                    }
                }
                if (custodyResult.isNotBlank()) {
                    Hint(custodyResult, color = if (custodyFailed) Design.Palette.bad.now else Design.Palette.ink.now)
                }
            }
        } else {
            // The vault knows a person by this phone's GitHub sign-in, so the
            // sign-in is offered at the point it is needed.
            PhoneGitHubSignIn(settings, onChanged = { generation++ })
        }
        OpenRow("Linked on machines") { linked = true }
        Hint("Everything a session you start uses comes from your vault, on the machines you approve.")
    }
}

/**
 * Setting up temporary machines, once: where they come from, and who starts
 * them. Drawn inline in the Hosts section until now, as tall finished as
 * unfinished.
 *
 * LARGER MACHINES are GitHub's, billed by the minute to the repository's
 * owner on every plan. Whoever pays says: you, for your own repository, with
 * the switch; the operator, for the fleet's, which this only reports. The
 * switch is drawn only for a repository of your own and a coordinator that
 * keeps the setting (C-2). TemporaryMachinesView.swift is the same screen.
 */
@Composable
internal fun TemporaryMachinesSheet(settings: Settings, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    // `answered` stays false until the coordinator has said, and for a
    // credential that is not a person's, which cannot have one.
    var runnerRepoAnswered by remember { mutableStateOf(false) }
    var runnerRepoSaved by remember { mutableStateOf<String?>(null) }
    var runnerRepoFleet by remember { mutableStateOf<String?>(null) }
    var runnerRepoDraft by remember { mutableStateOf("") }
    var runnerRepoMessage by remember { mutableStateOf("") }
    var runnerCheck by remember { mutableStateOf<Fleet.RunnerRepoCheck?>(null) }
    var busy by remember { mutableStateOf(false) }
    // Null until the coordinator has said, and from one older than the setting.
    var large by remember { mutableStateOf<Boolean?>(null) }
    var fleetLarge by remember { mutableStateOf<Boolean?>(null) }
    var largeMessage by remember { mutableStateOf("") }
    val phone = remember { PhoneGitHub(settings) }

    LaunchedEffect(Unit) {
        Fleet(settings).runnerRepoSetting().onSuccess { got ->
            if (got.ok != false) {
                runnerRepoAnswered = true
                runnerRepoSaved = got.repo
                runnerRepoFleet = got.fleet
                large = got.large
                fleetLarge = got.fleetLarge
                if (runnerRepoDraft.isBlank()) runnerRepoDraft = got.repo ?: ""
            }
        }
    }

    FullScreen(title = "Temporary machines", onDismiss = onDismiss) {
        SectionHead("Where they come from")
        // WHERE YOUR MACHINES COME FROM. Saved only after it has been checked:
        // by the fleet's minting Worker as the GitHub App, or by a permanent
        // box with your GitHub connection where there is no minter.
        if (runnerRepoAnswered) {
            OutlinedTextField(
                value = runnerRepoDraft,
                onValueChange = { runnerRepoDraft = it.trim() },
                label = { Text("Your runner repository (owner/repo)") },
                singleLine = true,
                keyboardOptions = KeyboardOptions(
                    capitalization = KeyboardCapitalization.None,
                    autoCorrectEnabled = false,
                    keyboardType = KeyboardType.Uri,
                ),
                colors = fleetFieldColors(),
                modifier = Modifier.fillMaxWidth(),
            )
            // THE PAGE'S ONE STEP FORWARD; clearing it is the quiet one under it.
            PrimaryButton(
                text = if (busy) "Checking…" else "Check and save",
                enabled = !busy && runnerRepoDraft.isNotBlank(),
                onClick = {
                    scope.launch {
                        busy = true
                        runnerRepoMessage = ""
                        Fleet(settings).setRunnerRepo(runnerRepoDraft)
                            .onSuccess { r ->
                                runnerCheck = r.runnerRepo
                                runnerRepoMessage = r.text ?: ""
                                if (r.ok == true && r.repo != null) {
                                    // Another repository's owner has not said, so the fleet
                                    // turns larger machines off for it; the same one keeps its setting.
                                    if (large != null && !r.repo.equals(runnerRepoSaved, ignoreCase = true)) large = false
                                    runnerRepoSaved = r.repo
                                    runnerRepoDraft = r.repo
                                }
                            }
                            .onFailure { runnerRepoMessage = it.message ?: "that did not work" }
                        busy = false
                    }
                },
            )
            if (runnerRepoSaved != null) {
                // Says what clearing leads to: the fleet's repository when
                // there is one, and nothing at all when not.
                QuietButton(
                    text = if (runnerRepoFleet == null) "Remove your runner repository" else "Use the fleet's repository instead",
                    enabled = !busy,
                    onClick = {
                        scope.launch {
                            busy = true
                            Fleet(settings).clearRunnerRepo()
                                .onSuccess { r ->
                                    runnerRepoMessage = r.text ?: ""
                                    runnerRepoSaved = null
                                    runnerCheck = null
                                    runnerRepoDraft = ""
                                    // The setting went with the repository it was said of.
                                    if (large != null) large = false
                                }
                                .onFailure { runnerRepoMessage = it.message ?: "that did not work" }
                            busy = false
                        }
                    },
                )
            }
            Hint(describeRunnerRepoSetting(runnerRepoSaved, runnerRepoFleet))
            runnerCheck?.let { check ->
                Text(
                    describeRunnerCheck(check),
                    style = Design.Style.label,
                    fontFamily = FontFamily.Monospace,
                    color = if (check.ok) Design.Palette.ink.now else Design.Palette.bad.now,
                )
            }
            if (runnerRepoMessage.isNotBlank()) {
                Hint(runnerRepoMessage, color = if (runnerCheck?.ok == false) Design.Palette.bad.now else Design.Palette.ink.now)
            }
        } else {
            Hint("Loading…")
        }

        val saved = runnerRepoSaved
        val allowed = large
        val fleetRepo = runnerRepoFleet
        val fleetAllowed = fleetLarge
        if (runnerRepoAnswered && saved != null && allowed != null) {
            SectionHead("Larger machines")
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Allow larger machines", style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
                Switch(
                    checked = allowed,
                    enabled = !busy,
                    onCheckedChange = { now ->
                        scope.launch {
                            busy = true
                            Fleet(settings).setRunnerLarge(now)
                                .onSuccess { r ->
                                    largeMessage = r.text ?: ""
                                    if (r.ok == true) large = now
                                }
                                .onFailure { largeMessage = it.message ?: "that did not work" }
                            busy = false
                        }
                    },
                )
            }
            if (largeMessage.isNotBlank()) Hint(largeMessage)
            Hint(
                "GitHub's larger macOS machines, 5 cores and 14 GB instead of 3 and 7, are billed by the minute to $saved's owner on every plan. " +
                    "Off, New session does not offer them and a request for one is refused.",
            )
        } else if (runnerRepoAnswered && saved == null && fleetRepo != null && fleetAllowed != null) {
            SectionHead("Larger machines")
            Hint(
                if (fleetAllowed) "Machines from $fleetRepo may be GitHub's larger ones, which its operator allowed."
                else "Machines from $fleetRepo are standard ones. Its operator decides about larger ones, since they are billed to its owner.",
            )
        }

        SectionHead("Who starts them")
        Hint(
            if (phone.signedIn) "This phone starts them itself, as ${phone.signIn?.login ?: "you"} on GitHub."
            else "A machine with your GitHub connection starts them. Sign in to GitHub on this phone under You, and the phone starts them itself.",
        )
        Hint(
            "Ask for one under New session, in Where. Sessions on it are lost when it goes, and it spends Actions minutes. " +
                "Windows runners are written and not yet proven.",
        )
    }
}

/**
 * One sentence for each kind of doubt, saying only what the phone knows.
 *
 * A KEY IT COULD NOT USE is "may": the phone knows the last registration
 * could not use it, not that the next notification will fail, and a launch
 * registers again, which is what clears it. A SEAL IT DID NOT OPEN is only
 * that: it may have been sealed to a key this phone has since replaced, and
 * the phone cannot tell. A launch does not clear it (the same key, read
 * again, says nothing about a notification it could not open), so its
 * sentence gives no cause and no remedy, only what makes it go. The same
 * sentences as YouView.swift.
 */
internal fun describePushDoubt(doubt: PushKeyRule.Doubt): String = when (doubt) {
    PushKeyRule.Doubt.KEY -> "Notifications may arrive without their text. Fleetwright tries again each time it starts."
    PushKeyRule.Doubt.SEAL -> "The last notification arrived without its text."
}

/** "from owner/repo", or how it is not set up, for the row under You. */
fun describeTemporaryMachines(saved: String?, fleet: String?): String = when {
    saved != null -> "from $saved"
    fleet != null -> "from $fleet"
    else -> "not set up"
}

/**
 * The devices holding a credential for this fleet. Revoking is the fleet
 * admin's: the coordinator refuses it to anybody else, so for anybody else
 * there is no button to refuse.
 */
@Composable
private fun DevicesSheet(settings: Settings, admin: Boolean?, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var clients by remember { mutableStateOf<List<Fleet.Client>>(emptyList()) }
    var loaded by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    var confirmRevoke by remember { mutableStateOf<Fleet.Client?>(null) }
    // The device whose page is open, by id.
    var opened by remember { mutableStateOf<String?>(null) }
    val canRevoke = admin == true

    LaunchedEffect(Unit) {
        clients = Fleet(settings).clients()
        loaded = true
    }

    confirmRevoke?.let { c ->
        AlertDialog(
            onDismissRequest = { confirmRevoke = null },
            title = { Text("Revoke ${c.name ?: "this device"}?") },
            text = {
                Text(
                    "That device stops being able to reach this fleet, and its push " +
                        "notifications stop. Every other device keeps working. Signing in " +
                        "again on it mints a new one.",
                )
            },
            confirmButton = {
                QuietButton(text = "Revoke", destructive = true, onClick = {
                    val target = c
                    confirmRevoke = null
                    scope.launch {
                        // The refusal reaches the screen: a discarded error reads
                        // as "it came back".
                        result = Fleet(settings).revokeClient(target.id).text
                        clients = Fleet(settings).clients()
                    }
                })
            },
            dismissButton = { QuietButton(text = "Cancel", onClick = { confirmRevoke = null }) },
        )
    }

    // A DEVICE'S PAGE: what it is, when it was last used, and Revoke for the
    // one person the fleet takes it from. Looked up in the list as it is now,
    // so a device revoked from its page closes it.
    opened?.let { id ->
        clients.firstOrNull { it.id == id }?.let { c ->
            FullScreen(title = c.name ?: "unnamed device", onDismiss = { opened = null }) {
                Hint(describeClient(c, settings.signedInAs, canRevoke))
                if (canRevoke) QuietButton(text = "Revoke", destructive = true, onClick = { confirmRevoke = c })
                if (result.isNotBlank()) Hint(result)
            }
        }
    }

    FullScreen(title = "Devices", onDismiss = onDismiss) {
        Hint(
            if (canRevoke) "Each sign-in mints a credential for that device alone, so revoking one leaves the others working."
            else "Each sign-in mints a credential for that device alone. Lost one? This fleet's admin can revoke it.",
        )
        if (clients.isEmpty()) Hint(if (loaded) "No devices reported." else "Loading…")
        // IN USE FIRST, newest first; the abandoned ones last.
        val ordered = clients.filter { it.lastSeenAt != null }.sortedByDescending { it.lastSeenAt } +
            clients.filter { it.lastSeenAt == null }
        // A LIST OF THINGS: each device a row (ListRow) opening its page,
        // where Revoke is. A device is never asking anything, so none is a
        // card. When it was last used leads line two.
        Column {
            ordered.forEachIndexed { i, c ->
                // The list's separator, between two rows only.
                if (i > 0) RowHairline()
                val words = clientWords(c, settings.signedInAs, canRevoke)
                ListRow(
                    mark = ".",
                    tone = Design.Palette.inkDim.now,
                    name = c.name ?: "unnamed device",
                    state = words.first(),
                    rest = words.drop(1).joinToString(" · "),
                    onOpen = { opened = c.id },
                )
            }
        }
        if (result.isNotBlank()) Hint(result)
    }
}

/**
 * A ROW THAT COULD NOT BE LOADED, said as that: what failed, the reason under
 * it, there to be copied, and a way to ask again. Drawn in the row's place,
 * so a request that failed is not mistaken for a fleet that has no
 * organization or no tasks.
 */
@Composable
private fun CouldNotLoadRow(what: String, why: String, again: () -> Unit) {
    // It sits among the rows under You, always after one, so it starts with
    // the list's separator as a row would.
    RowHairline()
    Hint(what, color = Design.Palette.bad.now)
    SelectionContainer { Hint(why) }
    QuietButton(text = "Try again", onClick = again)
}

/**
 * What this person has let the fleet send in their name while they are away
 * (docs/signed-intents.md, "Delegations"), and the one they grant by hand: an
 * MCP client acting for them. DelegationsView.swift is the same screen on iOS.
 *
 * The others are signed without asking, because each is the person doing
 * something they already chose: keeping machines ready, finishing a sign-in, a
 * request the fleet places. They are listed because a standing permission
 * nobody can see is one nobody can take back. Taking one back goes to the
 * minter first: only the minter's list, which boxes check, makes a box refuse it.
 *
 * WHOM AN MCP CLIENT MAY START SESSIONS AS IS CHOSEN HERE, AND SIGNED. A
 * session as a member runs on that member's sign-ins, and a box refuses a
 * delegated start as a member the grant does not name. So the members this
 * person may start as (`you.startAs`, the fleet's answer) are each a switch,
 * all off until one is turned on, and the ones that are on go into the grant
 * this phone signs. Nothing is drawn for somebody the fleet lists none for.
 * A delegation that names members says which on its row. A MACHINE FROM
 * BEFORE THE FIELD checks a signature over a grant without it, so it refuses
 * one that names members as badly signed: the switches say so, and what to
 * do, before anybody meets that refusal.
 */
@Composable
private fun DelegationsSheet(settings: Settings, onDismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    var delegations by remember { mutableStateOf<List<Fleet.Delegation>>(emptyList()) }
    var loaded by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    var confirmRevoke by remember { mutableStateOf<Fleet.Delegation?>(null) }
    // The delegation whose page is open, by id.
    var opened by remember { mutableStateOf<String?>(null) }
    // The members this person may start a session as, as the fleet lists
    // them. Empty until it answers, and from a fleet older than members.
    var startable by remember { mutableStateOf<List<Fleet.Member>>(emptyList()) }
    // The members the next grant to an MCP client names. None, until chosen.
    var chosen by remember { mutableStateOf(setOf<String>()) }
    // Whether the next grant to an MCP client comes with one for sending
    // messages (SendWords.GRANT). Off until turned on, every time.
    var sendToo by remember { mutableStateOf(false) }

    suspend fun load() {
        Fleet(settings).delegations()
            .onSuccess { delegations = it }
            .onFailure { if (delegations.isEmpty()) result = it.message ?: "could not reach your fleet" }
        loaded = true
        // WHO THIS PERSON MAY START AS, for the switches under An MCP client.
        // Only from an answer that carries the list. Anything else leaves
        // what was there, and with nothing there no switch is drawn.
        val got = Fleet(settings).members().getOrNull()
        val list = got?.members
        if (got != null && got.ok != false && list != null) {
            val ids = got.you?.startAs.orEmpty()
            startable = list.filter { it.id in ids }
            chosen = chosen.filter { it in ids }.toSet()
        }
    }
    LaunchedEffect(Unit) { load() }

    confirmRevoke?.let { d ->
        AlertDialog(
            onDismissRequest = { confirmRevoke = null },
            title = { Text("Revoke this delegation?") },
            text = { Text("Machines refuse it from the next key list they take, within ten minutes. What it was for asks you to sign again.") },
            confirmButton = {
                QuietButton(text = "Revoke", destructive = true, onClick = {
                    val target = d
                    confirmRevoke = null
                    scope.launch {
                        // Not revoked at the minter means boxes still take it: said, not swallowed.
                        result = Fleet(settings).revokeDelegation(target).text
                        load()
                    }
                })
            },
            dismissButton = { QuietButton(text = "Cancel", onClick = { confirmRevoke = null }) },
        )
    }

    // A DELEGATION'S PAGE: what it is for, where and until when, whom it may
    // start sessions as, and Revoke. Looked up in the list as it is now, so
    // one revoked from its page closes it.
    opened?.let { id ->
        delegations.firstOrNull { it.id == id }?.let { d ->
            FullScreen(title = describeDelegation(d), onDismiss = { opened = null }) {
                Hint(delegationLine(d) + delegationStartsAs(d, startable))
                QuietButton(text = "Revoke", destructive = true, onClick = { confirmRevoke = d })
                if (result.isNotBlank()) Hint(result)
            }
        }
    }

    FullScreen(title = "Delegations", onDismiss = onDismiss) {
        Hint("A machine that takes only what you signed takes these in your name until they run out.")
        if (delegations.isEmpty()) {
            Hint(if (loaded) "Nothing is delegated. What the app sends now, it signs as it sends it." else "Loading…")
        }
        // A LIST OF THINGS: each delegation a row (ListRow) opening its
        // page, where Revoke is. Until when leads line two, because a standing
        // permission is read for how long it stands.
        Column {
            delegations.forEachIndexed { i, d ->
                // The list's separator, between two rows only.
                if (i > 0) RowHairline()
                ListRow(
                    mark = ".",
                    tone = Design.Palette.inkDim.now,
                    name = describeDelegation(d),
                    state = delegationUntil(d),
                    rest = delegationRest(d) + delegationStartsAs(d, startable),
                    onOpen = { opened = d.id },
                )
            }
        }
        if (result.isNotBlank()) Hint(result)

        SectionHead("An MCP client")
        Hint(
            "Lets an MCP client signed in as you start, read, stop and resume sessions and make machines, on any machine, until it runs out. " +
                "It cannot reboot or upgrade a machine, or move your credentials.",
        )
        startable.forEach { member ->
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Start and steer sessions as ${member.name}", style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
                Switch(
                    checked = member.id in chosen,
                    enabled = !busy,
                    onCheckedChange = { on -> chosen = if (on) chosen + member.id else chosen - member.id },
                )
            }
        }
        if (startable.isNotEmpty()) {
            Hint(MCP_MEMBERS_SENTENCE)
            Hint(MCP_MEMBERS_OLDER_MACHINE)
        }
        // TYPING INTO A RUNNING SESSION IS ASKED FOR BY ITSELF. It is a grant
        // of its own, signed beside the other only with this on, because
        // what it lets a client do is put words into work that is already
        // under way (`send`, protocol 34).
        Row(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .toggleable(value = sendToo, enabled = !busy, role = Role.Switch, onValueChange = { sendToo = it }),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(SendWords.GRANT, style = Design.Style.body, color = Design.Palette.ink.now, modifier = Modifier.weight(1f))
            // The row is the control: one target, read with its words.
            Switch(checked = sendToo, enabled = !busy, onCheckedChange = null)
        }
        Hint(SendWords.GRANT_HINT)
        // TWO EQUAL CHOICES, so neither is the page's filled button.
        Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
            for ((label, days) in listOf("Allow for a day" to 1, "Allow for a week" to 7)) {
                QuietButton(
                    text = label,
                    enabled = !busy,
                    onClick = {
                        scope.launch {
                            busy = true
                            result = Fleet(settings).allowMcp(days, chosen.toList(), sendToo).text
                            load()
                            busy = false
                        }
                    },
                )
            }
        }
    }
}

/**
 * What a delegation is for, from what it covers. The same words as
 * DelegationsView.swift. A SESSION'S GRANT FIRST: it covers start, peek and
 * stop, three verbs that would otherwise read as "Sent in your name".
 */
internal fun describeDelegation(d: Fleet.Delegation): String = when {
    d.spawn != null -> SessionTreesWords.DELEGATION_NAME
    "exchange" in d.verbs -> "Finishing a sign-in"
    d.verbs == listOf("vmctl") -> "Ending machines kept ready"
    d.verbs == listOf("provision") && d.expires - d.issuedAt > 24L * 3600 * 1000 -> "Making machines kept ready"
    d.verbs.size > 8 -> "An MCP client"
    d.verbs == MCP_SEND_VERBS -> SendWords.GRANT_NAME
    else -> "Sent in your name: ${d.verbs.joinToString(", ")}"
}

/**
 * What turning on a member under An MCP client does. A machine that takes
 * only signed requests asks for a grant that names the member not only to
 * start a session as it but to act on one that runs as it, and answers
 * `member_not_delegated` without. The switch said "Start sessions as", so
 * somebody who wanted their client to answer a member's prompt had no way to
 * know this was the switch. The same words as iOS.
 */
const val MCP_MEMBERS_SENTENCE = "The MCP client may start a session as a member turned on here, on that member's sign-ins, and steer one that runs as that member: write a file into it, answer its prompt, resume it, read it or stop it. It does neither as any other member."

/**
 * What an older machine does with a grant that names members, and what to do
 * first. It rebuilds the signed bytes without the field, so the whole grant
 * fails its check there: every stop and read the client sends that machine,
 * where this used to say only a start as a member was refused. The same
 * sentence as iOS.
 */
const val MCP_MEMBERS_OLDER_MACHINE = "A machine from before members could be named refuses everything sent under a grant that names one, not only a start as a member. Update that machine before turning a member on."

/**
 * Whom a delegation may start sessions as, for the end of its row: by name
 * where this page has the name, by id where it does not. Empty for a
 * delegation that names nobody.
 */
internal fun delegationStartsAs(d: Fleet.Delegation, names: List<Fleet.Member>): String {
    if (d.members.isEmpty()) return ""
    val said = d.members.map { id -> names.firstOrNull { it.id == id }?.name ?: id }
    return " · starts and steers sessions as ${said.joinToString(", ")}"
}

/**
 * The rest of its row: for a session's grant, the session it was made with
 * and its limits; for any other, where it is taken.
 */
private fun delegationRest(d: Fleet.Delegation): String =
    d.spawn?.let { SessionTreesWords.delegationRest(d.sessionName, it.perDay, it.depth) } ?: delegationMachines(d)

/** Its page's line: what its row says, and until when. */
private fun delegationLine(d: Fleet.Delegation): String =
    if (d.spawn == null) delegationScope(d) else "${delegationRest(d)} · ${delegationUntil(d)}"

/** Where, and until when. */
private fun delegationScope(d: Fleet.Delegation): String = "${delegationMachines(d)} · ${delegationUntil(d)}"

/** "until 3 Mar 2026, 14:00": how long it stands. */
private fun delegationUntil(d: Fleet.Delegation): String =
    "until " + java.text.DateFormat.getDateTimeInstance(java.text.DateFormat.MEDIUM, java.text.DateFormat.SHORT).format(java.util.Date(d.expires))

/** Which machines take it. */
private fun delegationMachines(d: Fleet.Delegation): String =
    if (d.hosts == listOf("*")) "any machine" else d.hosts.joinToString(", ")

/**
 * "last used 2 hours ago", and the address only when it is somebody else's:
 * the name already carries it, and rows printing it twice told nothing apart.
 */
private fun describeClient(c: Fleet.Client, me: String, canRevoke: Boolean): String {
    val parts = mutableListOf<String>()
    c.email?.takeIf { it.isNotBlank() && it != me }?.let { parts.add(it) }
    parts.add(clientUsed(c, canRevoke))
    return parts.joinToString(" · ")
}

/** When a device was last used, in words: the state that leads its row. */
private fun clientUsed(c: Fleet.Client, canRevoke: Boolean): String =
    c.lastSeenAt?.let { "last used ${relative(it)}" } ?: if (canRevoke) "never used — safe to revoke" else "never used"

/** A device's row: when it was last used first, then whose it is when that is news. */
private fun clientWords(c: Fleet.Client, me: String, canRevoke: Boolean): List<String> =
    listOfNotNull(clientUsed(c, canRevoke), c.email?.takeIf { it.isNotBlank() && it != me })

/**
 * What turning the switch on gives a manager, said under it. The same
 * sentence on both phones (test/members-in-apps.test.js).
 */
const val CUSTODY_SENTENCE = "They can keep, test and remove what your vault holds, approve machines for it, and start sessions as you. You can turn this off."

/**
 * What whoever added a person may do, and whose it is to end, said under
 * their address. The same sentence on both phones.
 */
const val ADDED_SENTENCE = "They can keep, test and remove what your vault holds, approve machines for it, and start sessions as you. They or an org admin can end this, and you can still remove anything your vault keeps."
