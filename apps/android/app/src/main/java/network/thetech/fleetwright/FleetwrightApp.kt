package network.thetech.fleetwright

import android.app.Application
import io.sentry.SentryOptions
import io.sentry.android.core.SentryAndroid

/**
 * THE APP, started once per process, for the one thing that has to happen
 * before any screen: error reporting with a `beforeSend` and a
 * `beforeSendReplay` (Reporting.kt).
 *
 * The SDK's own provider used to start it from the manifest alone, which
 * cannot attach code, and the SDK puts a per-install id in `user.id` on every
 * event whatever `send-default-pii` says. So the manifest turns its provider
 * off (`io.sentry.auto-init`) and this starts it, with the manifest's
 * meta-data read first and the scrub added. iOS strips the user the same way
 * (FleetwrightApp.swift, `beforeSend`).
 */
class FleetwrightApp : Application() {
    override fun onCreate() {
        super.onCreate()
        SentryAndroid.init(this) { options ->
            options.beforeSend = SentryOptions.BeforeSendCallback { event, _ -> Reporting.scrub(event) }
            // A replay is sent through its own callback, never through
            // beforeSend, with the same per-install id in it (Reporting.kt).
            options.beforeSendReplay = SentryOptions.BeforeSendReplayCallback { event, _ -> Reporting.scrubReplay(event) }
        }
    }
}
