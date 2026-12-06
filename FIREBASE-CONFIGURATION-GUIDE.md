# NetChat — Firebase configuration guide
Project ID: `example-48a2b` · Site: `https://netvera001.github.io/NetChat-/`

Code cannot change the Firebase Console. Do every step below once, in this order.

## 1. Email/Password provider
Console → **Authentication → Sign-in method → Email/Password → Enable** (leave "Email link (passwordless)" off).

## 2. Authorized domains
**Authentication → Settings → Authorized domains** must contain:
- `netvera001.github.io` ← required (the domain only, no `/NetChat-/` path)
- `localhost` (for local testing; present by default)

If it is missing, sending e-mails fails with `auth/unauthorized-continue-uri` and NetChat shows: *"This NetChat web address is not authorized in Firebase…"*.

## 3. Email-verification template
**Authentication → Templates → Email address verification (pencil icon)**
- **Sender name:** `NetChat`
- **Subject:** `Verify your NetChat email address`
- **Message:** keep Firebase's `%LINK%` placeholder, e.g.
  `Hello,<br>Follow this link to verify your email address and finish creating your NetChat account.<br><br>%LINK%<br><br>If you didn't create a NetChat account, ignore this email.<br>The NetChat team`
- **Customize action URL:** `https://netvera001.github.io/NetChat-/reset-password.html` → Save.

## 4. Password-reset template
**Authentication → Templates → Password reset (pencil icon)**
- **Sender name:** `NetChat`  ·  **Subject:** `Reset your NetChat password`
- Keep `%LINK%`.
- **Customize action URL:** the same `https://netvera001.github.io/NetChat-/reset-password.html` → Save.
(The custom action URL is set **per template**; do both.) After saving, request a *new* e-mail — links already sent keep the old URL.

The sender *address* stays `noreply@example-48a2b.firebaseapp.com` unless you configure a custom sender domain (Templates → pencil → "Customize domain"/SMTP). That is the only way to make the From address itself say NetChat.

## 5. How the links behave
`reset-password.html?mode=verifyEmail|resetPassword&oobCode=…&continueUrl=…` is a static page: it calls Firebase `applyActionCode` / `verifyPasswordResetCode` / `confirmPasswordReset` from the browser. It works on GitHub Pages — no server is needed for these actions. `continueUrl` is only followed if it is on the same origin and points to `auth.html`.

## 6. E-mail enumeration protection (affects wording of errors)
**Authentication → Settings → User actions → Email enumeration protection.**
- **ON (default for new projects, recommended):** Firebase answers wrong-password and unknown-email identically (`auth/invalid-credential`) and "reset password" never reveals whether an address exists. NetChat then says *"Incorrect email or password."* and *"If x is registered with NetChat, a reset e-mail is on its way."* It **cannot** truthfully say "No account exists with this email address."
- **OFF:** Firebase returns `auth/user-not-found`, and NetChat shows *"No account exists with this email address."* The price is that anyone can probe which e-mails are registered.
This is a Firebase limitation, not something client code can work around honestly.

## 7. Security Rules
Publish the files in this package (Console → Firestore → Rules, or `firebase deploy --only firestore:rules,database`):
- `firestore.rules` — every rule requires `request.auth.token.email_verified == true`; profile create/update validated; chats/messages by membership.
- `database.rules.json` — Realtime Database presence/typing, verified users only.
- `storage.rules` — deny-all, only if you enable Storage. **NetChat does not use Firebase Storage** (profile pictures live on Cloudinary), so there are no Storage rules to relax.
Do **not** use `allow read, write: if true`. The previous `firestore.rules.proposed` / `database.rules.json.proposed` (which dropped the verification check) were deleted from this package.

## 8. Optional hardening
- **API-key referrer restriction:** Google Cloud Console → APIs & Services → Credentials → the Browser key → *HTTP referrers*: `https://netvera001.github.io/*`, `http://localhost:*/*`. (The web apiKey is not a secret, but restricting it is good practice.)
- **App Check** (reCAPTCHA v3) to limit abuse of sign-up and e-mail sending.
- **Clean up abandoned sign-ups:** unverified Auth accounts stay in Firebase until deleted. GitHub Pages cannot run scheduled jobs; use a scheduled Cloud Function (Blaze plan) with the Admin SDK to delete users where `emailVerified === false` and `metadata.creationTime` is older than e.g. 7 days. (Not included/untested.)
- **Cloudinary:** the unsigned preset `My_NetChat_profile` lets anyone upload. Restrict allowed formats and size in the preset, enable "Return delete token" so replaced pictures are removed (NetChat tries this, valid ~10 min), and move to signed uploads behind a backend for real cleanup of abandoned pictures.

## 9. Known limitation you should decide on
Profile documents (`user/{uid}`) include `userEmail`, and the app's contact search needs every **verified** user to be able to read them. So any verified NetChat user can read other users' e-mail addresses. Fixing it means moving e-mail to a private sub-document and searching via a backend/Cloud Function — a larger change I did not make because it would alter existing features.
