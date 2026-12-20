# NetChat Administration System (Spark-plan compatible)

No Cloud Functions, no Blaze features, no framework, no new paid service. Plain HTML/CSS/JS + Firestore rules.
Cloudinary and authentication are untouched; evidence media is shown from the Cloudinary URLs already stored on messages.

## 0. Read this first: conflict with the previous 2.4.1 package
The 2.4.1 package I delivered earlier **used Cloud Functions (Blaze-only)**. That was against your plan limits and I should have asked. Effect on a Spark project:
- **Do not run `firebase deploy --only functions`** (it will refuse without billing). Deploy only `firestore:rules,firestore:indexes,database`.
- Achievements, invitation crediting and the server-side expiry job in `functions/` **cannot run on Spark**. The Achievements screen will show "unavailable". I did not redesign it in this turn — decide whether you want a client-side (unverifiable, forgeable) version or to leave it off.
- Disappearing messages are fixed for Spark instead: expired messages are hidden instantly, and any participant's app now deletes them (new rule allows delete only after `expiresAt`) while the chat is open. Messages in chats nobody opens stay stored until someone does.
- The “permission denied” on support requests: the old request path and its rule were added by **my 2.4.1 rules** (`supportRequests`, status `open`). If those rules weren't published, Firestore's default deny rejected the write. The rules now accept status `new` (plus user name / NetChat number) and the app sends exactly that; users see plain-language messages instead of Firebase text. I could not reproduce it against your live project.

## 1. What I inspected (real structure)
- Users: `user/{uid}` with `userFullname, userEmail, netChatID (NC + 11 digits), theNewCreatedUser, profileImage, about, privacy, createdAt`. **There is no username field** — `{username}` in broadcasts is replaced by `userFullname`; search is by name/NetChat number/email.
- Only users with a verified email get a profile, so **unverified users do not exist in Firestore** (no honest "unverified" count).
- Reports: top-level `reports` (`reporterUid, targetUid, targetType, chatId/conversationId, reason, description, status:'submitted'`). The report flow does not capture message IDs; investigation shows conversation context up to the report time instead. Existing rules allowed no review/update — now moderators can.
- Chats: `chats/{id}/messages` (plaintext, no E2E encryption), media = Cloudinary URLs. Presence: Realtime Database `presence/{uid}`.
- No "official NetChat message" design existed; notices use the existing `nc-*` components plus a "NetChat" row at the top of the chat list.

## 2. New files / modified files
New: `admin.html`, `admin.css`, `admin.js`, `netchat-admin-client.js`, `tests/admin-rules.emulator.test.js`, this README.
Modified: `firestore.rules` (full file provided), `database.rules.json` (+`.indexOn online`), `index.html` (loads the user-side module), `script.js` (title for notices screen), `netchat-complete.js` (support flow, replies, expiry sweep), `netchat-complete.css`, `firestore.indexes.json` (TTL override removed).

## 3. Owner setup (exact)
1. Sign in to NetChat with the account that will be the owner (email must be verified).
2. Firebase console → Authentication → Users → copy that account's **User UID**.
3. In `firestore.rules`, replace `REPLACE_WITH_OWNER_UID` (function `ownerUid()`) with it. I did not invent one — until you do, nobody is owner.
4. `firebase deploy --only firestore:rules,firestore:indexes,database` (or paste the rules in the console). Nothing is deployed by me.
5. Open `admin.html` while signed in as the owner. Roles → Admin settings → assign moderators/support agents by NetChat number.
Role is never read from client claims: the dashboard detects the owner by attempting an owner-only list query, others by their `adminRoles/{uid}` document; every write is checked again by the rules.

