
package netvera.com.netchat

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.Dialog
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Environment
import android.os.Build
import android.view.Gravity
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.GeolocationPermissions
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView
import android.widget.Toast
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.ComponentActivity

class MainActivity : ComponentActivity() {

    private lateinit var webView: WebView

    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var pendingWebPermission: PermissionRequest? = null
    private var mediaDialog: Dialog? = null

    // Push notifications (see NetChatPush.kt)
    @Volatile private var trustedPage = false
    @Volatile private var pendingChatId: String? = null
    @Volatile private var pendingTarget: String? = null
    private val notificationPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    // WebView geolocation permission handling
    private var pendingGeoCallback: GeolocationPermissions.Callback? = null
    private var pendingGeoOrigin: String? = null

    // File picker
    private val filePicker =
        registerForActivityResult(
            ActivityResultContracts.StartActivityForResult()
        ) { result ->

            val data =
                if (result.resultCode == Activity.RESULT_OK)
                    result.data
                else null

            val clip = data?.clipData
            val single = data?.data

            val uris: Array<Uri>? = when {
                clip != null ->
                    (0 until clip.itemCount)
                        .mapNotNull { i -> clip.getItemAt(i).uri }
                        .toTypedArray()

                single != null -> arrayOf(single)

                else -> null
            }

            fileChooserCallback?.onReceiveValue(uris)
            fileChooserCallback = null
        }

    // Camera and microphone permissions
    private val mediaPermissionLauncher =
        registerForActivityResult(
            ActivityResultContracts.RequestMultiplePermissions()
        ) { grants ->

            val request = pendingWebPermission
            pendingWebPermission = null

            if (request != null) {

                val allowed = request.resources.all { resource ->

                    when (resource) {

                        PermissionRequest.RESOURCE_AUDIO_CAPTURE ->
                            grants[Manifest.permission.RECORD_AUDIO] == true ||
                            checkSelfPermission(
                                Manifest.permission.RECORD_AUDIO
                            ) == PackageManager.PERMISSION_GRANTED

                        PermissionRequest.RESOURCE_VIDEO_CAPTURE ->
                            grants[Manifest.permission.CAMERA] == true ||
                            checkSelfPermission(
                                Manifest.permission.CAMERA
                            ) == PackageManager.PERMISSION_GRANTED

                        else -> false
                    }
                }

                if (allowed) {
                    request.grant(request.resources)
                } else {
                    request.deny()
                }
            }
        }

    // Android location permission launcher
    private val locationPermissionLauncher =
        registerForActivityResult(
            ActivityResultContracts.RequestMultiplePermissions()
        ) { grants ->

            val origin = pendingGeoOrigin
            val callback = pendingGeoCallback

            pendingGeoOrigin = null
            pendingGeoCallback = null

            val locationGranted =
                grants[Manifest.permission.ACCESS_FINE_LOCATION] == true ||
                grants[Manifest.permission.ACCESS_COARSE_LOCATION] == true ||
                checkSelfPermission(
                    Manifest.permission.ACCESS_FINE_LOCATION
                ) == PackageManager.PERMISSION_GRANTED ||
                checkSelfPermission(
                    Manifest.permission.ACCESS_COARSE_LOCATION
                ) == PackageManager.PERMISSION_GRANTED

            if (callback != null && origin != null) {
                callback.invoke(
                    origin,
                    locationGranted,
                    false
                )
            }
        }

    // First launch: ask once for everything calls, rooms and alerts need.
    private val startupPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { }

    private fun requestStartupPermissions() {
        val prefs = getSharedPreferences("netchat_startup", MODE_PRIVATE)
        if (prefs.getBoolean("asked_permissions", false)) return

        val wanted = mutableListOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= 33) wanted.add(Manifest.permission.POST_NOTIFICATIONS)

