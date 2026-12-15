package network.thetech.fleetwright

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyInfo
import android.security.keystore.KeyProperties
import java.math.BigInteger
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.ProviderException
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.Base64
import org.json.JSONArray
import org.json.JSONObject

/**
 * What this phone signs when it asks a box for something, so the box obeys the
 * person and not whoever relayed the request. DeviceSigning.swift is the same
 * on iOS. docs/signed-intents.md has the design; this is phase 2: the phone
 * signs, and boxes still only count what they find.
 *
 * WHERE THE BOX GETS THIS PHONE'S KEY. Not from the coordinator. The phone
 * lists its key with the fleet's minter, in a vault request sealed to the
 * minter and carrying this phone's GitHub sign-in (PhoneVault `devicekey`),
 * and boxes are given the list signed by the minter's own key, which they take
 * from the fleet's address and keep. So the phone signs only once the minter
 * has its key under the account it is signed in as: before that, a signature
 * would reach the box as a key it has never heard of.
 *
 * WHAT IS SIGNED: the verb, the parameters exactly as sent, the box it is for,
 * the person, the request's id and the time, in the bytes
 * src/fleet/protocol/intent-signature.js builds. Only an intent that names its
 * box is signed, because the signature is for one box; one the coordinator
 * places is sent unsigned, and so is one it changes on the way (it drops the
 * signature rather than send one that no longer holds).
 *
 * THE KEY is made in the Android Keystore, in StrongBox where the phone has
 * one, and cannot be read out of it. Signing asks for nothing: a prompt on
 * every tap is how a safety feature gets switched off.
 */
object IntentSigning {
    /**
     * The bytes signed for one intent to one box, as `intentSigningInput`.
     *
     * [fleet], WHEN GIVEN, IS IN THEM (protocol 27, v2): the id of the fleet
     * the box is in, which sorts between `actor` and `host`. Null or empty,
     * the key is left out and the bytes are v1's to the byte, which every box
     * takes. [SigningFleet] says which a signature is made with.
     */
    fun input(actor: String, id: String, issuedAt: Long, params: Map<String, Any?>, verb: String, host: String, fleet: String? = null): String {
        val signed = params.filterKeys { it !in fleetSetParams[verb].orEmpty() }
        val payload = mapOf("actor" to actor, "host" to host, "id" to id, "issuedAt" to issuedAt, "params" to signed, "verb" to verb)
        return signingInput("intent", if (fleet.isNullOrEmpty()) payload else payload + ("fleet" to fleet))
    }

    /**
     * THE PARAMETERS THE FLEET WRITES, by verb, which no signature covers
     * (`setBy: 'fleet'` in src/fleet/protocol/intents.js): `intentSigningInput`
     * leaves them out of the bytes, and so does this. A phone does not send
     * them, so its bytes were the same either way until one did, and then a
     * box would have called a genuine signature changed. The same list on iOS
     * (IntentSigning.fleetSetParams), and test/tenancy-android-in-apps.test.js
     * keeps this one the protocol's.
     */
    val fleetSetParams: Map<String, Set<String>> = mapOf(
        "start" to setOf("archive", "boxSecrets", "memberName", "memberRole", "memberBrief", "memberEngines", "treeDepth", "treeParent"),
        "resume" to setOf("boxSecrets"),
        "provision" to setOf("ticket", "repo"),
        "endrunner" to setOf("repo", "run"),
        "relocate" to setOf("move"),
        "lasting" to setOf("token"),
    )

    /**
     * The bytes signed for a delegation, as `delegationSigningInput`: the
     * grant, every field of it (`v`, `id`, `actor`, `verbs`, `hosts`, `match`,
     * `issuedAt`, `expires`, `members` when the grant names any, and `fleet`
     * when it was made for one, protocol 27). A key the grant does not carry
     * is not in the bytes, so a grant that names no member and no fleet signs
     * exactly what it signed before either could be named.
     */
    fun delegationInput(grant: Map<String, Any?>): String = signingInput("delegation", grant)

