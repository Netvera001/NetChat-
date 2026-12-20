# NetChat Administration System

Added to the existing NetChat app. Stack unchanged: HTML, CSS, vanilla JS, Firebase Auth, Firestore, Cloudinary. No Cloud Functions, no Blaze, no paid service, no new dependency. `firebase-core.js` (your Firebase config and Auth) is **not modified**; the dashboard imports from it.

## STATUS LEGEND (read this first)
| Item | Status |
|---|---|
| Dashboard code (9 sections), notification centre, broadcast engine | Implemented |
| Dashboard renders on desktop + 390px mobile, no JS errors | **Tested** with a *mock* Firebase SDK (fake data supplied by the test harness only; nothing from the product is fake) |
| All JS files parse (`node --check`) | Tested |
| `firestore.rules` compiles and behaves as intended | **NOT tested** - no Firebase CLI/emulator/network was available. `tests/admin-rules.emulator.test.js` (26 cases) is written but never executed |
| Real Firebase project: reports, support replies, broadcasts, suspensions end-to-end | **NOT tested** (needs your project) |
| Existing chat/Cloudinary features still work | **NOT tested** live; I only touched the report flow, support form, system-inbox rendering and added one script. Cloudinary code untouched |
| Rules deployed | **NO. Nothing was deployed.** You must deploy (below) |

## 1. What I inspected (existing architecture)
- Profiles: `user/{uid}` with `userFullname`, `userEmail`, `netChatID` (`NC`+11 digits), `profileImage`, `createdAt`. **There is no separate username field** - `{username}` in broadcasts resolves to `userFullname` (also `{name}`, `{netchatid}`).
- Profiles are created only *after* e-mail verification (auth.js `createProfileOnce`). Hence "verified users" = profiles; unverified accounts have no Firestore document and **cannot be counted** from the app.
- Chats: `chats/{id}` (+ `messages`), plaintext, **no end-to-end encryption** (your README already says so). Groups are chats with `isGroup`. Communities: `communities/*`.
- Reports: `reports/{id}` (+ receipt `user/{uid}/reports`). Support: `supportRequests`. Official inbox: `systemInbox/{uid}/items` (previously only contact requests). Presence: Realtime DB `presence/{uid}`.
- Cloudinary cloud `haludoui`, unsigned uploads from the browser - untouched.

## 2. The support "permission denied" error
- The live form (`netchat-complete.js`) sends exactly the fields the repo's rules allow, so **I could not reproduce a rejection from the repo code. I cannot see your deployed rules.** Most likely causes: (a) the deployed rules lack the `supportRequests` block / are older than the repo (your README says rules were never auto-deployed), (b) a stale sign-in token without `email_verified`.
- Fixes: the form now refreshes the token and retries once on permission-denied; the rules now also accept the `email` field, the `storage/polls/disappearing/appeal` categories and `appeal` kind (the unused `settings-suite.js` form would have been rejected by the old rules for those reasons).
- User messages are now: success "Your support request has been received. Our support team will review it."; failure "Your support request could not be submitted right now. Please try again later." (offline gets its own message). Success is shown only after Firestore accepts the write. Technical detail goes to the console.
- If it still fails after deploying: open the browser console, the logged `FirebaseError` code tells you which rule.

## 3. Files
**New:** `admin.html`, `admin.css`, `admin-core.js`, `admin-app.js`, `admin-stats.js`, `admin-overview.js`, `admin-users.js`, `admin-reports.js`, `admin-support.js`, `admin-broadcast.js`, `admin-analytics.js` (analytics + system health), `admin-settings.js` (activity log + settings), `netchat-account-guard.js`, `tests/admin-rules.emulator.test.js`, this README.
**Modified:** `firestore.rules` (complete file; original kept as `firestore.rules.pre-admin`), `firestore.indexes.json` (+8 composite indexes), `database.rules.json` (+`.indexOn: ["online"]`), `index.html` (+1 script tag), `netchat-complete.js` (support form), `chat-menu.js` (reports + evidence), `script.js` (system inbox rendering, legacy report handler, `limit` import), `settings-suite.js` (message text only; file is not loaded by index.html). Backups: `*.pre-admin`.
`firestore.rules.proposed` / `database.rules.json.proposed` are older, not used. `storage.rules`: no change needed (Firebase Storage unused, already deny-all).

