package netvera.com.netchat

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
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

/** Checks GitHub at most once a day and offers a dismissible "Update Available" dialog. */
class UpdateChecker(
    private val activity: Activity,
    private val webView: WebView,
    private val isBusy: () -> Boolean
) {
    private val prefs = activity.applicationContext.getSharedPreferences("netchat_update", Context.MODE_PRIVATE)
    private val handler = Handler(Looper.getMainLooper())
    private var resumed = false
    private var dialog: AlertDialog? = null
    private val retry = Runnable { offer() }

    fun onResume() {
        if (activity.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) return
        resumed = true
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
        if (!due(prefs.getLong("checked_at", 0), DAY) || !due(lastAttempt, HOUR)) return
        lastAttempt = System.currentTimeMillis()
        Thread {
            try {
                val conn = URL(API).openConnection() as HttpURLConnection
                try {
                    conn.connectTimeout = 8_000
                    conn.readTimeout = 8_000
                    conn.setRequestProperty("Accept", "application/vnd.github+json")
                    conn.setRequestProperty("User-Agent", "NetChat-Android")
                    if (conn.responseCode != 200) return@Thread
                    val tag = JSONObject(conn.inputStream.bufferedReader().use { it.readText() }).getString("tag_name")
                    if (parse(tag) == null) return@Thread
                    prefs.edit().putString("latest", tag.trim().removePrefix("v").removePrefix("V"))
                        .putLong("checked_at", System.currentTimeMillis()).apply()
                    handler.post { if (resumed) offer() }
                } finally {
                    conn.disconnect()
                }
            } catch (_: Exception) {
                // Offline or GitHub unavailable: stay silent.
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
        if (latest == prefs.getString("later_version", null) && !due(prefs.getLong("later_at", 0), DAY)) return
        if (isBusy()) {
            handler.postDelayed(retry, 30_000)
            return
        }
        // Ringing and in-call screens are only known to the web page.
        webView.evaluateJavascript(
            "!!(document.body&&(document.body.classList.contains('ncc-ringing')||document.body.classList.contains('ncc-active')))"
        ) { inCall ->
            if (!resumed || activity.isFinishing || dialog?.isShowing == true) return@evaluateJavascript
            if (inCall == "true" || isBusy()) {
                handler.removeCallbacks(retry)
                handler.postDelayed(retry, 30_000)
            } else {
                show(latest, installed)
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
                    val page = Uri.parse(PAGE).buildUpon().appendQueryParameter("v", installed).build()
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
        private const val API = "https://api.github.com/repos/Netvera001/NetChat-/releases/latest"
        private const val PAGE = "https://netvera001.github.io/NetChat-/download.html"
        private const val HOUR = 3_600_000L
        private const val DAY = 24 * HOUR
        private var lastAttempt = 0L // survives Activity recreation, so failures are not retried in a loop
    }
}
