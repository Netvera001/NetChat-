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
