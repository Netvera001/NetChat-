# NetChat — deployment guide (settings / polls / disappearing-messages upgrade)

Nothing here changes sign-up, login, sign-out or email verification. Your Firebase project/config are untouched.

## 1. What changed (files)
| Area | Files |
|---|---|
| New settings UI | `settings-suite.js`, `settings-suite.css` (loaded from `index.html`) |
| Hooks | `menu.js` (routes Settings rows to the suite), `script.js`, `netchat-upgrades.js`, `group-suite.js`, `group-info.js`, `chat-menu.js` |
| Security rules | `firestore.rules` (see §4) |
| Indexes / config | `firestore.indexes.json`, `firebase.json` |
| Cloud Functions | `functions/` — **`index.js` and `package.json` were moved here from the project root** because `firebase.json` already pointed at `functions/` (which did not exist). Vera is unchanged. New: `functions/netchat-ops.js` |
| Tests | `tests/settings-suite.test.js`, `tests/fake-firebase.js`, extended `tests/firestore-rules.test.js` |

## 2. Deploy order (important)
```bash
npm i -g firebase-tools && firebase login && firebase use <your-project-id>
cd functions && npm install && cd ..
# a) Cloudinary secrets (needed only for deleting attachments / expiring media files)
firebase functions:secrets:set CLOUDINARY_API_KEY
firebase functions:secrets:set CLOUDINARY_API_SECRET
#    (cloud name defaults to "haludoui"; override with CLOUDINARY_CLOUD_NAME in functions/.env)
# b) Vera secret as you already do (GEMINI_API_KEY etc.)
# c) Firestore indexes first, then functions, then rules, then hosting
firebase deploy --only firestore:indexes
firebase deploy --only functions
firebase deploy --only firestore:rules
firebase deploy --only hosting      # or your existing host (Netlify / GitHub Pages)
```
Wait for the index to finish building (Console › Firestore › Indexes) — the expiry job needs the collection-group index on `messages.expiresAt`.
Deploy **rules and client together**: the new client writes `addedUids/addedAt` when adding group members, `closesAtTs` on polls and `expiresAt` on messages; the new rules require them.

## 3. Optional: Firestore TTL (belt and braces)
The scheduled function `expireMessages` (every 5 min) deletes expired messages. You may also add a TTL policy:
Console › Firestore › TTL › Create policy › collection group `messages`, field `expiresAt`. TTL is not instant (can lag up to ~24 h) – the app also hides expired messages immediately, and the function removes them within ~5 minutes.

## 4. What the rules now enforce
* **Polls**: vote = only your own entry in `pollVotes`; options must be `option_1..option_N` of that poll; single-choice = one option; multiple = unique, ≤ N; empty selection is removed with `deleteField()`; closed/expired polls (`closesAtTs`) reject votes; polls can't be created with pre-seeded votes; question/options immutable.
* **Disappearing messages**: if a chat has a shared timer every non-system message must carry `expiresAt` ≤ now + timer (+6 h clock slack); any `expiresAt` ≤ 91 days; `expiresAt` can't be changed after creation.
* **Group invitations**: adding people to a group requires `addedUids` (≤ 3 per write) and each person's `privacy.grpInv` (Everyone / Contacts-and-inviter-is-their-contact / never Nobody) is checked server-side. New groups start with the creator only and members are added in follow-up writes (community groups excepted).
* **Settings/Profile/Privacy**: validated value sets for `privacy`, `settings`, `signature`.
* **Contacts**: a user may read *only their own entry* in someone's contacts (needed to evaluate "Contacts" visibility).
* **Support**: `supportRequests` create-only, owner-readable.
* Archived chats: owner-only, field-validated. Existing verified-email, ownership and block rules are unchanged.

## 5. Reading support requests
Console › Firestore › `supportRequests` (fields: uid, email, kind = support|problem, category, subject, description, appVersion, userAgent, status, createdAt). There is no admin UI and no outbound email — add one (e.g. a Firebase "Trigger Email" extension) if you want notifications. **No support email address was invented.**

## 6. Running the tests
```bash
npm i -D playwright @firebase/rules-unit-testing firebase && npx playwright install chromium
node tests/run-tests.js                 # auth regression (mock Firebase)
node tests/settings-suite.test.js       # settings UI, 93 checks (fake Firebase)
npx firebase emulators:exec --only firestore --project demo-netchat "node tests/firestore-rules.test.js"   # RULES — run before deploying
```
