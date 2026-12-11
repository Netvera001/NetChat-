# NetChat Android wrapper

This folder adds an Android WebView shell around the existing NetChat website. It does not replace or rebuild the current HTML, CSS, JavaScript, Firebase, or Cloudinary application.

## App identity

- Application ID: `netvera.com.netchat`
- Initial version: `1.0.0` (`versionCode` 1)
- Website loaded by the app: `https://netvera001.github.io/NetChat-/index.html`

Keep the application ID and the same private release-signing key for every future public APK update. Changing either prevents Android from installing an update over the existing app.

## Build a test APK with GitHub Actions

1. Copy the contents of this ZIP into the root of your existing GitHub repository, keeping the `android/` and `.github/` folders.
2. Commit and push the files.
3. Open the repository's **Actions** tab.
4. Select **Build NetChat Android APK**, then choose **Run workflow**.
5. When the run completes, open it and download the **NetChat-Android** artifact.

Without release-signing secrets, the workflow creates a DEBUG APK for testing only. Its package ID has the `.debug` suffix, so it is not the public production app and cannot be used as the production update package.

## Before public distribution: configure signing

A public release must be signed with one permanent private keystore. Keep a secure offline backup. Never commit the keystore or its passwords to the repository or send them in chat.

Create a keystore on a computer with Java installed:

```bash
keytool -genkeypair -v -keystore netchat-release.jks -alias netchat -keyalg RSA -keysize 2048 -validity 10000
```

Add these GitHub repository secrets under **Settings → Secrets and variables → Actions**:

- `ANDROID_KEYSTORE_BASE64` — Base64 encoding of the complete `.jks` file
- `ANDROID_KEYSTORE_PASSWORD` — keystore password
- `ANDROID_KEY_ALIAS` — `netchat` (or the alias you chose)
- `ANDROID_KEY_PASSWORD` — key password

Do not publish a production APK until the signing key is safely backed up and the signed build has been tested. Future releases must use the same key and a higher `versionCode`.

## What updates mean

- Changes to the hosted HTML/CSS/JavaScript can reach the WebView app through the website deployment, subject to connectivity and the website's cache behavior.
- Changes to the Android wrapper require a new APK, signed with the same key.
- Android requires the user to approve installation of a downloaded APK. An ordinary app cannot silently install its own APK update.

The Firestore-backed update checker and Administration publisher are a later implementation stage; they are not included in this first packaging step.

## Important testing before public release

Test sign-in, email verification and password-reset links, image/video selection, camera and microphone permissions, downloads, external links, chat notifications/calls, offline behavior, and Android back navigation on real devices. This starter is source code for building and testing; it is not a verified production APK.
