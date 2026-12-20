# Testing report — Settings / polls / disappearing messages upgrade

Environment: sandbox with no network → **no Firebase emulator, no `npm install`, no real Firebase/Cloudinary.**

## Executed and PASSED
* `node tests/run-tests.js` — 20/20 auth scenarios (regression; auth code untouched).
* `node tests/settings-suite.test.js` — **93/93** checks in real headless Chromium against the real `settings-suite.js`/`menu.js`/CSS with an in-memory fake Firebase. Covers: Settings routing & back navigation; profile view/edit/validation; account info; change-password (wrong current, weak, mismatch, success after reauth, nothing stored); sign-out-everywhere call; privacy saves (+ rollback on failure) and typing-stop; blocked list/unblock/block-by-ID; Chat Settings; wallpaper save/apply/persist across reload; archived list (open, unread badge, stays archived on new message, restore, private+group); starred (list, open, unstar, live update); export (content, no email/password, attachment metadata); notification prefs and their *effect* on incoming messages (vibration, group switch, master switch); font sizes (14/16/18/20 px, computed style of px-based chat text); themes/bubbles; storage maths ("5 attachments · 18.0 MB known"), unknown-size handling, category views, delete flow via the Cloud Function (confirmation, success only reported after success, nothing claimed when the function is unavailable, message never deleted by client), quota check, auto-download policy matrix, tap-to-download gating, Data Saver, cache clearing counts; Help search; support & problem submission (no confirmation when the write fails); About/version/Terms/Privacy.
* Syntax check (`node --check`) of every JS file; JSON validity of `firebase.json`, `firestore.indexes.json`, `functions/package.json`.

## Written but NOT executed (need the Firebase emulator — please run before deploying)
* `tests/firestore-rules.test.js` — ~55 new rule tests (polls authorised/unauthorised, expiry, group invitations, settings/privacy/profile validation, contacts, archive, support) **plus** the original tests. **The new rules have never been compiled or run.** A syntax slip would make `firebase deploy --only firestore:rules` fail loudly (it won't silently weaken security), but please run the suite.

## Cannot be tested here / needs real accounts or deployment
* Cloud Functions (`expireMessages`, `deleteAttachments`, `signOutEverywhere`) — code only syntax-checked. Needs deployment + Cloudinary secrets.
* Real vibration/notification prompts, real connection-type detection (Chrome Android only), real Cloudinary deletion, real password change against Firebase Auth, support-request writes against real rules.
* The exact production error that rejected your poll votes could not be reproduced without the emulator; see "Findings" for defects found by reading the rules + client code.

## Findings (root causes)
**Polls** — (1) multi-choice "unvote" wrote `[]`; (2) single-choice deselect wrote `null`; both fail the old rule's type checks; (3) closing time was stored as an ISO *string* so `closesAt is timestamp` could never be true for polls with a closing time; (4) nothing validated option ids or selection limits. Fixed client + rules (new `closesAtTs` timestamp, `deleteField()` for removal, option-id validation).
**Disappearing messages** — `expiresAt` was only stamped when a *shared* timer existed; a timer you set yourself (the default until the other person accepts) never produced `expiresAt`, nothing deleted anything on the server, and the client only hid messages. Fixed: your own timer now stamps messages you send; shared timers stamp everyone; rules require/limit `expiresAt`; scheduled function deletes (and removes Cloudinary files); client hides instantly and shows a live countdown. **Behaviour change to be aware of:** a personal timer now deletes *your sent messages for everyone* (UI copy updated). Messages sent before a timer was set are unaffected.
**Font size** — the CSS is mostly `px`, so changing the root size did nothing; now root size + CSS variable scale chat list, headers, composer and bubbles.
**Last seen "Contacts"** — client compared with "My Contacts" so the choice was never enforced; and contacts weren't readable by the viewer. Fixed both.
**Archive** — an open archived chat was force-closed on the next list refresh; restore didn't refresh the main list. Fixed.
**Group invitations** — previously not enforced anywhere; now enforced by rules (see DEPLOYMENT.md).

## Known limitations (honest list)
* **Last-seen and profile-photo privacy are enforced by the app, not by rules**: any verified user can read another user's profile document, so a modified client could read them. True enforcement needs a server-side profile projection (Cloud Function). Group invitations, read receipts/typing sending, polls, blocks and expiry are enforced as described.
* **Attachment quota** is the user's own limit and is enforced in the client at upload (cached usage); rules cannot sum sizes.
* Only attachments *you sent* can be deleted; received ones can't. Attachment bytes freed = Cloudinary file destroyed + metadata removed (done by the function).
* Group creation now takes one extra write per 3 invitees (needed so each invitation can be checked by rules); people who refuse are skipped and reported.
* Personal-timer "view-only hiding" of *other people's* messages from the older implementation still exists alongside the new server-side deletion.
* "Sign out everywhere": other devices can keep using an existing ID token for up to ~1 h.
* Legal pages are drafts with `[Owner to confirm]` placeholders (company name, contact, retention, governing law, age limit).
* Not changed: the pre-existing missing `icons/` folder referenced by the manifest/service worker.
