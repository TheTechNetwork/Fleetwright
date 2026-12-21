package network.thetech.fleetwright

import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.SemanticsNodeInteraction
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasSetTextAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ActivityScenario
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
 * NEW SESSION'S CHECKPOINTS SECTION, AS A PERSON MEETS IT (protocol 35,
 * docs/checkpoints.md): drawn by the app's own composable in the app's own
 * theme, at twice the default text size on a small phone, in the dark theme
 * and the light one.
 *
 * WHAT IT PROVES THAT CheckpointTest DOES NOT. CheckpointTest runs the rules
 * and the words against the table both phones share. It draws nothing, so it
 * cannot say that the switch is a switch to TalkBack with its words, that a
 * finger can hit it and each choice, that the long sentences fit at the
 * largest text, or that choosing something changes what is on the screen.
 * Each test here answers one of those through what a person or TalkBack
 * gets: the semantics tree and the measured layout.
 *
 * TWICE THE TEXT, ON 360 BY 640, the narrowest phone in common use, with
 * native graphics so the text is measured with real fonts.
 */
@RunWith(ParameterizedRobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(qualifiers = "w360dp-h640dp-xhdpi")
class CheckpointScreenTest(private val theme: String) {

    companion object {
        @JvmStatic
        @ParameterizedRobolectricTestRunner.Parameters(name = "{0}")
        fun themes() = listOf(arrayOf<Any>("night"), arrayOf<Any>("notnight"))
    }

    @get:Rule
    val compose = createEmptyComposeRule()

    private var scenario: ActivityScenario<ComponentActivity>? = null

    @After
    fun close() {
        scenario?.close()
    }

    /** The section holding its own choices, as New session does, at twice the text in [theme]. */
    private fun show(
        offer: Checkpoints.Offer = Checkpoints.Offer.Drawn,
        every: Int = 0,
        branch: String = "",
        allowPublic: Boolean = false,
        fontScale: Float = 2f,
    ) {
        // One screen at a time: a second show replaces the first.
        scenario?.close()
        RuntimeEnvironment.setQualifiers("+$theme")
        RuntimeEnvironment.setFontScale(fontScale)
        scenario = ActivityScenario.launch(ComponentActivity::class.java).onActivity {
            it.setContent { FleetwrightTheme { Held(offer, every, branch, allowPublic) } }
        }
        compose.waitForIdle()
    }

    @Composable
    private fun Held(offer: Checkpoints.Offer, startEvery: Int, startBranch: String, startPublic: Boolean) {
        var every by remember { mutableIntStateOf(startEvery) }
        var branch by remember { mutableStateOf(startBranch) }
        var allowPublic by remember { mutableStateOf(startPublic) }
        Column(Modifier.verticalScroll(rememberScrollState())) {
            CheckpointStartSection(offer, every, { every = it }, branch, { branch = it }, allowPublic, { allowPublic = it })
        }
    }

    private fun button(words: String) = compose.onNode(hasText(words) and hasClickAction())

    /** The words themselves, not what they are merged into, so their layout can be read. */
    private fun words(words: String) = compose.onNode(hasText(words), useUnmergedTree = true)

    private val isSwitch = SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Switch)

    private fun switch() = compose.onNode(hasText(CheckpointWords.PUBLIC_TOGGLE) and isSwitch)

    /** Laid out without running past its lines or its box, and no line ended in an ellipsis. */
    private fun SemanticsNodeInteraction.assertWhole(): SemanticsNodeInteraction {
        performScrollTo().assertIsDisplayed()
        val node = fetchSemanticsNode()
        val layouts = mutableListOf<TextLayoutResult>()
        node.config.getOrNull(SemanticsActions.GetTextLayoutResult)?.action?.invoke(layouts)
        val said = node.config.getOrNull(SemanticsProperties.Text)?.joinToString { it.text }
        assertTrue("no text laid out for \"$said\"", layouts.isNotEmpty())
        val layout = layouts.first()
        assertFalse("\"$said\" runs out of height", layout.didOverflowHeight)
        for (line in 0 until layout.lineCount) {
            assertFalse("\"$said\" is cut at line $line", layout.isLineEllipsized(line))
            assertTrue("\"$said\" runs past its box at line $line", layout.getLineRight(line) <= layout.size.width + 1f)
        }
        return this
    }

    /** At least 48dp each way where a finger lands, the floor docs/design-system.md sets. */
    private fun SemanticsNodeInteraction.assertTarget(): SemanticsNodeInteraction {
        val node = fetchSemanticsNode()
        val touch = node.touchBoundsInRoot
        with(node.layoutInfo.density) {
            val said = node.config.getOrNull(SemanticsProperties.Text)?.joinToString { it.text }
            assertTrue("\"$said\" is ${touch.height.toDp()} tall to a finger", touch.height.toDp() >= 48.dp)
            assertTrue("\"$said\" is ${touch.width.toDp()} wide to a finger", touch.width.toDp() >= 48.dp)
        }
        return this
    }

    /** Off, it is the choices and nothing else: no field, no switch, and nobody is asked for a branch. */
    @Test
    fun offItDrawsTheChoicesAndNoFieldSwitchOrBranchSentence() {
        show()
        words(CheckpointWords.HEADING).assertWhole()
        button("${CheckpointWords.OFF} \u2713").performScrollTo().assertTarget()
        for (n in Checkpoints.EVERY_CHOICES) button(CheckpointWords.every(n)).performScrollTo().assertTarget()
        compose.onNode(hasText(CheckpointWords.PUBLIC_TOGGLE)).assertDoesNotExist()
        compose.onNode(hasSetTextAction()).assertDoesNotExist()
        compose.onNode(hasText(CheckpointWords.NAME_ONE)).assertDoesNotExist()
    }

    /**
     * Choosing an interval brings the field, the switch and the sentences,
     * and marks the choice in words. The switch is one row TalkBack reads as
     * a switch with its words, off, and big enough; with no branch the
     * sentence that holds Start back is on screen, whole.
     */
    @Test
    fun choosingAnIntervalBringsTheFieldAndASwitchThatIsOffAndSaysAPublicRepositoryIsRefused() {
        show()
        button(CheckpointWords.every(15)).performScrollTo().performClick()
        compose.waitForIdle()
        button("${CheckpointWords.every(15)} \u2713").assertExists()
        button(CheckpointWords.OFF).assertExists()
        compose.onNode(hasSetTextAction() and hasText(CheckpointWords.BRANCH_LABEL)).performScrollTo().assertIsDisplayed().assertTarget()
        val node = switch().performScrollTo().assertIsDisplayed().assertTarget().fetchSemanticsNode()
        assertEquals(ToggleableState.Off, node.config[SemanticsProperties.ToggleableState])
        words(CheckpointWords.NAME_ONE).assertWhole()
        words(CheckpointWords.PUBLIC_OFF).assertWhole()
        words(CheckpointWords.WHAT).assertWhole()
        compose.onNode(hasText(CheckpointWords.PUBLIC_ON)).assertDoesNotExist()
    }

    /**
     * AT THE DEFAULT TEXT TOO, where a control is at its smallest: the iPhone's
     * Branch field was 22pt tall there in a row that was 44, which only its
     * test at the default size found. Here the field is Material's outlined
     * one, 56dp at any text size, and the switch is a row of its own held to
     * 48dp; both are measured where a finger lands, with every interval.
     */
    @Test
    fun atTheDefaultTextTheFieldTheSwitchAndEveryChoiceAreStillBigEnough() {
        show(every = 15, fontScale = 1f)
        compose.onNode(hasSetTextAction() and hasText(CheckpointWords.BRANCH_LABEL)).performScrollTo().assertIsDisplayed().assertTarget()
        switch().performScrollTo().assertIsDisplayed().assertTarget()
        button(CheckpointWords.OFF).performScrollTo().assertTarget()
        button("${CheckpointWords.every(15)} \u2713").performScrollTo().assertTarget()
        for (n in Checkpoints.EVERY_CHOICES.filter { it != 15 }) button(CheckpointWords.every(n)).performScrollTo().assertTarget()
    }

    /** Turning the switch on changes the sentence to who can read it; naming a branch takes the asking away. */
    @Test
    fun turningTheSwitchOnSaysAnyoneCanReadWhatIsPushedAndABranchClearsTheAsking() {
        show(every = 15)
        switch().performScrollTo().performClick()
        compose.waitForIdle()
        assertEquals(ToggleableState.On, switch().fetchSemanticsNode().config[SemanticsProperties.ToggleableState])
        words(CheckpointWords.PUBLIC_ON).assertWhole()
        compose.onNode(hasText(CheckpointWords.PUBLIC_OFF)).assertDoesNotExist()
        compose.onNode(hasSetTextAction()).performScrollTo().performTextInput("cloud-work")
        compose.waitForIdle()
        compose.onNode(hasText(CheckpointWords.NAME_ONE)).assertDoesNotExist()
        compose.onNode(hasText(CheckpointWords.NOT_A_NAME)).assertDoesNotExist()
    }

    /** A name never used is refused in words under the field, whole at this size. */
    @Test
    fun aNameAGitServerWouldNotTakeIsSaidInWords() {
        show(every = 30, branch = "my branch")
        words(CheckpointWords.NOT_A_NAME).assertWhole()
        show(every = 30, branch = "main")
        words(CheckpointWords.NAME_ONE).assertWhole()
    }

    /** Where it is not offered, the one sentence that says why, whole, and no control at all. */
    @Test
    fun whereItIsNotOfferedItSaysWhyAndDrawsNoControl() {
        val why = CheckpointWords.cannot("win11", "windows")
        show(offer = Checkpoints.Offer.Says(why))
        words(why).assertWhole()
        compose.onNode(hasClickAction()).assertDoesNotExist()
        compose.onNode(hasSetTextAction()).assertDoesNotExist()
    }
}
