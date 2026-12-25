package netvera.com.netchat

import android.app.Activity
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

    private fun reply(o: JSONObject) {
        web.post { web.evaluateJavascript("window.ncBio && window.ncBio($o)", null) }
    }
}
