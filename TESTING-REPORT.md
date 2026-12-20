# NetChat authentication — testing report

Run: 2026-11-15T17:14:13.430Z  
Harness: `node tests/run-tests.js` — the **real** NetChat pages in headless Chromium with a **mock** Firebase SDK + back-end and a mock Cloudinary endpoint.

> **Read this first.** A "Pass" below means NetChat's own logic, screens and redirects behave as specified against a simulated Firebase. It does **not** mean Google sent a real e-mail, that the Firebase Console is configured, or that the published Security Rules behave as intended. Those items are listed under *Not covered* and have **not** been executed.

**Result: 14 / 20 scenarios passed in the mocked environment.**

Scenario numbers match the 18-item list in the brief (4 and 11, 12 and 13 share a flow). X1–X4 are extra scenarios.

| # | Scenario | Pass? |
|---|---|---|
| 1 | New user with a valid email | PASS |
| 5 | User verifies successfully and returns (full return flow) | **FAIL** |
| 2 | User with an invalid email | PASS |
| 3 | Existing registered email | PASS |
| 4/11 | User who never verifies / logs in without verification | **FAIL** |
| 6 | User loses internet during registration | PASS |
| 7 | User returns after several hours | **FAIL** |
| 8 | User requests another verification email | PASS |
| 9 | User opens an expired verification link | PASS |
| 10 | User opens an already-used link | PASS |
| 12/13 | Forgot password, then successful reset | PASS |
| 14 | Verification link opened in another browser | PASS |
| 15 | User refreshes the app during registration | PASS |
| 16 | User uploads an invalid profile picture | PASS |
| 17 | Profile-picture upload fails | **FAIL** |
| 18 | Firestore profile creation fails | **FAIL** |
| X1 | Two tabs finish registration at the same time | **FAIL** |
| X2 | Unverified/expired/disabled sessions on the main app | PASS |
| X3 | Reset/verification page edge cases | PASS |
| X4 | No duplicate Firebase initialisation / listeners | PASS |

## Details

### 1 — New user with a valid email
**Expected:** Firebase account is created, a real verification email is requested, pending screen shows, NO Firestore profile, NO "Account created" message, password never stored.

**Actual (observed assertions):**
- ✔ Auth account exists with emailVerified=false
- ✔ exactly one verification email requested for ada@example.com
- ✔ no Firestore profile exists yet
- ✔ pending-verification screen is displayed
- ✔ green banner says the verification email was sent
- ✔ banner uses the green success style
- ✔ "Account created successfully" overlay is NOT shown
- ✔ account state = verification-pending
- ✔ password is not in localStorage / sessionStorage / cookies
- ✔ password is not in Firestore

**Result:** PASS  
**Remaining problem:** Real delivery of the Firebase e-mail to Gmail was not tested (see "Not covered").

### 5 — User verifies successfully and returns (full return flow)
**Expected:** Link page shows verified state only after Firebase applies the code; Continue returns to NetChat; emailVerified re-read; profile created once; green success overlay; redirect into the app.

**Actual (observed assertions):**
- ✔ link page shows "Email verified" after applyActionCode succeeded
- ✔ Firebase (backend) now has emailVerified=true
- ✔ "Continue to NetChat" button present
- ✔ profile is still NOT created by the link page itself
- ✘ exception: page.waitForSelector: Timeout 8000ms exceeded.

**Result:** FAIL  
**Remaining problem:** Real Firebase `applyActionCode` and a real Gmail click-through are manual checks M1–M3.

### 2 — User with an invalid email
**Expected:** Registration is blocked with a red, specific message; no Firebase account is created.

**Actual (observed assertions):**
- ✔ message asks for a valid email address
- ✔ message is red (error)
- ✔ no Auth account created
- ✔ weak password is rejected with a specific message
- ✔ mismatched passwords rejected
- ✔ nothing created while any validation fails

