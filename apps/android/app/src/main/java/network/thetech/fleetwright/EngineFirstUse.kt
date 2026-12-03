package network.thetech.fleetwright

import android.content.Context
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.ui.Modifier
import java.io.File
import kotlin.reflect.KProperty

/*
 * What this phone says before the first time a person signs Codex or
 * OpenCode in, or keeps an API key for one, on this phone (DECISIONS 7,
 * docs/engines.md). EngineFirstUse.swift is the same thing on iOS, in the
 * same words, and test/engine-first-use-in-apps.test.js holds the two to
 * each other.
 *
 * ONCE ON EACH PHONE FOR EACH ENGINE, NOT AT FIRST LAUNCH. It comes before
 * Sign in on a machine (EngineMachineSignIn), before a paste field for a
 * sign-in opens and before an API key's Keep opens (EngineSignInRow), so
 * every screen with one of those gets it. It is keyed by engine, so a
 * Copilot sign-in and an OpenRouter key share OpenCode's one page, and
 * Codex has its own.
 *
 * CONTINUE IS THE ONLY THING THAT MARKS IT SEEN. Not now, and a page
 * dismissed, mark nothing, and nothing is started: the next press asks
 * again. A mark that could not be written also leaves it unseen, which is
 * the side to fail on.
 *
 * THE MARK IS A FILE UNDER noBackupFilesDir, ONE PER ENGINE. Not
 * SharedPreferences: on Android 12 and later `allowBackup="false"` stops
 * cloud backup and not, on some manufacturers' phones, a transfer to a new
 * phone, and a mark that moved would skip the page on a phone that never
 * showed it. Android leaves noBackupFilesDir out of its own backup and
 * transfer; a manufacturer's own migration tool may still copy it, and
 * docs/engines.md says so. The app's backup settings are not changed here.
 *
 * EVERY SENTENCE IS CHECKED AGAINST THE FLEET'S OWN DOCS, and each is drawn
 * only where it is true for this credential and this way of adding it.
 */

/** Whose credential it is, which decides what the page may claim about who uses it. Passed by the screen that draws the sign-in, never assumed. */
sealed interface EngineFirstUseWhose {
    /**
     * The person's own, and the request names no member: a sign-in goes to
     * their own engine home (`fw-engine-own.<tag>`, protocol 25), used only
     * by sessions they start with no member.
     */
    object YourOwn : EngineFirstUseWhose

    /**
     * The person's own page, but the vault names a member of their own. A
     * sign-in goes to that member's home, which whoever may start sessions as
     * them also runs on (docs/engines.md, "The engine home"; docs/members.md,
     * who may start as a person).
     */
    object AsYou : EngineFirstUseWhose

    /** A member's credential, by name, put there by a custodian. */
    data class Member(val name: String) : EngineFirstUseWhose

    companion object {
        /**
         * Whose it is on a Credentials page. A member's page is that member's.
         * A person's own page is [YourOwn] only when the vault has said they
         * have no member: NOT KNOWN IS NOT NONE (C-5), and the sentences for
         * [AsYou] stay true for somebody who turns out to have none, while
         * those for [YourOwn] would not be true for somebody who has one.
         */
        fun of(memberName: String?, noMember: Boolean): EngineFirstUseWhose = when {
            memberName != null -> Member(memberName)
            noMember -> YourOwn
            else -> AsYou
        }
    }
}

/** How the credential is being added, which decides how it is taken back. */
enum class EngineFirstUseWay {
    /** Signed in on a machine, with a code. */
    MACHINE,

    /** A sign-in pasted into the vault. */
    PASTED,

    /** An API key kept in the vault. */
    API_KEY,
}

object EngineFirstUse {
    const val GO_ON = "Continue"
    const val NOT_NOW = "Not now"

    /** What the page is headed, by engine. */
    fun title(engine: String): String = "Before you sign in ${engineName(engine)}"

    /**
     * The engine a vault item is for: `codex` is Codex's, and the Copilot
     * token and every provider's key are OpenCode's. Null for any other item.
     */
    fun engineOfItem(item: String): String? = when {
        item == "codex" -> "codex"
        item == "copilot" || item.startsWith("apikey:") -> "opencode"
        else -> null
    }

