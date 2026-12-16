# NetChat push notifications (FCM) — what was added and how to deploy it

Firestore is still the only place messages are stored. Push only says "you have a new message".
Nothing in the existing messaging code was replaced; push is added beside it.

## How it works

1. **Sending (any client, Android app or browser).** `netchat-push.js` watches *your own* chat list. When Firestore has
   **confirmed** that your message was written (not just queued offline), it calls the Netlify function `push` with your
   Firebase ID token, the chat id and the message id.
2. **Server (`netlify/functions/push.mjs`).** Verifies the token (linked devices resolve to the owner, like `firestore.rules`),
   re-reads the chat, participants and the message from Firestore, checks you are the real sender, de-duplicates,
   applies each recipient's settings (message notifications, group sounds, previews, mute, block) and sends a
   **data-only** FCM message to the recipient's *active* devices. Dead tokens are deactivated.
3. **Phone (`NetChatMessagingService` / `NetChatPush`).** Shows the notification only if it is for the account this phone is
   currently signed in as, only if the app is not already on screen, and only once per message. Tap opens that chat.
4. **Registration.** After sign-in the app registers `{deviceId, FCM token}` with the server. A random per-install
   secret (stored only on the phone; the server keeps a hash) lets a phone unregister itself after logout, and stops anyone
   else touching that device record. Switching accounts on one phone simply moves the device record to the new account.

Collections `pushDevices` and `pushSent` are closed to all clients in `firestore.rules`; only the server (Admin SDK) uses them.

## Files created or changed

New: `netchat-push.js`, `netlify/functions/push.mjs`, `netlify/functions/push-lib/core.mjs`,
`android/app/google-services.json`, `.../NetChatPush.kt`, `.../NetChatMessagingService.kt`,
`.../res/drawable/ic_stat_netchat.xml`, `tests/push/core.test.mjs`, this file.

Changed (small, additive edits): `android/build.gradle.kts`, `android/app/build.gradle.kts`, `AndroidManifest.xml`,
`MainActivity.kt`, `firestore.rules` (2 new deny-all blocks, nothing removed), `netlify.toml`,
`netlify/functions/package.json` (+firebase-admin), `index.html`, `auth.html` (1 script tag each),
`menu.js` (1 line before sign-out), `sw.js` (cache v26 + new file).

## Environment variables (Netlify only — never in the repo or the APK)

| Name | Value |
|---|---|
| `FIREBASE_SERVICE_ACCOUNT_JSON` | the full service-account key JSON for project `example-48a2b` |

If Netlify rejects it for size, use instead the three variables `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`,
`FIREBASE_PRIVATE_KEY` (the `private_key` value from the JSON).

## Deploy — step by step

1. **Service account.** Firebase Console → ⚙ Project settings → *Service accounts* → *Generate new private key*.
   Keep the downloaded file private. Do not commit it or send it to anyone.
2. **Netlify variable.** Netlify → your site (`netvera-app`) → *Site configuration → Environment variables* → add
   `FIREBASE_SERVICE_ACCOUNT_JSON` (paste the whole JSON; mark it secret; make it available to Functions).
3. **Firestore rules.** Firebase Console → Firestore → *Rules* → paste the new `firestore.rules` → *Publish*.
   (Only change vs. yours: the `pushDevices` and `pushSent` blocks at the very end.)
4. **Publish the code.** Commit and push this project to your GitHub repo. GitHub Pages serves the web app; Netlify
   builds the function if the site is connected to the repo (otherwise deploy it the way you deployed `vera`).
   Check the Netlify deploy log shows the `push` function and installed `firebase-admin`.
5. **Check the function.** Open `https://netvera-app.netlify.app/.netlify/functions/push` in a browser. You should see
   `{"ok":true,"service":"push","configured":true}`. `configured:false` = the variable is missing.
   (If your Netlify site URL is not `netvera-app.netlify.app`, set `window.NETCHAT_PUSH_API_URL` in `vera-config.js`.)
6. **Build the APK.** GitHub → *Actions* → *Build NetChat Android APK* → *Run workflow* → download artifact `NetChat-Android`.
   Install it on both phones.