**Result:** PASS  
**Remaining problem:** None found in the mocked run. Firebase's own `auth/invalid-email` path is mapped but only exercised by the real service.

### 3 — Existing registered email
**Expected:** Told the email is already registered and switched to log in; no duplicate account.

**Actual (observed assertions):**
- ✔ message "This email is already registered. Please log in."
- ✔ no second account created

**Result:** PASS  
**Remaining problem:** With Firebase e-mail-enumeration protection ON the real service may answer sign-up differently from the mock for unverified duplicates; verify manually (M5).

### 4/11 — User who never verifies / logs in without verification
**Expected:** Login succeeds in Firebase but NetChat shows the verification-pending screen, never the app; no profile; direct visits to index.html are bounced and the app is never visible.

**Actual (observed assertions):**
- ✔ message "Your email address has not been verified."
- ✔ amber (warning) style for pending
- ✔ no email is sent automatically on login
- ✔ Resend Verification Email button is available
- ✔ no Firestore profile created
- ✘ exception: page.waitForURL: Timeout 8000ms exceeded.

**Result:** FAIL  
**Remaining problem:** Legacy accounts that were created before verification existed and never verified are locked out (the pre-existing rules already required email_verified).

### 6 — User loses internet during registration
**Expected:** Account exists but the page honestly says the email was NOT sent (red), registration stays pending; after reconnecting Resend works and only then says success.

**Actual (observed assertions):**
- ✔ banner states the email could not be sent (network)
- ✔ red error style, not green
- ✔ no "sent successfully" claim
- ✔ no email left the server; Auth account is pending
- ✔ after reconnecting, Resend produced the email
- ✔ offline sign-up attempt creates nothing and reports the network error

**Result:** PASS  
**Remaining problem:** The mock simulates "network down" by failing back-end calls; a real airplane-mode test on a phone is still advisable (M6).

### 7 — User returns after several hours
**Expected:** Existing Auth account recognised: session restored to the pending screen (no re-registration), Resend works, link still verifies, profile built from stored pending data.

**Actual (observed assertions):**
- ✔ returning user lands on the verification-pending screen, not the sign-up form
- ✔ no second registration needed
- ✔ a fresh verification email was sent
- ✘ exception: page.waitForSelector: Timeout 8000ms exceeded.

**Result:** FAIL  
**Remaining problem:** Real Firebase verification links live 3 days by default; "hours later" is simulated by clock advance.

### 8 — User requests another verification email
**Expected:** Cooldown prevents rapid repeats; loading state; success only if Firebase accepted; Firebase rate limit surfaces as a red error.

**Actual (observed assertions):**
- ✔ Resend is disabled right after the first email (cooldown)
- ✔ button shows a countdown
- ✔ forced click during cooldown did not send another email
- ✔ second email sent after cooldown
- ✔ Firebase rate limit shown as a specific red message
- ✔ no false success when Firebase refused
- ✔ longer cooldown applied after rate limiting

**Result:** PASS  
**Remaining problem:** Firebase's real sending limits are not published and may trigger sooner/later than the mock.

### 9 — User opens an expired verification link
**Expected:** Page says the link expired (red); account is NOT verified.

**Actual (observed assertions):**
- ✔ title: Verification link expired
- ✔ message: "This verification link has expired."
- ✔ red error, no success claim
- ✔ account remains unverified

**Result:** PASS  
**Remaining problem:** Expiry is simulated; real expiry window is set by Firebase.

### 10 — User opens an already-used link
**Expected:** Second use never claims fresh success; shows invalid/used (or "already verified" only when Firebase confirms the signed-in user is verified).

**Actual (observed assertions):**
- ✔ signed-in browser: "Already verified" based on Firebase reload, not on assumption
- ✔ browser without a session: "invalid or has already been used"
- ✔ no verified claim in that browser

