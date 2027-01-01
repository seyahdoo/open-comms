package com.seyahdoo.opencomms

import android.Manifest.permission.BLUETOOTH_CONNECT
import android.Manifest.permission.CAMERA
import android.Manifest.permission.POST_NOTIFICATIONS
import android.Manifest.permission.RECORD_AUDIO
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.result.contract.ActivityResultContracts.RequestMultiplePermissions
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.activity.result.contract.ActivityResultContracts.StartActivityForResult
import androidx.core.content.ContextCompat
import androidx.core.graphics.ColorUtils
import androidx.core.graphics.toColorInt
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import org.json.JSONObject

/** Shows the page of the server. What the two tell each other is in web/src/native.ts. */
class MainActivity : ComponentActivity() {
    private lateinit var frame: FrameLayout
    private lateinit var web: WebView
    private lateinit var problem: View

    private var page: JavaScriptReplyProxy? = null
    /** Whether the page is signed in and can open channels. */
    private var ready = false
    /** What the page should do once it is ready. */
    private var pending: JSONObject? = null
    /** Whether the page, and not an earlier start of the app, asked for notifications. */
    private var subscribing = false

    private var fullScreen: View? = null
    private var fullScreenClosed: WebChromeClient.CustomViewCallback? = null

    private val server: Uri = Uri.parse(BuildConfig.SERVER_URL)
    private val main = Handler(Looper.getMainLooper())

    // Media

    private var mediaRequest: PermissionRequest? = null
    private val askForMedia = registerForActivityResult(RequestMultiplePermissions()) {
        mediaRequest?.let(::answerMedia)
        mediaRequest = null
    }

