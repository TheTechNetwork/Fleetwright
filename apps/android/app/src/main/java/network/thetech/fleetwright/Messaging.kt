package network.thetech.fleetwright

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/**
 * Keeps the coordinator's idea of this device current.
 *
 * The address is not stable. FCM reissues it on reinstall, on a data clear, and
 * occasionally on its own — and a coordinator holding a stale one has no way to
 * tell that from a phone that is simply asleep. It sends, FCM accepts, and
 * nothing arrives. So the only correct place to re-register is here, where the
 * SDK says it changed.
 *
 * `onRegistered` RATHER THAN `onNewToken`. firebase-messaging 25.1.0 deprecated
 * getToken, deleteToken and onNewToken together: FCM is moving from a
 * registration token to the Firebase installation ID, and the FID is now the
 * thing a message is addressed to. The callback is also better than the one it
 * replaces — it fires on routine syncs at startup as well as on change, so a
 * phone whose registration quietly lapsed re-registers on its own rather than
 * waiting for a rotation that may never come.
 */
class Messaging : FirebaseMessagingService() {
    override fun onRegistered(installationId: String) {
        val token = installationId
        val settings = Settings(applicationContext)
        if (!settings.configured) return
        // Fire and forget: this runs on a service thread with no lifecycle to
        // tie to, and a failure means the next app launch registers instead.
        CoroutineScope(Dispatchers.IO).launch {
            runCatching { Fleet(settings).registerDevice(token) }
                .onFailure { Log.w(TAG, "could not register the new token: ${it.message}") }
        }
    }

    /**
     * Most notifications arrive as a `notification` payload, which the system
     * tray displays on its own while the app is backgrounded — the case that
     * matters, since the point is a phone in a pocket. For those this only runs
     * in the foreground, where there is nothing to add: the session list is
     * already on screen.
     *
     * A NOTIFICATION WITH ANSWERS ON IT IS THE EXCEPTION, and the exception is
     * why this method now does something. The tray cannot draw actions, and it
     * draws the message before the app is consulted — so the coordinator sends
     * those data-only (see the `notification` block in `src/fleet/push.js`) and
     * the app builds them here. That is what buys the two buttons, and it costs
     * what the comment over there says it costs: a force-stopped app gets
     * nothing, and Doze may delay it.
     *
     * A SEALED NOTIFICATION IS THE THIRD, and on a phone with a push key
     * (Android 12 and later, PushKey) that is every notification: the tray
     * would draw ciphertext, so all of them arrive data-only, are opened
     * here and posted here, at the same cost.
     */
    override fun onMessageReceived(message: RemoteMessage) {
        // A HYPERVISOR SETUP'S PROGRESS IS THE OTHER EXCEPTION: not a
        // notification per step, but one that is updated in place, with a
        // bar. XoSetupNotice draws it from the step numbers in `data`.
        //
        // OPEN FIRST. A phone that has registered a pushKey is sent `e` and
        // nothing else of the text, so `kind` is not at the top level until
        // the envelope is open. Reading it before that logged every setup
        // update as a session this app did not understand. A seal that does
        // not open is the fallback sentence and no kind, which is the same
        // sentence iOS leaves on the alert. The category, and so the buttons,
        // is the sealed one, and none at all when the clear one disagrees
        // with it (PushReveal.category).
        val sealed = message.data.containsKey("e")
        var opened = false
        val data = PushReveal.fields(message.data) { envelope -> PushKey.open(envelope).also { opened = it != null } }
        // Whether it opened, for the line on You: nothing else would ever say
        // that this phone's notifications arrive as the fallback sentence.
        // Dated by when it was sent, so a late one sealed to a key since
        // replaced is older than the registration that replaced it.
        if (sealed) PushKey.saw(Settings(applicationContext), opened, message.sentTime)
        if (data[XoSetupNotice.EXTRA_KIND] == XoSetupNotice.KIND) {
            XoSetupNotice.post(applicationContext, data)
            return
        }
        // A POOL XEN ORCHESTRA STOPPED SHOWING, AND ITS RETURN: one
        // notification per pool, with Reconnect on it for an admin, which
        // the tray could not have drawn (PoolNotice). Read before the
        // answers below, whose categories it is not one of.
        if (PoolNotice.handles(data[PoolNotice.EXTRA_KIND])) {
            PoolNotice.post(
                applicationContext,
                data,
                data["title"] ?: message.notification?.title,
                data["body"] ?: message.notification?.body,
            )
            return
        }
        // A POOL'S OWN MACHINE ASKING TO JOIN, which this phone lets in by
        // itself when it made it, and then draws as what happened
        // (HolderNotice). Only one that arrives as data: sealed, or under its
        // category from a coordinator that sends it; one the tray drew was
        // drawn already, and Machines lets it in when it is next on screen.
        if (HolderNotice.handles(data["kind"]) && (sealed || data["category"] == HolderNotice.CATEGORY)) {
            HolderNotice.post(
                applicationContext,
                data,
                data["title"] ?: message.notification?.title,
                data["body"] ?: message.notification?.body,
            )
            return
        }
        // BUTTONS ONLY ON WHAT OPENED UNDER THIS PHONE'S KEY (G15). The
        // words drawn and everything a press sends are then the envelope's.
        val words = NotificationAnswers.buttonsFor(data, opened)
        if (words != null) {
            post(applicationContext, data, words, opened)
            return
        }
        // ASKED FOR ANSWERS AND DID NOT OPEN: a message with no seal naming
        // an answer category, which no current coordinator sends and anybody
        // on the way could, or a seal this phone's key did not open. Posted
        // without buttons, saying so, and a tap still opens the app; its
        // words are not drawn, because nothing vouches for them.
        if (NotificationAnswers.askedUnopened(message.data, opened)) {
            postPlain(
                applicationContext,
                data.filterKeys { it in OPEN_KEYS } +
                    mapOf("title" to PushReveal.FALLBACK_TITLE, "body" to NotificationAnswers.unverifiedWords),
            )
            return
        }
        // ENCRYPTED AND NOT ANSWERABLE. There is no `notification` block —
        // the tray would have drawn the ciphertext — so nothing is on screen
        // until this posts it. An unsealed message still belongs to the tray,
        // which is why this only runs for a seal.
        if (sealed) {
            postPlain(applicationContext, data)
            return
        }
        Log.i(TAG, "push while foregrounded: ${message.notification?.title ?: data}")
    }

