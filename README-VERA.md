# Vera AI (inside NetChat)

Frontend: an overlay built into `index.html` (no separate page, no page load). Backend: `cloudflare-vera/` (Cloudflare Worker + D1). Staff controls: the **Vera AI** section of `admin.html`.

| File | Role |
|---|---|
| `veraai.js` / `veraai.css` | The Vera interface: chat, left drawer (tune icon or swipe right: chat history, My images, Settings, your profile), edit / retry, image gallery (IndexedDB, on-device), dynamic suggestions, confirmed NetChat actions. |
| `veraai-render.js` | Renders answers: Markdown, tables, code, LaTeX maths and chemistry (`$2H_2+O_2\rightarrow2H_2O$`, `\ce{}`), with no external library. Currency such as "$5 and $10" is left alone. |
| `vera-launcher.js` / `.css` | Header button that opens Vera. (Opening NetChat screens is done inside `veraai.js`.) |
| `vera-config.js` | The Worker URL. |
| `veraai.html` | Only a redirect to `index.html?vera=1` for old bookmarks. |
| `admin-vera.js` | Vera control panel inside the admin dashboard (providers, tests, limits, safety switches, errors). |

## What Vera can do in NetChat (always after the person taps Confirm)
Change any NetChat preference (theme, accent, font size, wallpaper, bubble style, ticks, Enter-to-send, notifications, sounds, vibration, auto-download, data mode), privacy (typing, read receipts, last seen, profile photo, group invites), profile (name, About, signature), list / unblock blocked users, open any settings page or screen (settings pages, new group, add contact, channels, communities, starred, scheduled, achievements, broadcast, linked devices, my QR / scan QR, sound settings, verification), start the new-group form. Plain requests such as “open privacy settings” or “show me my QR code” are recognised in the app itself and show the Open card instantly, with no AI call; anything else goes to the AI. Vera knows the person's own name and NetChat ID (sent by the app with each message) and current settings.
It cannot read or send messages, change passwords/email/photo (it opens the right page), or touch other users or admin data. Actions are validated by the Worker against an allowlist (`cloudflare-vera/src/tools.js`) and executed in the browser with the person's own permissions.

## Deploying
* Frontend (GitHub Pages): commit/push the repository.
* Worker: separate. If it was created with "Import a repository" it redeploys on push; otherwise `cd cloudflare-vera && npx wrangler deploy`. Secrets and D1 data are untouched.
* After deploying open **Admin → Vera AI → Test providers now**. See `PROVIDER-REPAIR-NOTES.md`.

## Tests
`cd cloudflare-vera && npm test` (Worker, mocked providers) · `node --test tests/vera/render.test.js` (renderer) · `python3 tests/vera/run_vera_overlay.py` (real Chromium against the real index.html, Firebase and Worker faked).
