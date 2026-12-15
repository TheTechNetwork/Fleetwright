package network.thetech.fleetwright

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.graphics.toPixelMap
import androidx.compose.ui.test.captureToImage
import kotlin.math.abs
import kotlin.math.pow
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.ParameterizedRobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * ALLOWING A SITE FROM THE PHONE, AS A PERSON MEETS IT (protocol 31,
 * docs/egress.md "Allowing a site from the phone"): the Sites page, a site's
 * page, and the question asked before Allow or Stop allowing is sent, drawn
 * by the app's own composables in the app's own theme, at twice the default
 * text size on a small phone, in the dark theme and the light one.
 *
 * WHAT IT PROVES THAT EgressTest DOES NOT. EgressTest runs the choices
 * (which buttons, which words); egress-in-apps.test.js holds the words equal
 * on both phones. Neither ever drew a screen, so nothing had checked that the
 * words fit, that the buttons can be hit, or that TalkBack is told which
 * site a control is about. Each test here answers one of those, through what
 * a person or TalkBack gets: the semantics tree, the measured layout, and,
 * for the contrast in each theme, the pixels.
 *
 * WHAT IT FOUND THE FIRST TIME IT RAN, each fixed in the change that added
 * it: a site's row cut its name to one line (`objects.githu…`, Rows.kt now
 * wraps a site's); every Stop allowing on the list of what a phone allowed
 * read the same to TalkBack, with no site (EgressSites.kt now says which);
 * and the questions' Cancel and Allow were 4.37:1 and 4.24:1 on Material's
 * own dialog grey, a colour from no palette here (Design.kt now grounds a
 * dialog on the card).
 *
 * TWICE THE TEXT, ON 360 BY 640. Android's largest font size is 2.0 (its
 * curve shrinks that for large type, which is what a phone does too), and
 * 360dp is the narrowest phone in common use: the case where a site's name
 * or a sentence runs out of room. Native graphics, so the text is measured
 * with real fonts rather than a stub that calls every glyph one pixel.
 */
