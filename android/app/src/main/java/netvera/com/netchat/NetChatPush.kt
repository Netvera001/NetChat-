package netvera.com.netchat

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.Rect
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import androidx.core.graphics.drawable.IconCompat
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.security.SecureRandom
import java.util.UUID

/**
 * Native side of NetChat push notifications. Firestore remains the source of truth for messages; this
 * only turns a "you have a new message" signal into a system notification.
 *
 * Account safety: a notification is only ever shown if its recipientUid equals the account this device is
 * currently registered for (set by the web page after a successful server-side registration and cleared
 * on logout). Anything else is dropped silently.
 */
object NetChatPush {

    const val CHANNEL_ID = "netchat_messages"
    const val EXTRA_CHAT_ID = "netchat_chat_id"

    private const val PREFS = "netchat_push"
    private const val NOTIFICATION_ID = 4101
    private const val MAX_SEEN = 60

    private val SAFE_ID = Regex("^[A-Za-z0-9_-]{1,200}$")

    /** True while MainActivity is in the foreground (the web UI already shows new messages then). */
    @Volatile var appInForeground = false

    /** Set by MainActivity so a refreshed token can be pushed to the web page. */
    @Volatile var tokenListener: (() -> Unit)? = null

    fun isValidId(value: String?): Boolean = value != null && SAFE_ID.matches(value)

    private fun prefs(ctx: Context) =
        ctx.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    /** Push is only possible when google-services.json was applied to this build. */
    fun firebaseReady(ctx: Context): Boolean =
        try { FirebaseApp.getApps(ctx.applicationContext).isNotEmpty() } catch (_: Exception) { false }

    // ---- per-installation identity (random, never leaves the device except to our own backend) ----

    @Synchronized
    fun deviceId(ctx: Context): String {
        val p = prefs(ctx)
        var id = p.getString("deviceId", null)
        if (id.isNullOrBlank()) {
            id = UUID.randomUUID().toString()
            p.edit().putString("deviceId", id).apply()
        }
        return id
    }

    @Synchronized
    fun deviceSecret(ctx: Context): String {
        val p = prefs(ctx)
        var secret = p.getString("deviceSecret", null)
        if (secret.isNullOrBlank()) {
            val bytes = ByteArray(32)
            SecureRandom().nextBytes(bytes)
            secret = bytes.joinToString("") { "%02x".format(it) }
            p.edit().putString("deviceSecret", secret).apply()
        }
        return secret
    }

    fun saveToken(ctx: Context, token: String) {
        prefs(ctx).edit().putString("token", token).apply()
    }

    fun savedToken(ctx: Context): String = prefs(ctx).getString("token", "") ?: ""

    fun fetchToken(ctx: Context, done: () -> Unit) {
        if (!firebaseReady(ctx)) { done(); return }
        try {
            FirebaseMessaging.getInstance().token.addOnCompleteListener { task ->
                val token = if (task.isSuccessful) task.result else null
                if (!token.isNullOrBlank()) saveToken(ctx, token)
                done()
            }
        } catch (_: Exception) {
            done()
        }
    }

    // ---- which account this device currently serves ----

    fun activeUid(ctx: Context): String? = prefs(ctx).getString("activeUid", null)

    fun setActiveUid(ctx: Context, uid: String?) {
        val e = prefs(ctx).edit()
        if (isValidId(uid)) e.putString("activeUid", uid) else e.remove("activeUid")
        e.apply()
    }

    fun notificationsEnabled(ctx: Context): Boolean =
        NotificationManagerCompat.from(ctx.applicationContext).areNotificationsEnabled()

    fun info(ctx: Context): JSONObject {
        val o = JSONObject()
        if (!firebaseReady(ctx)) return o.put("ready", false)
        return o.put("ready", true)
            .put("deviceId", deviceId(ctx))
            .put("deviceSecret", deviceSecret(ctx))
            .put("token", savedToken(ctx))
            .put("notificationsEnabled", notificationsEnabled(ctx))
            .put("platform", "android")
    }

    // ---- notifications ----

    fun ensureChannel(ctx: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (nm.getNotificationChannel(CHANNEL_ID) == null) {
            val channel = NotificationChannel(CHANNEL_ID, "Messages", NotificationManager.IMPORTANCE_HIGH)
            channel.description = "New message alerts"
            channel.enableVibration(true)
            nm.createNotificationChannel(channel)
        }
    }

