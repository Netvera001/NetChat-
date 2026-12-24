const CACHE_NAME = "netchat-shell-v64";
const APP_SHELL = ["./", "./vendor/firebase-app.js", "./vendor/firebase-auth.js", "./vendor/firebase-firestore.js", "./vendor/firebase-database.js", "./vendor/firebase-analytics.js", "./achievements-config.json", "./index.html", "./netchat-layout-fixes.css", "./netchat-align.css", "./netchat-timer.js", "./netchat-places.js", "./netchat-layout-fixes.js", "./manifest.webmanifest", "./default-avatar.png", "./netchat-achievements.js", "./netchat-features.js", "./netchat-features.css", "./netchat-suite.css", "./netchat-growth.js", "./netchat-voice-status.js", "./netchat-status-ui.js", "./netchat-status-v2.css", "./netchat-group-stories.js", "./netchat-group-stories.css", "./netchat-pins.js", "./netchat-qr.js", "./netchat-qr-encoder.js", "./jsQR.js", "./netchat-advanced.css", "./netchat-polish.css", "./netchat-messaging.css", "./netchat-messaging.js", "./netchat-messaging-core.js", "./netchat-media.js", "./netchat-devices.js", "./netchat-devices-core.js", "./netchat-storage.js", "./netchat-backup.js", "./netchat-backup-core.js", "./netchat-channels.js", "./netchat-verify.js", "./netchat-avatar-fallback.js", "./netchat-calls.js", "./netchat-calls.css", "./netchat-ice-config.js", "./netchat-location.js", "./netchat-transcribe.js", "./netchat-comms.css", "./icons/netchat-192.png", "./icons/netchat-512.png", "./script.js", "./netchat-offline.js", "./chat-menu.js", "./style.css", "./auth.html", "./auth.js", "./auth.css", "./firebase-core.js", "./css/material-icons.css", "./css/MaterialSymbolsOutlined[FILL,GRAD,opsz,wght].woff2", "./netchat-upgrades.css", "./netchat-complete.css", "./voice-note-fix.css", "./vera-launcher.css", "./vera-launcher.js", "./veraai.html", "./veraai.css", "./veraai.js", "./veraai-render.js", "./vera-logo.png", "./netchat-upgrades.js", "./netchat-complete.js", "./netchat-account-guard.js", "./emoji-picker-bridge.js", "./vera-config.js", "./menu.js", "./netchat-push.js", "./chat-menu.js", "./group-info.css", "./group-info.js", "./group-suite.css", "./group-suite.js", "./netchat-admin-client.js", "./netchat-auth-link.js", "./reset-password.css", "./reset-password.js", "./settings-suite.css", "./settings-suite.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-analytics.js", "https://cdn.jsdelivr.net/npm/emoji-picker-element@1/index.js"];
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
    // Updates arrive when CACHE_NAME is raised (a new sw.js installs the whole new release).
    const hit = (await cache.match(req)) || (await cache.match(req, { ignoreSearch: true }));
    if (hit) return hit;
    try { return await fetch(req); } catch (_) { return offlineFallback(); }
  }));
});