@RunWith(ParameterizedRobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(qualifiers = "w360dp-h640dp-xhdpi")
class EgressAllowScreenTest(private val theme: String) {

    companion object {
        @JvmStatic
        @ParameterizedRobolectricTestRunner.Parameters(name = "{0}")
        fun themes() = listOf(arrayOf<Any>("night"), arrayOf<Any>("notnight"))

        const val MACHINE = "deb132"
        const val MODE = "allowlist"
        /** A real name a session asks for, long enough not to fit one line at this size. */
        const val LONG = "objects.githubusercontent.com"
        /** Refused the same way, with a name that fits anywhere. */
        const val SHORT = "go.dev"
        const val PLAIN = "deb.debian.org"
        /** Allowed from a phone for this person's sessions. */
        const val MINE = "registry.npmjs.org"
        /** Allowed from a phone for everyone on the machine. */
        const val EVERYONE = "pypi.org"
    }

    @get:Rule
    val compose = createEmptyComposeRule()

    private var scenario: ActivityScenario<ComponentActivity>? = null

    @After
    fun close() {
        scenario?.close()
    }

    private val minute = 60_000L

    private fun blocked(host: String, kind: String = "connect", port: Int = 443) = EgressSeen.Site(
        host = host, port = port, kind = kind,
        first = System.currentTimeMillis() - 30 * minute,
        last = System.currentTimeMillis() - 2 * minute,
        lastRefused = System.currentTimeMillis() - 2 * minute,
        n = 0, refused = 3, why = "unlisted", sessions = listOf("s1"),
    )

    private val seen = EgressSeen(
        recording = true,
        readAt = System.currentTimeMillis() - minute,
        people = listOf(
            EgressSeen.Person(
                owner = "person.me", you = true,
                sites = listOf(
                    blocked(LONG),
                    blocked(SHORT),
                    blocked(PLAIN, kind = "http", port = 80),
                    EgressSeen.Site(
                        host = MINE, port = 443, kind = "connect",
                        first = System.currentTimeMillis() - 20 * minute,
                        last = System.currentTimeMillis() - minute,
                        n = 5, refused = 1, lastRefused = System.currentTimeMillis() - 10 * minute,
                        allowedBy = "me", sessions = listOf("s1"),
                    ),
                ),
            ),
        ),
    )

    /** A machine on 31 that this person runs: Allow for both, and Stop allowing for both. */
    private val allow = EgressAllow.Machine(
        speaks = EgressAllow.SINCE,
        allowed = EgressAllowed(
            machine = EgressAllowed.Lists(https = listOf(EVERYONE)),
            people = listOf(EgressAllowed.Person(owner = "person.me", you = true, https = listOf(MINE))),
        ),
        runs = true,
    )

    /** The Sites page, as a machine's page opens it, at twice the text in [theme]. */
    private fun showSites() {
        RuntimeEnvironment.setQualifiers("+$theme")
        RuntimeEnvironment.setFontScale(2f)
        val fleet = Fleet(Settings(ApplicationProvider.getApplicationContext<Application>()))
        show { SitesPage(MACHINE, MODE, seen, onDismiss = {}, administers = true, allow = allow, fleet = fleet) }
    }

    private fun show(content: @Composable () -> Unit) {
        scenario = ActivityScenario.launch(ComponentActivity::class.java).onActivity {
            it.setContent { FleetwrightTheme { content() } }
        }
        compose.waitForIdle()
    }

    /** A site's row, found the way TalkBack reads it: a button whose words lead with the site. */
    private fun row(site: String) =
        compose.onNode(hasContentDescription("$site, ", substring = true) and hasClickAction())

    private fun button(words: String) = compose.onNode(hasText(words) and hasClickAction())

    /** The words themselves, not the button they are merged into, so their layout can be read. */
    private fun words(words: String) = compose.onNode(hasText(words), useUnmergedTree = true)

    /**
     * NOTHING CUT: laid out without running past its lines or its box, no
     * line ended in an ellipsis, and no part of it clipped away by anything
     * it sits in (its bounds in the window, which are clipped, the size it
     * was laid out at, which is not).
     */
    private fun SemanticsNodeInteraction.assertWhole(): SemanticsNodeInteraction {
        assertIsDisplayed()
        val node = fetchSemanticsNode()
        val layouts = mutableListOf<TextLayoutResult>()
        node.config.getOrNull(SemanticsActions.GetTextLayoutResult)?.action?.invoke(layouts)
        val said = node.config.getOrNull(SemanticsProperties.Text)?.joinToString { it.text }
        assertTrue("no text laid out for \"$said\"", layouts.isNotEmpty())
        val layout = layouts.first()
        // Not hasVisualOverflow: for a text narrower than its constraint the
        // semantics' layout is redone at the full width, and calls every short
        // line an overflow. Each line's own extent is what a reader sees.
        assertFalse("\"$said\" runs out of height", layout.didOverflowHeight)
        for (line in 0 until layout.lineCount) {
            assertFalse("\"$said\" is cut at line $line", layout.isLineEllipsized(line))
            assertTrue("\"$said\" runs past its box at line $line", layout.getLineRight(line) <= layout.size.width + 1f)
        }
        val shown = node.boundsInWindow
        assertEquals("\"$said\" is clipped across", node.size.width.toFloat(), shown.width, 1f)
        assertEquals("\"$said\" is clipped down", node.size.height.toFloat(), shown.height, 1f)
        return this
    }

    /**
     * At least 48dp each way where a finger lands, the floor
     * docs/design-system.md sets for anything tappable: the touch bounds,
     * which include what Material adds round a smaller control.
     */
    private fun SemanticsNodeInteraction.assertTarget(): SemanticsNodeInteraction {
        val node = fetchSemanticsNode()
        val touch = node.touchBoundsInRoot
        with(node.layoutInfo.density) {
            val said = node.config.getOrNull(SemanticsProperties.Text)?.joinToString { it.text }
                ?: node.config.getOrNull(SemanticsProperties.ContentDescription)?.joinToString()
            assertTrue("\"$said\" is ${touch.height.toDp()} tall to a finger", touch.height.toDp() >= 48.dp)
            assertTrue("\"$said\" is ${touch.width.toDp()} wide to a finger", touch.width.toDp() >= 48.dp)
        }
        return this
    }

    private val isButton = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Button)

    @Test
    fun everySiteRowIsOneButtonTalkBackReadsByItsSiteAndStatus() {
        showSites()
        for (site in listOf(LONG, SHORT, PLAIN, MINE)) {
            val node = row(site).performScrollTo().assertIsDisplayed().assertTarget().fetchSemanticsNode()
            assertTrue("$site's row is not a button to TalkBack", isButton.matches(node))
            val spoken = node.config[SemanticsProperties.ContentDescription].joinToString()
            val status = if (site == MINE) EgressSites.ALLOWED else EgressSites.BLOCKED
            assertTrue("$site's row says \"$spoken\"", spoken.startsWith("$site, $status"))
        }
    }

    /**
     * EVERY WORD OF EVERY ROW, WHOLE. A site's name is its identity, so it is
     * given the lines it needs: `objects.githubusercontent.com` cut to
     * `objects.githu…` is every other host under that name too. Read from
     * the words inside each row (which TalkBack hears as the row's one
     * description, and a person sees as these).
     */
    @Test
    fun everyWordOnASitesRowIsShownWhole() {
        showSites()
        for (site in listOf(LONG, SHORT, PLAIN, MINE)) {
            row(site).performScrollTo()
            val on = seen.people.first().sites.first { it.host == site }
            for (said in listOf(site, EgressSites.statusWord(EgressSites.status(MODE, on)), " · ${EgressSites.rowRest(MODE, on)}")) {
                compose.onNode(hasText(said) and hasAnyAncestor(hasContentDescription("$site, ", substring = true)), useUnmergedTree = true)
                    .assertWhole()
            }
        }
    }

    @Test
    fun theListOfWhatAPhoneAllowedNamesEachSiteWholeAndItsStopIsABigEnoughButtonThatSaysWhichSite() {
        showSites()
        for ((site, stop) in listOf(EVERYONE to EgressAllow.STOP_EVERYONE, MINE to EgressAllow.STOP_MINE)) {
            compose.onNode(hasText(site) and !hasAnyAncestor(hasContentDescription("$site, ", substring = true)), useUnmergedTree = true)
                .performScrollTo().assertWhole()
            val control = compose.onNode(hasContentDescription(site, substring = true) and hasClickAction() and isButton and hasText(stop))
            control.performScrollTo().assertIsDisplayed().assertTarget()
        }
    }

    /** Allow for my sessions, then for everyone: each question whole, both answers on screen and big enough. */
    @Test
    fun eachAllowQuestionFitsWithBothAnswersReachableAndCancelLeavesItUnsent() {
        showSites()
        row(LONG).performScrollTo().performClick()
        compose.waitForIdle()
        for ((asks, says) in listOf(
            EgressAllow.FOR_ME to EgressAllow.askMe(LONG, MACHINE, plain = false),
            EgressAllow.forEveryone(MACHINE) to EgressAllow.askEveryone(LONG, MACHINE, plain = false),
        )) {
            button(asks).performScrollTo().assertTarget().performClick()
            compose.waitForIdle()
            words(EgressAllow.askTitle(LONG)).assertWhole()
            words(says).assertWhole()
            button(EgressAllow.ALLOW).assertIsDisplayed().assertTarget()
            button("Cancel").assertIsDisplayed().assertTarget().performClick()
            compose.waitForIdle()
            compose.onNode(hasText(EgressAllow.askTitle(LONG))).assertDoesNotExist()
            // Nothing was sent, so the button is still the offer and not "Asking…".
            button(asks).assertExists()
        }
    }

    @Test
    fun thePlainHttpQuestionSaysSoInFull() {
        showSites()
        row(PLAIN).performScrollTo().performClick()
        compose.waitForIdle()
        button(EgressAllow.FOR_ME).performScrollTo().performClick()
        compose.waitForIdle()
        words(EgressAllow.askTitle(PLAIN)).assertWhole()
        words(EgressAllow.askMe(PLAIN, MACHINE, plain = true)).assertWhole()
        button(EgressAllow.ALLOW).assertIsDisplayed().assertTarget()
    }

    /** Stop allowing, from the site's own page and from the list: the question whole, the destructive answer reachable. */
    @Test
    fun theStopAllowingQuestionFitsWithBothAnswersReachable() {
        showSites()
        row(MINE).performScrollTo().performClick()
        compose.waitForIdle()
        button(EgressAllow.STOP_MINE).performScrollTo().assertTarget().performClick()
        compose.waitForIdle()
        words(EgressAllow.stopTitle(MINE)).assertWhole()
        words(EgressAllow.stopSays(MINE, MACHINE)).assertWhole()
        button(EgressAllow.STOP).assertIsDisplayed().assertTarget()
        button("Cancel").assertIsDisplayed().assertTarget()
    }

    /** A site's page: its name whole in the title, whatever its length. */
    @Test
    fun aSitesPageCarriesItsWholeName() {
        showSites()
        row(LONG).performScrollTo().performClick()
        compose.waitForIdle()
        words(LONG).assertWhole()
    }

    /**
     * THE ANSWERS CAN BE READ, IN THIS THEME: each button's words against
     * the question's own ground, from the pixels drawn, at the 4.5:1 WCAG AA
     * asks of text (docs/design-system.md, "Never colour alone" is the other
     * half). The theme is the one thing that changes here between the two
     * runs, and a dialog takes its ground from Material's slots rather than
     * from a colour a screen names, so this is where a theme can go wrong
     * unseen.
     */
    @Test
    fun theAnswersToEachQuestionAreReadableAgainstItsGround() {
        showSites()
        row(MINE).performScrollTo().performClick()
        compose.waitForIdle()
        button(EgressAllow.STOP_MINE).performScrollTo().performClick()
        compose.waitForIdle()
        for (answer in listOf(EgressAllow.STOP, "Cancel")) assertReadable(answer)
        button("Cancel").performClick()
        compose.waitForIdle()
        compose.onNode(hasText(EgressAllow.stopTitle(MINE))).assertDoesNotExist()
        // Back to the list, and to a site that can be allowed.
        button("Done").performClick()
        compose.waitForIdle()
        row(LONG).performScrollTo().performClick()
        compose.waitForIdle()
        button(EgressAllow.FOR_ME).performScrollTo().performClick()
        compose.waitForIdle()
        for (answer in listOf(EgressAllow.ALLOW, "Cancel")) assertReadable(answer)
    }

    private fun assertReadable(words: String) {
        val pixels = button(words).captureToImage().toPixelMap()
        val counts = HashMap<Int, Int>()
        for (x in 0 until pixels.width) for (y in 0 until pixels.height) {
            val c = pixels[x, y].toArgb()
            counts[c] = (counts[c] ?: 0) + 1
        }
        // The ground is the colour most of the button is; the words are the
        // colour furthest from it, which anti-aliasing only ever softens.
        val ground = counts.maxBy { it.value }.key
        val ink = counts.keys.maxBy { abs(luminance(it) - luminance(ground)) }
        val ratio = contrast(ink, ground)
        println("$theme: \"$words\" #${hex(ink)} on #${hex(ground)} is ${"%.2f".format(ratio)}:1")
        assertTrue("$theme: \"$words\" is #${hex(ink)} on #${hex(ground)}, ${"%.2f".format(ratio)}:1", ratio >= 4.5)
    }

    private fun hex(argb: Int) = "%06x".format(argb and 0xffffff)

    /** WCAG 2.x relative luminance, the formula contrast-check.py runs. */
    private fun luminance(argb: Int): Double {
        fun lin(c: Int): Double {
            val v = c / 255.0
            return if (v <= 0.03928) v / 12.92 else ((v + 0.055) / 1.055).pow(2.4)
        }
        return 0.2126 * lin(argb shr 16 and 0xff) + 0.7152 * lin(argb shr 8 and 0xff) + 0.0722 * lin(argb and 0xff)
    }

    private fun contrast(a: Int, b: Int): Double {
        val (hi, lo) = listOf(luminance(a), luminance(b)).sortedDescending()
        return (hi + 0.05) / (lo + 0.05)
    }
}
