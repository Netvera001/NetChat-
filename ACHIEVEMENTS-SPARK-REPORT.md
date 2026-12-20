# NetChat Achievements — Spark (free) plan implementation

No Cloud Functions, no Blaze, no paid services. The `functions/` folder and the `functions` block in `firebase.json` were removed.

## How it works
`netchat-achievements.js` derives every stat from real records the signed-in user can read, saves them to Firestore and records unlocks:
- `user/{uid}/appStats/summary` — all 25 metrics, a scan watermark (`wm`) and `daysList` (last 400 active days, UTC).
- `user/{uid}/achievements/{id}` — `bronzeAt / silverAt / goldAt / diamondAt` (server timestamps) + `updatedAt`.
- `inviteClaims/{inviteeUid}` — `{inviter, createdAt}`.
Because it is in Firestore, progress follows the account to any device. Messages are scanned incrementally (only messages newer than the watermark), so reads stay low on the 50k/day free quota.

## Where each achievement's data comes from (all 25 are connected)
| Metric | Source |
|---|---|
| profileSteps (Make It Yours) | user doc: `userFullname`, `profileImage`, `about` (blank/whitespace = missing) |
| messagesSent, repliesSent, pollsCreated, groupMessages, mediaPhotos/Videos/Voice/Files, activeDays, bestStreak | your sent messages (`senderId == you`) in your chats; media by `resourceType` |
| reactionsGiven, pollVotes, starsGiven | `reactions.{uid}`, `pollVotes.{uid}`, `starredBy` on messages in your chats |
| directChats, groupsJoined, groupsCreated, largestGroup | `chats` where you are a participant (`isGroup`, `createdBy`) |
| contacts / callsPlaced / statusesPosted / communitiesCreated | `user/{uid}/contacts`, `calls.offer.callerId`, `user/{uid}/statuses`, `communities.ownerId` |
| privacyConfigured | privacy keys whose value differs from the signup defaults |
| archiveCycle | restores from Archived chats **from this update onward** (past restores weren't recorded) |
| invitesCredited | `inviteClaims` where `inviter == you` |

## Make It Yours
Existing name / photo / about are detected; the screen asks only for what is missing and only writes those fields (never overwrites). Photo uses the existing Profile settings. Unlock levels: 1/2/3 steps.

## Security — what the rules enforce (firestore.rules)
- Only the owner can write their own stats/achievements; admins can read them. Nobody else can touch them; no deletes.
- Stats can't go down; `profileSteps` is checked against the real profile document in the rules.
- Unlock dates must equal the server time and can't be changed or removed; an unlock is rejected unless the saved stat reaches the goal.
- Invites: doc id = the invitee's uid (one claim each, create-only), verified email required, no self-invites, inviter must exist, no edits.
## What it can NOT guarantee without a paid server
Rules can't count messages, so a technically skilled user can write inflated stats to their own account. Invite credit can't prove the friend is a genuine new user or that they later sent a message; fake verified accounts could farm invites. These need trusted server code (Cloud Functions / Blaze). The app does not claim to be tamper-proof.

## Deploy (free)
1. Publish `firestore.rules`  2. Deploy `firestore.indexes.json` (adds messages: senderId + timestamp)  3. Upload the site files.
`firebase deploy --only firestore:rules,firestore:indexes` (index build takes a few minutes; until then the screen says an index is missing).

## Testing done
`tests/achievements/test.mjs` (run `node test.mjs` after pointing the import to a copy of the module with the Firebase URL replaced by `./mock.mjs`; see file) uses an in-memory Firestore mock: 14 checks pass — profile detection, partial profile, derived metrics, streaks, incremental scans without double counting, stats never decreasing, preserved unlock dates.
NOT tested: the Firestore rules (no emulator available), the real Firestore queries/indexes, the UI in a browser, multi-device sync, invites end to end.

## Referral system (v2) — replaces the inviteClaims approach
- Invitation link: `https://netvera001.github.io/NetChat-/index.html?ref=<NetChat ID>` (hard-coded public site, never localhost).
- A visitor who is not signed in is sent to the registration form (`auth.html`, signup mode); `?ref=` is stored locally and survives the e-mail verification step.
- A referral is recorded ONLY when the new account's profile is first created (after e-mail verification): `user/{newUid}.referredBy = <referrer uid>`. Rules: set once, never editable, must be a different existing user. Clicks, page visits, copying and unfinished sign-ups are never counted.
- Referral count = number of `user` docs with `referredBy == me`; it feeds the existing "invites" achievement (`invitesCredited`).
- Limits: if the friend finishes verifying on a different browser than the one that opened the link, the code is lost and nothing is recorded. A person could farm referrals with extra verified accounts (needs server-side checks to prevent). Existing accounts cannot be referred retroactively.
- Tested (simulation only): link builder, referral counting, achievement tiers. NOT tested: real signup flow, rules, Firebase.

## Official messages + Invitation redesign (v3)
- Official messages: card layout; Dismiss fades/lifts/collapses (~220 ms), saves `resolved:true` on THIS user's own `systemInbox/{uid}/items/{id}` (never deletes the original, never touches others), no list reload, double-click safe, card returns with a message if saving fails. Dismissals persist across refresh (Firestore).
- Invitation card: one primary "Share invitation" button (Copy button removed). Opens a selector listing the user's REAL accepted contacts (`user/{uid}/contacts` + profile), Select all / individual / Deselect all, live counter, "Send to N", and "Share outside NetChat" (Web Share API, else copies the full message).
- Delivery: an `invitation` item is written to each selected contact's system inbox (`systemInbox/{contact}/items/invite_{myUid}`, create-only → no duplicates) + `user/{me}/sentInvites/{contact}`. Rules: only to an accepted contact, never self, never across a block, text ≤1500. The recipient sees an "NetChat invitation" card with "Share onward" which forwards the SAME text → the original sender's link/NetChat ID, so ownership never changes. A user's own Share always builds a link with their own NetChat ID.
- Referral capture is first-link-wins for 30 days (a second link never replaces the first).
- Stats shown: Joined with your link (= verified registrations that name you in `referredBy`) and Invitations sent. Link CLICKS are not tracked: counting them needs unauthenticated writes, which the rules cannot protect on Spark.
- Honest note: NetChat contacts are already registered, so a referral only happens when they pass the invitation to someone new (via "Share onward" or any app).
- Tested in a real Chromium (mocked Firestore): 14 checks on message cards/dismiss, 19 on the selector. NOT tested: against live Firebase, the new rules, real devices/share sheets.
Rules added: `validInviteItem` (inbox create), `user/{uid}/sentInvites`.