    fun cancelChat(ctx: Context, chatId: String) {
        NotificationManagerCompat.from(ctx.applicationContext).cancel(chatId, NOTIFICATION_ID)
    }

    fun cancelAll(ctx: Context) {
        NotificationManagerCompat.from(ctx.applicationContext).cancelAll()
    }

    @Synchronized
    private fun alreadySeen(ctx: Context, messageId: String): Boolean {
        val p = prefs(ctx)
        val seen = (p.getString("seen", "") ?: "").split("|").filter { it.isNotEmpty() }
        if (seen.contains(messageId)) return true
        p.edit().putString("seen", (seen + messageId).takeLast(MAX_SEEN).joinToString("|")).apply()
        return false
    }

    fun handleIncoming(ctx: Context, data: Map<String, String>) {
        val type = data["type"]
        if (type != "message" && type != "channel" && type != "announcement") return
        val recipient = data["recipientUid"]
        if (!isValidId(recipient)) return

        // 1) Only for the account this device is currently signed in as (logout / account switching).
        val active = activeUid(ctx)
        if (active == null || active != recipient) return

        when (type) {
            "message" -> {
                val chatId = data["chatId"]
                val messageId = data["messageId"]
                if (!isValidId(chatId) || !isValidId(messageId)) return
                // 2) The open app already shows the message itself: do not show a second, duplicate alert.
                if (appInForeground) return
                // 3) Same message twice (FCM retry, two sends) -> one notification.
                if (alreadySeen(ctx, messageId!!)) return
                if (!notificationsEnabled(ctx)) return
                showMessage(ctx, chatId!!, data)
            }
            "channel" -> {
                val channelId = data["channelId"]
                val postId = data["postId"]
                if (!isValidId(channelId) || !isValidId(postId)) return
                if (appInForeground || alreadySeen(ctx, "ch_$postId") || !notificationsEnabled(ctx)) return
                showBroadcast(ctx, "channel_$channelId", data["senderName"].orEmpty().ifBlank { "Channel" }, data)
            }
            "announcement" -> {
                val broadcastId = data["broadcastId"]
                if (!isValidId(broadcastId)) return
                if (appInForeground || alreadySeen(ctx, "an_$broadcastId") || !notificationsEnabled(ctx)) return
                showBroadcast(ctx, "announcement_$broadcastId", data["title"].orEmpty().ifBlank { "NetChat" }, data)
            }
        }
    }

    // ---- sender picture (downloaded on the push worker thread; strictly limited to our own media host) ----

    private const val PHOTO_HOST = "res.cloudinary.com"
    private const val PHOTO_MAX_BYTES = 1_500_000
    private const val PHOTO_SIZE_PX = 192

    /** Cloudinary: ask for a small square crop so the download is a few KB. */
    private fun sizedUrl(url: String): String =
        if (url.contains("/image/upload/") && !url.contains("/upload/w_"))
            url.replaceFirst("/image/upload/", "/image/upload/w_$PHOTO_SIZE_PX,h_$PHOTO_SIZE_PX,c_fill,g_face,f_jpg/")
        else url

