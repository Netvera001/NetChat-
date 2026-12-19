# Vera AI backend — Cloudflare Workers (free). No Netlify.

**What it is:** one small Worker that checks the user's Firebase login, enforces per-user daily/monthly limits, picks a free AI provider, falls back to another if one is down, and returns one answer. Provider keys live only in Cloudflare secrets.

**Cost:** Cloudflare Workers + D1 free plans need no card. Nothing here uses a paid service unless *you* add a paid key AND switch it on in the Vera control panel.

## Setup from a phone or computer (no command line needed)
1. Create a free account at dash.cloudflare.com.
2. **D1 database:** Storage & Databases → D1 → Create → name `vera-db`. Open it → Console → paste the whole of `cloudflare-vera/schema.sql` → Execute. Copy the database ID.
3. Put that ID into `cloudflare-vera/wrangler.toml` (`database_id = "..."`), commit to GitHub.
4. **Worker:** Workers & Pages → Create → Import a repository (GitHub) → pick this repo → **Root directory: `cloudflare-vera`** → Deploy. (Computer alternative: `cd cloudflare-vera && npx wrangler deploy`.)
5. **Secrets** (Worker → Settings → Variables and Secrets → add as *Secret*). At least ONE free key:
   - `GEMINI_API_KEY` (aistudio.google.com, free tier) ← you already have one
   - `GROQ_API_KEY` (console.groq.com, free tier)
   - Workers AI needs no key (included by the `[ai]` binding; free daily allowance; also powers image creation)
   - Optional free: `OPENROUTER_API_KEY`, `MISTRAL_API_KEY`, `NVIDIA_API_KEY`, `SAMBANOVA_API_KEY`, `HF_API_KEY`, `BRAVE_API_KEY` (web search), `JINA_API_KEY` (page reader)
   - Optional PAID (ignored until an admin switches them on): `DEEPSEEK_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`
6. Copy the Worker URL (`https://vera-api.<you>.workers.dev`) into `vera-config.js` in the app, commit, and publish the app as usual.
7. Check `https://<your-worker-url>/health` shows `{"ok":true}`.
8. Sign in as the owner → Vera → settings → **Vera control panel** (appears only for owner/admin in NetChat's `adminRoles`).

## Files
`src/diagnostics.js` admin model-list check + live probe · `src/index.js` routes · `auth.js` Firebase token check · `usage.js` limits · `providers.js` registry/adapters · `router.js` intent + fallback · `tools.js` action allowlist · `research.js` · `media.js` · `kb.json` NetChat knowledge (rebuild: `node tools/build-kb.mjs`) · `test/` (`npm test`).

## Security model
- Every request must carry a valid Firebase ID token (verified with Google's public keys; e-mail must be verified).
- Role (owner/admin) is read from NetChat's own `adminRoles/{uid}` using the *user's own token*, so Firestore rules decide. The client can't claim a role.
- Vera can only *propose* actions from a fixed allowlist; the app asks the user to confirm and performs it with the user's own permissions.
- CORS only allows the origins in `ALLOWED_ORIGINS` (wrangler.toml). Add your domain if it changes.


## Updating after code changes
Worker code is NOT deployed by GitHub Pages. If the Worker was created with "Import a repository", pushing to GitHub redeploys it (check Worker → Deployments). Otherwise run `cd cloudflare-vera && npx wrangler deploy`. Secrets and D1 data are untouched by a deploy. See ../PROVIDER-REPAIR-NOTES.md.
