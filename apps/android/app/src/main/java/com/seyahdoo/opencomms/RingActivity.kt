package com.seyahdoo.opencomms

import android.app.KeyguardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity

/** Fills a locked screen while someone calls. It shows nothing of the app but their name. */
class RingActivity : ComponentActivity() {
    private val channel get() = intent.getStringExtra(CHANNEL).orEmpty()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        show()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        show()
    }

    private fun show() {
        val name = TextView(this).apply {
            text = intent.getStringExtra(NAME)
            textSize = 32f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
        }
        val calling = TextView(this).apply {
            text = "is calling"
            textSize = 18f
            gravity = Gravity.CENTER
            setTextColor(Color.WHITE)
            setPadding(0, 0, 0, 160)
        }
        val decline = button("Decline", R.color.decline) {
            sendBroadcast(DeclineReceiver.intent(this, channel))
        }
        val answer = button("Answer", R.color.answer, ::answer)
        val buttons = LinearLayout(this).apply {
            gravity = Gravity.CENTER
            val size = LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f).apply { setMargins(48, 0, 48, 0) }
            addView(decline, size)
            addView(answer, size)
        }
        setContentView(
            LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                setBackgroundColor(getColor(R.color.brand))
                listOf(name, calling, buttons).forEach { addView(it, MATCH_PARENT, WRAP_CONTENT) }
            },
        )
    }

    private fun button(label: String, color: Int, action: () -> Unit) = Button(this).apply {
        text = label
        textSize = 18f
        isAllCaps = false
        setTextColor(Color.WHITE)
        setPadding(0, 40, 0, 40)
        background = GradientDrawable().apply {
            cornerRadius = 200f
            setColor(getColor(color))
        }
        setOnClickListener { action() }
    }

    /** Asks for the code of the phone first, because the app shows everything. */
    private fun answer() {
        val open = MainActivity.intent(this, channel, answer = true)
        val lock = getSystemService(KeyguardManager::class.java)
        if (!lock.isKeyguardLocked) return startActivity(open)
        lock.requestDismissKeyguard(
            this,
            object : KeyguardManager.KeyguardDismissCallback() {
                override fun onDismissSucceeded() = startActivity(open)
            },
        )
    }

    override fun onDestroy() {
        if (current === this) current = null
        super.onDestroy()
    }

    companion object {
        private const val NAME = "name"
        private const val CHANNEL = "channel"

        private var current: RingActivity? = null

        fun intent(context: Context, name: String, channel: String): Intent =
            Intent(context, RingActivity::class.java)
                .putExtra(NAME, name)
                .putExtra(CHANNEL, channel)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

        fun close(channel: String?) {
            current?.takeIf { channel == null || it.channel == channel }?.finish()
        }
    }
}
