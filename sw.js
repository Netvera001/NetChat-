const CACHE_NAME = "netchat-shell-v30";
const APP_SHELL = ["./", "./index.html", "./manifest.webmanifest", "./default-avatar.png", "./netchat-achievements.js", "./netchat-features.js", "./netchat-features.css", "./netchat-suite.css", "./netchat-growth.js", "./netchat-voice-status.js", "./netchat-pins.js", "./netchat-qr.js", "./netchat-qr-encoder.js", "./jsQR.js", "./netchat-advanced.css", "./netchat-polish.css", "./netchat-messaging.css", "./netchat-messaging.js", "./netchat-messaging-core.js", "./netchat-media.js", "./netchat-devices.js", "./netchat-devices-core.js", "./netchat-storage.js", "./netchat-backup.js", "./netchat-backup-core.js", "./netchat-channels.js", "./netchat-verify.js", "./netchat-avatar-fallback.js", "./netchat-calls.js", "./netchat-calls.css", "./netchat-ice-config.js", "./netchat-location.js", "./netchat-transcribe.js", "./netchat-comms.css", "./icons/netchat-192.png", "./icons/netchat-512.png", "./script.js", "./netchat-offline.js", "./chat-menu.js", "./style.css", "./auth.html", "./auth.js", "./auth.css", "./firebase-core.js", "./css/material-icons.css", "./css/MaterialSymbolsOutlined[FILL,GRAD,opsz,wght].woff2", "./netchat-upgrades.css", "./netchat-complete.css", "./voice-note-fix.css", "./vera.css", "./netchat-upgrades.js", "./netchat-complete.js", "./netchat-account-guard.js", "./emoji-picker-bridge.js", "./vera-config.js", "./vera.js", "./menu.js", "./netchat-push.js", "./chat-menu.js", "./group-info.css", "./group-info.js", "./group-suite.css", "./group-suite.js", "./netchat-admin-client.js", "./netchat-auth-link.js", "./reset-password.css", "./reset-password.js", "./settings-suite.css", "./settings-suite.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-analytics.js", "https://cdn.jsdelivr.net/npm/emoji-picker-element@1/index.js"];
const CDN = ["https://www.gstatic.com/firebasejs/", "https://fonts.gstatic.com/", "https://cdn.jsdelivr.net/", "https://cdnjs.cloudflare.com/"];
self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE_NAME).then((c) => Promise.all(APP_SHELL.map((u) => c.add(u).catch(() => null)))).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("netchat-shell-") && k !== CACHE_NAME).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  const cdn = CDN.some((p) => req.url.startsWith(p));
  if (!cdn && url.origin !== self.location.origin) return;
  event.respondWith(caches.open(CACHE_NAME).then(async (cache) => {
    const exact = await cache.match(req);
    if (exact && cdn) return exact; // versioned SDK files never change
    const network = fetch(req).then((res) => { if (res.ok) event.waitUntil(cache.put(req, res.clone()).catch(() => null)); return res; });
    if (exact) { event.waitUntil(network.catch(() => null)); return exact; } // instant, refresh in background
    return network.catch(async () => (await cache.match(req, { ignoreSearch: true })) || (req.mode === "navigate" && (await cache.match("./index.html"))) || Response.error());
  }));
});

