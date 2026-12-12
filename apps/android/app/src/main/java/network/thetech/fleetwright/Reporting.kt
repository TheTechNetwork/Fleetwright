package network.thetech.fleetwright

import io.sentry.SentryEvent

/**
 * WHAT A CRASH REPORT MAY CARRY, decided in code because the manifest cannot:
 * the crash, the stack, the device model and the system version, and nothing
 * that names a person or a phone.
 *
 * The SDK fills `user.id` with an id it makes per install, and the device
 * context with one too, whatever `send-default-pii` says; the privacy page
 * says no identifiers. Both go here, with the user as a whole (an address,
 * a name, an IP), and the server name, which on Android is the device's name.
 * iOS does the same in its `beforeSend` (FleetwrightApp.swift).
 */
object Reporting {
    fun scrub(event: SentryEvent): SentryEvent {
        event.user = null
        event.serverName = null
        event.contexts.device?.id = null
        return event
    }
}