    private companion object {
        const val TAG = "Fleetwright"
        const val CHANNEL = "fleetwright.asks"
        const val NOTICE = "fleetwright.notices"

        /**
         * The notification the tray would have drawn, plus the two buttons it
         * could not.
         *
         * ONE PER SESSION, by name, which is the same rule `collapse_key` and
         * `apns-collapse-id` already follow on the sending side: a newer word
         * about a session replaces the older one rather than stacking under it.
         * Two live questions about one session, only one of them current, is
         * the pile the id was never going to save anybody from.
         */
        fun post(context: Context, data: Map<String, String>, words: NotificationAnswers.Answers, opened: Boolean) {
            // Silent when permission was never granted, for the reason
            // LocalNotice gives: somebody who declined notifications is not
            // asking to be interrupted by this either. POST_NOTIFICATIONS is a
            // runtime grant on Android 13+ and posting without it throws.
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) return

            context.getSystemService(NotificationManager::class.java)?.createNotificationChannel(
                NotificationChannel(CHANNEL, "Sessions asking", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "A session needs a decision before it can carry on."
                },
            )

            val name = data["name"].orEmpty()
            val id = if (name.isEmpty()) data.hashCode() else name.hashCode()
            val title = listOfNotNull(name.ifEmpty { null }, data["hostId"]).joinToString(" on ")

            val notification = NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle(title.ifEmpty { "Fleetwright" })
                .setContentText(data["body"].orEmpty())
                .setStyle(NotificationCompat.BigTextStyle().bigText(data["body"].orEmpty()))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setAutoCancel(true)
                .setContentIntent(openIntent(context, data, id))
                .addAction(answerAction(context, words.a, NotificationAnswers.slotA, data, id, opened))
                .addAction(answerAction(context, words.b, NotificationAnswers.slotB, data, id, opened))
                .build()
            NotificationManagerCompat.from(context).notify(id, notification)
        }

        // --- what a press starts -------------------------------------------
        //
        // Every PendingIntent below names the class it starts, and holds it in
        // a local that nothing reassigns.
        //
        // WHY THE COMPONENT IS NAMED IN A CALL AND NOT IN THE CONSTRUCTOR.
        // `Intent(context, AnswerReceiver::class.java)` is the idiomatic Kotlin
        // and it is what was here first. It produced a High from CodeQL's
        // `java/android/implicit-pendingintents` on the `notify` above, twice,
        // once per intent — and the alert was wrong about the danger and right
        // that the code could not prove otherwise.
        //
        // That query cuts a flow when it sees an `ExplicitIntent`, which is one
        // of exactly two things: a call to `setPackage`, `setClass`,
        // `setClassName` or `setComponent` whose qualifier is the intent, OR a
        // construction whose argument's type is `java.lang.Class`. Kotlin's
        // `X::class.java` does not present as that type to the extractor, so
        // the constructor form is invisible to it and only the call form is
        // reachable from this language. Hence two lines rather than one.
        //
        // AND IT CANNOT SEE `FLAG_IMMUTABLE` EITHER, which is the other half
        // and is worth knowing before adding the next PendingIntent here. The
        // query decides mutability by looking for a bitwise expression joining
        // the flag to the argument; Kotlin's `or` is a function call, not a
        // bitwise operator, so no Kotlin PendingIntent will ever read as
        // immutable to it. The flag is still doing its job at runtime — it is
        // the reason an intercepted PendingIntent could not be filled in — but
        // it will never be what clears an alert.
        //
        // Written out rather than suppressed: "the scanner is wrong here" is a
        // claim every person who meets the alert has to re-derive, and a
        // suppression comment is a thing nobody looks at twice.

