# Status post fix

Files changed: script.js, firestore.rules (nothing else; design, CSS, auth and media chat code untouched).

- Media status: items leave the queue as each one saves, so a failed batch can be retried without duplicates.
- Double-tap protection on Post, clearer errors (permission vs network), size check (10 MB photo / 25 MB video) before files load.
- Text status: 700-char check, feed refreshes after posting.
- Repost keeps text overlay, position, background and mime.
- Feed: a contact moves to "Viewed" only when ALL their live items were seen (was: any one).
- firestore.rules: status create now validates type, text/caption length, https mediaUrl, createdAt == request.time, expiresAt within 25h.

NOT run: Firebase Emulator rules tests (no node_modules / no network in my environment). Run `npm i` then your tests/firestore-rules.test.js, and `firebase deploy --only firestore:rules`.