    /**
     * Verbs a box answers whoever asks, or takes from the fleet with nobody's
     * signature (`UNSIGNED_VERBS` and `COORDINATOR_UNSIGNED_VERBS` in
     * intent-signature.js): nothing to sign or delegate for these.
     */
    val unsignedVerbs = setOf("list", "status", "health", "updates", "profiles", "forgetperson", "vmlogin", "mint", "forgetfleet")

    /** `agent-fleet/v1/<context>\n<canonical JSON>`, as src/fleet/crypto.js `signingInput`. */
    fun signingInput(context: String, payload: Any?): String = "agent-fleet/v1/$context\n${canonical(payload)}"

    /**
     * JSON as JavaScript's `JSON.stringify` writes it, with every object's keys
     * sorted by UTF-16 code unit: crypto.js `canonical`. Not JSONObject, which
     * neither sorts keys nor escapes the way JavaScript does (it writes `\/`),
     * and a single byte of difference is a signature that does not hold.
     * test/fixtures/parity/intent-signing.json holds the cases where encoders
     * differ, and IntentSigningTest checks this against every one.
     */
    fun canonical(value: Any?): String = when (value) {
        null -> "null"
        JSONObject.NULL -> "null"
        is String -> quote(value)
        is Boolean -> value.toString()
        is Int, is Long, is Short, is Byte -> value.toString()
        is Number -> value.toDouble().let { d -> if (d % 1.0 == 0.0) d.toLong().toString() else d.toString() }
        is JSONObject -> canonical(value.keys().asSequence().associateWith { value.opt(it) })
        is JSONArray -> canonical((0 until value.length()).map { value.opt(it) })
        is Map<*, *> -> value.entries.associate { it.key.toString() to it.value }.let { m ->
            m.keys.sorted().joinToString(",", "{", "}") { k -> "${quote(k)}:${canonical(m[k])}" }
        }
        is List<*> -> value.joinToString(",", "[", "]") { canonical(it) }
        else -> "null"
    }

    /**
     * A string as `JSON.stringify` quotes it: a quote and a backslash escaped,
     * \b \f \n \r \t by name, every other control character as \u00XX in lower
     * case, and everything else (a slash, DEL, U+2028, anything outside ASCII)
     * as itself.
     */
    fun quote(s: String): String {
        val out = StringBuilder("\"")
        for (c in s) {
            when {
                c == '"' -> out.append("\\\"")
                c == '\\' -> out.append("\\\\")
                c == '\b' -> out.append("\\b")
                c == '\u000C' -> out.append("\\f")
                c == '\n' -> out.append("\\n")
                c == '\r' -> out.append("\\r")
                c == '\t' -> out.append("\\t")
                c.code < 0x20 -> out.append("\\u%04x".format(c.code))
                else -> out.append(c)
            }
        }
        return out.append('"').toString()
    }