        /**
         * `FLAG_IMMUTABLE` is the mitigation that was always here, and it is
         * the one that would matter if any of this were implicit: the extras
         * are a session name, a prompt id and the digit to type, which together
         * are an answer, and a mutable PendingIntent would let whatever holds
         * it fill those in.
         *
         * `val` rather than `const val`: these are Java `static final` ints, so
         * `or` on them is constant-folded anyway, and `const` would be a
         * promise about compile-time evaluation this does not need to make.
         */
        private val FLAGS = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

        /**
         * What a tap on a notification this app drew carries to MainActivity.
         *
         * THE SAME EXTRAS THE TRAY'S TAP CARRIES. A notification the tray drew
         * hands its `data` to the launcher intent, and MainActivity routes on
         * `event` (a session, or a machine for `host.*`), `name`, `hostId` and
         * `kind` (`holder-join`). This carried `name` alone, so a tap on one
         * the app drew — every answerable one, and once a phone has a push key
         * every sealed one — opened the app on whatever it showed last.
         * `taskId` rides with `kind` `task`: a task waiting for a member to
         * be chosen, which opens that task's page (docs/routing.md).
         * `member` rides with `kind` `budget`: a member near or past its
         * budget, which opens that member's page (docs/budgets.md). `kind`
         * `approval` needs nothing more: it opens Approvals.
         */
        private val OPEN_KEYS = listOf("event", "name", "hostId", "kind", "taskId", "member")

        /** Tapping the notification itself: open the app where it is about. */
        fun openIntent(context: Context, data: Map<String, String>, id: Int): PendingIntent {
            val intent = Intent()
            intent.setClass(context, MainActivity::class.java)
            for (key in OPEN_KEYS) data[key]?.let { intent.putExtra(key, it) }
            return PendingIntent.getActivity(context, id * 31, intent, FLAGS)
        }

        /**
         * One button, behind an unlock.
         *
         * AUTHENTICATION REQUIRED, as iOS's are (`.authenticationRequired` in
         * NotificationAnswers.swift). One of these lets a tool run on a
         * machine somebody owns, and a lock screen is a thing anybody holding
         * the phone can reach; without it a locked Android phone answered.
         * Android 12 and later ask for the unlock first; Android 11 has no
         * such option, and an Android 11 phone has no push key either
         * (PushKey), so it is never drawn these buttons.
         */
        fun answerAction(
            context: Context,
            title: String,
            action: String,
            data: Map<String, String>,
            id: Int,
            opened: Boolean,
        ): NotificationCompat.Action =
            NotificationCompat.Action.Builder(0, title, answerIntent(context, action, data, id, opened))
                .setAuthenticationRequired(true)
                .build()

        /**
         * What one button sends to [AnswerReceiver].
         *
         * The request code carries the action as well as the notification's id,
         * because `FLAG_UPDATE_CURRENT` matches on request code and action and
         * NOT on extras — two buttons that differed only in what they carry
         * would be one PendingIntent, and the second would quietly become the
         * first.
         *
         * `opened` RIDES ALONG, and only the sealed path passes true: the
         * receiver refuses a press without it (NotificationAnswers.decide).
         */
        fun answerIntent(context: Context, action: String, data: Map<String, String>, id: Int, opened: Boolean): PendingIntent {
            val intent = Intent()
            intent.setClass(context, AnswerReceiver::class.java)
            intent.action = action
            for (key in AnswerReceiver.KEYS) data[key]?.let { intent.putExtra(key, it) }
            intent.putExtra(AnswerReceiver.EXTRA_NOTIFICATION_ID, id)
            intent.putExtra(AnswerReceiver.EXTRA_OPENED, opened)
            return PendingIntent.getBroadcast(context, id * 31 + action.hashCode(), intent, FLAGS)
        }

        /**
         * A notification the tray did not draw, because the message was sealed,
         * or because it asked for answers it does not get.
         *
         * No buttons. An answerable one went through [post]. This is a session
         * that changed, the fallback sentence when the seal did not open, or
         * the sentence that says a notification could not be checked.
         */
        fun postPlain(context: Context, data: Map<String, String>) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) return
            context.getSystemService(NotificationManager::class.java)?.createNotificationChannel(
                NotificationChannel(NOTICE, "From the fleet", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "A session changed, or a notification that could not be opened."
                },
            )
            val name = data["name"].orEmpty()
            val id = if (name.isEmpty()) data.hashCode() else name.hashCode()
            val title = data["title"]?.takeIf { it.isNotBlank() } ?: "Fleetwright"
            val body = data["body"].orEmpty()
            val notification = NotificationCompat.Builder(context, NOTICE)
                .setSmallIcon(android.R.drawable.stat_notify_sync)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(openIntent(context, data, id))
                .build()
            NotificationManagerCompat.from(context).notify(id, notification)
        }
    }
}
