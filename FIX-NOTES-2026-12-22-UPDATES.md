# Updates not showing in the Android app, 2026-12-22

## Cause
- sw.js loaded NetChat's files "network first", but with fetch(req). That goes through the browser HTTP cache, and
  GitHub Pages sends Cache-Control: max-age=600, so for 10 minutes after you publish, the app was handed the old file.
  Reproduced with a local server sending the same header: publish v2, reopen, app still showed v1.
- The app page stays open for days inside the WebView and never asked "is there a new version?". Even after the
  service worker updated, the open screen kept running the old code.
- The service worker precached from the HTTP cache too, so a new cache could be filled with old files.
- MainActivity.kt is NOT the cause (no cache clearing, default cache mode, no reload logic). Not changed.

## Changed
- sw.js: cache version v41; own files fetched with cache:"no-cache" (asks the server, 304 when unchanged);
  precache uses cache:"reload"; a slow download (>3.5 s) now still finishes and updates the saved copy; when nothing
  exact is saved the worker waits for the network instead of answering with an older release of the file.
- script.js (only the service worker registration block): checks for a new release when the app comes back, every
  15 minutes while open and when the phone goes online; reloads once found, but never during a call, never with
  unsent text in a box, never while you are touching the screen, at most once a minute.

## Added later: quicker checks + instant signal
- Checks now run every time the app comes back (5 s minimum gap), again 45 s and 2 min later (Pages needs 1-3 min to
  publish), and every 3 minutes while the app is open.
- Instant signal: Firestore document appConfig/web with a field "version" (text). After each deploy, change it
  (Firebase console > Firestore > appConfig > web > version, e.g. "2026-12-22-1"). Open apps reload within seconds.
  firestore.rules has a new rule for appConfig (read: signed-in users, write: nobody but the console). PUBLISH THE RULES.
  First time only: create collection appConfig, document id web, field version (string).
