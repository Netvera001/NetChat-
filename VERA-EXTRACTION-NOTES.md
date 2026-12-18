# Vera AI extraction — what changed

**Finding:** Vera was never inline in `index.html`. It was already split into `vera.js` + `vera.css` (+ `vera-config.js`), and Vera built its own full-screen overlay at runtime. `index.html` only held 3 tags for it. So the extraction = Vera moved to its own page and the overlay is no longer injected into NetChat.

## Added
- `veraai.html` — the Vera page (auth-gated like `index.html`)
- `veraai.css` — old `vera.css`, unchanged, plus the few base styles it used to inherit from `style.css` (tokens, reset, toast)
- `veraai.js` — old `vera.js`; only changed: opens itself when the session is ready, returns to NetChat, hands NetChat-screen actions back to `index.html`
- `veraai-session.js` — same Firebase login as NetChat (`firebase-core.js`, linked devices via `netchat-devices-core.js`); publishes the globals Vera reads
- `vera-launcher.js`, `vera-launcher.css` — the only Vera code left in NetChat: header button -> `veraai.html`, and runs "open settings / new group / …" actions after they come back as `?vera_open=…`
- `tests/vera/run_veraai_page.py`, `run_veraai_integration.py`, `veraai_harness.py` (+ result JSON / screenshots)

## Modified
- `index.html` — removed `vera.css`, `vera-config.js`, `vera.js`; added `vera-launcher.css` / `vera-launcher.js`
- `sw.js` — offline cache lists the new Vera files; cache name `v31` -> `v32` so phones pick up the change
- `README-VERA.md` — documents the new layout

## Removed (delete these from your repo / GitHub Pages if you copy files over an old copy)
- `vera.js`, `vera.css` (now `veraai.js` / `veraai.css`)
- `tests/vera/fixture.html`, `tests/vera/run_vera_ui.py`, `tests/vera/results-vera-ui.json` (replaced by the new tests)

## Not touched
`script.js`, `menu.js`, `chat-menu.js`, auth/login/registration, Firestore rules, calls, groups, notifications, `cloudflare-vera/`, and all Android (Kotlin/Gradle) files — `MainActivity.kt` already keeps `https://netvera001.github.io/NetChat-/*` pages inside the WebView and its Back button uses `webView.goBack()`, so `veraai.html` works without changes.
