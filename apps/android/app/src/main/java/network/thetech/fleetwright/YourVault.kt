package network.thetech.fleetwright

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.PasswordVisualTransformation
import kotlinx.coroutines.launch

/**
 * Your vault: each credential kept once, and the boxes that may hold it.
 * See PhoneVault for how, and docs/vault.md for why.
 *
 * THE CREDENTIALS SCREEN LEADS WITH THIS. A credential linked on one box is the
 * older way and shows below it as a fact; this is the way a person keeps
 * Claude, GitHub, Cloudflare and named secrets once for every machine they
 * approve. Every request is sealed to the minter's key and proves whose vault
 * it is with this phone's GitHub sign-in, so it is drawn once that exists.
 *
 * APPROVING A BOX IS ON THAT BOX'S PAGE ([VaultApproval]), beside its own Key,
 * because the comparison of the two fingerprints is the whole of why approving
 * is safe. This lists which boxes hold your credentials, and removes an
 * approval for a box that has left the fleet, which has no page to do it from.
 *
 * The same sentences as iOS (YourVault in RunnersFromPhone.swift), which
 * test/runners-from-phone-in-apps.test.js holds them to.
 *
 * POINTED AT A MEMBER'S VAULT, when one is given (docs/members.md): the same
 * rows, with every request naming that member, for one of its custodians.
 * Its machines are approved from here, one page each with the key to
 * compare, because a member has no machine page of its own to do it from.
 * [onListed] is told what the vault answered each time it is listed, so the
 * screen around this can draw what else the answer carries without asking twice.
 *
 * WHAT OTHER ENGINES RUN ON (docs/engines.md, docs/api-engines.md) has rows
 * of its own under the kept ones: the Codex sign-in, the GitHub Copilot
 * token, and an API key for each provider, each offered only when an engine
 * of whoever this vault belongs to runs on it, or when it is already kept
 * and can be forgotten ([EngineSignInRow]). A person with no member has
 * all four: every engine is theirs to run on their own (protocol 25), and
 * each of their sessions names its engine when it starts.
 *
 * CODEX AND COPILOT ARE SIGNED IN ON A MACHINE FIRST ([EngineMachineSignIn],
 * above each one's row), and pasting is the way round that. Which machines
 * could do it is read from what they report and from this vault's own
 * approvals, the list this screen already asked the vault for.
 */