    private fun fetchAvatar(raw: String?): Bitmap? {
        if (raw.isNullOrBlank() || raw.length > 600) return null
        return try {
            val u = URL(sizedUrl(raw))
            if (u.protocol != "https" || !u.host.equals(PHOTO_HOST, ignoreCase = true)) return null
            val conn = u.openConnection() as HttpURLConnection
            conn.connectTimeout = 4000
            conn.readTimeout = 5000
            conn.instanceFollowRedirects = false
            try {
                if (conn.responseCode != 200) return null
                val len = conn.contentLength
                if (len > PHOTO_MAX_BYTES) return null
                val bytes = conn.inputStream.use { it.readBytes() }
                if (bytes.isEmpty() || bytes.size > PHOTO_MAX_BYTES) return null
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                val opts = BitmapFactory.Options().apply {
                    inSampleSize = maxOf(1, minOf(bounds.outWidth, bounds.outHeight) / PHOTO_SIZE_PX)
                }
                val src = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts) ?: return null
                circle(src)
            } finally {
                conn.disconnect()
            }
        } catch (_: Exception) {
            null
        }
    }

    /** Centre-crop to a square and clip to a circle, so it looks like a normal contact picture. */
    private fun circle(src: Bitmap): Bitmap {
        val size = minOf(src.width, src.height)
        val out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        canvas.drawCircle(size / 2f, size / 2f, size / 2f, paint)
        paint.xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
        val left = (src.width - size) / 2
        val top = (src.height - size) / 2
        canvas.drawBitmap(src, Rect(left, top, left + size, top + size), Rect(0, 0, size, size), paint)
        return out
    }

    @SuppressLint("MissingPermission")
    private fun showBroadcast(ctx: Context, tag: String, title: String, data: Map<String, String>) {
        ensureChannel(ctx)
        val text = (data["preview"] ?: "").trim().take(200).ifBlank { "Tap to open NetChat." }
        val avatar = fetchAvatar(data["senderPhoto"])
        val open = Intent(ctx, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val pending = PendingIntent.getActivity(
            ctx, tag.hashCode(), open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val publicVersion = NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_netchat)
            .setContentTitle("New message")
            .setContentText("You have received a new message.")
            .build()
        val builder = NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_netchat)
            .setColor(0xFF00D9FF.toInt())
            .setContentTitle(title.take(80))
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion)
            .setContentIntent(pending)
            .setAutoCancel(true)
        if (avatar != null) builder.setLargeIcon(avatar)
        NotificationManagerCompat.from(ctx).notify(tag, NOTIFICATION_ID, builder.build())
    }

    @SuppressLint("MissingPermission")
    private fun showMessage(ctx: Context, chatId: String, data: Map<String, String>) {
        ensureChannel(ctx)

        val senderName = (data["senderName"] ?: "").trim().take(80)
        val groupName = (data["groupName"] ?: "").trim().take(80)
        val preview = (data["preview"] ?: "").trim().take(200)
        val isGroup = data["isGroup"] == "1"
        val text = if (preview.isNotEmpty()) preview else "You have received a new message."
        val whenMs = data["ts"]?.toLongOrNull() ?: System.currentTimeMillis()

        // Tapping opens THIS conversation in the existing singleTop activity (no duplicate screens).
        val open = Intent(ctx, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            putExtra(EXTRA_CHAT_ID, chatId)
        }
        val pending = PendingIntent.getActivity(
            ctx, chatId.hashCode(), open,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        // One notification per conversation; further messages stack into the same one.
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val existing = try {
            nm.activeNotifications.firstOrNull { it.tag == chatId && it.id == NOTIFICATION_ID }?.notification
        } catch (_: Exception) { null }
        val style = (existing?.let { NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(it) })
            ?: NotificationCompat.MessagingStyle(Person.Builder().setName("You").build())
        if (isGroup) {
            style.setConversationTitle(if (groupName.isNotEmpty()) groupName else "Group chat")
            style.setGroupConversation(true)
        }
        // Pictures: the sender's profile picture (per-message icon) and, in groups, the group picture as the large icon.
        val senderBitmap = fetchAvatar(data["senderPhoto"])
        val groupBitmap = if (isGroup) fetchAvatar(data["groupPhoto"]) else null
        val personBuilder = Person.Builder().setName(if (senderName.isNotEmpty()) senderName else "NetChat")
        if (senderBitmap != null) personBuilder.setIcon(IconCompat.createWithBitmap(senderBitmap))
        val person = personBuilder.build()
        style.addMessage(text, whenMs, person)

        // What a locked screen may show: nothing private.
        val publicVersion = NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_netchat)
            .setContentTitle("New message")
            .setContentText("You have received a new message.")
            .build()

        val notification = NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_netchat)
            .setColor(0xFF00D9FF.toInt())
            .setStyle(style)
            .setContentTitle(if (senderName.isNotEmpty()) senderName else "New message")
            .setContentText(text)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion)
            .setContentIntent(pending)
            .setAutoCancel(true)
            .setOnlyAlertOnce(false)

        val largeIcon = groupBitmap ?: senderBitmap
        if (largeIcon != null) notification.setLargeIcon(largeIcon)

        NotificationManagerCompat.from(ctx).notify(chatId, NOTIFICATION_ID, notification.build())
    }
}
