package com.seyahdoo.opencomms

import android.Manifest.permission.POST_NOTIFICATIONS
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.RingtoneManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.content.ContextCompat

/** Everything that the app shows outside of its own window. */
object Notifications {
    const val CALL_ID = 1
    private const val MESSAGE_ID = 2
    private const val RING_ID = 3

    private const val MESSAGES = "messages"
    private const val RINGING = "ringing"
    private const val CALL = "call"

    /** As long as the server lets it ring. */
    private const val RING_FOR = 45_000L

    /** The kinds of notifications that people find in the settings of the phone. */
    fun prepare(context: Context) {
        val ringtone = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
        val messages = NotificationChannel(MESSAGES, "Messages", NotificationManager.IMPORTANCE_HIGH)
        val ringing = NotificationChannel(RINGING, "Incoming calls", NotificationManager.IMPORTANCE_HIGH).apply {
            setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE), ringtone)
            enableVibration(true)
            vibrationPattern = longArrayOf(0, 1000, 1000)
        }
        val call = NotificationChannel(CALL, "During a call", NotificationManager.IMPORTANCE_LOW)
        context.getSystemService(NotificationManager::class.java)
            .createNotificationChannels(listOf(messages, ringing, call))
    }

    private fun open(context: Context, intent: Intent): PendingIntent =
        PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)

    /** For [CallService]. */
    fun call(context: Context, name: String): Notification {
        val hangUp = PendingIntent.getService(context, 0, CallService.hangUp(context), PendingIntent.FLAG_IMMUTABLE)
        val person = Person.Builder().setName(name.ifBlank { "Call" }).build()
        return NotificationCompat.Builder(context, CALL)
            .setSmallIcon(R.drawable.badge)
            .setColor(context.getColor(R.color.brand))
            .setContentTitle(name)
            .setContentText("In a call")
            .setContentIntent(open(context, MainActivity.intent(context, null)))
            .setStyle(NotificationCompat.CallStyle.forOngoingCall(person, hangUp))
            .setOngoing(true)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    /** One with the same tag is replaced. */
    fun message(context: Context, title: String, body: String, channel: String, tag: String) {
        val notification = NotificationCompat.Builder(context, MESSAGES)
            .setSmallIcon(R.drawable.badge)
            .setColor(context.getColor(R.color.brand))
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setContentIntent(open(context, MainActivity.intent(context, channel)))
            .setAutoCancel(true)
            .build()
        show(context, tag, MESSAGE_ID, notification)
    }

    fun ring(context: Context, name: String, channel: String) {
        val decline = PendingIntent.getBroadcast(
            context,
            0,
            DeclineReceiver.intent(context, channel),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val answer = open(context, MainActivity.intent(context, channel, answer = true))
        val person = Person.Builder().setName(name).setImportant(true).build()
        val notification = NotificationCompat.Builder(context, RINGING)
            .setSmallIcon(R.drawable.badge)
            .setColor(context.getColor(R.color.brand))
            .setContentTitle(name)
            .setContentText("Incoming call")
            .setContentIntent(open(context, MainActivity.intent(context, channel)))
            .setFullScreenIntent(open(context, RingActivity.intent(context, name, channel)), true)
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(person, decline, answer))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setOngoing(true)
            .setTimeoutAfter(RING_FOR)
            .build()
        // Goes on until someone answers or it is taken away.
        notification.flags = notification.flags or Notification.FLAG_INSISTENT
        show(context, channel, RING_ID, notification)
    }

    /** In one channel, or everywhere. */
    fun stopRinging(context: Context, channel: String? = null) {
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.activeNotifications
            .filter { it.id == RING_ID && (channel == null || it.tag == channel) }
            .forEach { manager.cancel(it.tag, it.id) }
        RingActivity.close(channel)
    }

    @SuppressLint("MissingPermission")
    private fun show(context: Context, tag: String, id: Int, notification: Notification) {
        // Older versions do not know this permission and count it as granted.
        val manager = NotificationManagerCompat.from(context)
        val allowed = android.os.Build.VERSION.SDK_INT < 33 ||
            ContextCompat.checkSelfPermission(context, POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        if (allowed) manager.notify(tag, id, notification)
    }
}
