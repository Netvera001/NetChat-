/* One consistent default avatar for all of NetChat (chats, contacts, groups, communities, profiles, calls).
 * default-avatar.png is used when an avatar image has no URL, the URL is invalid, the request fails or the
 * device is offline. Only AVATAR-type images are touched; message photos/GIFs/stickers/status media are never
 * replaced. A valid, loadable profile picture is never changed. Each failing URL is retried at most once
 * (marked on the element), so there are no repeated image requests. */
const FALLBACK = "default-avatar.png";
const MEDIA_ZONE = ".msg-media,.message-media,.media-preview,.nx-media,.sticker,.gif,.status-media,.status-viewer-media,#mediaViewer,.lightbox,.nc-gif,.nc-sticker,.gi-photo-stage";
const AVATAR_HINT = /avatar|profile|member|contact|user|photo|portrait|dp\b/i;

function isAvatar(img) {
  if (img.closest(MEDIA_ZONE)) return false;
  if (img.dataset.avatar === "true") return true;
  const hint = `${img.className} ${img.id} ${img.alt} ${img.parentElement?.className || ""}`;
  return AVATAR_HINT.test(hint) || (img.getAttribute("width") && Number(img.getAttribute("width")) <= 128);
}
function apply(img) {
  if (!(img instanceof HTMLImageElement) || img.dataset.avFallback === "1") return;
  const orig = (img.getAttribute("src") || "").trim();
  if (/^https?:/i.test(orig)) img.dataset.origSrc = orig;
  img.dataset.avFallback = "1";
  img.removeAttribute("srcset");
  img.src = FALLBACK;
}
function check(img) {
  if (!(img instanceof HTMLImageElement) || img.dataset.avFallback === "1" || !isAvatar(img)) return;
  const src = (img.getAttribute("src") || "").trim();
  if (!src || /^(undefined|null|none)$/i.test(src) || /\/(undefined|null)$/i.test(src)) return apply(img);
  if (img.complete && img.naturalWidth === 0) apply(img);   // already failed before we looked
}
document.addEventListener("error", (e) => { const t = e.target; if (t instanceof HTMLImageElement && isAvatar(t)) apply(t); }, true);

// Catch avatars rendered with an empty/invalid src (those never fire "error") and broken ones added later.
const scan = (root) => { if (root.nodeType !== 1) return; if (root.tagName === "IMG") check(root); else root.querySelectorAll?.("img").forEach(check); };
new MutationObserver((list) => { for (const m of list) { if (m.type === "attributes") check(m.target); else m.addedNodes.forEach(scan); } })
  .observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src"] });
document.addEventListener("DOMContentLoaded", () => scan(document.body));
// When the connection returns, give failed avatars one fresh chance.
window.addEventListener("online", () => document.querySelectorAll('img[data-av-fallback="1"]').forEach((img) => { if (img.dataset.origSrc) { img.dataset.avFallback = "0"; img.src = img.dataset.origSrc; } }));
