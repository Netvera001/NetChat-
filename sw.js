const CACHE_NAME = "netchat-shell-v43";
const APP_SHELL = ["./", "./index.html", "./netchat-layout-fixes.css", "./netchat-layout-fixes.js", "./manifest.webmanifest", "./default-avatar.png", "./netchat-achievements.js", "./netchat-features.js", "./netchat-features.css", "./netchat-suite.css", "./netchat-growth.js", "./netchat-voice-status.js", "./netchat-status-ui.js", "./netchat-status-v2.css", "./netchat-group-stories.js", "./netchat-group-stories.css", "./netchat-pins.js", "./netchat-qr.js", "./netchat-qr-encoder.js", "./jsQR.js", "./netchat-advanced.css", "./netchat-polish.css", "./netchat-messaging.css", "./netchat-messaging.js", "./netchat-messaging-core.js", "./netchat-media.js", "./netchat-devices.js", "./netchat-devices-core.js", "./netchat-storage.js", "./netchat-backup.js", "./netchat-backup-core.js", "./netchat-channels.js", "./netchat-verify.js", "./netchat-avatar-fallback.js", "./netchat-calls.js", "./netchat-calls.css", "./netchat-ice-config.js", "./netchat-location.js", "./netchat-transcribe.js", "./netchat-comms.css", "./icons/netchat-192.png", "./icons/netchat-512.png", "./script.js", "./netchat-offline.js", "./chat-menu.js", "./style.css", "./auth.html", "./auth.js", "./auth.css", "./firebase-core.js", "./css/material-icons.css", "./css/MaterialSymbolsOutlined[FILL,GRAD,opsz,wght].woff2", "./netchat-upgrades.css", "./netchat-complete.css", "./voice-note-fix.css", "./vera-launcher.css", "./vera-launcher.js", "./veraai.html", "./veraai.css", "./veraai.js", "./veraai-render.js", "./vera-logo.png", "./netchat-upgrades.js", "./netchat-complete.js", "./netchat-account-guard.js", "./emoji-picker-bridge.js", "./vera-config.js", "./menu.js", "./netchat-push.js", "./chat-menu.js", "./group-info.css", "./group-info.js", "./group-suite.css", "./group-suite.js", "./netchat-admin-client.js", "./netchat-auth-link.js", "./reset-password.css", "./reset-password.js", "./settings-suite.css", "./settings-suite.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js", "https://www.gstatic.com/firebasejs/12.19.0/firebase-analytics.js", "https://cdn.jsdelivr.net/npm/emoji-picker-element@1/index.js"];
const CDN = ["https://www.gstatic.com/firebasejs/", "https://fonts.gstatic.com/", "https://cdn.jsdelivr.net/", "https://cdnjs.cloudflare.com/"];
self.addEventListener("install", (e) => e.waitUntil(caches.open(CACHE_NAME).then((c) => Promise.all(APP_SHELL.map((u) => c.add(new Request(u, { cache: "reload" })).catch(() => null)))).then(() => self.skipWaiting())));
self.addEventListener("activate", (e) => e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("netchat-shell-") && k !== CACHE_NAME).map((k) => caches.delete(k)))).then(() => self.clients.claim())));
const slowPages = new Set(); // pages opened while the network was slow run fully from the saved copy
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
    const hit = await cache.match(req);
    if (hit && /\.(woff2|png|jpg|svg)$/i.test(url.pathname)) return hit; // big files that rarely change
    if (slowPages.has(event.clientId)) {
      const copy = hit || (await cache.match(req, { ignoreSearch: true }));
      if (copy) { event.waitUntil(fetch(req, { cache: "no-cache" }).then((r) => (r.ok ? cache.put(req, r) : null)).catch(() => null)); return copy; }
    }
    // NetChat's own files: network first (1.5 s), saved copy when offline or slow. A saved copy is never served
    // while the network is fine, so scripts from two different releases can no longer be mixed (that broke screens
    // such as Linked devices and the QR tools after an update).
    // cache:"no-cache" makes the browser ask the server (a cheap 304 when nothing changed) instead of trusting its own
    // HTTP cache: GitHub Pages marks every file as fresh for 10 minutes, which kept showing the previous release.
    // The download is also allowed to finish after a slow 3.5 s, so the saved copy is updated for next time.
    const net = fetch(req, { cache: "no-cache" });
    event.waitUntil(net.then((res) => (res.ok ? cache.put(req, res.clone()) : null)).catch(() => null));
    try {
      const res = await Promise.race([net, new Promise((_, rej) => setTimeout(() => rej(new Error("slow")), 1500))]);
      if (res.status >= 500) throw new Error("server error");
      return res;
    } catch (e) {
      const exact = await cache.match(req);
      if (req.mode === "navigate") {
        const page = exact || (await cache.match(req, { ignoreSearch: true }));
        if (page) { slowPages.add(event.resultingClientId); return page; }
      }
      if (exact) return exact;
      // No saved copy of this exact file: when the network is only slow, keep waiting for it rather than answering with
      // an older release of the same file. A looser match is used only when the network really is unavailable.
      if (e && e.message === "slow") { try { return await net; } catch (_) {} }
      return offlineFallback();
    }
  }));
});
