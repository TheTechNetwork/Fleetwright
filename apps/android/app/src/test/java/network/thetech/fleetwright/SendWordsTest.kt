package network.thetech.fleetwright

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * What the message field decides for itself, before anything is sent
 * ([SendWords]): whether there is something to send, and what it says about
 * messages that wait. Everything else about a send is the machine's answer.
 * SendWordsTests.swift pins the same on iOS, and the two in-apps tests hold
 * both phones to the same words.
 */
class SendWordsTest {

    /** Send is for words, and for no more of them than the protocol takes, counted in bytes as the terminal receives them. */
    @Test
    fun sendIsForWordsOfAtMostEightThousandBytes() {
        assertFalse(SendWords.sendable(""))
        assertFalse(SendWords.sendable("  \n\n "))
        assertTrue(SendWords.sendable("Rebase onto main first.\nThen run the tests."))
        assertTrue(SendWords.sendable("a".repeat(8000)))
        assertFalse(SendWords.sendable("a".repeat(8001)))
        // 4,001 letters of two bytes each are 8,002 bytes.
        assertFalse(SendWords.sendable("é".repeat(4001)))
        assertTrue(SendWords.sendable("é".repeat(4000)))
    }

    /** A count the machine did not send is not drawn as none waiting, and none waiting is not drawn at all. */
    @Test
    fun waitingSaysNothingForNoneAndForNotKnown() {
        assertNull(SendWords.waiting(null))
        assertNull(SendWords.waiting(0))
        assertEquals("1 message waiting to be typed", SendWords.waiting(1))
        assertEquals("3 messages waiting to be typed", SendWords.waiting(3))
    }

    /** The grant behind the switch names one verb, and the standing one does not name it. */
    @Test
    fun theGrantForSendingNamesSendAndNothingElse() {
        assertEquals(listOf("send"), MCP_SEND_VERBS)
        assertFalse("send" in MCP_DELEGATED_VERBS)
    }
}