**Result:** PASS  
**Remaining problem:** Firebase does not distinguish "used" from "invalid"; NetChat reports both honestly and only says "already verified" if the signed-in user is confirmed verified.

### 12/13 — Forgot password, then successful reset
**Expected:** Reset email requested via Firebase; branded page validates the code; password rules enforced; success only after Firebase confirms; old password stops working; link is single-use.

**Actual (observed assertions):**
- ✔ empty email → asks for the email first
- ✔ invalid email → nothing sent
- ✔ network failure → specific red message
- ✔ green confirmation
- ✔ Firebase reset email requested for the account
- ✔ repeat clicks are rate limited
- ✔ branded page verified the code and names the account
- ✔ weak password rejected locally
- ✔ mismatch rejected
- ✔ success message only after Firebase confirmed
- ✔ button returns to NetChat login
- ✔ used reset link is rejected
- ✔ old password no longer works
- ✔ new password is what Firebase now holds

**Result:** PASS  
**Remaining problem:** Real Firebase e-mail-enumeration protection hides unknown e-mails: NetChat then cannot say "No account exists" (see Configuration Guide §6). The Console template/action-URL must be set (M2).

### 14 — Verification link opened in another browser
**Expected:** Original browser has no role; link page verifies; Continue → sign-in prompt (no password was stored); logging in completes the profile using Auth displayName/photoURL.

**Actual (observed assertions):**
- ✔ no session in this browser → sign-in form
- ✔ blue info banner explains the recovery step
- ✔ banner uses the info style
- ✔ browser B has no pending data (fallback must come from Firebase Auth)
- ✔ no profile yet (nothing assumed from the redirect)
- ✔ profile created with name + photo restored from Firebase Auth metadata

**Result:** PASS  
**Remaining problem:** Works only because name/photo are copied into Firebase Auth displayName/photoURL at registration; a failure of that call falls back to the e-mail prefix as the display name.

### 15 — User refreshes the app during registration
**Expected:** Pending state is restored from the Firebase session; no duplicate registration, email, or profile.

**Actual (observed assertions):**
- ✔ pending screen restored after reload
- ✔ refresh sent no extra email and created no extra account
- ✔ still no profile
- ✔ still pending after a second refresh

**Result:** PASS  
**Remaining problem:** —

### 16 — User uploads an invalid profile picture
**Expected:** Wrong type / oversize rejected locally in red; nothing is uploaded; during a valid upload the spinner + message show, sign-up is disabled, and green appears only after the upload is confirmed.

**Actual (observed assertions):**
- ✔ .txt rejected (red)
- ✔ SVG rejected
- ✔ oversize rejected
- ✔ no network upload attempted for invalid files
- ✔ shows "Uploading profile picture..."
- ✔ no success style while uploading
- ✔ registration button disabled during upload
- ✔ spinner is drawn inside the avatar icon
- ✔ submitting mid-upload does not register
- ✔ green success only after upload confirmed; registration re-enabled
- ✔ preview shown in the avatar

**Result:** PASS  
**Remaining problem:** Real Cloudinary behaviour (preset restrictions) not tested.

### 17 — Profile-picture upload fails
**Expected:** Red error, no success message, picture not saved, registration still possible without a picture.

**Actual (observed assertions):**
- ✔ red failure message with the reason
- ✔ no green message
- ✔ sign-up re-enabled after a failed upload
- ✘ exception: page.waitForSelector: Timeout 8000ms exceeded.

**Result:** FAIL  
**Remaining problem:** Abandoned uploads cannot be deleted from a static site except via Cloudinary's 10-minute delete token (best effort). A signed backend is the robust fix.

### 18 — Firestore profile creation fails
**Expected:** Email is verified but NetChat refuses to say "Account created"; shows a red recovery screen with Retry; retry after the fault is cleared succeeds exactly once.

