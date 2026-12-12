package network.thetech.fleetwright

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * [Moving.verified] against test/fixtures/parity/relocate-move.json: one move
 * as the minter signs it, which src/fleet/protocol/relocate.js checks on a box
 * and MoveVerifyTests.swift checks on iOS. A phone follows its fleet to a new
 * address only when this says yes, so the cases are the ways a phone could be
 * sent somewhere it should not go. And [Moving.loaded], which decides what an
 * admin is shown of what still uses the old address.
 */
class MoveVerifyTest {

    private val fixture: JSONObject by lazy {
        val stream = javaClass.classLoader!!.getResourceAsStream("parity/relocate-move.json")
            ?: error("parity/relocate-move.json is not on the test classpath")
        JSONObject(stream.bufferedReader().use { it.readText() })
    }

    private val move get() = fixture.getJSONObject("move")
    private val minter get() = fixture.getJSONObject("minterKey")
    private val signature get() = fixture.getString("signature")
    private val now get() = fixture.getLong("now")

    @Test
    fun buildsTheBytesTheMinterSigned() {
        assertEquals(fixture.getString("signingInput"), IntentSigning.signingInput("relocate", move))
    }

    @Test
    fun followsTheMoveTheMinterSigned() {
        val m = move
        assertEquals(m.getString("to"), Moving.verified(m, signature, m.getString("from"), m.getString("fleet"), minter, minter, now))
    }

    /**
     * Every field the minter signed, changed by one value: the old address and
     * the fleet are made to agree with the change, so what refuses it is the
     * signature and nothing before it.
     */
    @Test
    fun refusesAMoveChangedAfterSigning() {
        val changed = fixture.getJSONArray("changed")
        assertTrue("the fixture lost its changes", changed.length() >= 4)
        for (i in 0 until changed.length()) {
            val c = changed.getJSONObject(i)
            val m = JSONObject(move.toString()).put(c.getString("field"), c.get("value"))
            assertNull(c.getString("why"), Moving.verified(m, signature, m.getString("from"), m.getString("fleet"), minter, minter, now))
        }
    }

    @Test
    fun refusesWhenTheNewAddressServesAnotherMinter() {
        val m = move
        assertNull(Moving.verified(m, signature, m.getString("from"), m.getString("fleet"), minter, fixture.getJSONObject("otherKey"), now))
    }

    @Test
    fun refusesAMoveForAnotherAddressOrFleetOrTime() {
        val m = move
        val from = m.getString("from")
        val fleet = m.getString("fleet")
        assertNull("a phone somewhere else", Moving.verified(m, signature, "https://other.example", fleet, minter, minter, now))
        assertNull("a fleet that did not say its id", Moving.verified(m, signature, from, null, minter, minter, now))
        assertNull("outside the window", Moving.verified(m, signature, from, fleet, minter, minter, 0L))
        assertNull("no key served at the old address", Moving.verified(m, signature, from, fleet, null, minter, now))
    }

    @Test
    fun whatAnAdminIsShown() {
        assertEquals(Moving.Loaded.Hidden, Moving.loaded(404, "Not found"))
        assertEquals(Moving.Loaded.Hidden, Moving.loaded(403, """{"ok":false}"""))
        assertEquals(Moving.Loaded.Hidden, Moving.loaded(200, """{"ok":true,"moved":false}"""))
        assertEquals(Moving.Loaded.Failed(Moving.answered(502)), Moving.loaded(502, "<html>"))
        val got = Moving.loaded(
            200,
            """{"ok":true,"moved":true,"from":"https://fleet.thetech.network","to":"https://bbb.fltwrt.com","retiresAt":1806624000000,
               "hosts":[{"hostId":"old","protocol":27,"lastLegacyAt":null,"canMove":false,"handEdit":"sudo fleetwright-sidecar relocate"},
                        {"hostId":"new","protocol":28,"lastLegacyAt":1799582400000,"canMove":true,"handEdit":null}],
               "devices":[{"id":"d1","name":"Pixel","email":null,"lastLegacyAt":null}],"mcp":[]}""",
        )
        assertTrue(got is Moving.Loaded.Moved)
        val reply = (got as Moving.Loaded.Moved).reply
        assertEquals(listOf(false, true), reply.hosts.map { it.canMove })
        assertEquals(listOf(27, 28), reply.hosts.map { it.protocol })
        assertEquals("sudo fleetwright-sidecar relocate", reply.hosts[0].handEdit)
        assertNull(reply.hosts[0].lastLegacyAt)
        assertNull(reply.devices[0].email)
        assertEquals("1 April 2027", Moving.day(1806537600000))
    }
}
