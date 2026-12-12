package network.thetech.fleetwright

import java.security.KeyPairGenerator
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * [OperatorAccess] against test/fixtures/parity/operator-grant.json: one grant
 * as an admin's phone signs it, which src/fleet/protocol/operator-grant.js
 * checks on the coordinator and OperatorGrantTests.swift checks on iOS. The
 * coordinator keeps the signature as evidence of who let the operator in, so
 * the bytes have to be the ones it checks, and a grant changed after signing
 * has to stop holding. And [OperatorAccess.read], which decides that a state
 * this phone could not read is unknown and never off.
 */
class OperatorGrantTest {

    private val fixture: JSONObject by lazy {
        val stream = javaClass.classLoader!!.getResourceAsStream("parity/operator-grant.json")
            ?: error("parity/operator-grant.json is not on the test classpath")
        JSONObject(stream.bufferedReader().use { it.readText() })
    }

    private val grant get() = fixture.getJSONObject("grant")
    private val device get() = fixture.getJSONObject("deviceKey")
    private val signature get() = fixture.getString("signature")

    private fun holds(g: JSONObject, sig: String, key: JSONObject): Boolean =
        XoSetup.verifyKeySig(key, sig, OperatorAccess.grantInput(g).toByteArray(Charsets.UTF_8))

    @Test
    fun buildsTheBytesTheCoordinatorChecks() {
        assertEquals(fixture.getString("signingInput"), OperatorAccess.grantInput(grant))
    }

    /** The grant this phone makes from the same fields is the fixture's, byte for byte. */
    @Test
    fun makesTheGrantInItsShape() {
        val want = grant
        val from = want.getLong("from")
        val made = OperatorAccess.grant(
            want.getString("fleet"), want.getString("level"), want.getLong("until") - from, " Eli@Example.com ", from, want.getString("nonce"),
        )
        assertEquals(fixture.getString("signingInput"), OperatorAccess.grantInput(made))
        assertEquals(listOf(3_600_000L, 86_400_000L, 604_800_000L), OperatorAccess.DURATIONS.map { it.ms })
        val nonce = OperatorAccess.nonce()
        assertTrue(nonce, Regex("^[A-Za-z0-9_-]{16,64}$").matches(nonce))
    }

    @Test
    fun theSignatureHoldsUnderTheDeviceKeyAndNoOther() {
        assertTrue(holds(grant, signature, device))
        assertFalse(holds(grant, signature, fixture.getJSONObject("otherKey")))
        assertEquals(fixture.getString("kid"), IntentSigning.kid(device.getString("x"), device.getString("y")))
    }

    /** Every field changed by one value: none of them holds under the original's signature. */
    @Test
    fun aGrantChangedAfterSigningDoesNotHold() {
        val changed = fixture.getJSONArray("changed")
        assertTrue("the fixture lost its changes", changed.length() >= 4)
        for (i in 0 until changed.length()) {
            val c = changed.getJSONObject(i)
            val g = JSONObject(grant.toString()).put(c.getString("field"), c.get("value"))
            assertFalse(c.getString("why"), holds(g, signature, device))
        }
    }

    /** What this phone sends: the grant, a signature that holds under the key sent beside it, and its id. */
    @Test
    fun signsWhatItSends() {
        val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        val key = DeviceKey.of(pair.private, pair.public as ECPublicKey, hardware = false)
        val g = OperatorAccess.grant("k3v9q2m7x4t8w1p6r5zc", "fix", 86_400_000L, "eli@example.com", System.currentTimeMillis(), OperatorAccess.nonce())
        val sent = OperatorAccess.signed(g, key)
        assertEquals(key.kid, sent.getString("kid"))
        assertTrue(holds(sent.getJSONObject("grant"), sent.getString("sig"), sent.getJSONObject("key")))
    }

    /** Off only from the coordinator's answer: a 404, a 500 and a reply that is not one are unknown. */
    @Test
    fun aStateItCouldNotReadIsUnknownNeverOff() {
        assertTrue(OperatorAccess.read(404, "Not found") is OperatorAccess.State.Unknown)
        assertTrue(OperatorAccess.read(500, """{"ok":false}""") is OperatorAccess.State.Unknown)
        assertTrue(OperatorAccess.read(200, "<html>") is OperatorAccess.State.Unknown)
        val off = OperatorAccess.read(200, """{"ok":true,"applies":true,"on":false}""")
        assertTrue(off is OperatorAccess.State.Known && !off.access.on && off.access.applies)
        val on = OperatorAccess.read(200, """{"ok":true,"applies":true,"on":true,"level":"look","until":1799586000000,"grantedBy":"eli@example.com"}""")
        assertTrue(on is OperatorAccess.State.Known && on.access.on && on.access.until == 1799586000000L)
        val none = OperatorAccess.read(200, """{"ok":true,"applies":false}""")
        assertTrue(none is OperatorAccess.State.Known && !none.access.applies)
    }

    /** The deletion day as the daily push writes it (lifecycle.js `dayOf`), in UTC. */
    @Test
    fun writesTheDeletionDayAsThePushDoes() {
        assertEquals("Fri 15 Jan 2027", FleetDeletion.day(1_799_971_200_000L))
    }
}
