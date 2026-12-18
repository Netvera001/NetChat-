# Vera AI (rebuilt December 2026)
Frontend: its own page, `veraai.html` (+ `veraai.css`, `veraai.js`, `veraai-session.js`, `vera-config.js`). Backend: `cloudflare-vera/` (free Cloudflare Worker) — see `cloudflare-vera/README.md`.
The old Netlify/Firebase-Functions Vera backends are no longer used. `netlify/` and `netlify.toml` were left untouched (the push-notification function still lives there).
Originals kept for reference: `vera.js.pre-rebuild`, `vera.css.pre-rebuild`.

## Vera AI is its own page (veraai.html)
Vera used to be a full-screen overlay that `vera.js` built inside `index.html`. It now lives on a separate page:

| File | What it is |
|---|---|
| `veraai.html` | The page. Loads the files below; stays hidden until the signed-in session is confirmed. |
| `veraai.css` | Vera's styles (the old `vera.css`, unchanged) plus the few base styles it used to inherit from `style.css`. |
| `veraai.js` | Vera's logic (the old `vera.js`). Opens itself once the session is ready. |
| `veraai-session.js` | Signs the page in with the SAME Firebase login (`firebase-core.js`, linked devices via `netchat-devices-core.js`) and publishes the globals Vera reads (`netChatAuthUser`, `netChatDB`, `netChatUserData`…). |
| `vera-config.js` | Worker URL (unchanged). |
| `vera-launcher.js` / `vera-launcher.css` | The only Vera code left on `index.html`: the header button that opens `veraai.html`, and the hand-back of "open settings / new group / …" actions. |

* NetChat -> Vera: the header button goes to `veraai.html`. Vera -> NetChat: the back arrow / Escape uses browser history (Android WebView back works the same), or replaces the page with `index.html` if Vera was opened directly.
* Confirmed actions that open a NetChat screen (settings page, new group, add contact, communities, channels, starred, scheduled) navigate to `index.html?vera_open=…`; `vera-launcher.js` performs it once NetChat is ready and removes the parameter. Privacy/local-setting actions still run inside Vera exactly as before.
* `netchat-account-guard.js` is also loaded on `veraai.html`, so a suspended/banned account sees the same notice there.
* Tests: `tests/vera/run_veraai_page.py` (the full original Vera UI suite, through the real page) and `tests/vera/run_veraai_integration.py` (sign-in gates, linked devices, navigation, hand-back).