@Composable
internal fun YourVault(settings: Settings, member: Fleet.Member? = null, onListed: (PhoneVault.Contents) -> Unit = {}) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val vault = remember { PhoneVault(settings) }
    var contents by remember { mutableStateOf<PhoneVault.Contents?>(null) }
    var boxes by remember { mutableStateOf<List<Fleet.Host>>(emptyList()) }
    var secretName by remember { mutableStateOf("") }
    var secretValue by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    var failed by remember { mutableStateOf(false) }
    // The item a Forget is waiting on, until the dialog is answered.
    var forgetting by remember { mutableStateOf<String?>(null) }
    // The saved credential whose page is open, by its name in the vault.
    var openItem by remember { mutableStateOf<String?>(null) }
    // The machine whose approval for this member's vault is open, if any.
    var approving by remember { mutableStateOf<Fleet.Host?>(null) }
    // The member every request here is for, by id, or null for this person's own vault.
    val whose = member?.id
    // For this person's own vault, the engines their own member names, as the
    // organization lists them. Empty until that is known, and for somebody
    // with no member, and then only a kept sign-in has a row.
    var ownEngines by remember { mutableStateOf(listOf<EngineChoice>()) }
    // The engines of whoever this vault belongs to: the member it is pointed
    // at, or this person's own member.
    val whoseEngines = member?.engines ?: ownEngines
    // What every machine reports of itself: which engines it runs, and
    // whether it is new enough to sign one in. Empty until that is known,
    // and then no sign-in on a machine is offered or spoken of.
    var machines by remember { mutableStateOf<List<Fleet.FleetHost>>(emptyList()) }
    // A PERSON WITH NO MEMBER, by the vault's own word, keeping their own
    // (protocol 25, docs/engines.md): every engine is theirs to run, on
    // their own sign-in or key, so every engine's row is offered.
    val ownNoMember = member == null && contents != null && contents?.custody?.member == null
    // Which engine items this vault offers: all four to a person with no
    // member, and otherwise the ones whose engines run on them.
    fun offeredHere(engines: List<EngineChoice>, kept: List<String>): List<String> = ownEngineItems(ownNoMember, engines, kept)
    // The member an engine is signed in for, by id: the one this vault is
    // pointed at, or this person's own member as the vault names it. Empty
    // for somebody with no member, whose engine is signed in for themselves:
    // no member is sent, and the machine signs its answer over none
    // ([Fleet.engineSignIn]). Null only until the vault has answered.
    val signsInAs = member?.id ?: contents?.custody?.member ?: if (ownNoMember) "" else null
    // Whose the engine rows' credentials are, for what is said before the
    // first sign-in or key for an engine on this phone (EngineFirstUse). A
    // person's own counts as having no member only once the vault has SAID
    // so, by sending custody that names none, as on iOS: a vault from before
    // custody is not known to be no member (C-5).
    val firstUseWhose = EngineFirstUseWhose.of(
        member?.name,
        noMember = member == null && contents?.custody != null && contents?.custody?.member == null,
    )

    suspend fun reload() {
        val fleet = Fleet(settings)
        runCatching { vault.list(fleet, whose) }
            .onSuccess {
                contents = it
                onListed(it)
            }
            .onFailure {
                failed = true
                result = it.message ?: "Your credentials did not load."
            }
        boxes = fleet.enrolledHosts().filter { !it.revoked && !it.ephemeral }
        // WHAT EACH MACHINE RUNS, for signing an engine in on one. A failure
        // is an empty list here, and an empty list is not shown as "none":
        // the list is left as it was.
        val said = fleet.fleetHosts()
        if (said.isNotEmpty()) machines = said
        // WHOSE ENGINES, for this person's own vault: the vault says which
        // member is theirs, and the organization says what that member runs
        // on. Asked only when the vault named one. A failure leaves the
        // list as it was, and a kept sign-in still has its row.
        val own = contents?.custody?.member
        if (member == null && own != null) {
            fleet.members().onSuccess { org ->
                ownEngines = org.members.orEmpty().firstOrNull { it.id == own }?.engines.orEmpty()
            }
        }
    }

    /**
     * Keep an engine's sign-in from what was pasted, say what the vault
     * said, and show the vault as it is now. True when it was taken, which
     * is when the row empties its field.
     */
    suspend fun keepEngine(name: String, pasted: String): Boolean {
        busy = true
        result = ""
        val r = vault.keepEngineSignIn(Fleet(settings), name, pasted, whose)
        failed = r.isFailure
        result = r.getOrElse { it.message ?: "That did not work." }
        if (r.isSuccess) reload()
        busy = false
        return r.isSuccess
    }

    /** Run one change, say what it did, then show the vault as it is now. */
    fun act(block: suspend () -> Result<String>) {
        scope.launch {
            busy = true
            result = ""
            val r = block()
            failed = r.isFailure
            result = r.getOrElse { it.message ?: "That did not work." }
            reload()
            busy = false
        }
    }

    LaunchedEffect(Unit) { reload() }

    forgetting?.let { name ->
        AlertDialog(
            onDismissRequest = { forgetting = null },
            title = { Text("Forget ${PhoneVault.label(name)}?") },
            text = { Text(member?.let { PhoneVault.forgetting(name, it.name) } ?: PhoneVault.forgetting(name)) },
            confirmButton = {
                QuietButton(text = "Forget", destructive = true, onClick = {
                    forgetting = null
                    act { vault.forget(Fleet(settings), name, whose) }
                })
            },
            dismissButton = { QuietButton(text = "Cancel", onClick = { forgetting = null }) },
        )
    }

    /**
     * The one word beside a saved credential. A SETUP-TOKEN IS NOT A SIGN-IN,
     * and a plain "Claude" let a person think Remote Control would work; said
     * only when the minter said which (C-5): null is a minter from before it
     * did, and reads as saved and nothing more.
     */
    fun status(item: PhoneVault.Item): String =
        if (item.name == "claude" && item.kind == "token") "No Remote Control" else "Saved"

    // A MEMBER'S MACHINE, OPENED TO APPROVE IT: the same approval a machine's
    // own page shows, with the key this phone worked out to compare.
    //
    // CLOSING IT ASKS THE VAULT AGAIN. The sheet is drawn over this page,
    // which never leaves the screen, so nothing else would. The page said
    // "Approve it below, then sign in", and after exactly that it went on
    // saying the machine was not approved, with no Sign in on a machine and
    // the machine missing from Machines, until it was closed and opened.
    val opened = approving
    if (member != null && opened != null) {
        FullScreen(
            title = opened.hostId,
            onDismiss = {
                approving = null
                scope.launch { reload() }
            },
        ) {
            VaultApproval(settings, opened, member)
        }
    }

    // A SAVED CREDENTIAL'S PAGE: its name, its one status word, and its
    // actions. Looked up in the vault as it was last listed, so one forgotten
    // from its page closes it.
    //
    // TEST, BECAUSE SAVED IS NOT WORKS. A Claude token Claude had revoked sat
    // here as saved until a runner stopped at its first message. Offered only
    // where there is a service to ask (C-2).
    //
    // FORGET ASKS FIRST. It was one tap, beside the button people come here
    // to press, and it took the Claude login out from under every runner
    // without a word.
    openItem?.let { name ->
        contents?.items?.firstOrNull { it.name == name }?.let { item ->
            val label = PhoneVault.label(item.name)
            FullScreen(title = label, onDismiss = { openItem = null }) {
                Text(status(item), style = Design.Style.body, color = Design.Palette.ink.now)
                if (PhoneVault.isTestable(item.name)) {
                    QuietButton(
                        text = "Test",
                        enabled = !busy,
                        onClick = { act { vault.test(Fleet(settings), item.name, whose) } },
                        modifier = Modifier.semantics { contentDescription = "Test $label" },
                    )
                }
                QuietButton(
                    text = "Forget",
                    enabled = !busy,
                    destructive = true,
                    onClick = { forgetting = item.name },
                    modifier = Modifier.semantics { contentDescription = "Forget $label" },
                )
                if (result.isNotBlank()) {
                    Hint(result, color = if (failed) Design.Palette.bad.now else Design.Palette.ink.now)
                }
            }
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
        Hint(
            member?.let { "Saved once, for sessions started as ${it.name}, on the machines approved below." }
                ?: "Saved once, for your sessions on the machines you approve.",
        )

        val kept = contents
        if (kept == null) {
            Hint("Loading your credentials…")
        } else {
            if (kept.items.isEmpty()) {
                Text("Nothing saved yet.", style = Design.Style.bodySmall, color = Design.Palette.ink.now)
            }
            // ONE ROW PER SAVED CREDENTIAL (ListRow): its name and one status
            // word, opening its page, where Test and Forget are. It was a
            // sentence listing the names and then a column of Test and Forget
            // buttons under it, naming each again; then a row carrying both
            // buttons, which made every saved credential a control panel. A
            // saved credential is not asking anything, so none is a card.
            //
            // THE ONES AN ENGINE RUNS ON have rows of their own below, with
            // a paste field and where a Codex sign-in is held, so they are
            // left out of this list and not drawn twice.
            val listed = kept.items.filter { it.name !in ENGINE_VAULT_ITEMS }
            Column {
                listed.forEachIndexed { i, item ->
                    // The list's separator, between two rows only.
                    if (i > 0) RowHairline()
                    val saved = status(item) == "Saved"
                    ListRow(
                        mark = if (saved) "+" else "?",
                        tone = if (saved) Design.Palette.ok.now else Design.Palette.inkDim.now,
                        name = PhoneVault.label(item.name),
                        state = status(item),
                        rest = "",
                        onOpen = { openItem = item.name },
                    )
                }
            }
            offeredHere(whoseEngines, kept.items.map { it.name }).forEach { name ->
                // EACH ITEM'S ROWS ARE ITS OWN, BY NAME. Without a key, what
                // a row remembers belongs to its place in this loop, and the
                // list grows from the front when a person's own engines
                // arrive after what is kept: the block headed Codex then
                // held what OpenCode's had been told, and the paste field
                // under it what had been pasted for Copilot.
                key(name) {
                    // SIGNED IN ON A MACHINE, for the two an engine signs in
                    // itself, and only for a member there is an id to ask as.
                    val engine = EngineSignin.engineOfItem(name)
                    if (engine != null && signsInAs != null) {
                        EngineMachineSignIn(
                            settings = settings,
                            engine = engine,
                            member = signsInAs,
                            memberName = member?.name,
                            hosts = machines,
                            keys = boxes,
                            grants = kept.grants,
                            pasted = kept.items.any { it.name == name },
                            whose = firstUseWhose,
                        )
                    }
                    EngineSignInRow(
                        name = name,
                        item = kept.items.firstOrNull { it.name == name },
                        busy = busy,
                        keep = { pasted -> keepEngine(name, pasted) },
                        forget = { forgetting = name },
                        whose = firstUseWhose,
                    )
                }
            }
        }

        // CLAUDE, kept the same way: this is the vault's Claude row, which
        // runners and approved boxes both use. The same rows as Set up Claude,
        // so a machine can make the token here too, rather than a paste field
        // that wanted a computer from somebody holding a phone. Its own Forget
        // went: it was a second button doing what Forget Claude above does.
        if (member != null) {
            ClaudeSetup(settings, member) { scope.launch { reload() } }
        } else {
            ClaudeSetup(settings) { scope.launch { reload() } }
        }

        QuietButton(text = "Add GitHub", enabled = !busy, onClick = { act { vault.connect(context, Fleet(settings), "github", whose) } })
        QuietButton(text = "Add Cloudflare", enabled = !busy, onClick = { act { vault.connect(context, Fleet(settings), "cloudflare", whose) } })

        OutlinedTextField(
            value = secretName,
            onValueChange = { secretName = it.trim() },
            label = { Text("Secret name") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        OutlinedTextField(
            value = secretValue,
            onValueChange = { secretValue = it },
            label = { Text("Secret value") },
            singleLine = true,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
            colors = fleetFieldColors(),
            modifier = Modifier.fillMaxWidth(),
        )
        QuietButton(
            text = "Save secret",
            enabled = !busy && secretName.isNotBlank() && secretValue.isNotEmpty(),
            onClick = {
                act {
                    vault.keepSecret(Fleet(settings), secretName, secretValue, whose).onSuccess {
                        secretName = ""
                        secretValue = ""
                    }
                }
            },
        )

        if (kept != null) {
            // WORKED OUT HERE, from the keys the fleet listed, never the
            // fingerprints the fleet says beside them.
            val inFleet = boxes.mapNotNull { b -> b.publicJwk?.let { PhoneVault.fingerprint(it) to b.hostId } }.toMap()
            // A box approved for part of the vault (`only`, a pool's own machine
            // and its one record) says so, rather than being listed as if it
            // held everything (eighth audit).
            val holders = kept.grants.mapNotNull { g ->
                inFleet[g.fingerprint]?.let { name ->
                    if (g.only.isEmpty()) name else "$name (${g.only.joinToString(", ") { PhoneVault.label(it) }} only)"
                }
            }.sorted()
            // WHICH MACHINES, as one row with their names, and the how-to once
            // under it. Approving is on each machine's page, beside its key,
            // because the comparison is what makes it safe.
            Text(
                "Machines: ${if (holders.isEmpty()) "none" else holders.joinToString(", ")}",
                style = Design.Style.bodySmall,
                color = Design.Palette.ink.now,
            )
            // APPROVED, AND NOT IN THIS FLEET ANY MORE: still removable, because
            // an approval outlives the box being taken out of the fleet.
            kept.grants.filter { it.fingerprint !in inFleet }.forEach { grant ->
                Text(
                    "${grant.label.ifBlank { "A machine" }} · ${grant.fingerprint} · not in this fleet",
                    style = Design.Style.label,
                    fontFamily = FontFamily.Monospace,
                    color = Design.Palette.inkDim.now,
                )
                QuietButton(text = "Remove", enabled = !busy, destructive = true, onClick = { act { vault.remove(Fleet(settings), grant, whose) } })
            }
            if (member != null) {
                // A MEMBER'S MACHINES ARE APPROVED FROM HERE. Each opens the
                // same approval a machine's own page shows, and only a
                // machine the fleet listed a key for is offered (C-2).
                Hint("Approve a machine for ${member.name}:")
                Column {
                    boxes.filter { it.publicJwk != null }.forEachIndexed { i, box ->
                        if (i > 0) RowHairline()
                        OpenRow(box.hostId) { approving = box }
                    }
                }
            } else {
                Hint("Approve a machine from its page.")
            }
        }

        if (result.isNotBlank()) {
            Hint(result, color = if (failed) Design.Palette.bad.now else Design.Palette.ink.now)
        }
    }
}

/**
 * Whether ONE box may hold your vault's credentials, on that box's page.
 *
 * Beside its Key on purpose: approving is safe because the fingerprint this
 * phone works out from the box's key matches what `fleetwright-sidecar
 * identity` prints on the box, and the page is where both are in view.
 *
 * Drawn only for a permanent box the fleet has a key for, and only once this
 * phone is signed in to GitHub, which is how the vault knows whose it is.
 *
 * FOR A MEMBER'S VAULT when one is given, opened from that member's
 * credentials: the same comparison, and the approval is a grant in that
 * vault and nowhere else (docs/members.md, "Box approval is per vault").
 */
@Composable
internal fun VaultApproval(settings: Settings, host: Fleet.Host, member: Fleet.Member? = null) {
    val scope = rememberCoroutineScope()
    val vault = remember { PhoneVault(settings) }
    if (!PhoneGitHub(settings).signedIn) return
    val fingerprint = remember(host) { host.publicJwk?.let { PhoneVault.fingerprint(it) } }
    var grant by remember { mutableStateOf<PhoneVault.Grant?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf("") }
    var failed by remember { mutableStateOf(false) }

    suspend fun reload() {
        runCatching { vault.list(Fleet(settings), member?.id) }
            // The whole key hash, as the minter names the grant, not its
            // sixteen-character start.
            .onSuccess { c ->
                val whole = host.publicJwk?.let { PhoneVault.keyHash(it) }
                grant = c.grants.firstOrNull { it.key == whole }
            }
            .onFailure {
                failed = true
                result = it.message ?: "Your credentials did not load."
            }
        loaded = true
    }

    fun act(block: suspend () -> Result<String>) {
        scope.launch {
            busy = true
            result = ""
            val r = block()
            failed = r.isFailure
            result = r.getOrElse { it.message ?: "That did not work." }
            reload()
            busy = false
        }
    }

    LaunchedEffect(host.hostId) { reload() }

    Column(verticalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
        val held = grant
        when {
            fingerprint == null -> Text(
                "${host.hostId} · no key listed",
                style = Design.Style.label,
                fontFamily = FontFamily.Monospace,
                color = Design.Palette.inkDim.now,
            )
            !loaded -> Hint("Loading your credentials…")
            held != null -> {
                // ONLY WHAT IT WAS GIVEN: a grant scoped by `only` was shown as
                // "Approved" over the whole vault (eighth audit).
                Text(
                    if (member != null && held.only.isEmpty()) "${member.name}'s credentials: Approved"
                    else if (member != null) "${member.name}'s credentials: only ${held.only.joinToString(", ") { PhoneVault.label(it) }}"
                    else if (held.only.isEmpty()) "Your credentials: Approved"
                    else "Your credentials: only ${held.only.joinToString(", ") { PhoneVault.label(it) }}",
                    style = Design.Style.bodySmall,
                    color = Design.Palette.ok.now,
                )
                QuietButton(text = "Remove", enabled = !busy, destructive = true, onClick = { act { vault.remove(Fleet(settings), held, member?.id) } })
            }
            else -> {
                Hint("Check this matches fleetwright-sidecar identity on the machine before approving.")
                SelectionContainer {
                    Text(fingerprint, style = Design.Style.label, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now)
                }
                // APPROVING IS THIS SECTION'S STEP FORWARD, and the one filled
                // button in it, once the two keys have been compared.
                PrimaryButton(text = "Approve", enabled = !busy, onClick = { act { vault.approve(Fleet(settings), host, member?.id) } })
            }
        }
        if (result.isNotBlank()) {
            Hint(result, color = if (failed) Design.Palette.bad.now else Design.Palette.ink.now)
        }
    }
}