    /** How an item on a Credentials row is added: a sign-in is pasted, a provider's key is kept. Null for an item no engine runs on. */
    fun wayOfItem(item: String): EngineFirstUseWay? = when {
        item == "codex" || item == "copilot" -> EngineFirstUseWay.PASTED
        item.startsWith("apikey:") -> EngineFirstUseWay.API_KEY
        else -> null
    }

    // THE SENTENCES. Sources on origin/main: security.md 100-102 (where each
    // is kept, who can read it, how it is taken back), vault.md 361-396 (a
    // member's vault; a box's copy written whole on every answer),
    // engines.md "The engine home", 436-441, 515-531 (a pasted sign-in
    // written into the home) and 1228-1260 (one egress proxy for each
    // account sessions run as: sessions.js 730, sidecar.js #startAs),
    // Engines.kt EngineSignInRow (Codex's renewal), api-engines.md 151-153
    // (no budget sees a key's spend).

    /** Who it is used for. */
    fun usedFor(whose: EngineFirstUseWhose): String = when (whose) {
        EngineFirstUseWhose.YourOwn -> "It is used for sessions you start as yourself, and never for anybody else’s."
        EngineFirstUseWhose.AsYou -> "It is used for sessions started as you, by you or by anyone this fleet lets start sessions as you, and never for anybody else’s."
        is EngineFirstUseWhose.Member -> "It is used for sessions started as ${whose.name}, by anyone this fleet lets start sessions as ${whose.name}, and never for anybody else’s."
    }

    /** Signed in on a machine: where it stays. */
    const val STAYS_ON_THE_MACHINE = "Signed in on a machine, it stays on that machine and is never put in a vault or sent through the fleet."

    /** Pasted, or an API key: where it is saved and who is handed it. */
    fun savedIn(whose: EngineFirstUseWhose): String = when (whose) {
        is EngineFirstUseWhose.Member -> "Pasted, it is saved in ${whose.name}’s vault, and only machines approved for it are handed it."
        else -> "Pasted, it is saved in your vault, and only machines approved for it are handed it."
    }

    /** Who can read it where it is held. */
    const val ROOT_READS = "Whoever has root on a machine that holds it can read it."

    /** What a machine that limits where sessions reach opens for it. */
    fun hostsOpened(whose: EngineFirstUseWhose): String = when (whose) {
        EngineFirstUseWhose.YourOwn -> "On a machine that limits where sessions reach, the hosts it needs are opened for your sessions there and nobody else’s."
        EngineFirstUseWhose.AsYou -> "On a machine that limits where sessions reach, the hosts it needs are opened for sessions that run as you there and nobody else’s."
        is EngineFirstUseWhose.Member -> "On a machine that limits where sessions reach, the hosts it needs are opened for ${whose.name}’s sessions there and nobody else’s."
    }

    /** Codex only. */
    const val CODEX_RENEWS = "Codex renews it where it runs, and a renewal ends every other copy."

    /** An API key only. */
    const val KEY_BILLED = "An API key is billed by its provider, and no budget in this fleet counts what it spends."

    /**
     * How it is taken back, by how it was added. Each names the control this
     * app shows for it: Sign out on a machine's sign-in, Forget on a kept
     * item.
     */
    fun takenBack(way: EngineFirstUseWay): String = when (way) {
        EngineFirstUseWay.MACHINE -> "Sign out removes it from that machine; signing out at the provider ends it everywhere."
        EngineFirstUseWay.PASTED -> "Forget takes it out of the vault, but a machine that has already used it keeps its copy until it is signed out there; signing out at the provider ends it everywhere."
        EngineFirstUseWay.API_KEY -> "Forget takes it out of the vault, and machines drop their copy the next time they ask the vault; a session already running keeps it until it ends, and revoking the key at its provider ends it everywhere."
    }

