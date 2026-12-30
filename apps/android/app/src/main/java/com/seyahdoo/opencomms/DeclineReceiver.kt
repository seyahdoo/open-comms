package com.seyahdoo.opencomms

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.util.Log
import android.webkit.CookieManager
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

/** Tells the caller that nobody will answer, without opening the app. */
class DeclineReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val channel = intent.getStringExtra(CHANNEL) ?: return
        Notifications.stopRinging(context, channel)
        // The page is signed in, and so is whoever has its cookies.
        val cookies = CookieManager.getInstance().getCookie(BuildConfig.SERVER_URL) ?: return
        val result = goAsync()
        thread {
            try {
                val address = URL("${BuildConfig.SERVER_URL}/api/channels/$channel/ring")
                val request = address.openConnection() as HttpURLConnection
                request.requestMethod = "DELETE"
                request.connectTimeout = 5_000
                request.readTimeout = 4_000
                request.setRequestProperty("Cookie", cookies)
                request.responseCode // Sends it.
                request.disconnect()
            } catch (e: IOException) {
                Log.w("OpenComms", "Could not decline the call", e)
            } finally {
                result.finish()
            }
        }
    }

    companion object {
        private const val CHANNEL = "channel"

        fun intent(context: Context, channel: String): Intent =
            Intent(context, DeclineReceiver::class.java)
                // The system would otherwise take the calls of two channels for the same.
                .setAction("decline:$channel")
                .putExtra(CHANNEL, channel)
    }
}