    /** A key's id: the whole SHA-256 of its JWK in canonical form, as the minter files it (`keyId`). */
    fun kid(x: String, y: String): String =
        MessageDigest.getInstance("SHA-256")
            .digest(canonical(mapOf("crv" to "P-256", "kty" to "EC", "x" to x, "y" to y)).toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    fun b64(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    /** A curve coordinate as the JWK carries it: 32 bytes, big-endian, unsigned. */
    fun coordinate(v: BigInteger): String {
        val bytes = v.toByteArray().let { if (it.size > 32) it.copyOfRange(it.size - 32, it.size) else it }
        return b64(ByteArray(32 - bytes.size) + bytes)
    }

    /**
     * java.security's ECDSA signature, which is DER, as the r || s of 32 bytes
     * each that crypto.js `verify` takes. Sent as DER, every box would refuse it.
     */
    fun derToRaw(der: ByteArray): ByteArray {
        require(der.size >= 8 && der[0] == 0x30.toByte()) { "not a DER signature" }
        var i = if ((der[1].toInt() and 0x80) != 0) 2 + (der[1].toInt() and 0x7f) else 2
        fun integer(): ByteArray {
            require(der[i] == 0x02.toByte()) { "not a DER signature" }
            val len = der[i + 1].toInt() and 0xff
            val body = der.copyOfRange(i + 2, i + 2 + len)
            i += 2 + len
            val trimmed = body.dropWhile { it == 0.toByte() }.toByteArray()
            require(trimmed.size <= 32) { "not a P-256 signature" }
            return ByteArray(32 - trimmed.size) + trimmed
        }
        return integer() + integer()
    }
}

/**
 * WHICH FLEET THIS PHONE SIGNS FOR (protocol 27), and when it says so.
 *
 * One coordinator may hold several fleets, and two of them may each have a
 * box called `pi`. A signature named only the box, so one made for `pi` in one
 * fleet held at `pi` in the other (CONTRACT-T, isolation 12). From 27 the
 * bytes can carry the fleet's id beside the box's name (v2), and a box at 27
 * checks them with its own fleet first and with none second. A box below 27
 * rebuilds them without the fleet and would call a genuine v2 signature
 * forged, so the coordinator sends such a box a v2 intent unsigned and keeps
 * a v2 grant from it (core.js `send`).
 *
 * THE RULE, the same on iOS (DeviceSigning.swift, SigningFleet): sign v2 with
 * the fleet's id only when
 *
 * - the id is known, from GET /api/me `fleet.id`, and is one: twenty
 *   characters of [a-z0-9]. A coordinator with one fleet, an older one, a
 *   read that failed and anything malformed are all no id, and then nothing
 *   is signed with one. C-5: an id is never made up or guessed at;
 * - and every box the signature can reach says, in /api/hosts, that it speaks
 *   27 or above: the one box an intent names, or for a grant to `*` every box
 *   this phone sees, since the fleet may place the work on any of them. A box
 *   that has not said counts as one below 27, and no boxes at all is no
 *   answer.
 *
 * Otherwise v1, exactly as before 27, which every box still checks. So while
 * one box in the fleet is older, a grant to `*` stays v1 and that box keeps a
 * grant it can read; the fleet goes v2 as its last box updates.
 *
 * WHAT IS REMEMBERED is what the fleet last said, in memory and by the
 * coordinator's address, for ten minutes: the reads the screens already make
 * ([Fleet.me], [Fleet.fleetHosts]) refresh it, and a tap asks only for what is
 * older. Nothing is kept across launches, so an address that is pointed
 * somewhere else is asked again rather than signed for from memory.
 */
object SigningFleet {
    /** FLEET_PROTOCOL in src/fleet/protocol/intents.js: the first protocol whose boxes check v2. */
    const val FIRST_PROTOCOL = 27

    /** How long an answer is taken as current. */
    const val FRESH_FOR_MS = 600_000L

    /** A fleet's id as FLEET_ID_RE has it: twenty characters of [a-z0-9]. */
    fun isFleetId(s: String?): Boolean = s != null && s.length == 20 && s.all { it in 'a'..'z' || it in '0'..'9' }

    /**
     * The rule: [fleet] when it is an id and every box in [boxes] (what each
     * speaks, null for one that has not said) is at 27 or above; null, which
     * signs v1, otherwise.
     */
    fun choose(fleet: String?, boxes: List<Int?>): String? =
        if (isFleetId(fleet) && boxes.isNotEmpty() && boxes.all { (it ?: 0) >= FIRST_PROTOCOL }) fleet else null

    /**
     * The fleets a grant to every box is made for, one grant each: the fleet
     * alone when every box is at 27 or above; the fleet and null (v1) when any
     * is older or has not said, or when the boxes are not known (no list, or
     * one older than ten minutes); null alone with no id.
     *
     * NOT KNOWING THE BOXES IS BOTH WAYS, NOT V1 ALONE. A grant made before
     * any box was listed, or while /api/hosts did not answer, was made only
     * without the fleet, and a month's grant made so was refused by every box
     * pinned to the fleet until it was allowed again. Both ways, each box is
     * carried the one it reads, whatever the list turns out to say.
     *
     * BOTH WAYS WHILE SOME BOX IS OLDER: made only without the fleet, a grant
     * to every box was refused by every box pinned to the fleet, which takes
     * no grant for every box that names no fleet (host intent-keys.js,
     * FLEETWRIGHT_FLEET_SIGNATURES). The coordinator keeps both and carries
     * each to the boxes that read it. A tree's grant is made one way, by
     * [choose]: a tree is bound to the one grant it was started with. The
     * same on iOS (SigningFleet.forms).
     */
    fun forms(fleet: String?, boxes: List<Int?>): List<String?> = when {
        !isFleetId(fleet) -> listOf(null)
        boxes.isNotEmpty() && boxes.all { (it ?: 0) >= FIRST_PROTOCOL } -> listOf(fleet)
        else -> listOf(fleet, null)
    }

    private class Heard<T>(val value: T, val at: Long)

    private val fleets = java.util.concurrent.ConcurrentHashMap<String, Heard<String?>>()
    private val speaking = java.util.concurrent.ConcurrentHashMap<String, Heard<Map<String, Int?>>>()

    /** What [coordinator] said its fleet is: an id, or nothing (no fleet, an older coordinator, a read that failed), kept as null. */
    fun heardFleet(coordinator: String, fleet: String?) {
        fleets[coordinator] = Heard(fleet.takeIf { isFleetId(it) }, System.currentTimeMillis())
    }

    /** What each box at [coordinator] said it speaks, from /api/hosts, read [at] (now, but for a test that cannot wait ten minutes). */
    fun heardBoxes(coordinator: String, boxes: Map<String, Int?>, at: Long = System.currentTimeMillis()) {
        speaking[coordinator] = Heard(boxes, at)
    }

    /** Whether [coordinator] has said which fleet it is in the last ten minutes. */
    fun knowsFleet(coordinator: String): Boolean = fleets[coordinator]?.let { System.currentTimeMillis() - it.at < FRESH_FOR_MS } ?: false

    /** Whether [coordinator] has said what its boxes speak in the last ten minutes. */
    fun knowsBoxes(coordinator: String): Boolean = speaking[coordinator]?.let { System.currentTimeMillis() - it.at < FRESH_FOR_MS } ?: false

    /**
     * What the old address said, carried to the new one, when this phone
     * follows its fleet to an address of its own ([Moving.follow]): the same
     * fleet and the same boxes answer there.
     */
    fun carry(old: String, new: String) {
        fleets[old]?.let { fleets[new] = it }
        speaking[old]?.let { speaking[new] = it }
    }

    /** The fleet's id as [coordinator] last said it, or null. */
    fun fleet(coordinator: String): String? = fleets[coordinator]?.value

    /**
     * What the boxes a signature can reach speak: `["*"]` is every box
     * [coordinator] listed, anything else those boxes by name. Empty when the
     * list has never been read, or was read more than ten minutes ago: a box
     * updated or added since may be in it no longer or not yet, so an old
     * list is no answer, and nothing is signed for the fleet on it.
     */
    fun speaks(hosts: List<String>, coordinator: String): List<Int?> {
        val kept = speaking[coordinator]?.takeIf { System.currentTimeMillis() - it.at < FRESH_FOR_MS } ?: return emptyList()
        val boxes = kept.value
        return if ("*" in hosts) boxes.values.toList() else hosts.map { boxes[it] }
    }
}

/** This phone's signing key, made once and kept in the Keystore. */
class DeviceKey(
    val x: String,
    val y: String,
    /** Inside secure hardware (StrongBox or the TEE), as the Keystore reports it. */
    val hardware: Boolean,
    private val signer: (ByteArray) -> ByteArray,
) {
    val jwk: JSONObject get() = JSONObject().put("kty", "EC").put("crv", "P-256").put("x", x).put("y", y)

    /** As the minter files the key and a box looks it up. */
    val kid: String get() = IntentSigning.kid(x, y)

    /** ECDSA P-256 with SHA-256, r || s, base64url. */
    fun sign(message: String): String = IntentSigning.b64(signer(message.toByteArray(Charsets.UTF_8)))

    companion object {
        private const val ALIAS = "fleetwright.device-signing"

        /** A key and its public half, signing as java.security does. Also what the tests sign with. */
        fun of(privateKey: PrivateKey, publicKey: ECPublicKey, hardware: Boolean): DeviceKey =
            DeviceKey(IntentSigning.coordinate(publicKey.w.affineX), IntentSigning.coordinate(publicKey.w.affineY), hardware) { message ->
                Signature.getInstance("SHA256withECDSA").run {
                    initSign(privateKey)
                    update(message)
                    IntentSigning.derToRaw(sign())
                }
            }

        /** The kept key, or a new one kept now. */
        fun load(): DeviceKey {
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            if (!store.containsAlias(ALIAS)) {
                try {
                    generate(strongBox = true)
                } catch (e: ProviderException) {
                    // StrongBoxUnavailableException, or what some phones throw
                    // instead of it: the Keystore without StrongBox.
                    generate(strongBox = false)
                }
            }
            val entry = store.getEntry(ALIAS, null) as KeyStore.PrivateKeyEntry
            val hardware = runCatching {
                val info = KeyFactory.getInstance(entry.privateKey.algorithm, "AndroidKeyStore")
                    .getKeySpec(entry.privateKey, KeyInfo::class.java)
                @Suppress("DEPRECATION")
                info.isInsideSecureHardware
            }.getOrDefault(false)
            return of(entry.privateKey, entry.certificate.publicKey as ECPublicKey, hardware)
        }

        private fun generate(strongBox: Boolean) {
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
                initialize(
                    KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                        .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                        .setDigests(KeyProperties.DIGEST_SHA256)
                        .setIsStrongBoxBacked(strongBox)
                        // Deliberately NOT setUserAuthenticationRequired: a
                        // notification's action has to be sendable on a locked
                        // phone, as the fleet credential's key is.
                        .build(),
                )
                generateKeyPair()
            }
        }
    }
}

/**
 * When this phone signs, and listing its key so that it can.
 *
 * [fleet] is the fleet what is signed here is signed for (protocol 27), as
 * [Fleet.signingFleet] chose it for the boxes it can reach: the one box a
 * signature names, or every box a grant to `*` can land on. Null signs v1, as
 * before 27 ([SigningFleet]).
 */
internal class DeviceSigning(private val settings: Settings, private val fleet: String? = null) {
    data class Signed(val sig: String, val kid: String, val issuedAt: Long)

