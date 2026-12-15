package network.thetech.fleetwright

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/**
 * A calm thing in a list: a mark, the name a person recognises, and one quiet
 * line that leads with its state in words. It opens its page and carries no
 * buttons.
 *
 * WHY THIS EXISTS. Every session was the same tall card with its own Stop and
 * Remote Control, and every machine was a card the same way, so a calm fleet
 * of eight was eight control panels and the one session asking a question
 * differed from the rest only by a ring. docs/design-system.md already said the
 * opposite (calm recedes, trouble comes forward, one card at a time wears a
 * tone) and the lists did not do it.
 *
 * THE RULE, the same on the console and both phones: a card means something is
 * asking. Everything else is one of these, on the page's own ground, with no
 * fill, no shadow and no border. The Sessions list draws its calm sessions with
 * it and the Machines list its calm machines, so the two lists read as one
 * product and a row that looks different means something is different.
 *
 * The shape, held equal with iOS's `ListRow` (Rows.swift):
 *
 *     [mark]  Name a person recognises                        ›
 *             State in words · where · how long
 *
 * - [mark] is a glyph from the console's own vocabulary (src/web/console/state.js),
 *   in the monospace face and the tone, in a column 22 wide: `!` waiting, `>`
 *   working, `.` at its prompt, `=` stopped, `o` ended, `x` broken, `?` anything
 *   else; for a machine `+` healthy, `!` degraded, `x` offline, `?` not sure.
 *   Android has no icon set, and this is the one the console already teaches.
 *   It is a shape, so the state is never colour alone.
 * - [state] leads line two and wears [tone]; [rest] is `inkDim`. The tone only
 *   ever agrees with the words.
 * - At least 60dp tall, over the 48dp floor for anything tappable, and the whole
 *   row is the target: one button to TalkBack, read as [spoken], or as name,
 *   state and rest when that is null. The glyphs and the chevron are not read.
 * - A mark or a word that changes crossfades into the next one rather than
 *   swapping (docs/design-system.md, Motion). A crossfade is what "Remove
 *   animations" keeps.
 *
 * @param mark the glyph.
 * @param tone the mark's and the state words' colour, from Design.Palette.
 * @param name what a person recognises: a session's title, a machine's id.
 * @param state the state in words.
 * @param rest the rest of line two, already joined with " · ", or empty.
 * @param onOpen what a tap does: open the thing's page.
 * @param monospacedName true for a name that is an identifier (a host id).
 * @param spoken what TalkBack reads, when name, state and rest is not right.
 * @param wraps true for a name that is the thing's identity and has to be read
 *   whole, a site's: the name and line two take the lines they need rather
 *   than ending in an ellipsis. `objects.githubusercontent.com` at the largest
 *   font size was `objects.githu…`, which every host under that name also is.
 *   The same as iOS (Rows.swift).
 */
@Composable
fun ListRow(
    mark: String,
    tone: Color,
    name: String,
    state: String,
    rest: String,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
    monospacedName: Boolean = false,
    spoken: String? = null,
    wraps: Boolean = false,
) {
    val lines = if (wraps) Int.MAX_VALUE else 1
    val cut = if (wraps) TextOverflow.Clip else TextOverflow.Ellipsis
    val label = spoken ?: listOf(name, state, rest).filter { it.isNotBlank() }.joinToString(", ")
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = 60.dp)
            .clickable(role = Role.Button, onClick = onOpen)
            // ONE THING TO TALKBACK. Without this it reads "greater than",
            // the name, the state and "single right-pointing angle quotation
            // mark" as four stops on the way to a button.
            .clearAndSetSemantics {
                contentDescription = label
                role = Role.Button
                onClick(action = { onOpen(); true })
            }
            .padding(vertical = Design.Space.insideTight),
        horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight),
        verticalAlignment = Alignment.Top,
    ) {
        AnimatedContent(
            targetState = mark,
            modifier = Modifier.width(22.dp),
            transitionSpec = { fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change()) },
            label = "mark",
        ) { glyph ->
            Text(glyph, style = Design.Style.bodyStrong, fontFamily = FontFamily.Monospace, color = tone)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Design.Space.hair)) {
            Text(
                name,
                style = Design.Style.bodyStrong,
                fontFamily = if (monospacedName) FontFamily.Monospace else null,
                color = Design.Palette.ink.now,
                maxLines = lines,
                overflow = cut,
            )
            Row {
                // The words crossfade into the next ones.
                AnimatedContent(
                    targetState = state,
                    transitionSpec = { fadeIn(Design.Motion.change()) togetherWith fadeOut(Design.Motion.change()) },
                    label = "state",
                ) { words ->
                    Text(words, style = Design.Style.micro, color = tone, maxLines = 1)
                }
                if (rest.isNotBlank()) {
                    Text(
                        " · $rest",
                        Modifier.weight(1f, fill = false),
                        style = Design.Style.micro,
                        color = Design.Palette.inkDim.now,
                        maxLines = lines,
                        overflow = cut,
                    )
                }
            }
        }
        Text("›", style = Design.Style.micro, color = Design.Palette.inkDim.now)
    }
}

/**
 * The line between two rows, and never above the first or below the last.
 *
 * THIS IS THE LIST'S SEPARATOR, NOT A CARD BORDER. docs/design-system.md says
 * cards have no borders and that stays true: a row is not a card, it sits on the
 * page's ground with nothing around it, and a run of rows with no line between
 * them reads as one block of text. One hairline in the palette's ring colour,
 * the same one a card's edge is drawn in, so it is the quietest line the
 * palette has.
 */
@Composable
fun RowHairline(modifier: Modifier = Modifier) {
    Box(
        modifier
            .fillMaxWidth()
            .height(1.dp)
            .background(Design.Palette.ring.now),
    )
}
