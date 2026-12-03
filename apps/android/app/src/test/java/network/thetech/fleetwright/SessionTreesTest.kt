package network.thetech.fleetwright

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Sessions that start sessions, as this phone says and signs them
 * (SessionTrees.kt, protocol 26).
 *
 * WHAT IS PINNED: the engines a person is told their sessions' sessions run
 * on, from a set line, an unset one and an engine with no model; the grant
 * New session signs for them, which names exactly the member a member's start
 * runs as and no member for one's own, in the bytes a machine checks; what a
 * machine's page says of its own setting for each thing a machine can report,
 * cannot tell included (C-5); and which sentence New session says in place of
 * the toggle. Built through the functions the screens call, with no key store:
 * the signature itself is IntentSigningTest's. SessionTreesTests.swift pins
 * the same on iOS, and test/session-trees-in-apps.test.js holds the two
 * phones to the same words.
 */
class SessionTreesTest {

    @Test
    fun theEnginesAreSaidFromTheLineAndUnsetIsClaudeCodeWithTheModelItPicks() {
        assertEquals("Claude Code, then Codex (house-model)", SessionTrees.words("claude-code,codex=house-model"))
        // An engine with no model is said by its name alone.
        assertEquals("OpenCode (openrouter/house-model), then Claude Code", SessionTrees.words("opencode=openrouter/house-model,claude-code"))
        assertNull(SessionTrees.words(""))
        assertNull(SessionTrees.words(null))

        assertEquals(
            "Sessions it starts run on what admins set for them now, and keep to it if that changes: Codex (house-model).",
            SessionTreesWords.signedRunsOn("codex=house-model"),
        )
        assertEquals(
            "Sessions it starts run on what admins set for them now, and keep to it if that changes: Claude Code with the model it picks.",
            SessionTreesWords.signedRunsOn(""),
        )
        assertEquals("Sessions started by sessions run on Claude Code. A change applies to leave given after it.", SessionTreesWords.fleetSays("claude-code"))
        assertEquals(
            "No admin has set this, so sessions started by sessions run on Claude Code with the model it picks.",
            SessionTreesWords.fleetSays(null),
        )
    }

    /**
     * What New session signs for a member's start: exactly that member, the
     * three verbs, any machine, no parameter, and `spawn` with its five keys
     * in the order a machine rebuilds them. The bytes of a whole grant are
     * IntentSigningTest's, against the shared fixture.
     */
    @Test
    fun theGrantForAMembersStartNamesThatMemberAndSignsTheTreeAndItsLimits() {
        val ask = SessionTrees.Ask("k3J9-xQ2_mZ8vR4tL7wN1pYb", perDay = 20, days = 7, mode = "safe", member = "debbie", engines = "codex=house-model")
        assertEquals(listOf("debbie"), ask.members)
        assertEquals(7L * 24 * 3600 * 1000, ask.lifetimeMs)
        val grant = DeviceSigning.grant("spawn-tree-grant-0001", "nina@example.test", SessionTrees.VERBS, listOf("*"), emptyMap(), 1, 2, ask.spawn)
        assertEquals(
            "agent-fleet/v1/delegation\n" +
                """{"actor":"nina@example.test","expires":2,"hosts":["*"],"id":"spawn-tree-grant-0001","issuedAt":1,"match":{},""" +
                """"spawn":{"depth":3,"engines":"codex=house-model","mode":"safe","perDay":20,"tree":"k3J9-xQ2_mZ8vR4tL7wN1pYb"},"v":1,"verbs":["start","peek","stop"]}""",
            IntentSigning.delegationInput(grant),
        )
    }

