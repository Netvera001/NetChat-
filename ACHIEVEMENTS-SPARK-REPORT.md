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
