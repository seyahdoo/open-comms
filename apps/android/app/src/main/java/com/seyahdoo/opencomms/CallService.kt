package com.seyahdoo.opencomms

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat

/**
 * Runs during a call. The call itself is in the page; this tells the system to leave the app and its
 * microphone alone, which takes a notification, and turns the screen off at the ear.
 */
class CallService : Service() {
    data class Call(val name: String, val microphone: Boolean, val earpiece: Boolean)

    private var nearEar: PowerManager.WakeLock? = null
    /** Whether it was told to stop. A new one may be starting by the time that has happened. */
    private var stopped = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val power = getSystemService(PowerManager::class.java)
        if (power.isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) {
            nearEar = power.newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "open-comms:ear")
                .apply { setReferenceCounted(false) }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == HANG_UP) MainActivity.current?.hangUp()
        // Starts can still arrive afterwards, which the new one takes care of.
        if (!stopped) update()
        return START_NOT_STICKY
    }

    private fun update() {
        // The system wants to see the notification even when the call is over by now.
        val now = call ?: Call("Open Comms", microphone = false, earpiece = false)
        val type = when {
            now.microphone && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R ->
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            else -> ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        }
        try {
            showNotification(now, type)
        } catch (e: RuntimeException) {
            // For example, the app left the screen before the call was there. Without any
            // notification, the system would end the app.
            Log.w("OpenComms", "The microphone may stop in the background", e)
            showNotification(now, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK)
        }
        running = this
        if (now.earpiece) nearEar?.acquire(LONGEST_CALL)
        else if (nearEar?.isHeld == true) nearEar?.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY)
        if (call == null) stop()
    }

    private fun stop() {
        stopped = true
        running = null
        stopSelf()
    }

    private fun showNotification(now: Call, type: Int) =
        ServiceCompat.startForeground(this, Notifications.CALL_ID, Notifications.call(this, now.name), type)

    override fun onDestroy() {
        if (running === this) running = null
        if (nearEar?.isHeld == true) nearEar?.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY)
        super.onDestroy()
    }

    companion object {
        private const val HANG_UP = "hang_up"
        private const val LONGEST_CALL = 12 * 60 * 60 * 1000L

        /** Only once it has its notification. The system ends apps that stop a service before that. */
        private var running: CallService? = null
        private var call: Call? = null

        fun show(context: Context, now: Call) {
            call = now
            val service = running
            if (service != null) return service.update()
            try {
                ContextCompat.startForegroundService(context, Intent(context, CallService::class.java))
            } catch (e: IllegalStateException) {
                Log.w("OpenComms", "The call may stop in the background", e)
            }
        }

        fun end() {
            if (call == null) return
            call = null
            // One that is only just starting ends by itself.
            running?.stop()
        }

        fun hangUp(context: Context): Intent = Intent(context, CallService::class.java).setAction(HANG_UP)
    }
}
