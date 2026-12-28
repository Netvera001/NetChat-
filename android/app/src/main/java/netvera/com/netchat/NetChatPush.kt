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
import android.graphics.Color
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
    /** "channel:<id>" (a channel post) or "inbox" (a NetChat system message). */
    const val EXTRA_TARGET = "netchat_target"

    private const val PREFS = "netchat_push"
    private const val NOTIFICATION_ID = 4101
    private const val MAX_SEEN = 60

    private val SAFE_ID = Regex("^[A-Za-z0-9_-]{1,200}$")
    private val SAFE_TARGET = Regex("^(channel:[A-Za-z0-9_-]{1,200}|inbox)$")
    /** Pictures are only ever fetched from NetChat's own media host. */
    private const val PHOTO_HOST = "https://res.cloudinary.com/"
    private const val PHOTO_MAX_BYTES = 1_500_000

    /** True while MainActivity is in the foreground (the web UI already shows new messages then). */
    @Volatile var appInForeground = false

    /** Set by MainActivity so a refreshed token can be pushed to the web page. */
    @Volatile var tokenListener: (() -> Unit)? = null

    fun isValidId(value: String?): Boolean = value != null && SAFE_ID.matches(value)

    fun isValidTarget(value: String?): Boolean = value != null && SAFE_TARGET.matches(value)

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

    fun cancelTarget(ctx: Context, target: String) {
        val tag = if (target == "inbox") null else "ch_" + target.removePrefix("channel:")
        if (tag != null) NotificationManagerCompat.from(ctx.applicationContext).cancel(tag, NOTIFICATION_ID)
    }

    fun handleIncoming(ctx: Context, data: Map<String, String>) {
        val type = data["type"] ?: return
        val recipient = data["recipientUid"]
        if (!isValidId(recipient)) return

        // 1) Only for the account this device is currently signed in as (logout / account switching).
        val active = activeUid(ctx)
        if (active == null || active != recipient) return
        // 2) The open app already shows it itself: do not show a second, duplicate alert.
        if (appInForeground) return
        if (!notificationsEnabled(ctx)) return

        when (type) {
            "message" -> {
                val chatId = data["chatId"]
                val messageId = data["messageId"]
                if (!isValidId(chatId) || !isValidId(messageId)) return
                // 3) Same message twice (FCM retry, two sends) -> one notification.
                if (alreadySeen(ctx, messageId!!)) return
                showMessage(ctx, chatId!!, data)
            }
            "channel" -> {
                val channelId = data["channelId"]
                val postId = data["postId"]
                if (!isValidId(channelId) || !isValidId(postId)) return
                if (alreadySeen(ctx, "ch_" + postId!!)) return
                showChannel(ctx, channelId!!, data)
            }
            "system" -> {
                val itemId = data["itemId"]
                if (!isValidId(itemId)) return
                if (alreadySeen(ctx, "sys_" + itemId!!)) return
                showSystem(ctx, itemId, data)
            }
        }
    }

    // ---- pictures ----

    /** Downloads a picture from NetChat's own media host only; small, time-limited, never throws. */
    private fun fetchPicture(url: String?): Bitmap? {
        if (url.isNullOrBlank() || !url.startsWith(PHOTO_HOST) || url.length > 600) return null
        var conn: HttpURLConnection? = null
        try {
            conn = URL(url).openConnection() as HttpURLConnection
            conn.connectTimeout = 4000
            conn.readTimeout = 4000
            conn.instanceFollowRedirects = false
            if (conn.responseCode != 200) return null
            if (conn.contentLength > PHOTO_MAX_BYTES) return null
            val bytes = conn.inputStream.use { it.readBytes() }
            if (bytes.isEmpty() || bytes.size > PHOTO_MAX_BYTES) return null
            val bounds = BitmapFactory.Options()
            bounds.inJustDecodeBounds = true
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            var sample = 1
            while (bounds.outWidth / (sample * 2) >= 256 && bounds.outHeight / (sample * 2) >= 256) sample *= 2
            val opts = BitmapFactory.Options()
            opts.inSampleSize = sample
            return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
        } catch (_: Exception) {
            return null
        } finally {
            try { conn?.disconnect() } catch (_: Exception) { }
        }
    }

    private fun circle(src: Bitmap, size: Int = 192): Bitmap {
        val out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        canvas.drawCircle(size / 2f, size / 2f, size / 2f, paint)
        paint.xfermode = PorterDuffXfermode(PorterDuff.Mode.SRC_IN)
        val side = minOf(src.width, src.height)
        val from = Rect((src.width - side) / 2, (src.height - side) / 2, (src.width + side) / 2, (src.height + side) / 2)
        canvas.drawBitmap(src, from, Rect(0, 0, size, size), paint)
        return out
    }

    /** No picture (or it could not be loaded): a round coloured badge with the first letter. */
    private fun letterAvatar(name: String, size: Int = 192): Bitmap {
        val palette = intArrayOf(0xFF0E7490.toInt(), 0xFF6D28D9.toInt(), 0xFFBE185D.toInt(), 0xFF047857.toInt(), 0xFFB45309.toInt(), 0xFF1D4ED8.toInt())
        val label = name.trim().ifEmpty { "N" }
        val out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG)
        paint.color = palette[Math.abs(label.hashCode()) % palette.size]
        canvas.drawCircle(size / 2f, size / 2f, size / 2f, paint)
        paint.color = Color.WHITE
        paint.textSize = size * 0.5f
        paint.isFakeBoldText = true
        paint.textAlign = Paint.Align.CENTER
        val letter = label.substring(0, label.offsetByCodePoints(0, 1)).uppercase()
        val y = size / 2f - (paint.descent() + paint.ascent()) / 2f
        canvas.drawText(letter, size / 2f, y, paint)
        return out
    }

    /** NetChat's own logo, used for messages that come from NetChat itself (administration / system inbox). */
    private fun appLogo(ctx: Context): Bitmap? {
        return try {
            val d = ctx.packageManager.getApplicationIcon(ctx.packageName)
            val bmp = Bitmap.createBitmap(192, 192, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bmp)
            d.setBounds(0, 0, 192, 192)
            d.draw(canvas)
            circle(bmp)
        } catch (_: Exception) { null }
    }

    private fun pictureOrLetter(url: String?, name: String): Bitmap {
        val pic = fetchPicture(url)
        return if (pic != null) circle(pic) else letterAvatar(name)
    }

    private fun openIntent(ctx: Context): Intent =
        Intent(ctx, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }

    private fun publicVersion(ctx: Context): android.app.Notification =
        NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_netchat)
            .setContentTitle("New message")
            .setContentText("You have received a new message.")
            .build()

    /**
     * One stacked notification per conversation / channel (MessagingStyle).
     *  personName/personPic : who the line is from      largePic : the round picture on the left
     *  groupTitle           : set for group chats       tag      : stacking key
     */
    @SuppressLint("MissingPermission")
    private fun postStacked(
        ctx: Context, tag: String, open: Intent, requestCode: Int, groupTitle: String?,
        personName: String, personPic: Bitmap?, largePic: Bitmap?, text: String, whenMs: Long, title: String
    ) {
        val pending = PendingIntent.getActivity(ctx, requestCode, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val existing = try {
            nm.activeNotifications.firstOrNull { it.tag == tag && it.id == NOTIFICATION_ID }?.notification
        } catch (_: Exception) { null }
        val style = (existing?.let { NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(it) })
            ?: NotificationCompat.MessagingStyle(Person.Builder().setName("You").build())
        if (groupTitle != null) {
            style.setConversationTitle(groupTitle)
            style.setGroupConversation(true)
        }
        val pb = Person.Builder().setName(personName)
        if (personPic != null) pb.setIcon(IconCompat.createWithBitmap(personPic))
        style.addMessage(text, whenMs, pb.build())

        val builder = NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_netchat)
            .setColor(0xFF00D9FF.toInt())
            .setStyle(style)
            .setContentTitle(title)
            .setContentText(text)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion(ctx))
            .setContentIntent(pending)
            .setAutoCancel(true)
            .setOnlyAlertOnce(false)
        if (largePic != null) builder.setLargeIcon(largePic)
        NotificationManagerCompat.from(ctx).notify(tag, NOTIFICATION_ID, builder.build())
    }

    /** 1:1 chat -> the SENDER's profile picture.  Group chat -> the GROUP's picture. */
    private fun showMessage(ctx: Context, chatId: String, data: Map<String, String>) {
        ensureChannel(ctx)
        val senderName = (data["senderName"] ?: "").trim().take(80)
        val groupName = (data["groupName"] ?: "").trim().take(80)
        val preview = (data["preview"] ?: "").trim().take(200)
        val isGroup = data["isGroup"] == "1"
        val text = if (preview.isNotEmpty()) preview else "You have received a new message."
        val whenMs = data["ts"]?.toLongOrNull() ?: System.currentTimeMillis()
        val open = openIntent(ctx).apply { putExtra(EXTRA_CHAT_ID, chatId) }
        val locked = ctx.getSharedPreferences("netchat_lock", Context.MODE_PRIVATE).getStringSet("ids", null)
        if (locked?.contains(chatId) == true) {
            postStacked(ctx, chatId, openIntent(ctx), chatId.hashCode(), null, "NetChat", null, null, "New message", whenMs, "NetChat")
            return
        }
        val person = if (senderName.isNotEmpty()) senderName else "NetChat"

        if (isGroup) {
            val title = if (groupName.isNotEmpty()) groupName else "Group chat"
            val groupPic = pictureOrLetter(data["photo"], title)
            postStacked(ctx, chatId, open, chatId.hashCode(), title, person, null, groupPic, text, whenMs, title)
        } else {
            val pic = pictureOrLetter(data["photo"], person)
            postStacked(ctx, chatId, open, chatId.hashCode(), null, person, pic, pic, text, whenMs,
                if (senderName.isNotEmpty()) senderName else "New message")
        }
    }

    /** Channel post -> the CHANNEL's picture. */
    private fun showChannel(ctx: Context, channelId: String, data: Map<String, String>) {
        ensureChannel(ctx)
        val name = (data["channelName"] ?: "").trim().take(80).ifEmpty { "Channel" }
        val preview = (data["preview"] ?: "").trim().take(200)
        val text = if (preview.isNotEmpty()) preview else "New post"
        val whenMs = data["ts"]?.toLongOrNull() ?: System.currentTimeMillis()
        val open = openIntent(ctx).apply { putExtra(EXTRA_TARGET, "channel:$channelId") }
        val pic = pictureOrLetter(data["photo"], name)
        postStacked(ctx, "ch_$channelId", open, ("ch_" + channelId).hashCode(), null, name, pic, pic, text, whenMs, name)
    }

    /** NetChat system inbox (administration messages, notices, contact requests): the NetChat logo, or the requester's picture. */
    @SuppressLint("MissingPermission")
    private fun showSystem(ctx: Context, itemId: String, data: Map<String, String>) {
        ensureChannel(ctx)
        val title = (data["title"] ?: "").trim().take(100).ifEmpty { "NetChat" }
        val text = (data["preview"] ?: "").trim().take(300).ifEmpty { "You have a new notification." }
        val whenMs = data["ts"]?.toLongOrNull() ?: System.currentTimeMillis()
        val open = openIntent(ctx).apply { putExtra(EXTRA_TARGET, "inbox") }
        val pending = PendingIntent.getActivity(ctx, ("sys_" + itemId).hashCode(), open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val fetched = fetchPicture(data["photo"])
        val pic = if (fetched != null) circle(fetched) else (appLogo(ctx) ?: letterAvatar(title))

        val builder = NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_netchat)
            .setColor(0xFF00D9FF.toInt())
            .setLargeIcon(pic)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion(ctx))
            .setWhen(whenMs)
            .setContentIntent(pending)
            .setAutoCancel(true)
        NotificationManagerCompat.from(ctx).notify("sys_$itemId", NOTIFICATION_ID, builder.build())
    }
}
