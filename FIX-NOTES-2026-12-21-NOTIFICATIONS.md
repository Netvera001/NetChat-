# Notification fix, 2026-12-21

## Why notifications stopped (most likely)
The GitHub workflow builds a DEBUG apk when signing secrets are missing. That debug apk had the package
`netvera.com.netchat.debug`, but `google-services.json` only has `netvera.com.netchat`, so the build
silently switched Firebase push OFF. Debug and release now share one package, so push stays on.
(Uninstall an old ".debug" app before installing the new apk. A debug apk can't be installed over a
release-signed one.)

## Pictures in notifications
- Direct message: sender's profile picture (respects their "profile photo" privacy setting).
- Group message: group picture.
- Channel post: channel picture (new server action `notifyChannel`).
- Admin / systemInbox: new action `notifySystem` (broadcast, support replies, verification notices,
  warnings, invitations, contact requests). Contact requests show the requester's picture; the rest show the NetChat logo.
- If a picture can't be loaded, a coloured initial badge is shown instead.

## You must do
1. Redeploy `vercel-push/` to Vercel (root directory `vercel-push`, env `FIREBASE_SERVICE_ACCOUNT_JSON`).
2. Open `push-check.html` (in the app or browser) to see which link is broken.
3. Rebuild the apk with GitHub Actions and reinstall. Allow notifications on Android 13+.