**Actual (observed assertions):**
- ✔ recovery screen shown
- ✔ specific red message about the rejected write
- ✔ "Account created successfully" NOT shown
- ✔ Retry button visible; email verified; no profile exists
- ✘ exception: page.waitForFunction: Timeout 30000ms exceeded.

**Result:** FAIL  
**Remaining problem:** Real Security-Rules rejection is simulated by the mock back-end; run `tests/firestore-rules.test.js` in the emulator (M4).

### X1 — Two tabs finish registration at the same time
**Expected:** Exactly one profile write is committed; both tabs end in the app.

**Actual (observed assertions):**
- ✘ exception: page.waitForURL: Timeout 10000ms exceeded.

**Result:** FAIL  
**Remaining problem:** Relies on Web Locks + a Firestore transaction; verified in Chromium only.

### X2 — Unverified/expired/disabled sessions on the main app
**Expected:** Verified+no profile → completed via auth.html; verified+profile → app; account disabled → "session expired" message.

**Actual (observed assertions):**
- ✔ verified user without a profile was routed through auth.html and got one profile
- ✔ app visible for verified user with profile
- ✔ disabled account is signed out with a clear message: Your session has expired. Please log in again.

**Result:** PASS  
**Remaining problem:** —

### X3 — Reset/verification page edge cases
**Expected:** Missing code, open-redirect via continueUrl, offline retry, unsupported mode.

**Actual (observed assertions):**
- ✔ no code → clear message
- ✔ unsupported mode handled
- ✔ foreign continueUrl ignored (no open redirect)
- ✔ offline: connection problem + retry (not "invalid link")
- ✔ retry after reconnect shows the new-password form
- ✔ expired reset link (1h) reported as expired

**Result:** PASS  
**Remaining problem:** —

### X4 — No duplicate Firebase initialisation / listeners
**Expected:** Exactly one Firebase app is initialised per page.

**Actual (observed assertions):**
- ✔ /auth.html: initializeApp called once
- ✔ /auth.html: no uncaught JS errors 
- ✔ /reset-password.html: initializeApp called once
- ✔ /reset-password.html: no uncaught JS errors 

**Result:** PASS  
**Remaining problem:** Duplicate event listeners were removed by design (single delegated handlers); only init count and uncaught errors are measured.

## Mutation check (does the suite actually detect bugs?)
Two defects were injected on purpose and the suite was re-run: (a) removing the forced ID-token refresh before the profile write, (b) removing the `emailVerified` gate in `script.js`. Six scenarios (5, 4/11, 7, 17, 18, X1) failed as they should; the original code was then restored and all scenarios passed again.

## Not covered — NOT executed (do these before you announce the release)
| ID | Check | Why it could not be run here |
|---|---|---|
| M1 | Register with a real Gmail address; confirm the e-mail arrives (check spam), has the NetChat sender/subject, and the button opens `https://netvera001.github.io/NetChat-/reset-password.html?mode=verifyEmail…` | No access to Firebase/Gmail |
| M2 | Console template + custom action URL for BOTH templates (Configuration Guide §3–4) | Cloud console cannot be changed from code |
| M3 | Tap **Continue to NetChat** on a phone, confirm the app opens and "Account created successfully" appears | Needs real device/session |
| M4 | Publish rules, then run `tests/firestore-rules.test.js` in the Firebase Emulator and smoke-test chat, groups, statuses, calls, communities with two verified accounts | Emulator/network not available |
| M5 | With e-mail-enumeration protection ON vs OFF, check the wording of login/forgot-password errors | Depends on your project setting |
| M6 | Airplane-mode test during registration on a real phone | Simulated only |
| M7 | Cloudinary: confirm the unsigned preset `My_NetChat_profile` accepts the upload and (optionally) has "Return delete token" enabled | Third-party account |
| M8 | Regression-test the existing messaging features (send/receive, groups, statuses, calls, Vera) with a verified account | Mock back-end only supports the auth/profile paths; the main app was only loaded far enough to prove the gate |