    /**
     * And for your own start, no member at all, and the fleet's unset setting
     * signed as "" (Claude Code with the model it picks), never left out: a
     * machine holds a child to what the grant names.
     */
    @Test
    fun theGrantForYourOwnStartNamesNoMemberAndSignsAnUnsetSettingAsEmpty() {
        val ask = SessionTrees.Ask(SessionTrees.newTree(), perDay = 5, days = 1, mode = "dangerous", member = null, engines = "")
        assertEquals(emptyList<String>(), ask.members)
        assertEquals(24L * 3600 * 1000, ask.lifetimeMs)
        assertEquals("", ask.spawn["engines"])
        assertEquals("dangerous", ask.spawn["mode"])
        // A tree is 24 characters a machine's pattern takes.
        assertTrue(ask.tree, Regex("^[A-Za-z0-9_-]{24}$").matches(ask.tree))
    }

    @Test
    fun aMachineSaysItsOwnSettingAndCannotTellIsNeverNotSet() {
        assertEquals(
            "Sessions started by sessions that land on this machine run only on Codex (house-model), as its admins set.",
            SessionTreesWords.machineSays("codex=house-model"),
        )
        assertEquals("Not set on this machine, so the fleet’s setting applies.", SessionTreesWords.machineSays(""))
        assertEquals("This machine has not said what sessions started by sessions run on here.", SessionTreesWords.machineSays(null))
    }

    private fun machine(id: String, protocol: Int?, startsSessions: Boolean?) = Fleet.FleetHost(
        hostId = id,
        state = "healthy",
        reason = null,
        loggedIn = null,
        accountEmail = null,
        accountPlan = null,
        accountOrg = null,
        version = null,
        behind = null,
        systemUpdates = null,
        rebootRequired = false,
        sandboxed = true,
        protocol = protocol,
        startsSessions = startsSessions,
    )

    @Test
    fun newSessionOffersTheToggleOnlyWhereItCanDoSomethingAndSaysWhyElsewhere() {
        val yes = machine("ops-box", 26, true)
        val bare = machine("mac-mini", 26, false)
        val old = machine("old-box", 25, null)
        val unsaid = machine("new-box", 26, null)
        fun offer(answered: Boolean = true, unread: Boolean = false, claudeCode: Boolean = true, chosen: Fleet.FleetHost?, reachable: List<Fleet.FleetHost>) =
            SessionTrees.offer(answered, unread, claudeCode, newMachine = false, chosen = chosen, reachable = reachable)
        assertEquals(SessionTrees.Offer.Drawn, offer(chosen = yes, reachable = listOf(yes)))
        assertEquals(SessionTrees.Offer.Says("mac-mini runs sessions without a container, so they cannot start others."), offer(chosen = bare, reachable = listOf(bare)))
        assertEquals(SessionTrees.Offer.Says("old-box is too old for its sessions to start others. Update fleetwright on it."), offer(chosen = old, reachable = listOf(old)))
        assertEquals(SessionTrees.Offer.Says("new-box has not said whether its sessions can start others."), offer(chosen = unsaid, reachable = listOf(unsaid)))
        assertEquals(SessionTrees.Offer.Drawn, offer(chosen = null, reachable = listOf(old, yes)))
        assertEquals(SessionTrees.Offer.Says("No machine this could land on lets its sessions start others."), offer(chosen = null, reachable = listOf(old, bare)))
        assertEquals(SessionTrees.Offer.Says("Only a Claude Code session can start other sessions."), offer(claudeCode = false, chosen = yes, reachable = listOf(yes)))
        // A fleet that did not answer offers nothing; one that could not be
        // asked is cannot tell, and no grant is signed over a guess.
        assertEquals(SessionTrees.Offer.Hidden, offer(answered = false, chosen = yes, reachable = listOf(yes)))
        assertEquals(
            SessionTrees.Offer.Says("What sessions it starts would run on could not be read, so it cannot start sessions now."),
            offer(answered = false, unread = true, chosen = yes, reachable = listOf(yes)),
        )
    }

    @Test
    fun aSessionsPageSaysWhichSessionStartedIt() {
        assertEquals("Started by fix-login on ops-box.", SessionTreesWords.startedBy("ops-box/fix-login"))
        assertNull(SessionTreesWords.startedBy(null))
        assertNull(SessionTreesWords.startedBy("no-slash"))
    }
}
