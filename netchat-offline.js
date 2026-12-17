/* Device storage for media and unsent uploads. Works with or without a service worker. */
const open = new Promise((res, rej) => {
  const r = indexedDB.open("netchat-offline", 1);
  r.onupgradeneeded = () => { r.result.createObjectStore("media"); r.result.createObjectStore("outbox", { keyPath: "id" }); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
const run = async (store, mode, fn) => { const db = await open; return new Promise((res, rej) => {
  const t = db.transaction(store, mode), q = fn(t.objectStore(store));
  t.oncomplete = () => res(q && q.result); t.onerror = t.onabort = () => rej(t.error);
}); };
export const outbox = {
  put: (item) => run("outbox", "readwrite", (s) => s.put(item)),
  remove: (id) => run("outbox", "readwrite", (s) => s.delete(id)),
  list: () => run("outbox", "readonly", (s) => s.getAll())
};
const LIMIT = 500 * 1024 * 1024, urls = new Map(), loading = new Map();
const remote = (u) => /^https?:\/\/(res\.cloudinary\.com|firebasestorage\.googleapis\.com|lh3\.googleusercontent\.com)\//.test(u || "");
async function store(url, blob) {
  if (!blob.size) return;
  await run("media", "readwrite", (s) => s.put({ blob, used: Date.now() }, url));
  const keys = await run("media", "readonly", (s) => s.getAllKeys()), rows = await run("media", "readonly", (s) => s.getAll());
  let total = rows.reduce((n, r) => n + r.blob.size, 0);
  for (const [r, k] of rows.map((r, i) => [r, keys[i]]).sort((a, b) => a[0].used - b[0].used)) {
    if (total <= LIMIT) break;
    total -= r.blob.size; await run("media", "readwrite", (s) => s.delete(k));
  }
}
async function local(url) {
  if (urls.has(url)) return urls.get(url);
  const row = await run("media", "readonly", (s) => s.get(url)).catch(() => null);
  let blob = row?.blob;
  if (!blob && window.caches) blob = await (await caches.match(url).catch(() => null))?.blob(); // saved by the previous version
  if (!blob?.size) return null;
  if (row) run("media", "readwrite", (s) => s.put({ blob, used: Date.now() }, url)).catch(() => {});
  if (!urls.has(url)) urls.set(url, URL.createObjectURL(blob));
  return urls.get(url);
}
const known = new Set();
async function saved(url) {                                   // cheap "is a copy already stored?" check (no blob URL is created)
  if (known.has(url)) return true;
  const n = await run("media", "readonly", (st) => st.count(url)).catch(() => 0);
  if (n) known.add(url);
  return !!n;
}
function download(url) {
  if (!navigator.onLine || loading.has(url) || loading.size >= 4) return;   // a few at a time; skipped ones retry on the next render
  loading.set(url, fetch(url, { credentials: "omit" })
    .then(async (r) => { if (r.status === 200) { await store(url, await r.blob()); known.add(url); } })
    .catch(() => {}).finally(() => loading.delete(url)));
}
export const cacheMedia = (url, blob) => store(url, blob).catch(() => {});
export const clearMedia = () => { urls.clear(); window.caches?.delete("netchat-media-v1"); return run("media", "readwrite", (s) => s.clear()); };

const srcOf = (el) => el.getAttribute?.("src") || "";
/* The saved (blob:) copy is ONLY used when the picture cannot be fetched from the network: while offline, or after the
 * remote URL failed (see the error handler below). Swapping every picture to a blob: URL eagerly made avatars and
 * media disappear inside the Android WebView whenever the stored copy could not be displayed. A saved copy that
 * itself fails to display falls back to the original remote URL. */
async function swap(el) {
  const url = srcOf(el);
  if (!remote(url)) return;
  el.dataset.remote = url;
  if (el.tagName === "IMG") {
    if (!navigator.onLine) {
      const hit = await local(url);
      if (hit && srcOf(el) === url) el.src = hit;
    } else if (!(await saved(url))) download(url);  // keep a copy for offline use; do not touch what is on screen
  }
}
const scan = (n) => { if (n.nodeType !== 1) return; if (/^(IMG|VIDEO|AUDIO|SOURCE)$/.test(n.tagName)) swap(n); n.querySelectorAll?.("img,video,audio,source").forEach(swap); };
new MutationObserver((list) => list.forEach((m) => m.type === "attributes" ? swap(m.target) : m.addedNodes.forEach(scan)))
  .observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
scan(document.documentElement);
// Try the saved copy when the network copy fails; if the saved copy fails too, restore the remote URL once.
window.addEventListener("error", (e) => {
  const el = e.target, url = el?.getAttribute && srcOf(el);
  if (!el?.getAttribute || !url) return;
  if (url.startsWith("blob:") && el.dataset.remote) {
    if (el.dataset.blobFailed === "1") return;
    el.dataset.blobFailed = "1";
    e.stopImmediatePropagation();
    urls.delete(el.dataset.remote);
    el.src = el.dataset.remote;                   // original remote URL
    return;
  }
  if (!remote(url) || el.dataset.checked === url) return;
  e.stopImmediatePropagation();
  el.dataset.checked = url;
  local(url).then((hit) => { if (hit) el.src = hit; else el.dispatchEvent(new Event("error")); });
}, true);
const play = HTMLMediaElement.prototype.play; // also covers voice notes made with new Audio()
HTMLMediaElement.prototype.play = function () {
  const url = this.getAttribute("src") || "";
  if (!remote(url)) return play.call(this);
  return local(url).then((hit) => { if (hit) this.src = hit; else download(url); return play.call(this); });
};
document.addEventListener("play", (e) => { const u = e.target.currentSrc; if (remote(u)) download(u); }, true);