    private val email: String get() = settings.signedInAs.trim()

    /** Whether this phone's key is listed for the account it is signed in as (Settings.deviceKeyListedDigest says why a digest). */
    private fun isListed(key: DeviceKey): Boolean = settings.deviceKeyListedDigest == listedDigest(key.kid, email)

    /**
     * The signature for an intent to [host], when this phone's key is listed
     * for the account it is signed in as. Null otherwise, and the intent goes
     * as it always has.
     *
     * With [fleet] the bytes are v2, for that fleet's box [host] (protocol
     * 27), and the caller sends `fleet` beside the signature, since nothing
     * else tells the coordinator which bytes were signed. Null is v1.
     */
    fun signature(verb: String, params: Map<String, Any?>, id: String, host: String): Signed? {
        if (email.isEmpty() || host.isBlank()) return null
        val key = runCatching { DeviceKey.load() }.getOrNull() ?: return null
        if (!isListed(key)) return null
        val issuedAt = System.currentTimeMillis()
        val signedFor = fleet.takeIf { SigningFleet.isFleetId(it) }
        val sig = runCatching { key.sign(IntentSigning.input(email, id, issuedAt, params, verb, host, signedFor)) }.getOrNull() ?: return null
        return Signed(sig, key.kid, issuedAt)
    }

