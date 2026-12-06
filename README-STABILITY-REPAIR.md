# NetChat stability repair

## What was observed
The supplied project has the expected local stylesheet files and the `index.html`
stylesheet paths resolve to files in this ZIP. The CSS files also parse without
syntax errors. The screenshot therefore does not prove a CSS syntax defect.

The screenshot URL bar shows `localhost:6700`, so it is displaying a local
development/preview server, not the public GitHub Pages URL. The visual symptom
(default browser fonts/buttons and white background) is consistent with one or
more stylesheet requests failing or being served from the wrong base path.

## Changes in this repair
- Bumped the service-worker cache to `netchat-shell-v3-static-assets`.
- Pre-caches the local HTML, CSS, JavaScript, icon/font assets independently.
- Uses cached copies of CSS/JS when a same-origin network request fails.
- Removes older NetChat shell caches on activation so old app-shell versions
  do not linger.
- Added a small inline critical style fallback in `index.html`; this keeps a
  dark readable shell if external stylesheets fail. Full `style.css` remains
  responsible for the actual app design and overrides the fallback.
- Checked all 13 JavaScript files with `node --check`; all passed.
- Parsed all primary CSS stylesheets; no stylesheet-level parse errors found.
- Checked local `index.html` asset references; the main stylesheets and scripts
  exist. The manifest references an optional `icons/netchat-192.png` that is
  not present in this ZIP.

## Deployment
1. Replace the repository files with the contents of `netchat_rebuild` (keep
   the existing repository root layout; do not upload the enclosing folder as
   an extra nested directory).
2. Commit and push.
3. Wait for GitHub Pages deployment.
4. Open `https://netvera001.github.io/NetChat-/` in Chrome.
5. If the old page is still shown, close the tab, reopen the URL, then use
   Chrome Site settings > Storage > Clear data for the site only if the old
   service worker still controls the page. The new service worker deletes
   older `netchat-shell-*` caches when it activates.

## Important limitation
This repair improves resilience when same-origin assets have already been
cached. It cannot make a first-time stylesheet download succeed with no network.
Check Chrome DevTools/remote debugging Network tab for 404 or failed CSS requests
if the page still appears unstyled. Also verify the local preview server serves
`style.css` from the same directory as `index.html`.
