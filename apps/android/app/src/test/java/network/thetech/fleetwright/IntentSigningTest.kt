package network.thetech.fleetwright

import java.math.BigInteger
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * DeviceSigning.kt against the bytes a box checks.
 *
 * test/fixtures/parity/intent-signing.json holds intents and the signing input
 * src/fleet/protocol/intent-signature.js builds for each;
 * test/intent-signing-parity.test.js keeps the file what that function makes.
 * Here the phone builds the same strings from the same intents, which is the
 * only way to know a box will take what this phone signs: its cases are where a
 * JSON encoder that is not JavaScript's writes different bytes.
 * IntentSigningTests.swift does the same on iOS.
 */
class IntentSigningTest {

    private val fixture: JSONObject by lazy {
        val stream = javaClass.classLoader!!.getResourceAsStream("parity/intent-signing.json")
            ?: error("parity/intent-signing.json is not on the test classpath")
        JSONObject(stream.bufferedReader().use { it.readText() })
    }

    @Test
    fun buildsTheBytesTheBoxChecks() {
        val cases = fixture.getJSONArray("cases")
        assertTrue("the fixture lost its cases", cases.length() >= 8)
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val intent = c.getJSONObject("intent")
            val p = intent.getJSONObject("params")
            val made = IntentSigning.input(
                actor = intent.getString("actor"),
                id = intent.getString("id"),
                issuedAt = intent.getLong("issuedAt"),
                params = p.keys().asSequence().associateWith { p.get(it) },
                verb = intent.getString("verb"),
                host = c.getString("host"),
            )
            assertEquals(c.getString("why"), c.getString("input"), made)
        }
    }

    /**
     * A delegation's bytes, the same way: the grant as the fixture holds it,
     * built into the string intent-signature.js `delegationSigningInput`
     * makes, which is what a box checks the delegation against.
     */
    @Test
    fun buildsTheDelegationBytesTheBoxChecks() {
        val delegations = fixture.getJSONArray("delegations")
        assertTrue("the fixture lost its delegations", delegations.length() >= 4)
        for (i in 0 until delegations.length()) {
            val d = delegations.getJSONObject(i)
            val grant = d.getJSONObject("grant")
            val made = IntentSigning.delegationInput(grant.keys().asSequence().associateWith { grant.get(it) })
            assertEquals(d.getString("why"), d.getString("input"), made)
        }
    }

    /**
     * test/fixtures/parity/intent-signing-fleet.json: the same intents and
     * delegations signed with the fleet's id (protocol 27, v2) and without it
     * (v1), as intent-signature.js makes both. test/intent-signing-fleet.test.js
     * keeps the file what that function makes; the host builds against it
     * too, so a byte apart here is a signature a box at 27 refuses.
     */
    private val fleetFixture: JSONObject by lazy {
        val stream = javaClass.classLoader!!.getResourceAsStream("parity/intent-signing-fleet.json")
            ?: error("parity/intent-signing-fleet.json is not on the test classpath")
        JSONObject(stream.bufferedReader().use { it.readText() })
    }

    @Test
    fun signsAnIntentForTheFleetInTheBytesABoxAt27Checks() {
        val cases = fleetFixture.getJSONArray("cases")
        assertTrue("the fixture lost its cases", cases.length() >= 4)
        for (i in 0 until cases.length()) {
            val c = cases.getJSONObject(i)
            val intent = c.getJSONObject("intent")
            val p = intent.getJSONObject("params")
            fun made(fleet: String?) = IntentSigning.input(
                actor = intent.getString("actor"),
                id = intent.getString("id"),
                issuedAt = intent.getLong("issuedAt"),
                params = p.keys().asSequence().associateWith { p.get(it) },
                verb = intent.getString("verb"),
                host = c.getString("host"),
                fleet = fleet,
            )
            assertEquals(c.getString("why"), c.getString("v2"), made(c.getString("fleet")))
            // Without the fleet the bytes are v1's to the byte, which every box takes.
            assertEquals(c.getString("why"), c.getString("v1"), made(null))
        }
    }

    @Test
    fun signsADelegationForTheFleetInTheBytesABoxAt27Checks() {
        val delegations = fleetFixture.getJSONArray("delegations")
        assertTrue("the fixture lost its delegations", delegations.length() >= 2)
        for (i in 0 until delegations.length()) {
            val d = delegations.getJSONObject(i)
            val grant = d.getJSONObject("grant").let { g -> g.keys().asSequence().associateWith { g.get(it) } }
            assertEquals(d.getString("why"), d.getString("v1"), IntentSigning.delegationInput(grant))
            assertEquals(d.getString("why"), d.getString("v2"), IntentSigning.delegationInput(grant + ("fleet" to d.getString("fleet"))))
        }
    }

    /** Two fleets' boxes of the same name are two sets of bytes, so a signature made for one holds at neither the other nor a v1 check. */
    @Test
    fun theSameIntentInTwoFleetsIsTwoSetsOfBytes() {
        val fleets = fleetFixture.getJSONObject("fleets")
        val a = fleets.getString("a")
        val b = fleets.getString("b")
        val one = IntentSigning.input("nina@example.test", "app-1", 1, emptyMap(), "stop", "pi", a)
        val other = IntentSigning.input("nina@example.test", "app-1", 1, emptyMap(), "stop", "pi", b)
        val none = IntentSigning.input("nina@example.test", "app-1", 1, emptyMap(), "stop", "pi")
        assertNotEquals(one, other)
        assertNotEquals(one, none)
        assertTrue(SigningFleet.isFleetId(a))
        assertTrue(SigningFleet.isFleetId(b))
    }

    /**
     * WHEN THE PHONE SIGNS FOR THE FLEET (SigningFleet): only with an id the
     * fleet gave, and only where every box the signature can reach checks
     * v2. Each line here is a way of getting that wrong: an id made up or
     * mangled, a box that has not said what it speaks taken as new, an empty
     * list taken as "all of them are new", one older box among many.
     */
    @Test
    fun signsForTheFleetOnlyWhereEveryBoxItCanReachChecksIt() {
        val fleet = "k3v9q2m7x4t8w1p6r5zc"
        assertEquals(fleet, SigningFleet.choose(fleet, listOf(27)))
        assertEquals(fleet, SigningFleet.choose(fleet, listOf(27, 28, 30)))
        assertNull("a box below 27 rebuilds the bytes without the fleet", SigningFleet.choose(fleet, listOf(26)))
        assertNull("a grant to * can land on the older box", SigningFleet.choose(fleet, listOf(27, 26)))
        assertNull("a box that has not said is not a box at 27", SigningFleet.choose(fleet, listOf(null)))
        assertNull("no boxes is no answer", SigningFleet.choose(fleet, emptyList()))
        assertNull("no fleet, no v2: C-5", SigningFleet.choose(null, listOf(27)))
        assertNull(SigningFleet.choose("", listOf(27)))
        assertNull("a slug is not a fleet id", SigningFleet.choose("bbb", listOf(27)))
        assertNull("an id is lower case", SigningFleet.choose("K3V9Q2M7X4T8W1P6R5ZC", listOf(27)))
        assertNull(SigningFleet.choose(fleet + "x", listOf(27)))
    }

    /**
     * The boxes a signature can reach, from what the fleet last listed: `*`
     * is every one, a name is that one, and a name the list does not hold is
     * a box that has not said.
     */
    @Test
    fun readsWhatTheBoxesItCanReachSpeak() {
        val here = "https://signing-fleet.test"
        assertEquals("nothing listed yet is no answer", emptyList<Int?>(), SigningFleet.speaks(listOf("*"), here))
        SigningFleet.heardBoxes(here, mapOf("pi" to 27, "mac" to 26, "new" to null))
        assertEquals(listOf<Int?>(27), SigningFleet.speaks(listOf("pi"), here))
        assertEquals(listOf<Int?>(null), SigningFleet.speaks(listOf("gone"), here))
        assertEquals(listOf(null, 26, 27), SigningFleet.speaks(listOf("*"), here).sortedBy { it ?: -1 })
        SigningFleet.heardFleet(here, "not an id")
        assertTrue(SigningFleet.knowsFleet(here))
        assertNull("a malformed id is kept as none", SigningFleet.fleet(here))
        SigningFleet.heardFleet(here, "k3v9q2m7x4t8w1p6r5zc")
        assertEquals("k3v9q2m7x4t8w1p6r5zc", SigningFleet.fleet(here))
    }

    /**
     * A LIST OF ANY AGE IS NOT AN ANSWER. Read eleven minutes ago, it may not
     * hold a box added or updated since, so nothing is signed for the fleet
     * on it: it was used whenever reading the list again failed.
     */
    @Test
    fun anOldListOfBoxesIsNoAnswer() {
        val here = "https://signing-fleet-old.test"
        SigningFleet.heardBoxes(here, mapOf("pi" to 27), System.currentTimeMillis() - SigningFleet.FRESH_FOR_MS - 60_000L)
        assertFalse(SigningFleet.knowsBoxes(here))
        assertEquals("a list older than ten minutes was read as current", emptyList<Int?>(), SigningFleet.speaks(listOf("*"), here))
        assertNull(SigningFleet.choose("k3v9q2m7x4t8w1p6r5zc", SigningFleet.speaks(listOf("pi"), here)))
        assertEquals(
            "a grant to every box on an old list is made both ways",
            listOf<String?>("k3v9q2m7x4t8w1p6r5zc", null),
            SigningFleet.forms("k3v9q2m7x4t8w1p6r5zc", SigningFleet.speaks(listOf("*"), here)),
        )
        SigningFleet.heardBoxes(here, mapOf("pi" to 27))
        assertEquals(listOf<Int?>(27), SigningFleet.speaks(listOf("pi"), here))
    }

    /**
     * A GRANT TO EVERY BOX, MADE EACH WAY THE BOXES NEED: with the fleet, for
     * the boxes at 27 that check it, and without, for the ones below, while
     * both are in the fleet. Made only without, it was refused by every box
     * pinned to the fleet. The same lines on iOS.
     */
    @Test
    fun aGrantToEveryBoxIsMadeEachWayTheBoxesNeed() {
        val fleet = "k3v9q2m7x4t8w1p6r5zc"
        assertEquals(listOf<String?>(fleet), SigningFleet.forms(fleet, listOf(27, 28)))
        assertEquals(listOf<String?>(fleet, null), SigningFleet.forms(fleet, listOf(27, 26)))
        assertEquals("a box that has not said may be older", listOf<String?>(fleet, null), SigningFleet.forms(fleet, listOf(27, null)))
        assertEquals(listOf<String?>(fleet, null), SigningFleet.forms(fleet, listOf(26)))
        // Not knowing the boxes: none listed yet, or /api/hosts not answering.
        // Made v1 alone, a month's grant was refused by every pinned box.
        assertEquals("no answer about the boxes is both ways", listOf<String?>(fleet, null), SigningFleet.forms(fleet, emptyList()))
        assertEquals("no fleet, no v2: C-5", listOf<String?>(null), SigningFleet.forms(null, listOf(27)))
        assertEquals(listOf<String?>(null), SigningFleet.forms("bbb", listOf(27)))
    }

    /**
     * A GRANT THAT STANDS ON ITS OWN IS KEPT BEFORE THE OTHER WAY OF IT
     * (keepAskedFirst, for Allow for a day or a week and machines kept ready).
     * With room for one more, the one made without the fleet was kept first
     * and the one asked for refused as too many. The same lines on iOS.
     */
    @Test
    fun aGrantAskedForIsKeptBeforeTheOtherWayAndStandsWithoutIt() {
        val asked = JSONObject().put("grant", JSONObject().put("id", "mcp-grant-v2").put("fleet", "k3v9q2m7x4t8w1p6r5zc"))
        val other = JSONObject().put("grant", JSONObject().put("id", "mcp-grant-v1"))
        val full = JSONObject().put("ok", false).put("text", "You keep 8 delegations already. Revoke one you no longer need first.")

        // Room for one: the fleet keeps the first it is sent and refuses the rest.
        val sent = mutableListOf<String>()
        val said = keepAskedFirst(listOf(asked), listOf(other)) {
            sent.add(it.getJSONObject("grant").getString("id"))
            if (sent.size == 1) JSONObject().put("ok", true).put("text", "Kept.") else full
        }
        assertEquals("the other way was kept ahead of the one asked for", listOf("mcp-grant-v2", "mcp-grant-v1"), sent)
        assertEquals("the one asked for was refused for the room the other took", true, said?.optBoolean("ok"))

        // No room at all: the refusal is the answer, and nothing is kept beside it.
        sent.clear()
        val refused = keepAskedFirst(listOf(asked), listOf(other)) {
            sent.add(it.getJSONObject("grant").getString("id"))
            full
        }
        assertEquals(listOf("mcp-grant-v2"), sent)
        assertEquals(full.getString("text"), refused?.optString("text"))
    }

    /**
     * A GRANT MADE BOTH WAYS IS ONE ROW, and revoking it revokes both forms
     * at the minter. The fleet lists the form made for the fleet with the
     * other beside it as `twin`; revoked by the row's id alone, the other
     * form stayed good at every box for a coordinator that kept carrying it.
     * IntentSigningTests.swift asks the same of iOS.
     */
    @Test
    fun aGrantMadeBothWaysIsRevokedAtTheMinterInBothForms() {
        val row = JSONObject(
            """{"id":"made-for-the-fleet","verbs":["provision"],"hosts":["*"],"issuedAt":1000,"expires":2000,""" +
                """"fleet":"k3v9q2m7x4t8w1p6r5zc","twin":{"id":"made-without-it","expires":2400}}""",
        )
        assertEquals(
            listOf(Fleet.Delegation.Form("made-for-the-fleet", 2000), Fleet.Delegation.Form("made-without-it", 2400)),
            parseDelegation(row).forms,
        )
        // Made one way, or listed by a fleet from before the field: the one.
        row.remove("twin")
        assertEquals(listOf(Fleet.Delegation.Form("made-for-the-fleet", 2000)), parseDelegation(row).forms)
        // A `twin` in another shape is left out and the row kept, as iOS reads it.
        for (odd in listOf("\"made-without-it\"", "{\"id\":7,\"expires\":2400}", "{\"id\":\"made-without-it\"}", "{\"id\":\"\",\"expires\":2400}")) {
            val read = parseDelegation(JSONObject(row.toString().dropLast(1) + ",\"twin\":" + odd + "}"))
            assertEquals(odd, listOf(Fleet.Delegation.Form("made-for-the-fleet", 2000)), read.forms)
        }
    }

    /**
     * THE LIST AND A WITHDRAWAL ASK IN PAIRS (`?pairs=1`), because this phone
     * revokes both forms at the minter: without it the fleet lists each form
     * as a row and withdraws only the one named, which is right only for an
     * app that revokes one id at a time. IntentSigningTests.swift asks the
     * same of iOS.
     */
    @Test
    fun listsAndWithdrawsDelegationsInPairs() {
        assertEquals("/api/delegations?pairs=1", delegationPath())
        assertEquals("/api/delegations/grant%201%2Fa?pairs=1", delegationPath("grant 1/a"))
    }

    @Test
    fun namesItsKeyAsTheMinterFilesIt() {
        val key = fixture.getJSONObject("key")
        val jwk = key.getJSONObject("jwk")
        assertEquals(key.getString("kid"), IntentSigning.kid(jwk.getString("x"), jwk.getString("y")))
    }

    /**
     * The signature is r || s in base64url, the form crypto.js `verify` takes,
     * and it verifies under the key's own public half. java.security signs in
     * DER, and a DER signature would be refused by every box.
     */
    @Test
    fun signsInTheFormABoxVerifies() {
        val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        val pub = pair.public as ECPublicKey
        val key = DeviceKey.of(pair.private, pub, hardware = false)
        val message = IntentSigning.input("nina@example.test", "app-0001", 1, mapOf("name" to "build"), "start", "ops-box")
        val sig = key.sign(message)
        assertEquals(86, sig.length)
        assertTrue(sig.all { it.isLetterOrDigit() || it == '-' || it == '_' })
        val raw = java.util.Base64.getUrlDecoder().decode(sig)
        assertTrue(verify(pub, raw, message))
        assertFalse(verify(pub, raw, "$message "))
        // And the JWK it lists is that key's, as 32-byte coordinates.
        assertEquals(pub.w.affineX, BigInteger(1, java.util.Base64.getUrlDecoder().decode(key.x)))
        assertEquals(pub.w.affineY, BigInteger(1, java.util.Base64.getUrlDecoder().decode(key.y)))
        assertEquals(32, java.util.Base64.getUrlDecoder().decode(key.x).size)
    }

    /** A DER signature whose r or s has its top bit set carries a leading zero, which r || s must not. */
    @Test
    fun turnsEveryShapeOfDerIntoSixtyFourBytes() {
        val pair = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        repeat(64) { n ->
            val der = Signature.getInstance("SHA256withECDSA").run {
                initSign(pair.private)
                update("message $n".toByteArray())
                sign()
            }
            val raw = IntentSigning.derToRaw(der)
            assertEquals(64, raw.size)
            assertTrue(verify(pair.public as ECPublicKey, raw, "message $n"))
        }
    }

    /** r || s back to DER, to check it with java.security. */
    private fun verify(pub: ECPublicKey, raw: ByteArray, message: String): Boolean {
        fun integer(half: ByteArray): ByteArray {
            val v = BigInteger(1, half).toByteArray()
            return byteArrayOf(0x02, v.size.toByte()) + v
        }
        val body = integer(raw.copyOfRange(0, 32)) + integer(raw.copyOfRange(32, 64))
        val der = byteArrayOf(0x30, body.size.toByte()) + body
        return Signature.getInstance("SHA256withECDSA").run {
            initVerify(pub)
            update(message.toByteArray(Charsets.UTF_8))
            verify(der)
        }
    }
}
