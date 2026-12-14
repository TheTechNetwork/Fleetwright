package network.thetech.fleetwright

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Whether this phone's key is listed, as You › GitHub says it, and why
 * turning operator access on stopped (DeviceSigning.kt, `KeyListing`).
 *
 * WHAT IS PINNED: a key this phone has listed is said as listed, whatever a
 * later attempt said; one refused is said with the vault's own sentence after
 * the lead, never in place of it; one never tried is not yet; and a grant
 * stopped by a listing with no reason still says why. The words themselves
 * are held to iOS's by test/key-listing-android-in-apps.test.js.
 */
class KeyListingTest {

    private val notADevice =
        "That GitHub token is not one this phone signed in for through the fleet, so it opens no vault. If this phone signed in to GitHub before the fleet checked for that, sign out of GitHub under You › GitHub on this phone and sign in again."

    @Test
    fun theLineIsListedRefusedWithTheVaultsReasonOrNotYet() {
        assertEquals(KeyListing.LISTED, KeyListing.line(listed = true, refusal = null))
        // A later attempt refused does not unlist a key the minter took.
        assertEquals(KeyListing.LISTED, KeyListing.line(listed = true, refusal = notADevice))
        assertEquals("${KeyListing.REFUSED_LEAD} $notADevice", KeyListing.line(listed = false, refusal = notADevice))
        assertEquals(KeyListing.NOT_YET, KeyListing.line(listed = false, refusal = null))
        assertEquals(KeyListing.NOT_YET, KeyListing.line(listed = false, refusal = " "))
    }

    @Test
    fun aGrantStoppedByListingSaysTheVaultsReasonOrThatItDidNotAnswer() {
        assertEquals("${KeyListing.GRANT_LEAD} $notADevice", KeyListing.grantStopped(notADevice))
        assertEquals("${KeyListing.GRANT_LEAD} ${KeyListing.NO_ANSWER}", KeyListing.grantStopped(null))
    }
}