    /**
     * A delegation: what this phone signs to let the fleet send [verbs] to
     * [hosts] (`["*"]` for whichever box it places them on) in this person's
     * name for [lifetimeMs], each parameter in [match] exactly as given
     * (docs/signed-intents.md, "Delegations"). A box checks it as it checks a
     * signature. Null until this phone's key is listed, as [signature] is.
     *
     * [members] ARE THE MEMBERS A START UNDER IT MAY NAME, by id. A box
     * refuses a delegated start as a member the grant does not name, so the
     * ids are in the grant and in the bytes signed, each once and in order.
     * WITH NONE THE KEY IS LEFT OUT, never sent empty: the grant is then byte
     * for byte what it was before the field, and a box from before it still
     * takes it.
     *
     * [spawn], FOR A SESSION THAT MAY START SESSIONS (protocol 26), is the
     * tree and its limits ([SessionTrees.Ask.spawn]), signed with the rest.
     * Left out when null, so every other grant is the bytes it always was.
     */
    fun delegation(
        verbs: List<String>,
        hosts: List<String>,
        match: Map<String, Any?>,
        lifetimeMs: Long,
        members: List<String> = emptyList(),
        spawn: Map<String, Any>? = null,
    ): JSONObject? {
        if (email.isEmpty()) return null
        val key = runCatching { DeviceKey.load() }.getOrNull() ?: return null
        if (!isListed(key)) return null
        val now = System.currentTimeMillis()
        // A delegation's id is what it is revoked by, so never reused.
        val made: Map<String, Any> = grant(
            java.util.UUID.randomUUID().toString().replace("-", ""), email, verbs, hosts, match, now, now + lifetimeMs, spawn,
        )
        // MADE FOR THE FLEET when it was chosen (protocol 27): in the grant as
        // sent and in the bytes signed. Left out otherwise, never sent empty,
        // so the grant is what it was before 27 and every box reads it.
        val unnamed = if (fleet != null && SigningFleet.isFleetId(fleet)) made + ("fleet" to fleet) else made
        val named = members.distinct().sorted()
        val grant = if (named.isEmpty()) unnamed else unnamed + ("members" to named)
        val sig = runCatching { key.sign(IntentSigning.delegationInput(grant)) }.getOrNull() ?: return null
        return JSONObject().put("grant", JSONObject(grant)).put("sig", sig).put("kid", key.kid)
    }

