# Deploying to GitHub Pages
1. Unzip. The folder `NetChat/` is the site root — upload **its contents** (not the folder itself) to the root of your `NetChat-` repository (replace existing files). Keep `tests/` and `docs/` if you like; they are not needed at runtime.
2. Repo → **Settings → Pages** → Source: *Deploy from a branch* → `main` / `(root)`. Wait for the green deployment (1–2 min).
3. Open `https://netvera001.github.io/NetChat-/auth.html` — you should see the sign-up form. Open `…/reset-password.html` with no query — you should see "Action link unavailable".
4. Complete `FIREBASE-CONFIGURATION-GUIDE.md` (authorized domain, both e-mail templates with action URL `https://netvera001.github.io/NetChat-/reset-password.html`, publish rules).
5. Hard-refresh (Ctrl/Cmd+Shift+R) or clear site data once so the old `auth.js`/`script.js` are not served from cache (the HTML files use `?v=` cache-busters; `sw.js` only caches `index.html`).
6. Run manual checks M1–M8 from `TESTING-REPORT.md`.

**GitHub Pages limits:** it is static hosting. Everything NetChat needs for verification/reset runs in the browser against Firebase, so that works. It cannot run scheduled cleanup jobs, hold secrets (the Vera/Gemini key correctly lives in Netlify/Cloud Functions), or enforce anything server-side — enforcement is therefore in Firebase Security Rules.
The repo also contains `index.js`/`package.json` (Cloud Function for Vera) at the root while `firebase.json` points functions at a `functions/` folder, and `netlify/functions/vera.mjs`; I did not change that deployment layout.