    private fun has(permission: String) =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private fun requestMedia(request: PermissionRequest) {
        if (!isServer(request.origin)) return request.deny()
        val needed = buildList {
            if (PermissionRequest.RESOURCE_AUDIO_CAPTURE in request.resources) {
                add(RECORD_AUDIO)
                // Without it, headsets cannot be chosen. The answer does not matter for the rest.
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) add(BLUETOOTH_CONNECT)
            }
            if (PermissionRequest.RESOURCE_VIDEO_CAPTURE in request.resources) add(CAMERA)
        }.filterNot(::has)
        if (needed.isEmpty()) return answerMedia(request)
        mediaRequest?.deny()
        mediaRequest = request
        askForMedia.launch(needed.toTypedArray())
    }

    private fun answerMedia(request: PermissionRequest) {
        val allowed = request.resources.filter {
            when (it) {
                PermissionRequest.RESOURCE_AUDIO_CAPTURE -> has(RECORD_AUDIO)
                PermissionRequest.RESOURCE_VIDEO_CAPTURE -> has(CAMERA)
                else -> false
            }
        }
        if (allowed.size == request.resources.size) request.grant(allowed.toTypedArray())
        else request.deny()
    }

    // Files

    private var chosenFiles: ValueCallback<Array<Uri>>? = null
    private val chooseFiles = registerForActivityResult(StartActivityForResult()) { result ->
        val clip = result.data?.clipData
        // The usual way to read the answer only knows about a single file.
        val several = clip?.let { List(it.itemCount) { i -> it.getItemAt(i).uri }.toTypedArray() }
        val files = several ?: WebChromeClient.FileChooserParams.parseResult(result.resultCode, result.data)
        chosenFiles?.onReceiveValue(files)
        chosenFiles = null
    }

    private fun download(address: String, disposition: String?, kind: String?) {
        if (!isServer(Uri.parse(address))) return
        val name = URLUtil.guessFileName(address, disposition, kind)
        val request = DownloadManager.Request(Uri.parse(address))
            .addRequestHeader("Cookie", CookieManager.getInstance().getCookie(address))
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        getSystemService(DownloadManager::class.java).enqueue(request)
        Toast.makeText(this, "Saving $name", Toast.LENGTH_SHORT).show()
    }

    // Notifications

    private var pushKey: String? = null
    private val askForNotifications = registerForActivityResult(RequestPermission()) { allowed ->
        if (allowed) register()
        else subscribed(null, "Notifications are blocked. Allow them for Open Comms in the settings of your phone")
    }
    private val noAnswer = Runnable {
        subscribed(null, "The notification service of your phone does not answer. Try again later")
    }

    private fun subscribe(key: String) {
        pushKey = key
        subscribing = true
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !has(POST_NOTIFICATIONS)) {
            askForNotifications.launch(POST_NOTIFICATIONS)
        } else {
            register()
        }
    }

    private fun register() {
        main.postDelayed(noAnswer, 20_000)
        PushReceiver.register(this, pushKey ?: return)
    }

    /** The answer to a page that wants to turn notifications on. */
    fun subscribed(subscription: JSONObject?, problem: String?) {
        if (!subscribing) return
        subscribing = false
        main.removeCallbacks(noAnswer)
        send(JSONObject().put("type", "subscribed").putOpt("subscription", subscription).putOpt("problem", problem))
    }

    // The page

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        Notifications.prepare(this)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        WindowCompat.setDecorFitsSystemWindows(window, false)

        frame = FrameLayout(this)
        setContentView(frame)
        web = createPage()
        problem = createProblem()
        frame.addView(web, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        frame.addView(problem, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        ViewCompat.setOnApplyWindowInsetsListener(frame) { view, insets ->
            val kinds = WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or
                WindowInsetsCompat.Type.ime()
            val bars = insets.getInsets(kinds)
            if (fullScreen == null) view.updatePadding(bars.left, bars.top, bars.right, bars.bottom)
            else view.updatePadding(0, 0, 0, 0)
            WindowInsetsCompat.CONSUMED // The page must not leave the same space free again.
        }
        showColor(getColor(R.color.brand))

        onBackPressedDispatcher.addCallback(this) {
            if (fullScreen != null) return@addCallback leaveFullScreen()
            // Goes back in the page, or puts the app away without ending the call.
            web.evaluateJavascript(GO_BACK) { if (it != "true") moveTaskToBack(true) }
        }

        web.loadUrl(BuildConfig.SERVER_URL)
        handle(intent)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createPage() = WebView(this).apply {
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.userAgentString += " OpenComms/${BuildConfig.VERSION_NAME}"
        webViewClient = Client()
        webChromeClient = Chrome()
        setDownloadListener { address, _, disposition, kind, _ -> download(address, disposition, kind) }
        val origin = BuildConfig.SERVER_URL
        WebViewCompat.addWebMessageListener(this, "openCommsApp", setOf(origin)) { _, message, _, isMain, reply ->
            if (!isMain) return@addWebMessageListener
            page = reply
            receive(JSONObject(message.data ?: return@addWebMessageListener))
        }
    }

    private fun createProblem() = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER
        setBackgroundColor(getColor(R.color.brand))
        visibility = View.GONE
        val label = TextView(context).apply {
            text = "Cannot reach ${server.host}"
            textSize = 18f
            setTextColor(Color.WHITE)
            setPadding(0, 0, 0, 48)
        }
        val button = Button(context).apply {
            text = "Try again"
            setOnClickListener { web.reload() }
        }
        addView(label, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
        addView(button, LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT))
    }

    private fun isServer(address: Uri) =
        address.scheme == server.scheme && address.authority.orEmpty().trimEnd('/') == server.authority

    private fun receive(message: JSONObject) {
        when (message.getString("type")) {
            "ready" -> {
                ready = true
                pending?.let(::send)
                pending = null
            }
            "theme" -> parseColor(message.getString("color"))?.let(::showColor)
            "call" -> CallService.show(
                this,
                CallService.Call(
                    message.getString("name"),
                    message.getBoolean("microphone") && has(RECORD_AUDIO),
                    message.getBoolean("earpiece"),
                ),
            )
            "call_ended" -> CallService.end()
            "subscribe" -> subscribe(message.getString("key"))
            "unsubscribe" -> PushReceiver.unregister(this)
        }
    }

    private fun send(message: JSONObject) {
        page?.postMessage(message.toString())
    }

    fun hangUp() = send(JSONObject().put("type", "hang_up"))

    /** Styles always describe a colour as `rgb(1, 2, 3)`. */
    private fun parseColor(text: String): Int? {
        val parts = Regex("[0-9.]+").findAll(text).mapNotNull { it.value.toFloatOrNull()?.toInt() }.toList()
        if (text.startsWith("#")) return runCatching { text.toColorInt() }.getOrNull()
        return if (parts.size >= 3) Color.rgb(parts[0], parts[1], parts[2]) else null
    }

    /** Behind the bars of the phone. */
    private fun showColor(color: Int) {
        frame.setBackgroundColor(color)
        val light = ColorUtils.calculateLuminance(color) > 0.5
        WindowCompat.getInsetsController(window, frame).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    // Opened from a notification

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    private fun handle(intent: Intent) {
        val channel = intent.getStringExtra(CHANNEL) ?: return
        val answer = intent.getBooleanExtra(ANSWER, false)
        // Otherwise it would happen again when the system starts the app anew.
        intent.removeExtra(CHANNEL)
        if (answer) Notifications.stopRinging(this, channel)
        val message = JSONObject().put("type", if (answer) "answer" else "open").put("channel", channel)
        if (ready) send(message) else pending = message
    }

    override fun onStart() {
        super.onStart()
        // The page shows who is calling, and rings by itself.
        Notifications.stopRinging(this)
    }

    override fun onStop() {
        super.onStop()
        CookieManager.getInstance().flush()
        // The page is not paused here, so that calls go on.
    }

    override fun onDestroy() {
        if (current === this) current = null
        CallService.end()
        frame.removeAllViews()
        web.destroy()
        super.onDestroy()
    }

    private fun leaveFullScreen() {
        frame.removeView(fullScreen ?: return)
        fullScreen = null
        fullScreenClosed?.onCustomViewHidden()
        WindowCompat.getInsetsController(window, frame).show(WindowInsetsCompat.Type.systemBars())
        ViewCompat.requestApplyInsets(frame)
    }

    private inner class Client : WebViewClient() {
        private var failed = false

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (isServer(request.url)) return false
            // Links lead to the browser, or to the app that is for them.
            if (request.url.scheme in listOf("http", "https", "mailto", "tel")) {
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, request.url))
                } catch (_: ActivityNotFoundException) {
                    Toast.makeText(this@MainActivity, "No app can open this link", Toast.LENGTH_SHORT).show()
                }
            }
            return true
        }

        override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
            failed = false
            ready = false
            page = null
            CallService.end()
        }

        override fun onPageFinished(view: WebView, url: String) {
            problem.visibility = if (failed) View.VISIBLE else View.GONE
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) failed = true
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (request.isForMainFrame) failed = true
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            recreate()
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) = requestMedia(request)

        override fun onShowFileChooser(
            view: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: FileChooserParams,
        ): Boolean {
            chosenFiles?.onReceiveValue(null)
            chosenFiles = callback
            val intent = params.createIntent()
            if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
            try {
                chooseFiles.launch(intent)
            } catch (_: ActivityNotFoundException) {
                chosenFiles = null
                return false
            }
            return true
        }

        override fun onShowCustomView(view: View, callback: CustomViewCallback) {
            fullScreen = view
            fullScreenClosed = callback
            view.setBackgroundColor(Color.BLACK)
            frame.addView(view, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
            WindowCompat.getInsetsController(window, frame).hide(WindowInsetsCompat.Type.systemBars())
            ViewCompat.requestApplyInsets(frame)
        }

        override fun onHideCustomView() = leaveFullScreen()
    }

    companion object {
        private const val CHANNEL = "channel"
        private const val ANSWER = "answer"
        private const val GO_BACK =
            // Servers that were not updated yet only know how to close windows.
            "window.openCommsBack ? openCommsBack() : " +
                "(d => { const last = d[d.length - 1]; last?.close(); return !!last })(document.querySelectorAll('dialog[open]'))"

        /** The one that is open, if any. */
        var current: MainActivity? = null
            private set

        /** Opens a channel, or answers a call there. */
        fun intent(context: Context, channel: String?, answer: Boolean = false): Intent =
            Intent(context, MainActivity::class.java)
                // Makes the intents for several channels different from each other.
                .setData(channel?.let { Uri.parse("open-comms:$it?answer=$answer") })
                .putExtra(CHANNEL, channel)
                .putExtra(ANSWER, answer)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
}