    /**
     * The grant New session signs for a tree's sessions: start, read and stop
     * them, wherever the fleet places them, with no parameter signed (the
     * tree and the limits bind it), as the one member they run as or as
     * nobody, for a day or a week ([SessionTrees.Ask]).
     */
    fun delegation(ask: SessionTrees.Ask): JSONObject? =
        delegation(SessionTrees.VERBS, listOf("*"), emptyMap(), ask.lifetimeMs, ask.members, ask.spawn)

    /** Whether this phone signs now: its key is listed for the account it is signed in as. */
    val signs: Boolean get() {
        if (email.isEmpty()) return false
        val key = runCatching { DeviceKey.load() }.getOrNull() ?: return false
        return isListed(key)
    }

    /**
     * List this phone's key with the minter for the account it is signed in
     * as, when it has a GitHub sign-in to do that with and has not already. At
     * most once in ten minutes, so a minter that is down is not asked on every
     * tap. Never throws: until it is listed, nothing is signed, and what the
     * vault said when it refused is kept for You › GitHub ([listNow]).
     */
    suspend fun listIfNeeded(fleet: Fleet) {
        settings.forgetDeviceKeyListedPair()
        if (email.isEmpty() || !PhoneGitHub(settings).signedIn) return
        val key = runCatching { DeviceKey.load() }.getOrNull() ?: return
        if (isListed(key)) return
        if (System.currentTimeMillis() - settings.deviceKeyListTriedAt < 600_000) return
        listNow(fleet)
    }

