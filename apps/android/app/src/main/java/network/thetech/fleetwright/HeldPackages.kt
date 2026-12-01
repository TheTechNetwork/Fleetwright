package network.thetech.fleetwright

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.text.font.FontFamily
import org.json.JSONObject

// THE PACKAGES APT KEEPS BACK, said and offered once a person has seen what
// upgrading them does.
//
// On rpi-7550 the page said "1 package can be upgraded" and Apply system
// upgrade never installed it: `apt list --upgradable` counts a package whose
// new version needs another package installed or removed, and `apt-get
// upgrade` keeps exactly those back. The screen claimed an update its own
// button could never apply (C-5). The host now names what it keeps back
// (`waiting.system.held`) and what upgrading it would add, upgrade and remove
// (`waiting.system.heldPlan`), and does it only when a person confirmed that
// plan and it is still that plan. This file is the phone's half: reading
// both, the line, and the confirmation. The same words as iOS.

/**
 * `waiting.system.held`, keeping CANNOT TELL apart from NONE.
 *
 * A missing key and an explicit null are a host that could not simulate the
 * upgrade, or one too old to say: null, and the page says nothing about held
 * packages rather than "none". An array, even an empty one, is an answer. An
 * entry with no name is dropped: a line naming nothing tells nobody anything.
 */
fun parseHeld(system: JSONObject?): List<Fleet.HeldPackage>? {
    if (system == null || !system.has("held") || system.isNull("held")) return null
    val a = system.optJSONArray("held") ?: return null
    return (0 until a.length()).mapNotNull { i ->
        val p = a.optJSONObject(i) ?: return@mapNotNull null
        val name = p.optString("name").takeIf { it.isNotBlank() && it != "null" } ?: return@mapNotNull null
        Fleet.HeldPackage(name = name, from = p.word("from"), to = p.word("to"))
    }
}

/**
 * A held-package plan, from `waiting.system.heldPlan` or from beside a
 * refusal, or null.
 *
 * NULL WHEREVER IT COULD NOT BE CONFIRMED (C-2): an id that is not the 16 hex
 * characters the host makes would be refused after the tap, and a plan that
 * moves nothing has nothing to say yes to. Either way there is no button.
 */
fun parseHeldPlan(o: JSONObject?): Fleet.HeldPlan? {
    if (o == null) return null
    val id = o.optString("id").takeIf { Regex("^[0-9a-f]{16}$").matches(it) } ?: return null
    fun steps(key: String): List<Fleet.HeldStep> {
        val a = o.optJSONArray(key) ?: return emptyList()
        return (0 until a.length()).mapNotNull { i ->
            val s = a.optJSONObject(i) ?: return@mapNotNull null
            val name = s.optString("name").takeIf { it.isNotBlank() && it != "null" } ?: return@mapNotNull null
            Fleet.HeldStep(name = name, from = s.word("from"), to = s.word("to"))
        }
    }
    val plan = Fleet.HeldPlan(id = id, install = steps("install"), upgrade = steps("upgrade"), remove = steps("remove"))
    return plan.takeIf { it.install.isNotEmpty() || it.upgrade.isNotEmpty() || it.remove.isNotEmpty() }
}

/** A version as the host sent it, or null; `optString` reads a JSON null as the word "null". */
private fun JSONObject.word(key: String): String? = optString(key).takeIf { it.isNotBlank() && it != "null" }

/** The words, once, so the line, the page and the tests read the same ones. The same as iOS. */
object HeldWords {
    const val BUTTON = "Upgrade held packages…"
    const val TITLE = "Upgrade held packages?"
    const val UPGRADES = "Upgrades"
    const val INSTALLS = "Installs"
    const val REMOVES = "Removes"
    const val CONFIRM = "Upgrade"
    const val CANCEL = "Cancel"

    /**
     * The line under the system updates: which packages are held, and why
     * Apply system upgrade leaves them. Null where there is nothing to say,
     * which is both none held and CANNOT TELL: a host that could not say is
     * never shown as one that holds nothing back.
     */
    fun line(held: List<Fleet.HeldPackage>?): String? {
        if (held.isNullOrEmpty()) return null
        val names = held.joinToString(", ") { it.name }
        return if (held.size == 1) {
            "Held back: $names. Apply system upgrade leaves it, because upgrading it adds or removes other packages."
        } else {
            "Held back: $names. Apply system upgrade leaves them, because upgrading them adds or removes other packages."
        }
    }

    /** An upgrade as the confirmation lists it: the name, then from → to, with whichever version the host gave. */
    fun upgradeLine(step: Fleet.HeldStep): String = when {
        step.from != null && step.to != null -> "${step.name} ${step.from} → ${step.to}"
        step.to != null -> "${step.name} → ${step.to}"
        else -> step.name
    }
}

/**
 * The confirmation: exactly what upgrading the held packages does, and the
 * one yes that does it.
 *
 * A PAGE, NOT A DIALOG: a dialog on this app is for a sentence
 * (docs/design-system.md, "A dialog is for a sentence"), and this is up to
 * three lists. A section is drawn only for what the plan does; an empty one
 * would be a heading over nothing.
 *
 * UPGRADE IS RED WHEN IT REMOVES SOMETHING, and never red alone: Removes
 * names each package above it. Cancel and Done both close it and send
 * nothing. [said] is the host's sentence when it refused because the plan
 * had changed: the page then shows the plan as it is now, under that
 * sentence, for the person to decide again.
 */
@Composable
fun HeldConfirmPage(
    plan: Fleet.HeldPlan,
    said: String?,
    busy: Boolean,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    FullScreen(title = HeldWords.TITLE, onDismiss = onDismiss) {
        said?.let { Hint(it, color = Design.Palette.attention.now) }
        if (plan.upgrade.isNotEmpty()) {
            SectionHead(HeldWords.UPGRADES)
            plan.upgrade.forEach { HeldStepText(HeldWords.upgradeLine(it)) }
        }
        if (plan.install.isNotEmpty()) {
            SectionHead(HeldWords.INSTALLS)
            plan.install.forEach { HeldStepText(it.name) }
        }
        if (plan.remove.isNotEmpty()) {
            SectionHead(HeldWords.REMOVES)
            plan.remove.forEach { HeldStepText(it.name) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(Design.Space.insideTight)) {
            QuietButton(HeldWords.CONFIRM, enabled = !busy, destructive = plan.remove.isNotEmpty(), onClick = onConfirm)
            QuietButton(HeldWords.CANCEL, onClick = onDismiss)
        }
    }
}

/** A package name, and its versions, as apt spells them: monospaced, like a machine's name. */
@Composable
private fun HeldStepText(text: String) {
    Text(text, style = Design.Style.body, fontFamily = FontFamily.Monospace, color = Design.Palette.ink.now)
}
