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
export const LIMITS = { images: 50, videos: 10, mixedTotal: 23, videoMB: 100, total: 50 };   // images only: up to 50 · with any video: up to 23 items in total
export const uploadCache = new WeakMap();           // File -> uploaded media object
const thumbs = new WeakMap();                       // File -> Promise<string blobURL>
const thumbUrls = new WeakMap();                    // File -> blobURL (once ready)

const isImg = (f) => /^image\//.test(f.type) || /\.(jpe?g|png|gif|webp|heic|heif|avif)$/i.test(f.name || "");
const isVoiceFile = (f) => /^audio\//.test(f.type) || /^voice-\d+\./i.test(f.name || "");
const isVid = (f) => !isVoiceFile(f) && (/^video\//.test(f.type) || /\.(mp4|mov|webm|mkv|3gp)$/i.test(f.name || ""));
export const kindOfFile = (f) => (isVid(f) ? "video" : isImg(f) ? "image" : "other");

export function validateMediaSelection(existing = [], incoming = []) {
  const rej = { images: 0, videos: 0, mixed: 0, size: 0, duplicate: 0 };
  const seen = new Set(existing.map((f) => `${f.name}|${f.size}|${f.lastModified}`));
  const fresh = [];
  for (const f of incoming) {
    const sig = `${f.name}|${f.size}|${f.lastModified}`;
    if (seen.has(sig)) { rej.duplicate++; continue; }                         // the same file picked twice
    seen.add(sig);
    if (kindOfFile(f) === "video" && f.size > LIMITS.videoMB * 1048576) { rej.size++; continue; }
    fresh.push(f);
  }
  const pool = [...existing, ...fresh];
  const videos = pool.filter((f) => kindOfFile(f) === "video"), hasVideo = videos.length > 0;
  const cap = hasVideo ? LIMITS.mixedTotal : LIMITS.images;
  // Which files survive: existing ones are never dropped; new ones fill what is left. In a mixed selection videos are kept first.
  const keep = new Set(existing);
  let room = cap - existing.length, vRoom = LIMITS.videos - existing.filter((f) => kindOfFile(f) === "video").length;
  const order = hasVideo ? [...fresh.filter((f) => kindOfFile(f) === "video"), ...fresh.filter((f) => kindOfFile(f) !== "video")] : fresh;
  for (const f of order) {
    const k = kindOfFile(f);
    if (k === "video" && vRoom <= 0) { rej.videos++; continue; }
    if (k === "image" && !hasVideo && existing.filter((x) => kindOfFile(x) === "image").length + [...keep].filter((x) => !existing.includes(x) && kindOfFile(x) === "image").length >= LIMITS.images) { rej.images++; continue; }
    if (room <= 0) { if (hasVideo) rej.mixed++; else rej.images++; continue; }
    keep.add(f); room--; if (k === "video") vRoom--;
  }
  const accepted = pool.filter((f) => keep.has(f));
  const msgs = [];
  if (rej.images) msgs.push(`You can select up to ${LIMITS.images} images at a time.`);
  if (rej.mixed) msgs.push(`When videos are included you can send up to ${LIMITS.mixedTotal} photos and videos together.`);
  if (rej.videos) msgs.push(`You can select up to ${LIMITS.videos} videos at a time.`);
  if (rej.size) msgs.push(`Videos must be smaller than ${LIMITS.videoMB} MB.`);
  const skipped = rej.images + rej.videos + rej.mixed + rej.size;
  return { accepted, added: accepted.length - existing.length, skipped, message: msgs.join(" "), counts: { images: accepted.filter((f) => kindOfFile(f) === "image").length, videos: accepted.filter((f) => kindOfFile(f) === "video").length }, cap: accepted.some((f) => kindOfFile(f) === "video") ? LIMITS.mixedTotal : LIMITS.images };
}
/** Maximum items for a selection like this one (used to stop the picker from opening when it is already full). */
export const selectionCap = (files) => (files.some((f) => kindOfFile(f) === "video") ? LIMITS.mixedTotal : LIMITS.images);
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

/* ---------- compress photos before upload (phone photos are 4–12 MB; Cloudinary's free limit is 10 MB) ---------- */
const compressed = new WeakMap();
const MAX_SIDE = 1920;
export async function prepareImageForUpload(file) {
  if (compressed.has(file)) return compressed.get(file);
  const type = file.type || "";
  const skip = kindOfFile(file) !== "image" || /gif|svg/i.test(type) || /\.(gif|svg)$/i.test(file.name || "") || file.size < 600 * 1024;
  let out = file;
  if (!skip && typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(file, { imageOrientation: "from-image" });
      const scale = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
      const c = document.createElement("canvas"); c.width = Math.max(1, Math.round(bmp.width * scale)); c.height = Math.max(1, Math.round(bmp.height * scale));
      c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
      const blob = await new Promise((res) => c.toBlob(res, "image/jpeg", 0.85));
      if (blob && blob.size > 0 && blob.size < file.size) out = new File([blob], (file.name || "photo").replace(/\.[^.]+$/, "") + ".jpg", { type: "image/jpeg", lastModified: file.lastModified });
    } catch (_) { /* undecodable (e.g. HEIC in this browser): upload the original */ }
  }
  compressed.set(file, out); return out;
}
/** MIME type for upload even when the picker reported none. */
export function mimeFor(file) {
  if (file.type) return file.type;
  const ext = ((file.name || "").split(".").pop() || "").toLowerCase();
  return ({ jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", heic: "image/heic", heif: "image/heif", avif: "image/avif", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska", "3gp": "video/3gpp", mp3: "audio/mpeg", m4a: "audio/mp4", ogg: "audio/ogg", wav: "audio/wav", pdf: "application/pdf" })[ext] || "";
}
