package network.thetech.fleetwright

import io.sentry.SentryEvent
import io.sentry.SentryReplayEvent
import io.sentry.protocol.Device
import io.sentry.protocol.User
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * A crash report leaves with no identifier of a person or a phone: the
 * per-install id the SDK puts in `user.id` and the device context, the user
 * as a whole, and the device's name. What it is for, the crash, stays.
 */
class ReportingTest {
    @Test
    fun aReportLeavesWithNoIdentifier() {
        val event = SentryEvent()
        event.user = User().apply { id = "install-1234"; email = "eli@example.com"; ipAddress = "203.0.113.9" }
        event.serverName = "Eli's Pixel"
        event.contexts.setDevice(Device().apply { id = "install-1234"; model = "Pixel 9" })
        event.release = "fleetwright@1.2.3"

        val sent = Reporting.scrub(event)

        assertNull(sent.user)
        assertNull(sent.serverName)
        assertNull(sent.contexts.device?.id)
        assertEquals("Pixel 9", sent.contexts.device?.model)
        assertEquals("fleetwright@1.2.3", sent.release)
    }

    /** A replay goes through its own door, beforeSendReplay, and leaves with no identifier either. */
    @Test
    fun aReplayLeavesWithNoIdentifier() {
        val replay = SentryReplayEvent()
        replay.user = User().apply { id = "install-1234"; ipAddress = "203.0.113.9" }
        replay.serverName = "Eli's Pixel"
        replay.contexts.setDevice(Device().apply { id = "install-1234"; model = "Pixel 9" })
        replay.segmentId = 3

        val sent = Reporting.scrubReplay(replay)

        assertNull(sent.user)
        assertNull(sent.serverName)
        assertNull(sent.contexts.device?.id)
        assertEquals("Pixel 9", sent.contexts.device?.model)
        assertEquals(3, sent.segmentId)
    }
}
