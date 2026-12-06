package network.thetech.fleetwright

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * What this phone says a machine's sessions, and each session, can reach on
 * the internet (Egress.kt, docs/egress.md).
 *
 * WHAT IS PINNED: the machine page's row and sentence for each word a machine
 * can send and for none at all, which is Unknown with the update that fixes
 * it and never Open (C-5); that an open machine says why when it said why;
 * the session's line for every pairing of what it started with and what its
 * machine says now, and no line where the machine has not said; New session's
 * line for each word; and that a word this phone does not know is read as
 * Unknown rather than as the nearest one it does. Built through the functions
 * the screens call. EgressTests.swift pins the same on iOS, and
 * test/egress-in-apps.test.js holds the two phones to the same words.
 */
class EgressTest {

    @Test
    fun theMachineRowAndSentenceFollowItsWordAndNullIsUnknownNeverOpen() {
        assertEquals("Limited", EgressWords.row("allowlist"))
        assertEquals("Sessions here reach only the sites allowed for them.", EgressWords.line("allowlist", null))
        assertEquals("Watched", EgressWords.row("observe"))
        assertEquals("Open", EgressWords.row("open"))
        assertEquals("Sessions here can reach any site on the internet.", EgressWords.line("open", null))
        assertEquals("No sandbox", EgressWords.row("none"))
        assertEquals("Sessions here run without a container, so nothing here limits what they reach.", EgressWords.line("none", null))
        assertEquals("Unknown", EgressWords.row(null))
        assertEquals("This machine has not said what its sessions can reach. Update fleetwright on it.", EgressWords.line(null, null))
    }

    @Test
    fun anOpenMachineSaysWhyWhenItSaidAndPlainOpenOtherwise() {
        assertEquals(
            "Sessions here can reach any site: this machine’s configuration gives them network access of their own.",
            EgressWords.line("open", "args"),
        )
        assertEquals(
            "Sessions here can reach any site: this machine runs its containers with docker, and limiting them needs podman.",
            EgressWords.line("open", "docker"),
        )
        // Reserved, with no sentence of its own: open is still the truth.
        assertEquals("Sessions here can reach any site on the internet.", EgressWords.line("open", "machines"))
    }

    @Test
    fun theMechanismIsBehindDetailsOnlyWhereSomethingLimitsOrWatches() {
        assertEquals(EgressWords.WHY, EgressWords.why("allowlist"))
        assertEquals("${EgressWords.WHY} ${EgressWords.WHY_WATCHED}", EgressWords.why("observe"))
        assertNull(EgressWords.why("open"))
        assertNull(EgressWords.why("none"))
        assertNull(EgressWords.why(null))
    }

    @Test
    fun theSessionLineSaysWhatItStartedWithAndWhichWayItGoesOnRestart() {
        assertEquals("Internet: limited", EgressWords.sessionLine("allowlist", "allowlist"))
        assertEquals("Internet: watched", EgressWords.sessionLine("observe", "observe"))
        assertEquals("Internet: open", EgressWords.sessionLine("open", "open"))
        assertEquals("Internet: not limited", EgressWords.sessionLine("none", "none"))
        // A session recorded before its machine said: Unknown, never open.
        assertEquals("Internet: unknown", EgressWords.sessionLine(null, "allowlist"))
        assertEquals(
            "Internet: open — started before this machine limited it, and limited when it restarts",
            EgressWords.sessionLine("open", "allowlist"),
        )
        assertEquals(
            "Internet: open — started before this machine limited it, and limited when it restarts",
            EgressWords.sessionLine("open", "observe"),
        )
        assertEquals(
            "Internet: limited — started before this machine opened it, and open when it restarts",
            EgressWords.sessionLine("allowlist", "open"),
        )
        // A machine that has not said draws no line at all: its page says Unknown.
        assertNull(EgressWords.sessionLine("open", null))
        assertNull(EgressWords.sessionLine(null, null))
    }

    @Test
    fun newSessionSaysWhatTheChosenMachineReaches() {
        assertEquals("Internet: limited on deb12", EgressWords.startLine("deb12", "allowlist"))
        assertEquals("Internet: watched on deb12", EgressWords.startLine("deb12", "observe"))
        assertEquals("Internet: open on deb12", EgressWords.startLine("deb12", "open"))
        assertEquals("Internet: not limited — deb12 runs sessions without a container", EgressWords.startLine("deb12", "none"))
        assertEquals("Internet: unknown on deb12", EgressWords.startLine("deb12", null))
    }

    @Test
    fun aWordThisPhoneDoesNotKnowIsUnknownNotTheNearestOne() {
        for (fact in Egress.FACTS) assertEquals(fact, Egress.word(Egress.FACTS, fact))
        assertNull(Egress.word(Egress.FACTS, "list"))
        assertNull(Egress.word(Egress.FACTS, "Open"))
        assertNull(Egress.word(Egress.FACTS, null))
        assertEquals("Unknown", EgressWords.row(Egress.word(Egress.FACTS, "list")))
    }
}