## 4. Collections
`adminRoles/{uid}` · `accountRestrictions/{uid}` · `moderationActions/{id}` · `investigations/{chatId_modUid}` · `reportEvidence/{reportId}/items/{msgId}` · `appeals/{id}` · `adminAuditLogs/{id}` · `adminState/{uid}` · `broadcasts/{id}` (+`batches/{n}`) · `user/{uid}/notices/{id}` (announcements, support replies, warnings) · `supportRequests/{id}` (+`replies`, `notes`). Existing `reports` gains review fields. No admin notification collection: the bell is two small live queries (new reports, new support requests) and a per-admin "read before" marker.

## 5. How the hard parts work
- **Restrictions**: app-level. `accountRestrictions` is enforced by the rules on message, report and support creation (`notRestricted()`), plus a blocking notice with an appeal form. Suspensions expire by timestamp with no cron. **The Firebase Auth account is not disabled or deleted** — that needs the Admin SDK (Blaze/server). A banned user can still sign in and read their own data.
- **Investigations**: a moderator creates `investigations/{chatId}_{uid}` for a real report about that chat (24 h). Only then do the rules let them read that one chat's messages; the audit log records who/what/when/why. Limit: rules cannot restrict *which* messages in that chat are readable during the window — the UI only requests messages up to 30 min after the report. Moderators/owner never get blanket access.
- **Broadcasts**: the owner's browser writes one `user/{uid}/notices/{broadcastId}` doc per recipient in batches of 100 (personalised `{username}`), records each batch as delivered/failed, and "Retry failed" re-sends only failed batches. Deterministic doc IDs prevent duplicate delivery; an identical title+text+audience is refused as a duplicate. "Delivered" counts only committed batches. The tab must stay open; **no scheduling** (impossible without a server). Recipients can only mark notices read.
- **Audit log**: append-only via rules (no update/delete for anyone in the app). Not cryptographically immutable — a project owner in the Firebase console can still alter it.

## 6. Spark quota cost (rough)
- Overview: ~8 count queries (each ≥1 read) + ~4 small lists (≈20 reads). Users: 25 reads/page + ≤200 restriction docs. Reports/Support: ≤50 reads per tab load. Analytics: ≈3×days+8 count reads. Bell: 2 listeners, ≤40 doc reads at open then 1 per change.
- Broadcast to N users: **N writes** (+ ~N/100 batch docs). Spark allows 20,000 writes/day, so a 5,000-user broadcast uses a quarter of a day's writes; each recipient also needs 1 read to see it.
- **Every message sent now costs one extra read** (the `accountRestrictions` lookup in `notRestricted()`), roughly +1 read per message against the 50,000/day Spark limit. If that is too costly for you, delete the `&& notRestricted()` line in the message create rule (restricted users would then only be blocked by the notice screen).

## 7. Status
| Item | State |
|---|---|
| Admin pages, roles, users, reports, support, broadcasts, analytics, health, audit, settings, bell | Implemented |
| User-side restriction notice + appeal, notices screen, support threads, expiry sweep | Implemented |
| Complete updated rules | Provided, **not deployed by me** |
| `node --check` of all JS | Tested (passes) |
| Everything involving Firebase (rules, queries, batches, dashboard on phone/desktop, existing chat/Cloudinary uploads) | **Not tested** — no network, Firebase CLI or browser in my sandbox |
| `tests/admin-rules.emulator.test.js` (31 checks) | Written, **not executed** |
| Owner UID, rules deployment, Realtime DB index deploy | Requires manual configuration |
| Disabling/deleting the Auth account; scheduled broadcasts; server-side expiry; unverified-user count; total conversations/groups | Not possible/honest under Spark + privacy rules |

## 8. Known limitations
Name search is a case-sensitive prefix. Online count trusts RTDB presence flags (stale if a device dropped without disconnecting). Report flow doesn't capture message IDs. Deleted-for-me/expired messages can't be investigated. Failed user-side submissions aren't recorded. Preference notification toggles do not apply to official announcements/support replies. No admin "new registration" alerts. Firestore rules were only checked for balanced syntax here, not compiled.
