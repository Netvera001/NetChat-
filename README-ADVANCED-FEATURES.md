# NetChat — Advanced features 6–9 (Linked Devices, Storage Manager, Advanced Polls, Chat Backup)

Plain HTML/CSS/vanilla JS. Spark plan only: no Cloud Functions, no Blaze, no paid service. Existing app, data and design kept.

## 1. Do these once (required)
1. **Firebase Console → Authentication → Sign-in method → enable _Anonymous_.** (Free.) Linked devices cannot work without it.
2. **Publish `firestore.rules`** (Firestore → Rules) and **`database.rules.json`** (Realtime Database → Rules).
3. Upload every file in this zip over your project (same paths). Nothing else (no Cloudinary change, no billing).

## 2. What was done
| Feature | Where it appears |
|---|---|
| **6 Linked Devices** | Settings › Account › *Linked Devices & Accounts* (and the chat-list menu). Sign-in page: *Link with a QR code*. |
| **7 Storage Manager** | The existing Settings › *Storage & Data* screen (same row, upgraded) and *Clear web cache*. |
| **8 Advanced Polls** | The existing attach-menu poll creator and the existing poll bubble in chats. |
| **9 Chat Backup & Restore** | Settings › Chats › *Chat Backup & Restore*. |

### Linked devices — how it really works
Spark has no way to mint login tokens, and a QR code must never hold credentials. So: the owner's device creates a one-time request
`deviceLinkRequests/{random 128-bit id}` (the id is the only thing in the QR, expires in 5 min, single use). The new device signs in
**anonymously** (its own private identity), claims the request, and both screens show a 6-digit confirmation code. The owner must press
**Approve**, which writes `deviceSessions/{deviceUid}`. `firestore.rules` then treat that anonymous user as the owner **only while the
session is `active`** (`actor()`), so revoking makes the database itself reject every later request — even from a device that was
offline when it was removed (it is locked out the moment it reconnects). Each account on a phone runs in its own named Firebase app and
its own local-data bucket, then the page reloads on switch, so accounts never mix. Linked devices cannot link/revoke other devices,
change the password, or use admin tools (those need the primary login).

### Storage Manager
Cloud (Cloudinary) usage by type/chat from real attachment records; device usage from `navigator.storage`; Firestore shown as counts only
(Firestore does not report bytes). Per-chat view, large-file sort/filter, duplicate detection, multi-select removal, safe cache clearing
(only Cache Storage; never auth, chats, settings). Removing an attachment removes the reference from a message **you sent** (messages left
empty become "deleted", so no broken images). The old cloud-function delete path was not used (it needs Blaze).

### Polls
Same message document and old fields (`poll`, `pollVotes`). New optional fields: `poll.anonymous`, `poll.lockVotes`, and for anonymous
polls `pollCounts` / `pollVoters`. Anonymous votes are **private ballots** `messages/{id}/ballots/{uid}` (only the voter can read it) written
in the same batch as the tally change; rules check both sides with `getAfter()`, so counts can't be hand-edited. Old polls are untouched.
Creator tools: close/reopen, edit question, change/remove closing time, delete, results. Expired polls reject votes in rules and the UI.

### Backup
Encrypted in the browser (AES-256-GCM, key from your passphrase via PBKDF2-SHA-256, 250k iterations), chunked, SHA-256 per chunk, chunks
bound to backup id/index. Stored in `user/{uid}/backups` (owner-only rules, chunks immutable, closed after completion). Media is saved as
references only.

