package netvera.com.netchat

import android.app.Activity
import android.content.Context
import org.json.JSONArray
import android.hardware.biometrics.BiometricPrompt
import android.os.Build
import android.os.CancellationSignal
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONObject
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/** Creates a fingerprint-locked key in the phone and signs the server's challenge with it. */
class BiometricBridge(private val activity: Activity, private val web: WebView) {
    @JavascriptInterface
    fun enroll(challenge: String) = activity.runOnUiThread {
        if (web.url?.startsWith("https://netvera001.github.io/NetChat-/") != true) return@runOnUiThread
        if (Build.VERSION.SDK_INT < 28) return@runOnUiThread reply(JSONObject().put("error", "Needs Android 9 or newer."))
        try {
            val gen = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
            gen.initialize(KeyGenParameterSpec.Builder("netchat_admin", KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setUserAuthenticationRequired(true)
                .build())
            val pair = gen.generateKeyPair()
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            val signer = Signature.getInstance("SHA256withECDSA")
            signer.initSign(store.getKey("netchat_admin", null) as PrivateKey)
            val prompt = BiometricPrompt.Builder(activity)
                .setTitle("Confirm your fingerprint")
                .setNegativeButton("Cancel", activity.mainExecutor) { _, _ -> reply(JSONObject().put("error", "Cancelled.")) }
                .build()
            prompt.authenticate(BiometricPrompt.CryptoObject(signer), CancellationSignal(), activity.mainExecutor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        val s = result.cryptoObject?.signature ?: return
                        s.update(challenge.toByteArray())
                        reply(JSONObject()
                            .put("pub", Base64.encodeToString(pair.public.encoded, Base64.NO_WRAP))
                            .put("sig", Base64.encodeToString(s.sign(), Base64.NO_WRAP)))
                    }
                    override fun onAuthenticationError(code: Int, message: CharSequence) =
                        reply(JSONObject().put("error", message.toString()))
                })
        } catch (e: Exception) {
            reply(JSONObject().put("error", "Add a fingerprint in your phone settings first."))
        }
    }

    /** Chat Lock uses its own key, so the admin key is never touched. */
    @JavascriptInterface
    fun unlock() = activity.runOnUiThread {
        if (!trusted()) return@runOnUiThread
        if (Build.VERSION.SDK_INT < 28) return@runOnUiThread lockReply("Use your password.")
        try {
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            if (!store.containsAlias(LOCK_KEY)) {
                val gen = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
                gen.initialize(KeyGenParameterSpec.Builder(LOCK_KEY, KeyProperties.PURPOSE_SIGN)
                    .setDigests(KeyProperties.DIGEST_SHA256)
                    .setUserAuthenticationRequired(true)
                    .build())
                gen.generateKeyPair()
            }
            val signer = Signature.getInstance("SHA256withECDSA")
            signer.initSign(store.getKey(LOCK_KEY, null) as PrivateKey)
            val prompt = BiometricPrompt.Builder(activity)
                .setTitle("Unlock NetChat chats")
                .setNegativeButton("Use password", activity.mainExecutor) { _, _ -> lockReply("Enter your password.") }
                .build()
            prompt.authenticate(BiometricPrompt.CryptoObject(signer), CancellationSignal(), activity.mainExecutor,
                object : BiometricPrompt.AuthenticationCallback() {
                    override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                        try {
                            val s = result.cryptoObject?.signature ?: return lockReply("Use your password.")
                            s.update("chatlock".toByteArray())
                            s.sign()
                            lockReply(null)
                        } catch (e: Exception) { lockReply("Use your password.") }
                    }
                    override fun onAuthenticationError(code: Int, message: CharSequence) = lockReply(message.toString())
                })
        } catch (e: Exception) {
            lockReply("Fingerprint unavailable or changed. Use your password.")
        }
    }

    /** Called after a correct password: replaces a key invalidated by new fingerprints. */
    @JavascriptInterface
    fun resetLockKey(force: Boolean) = activity.runOnUiThread {
        if (!trusted()) return@runOnUiThread
        try {
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            val key = store.getKey(LOCK_KEY, null) as? PrivateKey ?: return@runOnUiThread
            try { Signature.getInstance("SHA256withECDSA").initSign(key) }
            catch (e: android.security.keystore.KeyPermanentlyInvalidatedException) { store.deleteEntry(LOCK_KEY) }
        } catch (_: Exception) {}
    }

    /** Lets push notifications hide the sender and text of locked chats. */
    @JavascriptInterface
    fun setLocked(json: String) = activity.runOnUiThread {
        if (!trusted()) return@runOnUiThread
        val ids = try { JSONArray(json).let { a -> (0 until a.length()).map { a.getString(it) }.toSet() } } catch (_: Exception) { return@runOnUiThread }
        activity.getSharedPreferences("netchat_lock", Context.MODE_PRIVATE).edit().putStringSet("ids", ids).apply()
    }

    private fun trusted() = web.url?.startsWith("https://netvera001.github.io/NetChat-/") == true

    private fun lockReply(error: String?) {
        val o = JSONObject().put("ok", error == null).put("error", error ?: "")
        web.post { web.evaluateJavascript("window.ncLockBio && window.ncLockBio($o)", null) }
    }

    private companion object { const val LOCK_KEY = "netchat_chatlock" }

    private fun reply(o: JSONObject) {
        web.post { web.evaluateJavascript("window.ncBio && window.ncBio($o)", null) }
    }
}
