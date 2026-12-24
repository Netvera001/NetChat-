# Admin gate setup (beginner guide)

## Already done in the project
Worker code, SQL file, search-bar entry, registration/verification/login screens, hash maker.

## You must do
**1. Accounts**
- Email: sign up at brevo.com. Verify your sender email under Senders. Create an API key (SMTP & API).
- SMS: sign up at twilio.com. Create a Verify service. Copy Account SID, Auth Token and the Service SID (starts VA). Trial accounts normally send only to numbers you verify in Twilio. Check SMS to Nigeria is allowed (Geo permissions) and current prices.

**2. Database** — Cloudflare dashboard > Storage & Databases > D1 > **vera-db** > Console. Paste all of `cloudflare-vera/admin-gate.sql` and run it. (If the console accepts only one statement, run one line at a time.)

**3. Hashes** — Open `make-hash.html` in Chrome (from your own computer or your site). Make one hash for your **owner password** and one for your **first secret code** (8+ characters, no spaces). Use two different values.

**4. Secrets** — Workers & Pages > **vera-api** > Settings > Variables and Secrets > Add, type **Secret**:

| Name | Value |
|---|---|
| MAIN_OWNER_UID | your Firebase UID (Firebase console > Authentication > Users). Your rules currently use MCSIPKCVlycb0y35bcuWlkZija62 — confirm it is you |
| OWNER_PASSWORD_HASH | owner password hash |
| INITIAL_CODE_HASH | secret code hash |
| GATE_PEPPER | any long random text (40+ characters); never change it |
| BREVO_API_KEY | from Brevo |
| EMAIL_FROM | your verified Brevo sender |
| TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_VERIFY_SID | from Twilio |

The D1 binding `DB` is already in `wrangler.toml`.

**5. Deploy the Worker** — on a computer, in the `cloudflare-vera` folder: `npx wrangler login`, then `npx wrangler deploy`. (netchat-push is not touched.)

**6. Publish the website** — upload the changed files to GitHub Pages: index.html, sw.js, admin-app.js, the three admin-gate-*.js files. Rebuild the Android APK if it bundles these files.

## Test
1. Close and reopen NetChat (twice, so it updates).
2. Signed in as owner, type the first secret code in chat search and press Enter.
3. Fill the form (phone like +2348012345678), enter both codes, then the owner password. The dashboard opens.
4. Next time: code, Enter, admin password. The code in the form at step 3 is now the active one.
5. Sign in as another user and type the code: nothing should happen.
6. Audit log: D1 console, `SELECT * FROM gate_audit ORDER BY id DESC LIMIT 20;`

## Good to know
- Locked out by rate limit: `DELETE FROM gate_limits;`
- Forgot admin password or code: `DELETE FROM gate_admin;` then register again with the first code.
- The password screen protects the dashboard **page** for the owner. Dashboard data is still protected by Firebase rules (your UID), not by this password. So secure the owner's Firebase account with a strong, unique password.
- Other staff listed in adminRoles keep their existing access.
- If the Worker's secrets are missing, the dashboard opens as before.
- Free Workers have a small CPU limit. If you see "exceeded CPU" errors (password hashing), upgrade to Workers Paid.
