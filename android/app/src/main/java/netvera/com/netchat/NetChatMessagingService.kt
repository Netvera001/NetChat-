package netvera.com.netchat

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

/**
 * Receives FCM data messages (works when the app is open, in the background and fully closed).
 * The server sends DATA-ONLY messages, so this class always decides what to show; Android never shows
 * an automatic notification behind our back and no duplicate can appear.
 */
class NetChatMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        NetChatPush.saveToken(applicationContext, token)
        // If the web page is open it re-registers the new token right away; otherwise it will on next start.
        NetChatPush.tokenListener?.invoke()
    }

    override fun onMessageReceived(message: RemoteMessage) {
        NetChatPush.handleIncoming(applicationContext, message.data)
    }
}
