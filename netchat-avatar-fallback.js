/* One consistent default avatar for all of NetChat (chats, contacts, groups, communities, profiles, calls).
 * default-avatar.png is used when an AVATAR image has no URL, the URL is invalid, or the request really fails.
 *
 * Rules (rewritten to be safe inside the Android WebView):
 *  - Only the "error" event (or an empty / "undefined" src) triggers the fallback. We NEVER use
 *    `img.complete && naturalWidth === 0` any more: Chromium reports lazy / not-yet-started images that way, and
 *    that used to replace healthy pictures with the placeholder for good.
 *  - A fallback is not permanent: if the app later gives the same <img> a new real URL it is used (and may fall
 *    back again), and the original URL is retried a few times (after a delay, when the connection returns and
 *    when the app comes back to the foreground).
 *  - Chat message media (photos, videos, GIFs, stickers, status media) is never touched. */
const FALLBACK = "default-avatar.png";
const MEDIA_ZONE = ".msg-media,.message-media,.media-preview,.nx-media,.sticker,.gif,.status-media,.status-viewer-media,#mediaViewer,.lightbox,.nc-gif,.nc-sticker,.gi-photo-stage,.nx-pg-tile,.nx-pending-grid,.nx-document-message,.nch-mgrid,.nch-post,.nsm-media";
const AVATAR_HINT = /avatar|profile|member|contact|user|portrait|\bdp\b/i;
const MAX_RETRIES = 3;

const isFallbackSrc = (s) => /(^|\/)default-avatar\.png(\?.*)?$/i.test(s || "");
const isBadSrc = (s) => !s || /^(undefined|null|none|nan)$/i.test(s) || /\/(undefined|null)$/i.test(s);

function isAvatar(img) {
  if (img.closest(MEDIA_ZONE)) return false;
  // Pictures inside the message list are media, except the small sender avatars in group chats.
  if (img.closest("#chatMessagesBody") && !img.closest(".msg-sender-avatar")) return false;
  if (img.dataset.avatar === "true") return true;
  const hint = `${img.className} ${img.id} ${img.alt} ${img.parentElement?.className || ""}`;
  if (AVATAR_HINT.test(hint)) return true;
  const w = Number(img.getAttribute("width"));
  return w > 0 && w <= 128;
}

function useFallback(img) {
  const cur = (img.getAttribute("src") || "").trim();
  if (isFallbackSrc(cur)) return;                       // already showing the default: never loop
  if (/^(https?:|blob:)/i.test(cur)) img.dataset.origSrc = cur;
  img.dataset.avFallback = "1";
  img.removeAttribute("srcset");
  img.src = FALLBACK;
  scheduleRetry(img, 6000);
}

function retry(img) {
  const orig = img.dataset.origSrc;
  if (!orig || img.dataset.avFallback !== "1") return;
  const n = Number(img.dataset.avRetry || 0);
  if (n >= MAX_RETRIES || !img.isConnected) return;
  img.dataset.avRetry = String(n + 1);
  img.dataset.avFallback = "0";
  img.src = orig.replace(/^blob:.*/, orig);             // original remote URL (blob: copies are per-page)
}
function scheduleRetry(img, ms) { setTimeout(() => retry(img), ms * (Number(img.dataset.avRetry || 0) + 1)); }

function check(img) {
  if (!(img instanceof HTMLImageElement) || !isAvatar(img)) return;
  const src = (img.getAttribute("src") || "").trim();
  if (isFallbackSrc(src)) return;
  if (isBadSrc(src)) return useFallback(img);
  // The app assigned a new real URL to an <img> that was on the placeholder: let it load normally.
  if (img.dataset.avFallback === "1") { img.dataset.avFallback = "0"; delete img.dataset.avRetry; }
}

document.addEventListener("error", (e) => {
  const t = e.target;
  if (t instanceof HTMLImageElement && isAvatar(t)) useFallback(t);
}, true);

const scan = (root) => {
  if (root.nodeType !== 1) return;
  if (root.tagName === "IMG") check(root); else root.querySelectorAll?.("img").forEach(check);
};
new MutationObserver((list) => { for (const m of list) { if (m.type === "attributes") check(m.target); else m.addedNodes.forEach(scan); } })
  .observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
document.addEventListener("DOMContentLoaded", () => scan(document.body));

const retryAll = () => document.querySelectorAll('img[data-av-fallback="1"]').forEach(retry);
window.addEventListener("online", retryAll);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") retryAll(); });