        val missing = wanted.filter {
            checkSelfPermission(it) != android.content.pm.PackageManager.PERMISSION_GRANTED
        }
        prefs.edit().putBoolean("asked_permissions", true).apply()
        if (missing.isNotEmpty()) startupPermissionLauncher.launch(missing.toTypedArray())
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        webView = WebView(this)
        setContentView(webView)
        if (savedInstanceState == null) requestStartupPermissions()

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)

        webView.settings.javaScriptEnabled = true

        // Enable GPS/geolocation inside Android WebView
        webView.settings.setGeolocationEnabled(true)

        webView.settings.domStorageEnabled = true
        webView.settings.databaseEnabled = true
        webView.settings.allowFileAccess = false
        webView.settings.allowContentAccess = true
        webView.settings.javaScriptCanOpenWindowsAutomatically = false
        webView.settings.setSupportMultipleWindows(false)
        webView.settings.mediaPlaybackRequiresUserGesture = false

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            webView.settings.safeBrowsingEnabled = true
        }

        webView.settings.userAgentString =
            webView.settings.userAgentString + " NetChatAndroid/1.0.0"

        webView.addJavascriptInterface(BiometricBridge(this, webView), "NetChatBio")
        webView.addJavascriptInterface(
            ShareBridge(),
            "NetChatNative"
        )

        webView.addJavascriptInterface(
            PushBridge(),
            "NetChatPushNative"
        )

        webView.webViewClient = object : WebViewClient() {

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {

                val uri = request.url
                val host = uri.host.orEmpty()

                if (
                    uri.scheme == "https" &&
                    host == "netvera001.github.io" &&
                    uri.path.orEmpty().startsWith("/NetChat-/")
                ) {
                    return false
                }

                val kind = mediaKind(uri)

                if (kind != null) {
                    showMediaViewer(uri.toString(), kind)
                    return true
                }

                if (
                    uri.scheme == "http" ||
                    uri.scheme == "https" ||
                    uri.scheme == "mailto" ||
                    uri.scheme == "tel"
                ) {
                    return try {
                        startActivity(Intent(Intent.ACTION_VIEW, uri))
                        true
                    } catch (_: ActivityNotFoundException) {
                        true
                    }
                }

                return true
            }

            override fun onPageStarted(
                view: WebView?,
                url: String?,
                favicon: Bitmap?
            ) {
                super.onPageStarted(view, url, favicon)
                trustedPage = isNetChatPage(url)
                window.clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
                injectShare(view, url)
            }

            override fun onPageFinished(
                view: WebView?,
                url: String?
            ) {
                super.onPageFinished(view, url)
                injectShare(view, url)
            }
        }

        webView.webChromeClient = object : WebChromeClient() {

            // LOCATION PERMISSION HANDLER
            override fun onGeolocationPermissionsShowPrompt(
                origin: String,
                callback: GeolocationPermissions.Callback
            ) {

                runOnUiThread {

                    val uri = Uri.parse(origin)

                    // Only allow the official NetChat website
                    if (
                        uri.scheme != "https" ||
                        !uri.host.equals(
                            "netvera001.github.io",
                            ignoreCase = true
                        )
                    ) {
                        callback.invoke(origin, false, false)
                        return@runOnUiThread
                    }

                    val fineGranted =
                        checkSelfPermission(
                            Manifest.permission.ACCESS_FINE_LOCATION
                        ) == PackageManager.PERMISSION_GRANTED

                    val coarseGranted =
                        checkSelfPermission(
                            Manifest.permission.ACCESS_COARSE_LOCATION
                        ) == PackageManager.PERMISSION_GRANTED

                    // Location permission already granted
                    if (fineGranted || coarseGranted) {
                        callback.invoke(origin, true, false)
                        return@runOnUiThread
                    }

                    // Close any previous pending request
                    pendingGeoCallback?.invoke(
                        pendingGeoOrigin,
                        false,
                        false
                    )

                    pendingGeoOrigin = origin
                    pendingGeoCallback = callback

                    // Request Android GPS permissions
                    locationPermissionLauncher.launch(
                        arrayOf(
                            Manifest.permission.ACCESS_FINE_LOCATION,
                            Manifest.permission.ACCESS_COARSE_LOCATION
                        )
                    )
                }
            }

            // FILE UPLOAD HANDLER
            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams
            ): Boolean {

                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = callback

                return try {
                    val intent = params.createIntent()

                    // createIntent() drops the page's "multiple" attribute and all
                    // but the first accepted type, so both have to be added back.
                    if (params.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                    val types = params.acceptTypes
                        .flatMap { it.split(",") }
                        .map { it.trim() }
                        .filter { it.contains("/") }
                    if (types.size > 1) {
                        intent.type = "*/*"
                        intent.putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
                    }

                    filePicker.launch(intent)
                    true
                } catch (_: Exception) {
                    fileChooserCallback = null
                    false
                }
            }

            // CAMERA AND MICROPHONE HANDLER
            override fun onPermissionRequest(
                request: PermissionRequest
            ) {

                runOnUiThread {

                    val needed = mutableListOf<String>()

                    if (
                        request.resources.contains(
                            PermissionRequest.RESOURCE_AUDIO_CAPTURE
                        ) &&
                        checkSelfPermission(
                            Manifest.permission.RECORD_AUDIO
                        ) != PackageManager.PERMISSION_GRANTED
                    ) {
                        needed.add(Manifest.permission.RECORD_AUDIO)
                    }

                    if (
                        request.resources.contains(
                            PermissionRequest.RESOURCE_VIDEO_CAPTURE
                        ) &&
                        checkSelfPermission(
                            Manifest.permission.CAMERA
                        ) != PackageManager.PERMISSION_GRANTED
                    ) {
                        needed.add(Manifest.permission.CAMERA)
                    }

                    if (needed.isEmpty()) {
                        request.grant(request.resources)
                    } else {
                        pendingWebPermission = request
                        mediaPermissionLauncher.launch(needed.toTypedArray())
                    }
                }
            }

            override fun onPermissionRequestCanceled(
                request: PermissionRequest
            ) {
                if (pendingWebPermission == request) {
                    pendingWebPermission = null
                }
            }
        }

        // DOWNLOAD HANDLER
        webView.setDownloadListener(
            DownloadListener { url, userAgent, contentDisposition, mimeType, _ ->

                try {

                    val request =
                        DownloadManager.Request(Uri.parse(url))
                            .setMimeType(mimeType)
                            .addRequestHeader("User-Agent", userAgent)
                            .addRequestHeader(
                                "Cookie",
                                CookieManager.getInstance().getCookie(url).orEmpty()
                            )
                            .setTitle("NetChat download")
                            .setDescription("Downloading from NetChat")
                            .setNotificationVisibility(
                                DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED
                            )
                            .setDestinationInExternalPublicDir(
                                Environment.DIRECTORY_DOWNLOADS,
                                "NetChat-update.apk"
                            )

                    (getSystemService(DOWNLOAD_SERVICE) as DownloadManager)
                        .enqueue(request)

                    Toast.makeText(
                        this,
                        "Download started. Open the download notification when it finishes.",
                        Toast.LENGTH_LONG
                    ).show()

                } catch (_: Exception) {

                    Toast.makeText(
                        this,
                        "Could not start the download. Please try again.",
                        Toast.LENGTH_LONG
                    ).show()
                }
            }
        )

        // RESTORE OR LOAD NETCHAT
        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState)
        } else {
            webView.loadUrl(APP_URL)
        }

        // BACK BUTTON
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {

                override fun handleOnBackPressed() {
                    if (callActive) {
                        moveTaskToBack(true)   // Back never ends a call
                    } else if (webView.canGoBack()) {
                        webView.goBack()
                    } else {
                        finish()
                    }
                }
            }
        )

        if (savedInstanceState == null) {
            checkForUpdate()
        }

        // PUSH NOTIFICATIONS
        NetChatPush.ensureChannel(this)
        NetChatPush.tokenListener = {
            runOnUiThread { callPushScript(JS_PUSH_TOKEN_EVENT) }
        }
        NetChatPush.fetchToken(applicationContext) {
            runOnUiThread { callPushScript(JS_PUSH_TOKEN_EVENT) }
        }
        handlePushIntent(intent)
    }

    @Volatile private var callActive = false

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handlePushIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        NetChatPush.appInForeground = true
    }

    override fun onPause() {
        NetChatPush.appInForeground = false
        super.onPause()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        webView.saveState(outState)
        super.onSaveInstanceState(outState)
    }

    override fun onDestroy() {

        fileChooserCallback?.onReceiveValue(null)
        fileChooserCallback = null

        pendingWebPermission?.deny()
        pendingWebPermission = null

        pendingGeoCallback?.invoke(
            pendingGeoOrigin,
            false,
            false
        )

        pendingGeoCallback = null
        pendingGeoOrigin = null

        mediaDialog?.dismiss()

        NetChatPush.tokenListener = null
        NetChatPush.appInForeground = false

        webView.destroy()

        super.onDestroy()
    }

    // PUSH NOTIFICATION HELPERS
    private fun isNetChatPage(url: String?): Boolean {
        if (url == null) return false
        val u = Uri.parse(url)
        return u.scheme == "https" &&
            u.host == "netvera001.github.io" &&
            u.path.orEmpty().startsWith("/NetChat-/")
    }

    private fun callPushScript(js: String) {
        if (!trustedPage || isFinishing || isDestroyed) return
        webView.evaluateJavascript(js, null)
    }

    private fun handlePushIntent(intent: Intent?) {
        val i = intent ?: return
        // A channel post or a NetChat system message was tapped ("channel:<id>" / "inbox").
        val target = i.getStringExtra(NetChatPush.EXTRA_TARGET)
        if (target != null) {
            i.removeExtra(NetChatPush.EXTRA_TARGET)
            if (NetChatPush.isValidTarget(target)) {
                pendingTarget = target
                NetChatPush.cancelTarget(this, target)
                callPushScript(JS_PUSH_CHECK_PENDING)
            }
        }
        val id = i.getStringExtra(NetChatPush.EXTRA_CHAT_ID) ?: return
        i.removeExtra(NetChatPush.EXTRA_CHAT_ID)
        if (!NetChatPush.isValidId(id)) return
        pendingChatId = id
        NetChatPush.cancelChat(this, id)
        // The web page opens the conversation (now if it is ready, otherwise as soon as the user is signed in).
        callPushScript(JS_PUSH_CHECK_PENDING)
    }

    // Methods the NetChat web page (and only the NetChat origin) may call for push notifications.
    inner class PushBridge {

        @JavascriptInterface
        fun getPushInfo(): String {
            if (!trustedPage) return "{\"ready\":false}"
            return NetChatPush.info(applicationContext).toString()
        }

        @JavascriptInterface
        fun setActiveUser(uid: String?) {
            if (!trustedPage) return
            NetChatPush.setActiveUid(applicationContext, uid)
        }

        @JavascriptInterface
        fun clearActiveUser() {
            if (!trustedPage) return
            NetChatPush.setActiveUid(applicationContext, null)
            // Nothing meant for the previous account may stay in the notification shade.
            NetChatPush.cancelAll(applicationContext)
        }

        /** Live Rooms and calls: stop the screen timing out while one is open. */
        @JavascriptInterface
        fun setCallState(active: Boolean, video: Boolean) {
            if (!trustedPage) return
            runOnUiThread {
                callActive = active
                val service = Intent(this@MainActivity, CallService::class.java).putExtra("video", video)
                try {
                    if (active) androidx.core.content.ContextCompat.startForegroundService(this@MainActivity, service)
                    else stopService(service)
                } catch (e: Exception) { android.util.Log.w("NetChat", "call service", e) }
            }
        }

        @JavascriptInterface
        fun setKeepScreenOn(on: Boolean) {
            if (!trustedPage) return
            runOnUiThread {
                val flag = android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
                if (on) window.addFlags(flag) else window.clearFlags(flag)
            }
        }

        @JavascriptInterface
        fun requestNotificationPermission() {
            if (!trustedPage) return
            runOnUiThread {
                if (Build.VERSION.SDK_INT >= 33 &&
                    checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
                    PackageManager.PERMISSION_GRANTED
                ) {
                    try {
                        notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                    } catch (_: Exception) {
                    }
                }
            }
        }

        @JavascriptInterface
        fun refreshToken() {
            if (!trustedPage) return
            NetChatPush.fetchToken(applicationContext) {
                runOnUiThread { callPushScript(JS_PUSH_TOKEN_EVENT) }
            }
        }

        @JavascriptInterface
        fun consumePendingTarget(): String {
            if (!trustedPage) return ""
            val t = pendingTarget.orEmpty()
            pendingTarget = null
            return t
        }

        @JavascriptInterface
        fun consumePendingChat(): String {
            if (!trustedPage) return ""
            val id = pendingChatId.orEmpty()
            pendingChatId = null
            return id
        }
    }

    // UPDATE CHECK
    @Suppress("DEPRECATION")
    private fun installedVersionCode(): Long {

        val info = packageManager.getPackageInfo(packageName, 0)

        return if (Build.VERSION.SDK_INT >= 28) {
            info.longVersionCode
        } else {
            info.versionCode.toLong()
        }
    }

    private fun checkForUpdate() {

        if (
            (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        ) return

        Thread {

            try {

                val conn =
                    URL(UPDATE_INFO_URL).openConnection() as HttpURLConnection

                conn.connectTimeout = 8000
                conn.readTimeout = 8000
                conn.useCaches = false

                val text =
                    conn.inputStream.bufferedReader().use { it.readText() }

                conn.disconnect()

                val json = JSONObject(text)

                val latest = json.optLong("versionCode", 0L)

                if (latest > installedVersionCode()) {

                    val name = json.optString("versionName", "")
                    val notes = json.optString("notes", "")

                    runOnUiThread {
                        showUpdateDialog(name, notes)
                    }
                }

            } catch (_: Exception) {
                // No internet or no release yet: stay silent.
            }

        }.start()
    }

    private fun showUpdateDialog(
        name: String,
        notes: String
    ) {

        if (isFinishing || isDestroyed) return

        val message =
            if (notes.isBlank()) {
                "A new version of NetChat is ready."
            } else {
                "A new version of NetChat is ready.\n\n" + notes
            }

        AlertDialog.Builder(this)
            .setTitle(
                if (name.isBlank()) "Update available"
                else "Update available ($name)"
            )
            .setMessage(message)
            .setPositiveButton("Update") { _, _ ->

                try {
                    startActivity(
                        Intent(
                            Intent.ACTION_VIEW,
                            Uri.parse(UPDATE_APK_URL)
                        )
                    )
                } catch (_: ActivityNotFoundException) {
                }
            }
            .setNegativeButton("Later", null)
            .show()
    }

    // NATIVE SHARE SHEET
    inner class ShareBridge {

        // Saves an image (e.g. the "My QR code" card) into Pictures/NetChat. The WebView cannot download
        // blob: files, so the page hands the PNG over as base64. Returns true when the file was saved.
        @JavascriptInterface
        fun saveImage(
            fileName: String?,
            base64: String?,
            mime: String?
        ): Boolean {

            if (!trustedPage || base64.isNullOrBlank()) return false
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return false

            return try {

                val bytes = android.util.Base64.decode(base64, android.util.Base64.DEFAULT)
                val name = (fileName ?: "netchat-image.png")
                    .replace(Regex("[^A-Za-z0-9._-]"), "_")
                    .take(80)
                val type = mime?.takeIf { it.startsWith("image/") } ?: "image/png"

                val values = android.content.ContentValues().apply {
                    put(android.provider.MediaStore.MediaColumns.DISPLAY_NAME, name)
                    put(android.provider.MediaStore.MediaColumns.MIME_TYPE, type)
                    put(
                        android.provider.MediaStore.MediaColumns.RELATIVE_PATH,
                        Environment.DIRECTORY_PICTURES + "/NetChat"
                    )
                }

                val uri = contentResolver.insert(
                    android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                    values
                ) ?: return false

                val out = contentResolver.openOutputStream(uri) ?: return false
                out.use { it.write(bytes) }

                true

            } catch (_: Exception) {
                false
            }
        }

        @JavascriptInterface
        fun share(
            title: String?,
            text: String?,
            url: String?
        ) {

            runOnUiThread {

                val body =
                    listOf(text, url)
                        .filter { !it.isNullOrBlank() }
                        .joinToString("\n")

                if (body.isBlank()) return@runOnUiThread

                val send = Intent(Intent.ACTION_SEND).apply {

                    type = "text/plain"

                    if (!title.isNullOrBlank()) {
                        putExtra(Intent.EXTRA_SUBJECT, title)
                    }

                    putExtra(Intent.EXTRA_TEXT, body)
                }

                try {
                    startActivity(
                        Intent.createChooser(send, "Share via")
                    )
                } catch (_: ActivityNotFoundException) {
                }
            }
        }
    }

    private fun injectShare(
        view: WebView?,
        url: String?
    ) {

        if (view == null || url == null) return

        val u = Uri.parse(url)

        if (
            u.scheme == "https" &&
            u.host == "netvera001.github.io"
        ) {
            view.evaluateJavascript(SHARE_POLYFILL, null)
        }
    }

    // CLOUDINARY MEDIA VIEWER
    private fun mediaKind(uri: Uri): String? {

        if (
            uri.scheme != "https" ||
            uri.host != "res.cloudinary.com"
        ) return null

        val path = uri.path.orEmpty().lowercase()

        if (path.endsWith(".pdf")) return null

        return when {
            path.contains("/image/upload/") -> "image"
            path.contains("/video/upload/") -> "video"
            else -> null
        }
    }

    private fun showMediaViewer(
        url: String,
        kind: String
    ) {

        mediaDialog?.dismiss()

        val safe = url
            .replace("&", "&amp;")
            .replace("\"", "&quot;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")

        val tag =
            if (kind == "video") {
                "<video src=\"$safe\" controls playsinline style=\"max-width:100%;max-height:100%\"></video>"
            } else {
                "<img src=\"$safe\" style=\"max-width:100%;max-height:100%\">"
            }

        val html =
            "<html><head><meta name=\"viewport\" content=\"width=device-width, initial-scale=1, maximum-scale=5, user-scalable=yes\"></head>" +
            "<body style=\"margin:0;background:#000;display:flex;align-items:center;justify-content:center;height:100vh\">" +
            tag +
            "</body></html>"

        val dialog = Dialog(
            this,
            android.R.style.Theme_Black_NoTitleBar_Fullscreen
        )

        val viewer = WebView(this)

        viewer.setBackgroundColor(Color.BLACK)
        viewer.settings.useWideViewPort = true
        viewer.settings.setSupportZoom(true)
        viewer.settings.builtInZoomControls = true
        viewer.settings.displayZoomControls = false

        viewer.loadDataWithBaseURL(
            null,
            html,
            "text/html",
            "utf-8",
            null
        )

        val density = resources.displayMetrics.density

        val root = FrameLayout(this)

        root.addView(
            viewer,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        )

        val close = TextView(this).apply {

            text = "\u2715"
            setTextColor(Color.WHITE)
            textSize = 24f
            gravity = Gravity.CENTER
            setBackgroundColor(0x66000000)

            setOnClickListener {
                dialog.dismiss()
            }
        }

        val size = (52 * density).toInt()

        val lp = FrameLayout.LayoutParams(
            size,
            size,
            Gravity.TOP or Gravity.END
        )

        lp.topMargin = (32 * density).toInt()
        lp.rightMargin = (12 * density).toInt()

        root.addView(close, lp)

        dialog.setContentView(root)

        dialog.setOnDismissListener {
            viewer.destroy()
            if (mediaDialog === dialog) {
                mediaDialog = null
            }
        }

        mediaDialog = dialog
        dialog.show()
    }

    companion object {

        // PUSH: fixed scripts (no user data is ever concatenated into JavaScript)
        private const val JS_PUSH_TOKEN_EVENT =
            "window.dispatchEvent(new Event('netchat:push-token'))"

        private const val JS_PUSH_CHECK_PENDING =
            "window.NCPush&&window.NCPush.checkPending&&window.NCPush.checkPending()"

        // NETCHAT WEBSITE
        private const val APP_URL =
            "https://netvera001.github.io/NetChat-/index.html"

        // GITHUB RELEASE UPDATES
        private const val RELEASE_BASE =
            "https://github.com/Netvera001/NetChat-/releases/latest/download/"

        private const val UPDATE_INFO_URL =
            RELEASE_BASE + "version.json"

        private const val UPDATE_APK_URL =
            RELEASE_BASE + "NetChat.apk"

        // NATIVE SHARE POLYFILL
        private val SHARE_POLYFILL = """
            (function () {
              try {
                if (!window.NetChatNative || navigator.__ncShare) return;

                var hasFiles = function (d) {
                  return !!(d && d.files && d.files.length);
                };

                var share = function (d) {
                  d = d || {};

                  if (hasFiles(d)) {
                    return Promise.reject(
                      new TypeError("Sharing files is not supported")
                    );
                  }

                  try {
                    window.NetChatNative.share(
                      String(d.title || ""),
                      String(d.text || ""),
                      String(d.url || "")
                    );

                    return Promise.resolve();

                  } catch (e) {
                    return Promise.reject(e);
                  }
                };

                Object.defineProperty(
                  navigator,
                  "share",
                  {
                    value: share,
                    configurable: true,
                    writable: true
                  }
                );

                Object.defineProperty(
                  navigator,
                  "canShare",
                  {
                    value: function (d) {
                      return !!d && !hasFiles(d);
                    },
                    configurable: true,
                    writable: true
                  }
                );

                navigator.__ncShare = true;

              } catch (e) {}
            })();
        """.trimIndent()
    }
}
