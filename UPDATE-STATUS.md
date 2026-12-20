# NetChat update — honest status (nothing here was run against real Firebase)

Verification done: JavaScript syntax checks, a Node unit test of the link parser. No Firebase CLI/emulator was available, so
Firestore rules were NOT compiled or tested, and no browser test against live data was run.

| # | Item | Status |
|---|------|--------|
| 2 | Delete Group (`resetMenuView` was undefined; group-info wrote a rejected field) | Fixed in code, untested live |
| 4 | Reports missing-index error | Fallback query added; deploy `firestore.indexes.json` for the fast path |
| 5 | Achievements | `functions/` written (3 callables). **Needs Blaze plan + `firebase deploy --only functions`.** Only 4 metrics computed (messagesSent, directChats, groupsJoined, invitesCredited); the other 21 stay 0 until implemented. Untested |
| 10 | Default avatar fallback | Done (`netchat-avatar-fallback.js`), untested live |
| 11 | Clickable safe links | Done; parser unit-tested |
| 18 | Support errors | Friendly messages + token refresh/retry. Root cause of the permission error not reproducible from the repo: publish the latest `firestore.rules` |
| 19 | Community members | Real avatar, name, NetChat ID, role; no email; live listeners cleaned up. Untested live |
| 20 | About NetChat | Existed; added mission, no-E2EE statement, support, copyright; corrected disappearing-message retention wording. Owner-confirm placeholders remain in Terms/Privacy |
| 14 | Disappearing messages | TTL policy on `messages.expiresAt` is declared in `firestore.indexes.json`; deploy it. Deletion can lag a day or more |
| 1,3,6,7,8,9,12,13,15,16,17,21 | Admin achievements view, full rules audit, read receipts, real-time privacy, 20 themes, Archive, status redesign, message edit, GIF/stickers, voice redesign, notification redesign, full audit | **Not done in this pass** |

Deploy: `firebase deploy --only firestore:rules,firestore:indexes` (and `functions` on Blaze).
