package network.thetech.fleetwright

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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

    // ── Sites reached (protocol 30) ──────────────────────────────────────────

    private val t = 1765800000000L

    private fun site(
        host: String = "example.com", port: Int = 443, kind: String = "connect", last: Long = t, n: Int = 3, refused: Int = 0,
        lastRefused: Long? = null, why: String? = null, would: String? = null, allowedBy: String? = null, sessions: List<String> = listOf("api"),
    ) = EgressSeen.Site(host, port, kind, last - 1000, last, n, refused, lastRefused, why, would, allowedBy, sessions)

    /** A machine's report with one person's sites, as the fleet sends it. */
    private fun seen(sites: String, recording: String = "true", you: Boolean = true): EgressSeen =
        EgressSeen.parse(JSONObject("""{"recording":$recording,"readAt":$t,"people":[{"owner":"person.0123456789abcdef","you":$you,"sites":[$sites]}]}"""))

    @Test
    fun sitesReachedReadsWhatItCanAndKeepsUnknownWordsAsSaid() {
        assertEquals(0, EgressSeen.parse(JSONObject("""{"recording":true,"readAt":null,"people":[]}""")).people.size)
        val s = seen("""{"host":"a.example.com","kind":"connect"},{"host":"b.example.com","port":443,"kind":"connect","last":$t,"lastRefused":$t,"why":"some-new-word","allowedBy":"everyone","n":"three"}""")
        assertEquals(listOf("b.example.com"), s.people.first().sites.map { it.host })
        val b = s.people.first().sites.first()
        assertNull("a count that is not one is null, never zero", b.n)
        assertEquals(EgressSites.Status.BLOCKED, EgressSites.status("allowlist", b))
        assertNull("no words for a word this phone does not know", EgressSites.reason("allowlist", b))
    }

    @Test
    fun aStatusForEveryModeAndEveryWordTheFleetSends() {
        for ((why, says) in listOf(
            "unlisted" to "Not on the list of sites sessions here may reach.",
            "port" to "Asked for on port 8443. Only port 443 is reached through this machine, and plain HTTP on port 80.",
            "ip-literal" to "Asked for by address. Only sites asked for by name can be allowed.",
            "removed" to "No longer allowed here.",
        )) {
            val s = site(port = if (why == "port") 8443 else 443, refused = 2, lastRefused = t, why = why)
            assertEquals(why, EgressSites.Status.BLOCKED, EgressSites.status("allowlist", s))
            assertEquals(why, says, EgressSites.reason("allowlist", s))
        }
        for (why in listOf("loopback", "link-local", "unspecified", "multicast", "podman", "egress-subnet")) {
            val s = site(refused = 1, lastRefused = t, why = why)
            assertEquals("observe still refuses $why", EgressSites.Status.BLOCKED, EgressSites.status("observe", s))
            assertEquals("Its name leads to an address sessions are never let reach, such as this machine’s own or another person’s session.", EgressSites.reason("observe", s))
        }
        assertEquals(
            "Not listed for plain HTTP here. Over HTTPS it is treated like any other site.",
            EgressSites.reason("allowlist", site(port = 80, kind = "http", refused = 1, lastRefused = t, why = "unlisted")),
        )
        for ((by, says) in listOf(
            "required" to "Always allowed: Claude needs it.",
            "default" to "Allowed on every machine that limits sessions.",
            "env" to "Allowed in this machine’s own settings.",
            "engine" to "Allowed for the engines these sessions use.",
        )) {
            assertEquals(by, EgressSites.Status.ALLOWED, EgressSites.status("allowlist", site(allowedBy = by)))
            assertEquals(by, says, EgressSites.reason("allowlist", site(allowedBy = by)))
        }
        for (by in listOf("machine", "me")) assertNull(EgressSites.reason("allowlist", site(allowedBy = by)))
        assertEquals(EgressSites.Status.ALLOWED, EgressSites.status("allowlist", site(refused = 1, lastRefused = t - 1000000, why = "unlisted")))
        for ((would, says) in listOf(
            "unlisted" to "Not on the list of sites sessions here may reach.",
            "port" to "Asked for on port 443. Only port 443 is reached through this machine, and plain HTTP on port 80.",
            "ip-literal" to "Asked for by address. Only sites asked for by name can be allowed.",
        )) {
            assertEquals(would, EgressSites.Status.WOULD_BLOCK, EgressSites.status("observe", site(would = would)))
            assertEquals(would, says, EgressSites.reason("observe", site(would = would)))
        }
        assertEquals(EgressSites.Status.ALLOWED, EgressSites.status("observe", site(allowedBy = "default")))
        for (mode in listOf("open", "none", null)) assertEquals(EgressSites.Status.UNKNOWN, EgressSites.status(mode, site()))
        assertEquals(EgressSites.Status.UNKNOWN, EgressSites.status("allowlist", EgressSeen.Site("x.example.com", 443, "connect")))
        assertEquals("Unknown", EgressSites.statusWord(EgressSites.Status.UNKNOWN))
    }

    @Test
    fun blockedAndWouldBeBlockedComeFirstThenTheMostRecent() {
        val sites = listOf(site("old.example.com", last = 1), site("new.example.com", last = 3), site("refused.example.com", last = 2, refused = 1, lastRefused = 2, why = "unlisted"))
        assertEquals(listOf("refused.example.com", "new.example.com", "old.example.com"), EgressSites.ordered("allowlist", sites).map { it.host })
    }

    @Test
    fun aRowSaysItsStatusHowOftenAndPlainHttpAndATitleItsUnusualPort() {
        val ago = { _: Long -> "a while ago" }
        assertEquals("Blocked · 2 times · a while ago", EgressSites.rowLine("allowlist", site(refused = 2, lastRefused = t, why = "unlisted"), ago))
        assertEquals("Allowed · 1 time · a while ago", EgressSites.rowLine("allowlist", site(n = 1), ago))
        assertEquals("Would be blocked · plain HTTP · 3 times · a while ago", EgressSites.rowLine("observe", site(port = 80, kind = "http", would = "unlisted"), ago))
        assertEquals("plain HTTP · 3 times · a while ago", EgressSites.rowRest("observe", site(port = 80, kind = "http", would = "unlisted"), ago))
        assertEquals("example.com", EgressSites.siteTitle(site(port = 443)))
        assertEquals("example.com:8443", EgressSites.siteTitle(site(port = 8443)))
        assertEquals("example.com", EgressSites.siteTitle(site(port = 80, kind = "http")))
        assertEquals("example.com:443", EgressSites.siteTitle(site(port = 443, kind = "http")))
    }

    @Test
    fun theMachinesRowAndTheListSayUnknownNotRecordedNoneYetOrACountNeverZeroForNotKnown() {
        assertEquals("Unknown", EgressSites.machineRow("allowlist", null))
        assertEquals("ops-box has not said which sites its sessions reached. Update fleetwright on it.", EgressSites.header("ops-box", "allowlist", null))
        val off = seen("""{"host":"a.example.com","port":443,"kind":"connect","last":$t}""", recording = "false")
        assertEquals("Not recorded", EgressSites.machineRow("allowlist", off))
        assertEquals("ops-box is not recording sites: it could not build the part that records them. Whoever runs it can see why in its log.", EgressSites.header("ops-box", "allowlist", off))
        val none = EgressSeen(recording = true)
        assertEquals("None yet", EgressSites.machineRow("allowlist", none))
        assertEquals("No session of yours on ops-box has asked for a site yet.", EgressSites.header("ops-box", "allowlist", none))
        assertEquals("No session on ops-box has asked for a site yet.", EgressSites.header("ops-box", "allowlist", none, administers = true))
        val two = EgressSeen(true, null, listOf(EgressSeen.Person(owner = "box", sites = listOf(site("a.example.com"), site("b.example.com", refused = 1, lastRefused = t, why = "unlisted")))))
        assertEquals("2 sites · 1 blocked", EgressSites.machineRow("allowlist", two))
        assertEquals("ops-box blocked 1 of the 2 sites its sessions asked for.", EgressSites.header("ops-box", "allowlist", two))
        val watched = EgressSeen(true, null, listOf(EgressSeen.Person(owner = "box", sites = listOf(site("a.example.com"), site("b.example.com", would = "unlisted")))))
        assertEquals("2 sites · 1 would be blocked", EgressSites.machineRow("observe", watched))
        assertEquals("Nothing is blocked on ops-box yet. A limit would block 1 of the 2 sites its sessions asked for.", EgressSites.header("ops-box", "observe", watched))
        val fine = EgressSeen(true, null, listOf(EgressSeen.Person(owner = "box", sites = listOf(site("a.example.com")))))
        assertEquals("1 site", EgressSites.machineRow("allowlist", fine))
        assertEquals("ops-box let through every site its sessions asked for.", EgressSites.header("ops-box", "allowlist", fine))
        assertEquals("Nothing is blocked on ops-box yet, and a limit would block none of the sites its sessions asked for.", EgressSites.header("ops-box", "observe", fine))
        assertEquals(listOf(true, true, false, false, false), listOf("allowlist", "observe", "open", "none", null).map(EgressSites::offered))
    }

    @Test
    fun groupsAreNamedForWhoseSessionsTheyAre() {
        assertEquals("Your sessions", EgressSites.groupTitle(EgressSeen.Person(owner = "person.0123456789abcdef", you = true)))
        assertEquals("ana@example.com’s sessions", EgressSites.groupTitle(EgressSeen.Person(owner = "person.0123456789abcdef", who = "ana@example.com", you = false)))
        assertEquals("Started on the machine itself", EgressSites.groupTitle(EgressSeen.Person(owner = "box", you = false)))
        assertEquals("Someone else’s sessions", EgressSites.groupTitle(EgressSeen.Person(owner = "person.0123456789abcdef", you = false)))
    }

    @Test
    fun aSessionsLineCountsItsOwnSitesOnlyWhereTheMachineRecordsAndThePersonIsThere() {
        val s = seen("""{"host":"a.example.com","port":443,"kind":"connect","last":$t,"sessions":["api"]},{"host":"b.example.com","port":443,"kind":"connect","last":$t,"lastRefused":$t,"why":"unlisted","sessions":["api"]},{"host":"c.example.com","port":443,"kind":"connect","last":$t,"sessions":["web"]}""")
        assertEquals("Sites reached: 2 · 1 blocked", EgressSites.sessionLine("allowlist", s, "api"))
        assertEquals("Sites reached: 1", EgressSites.sessionLine("allowlist", s, "web"))
        assertEquals("the person's own entry is there, so none is an answer", "Sites reached: 0", EgressSites.sessionLine("allowlist", s, "new"))
        assertNull(EgressSites.sessionLine("allowlist", null, "api"))
        assertNull(EgressSites.sessionLine("allowlist", seen("", recording = "false"), "api"))
        assertNull("nothing of this person's to count from", EgressSites.sessionLine("allowlist", seen("", you = false), "api"))
        val watched = seen("""{"host":"a.example.com","port":443,"kind":"connect","last":$t,"would":"unlisted","sessions":["api"]}""")
        assertEquals("Sites reached: 1 · 1 would be blocked", EgressSites.sessionLine("observe", watched, "api"))
    }

    @Test
    fun theSitePageSaysHowToAllowOnlyASiteNoListAllows() {
        assertTrue(EgressSites.unlisted("allowlist", site(refused = 1, lastRefused = t, why = "unlisted")))
        assertTrue(EgressSites.unlisted("observe", site(would = "unlisted")))
        assertFalse(EgressSites.unlisted("allowlist", site(allowedBy = "default")))
        assertFalse(EgressSites.unlisted("allowlist", site(refused = 1, lastRefused = t, why = "loopback")))
        assertEquals("On the machine, add pypi.org to FLEETWRIGHT_SANDBOX_EGRESS_ALLOW in /etc/fleetwright.env and restart fleetwright.", EgressSites.allowOnMachine("pypi.org"))
        assertEquals("On the machine, add deb.debian.org to FLEETWRIGHT_SANDBOX_EGRESS_ALLOW_HTTP in /etc/fleetwright.env and restart fleetwright.", EgressSites.allowPlainOnMachine("deb.debian.org"))
    }

    // ── Allowing a site from the phone (protocol 31) ─────────────────────────

    private val allowedJson = """{"machine":{"https":["pypi.org"],"http":[]},"people":[{"owner":"person.0123456789abcdef","you":true,"https":["mine.example.com"],"http":[]}]}"""

    private fun machine(speaks: Int? = 31, allowed: String? = allowedJson, runs: Boolean = false) =
        EgressAllow.Machine(speaks, allowed?.let { EgressAllowed.parse(JSONObject(it)) }, runs)

    @Test
    fun whatAPhoneAllowedIsReadAsFarAsItCanBe() {
        val a = EgressAllowed.parse(JSONObject("""{"machine":{"https":["pypi.org",7,"x.example.com"],"http":"no"},"people":[{"owner":"person.0123456789abcdef","who":"eli@example.com","you":false,"https":["a.example.com"],"http":[],"more":2},"not a person"]}"""))
        assertEquals(listOf("pypi.org", "x.example.com"), a.machine?.https)
        assertEquals(emptyList<String>(), a.machine?.http)
        assertEquals(listOf("eli@example.com"), a.people.map { it.who })
        assertEquals(2, a.people.first().more)
        // Not shown to this person: the machine's list is null, never empty.
        assertNull(EgressAllowed.parse(JSONObject("""{"machine":null,"people":[]}""")).machine)
    }

    @Test
    fun allowIsOfferedOnlyWhereTheMachineWouldTakeItAndForWhomThePersonMay() {
        val refusedHere = site("new.example.com", refused = 1, lastRefused = t, why = "unlisted")
        assertEquals(listOf(EgressAllow.Scope.ME), EgressAllow.scopes("allowlist", machine(), refusedHere, yours = true))
        assertEquals(listOf(EgressAllow.Scope.ME, EgressAllow.Scope.MACHINE), EgressAllow.scopes("allowlist", machine(runs = true), refusedHere, yours = true))
        assertEquals(listOf(EgressAllow.Scope.MACHINE), EgressAllow.scopes("allowlist", machine(runs = true), refusedHere, yours = false))
        assertEquals(listOf(EgressAllow.Scope.ME), EgressAllow.scopes("observe", machine(), site("new.example.com", would = "unlisted"), yours = true))
        for ((m, mode) in listOf(machine(speaks = 30) to "allowlist", machine(speaks = null) to "allowlist", machine(allowed = null) to "allowlist", machine() to "open")) {
            assertEquals("$mode ${m.speaks}", emptyList<EgressAllow.Scope>(), EgressAllow.scopes(mode, m, refusedHere, yours = true))
        }
        for (s in listOf(
            site("93.184.215.14", refused = 1, lastRefused = t, why = "ip-literal"),
            site("x.example.com", port = 8443, refused = 1, lastRefused = t, why = "port"),
            site("x.example.com", refused = 1, lastRefused = t, why = "loopback"),
            site("x.example.com", allowedBy = "default"),
        )) {
            assertEquals(s.host, emptyList<EgressAllow.Scope>(), EgressAllow.scopes("allowlist", machine(runs = true), s, yours = true))
        }
        assertEquals(listOf(EgressAllow.Scope.MACHINE), EgressAllow.scopes("allowlist", machine(runs = true), site("mine.example.com", refused = 1, lastRefused = t, why = "unlisted"), yours = true))
        assertEquals(listOf(EgressAllow.Scope.ME), EgressAllow.scopes("allowlist", machine(allowed = """{"machine":null,"people":[]}""", runs = true), refusedHere, yours = true))
    }

    @Test
    fun stopAllowingIsOfferedForWhatAPhoneAllowedAndIsThePersonsToTakeOff() {
        assertEquals(EgressAllow.Scope.ME, EgressAllow.removable("allowlist", machine(), site(allowedBy = "me"), yours = true))
        assertNull(EgressAllow.removable("allowlist", machine(runs = true), site(allowedBy = "me"), yours = false))
        assertNull(EgressAllow.removable("allowlist", machine(), site(allowedBy = "machine"), yours = true))
        assertEquals(EgressAllow.Scope.MACHINE, EgressAllow.removable("allowlist", machine(runs = true), site(allowedBy = "machine"), yours = true))
        assertNull(EgressAllow.removable("allowlist", machine(runs = true), site(allowedBy = "env"), yours = true))
        assertEquals("Allowed from a phone for everyone on this machine.", EgressAllow.reason(site(allowedBy = "machine"), yours = false))
        assertEquals("Allowed from a phone for your sessions here.", EgressAllow.reason(site(allowedBy = "me"), yours = true))
        assertEquals("Allowed from a phone for this person’s sessions here.", EgressAllow.reason(site(allowedBy = "me"), yours = false))
    }

    // The machine's own network (protocol 33)

    @Test
    fun theMachinesOwnNetworkIsShownOnlyWhereTheMachineSaysAndItsSessionsGoThroughAProxy() {
        assertTrue(EgressLan.shownOn("allowlist", false))
        assertTrue(EgressLan.shownOn("observe", true))
        assertFalse(EgressLan.shownOn("allowlist", null))
        assertFalse("nothing keeps an open machine's sessions off anything", EgressLan.shownOn("open", false))
        assertEquals("Sessions here are refused the network this machine is on: its LAN, Tailscale and other private addresses, even for a site allowed by name.", EgressLan.says(false))
        assertEquals("On", EgressLan.value(true))
    }

    @Test
    fun aSiteRefusedForTheMachinesOwnNetworkSaysSoAndIsNeverOfferedAllow() {
        val lan = site("nas.example.com", refused = 2, lastRefused = t, why = "lan", allowedBy = "me")
        assertEquals(EgressSites.Status.BLOCKED, EgressSites.status("allowlist", lan))
        assertEquals("Its name leads to an address on this machine’s own network, which sessions here are refused unless whoever runs the machine lets them reach it.", EgressSites.reason("allowlist", lan))
        assertEquals("on this machine’s own network · 2 times · then", EgressSites.rowRest("allowlist", lan) { "then" })
        assertEquals("Blocked · on this machine’s own network · 2 times · then", EgressSites.rowLine("allowlist", lan) { "then" })
        assertEquals(emptyList<EgressAllow.Scope>(), EgressAllow.scopes("allowlist", machine(speaks = 33, runs = true), lan, yours = true))
        assertFalse(EgressSites.rowLine("allowlist", site("x.example.com", refused = 1, lastRefused = t, why = "unlisted")) { "then" }.contains("own network"))
    }

    @Test
    fun theListOfWhatAPhoneAllowedSaysForWhomAndOffersStopOnlyWhereThePersonMay() {
        val allowed = EgressAllowed.parse(JSONObject("""{"machine":{"https":["pypi.org"],"http":["deb.debian.org"]},"people":[{"owner":"person.1","who":"sam@example.com","https":["sam.example.com"],"http":[]},{"owner":"person.2","you":true,"https":["mine.example.com"],"http":[]}]}"""))
        val rows = EgressAllow.rows(allowed)
        assertEquals(listOf("pypi.org", "deb.debian.org", "mine.example.com", "sam.example.com"), rows.map { it.site })
        assertEquals(listOf("For everyone", "For everyone · plain HTTP", "For your sessions", "For sam@example.com’s sessions"), rows.map { it.line })
        val runs = EgressAllow.Machine(31, allowed, runs = true)
        val member = EgressAllow.Machine(31, allowed, runs = false)
        assertEquals(listOf(true, true, true, false), rows.map { EgressAllow.mayStop(it, runs) })
        assertEquals(listOf(false, false, true, false), rows.map { EgressAllow.mayStop(it, member) })
    }
}
