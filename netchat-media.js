/* NetChat — media pipeline helpers (selection limits, instant thumbnails, parallel upload pool, grid URLs).
 * Pure browser helpers, no Firebase. Used by script.js.
 *
 * Selection:  validateMediaSelection(existing, incoming) merges what is already selected with the new pick and enforces
 *             50 images, 10 videos and 50 items in total. Only the files that would exceed a limit are rejected (and named in
 *             the message) — nothing valid is ever silently dropped.
 * Thumbnails: thumbFor(file) makes a small JPEG once (createImageBitmap / video frame) and caches it, so previews appear
 *             at once and never depend on the original file staying readable (Android can invalidate picker files).
 * Upload:     runPool(items, worker, 3) uploads three files at a time.  uploadCache remembers finished uploads per File so
 *             "Retry" re-sends only the files that failed.
 */
export const LIMITS = { images: 50, videos: 10, total: 50, videoMB: 100 };
export const uploadCache = new WeakMap();           // File -> uploaded media object
const thumbs = new WeakMap();                       // File -> Promise<string blobURL>
const thumbUrls = new WeakMap();                    // File -> blobURL (once ready)

const isImg = (f) => /^image\//.test(f.type) || /\.(jpe?g|png|gif|webp|heic|heif|avif)$/i.test(f.name || "");
const isVid = (f) => /^video\//.test(f.type) || /\.(mp4|mov|webm|mkv|3gp)$/i.test(f.name || "");
export const kindOfFile = (f) => (isVid(f) ? "video" : isImg(f) ? "image" : "other");

export function validateMediaSelection(existing = [], incoming = []) {
  const kept = [...existing];
  let images = kept.filter((f) => kindOfFile(f) === "image").length, videos = kept.filter((f) => kindOfFile(f) === "video").length;
  const rej = { images: 0, videos: 0, total: 0, size: 0 };
  const seen = new Set(kept.map((f) => `${f.name}|${f.size}|${f.lastModified}`));
  for (const f of incoming) {
    const sig = `${f.name}|${f.size}|${f.lastModified}`;
    if (seen.has(sig)) continue;                                           // the same file picked twice
    const k = kindOfFile(f);
    if (k === "video" && f.size > LIMITS.videoMB * 1048576) { rej.size++; continue; }
    if (k === "image" && images >= LIMITS.images) { rej.images++; continue; }
    if (k === "video" && videos >= LIMITS.videos) { rej.videos++; continue; }
    if (kept.length >= LIMITS.total) { rej.total++; continue; }
    kept.push(f); seen.add(sig); if (k === "image") images++; else if (k === "video") videos++;
  }
  const msgs = [];
  if (rej.images) msgs.push(`You can select up to ${LIMITS.images} images at a time.`);
  if (rej.videos) msgs.push(`You can select up to ${LIMITS.videos} videos at a time.`);
  if (rej.total) msgs.push(`You can send up to ${LIMITS.total} photos and videos together.`);
  if (rej.size) msgs.push(`Videos must be smaller than ${LIMITS.videoMB} MB.`);
  const skipped = rej.images + rej.videos + rej.total + rej.size;
  return { accepted: kept, added: kept.length - existing.length, skipped, message: msgs.join(" "), counts: { images, videos } };
}
export const describeCounts = (files) => {
  const i = files.filter((f) => kindOfFile(f) === "image").length, v = files.filter((f) => kindOfFile(f) === "video").length;
  return [i ? `${i} photo${i === 1 ? "" : "s"}` : "", v ? `${v} video${v === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
};

/* ---------- thumbnails ---------- */
const MAXSIDE = 420;
function canvasToUrl(canvas) { return new Promise((res, rej) => canvas.toBlob((b) => (b ? res(URL.createObjectURL(b)) : rej(new Error("no blob"))), "image/jpeg", 0.78)); }
async function makeImageThumb(file) {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file);
      const s = Math.min(1, MAXSIDE / Math.max(bmp.width, bmp.height)), c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(bmp.width * s)); c.height = Math.max(1, Math.round(bmp.height * s));
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.(); return await canvasToUrl(c);
    } catch (_) { /* fall through to <img> decoding */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("decode")); i.src = url; });
    const s = Math.min(1, MAXSIDE / Math.max(img.naturalWidth, img.naturalHeight)), c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.naturalWidth * s)); c.height = Math.max(1, Math.round(img.naturalHeight * s));
    c.getContext("2d").drawImage(img, 0, 0, c.width, c.height); return await canvasToUrl(c);
  } finally { URL.revokeObjectURL(url); }
}
async function makeVideoThumb(file) {
  const url = URL.createObjectURL(file);
  try {
    const v = document.createElement("video"); v.muted = true; v.playsInline = true; v.preload = "metadata"; v.src = url;
    await new Promise((res, rej) => { v.onloadeddata = res; v.onerror = () => rej(new Error("video")); setTimeout(() => rej(new Error("timeout")), 8000); });
    try { v.currentTime = Math.min(0.5, (v.duration || 1) / 2); await new Promise((r) => { v.onseeked = r; setTimeout(r, 1500); }); } catch (_) {}
    const s = Math.min(1, MAXSIDE / Math.max(v.videoWidth || MAXSIDE, v.videoHeight || MAXSIDE)), c = document.createElement("canvas");
    c.width = Math.max(1, Math.round((v.videoWidth || MAXSIDE) * s)); c.height = Math.max(1, Math.round((v.videoHeight || MAXSIDE) * s));
    c.getContext("2d").drawImage(v, 0, 0, c.width, c.height); return await canvasToUrl(c);
  } finally { URL.revokeObjectURL(url); }
}
let active = 0; const waiting = [];
const slot = () => new Promise((res) => { const go = () => { active++; res(); }; active < 3 ? go() : waiting.push(go); });
const free = () => { active--; waiting.shift()?.(); };
export function thumbFor(file) {
  if (!thumbs.has(file)) {
    thumbs.set(file, (async () => {
      await slot();
      try { const u = await (kindOfFile(file) === "video" ? makeVideoThumb(file) : makeImageThumb(file)); thumbUrls.set(file, u); return u; }
      catch (e) { return ""; } finally { free(); }
    })());
  }
  return thumbs.get(file);
}
export const peekThumb = (file) => thumbUrls.get(file) || "";
export function releaseThumbs(files) { files.forEach((f) => { const u = thumbUrls.get(f); if (u) URL.revokeObjectURL(u); thumbUrls.delete(f); thumbs.delete(f); }); }

/* ---------- upload pool ---------- */
export async function runPool(items, worker, concurrency = 3) {
  let next = 0, firstError = null;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length && !firstError) { const i = next++; try { await worker(items[i], i); } catch (e) { firstError = firstError || e; } }
  });
  await Promise.all(runners);
  if (firstError) throw firstError;
}

/* ---------- Cloudinary delivery URLs: small thumbnails for the grid, original for the lightbox ---------- */
export function gridUrl(url, w = 520) {
  const m = /^(https:\/\/res\.cloudinary\.com\/[^/]+\/(?:image|video)\/upload\/)(.+)$/.exec(url || "");
  if (!m) return url;
  const isVideo = /\/video\/upload\//.test(url);
  const rest = m[2].replace(/\.(mp4|mov|webm|mkv|3gp)(\?.*)?$/i, ".jpg");
  return `${m[1]}${isVideo ? `so_0,` : ""}w_${w},c_limit,q_auto,f_auto/${rest}`;
}
export function blurUrl(url) {
  const m = /^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(.+)$/.exec(url || "");
  return m ? `${m[1]}w_32,q_20,e_blur:600/${m[2]}` : "";
}
