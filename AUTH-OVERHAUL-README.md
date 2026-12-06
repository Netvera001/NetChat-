# NetChat authentication & account-security overhaul

## Audit — what was actually wrong
| # | Finding (in the supplied project) | Severity |
|---|---|---|
| 1 | `index.html`/`script.js` never checked `emailVerified`: any signed-in Auth account (including a freshly registered, unverified one — the previous flow kept the session alive) could open the app UI. | **Critical** |
| 2 | `script.js` silently **created a profile** for any signed-in user lacking one (even unverified), with a made-up ID `NC-<uid>`. | **Critical** |
| 3 | `firestore.rules`: `user/{id}` owner could write **any** field → a user could change their own `netChatID`, e-mail, or reset the server-side `veraUsage` quota. | High |
| 4 | `firestore.rules.proposed` and `database.rules.json.proposed` shipped in the zip drop the `email_verified` checks (one paste away from an open system). | High |
| 5 | Firebase ID-token claim `email_verified` is stale until refreshed → after verifying, rule-protected writes fail with permission-denied. Not handled. | High |
| 6 | Login of an unverified user auto-sent a verification e-mail every attempt and signed them out; Resend required typing the password again; no cooldown; refresh lost the pending screen (no session restoration). | Medium |
| 7 | `auth.html#login` links (from the reset page) were ignored. | Medium |
| 8 | Firebase config copy-pasted in 3 files; duplicate `reports` rule blocks with contradictory results. | Low |
| 9 | Generic errors ("We could not complete that request"); invalid-action / network failures on the action page conflated. | Low |
| 10 | Avatar upload: no type whitelist (SVG), registration not blocked while uploading, success shown but never cleaned up. | Low |

## What changed (files)
**New:** `firebase-core.js` (single config/init, password policy, error messages, safe continue-URL), `storage.rules`, `FIREBASE-CONFIGURATION-GUIDE.md`, `DEPLOYMENT-GUIDE-GITHUB-PAGES.md`, `TESTING-REPORT.md`, `tests/`.
**Rewritten:** `auth.js`, `auth.html`, `reset-password.js`.
**Edited:** `auth.css` (banners, states), `reset-password.html/.css`, `script.js` (auth gate, shared Firebase, no profile fabrication), `index.html` (fail-closed visibility gate), `menu.js` (logout flag), `firestore.rules`.
**Removed:** `*.proposed` rule files. **Moved:** 3 superseded auth READMEs → `docs/legacy/`.
Untouched: all messaging, groups, statuses, calls, Vera, emoji, chat-menu, CSS themes.

## How it works now
`signed-out → registration-pending → verification-pending → email-verified → profile-pending → registered` (+ `session-expired`), exposed as `data-account-state` on `<body>` in `auth.html`.
1. Sign-up creates the Firebase account, stores name/e-mail/photo-URL (never the password) locally **and** in Auth `displayName`/`photoURL`, sends the verification e-mail, shows the pending screen. No Firestore profile.
2. The pending screen polls/reloads the real Firebase user, offers *I've verified*, *Resend* (60 s cooldown, 5 min after Firebase rate-limits) and *Use a different account*.
3. Email link → `reset-password.html` → `applyActionCode` → "Email verified" → Continue → `auth.html?verified=1`.
4. `auth.html` re-reads `emailVerified` from Firebase, force-refreshes the ID token, creates `user/{uid}` in a transaction under a cross-tab lock, confirms it from the server, **then** shows the green *Account created successfully* overlay and enters the app.
5. Other browser / lost session: sign in with e-mail + password; the profile is built from the Auth metadata. A failed profile write shows a red *Almost there* screen with Retry — never a success message.
6. `index.html` is invisible until `script.js` has confirmed (a) a user, (b) `emailVerified` after `reload()`, (c) a fresh token, (d) an existing profile. Otherwise it redirects to `auth.html`. Rules enforce the same server-side.

## Things you must still do
Follow `FIREBASE-CONFIGURATION-GUIDE.md`, deploy, and run the manual checks in `TESTING-REPORT.md`. Mocked tests passed 20/20; **real e-mail delivery, console setup and the published rules were not tested.**