## 3. Firestore schema additions (all new; nothing renamed)
- `deviceLinkRequests/{id}`: ownerUid, ownerName, ownerNetChatID, ownerPhoto, status, createdAt, expiresAt, claimedBy, claimedAt, device, decidedAt
- `deviceSessions/{deviceUid}`: ownerUid, status, requestId, device{name,type,platform}, createdAt, lastActive, revokedAt, revokedBy
- RTDB `linkedSessions/{deviceUid}`: {owner, at} (lets a linked device read presence/typing; removed on revoke)
- `chats/{c}/messages/{m}`: optional `pollCounts`, `pollVoters`; `poll.anonymous`, `poll.lockVotes`
- `chats/{c}/messages/{m}/ballots/{uid}`: choices, prev, updatedAt
- `user/{uid}/backups/{id}` (+ `/chunks/{n}`): manifest + ciphertext

## 4. Rules changes
All 147 `request.auth.uid` checks became `actor()` (same value for normal users, so behaviour is unchanged for them; admin/staff checks keep the
real uid). New helpers/matches are marked with feature comments. The full file is `firestore.rules`.

## 5. Limits you should know (honest)
- **Rules were NOT run in the Firebase emulator** (it can't be downloaded in my environment). They are carefully written and bracket-checked but
  untested. Publish, then run the checklist in section 7 on real devices before relying on them.
- **Anonymous poll privacy is not absolute:** the project owner (Firebase console access) can still read ballots, and rules can't stop an
  insider with admin credentials. Members and the poll creator cannot see who voted.
- **Linked device = full access** to that account by design (consent + approval + visible + revocable). Device sign-in identity lives in that
  browser; clearing site data removes it (just link again). Anyone with the unlocked device has the access it has.
- **Presence:** a linked device reads presence/typing and sends typing, but doesn't write the owner's online status (avoids clobbering the owner's own device).
- **Cloudinary deletion is impossible from a browser** (needs the API secret / a server). Removing media unlinks it from messages; the file stays in Cloudinary.
- **Local media:** NetChat keeps no media library on the device; the browser's own HTTP cache can't be listed or deleted by websites. "Local files" shows Cache Storage only.
- **Automatic backup** only runs while NetChat is open (GitHub Pages has no scheduler, and Functions/schedulers need a paid plan). It never reports a backup that didn't happen.
- **Restore** re-adds only *your own* missing messages to conversations that still exist (rules forbid writing as someone else). Others' messages, deleted chats and polls are readable in the backup viewer only. Reactions/edit marks aren't re-created.
- Backup/scan features read many documents; on Spark (50k reads/day) very large accounts may need several days of allowance. A forgotten passphrase can't be recovered.

## 6. Existing features
No existing file was rebuilt. Edited existing files: `firebase-core.js`, `script.js`, `netchat-upgrades.js`, `netchat-complete.js`, `menu.js`, `netchat-achievements.js`, `index.html`, `auth.html`, `sw.js`, `firestore.rules`, `database.rules.json`. Old polls, chats, groups, contacts, blocks, communities, status, admin rules keep their conditions (only the uid source changed).

## 7. Testing report (what was actually run)
**Run, passing (Node 22, `tests/advanced/`):**
- `backup-core.test.mjs` — 29 checks: encrypt/decrypt round trip, ciphertext has no plaintext, wrong passphrase rejected, tampered / swapped / reordered / missing / cross-backup chunks detected, chunks < Firestore limit, duplicate detection, edited-message conflict kept, own-messages-only, timestamps & order verified, restore idempotent, **interrupted restore stops cleanly and resumes without duplicates**, unavailable conversation reported.
- `poll-tally-model.test.mjs` — 13 checks of the tally arithmetic the rules enforce (vote, change, multi-choice, removal, forged counts rejected). This is a logic model, not the emulator.
- `node --check` on every changed/new JS module.

**NOT run (need your Firebase project / real devices) — please test:**
- Linking two real devices (and across locations — the protocol only needs internet), multiple accounts on one phone, messaging from both, revoke while the other device is offline, Anonymous auth enabled.
- Firestore/RTDB rules in the emulator or live (all poll, device, backup rules).
- Storage screen against your real chats; poll creation/voting/expiry/unauthorised-vote attempts in a live chat; real backup → restore in your project.
