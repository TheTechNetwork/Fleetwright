package network.thetech.fleetwright

import io.sentry.SentryBaseEvent
import io.sentry.SentryEvent
import io.sentry.SentryReplayEvent

/**
 * WHAT A CRASH REPORT MAY CARRY, decided in code because the manifest cannot:
 * the crash, the stack, the device model and the system version, and nothing
 * that names a person or a phone.
 *
 * The SDK fills `user.id` with an id it makes per install (`Installation.id`),
 * and the device context with one too, whatever `send-default-pii` says; the
 * privacy page says no identifiers. Both go here, with the user as a whole (an
 * address, a name, an IP), and the server name, which on Android is the
 * device's name. iOS does the same in its `beforeSend` (FleetwrightApp.swift).
 *
 * TWO DOORS, NOT ONE. An error goes through `beforeSend`, but a replay is
 * captured by `SentryClient.captureReplayEvent`, which calls `beforeSendReplay`
 * and never `beforeSend`, after `DefaultAndroidEventProcessor` has filled the
 * same per-install id into it (sentry-android 8.67.0). So both callbacks run
 * the same scrub (FleetwrightApp.kt). Sessions carry the per-install id as
 * their `distinctId` and pass through neither: they are switched off in the
 * manifest (`io.sentry.auto-session-tracking.enable`), not scrubbed.
 */
object Reporting {
    fun scrub(event: SentryEvent): SentryEvent = event.also { scrubBase(it) }

    fun scrubReplay(event: SentryReplayEvent): SentryReplayEvent = event.also { scrubBase(it) }

    private fun scrubBase(event: SentryBaseEvent) {
        event.user = null
        event.serverName = null
        event.contexts.device?.id = null
    }
}
