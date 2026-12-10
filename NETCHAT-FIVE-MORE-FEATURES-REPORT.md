# NetChat — Pins, Voice Status, Channels, Verified Profiles, QR Codes

## Deploy
1. Publish `firestore.rules` (Firebase console → Firestore → Rules). **The rules were never compiled or run in an emulator** — publish and watch for syntax errors first.
2. Deploy `firestore.indexes.json` (`firebase deploy --only firestore:indexes`), or create the indexes the console links to.
3. Upload all files, hard refresh (service worker cache is now `netchat-shell-v15`).
4. Admin → **Verification** (owner/admin roles).

## Tested here (mock Firestore + headless Chromium)
| Feature | Checks | Result |
|---|---|---|
| Channels | 29 | pass |
| Pins + QR | 23 | pass |
| Voice Status | 18 | pass |
| Verified profiles (owner side + badges) | 20 | pass |
| Admin Verification | 43 | pass |
| Growth/challenge logic | 17 | pass |
| QR encoder | 8 payloads decoded by OpenCV | pass |

## NOT tested
Firestore rules, real Firebase, real Cloudinary, live camera QR scan (needs BarcodeDetector or jsQR from cdnjs), real microphone, real devices, earlier feature suites (search/schedule/expiry/folders/translation) were not re-run after these changes.

## Honest limitations (Spark)
- Progress is computed client-side from create-only event records. Rules can't count, so it is not tamper-proof; the admin re-measures from records before approving.
- Challenge expiry/completion is saved when an admin opens Verification (no scheduler); status is always derived live.
- Group/community history starts 2026-12-09; earlier days show "not tracked", not zero.
- Public channel follower lists are readable by signed-in users; private channels are protected by join code only.
- The verified-list is read by every client.
- QR contains only a public NetChat ID link and is not authentication.
