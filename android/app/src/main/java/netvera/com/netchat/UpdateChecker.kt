package netvera.com.netchat

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import java.io.File
import java.security.MessageDigest
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import android.widget.TextView
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * Downloads a newer GitHub release silently, verifies it and opens Android's installer when safe.
 * The old browser dialog remains as a fallback (Android 6, or repeated failures).
 */
class UpdateChecker(
    private val activity: Activity,
    private val webView: WebView,
    private val isBusy: () -> Boolean
) {
    private val prefs = activity.applicationContext.getSharedPreferences("netchat_update", Context.MODE_PRIVATE)
    private val repo = activity.getString(R.string.update_repo)
    private val handler = Handler(Looper.getMainLooper())
    private var resumed = false
    private var handedOff = false // stops two queued offers opening the installer twice
    private var dialog: AlertDialog? = null
    private val retry = Runnable { offer() }

    private var pickedAt = 0L

    /** Counts uploads inside the page. Safe to call repeatedly. */
    fun watchUploads() = webView.evaluateJavascript(UPLOAD_JS, null)

    fun filePicked() {
        pickedAt = System.currentTimeMillis()
    }

    fun onResume() {
        if (activity.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) return
        resumed = true
        handedOff = false
        check()
        // Give startup and sign-in a moment before anything can appear.
        handler.removeCallbacks(retry)
        handler.postDelayed(retry, 5_000)
    }

    fun onPause() {
        resumed = false
        handler.removeCallbacks(retry)
    }

    fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        dialog?.dismiss()
    }

    private fun due(since: Long, interval: Long): Boolean {
        val age = System.currentTimeMillis() - since
        return age < 0 || age >= interval
    }

    private fun check() {
        if (working || !due(lastAttempt, CHECK_GAP)) return
        lastAttempt = System.currentTimeMillis()
        working = true
        Thread {
            try {
                val conn = URL("https://api.github.com/repos/$repo/releases/latest").openConnection() as HttpURLConnection
                try {
                    conn.connectTimeout = 8_000
                    conn.readTimeout = 8_000
                    conn.setRequestProperty("Accept", "application/vnd.github+json")
                    conn.setRequestProperty("User-Agent", "NetChat-Android")
                    if (conn.responseCode != 200) return@Thread
                    val release = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
                    val tag = release.getString("tag_name")
                    if (parse(tag) == null) return@Thread
                    val version = tag.trim().removePrefix("v").removePrefix("V")
                    prefs.edit().putString("latest", version).apply()
                    if (!isNewer(version, installedVersion())) {
                        updateDir().deleteRecursively()
                        return@Thread
                    }
                    if (Build.VERSION.SDK_INT >= 24) fetch(release, version)
                    handler.post { if (resumed) offer() }
                } finally {
                    conn.disconnect()
                }
            } catch (_: Exception) {
                // Offline or GitHub unavailable: stay silent and try again later.
            } finally {
                working = false
                handler.post { if (resumed) offer() }
            }
        }.start()
    }

    private fun installedVersion(): String =
        activity.packageManager.getPackageInfo(activity.packageName, 0).versionName ?: ""

    private fun offer() {
        handler.removeCallbacks(retry)
        if (!resumed || activity.isFinishing || activity.isDestroyed || dialog?.isShowing == true) return
        val latest = prefs.getString("latest", null) ?: return
        val installed = installedVersion()
        if (!isNewer(latest, installed)) return
        val apk = apkFile(latest)
        val browser = Build.VERSION.SDK_INT < 24 || failures(latest) >= MAX_TRIES
        if (browser) {
            if (latest == prefs.getString("later_version", null) && !due(prefs.getLong("later_at", 0), DAY)) return
        } else {
            if (!apk.exists()) return
            // Do not reopen the installer or settings straight after the user backs out.
            if (latest == prefs.getString("prompted", null) && !due(prefs.getLong("prompted_at", 0), DAY)) return
        }
        if (isBusy() || !due(pickedAt, QUIET)) {
            handler.postDelayed(retry, 30_000)
            return
        }
        // Calls, voice recording and unsent text are only known to the web page.
        webView.evaluateJavascript(BUSY_JS) { pageBusy ->
            if (!resumed || activity.isFinishing || handedOff || dialog?.isShowing == true) return@evaluateJavascript
            if (pageBusy != "false" || isBusy() || !due(pickedAt, QUIET)) {
                handler.removeCallbacks(retry)
                handler.postDelayed(retry, 30_000)
            } else {
                if (browser) show(latest, installed) else install(latest, apk)
            }
        }
    }

    private fun snooze(version: String) {
        prefs.edit().putString("later_version", version).putLong("later_at", System.currentTimeMillis()).apply()
    }

    private fun show(latest: String, installed: String) {
        val box = AlertDialog.Builder(activity, android.R.style.Theme_Material_Dialog_Alert)
            .setTitle("Update Available")
            .setMessage("NetChat v$latest is available. Tap Update to get the latest version.")
            .setNegativeButton("Later") { _, _ -> snooze(latest) }
            .setPositiveButton("Update") { _, _ ->
                snooze(latest)
                try {
                    val page = Uri.parse(
                        if (repo == REAL_REPO) PAGE else "https://github.com/$repo/releases/latest"
                    ).buildUpon().appendQueryParameter("v", installed).build()
                    activity.startActivity(Intent(Intent.ACTION_VIEW, page))
                } catch (_: Exception) {
                }
            }
            .setOnCancelListener { snooze(latest) }
            .create()
        box.setCanceledOnTouchOutside(false)
        box.show()
        box.window?.setBackgroundDrawable(GradientDrawable().apply {
            setColor(Color.parseColor("#0E1B28"))
            cornerRadius = 20 * activity.resources.displayMetrics.density
        })
        box.findViewById<TextView>(android.R.id.message)?.setTextColor(Color.parseColor("#EAF2FA"))
        box.getButton(AlertDialog.BUTTON_POSITIVE).setTextColor(Color.parseColor("#00D9FF"))
        box.getButton(AlertDialog.BUTTON_NEGATIVE).setTextColor(Color.parseColor("#9DB2C7"))
        dialog = box
    }

    private fun updateDir() = File(activity.cacheDir, "updates")

    private fun apkFile(version: String) = File(updateDir(), "NetChat-$version.apk")

    private fun failures(version: String) = prefs.getInt("fail_$version", 0)

    private fun failed(version: String) {
        prefs.edit().putInt("fail_$version", failures(version) + 1).apply()
    }

    /** Runs on the background thread. Only a fully verified file gets the final .apk name. */
    private fun fetch(release: JSONObject, version: String) {
        val target = apkFile(version)
        if (target.exists() || failures(version) >= MAX_TRIES) return
        val assets = release.getJSONArray("assets")
        val asset = (0 until assets.length()).map { assets.getJSONObject(it) }
            .firstOrNull { it.getString("name") == "NetChat.apk" } ?: return
        val digest = asset.optString("digest")
        if (!digest.startsWith("sha256:")) {
            failed(version) // cannot verify it, so never install it
            return
        }
        updateDir().deleteRecursively() // old versions and interrupted downloads
        updateDir().mkdirs()
        val part = File(updateDir(), "download.part")
        val conn = URL(asset.getString("browser_download_url")).openConnection() as HttpURLConnection
        try {
            conn.connectTimeout = 15_000
            conn.readTimeout = 30_000
            conn.setRequestProperty("User-Agent", "NetChat-Android")
            if (conn.responseCode != 200) {
                failed(version)
                return
            }
            conn.inputStream.use { input -> part.outputStream().use { input.copyTo(it) } }
        } finally {
            conn.disconnect()
        }
        if (part.length() != asset.getLong("size") ||
            !sha256(part).equals(digest.removePrefix("sha256:"), ignoreCase = true) ||
            !trusted(part, version) || !part.renameTo(target)
        ) {
            part.delete()
            failed(version)
            return
        }
        prefs.edit().putString("digest", digest.removePrefix("sha256:")).apply()
    }

    private fun sha256(file: File): String {
        val md = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buffer = ByteArray(65536)
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                md.update(buffer, 0, n)
            }
        }
        return md.digest().joinToString("") { "%02x".format(it) }
    }

    /** Same package, expected version, higher versionCode, same signing certificate. */
    @Suppress("DEPRECATION")
    private fun trusted(file: File, version: String): Boolean {
        val pm = activity.packageManager
        // GET_SIGNATURES is used because signingInfo can be null for APK files on some Android versions.
        val new = pm.getPackageArchiveInfo(file.path, PackageManager.GET_SIGNATURES) ?: return false
        val old = pm.getPackageInfo(activity.packageName, PackageManager.GET_SIGNATURES)
        fun code(p: PackageInfo) = if (Build.VERSION.SDK_INT >= 28) p.longVersionCode else p.versionCode.toLong()
        val newKeys = new.signatures?.map { it.toCharsString() }?.toSet().orEmpty()
        val oldKeys = old.signatures?.map { it.toCharsString() }?.toSet().orEmpty()
        return new.packageName == activity.packageName && new.versionName == version &&
            code(new) > code(old) && newKeys.isNotEmpty() && newKeys == oldKeys
    }

    private fun install(version: String, apk: File) {
        fun remember() = prefs.edit().putString("prompted", version)
            .putLong("prompted_at", System.currentTimeMillis()).apply()
        handedOff = true
        try {
            if (Build.VERSION.SDK_INT >= 26 && !activity.packageManager.canRequestPackageInstalls()) {
                // Ask once a day. After three refusals the browser fallback takes over.
                if (!due(prefs.getLong("permission_at", 0), DAY)) return
                prefs.edit().putLong("permission_at", System.currentTimeMillis()).apply()
                failed(version)
                activity.startActivity(
                    Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
                )
                return
            }
            // Check the file again just before handing it over.
            if (!sha256(apk).equals(prefs.getString("digest", null), ignoreCase = true) || !trusted(apk, version)) {
                apk.delete()
                failed(version)
                return
            }
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.updates", apk)
            UpdateBadgeKeeper.save(activity)
            activity.startActivity(
                Intent(Intent.ACTION_VIEW)
                    .setDataAndType(uri, "application/vnd.android.package-archive")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            )
            remember()
            failed(version) // cleared by the version change if the install succeeds
        } catch (_: Exception) {
            prefs.edit().putInt("fail_$version", MAX_TRIES).apply()
            handler.post(retry)
        }
    }

    private fun parse(v: String): List<Int>? {
        val m = Regex("^v?(\\d+)(?:\\.(\\d+))?(?:\\.(\\d+))?(?:[-+].*)?$", RegexOption.IGNORE_CASE)
            .find(v.trim()) ?: return null
        return (1..3).map { m.groupValues[it].toIntOrNull() ?: 0 }
    }

    private fun isNewer(remote: String, local: String): Boolean {
        val r = parse(remote) ?: return false
        val l = parse(local) ?: return false
        for (i in 0..2) if (r[i] != l[i]) return r[i] > l[i]
        return false
    }

    companion object {
        private const val REAL_REPO = "Netvera001/NetChat-"
        private const val PAGE = "https://netvera001.github.io/NetChat-/download.html"
        private const val HOUR = 3_600_000L
        private const val DAY = 24 * HOUR
        private const val CHECK_GAP = 10 * 60_000L // GitHub allows 60 anonymous requests an hour
        private const val MAX_TRIES = 3
        private const val BUSY_JS = "(function(){var b=document.body,u=window.__ncUploads;if(!b||!u)return true;" +
            "if(u.active>0||Date.now()-u.last<20000)return true;" +
            "if(b.classList.contains('ncc-ringing')||b.classList.contains('ncc-active'))return true;" +
            "if(document.querySelector('.recording'))return true;" +
            "return Array.prototype.some.call(document.querySelectorAll('textarea,input[type=text],[contenteditable=true]')," +
            "function(e){return e.getClientRects().length>0&&!!(e.value||e.textContent||'').trim()})})()"
        @Volatile private var working = false
        private const val QUIET = 30_000L
        private const val UPLOAD_JS = """(function(){
if(window.__ncUploads)return;
var u=window.__ncUploads={active:0,last:0};
function isFile(b){if(!b)return false;
if(typeof b==='string')return b.length>65536||b.indexOf('"attachment":')>=0||b.indexOf('"audio":')>=0;
return (window.FormData&&b instanceof FormData)||(window.Blob&&b instanceof Blob)||b instanceof ArrayBuffer||ArrayBuffer.isView(b)}
function start(){u.active++;var done=false;return function(){if(done)return;done=true;u.active--;u.last=Date.now()}}
var send=XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.send=function(body){
if(!isFile(body))return send.apply(this,arguments);
var end=start();this.addEventListener('loadend',end);
try{return send.apply(this,arguments)}catch(e){end();throw e}};
var f=window.fetch;
window.fetch=function(input,init){
var p=f.apply(window,arguments);
if(init&&isFile(init.body)){var end=start();p.then(end,end)}
return p};
})()"""
        private var lastAttempt = 0L // survives Activity recreation, so failures are not retried in a loop
    }
}
