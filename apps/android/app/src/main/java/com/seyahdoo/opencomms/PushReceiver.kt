package com.seyahdoo.opencomms

import android.content.Context
import android.util.Log
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.UnifiedPush
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/** Gets the notifications of the server, also while the app is closed. */
class PushReceiver : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val keys = endpoint.pubKeySet ?: return
        val subscription = JSONObject()
            .put("endpoint", endpoint.url)
            .put("keys", JSONObject().put("p256dh", keys.pubKey).put("auth", keys.auth))
        MainActivity.current?.subscribed(subscription, null)
    }

    override fun onMessage(message: PushMessage, instance: String) {
        if (!message.decrypted) return
        Notifications.prepare(this)
        val text = message.content.toString(Charsets.UTF_8)
        // This is `Notification` in server/src/push.rs.
        val received = JSONObject(text)
        val channel = received.getString("channel_id")
        val ring = received.opt("ring")
        when {
            ring == "stop" -> Notifications.stopRinging(this, channel)
            ring is JSONObject -> Notifications.ring(this, ring.getString("start"), channel)
            else -> Notifications.message(
                this,
                received.getString("title"),
                received.getString("body"),
                channel,
                received.getString("tag"),
            )
        }
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        Log.w("OpenComms", "No notifications: $reason")
        val problem = when (reason) {
            FailedReason.NETWORK -> "Notifications could not be turned on without a network"
            FailedReason.ACTION_REQUIRED -> "Notifications need the Google Play services on this phone"
            else -> "Google did not turn notifications on. Try again later"
        }
        MainActivity.current?.subscribed(null, problem)
    }

    override fun onUnregistered(instance: String) = Unit

    companion object {
        /** `key` is that of the server. Nobody else can send notifications then. */
        fun register(context: Context, key: String) {
            // The part of this app that talks to the Google services.
            UnifiedPush.saveDistributor(context, context.packageName)
            UnifiedPush.register(context, vapid = key)
        }

        fun unregister(context: Context) = UnifiedPush.unregister(context)
    }
}