## 4. Owner setup (exact steps)
1. Sign in to NetChat with the owner account (verified e-mail). Firebase Console -> Authentication -> Users -> copy that user's **User UID**.
2. In `firestore.rules`, replace `REPLACE_WITH_OWNER_UID` (function `ownerUid()`, near the top) with that UID. I did not invent one; until you do, nobody is owner (fail-closed).
3. Deploy: `firebase deploy --only firestore:rules,firestore:indexes,database` (or paste rules in Console -> Firestore -> Rules, Realtime Database -> Rules, and create indexes from `firestore.indexes.json`). Wait for indexes to finish building (Console -> Indexes).
4. Open `admin.html` while signed in as owner. Because the UID has no role document yet, you'll see "Access denied" -> click **"I am the platform owner - finish setup"**. This writes `adminRoles/{ownerUid}`; the rules accept it only for the configured UID.
5. Settings -> Staff & roles -> add admins/moderators/support agents by NetChat number or e-mail.
Never put roles anywhere else: roles live only in `adminRoles`, writable only by the owner UID.

## 5. How it works / privacy design
- **Authorization = rules.** Every read/write is checked server-side from `adminRoles` (owner by hard-coded UID). The UI only decides what to draw.
- **Roles:** Owner (everything, roles, broadcasts); Admin (users, reports, support, analytics, audit, ban); Moderator (reports, investigations, warn, suspend <=29 days, history); Support (support inbox only). Moderators/support cannot grant roles or read audit logs.
- **Conversation investigation without reading private chats:** administrators get **no** read access to `chats`. When someone reports, *their* app saves a snapshot (20 latest messages, with message IDs, senders, timestamps, Cloudinary URLs) into `reports/{id}/evidence` in the same atomic batch as the report, and the reporting dialog tells them so. Evidence is immutable and readable by staff only after a moderator+ creates `investigations/{reportId}` (who, why, when - logged); every later view is also written to the audit log. Limitation: only what the reporter submitted (last 20 messages at report time) can be reviewed; "access" logging on re-views is client-side (rules enforce the investigation record, not each read).
- **Moderation:** warn / suspend / ban(app-level) / restore / dismiss / resolve, each needs a reason, writes `moderationActions` + audit + a notice to the user (and a neutral "reviewed" notice to the reporter) in one batch. No automatic bans. Appeals: the restriction screen has an appeal form that creates a `kind:'appeal'` support request.
- **Enforcement:** `userRestrictions/{uid}` is enforced by rules (send message, create chat, call, contact request are rejected) and by `netchat-account-guard.js` (full-screen notice with reason + appeal). Suspensions expire by timestamp, no server job needed.
- **Broadcasts (no Cloud Functions):** the owner's browser sends in atomic batches of 100 recipients (200 writes). Inbox item id = broadcast id and is create-only -> duplicates are rejected by rules; identical broadcasts within 24h are blocked; "all users" needs typing SEND; failed batches are bisected to isolate bad recipients, failures recorded per user and retryable; final counts are recomputed from delivery records. Interrupted sends can be resumed from History. The tab must stay open while sending. **Scheduling is not offered** (impossible reliably without a server).
- Announcements appear in the existing official "NetChat" inbox card (same style as contact requests), never from a personal account; recipients can only mark read/dismiss.

## 6. Firestore collections (new; all other collections reused)
`adminRoles/{uid}` {role, active, displayName, netChatID, grantedBy, updatedAt} - `userRestrictions/{uid}` {status, reason, until, actionId, updatedBy, updatedAt} - `moderationActions/{id}` - `adminAuditLogs/{id}` {actorUid, actorRole, type, targetId, targetType, reason, meta, createdAt} - `adminNotifications/{id}` - `adminPrefs/{uid}` - `adminSettings/{doc}` (reserved, unused) - `investigations/{reportId}` - `broadcasts/{id}` (+`deliveries/{uid}`) - `reports/{id}/evidence/{messageId}` - `supportRequests/{id}/replies/{id}` (`internal:true` = staff-only notes). Existing `reports`, `supportRequests`, `systemInbox` gained optional fields (`category`, `reportedMessageIds`, `evidenceCount`, decision fields; support `email`, `status` values open/pending/in_progress/resolved/closed - `open` is displayed as "New"). The report vocabulary: submitted=Pending, under_review, action_taken, dismissed, resolved.

