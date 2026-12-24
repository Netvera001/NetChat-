/* NetChat — shared Status / Group-story UI helpers.
   Pure view code only: no Firebase, no network. Used by script.js (Status) and netchat-group-stories.js (Group stories),
   so both look and animate exactly the same. */

export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Segmented story ring: one arc per update, viewed arcs are dimmed. Returns an <svg> string. */
export function segmentedRing(total, viewedFlags = [], { size = 60, stroke = 3, live = true } = {}) {
  const n = Math.max(1, Math.min(total || 1, 30));
  const r = (size - stroke) / 2, c = 2 * Math.PI * r, cx = size / 2;
  if (n === 1) {
    const cls = viewedFlags[0] ? "seg seen" : live ? "seg new" : "seg none";
    return `<svg class="st-ring" viewBox="0 0 ${size} ${size}" aria-hidden="true"><circle class="${cls}" cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke-width="${stroke}"/></svg>`;
  }
  const gap = n > 12 ? 1.5 : n > 6 ? 2.5 : 4;
  const len = Math.max(c / n - gap, 1);
  let arcs = "";
  for (let i = 0; i < n; i++) {
    const cls = viewedFlags[i] ? "seg seen" : "seg new";
    arcs += `<circle class="${cls}" cx="${cx}" cy="${cx}" r="${r}" fill="none" stroke-width="${stroke}" stroke-linecap="round" stroke-dasharray="${len} ${c - len}" stroke-dashoffset="${-(i * (c / n))}" transform="rotate(-90 ${cx} ${cx})"/>`;
  }
  return `<svg class="st-ring" viewBox="0 0 ${size} ${size}" aria-hidden="true">${arcs}</svg>`;
}

/** Small, fast Cloudinary thumbnail URL. Anything that is not a Cloudinary asset is returned unchanged. */
export function cloudThumb(url, kind = "image", px = 160) {
  const m = /^(https:\/\/res\.cloudinary\.com\/[^/]+\/(?:image|video)\/upload\/)(.+)$/.exec(url || "");
  if (!m) return url || "";
  const t = `w_${px},h_${px},c_fill,q_auto`;
  if (kind === "video") return `${m[1]}so_0,${t}/${m[2].replace(/\.[a-z0-9]+(\?.*)?$/i, ".jpg")}`;
  return `${m[1]}${t},f_auto/${m[2]}`;
}

/** The little preview tile on the right of a feed row: photo, video frame, text snippet or microphone. */
export function previewTile(item, textBackgrounds = []) {
  if (!item) return "";
  const t = item.type;
  if (t === "image" && (item.mediaUrl || item.content)) return `<span class="st-thumb"><img src="${esc(cloudThumb(item.mediaUrl || item.content, "image"))}" alt="" loading="lazy"></span>`;
  if (t === "video" && (item.mediaUrl || item.content)) return `<span class="st-thumb"><img src="${esc(cloudThumb(item.mediaUrl || item.content, "video"))}" alt="" loading="lazy"><i class="material-symbols-outlined st-thumb-ic">play_arrow</i></span>`;
  if (t === "voice") return `<span class="st-thumb voice"><i class="material-symbols-outlined">mic</i></span>`;
  if (t === "text") {
    const bg = textBackgrounds[item.background || 0] || textBackgrounds[0] || "";
    return `<span class="st-thumb text" style="background:${esc(bg)}"><b>${esc(String(item.text || "").slice(0, 28))}</b></span>`;
  }
  return "";
}

/** Floating emoji burst (the heart/fire that rises when you react). `layer` is any positioned, overflow-hidden element. */
export function floatReaction(layer, emoji) {
  if (!layer || !emoji) return;
  if (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const burst = [{ s: 1, dx: 0 }, { s: 0.62, dx: -34 }, { s: 0.7, dx: 30 }, { s: 0.5, dx: -12 }, { s: 0.56, dx: 18 }];
  burst.forEach((b, i) => {
    const el = document.createElement("span");
    el.className = "st-float";
    el.textContent = emoji;
    el.style.setProperty("--s", b.s);
    el.style.left = `calc(50% + ${b.dx + (Math.random() * 30 - 15)}px)`;
    el.style.animationDelay = `${i * 90}ms`;
    layer.appendChild(el);
    setTimeout(() => el.remove(), 1700 + i * 90);
  });
}

/** Tiny skeleton rows shown while a list loads, so sheets can open instantly. */
export const skeletonRows = (n = 3) => Array.from({ length: n }, () => `<div class="st-skel" aria-hidden="true"><i></i><span><b></b><u></u></span></div>`).join("");