### Important: the debug build and `google-services.json`
Your file contains a client for `netvera.com.netchat` only. A **debug** APK has the package `netvera.com.netchat.debug`,
which is not in the file, so a debug build compiles and runs but **push is switched off** (the Gradle log prints a warning).
Your workflow builds debug whenever the signing secrets are not set. To get push in that build: Firebase Console →
Project settings → *Add app* → Android → `netvera.com.netchat.debug`, download the new `google-services.json`, replace
`android/app/google-services.json`, commit. A **release** build (signing secrets configured) works with the current file.

## Two-phone test checklist (A = sender, B = receiver)
1. Install on both, sign in as different verified users. On B accept the notification permission prompt (Android 13+).
2. B opens NetChat once, then swipes it away completely. A sends a message → B gets *"<A's name>: text"*. Tap → that chat opens.
3. Repeat with B's screen locked → lock screen shows only "New message".
4. B: Settings → Notifications → turn *Show message previews* off → A sends → notification says "You have received a new message."
5. B with NetChat open on another screen → no system notification (app shows it itself). B on the same chat → none.
6. A sends 3 messages quickly → one stacked notification for the chat, no duplicates.
7. B turns on airplane mode, A sends, B reconnects → message is in the chat; push arrives (FCM holds it up to 7 days).
8. B logs out → A sends → B gets **nothing**. B logs in as user C → A messages C → only C's phone notifies; A messages B → nothing on this phone.
9. B signed in on two phones → both notify. Mute the chat on B → no push.
10. Group chat: all other members notify; sender does not.
11. A sends while offline, closes app, reopens within 10 min online → B gets the push then.
12. Log B out and in again: all old messages and chats are still there (nothing is deleted at logout).

## What was verified here — and what was not
**Run and passed:** 25 backend tests (`node --test tests/push/core.test.mjs`) against in-memory fakes of Firebase Auth/Firestore/FCM:
registration, hijack protection, account switching, linked devices, unregister, recipient filtering, previews, mute/block,
duplicates, dead-token cleanup, outage retry. Syntax checks on all JS/MJS. Brace-balance check of Kotlin and rules.
The pre-existing browser test suite scores the same (15–16/20, flaky) on your original ZIP and on this one.
**Not run (no Android SDK, no network, no Firebase access here):** Gradle build / Kotlin compile, a real device, real FCM
delivery, the real Firebase Admin SDK and Netlify deployment, Firestore rules in the emulator. Treat the first GitHub
Actions build and the checklist above as the real test.

## Known limits
- The push is triggered by the **sender's** client (the only option on the free Spark plan without Cloud Functions). If the sender's
  app is killed before Firestore confirms the write, that message is safe in Firestore and the recipient sees it on next open,
  but no push is sent for it unless the sender reopens the app within 10 minutes.
- Each sent message = one Netlify function call; check your Netlify plan's function limits.
- `pushSent` markers are tiny but never auto-deleted; add a Firestore TTL policy on field `at` if you want cleanup.
- Left untouched on purpose: the existing Cloud Functions (`index.js`, `functions /`) which need Blaze, and the browser
  `Notification` code in `settings-suite.js`.

## Alternative host: Vercel (use this if Netlify deploys are paused)
Folder `vercel-push/` is a self-contained copy of the same push function for Vercel's free plan (check Vercel's current
free-plan terms and limits yourself). Endpoint: `https://<project>.vercel.app/api/push`.
1. vercel.com -> sign up with GitHub -> *Add New... -> Project* -> import your NetChat repo.
2. **Root Directory: `vercel-push`** (important). Framework preset: Other.
3. *Environment Variables*: add `FIREBASE_SERVICE_ACCOUNT_JSON` (paste the whole key JSON) -> Deploy.
4. Open `https://<project>.vercel.app/api/push` -> expect `{"ok":true,"service":"push","host":"vercel","configured":true}`.
5. Point the app at it: in `netchat-push.js` change the default `ENDPOINT` URL to that address, commit, push.
