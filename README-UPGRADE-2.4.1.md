# NetChat 2.4.1 upgrade — what changed, how to deploy, what is NOT verified

Authentication (`auth.html`, `auth.js`, `auth.css`, `reset-password.*`, `firebase-core.js`) is untouched.
Photo/video message rendering, sending and the media viewer are untouched (see "Media policy" for the one opt-in overlay).

## 1. Poll voting — root causes found
1. **Closing time stored as an ISO string** (`netchat-upgrades.js`) but the rule required `closesAt is timestamp`; every vote on a poll with a closing time was rejected.
2. **Vote shape**: votes were written with `arrayUnion/arrayRemove` transforms. The rule could not reliably validate them, had no check that option ids belong to the poll, and capped multiple choice at a hard-coded 8 rather than the poll's option count.
3. The retract path wrote `null` (group-suite code), which the rule rejects.
4. `closed`/`type` were never checked.

Fix: one canonical client handler (`window.netChatVotePoll`) writes a plain string / plain list, or **deletes** the key to retract. New polls store `closesAt` as a Firestore Timestamp (the renderer also reads old ISO strings). Rules now: `type == 'poll'`, caller touches only their own `pollVotes` key, ids must be `option_1..option_N` of *this* poll, single = string, multiple = list ≤ N, closed/expired polls reject votes, poll creation is validated (2–8 options). Security was tightened, not loosened.
**I could not run the emulator here** — see "Not verified".

## 2. Disappearing messages
- Sender stamps `expiresAt` (now validated as a timestamp); `stampMessageExpiry` re-stamps it from the **server** timestamp so device clocks don't matter. System notices never expire.
- UI hides expired messages immediately (existing filter, 30 s re-check).
- `expireMessages` (Cloud Scheduler, every 15 min) hard-deletes expired messages and blanks a stale chat-list preview. Independent of any user being online.
- `firestore.indexes.json` also declares a Firestore **TTL policy** on `messages.expiresAt` as a backstop (TTL deletion can lag up to ~24 h; the UI filter covers that).
- Messages sent before a duration is set/changed keep their original expiry (none). Personal "my view only" timers in private chats (the `disappearingBy` mode) only hide on that user's screen, because deleting would also remove the other person's copy.
- Deleted messages' Cloudinary files remain (the client cannot sign Cloudinary deletions).

## 3. Archived chats
Archive/restore data model unchanged (`user/{uid}/archivedChats/{chatId}`), no duplicate chats. New: an **Archived** row at the top of the chat list (count + unread), a live Archived screen listing real conversations, tapping opens the real chat (send/receive works), Restore button. Bug fixed: the chat list used to close an open conversation if it was archived when the next snapshot arrived. New messages never un-archive.

## 4. Settings
- **Help Center** (searchable), **Contact Support**, **Report a Problem** → `supportRequests` collection (validated by rules, owner-readable, staff read in the Firebase console). Success is shown only after the write succeeds.
- **Storage & Data**: real attachment metadata, meter, categories, multi-select delete of attachments **you sent** (removes the attachment from the message; the message/conversation stays). Cloudinary originals stay on Cloudinary.
- **Auto-download / Data Saver**: held photos/videos show a Download pill. "Wi-Fi Only" only works in browsers that expose `navigator.connection.type` (Android Chrome); elsewhere media loads normally and the app says so.
- **Clear Web Cache**: clears Cache Storage only; reports the real count. Auth/localStorage untouched.
- **Change Password**: reauthentication + `updatePassword` on the signed-in user; no password is stored. **Account Information** shows real account data (this device only — NetChat keeps no multi-device session list).
- **Font Size**: Small / Default / Large / Extra Large, now actually drives chat text (the old setting only changed the root size, which most px-based CSS ignored). Old "Compact" maps to Small.
- **Vibration**: real `navigator.vibrate` patterns (Default/Long/Off) on incoming messages and calls; unsupported browsers get a notice.
- **Export Chat Data**: JSON; own messages include text, others' messages metadata only.
- **Group Invitations** privacy is enforced in rules (adding a member) and by `enforceGroupInvitePrivacy` (removes disallowing members right after group creation).

## 5. Achievements + invitations
25 achievements × up to 4 levels (Bronze→Diamond) in `achievements-config.json` (copy of `functions/achievements.json`; keep them identical). Progress is computed **server-side** by `syncAchievements` from real data (message scan, chats, contacts, calls, statuses, communities) plus de-duplicated activity markers written by triggers (reactions, stars, poll votes, archive-then-restore). `appStats` and `achievements` are now **read-only for clients**. Rewards are badges only.
Invites: `getInviteCode` → link `index.html?ref=CODE`; the code is captured on landing, `registerInvite` runs after the invitee verifies email; credit is granted only when the invitee has a verified email, a profile name and has sent ≥ 1 message. Blocks: self-referral, same mailbox (Gmail dots/+aliases), accounts older than 14 days, one claim per invitee, 25 new claims/day and 100 credited per inviter.
Limits: cannot stop a determined person using many distinct real email addresses; invitee must finish sign-up in the same browser that opened the link.

## 6. Deploy
```
cd functions && npm install && cd ..
firebase deploy --only firestore:rules,firestore:indexes,functions,storage
```
The firestore index build (collection-group `senderId+timestamp`, `expiresAt`) takes a few minutes; achievements fail until it finishes. Functions need the Blaze plan. Upload the whole folder to your host and hard-refresh the phone. `functions/` now holds the old root `index.js` (Vera) as `vera.js`; the root `index.js`/`package.json` copies are no longer used by Firebase.

## 7. Not verified / remaining limitations (be aware)
- **Nothing that talks to Firebase was run.** The sandbox had no network and no Firebase CLI. NOT executed: the emulator tests in `tests/rules-2.4.1.emulator.test.js`, the Cloud Functions, the rules compiler (I only checked brace balance), and any on-device layout/Android check.
- Executed: `node --check` on all changed JS, and 10 unit tests for the achievement engine (`cd functions && npm test`).
- **Not done / partial**: Profile Photo and Last Seen privacy are only enforced in the app UI — the profile lives in one world-readable document, so a hand-written client could still read them (a true fix means splitting profile data into a separate collection). Read receipts/typing/blocking keep their existing implementation (audited, not rewritten). Profile-picture preview-before-save and a full wallpaper preview flow were not added. Theme/appearance/sound/notification preferences are stored per device (localStorage), not synced across devices. Message Notifications has no browser push notifications. "Messages sent" can include a few system notices only if the 2000-message scan limit is exceeded. Photo/video layout was not re-verified against your original design because I don't have the previous version.
- I did not restructure the many overlapping README files.
