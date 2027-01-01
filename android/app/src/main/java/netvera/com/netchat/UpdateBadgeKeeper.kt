package netvera.com.netchat

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONArray
import org.json.JSONObject

/** Android removes notifications (and the red badge) on update: save them first, restore them after. */
class UpdateBadgeKeeper : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val saved = prefs.getString("items", null) ?: return
        val fresh = System.currentTimeMillis() - prefs.getLong("at", 0) < 60 * 60_000L
        prefs.edit().clear().apply()
        val manager = NotificationManagerCompat.from(context)
        if (!fresh || !manager.areNotificationsEnabled()) return
        try {
            val items = JSONArray(saved)
            for (i in 0 until items.length()) {
                val item = items.getJSONObject(i)
                val tag = item.getString("tag")
                val open = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return
                open.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
                when {
                    tag.startsWith("ch_") -> open.putExtra(NetChatPush.EXTRA_TARGET, "channel:" + tag.removePrefix("ch_"))
                    tag.startsWith("sys_") -> open.putExtra(NetChatPush.EXTRA_TARGET, "inbox")
                    else -> open.putExtra(NetChatPush.EXTRA_CHAT_ID, tag)
                }
                val pending = PendingIntent.getActivity(
                    context, tag.hashCode(), open,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                val notification = NotificationCompat.Builder(context, NetChatPush.CHANNEL_ID)
                    .setSmallIcon(R.drawable.ic_stat_netchat)
                    .setContentTitle(item.getString("title"))
                    .setContentText(item.getString("text"))
                    .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                    .setContentIntent(pending)
                    .setAutoCancel(true)
                    .setSilent(true)
                    .build()
                manager.notify(tag, ID, notification)
            }
        } catch (_: Exception) {
            // Losing a badge must never crash the app.
        }
    }

    companion object {
        private const val PREFS = "netchat_update_badges"
        private const val ID = 4101 // same as NetChatPush, so opening a chat clears it

        fun save(context: Context) {
            if (Build.VERSION.SDK_INT < 23) return
            try {
                val items = JSONArray()
                context.getSystemService(NotificationManager::class.java).activeNotifications
                    .filter { it.id == ID && it.tag != null }
                    .forEach {
                        val extras = it.notification.extras
                        items.put(
                            JSONObject().put("tag", it.tag)
                                .put("title", extras.getCharSequence("android.title")?.toString() ?: "NetChat")
                                .put("text", extras.getCharSequence("android.text")?.toString() ?: "New message")
                        )
                    }
                context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putString("items", items.toString())
                    .putLong("at", System.currentTimeMillis()).apply()
            } catch (_: Exception) {
            }
        }
    }
}