    /**
     * List this phone's key NOW, whatever the ten minutes say: when this
     * phone signs in to GitHub, before it signs an operator grant, and when a
     * person taps [KeyListing.LIST_KEY] under You › GitHub.
     *
     * WHY THERE IS A NOW. Listing happened only on the way to a machine, at
     * most once in ten minutes, and a refusal was dropped where it fell: an
     * admin signed in to GitHub whose key had never been listed was refused
     * operator access with a sentence telling them to sign in to GitHub,
     * which listed nothing, and nothing on the phone said why. A key listed
     * already is listed again, which changes nothing at the minter and
     * proves the mark this phone keeps is still true.
     *
     * A REFUSAL IS KEPT, in the vault's own words ([KeyListing.refusal]), and
     * a listing that lands clears it. Never throws.
     */
    suspend fun listNow(fleet: Fleet): Result<Unit> {
        settings.forgetDeviceKeyListedPair()
        settings.deviceKeyListTriedAt = System.currentTimeMillis()
        val outcome = runCatching {
            val key = DeviceKey.load()
            PhoneVault(settings).listDeviceKey(fleet, key).getOrThrow()
            settings.deviceKeyListedDigest = listedDigest(key.kid, email)
        }
        KeyListing.refusal = outcome.exceptionOrNull()?.let { it.message?.takeIf(String::isNotBlank) ?: KeyListing.NO_ANSWER }
        return outcome
    }

    /**
     * Forget that this phone's key is listed: the fleet said the minter does
     * not hold it (`not_listed`), so the mark kept here is stale, and nothing
     * is signed until it is listed again.
     */
    fun forgetListed() {
        settings.deviceKeyListedDigest = ""
    }

    companion object {
        /**
         * A grant's fields as they are signed and sent, but for its members,
         * which [delegation] adds. [spawn] IS LEFT OUT WHEN THERE IS NONE,
         * never sent empty, so a box from before it rebuilds the same bytes.
         */
        fun grant(
            id: String, actor: String, verbs: List<String>, hosts: List<String>, match: Map<String, Any?>,
            issuedAt: Long, expires: Long, spawn: Map<String, Any>?,
        ): Map<String, Any> {
            val fields: Map<String, Any> = mapOf(
                "v" to 1, "id" to id, "actor" to actor,
                "verbs" to verbs, "hosts" to hosts, "match" to match, "issuedAt" to issuedAt, "expires" to expires,
            )
            return if (spawn == null) fields else fields + ("spawn" to spawn)
        }

        /** The marker for [kid] listed under [email]: the SHA-256 of "<kid> <email>" in hex. */
        fun listedDigest(kid: String, email: String): String =
            MessageDigest.getInstance("SHA-256").digest("$kid $email".toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
    }
}

/**
 * WHETHER THIS PHONE'S KEY IS LISTED, as You › GitHub says it beside the
 * GitHub sign-in, and why turning operator access on stopped when it is not.
 * The same sentences as iOS (DeviceSigning.swift, `KeyListing`), which
 * test/helpers/key-listing-words.js holds both to.
 */
object KeyListing {
    const val LISTED = "This phone's key is listed, so your machines can check what it signs."
    const val NOT_YET = "This phone's key is not listed yet, so it signs nothing."
    const val REFUSED_LEAD = "This phone's key is not listed, so it signs nothing."
    const val LISTING = "Listing this phone's key…"
    const val LIST_KEY = "List this phone's key"
    const val GRANT_LEAD = "This phone's key could not be listed, so operator access is still off."
    const val NO_ANSWER = "The vault did not answer."

    /**
     * What the last listing was refused with, in the vault's own words, or
     * null after one that landed. IN MEMORY ONLY: a refusal can name the
     * address (`address_taken`), which the preference store already holds
     * once as `signedInAs` and is kept out of a second time (CodeQL).
     */
    @Volatile var refusal: String? = null

    /** The line: listed, refused and why, or not yet. */
    fun line(listed: Boolean, refusal: String?): String = when {
        listed -> LISTED
        !refusal.isNullOrBlank() -> "$REFUSED_LEAD $refusal"
        else -> NOT_YET
    }

    /** Why turning operator access on stopped before anything was signed. */
    fun grantStopped(refusal: String?): String = "$GRANT_LEAD ${refusal?.takeIf { it.isNotBlank() } ?: NO_ANSWER}"
}