    /** The sentences, in order, each only where it applies. */
    fun sentences(engine: String, whose: EngineFirstUseWhose, way: EngineFirstUseWay): List<String> = buildList {
        add(usedFor(whose))
        add(if (way == EngineFirstUseWay.MACHINE) STAYS_ON_THE_MACHINE else savedIn(whose))
        add(ROOT_READS)
        add(hostsOpened(whose))
        if (engine == "codex") add(CODEX_RENEWS)
        if (way == EngineFirstUseWay.API_KEY) add(KEY_BILLED)
        add(takenBack(way))
    }
}

/**
 * The marks: one empty-but-for-a-word file per engine, in [dir]. Production
 * reads them from [on]; the directory is the store's own, so nothing else in
 * the app reads or writes there.
 */
class EngineFirstUseMarks(private val dir: File) {
    /** Whether this phone has been through the page for [engine]. */
    fun seen(engine: String): Boolean = engine in ENGINES && File(dir, engine).isFile

    /**
     * What a button on the page does to the mark, and whether to go on to
     * what was pressed: Continue marks it and goes on, Not now does neither.
     * A mark that cannot be written leaves the page to be shown again.
     */
    fun answered(goOn: Boolean, engine: String): Boolean {
        if (!goOn) return false
        if (engine in ENGINES) runCatching {
            dir.mkdirs()
            File(dir, engine).writeText("seen")
        }
        return true
    }

    companion object {
        /** The only names a mark is written under: one per engine with a page. */
        private val ENGINES = setOf("codex", "opencode")

        /** This phone's marks, under noBackupFilesDir (the header says why). */
        fun on(context: Context): EngineFirstUseMarks = EngineFirstUseMarks(File(context.noBackupFilesDir, "engine-first-use"))
    }
}

/**
 * Whether a paste field is open, with the page as its gate: OPENING IT IS
 * WHERE THE PHONE SAYS WHAT HAPPENS FIRST, whichever button opens it. The
 * first time on this phone for this engine ([mustAsk]), opening calls [ask]
 * in place of opening, and Continue then sets [open] itself. Closing never
 * asks. Used as `var pasting by FirstUseOpen(…)`, so every write to the
 * field's state goes through here.
 */
internal class FirstUseOpen(
    private val open: MutableState<Boolean>,
    private val ask: () -> Unit,
    private val mustAsk: () -> Boolean,
) {
    operator fun getValue(thisRef: Any?, property: KProperty<*>): Boolean = open.value

    operator fun setValue(thisRef: Any?, property: KProperty<*>, value: Boolean) {
        if (value && !open.value && mustAsk()) ask() else open.value = value
    }
}

/**
 * The page: the title, the sentences that apply, Continue and Not now.
 *
 * A PAGE OF ITS OWN, NOT A BOTTOM SHEET. On Android anything with more than
 * a sentence is a full-screen page (docs/design-system.md §4, held by
 * test/one-design-android.test.js), so this is [FullScreen], titled with the
 * question, scrolling at the largest font scale rather than cutting a
 * sentence off. One filled button, for the step that goes on to the
 * sign-in, and one quiet one; Done and Back are Not now.
 */
@Composable
internal fun EngineFirstUsePage(
    engine: String,
    whose: EngineFirstUseWhose,
    way: EngineFirstUseWay,
    marks: EngineFirstUseMarks,
    onDismiss: () -> Unit,
    onContinue: () -> Unit,
) {
    FullScreen(title = EngineFirstUse.title(engine), onDismiss = onDismiss) {
        for (sentence in EngineFirstUse.sentences(engine, whose, way)) {
            Text(sentence, style = Design.Style.body, color = Design.Palette.ink.now)
        }
        PrimaryButton(EngineFirstUse.GO_ON, onClick = {
            onDismiss()
            if (marks.answered(goOn = true, engine = engine)) onContinue()
        }, modifier = Modifier.padding(top = Design.Space.insideTight))
        QuietButton(EngineFirstUse.NOT_NOW, onClick = {
            marks.answered(goOn = false, engine = engine)
            onDismiss()
        }, modifier = Modifier.fillMaxWidth())
    }
}
