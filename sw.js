const CACHE_NAME = "netchat-shell-v124-legal-design";
const APP_SHELL = ["./", "./netchat-dom.js", "./netchat-communities.js", "./netchat-communities.css", "./netchat-nav.js", "./netchat-lists.css", "./netchat-chatlock.js", "./netchat-chatlock.css", "./netchat-live.js", "./netchat-voice.js", "./netchat-voice.css", "./netchat-media-preview.css", "./vendor/firebase-app.js", "./vendor/firebase-auth.js", "./vendor/firebase-firestore.js", "./vendor/firebase-database.js", "./vendor/firebase-analytics.js", "./achievements-config.json", "./index.html", "./netchat-layout-fixes.css", "./netchat-align.css", "./netchat-timer.js", "./netchat-places.js", "./netchat-layout-fixes.js", "./manifest.webmanifest", "./default-avatar.png", "./netchat-achievements.js", "./netchat-features.js", "./netchat-features.css", "./netchat-suite.css", "./netchat-growth.js", "./netchat-voice-status.js", "./netchat-status-ui.js", "./netchat-status-v2.css", "./netchat-group-stories.js", "./netchat-group-stories.css", "./netchat-pins.js", "./netchat-qr.js", "./netchat-qr-encoder.js", "./jsQR.js", "./netchat-advanced.css", "./netchat-polish.css", "./netchat-messaging.css", "./netchat-messaging.js", "./netchat-messaging-core.js", "./netchat-media.js", "./netchat-devices.js", "./netchat-devices-core.js", "./netchat-storage.js", "./netchat-backup.js", "./netchat-backup-core.js", "./netchat-channels.js", "./netchat-verify.js", "./netchat-avatar-fallback.js", "./netchat-calls.js", "./netchat-live.js", "./netchat-live.css", "./netchat-calls.css", "./netchat-ice-config.js", "./netchat-location.js", "./netchat-transcribe.js", "./netchat-comms.css", "./icons/netchat-192.png", "./icons/netchat-512.png", "./script.js", "./netchat-offline.js", "./chat-menu.js", "./style.css", "./auth.html", "./auth.js", "./auth.css", "./firebase-core.js", "./css/material-icons.css", "./css/MaterialSymbolsOutlined[FILL,GRAD,opsz,wght].woff2", "./netchat-upgrades.css", "./netchat-complete.css", "./voice-note-fix.css", "./vera-launcher.css", "./vera-launcher.js", "./veraai.html", "./veraai.css", "./veraai.js", "./veraai-render.js", "./vera-logo.png", "./netchat-upgrades.js", "./netchat-complete.js", "./netchat-account-guard.js", "./emoji-picker-bridge.js", "./vera-config.js", "./menu.js", "./netchat-push.js", "./chat-menu.js", "./group-info.css", "./group-info.js", "./group-suite.css", "./group-suite.js", "./netchat-admin-client.js", "./admin-gate-search.js", "./admin-gate-client.js", "./netchat-auth-link.js", "./reset-password.css", "./reset-password.js", "./settings-suite.css", "./settings-suite.js", "./terms.html", "./licenses.html", "./privacy.html", "https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-analytics.js", "https://cdn.jsdelivr.net/npm/emoji-picker-element@1/index.js"];
const CDN = ["https://www.gstatic.com/firebasejs/", "https://fonts.gstatic.com/", "https://cdn.jsdelivr.net/", "https://cdnjs.cloudflare.com/"];
// A release is saved as one complete set: if any NetChat file fails to download, the old release stays in use.
self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE_NAME).then((c) => Promise.all(APP_SHELL.map((u) => {
  const job = c.add(new Request(u, { cache: "reload" }));
  return u.startsWith("http") || !/\.(html|js|css)$/.test(u) ? job.catch(() => null) : job;
}))).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("netchat-shell-") && k !== CACHE_NAME).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const cdn = CDN.some((p) => req.url.startsWith(p));
  if (!cdn && url.origin !== self.location.origin) return;
  event.respondWith(caches.open(CACHE_NAME).then(async (cache) => {
    const saved = async () => (await cache.match(req)) || (await cache.match(req, { ignoreSearch: true })) || (req.mode === "navigate" && (await cache.match("./index.html"))) || null;
    const offlineFallback = async () => (await saved()) || Response.error();
    if (cdn) {
      const exact = await cache.match(req);
      if (exact) return exact; // versioned SDK files never change
      try { const res = await fetch(req); if (res.ok) event.waitUntil(cache.put(req, res.clone()).catch(() => null)); return res; } catch (_) { return offlineFallback(); }
    }
    // NetChat's own files: the saved release opens immediately, with no network wait.
    // Updates arrive through refreshRelease() below, or when CACHE_NAME is raised.
    const hit = (await cache.match(req)) || (await cache.match(req, { ignoreSearch: true }));
    if (hit) return hit;
    try { return await fetch(req); } catch (_) { return offlineFallback(); }
  }));
});

/* Pick up a newly published release even when sw.js itself did not change. The open app asks for this when it starts,
   comes back, every few minutes, and when appConfig/web "version" changes. Changed files are all downloaded first and
   saved together, so a half-published or interrupted download leaves the working release in place. */
let refreshing = null;
const tag = (r) => (r.headers.get("etag") || "").replace(/^W\//, "") || r.headers.get("last-modified") || "";
async function refreshRelease() {
  const cache = await caches.open(CACHE_NAME);
  const stage = await caches.open("netchat-stage"); // downloads kept here so a weak network can resume
  const own = [...new Set(APP_SHELL.filter((u) => !u.startsWith("http")))];
  const stale = (await Promise.all(own.map(async (u) => {
    const [saved, live] = await Promise.all([cache.match(u), fetch(u, { method: "HEAD", cache: "no-cache" })]);
    if (!live.ok) return null;
    return saved && tag(saved) && tag(saved) === tag(live) ? null : { u, want: tag(live) };
  }))).filter(Boolean);
  let changed = false;
  const queue = [...stale];
  const worker = async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      let res = await stage.match(f.u);
      if (!res || !f.want || tag(res) !== f.want) {
        const got = await fetch(f.u, { cache: "reload" });
        if (!got.ok) throw new Error("Update download failed: " + f.u);
        await stage.put(f.u, got);
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]); // 4 at a time, not 90 at once
  for (const { u } of stale) { // everything arrived: switch to the new release
    const res = await stage.match(u), saved = await cache.match(u);
    if (!saved || !(await sameBytes(saved, res.clone()))) changed = true;
    await cache.put(u, res);
  }
  await caches.delete("netchat-stage");
  return changed;
}
async function sameBytes(a, b) {
  const [x, y] = (await Promise.all([a.arrayBuffer(), b.arrayBuffer()])).map((v) => new Uint8Array(v));
  return x.length === y.length && x.every((v, i) => v === y[i]);
}
self.addEventListener("message", (event) => {
  if (event.data?.type !== "nc-refresh") return;
  refreshing = refreshing || refreshRelease().finally(() => { refreshing = null; });
  event.waitUntil(refreshing.then((changed) => event.ports[0]?.postMessage({ changed }), () => event.ports[0]?.postMessage({ changed: false })));
});