## 7. Known limitations (honest list)
1. **Firebase Auth accounts cannot be disabled/deleted from client code.** Suspension/ban is application-level: sign-in still works; writes are blocked by rules and the app shows the notice. A banned person could still *read* what the existing rules let any user read. A determined user could create a new account; permanent disabling needs the Console or Admin SDK.
2. **Conversation and group totals are visible to the platform owner only**, via count queries (the rules let only the owner UID *list* `chats`; the dashboard never downloads chat contents, but the owner's account could technically read them, as the owner already can in the Firebase Console). Admins/moderators see "No access". **Unverified users cannot be counted** (they have no profile); the tile was replaced by the real "New this week" count.
3. **Existing privacy issue I did not change:** `user` documents (including `userEmail`) are readable by every verified user (needed for contact search). The dashboard hides e-mails from moderators/support, but that is cosmetic until e-mails move to a private document.
4. Search is prefix-based on real fields (name with case variants, NetChat number, e-mail, user ID). No mid-word/full-text search without a paid service. Support text search filters only already-loaded rows.
5. Online/last-active come from presence flags: approximate (stale after crashes); users' "last seen" privacy settings are not applied to staff.
6. Audit log: append-only for all app users, but **not** cryptographically immutable (Console/Admin SDK can alter data).
7. System Health shows "Not checked" for: failed support/report submissions (never reach Firestore), disappearing-message cleanup (TTL status only in Console), app errors (no central log). Cloudinary is only a reachability check, not an upload test.
8. Existing code in `netchat-complete.js` imports Firebase **Functions** (`getFunctions`) for achievements/invites; those callables need Blaze. They were there before; I did not touch them.
9. Rules limits (e.g. the 20-document-access cap per batch for the broadcast writes, which reuse one cached `exists()`) are expected to be fine but **unverified until you run the emulator test**.

## 8. Firestore usage (Spark: 50k reads / 20k writes / day)
- Dashboard open: ~12 count queries (≈1 read per 1,000 records each) + 28 count queries for the 14-day charts + 4 list previews (6 docs each) ≈ 60-100 reads.
- Notifications: up to 3 live listeners x <=20 docs on open, then only changes. Registrations listener is off by default.
- Users list: 25 docs/page (+1 restriction lookup per page). Reports/support: 20/page. Audit: 25/page. Opening one report/ticket: ~5-10 reads.
- Analytics: 1 count query per bucket (30 per chart).
- **Broadcast: 2 writes per recipient** + about 1 read per 100 recipients. 5,000 users = 10,000 writes (half your daily quota). The composer blocks sends needing more than ~19,000 writes and shows the estimate first.
- Rules add 1 extra document read per message/chat/call write for the restriction check, and staff operations add 1 role-document read.

## 9. Test results
Implemented + **tested with mock SDK**: overview, users, reports, support, broadcast, analytics, health, activity log, settings render without errors on desktop and mobile (no horizontal overflow). Everything in your list items 1-14 and 15-16 is **Not tested** against real Firebase; item 17 (mobile/desktop) tested with the mock only. Run the emulator test file and the manual matrix with test accounts before launch.

## 10. Confirmation
No Cloud Functions added, no Blaze-only features, no paid APIs, no new frameworks or npm dependencies, Cloudinary not touched, no secrets in client code (the owner UID in rules is an identifier, not a secret).

## Update (v2)
- Real data everywhere: no N/A tiles. Suspended count no longer needs a composite index. Online count falls back to reading presence if the indexed query is unavailable. Moderation/report/support tabs in a user's profile no longer need indexes.
- Index errors now show a one-tap **Create index** link. **You still must deploy `firestore.rules` (changed: owner may count `chats`) and `firestore.indexes.json`** for the Reports (Recent/Settled) and Support status filters.
- Fixed the Activity log crash (entries without an actor).
- The sidebar shows the signed-in administrator's real profile picture and name instead of the "N" logo.
- Layout: 2-column tiles on phones, wrapping tabs, full-width action buttons; still tested only with a mock SDK.
