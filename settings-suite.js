/* ============================================================
   NETCHAT — SETTINGS SUITE  (settings-suite.js)
   Real, persisted, enforced settings for every Settings page.
   Plugs into menu.js through window.NXSuite (see openSub hook).
   Preferences are stored in localStorage ("nx:<key>", read by the rest of the app) AND in the user's
   Firestore document (user/{uid}.settings) so they follow the account to any device.
   Nothing here touches authentication, except the Account page which uses Firebase's documented
   reauthenticate + updatePassword calls for "Change password".
   ============================================================ */
(function () {
  "use strict";
  const APP_VERSION = "2.4.1";            // single source of truth for the version shown in the app
  const BUILD_DATE = "2026-11-22";
  window.NETCHAT_VERSION = APP_VERSION;

  const SDK = "https://www.gstatic.com/firebasejs/12.19.0/";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const icon = (n) => `<span class="material-symbols-outlined">${n}</span>`;
  const me = () => window.netChatAuthUser?.uid;
  const db = () => window.netChatDB;
  const FS = () => import(SDK + "firebase-firestore.js");
  const AU = () => import(SDK + "firebase-auth.js");
  const FN = () => import(SDK + "firebase-functions.js");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function toast(msg) {
    const t = $("#nxToast"); if (!t) return;
    t.textContent = msg; t.classList.add("show");
    clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("show"), 2800);
  }
  function fmtBytes(b) {
    b = Number(b) || 0;
    if (b < 1024) return `${b} B`;
    if (b < 1048576) return `${(b / 1024).toFixed(1)} KB`;
    if (b < 1073741824) return `${(b / 1048576).toFixed(1)} MB`;
    return `${(b / 1073741824).toFixed(2)} GB`;
  }

  /* ---------------- confirm dialog (no browser confirm()) ---------------- */
  function confirmDialog({ title, body, confirmText = "Confirm", danger = false }) {
    return new Promise((resolve) => {
      const el = document.createElement("div");
      el.className = "ss-dialog-bg"; el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true");
      el.innerHTML = `<div class="ss-dialog"><h3>${esc(title)}</h3><p>${body}</p><div class="ss-dialog-actions"><button class="ss-btn ghost" data-no>Cancel</button><button class="ss-btn ${danger ? "danger" : "primary"}" data-yes>${esc(confirmText)}</button></div></div>`;
      document.body.appendChild(el);
      const done = (v) => { el.remove(); resolve(v); };
      el.addEventListener("click", (e) => { if (e.target === el || e.target.closest("[data-no]")) done(false); else if (e.target.closest("[data-yes]")) done(true); });
      $("[data-yes]", el).focus();
    });
  }

  /* ============================================================
     PREFERENCES  — local cache + Firestore sync
     ============================================================ */
  const DEFAULTS = {
    theme: "midnight", accent: "#00f0ff", fontSize: "Default", wallpaper: "", chatBubble: "round",
    bubbleIn: "", bubbleOut: "", showTicks: true, enterSend: true, mediaVisibility: true, previews: true,
    msgNotif: true, grpNotif: true, vibrate: "Default", autoDl: "Wi-Fi Only", dataMode: "Normal", storageQuotaMB: 0
  };
  const SYNC_KEYS = Object.keys(DEFAULTS).concat(["sounds"]);
  const prefs = window.netChatPrefs = {
    get(k, d = DEFAULTS[k]) {
      try { const v = localStorage.getItem("nx:" + k); return v === null ? d : JSON.parse(v); } catch { return d; }
    },
    setLocal(k, v) { try { localStorage.setItem("nx:" + k, JSON.stringify(v)); } catch {} },
    /** Save locally, apply immediately, then persist to the account. Returns true when the account copy saved. */
    async set(k, v) {
      this.setLocal(k, v); applyAll();
      if (!me() || !SYNC_KEYS.includes(k)) return false;
      try {
        const f = await FS();
        await f.updateDoc(f.doc(db(), "user", me()), { [`settings.${k}`]: v, "settings.updatedAt": Date.now() });
        window.netChatUserData = { ...(window.netChatUserData || {}), settings: { ...(window.netChatUserData?.settings || {}), [k]: v } };
        return true;
      } catch (e) { console.warn("Setting saved on this device only:", e); return false; }
    }
  };
  window.NXPrefs = prefs;

  /* ---------------- appliers ---------------- */
  const THEMES = {
    midnight: { name: "Midnight Neon", bg: "#0b0f17", accent: "#00f0ff", note: "The classic NetChat look" },
    abyss:    { name: "Abyss",         bg: "#000000", accent: "#7c5cff", note: "True black, easy on OLED" },
    aurora:   { name: "Aurora",        bg: "#100c26", accent: "#35e0a1", note: "Deep violet with green glow" },
    ocean:    { name: "Ocean",         bg: "#06141f", accent: "#38bdf8", note: "Deep sea blue" },
    ember:    { name: "Ember",         bg: "#16100d", accent: "#ff8a3d", note: "Warm dark with amber" }
  };
  const FONT_PX = { "Small": 14, "Default": 16, "Large": 18, "Extra Large": 20 };
  const WALLPAPERS = [
    { id: "", name: "Default", css: "" },
    { id: "grid", name: "Neon grid", css: "radial-gradient(rgba(0,240,255,.07) 1px,transparent 1px) 0 0/24px 24px, #0b0f17" },
    { id: "dusk", name: "Dusk", css: "linear-gradient(160deg,#1b1038,#0b0f17 60%)" },
    { id: "ocean", name: "Deep ocean", css: "linear-gradient(180deg,#06243a,#04121c)" },
    { id: "forest", name: "Forest", css: "linear-gradient(170deg,#0c2a1f,#07120d)" },
    { id: "ember", name: "Ember", css: "linear-gradient(160deg,#2a140a,#100a08)" },
    { id: "slate", name: "Slate", css: "#111827" },
    { id: "black", name: "Pure black", css: "#000" }
  ];
  const BUBBLES = { round: "Rounded", sharp: "Sharp", soft: "Soft" };
  const wallpaperCss = (id) => (WALLPAPERS.find((w) => w.id === id) || WALLPAPERS[0]).css;

  function applyAll() {
    const root = document.documentElement;
    let theme = prefs.get("theme"); if (!THEMES[theme]) theme = "midnight";
    root.dataset.nxTheme = theme;
    root.style.setProperty("--wa-bg-dark", THEMES[theme].bg);
    root.style.setProperty("--wa-neon-blue", prefs.get("accent") || THEMES[theme].accent);
    let fs = prefs.get("fontSize"); if (fs === "Compact") fs = "Small"; if (!FONT_PX[fs]) fs = "Default";
    root.dataset.nxFont = fs;
    root.style.setProperty("--nx-fs", FONT_PX[fs]);
    root.style.fontSize = FONT_PX[fs] + "px";                 // rem-based text follows the root size
    root.style.setProperty("--nx-wallpaper", wallpaperCss(prefs.get("wallpaper")) || "none");
    root.dataset.nxWallpaper = prefs.get("wallpaper") ? "on" : "off";
    root.dataset.nxBubble = prefs.get("chatBubble");
    const bin = prefs.get("bubbleIn"), bout = prefs.get("bubbleOut");
    bin ? root.style.setProperty("--nx-bubble-in", bin) : root.style.removeProperty("--nx-bubble-in");
    bout ? root.style.setProperty("--nx-bubble-out", bout) : root.style.removeProperty("--nx-bubble-out");
    root.dataset.nxBin = bin ? "1" : ""; root.dataset.nxBout = bout ? "1" : "";
    root.dataset.nxTicks = prefs.get("showTicks") ? "on" : "off";
    root.dataset.nxDataSaver = prefs.get("dataMode") === "Data Saver" ? "on" : "off";
  }

  /* ---------------- network policy (media auto-download + Data Saver) ---------------- */
  const net = {
    conn() { return navigator.connection || navigator.mozConnection || navigator.webkitConnection || null; },
    /** "cellular" | "wifi" | "unknown" — the browser reveals this only on some platforms (Chrome/Android). */
    type() {
      const c = this.conn(); if (!c) return "unknown";
      if (c.type === "cellular") return "cellular";
      if (c.type === "wifi" || c.type === "ethernet") return "wifi";
      return "unknown";
    },
    saveData() { return !!this.conn()?.saveData; },
    /** Should this kind of media ("image" | "video" | other) be fetched automatically right now? */
    allow(kind) {
      if (prefs.get("dataMode") === "Data Saver" && kind !== "image") return false;   // Data Saver: only images, and compressed
      if (prefs.get("dataMode") === "Data Saver" && this.type() === "cellular") return false;
      const policy = prefs.get("autoDl");
      if (policy === "Never") return false;
      if (policy === "All") return true;
      if (policy === "Photos Only") return kind === "image" || this.type() === "wifi";
      // "Wi-Fi Only": download automatically on Wi-Fi. When the browser cannot tell the connection type,
      // fall back to the browser's own Data-Saver flag and effective speed instead of guessing "Wi-Fi".
      const t = this.type();
      if (t === "wifi") return true;
      if (t === "cellular") return false;
      if (this.saveData()) return false;
      const eff = this.conn()?.effectiveType;
      return !eff || eff === "4g";
    },
    /** Cloudinary-friendly smaller image when Data Saver is on. */
    imageUrl(url) {
      if (prefs.get("dataMode") !== "Data Saver" || !/res\.cloudinary\.com\/.+\/image\/upload\//.test(url || "")) return url;
      return url.replace("/image/upload/", "/image/upload/q_auto:low,w_800,f_auto/");
    }
  };
  window.NXNet = net;

  /* Gate message media rendered by script.js: swap src for a tap-to-download placeholder when policy says no. */
  function gateMedia(root = document) {
    $$("#chatMessagesBody img.chat-message-image:not([data-nx-gated]), #chatMessagesBody video.chat-message-video:not([data-nx-gated])", root).forEach((el) => {
      el.dataset.nxGated = "1";
      const isVideo = el.tagName === "VIDEO";
      const src = el.getAttribute("src"); if (!src) return;
      if (net.allow(isVideo ? "video" : "image")) {
        if (!isVideo) { const s = net.imageUrl(src); if (s !== src) el.setAttribute("src", s); }
        return;
      }
      el.removeAttribute("src"); el.dataset.nxSrc = src;
      if (isVideo) el.removeAttribute("controls");
      const holder = el.parentElement; if (!holder) return;
      const btn = document.createElement("button");
      btn.type = "button"; btn.className = "ss-dl-gate";
      btn.innerHTML = `${icon(isVideo ? "videocam" : "image")}<span>${isVideo ? "Video" : "Photo"} · tap to download</span>`;
      btn.addEventListener("click", (e) => {
        e.stopPropagation(); el.setAttribute("src", el.dataset.nxSrc); if (isVideo) el.setAttribute("controls", ""); btn.remove();
      });
      holder.appendChild(btn);
    });
  }
  new MutationObserver(() => gateMedia()).observe(document.documentElement, { childList: true, subtree: true });

  /* ---------------- notification effects (sound / vibration / browser notification) ---------------- */
  const vibrationSupported = () => typeof navigator.vibrate === "function";
  function vibrateNow(mode = prefs.get("vibrate")) {
    if (!vibrationSupported() || mode === "Off") return false;
    return navigator.vibrate(mode === "Long" ? [400, 120, 400] : [120]);
  }
  window.addEventListener("netchat:incoming-message", (ev) => {
    const { conversationId, message, chat } = ev.detail || {};
    if (!message || !prefs.get("msgNotif")) return;
    const isGroup = chat?.isGroup === true || chat?.type === "group";
    if (isGroup && !prefs.get("grpNotif")) return;
    if (window.netChatIsChatMuted?.(chat, me())) return;
    window.netChatPlaySound?.("received");
    vibrateNow();
    if (document.hidden && "Notification" in window && Notification.permission === "granted") {
      try {
        const body = prefs.get("previews") ? (message.text || (message.media?.length ? "📎 Attachment" : "New message")) : "New message";
        const locked = window.NCLock?.isLocked(conversationId);
        new Notification(!locked && isGroup ? (chat.groupName || "Group") : "NetChat", { body: locked ? "New message" : body, tag: conversationId, icon: "icons/netchat-192.png" });
      } catch {}
    }
  });

  window.NXSuite = { applyAll, prefs, net, version: APP_VERSION, pages: {}, active: false };
  applyAll();

  /* ============================================================
     ROUTER — sections contain views; views render into #subBody
     ============================================================ */
  const views = {};            // name -> { title, render(box) }
  const stack = [];            // navigation stack inside the open section
  const SECTION_TINT = { profile: "cyan", account: "violet", privacy: "pink", chats: "emerald", starred: "emerald", notifications: "amber", appearance: "purple", storage: "blue", help: "sky", about: "slate" };
  const TINT_CLASS = { cyan: "nx-t-cyan", violet: "nx-t-violet", pink: "nx-t-pink", emerald: "nx-t-emerald", amber: "nx-t-amber", purple: "nx-t-purple", blue: "nx-t-blue", sky: "nx-t-sky", slate: "nx-t-slate" };
  let section = null, cleanup = [];

  function runCleanup() { cleanup.splice(0).forEach((fn) => { try { fn(); } catch {} }); }
  function onLeave(fn) { cleanup.push(fn); }
  async function show(name, params = {}, push = true) {
    const v = views[name]; if (!v) return;
    runCleanup();
    if (push) stack.push({ name, params }); 
    const head = $("#subHeadTitle"), body = $("#subBody");
    head.textContent = typeof v.title === "function" ? v.title(params) : v.title;
    body.innerHTML = `<div class="ss-wrap"><div class="ss-skel"></div><div class="ss-skel short"></div><div class="ss-skel"></div></div>`;
    body.scrollTop = 0;
    const box = document.createElement("div"); box.className = "ss-wrap";
    try { await v.render(box, params); }
    catch (e) { console.error("Settings view failed:", name, e); box.innerHTML = errorState("This page could not load", e?.message || "Please try again."); }
    body.replaceChildren(box);
  }
  function toHome() { stack.length = 1; const t = stack[0]; show(t.name, t.params, false); }
  function back() {
    if (stack.length > 1) { stack.pop(); const t = stack[stack.length - 1]; show(t.name, t.params, false); return true; }
    return false;
  }
  function openSection(id, label = "") {
    section = id; stack.length = 0; window.NXSuite.active = true;
    const sub = $("#subPage"), tint = TINT_CLASS[SECTION_TINT[id]] || "nx-t-cyan";
    $("#subTintDot").className = "head-dot " + tint;
    sub.className = "sub-page ss-page " + tint;
    const target = deepLink(id, label);
    stack.push({ name: id + ".home", params: {} });
    if (target && target !== id + ".home") stack.push({ name: target, params: {} });
    const t = stack[stack.length - 1];
    show(t.name, t.params, false).then(() => requestAnimationFrame(() => requestAnimationFrame(() => sub.classList.add("open"))));
    requestAnimationFrame(() => sub.classList.add("open"));
  }
  function deepLink(id, label) {
    const l = String(label).toLowerCase();
    const map = {
      profile: [["edit profile", "profile.edit"], ["picture", "profile.photo"]],
      account: [["information", "account.info"], ["email", "account.info"], ["session", "account.security"], ["password", "account.password"]],
      privacy: [["block", "privacy.blocked"]],
      chats: [["wallpaper", "chats.wallpaper"], ["archived", "chats.archived"], ["export", "chats.export"], ["chat settings", "chats.settings"]],
      notifications: [],
      appearance: [["chat appearance", "appearance.chat"], ["font", "appearance.font"], ["theme", "appearance.theme"]],
      storage: [["calculate", "storage.dashboard"], ["auto", "storage.autodl"], ["data usage", "storage.data"], ["cache", "storage.cache"]],
      help: [["contact", "help.contact"], ["report", "help.report"], ["help center", "help.center"]],
      about: [["terms", "about.terms"], ["privacy", "about.privacy"], ["version", "about.home"]]
    };
    for (const [needle, view] of (map[id] || [])) if (l.includes(needle)) return view;
    return id + ".home";
  }
  // The header back button steps back inside a section before closing it.
  document.addEventListener("click", (e) => {
    if (!window.NXSuite.active || !e.target.closest("#subBack")) return;
    if (back()) { e.stopImmediatePropagation(); e.preventDefault(); }
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && window.NXSuite.active && $("#subPage")?.classList.contains("open") && stack.length > 1) { back(); e.stopImmediatePropagation(); }
  }, true);
  new MutationObserver(() => { if (!$("#subPage")?.classList.contains("open")) { runCleanup(); } }).observe($("#subPage") || document.body, { attributes: true, attributeFilter: ["class"] });

  /* ---------------- UI builders ---------------- */
  const errorState = (t, d) => `<div class="ss-empty err">${icon("error")}<b>${esc(t)}</b><p>${esc(d || "")}</p></div>`;
  const emptyState = (ic, t, d) => `<div class="ss-empty">${icon(ic)}<b>${esc(t)}</b><p>${esc(d || "")}</p></div>`;
  const hero = (ic, title, desc) => `<div class="ss-hero"><div class="ss-hero-ic">${icon(ic)}</div><div><h3>${esc(title)}</h3><p>${esc(desc)}</p></div></div>`;
  const navCard = (items) => `<div class="ss-card ss-list">${items.map(([view, ic, t, d]) => `<button class="ss-nav" data-go="${view}">${icon(ic)}<span><b>${esc(t)}</b><small>${esc(d)}</small></span>${icon("chevron_right")}</button>`).join("")}</div>`;
  const sw = (key, label, desc, on, disabled = false) => `<label class="ss-row ss-switch-row"><span><b>${esc(label)}</b>${desc ? `<small>${esc(desc)}</small>` : ""}</span><span class="ss-switch"><input type="checkbox" data-sw="${key}" ${on ? "checked" : ""} ${disabled ? "disabled" : ""}><i></i></span></label>`;
  const choice = (key, label, desc, options, current) => `<div class="ss-row col"><span><b>${esc(label)}</b>${desc ? `<small>${esc(desc)}</small>` : ""}</span><div class="ss-seg" role="radiogroup" aria-label="${esc(label)}">${options.map((o) => `<button type="button" role="radio" aria-checked="${o === current}" class="${o === current ? "on" : ""}" data-ch="${key}" data-v="${esc(o)}">${esc(o)}</button>`).join("")}</div></div>`;
  function bindGo(box) { $$("[data-go]", box).forEach((b) => b.addEventListener("click", () => show(b.dataset.go))); }
  function msg(box, text, kind = "ok") { const m = $(".ss-msg", box); if (!m) return; m.className = "ss-msg " + kind; m.textContent = text; m.hidden = !text; }
  const msgEl = `<p class="ss-msg" role="status" hidden></p>`;
  const avatarOf = (u) => u?.profileImage ? `<img src="${esc(u.profileImage)}" alt="" onerror="this.replaceChildren();this.remove()">` : icon("person");
  async function userDoc() { await window.netChatUserReady; return window.netChatUserData || {}; }
  async function saveUser(patch) {
    const f = await FS(); await f.updateDoc(f.doc(db(), "user", me()), patch);
    window.netChatUserData = { ...(window.netChatUserData || {}), ...patch };
  }
  /** Bind generic [data-sw] / [data-ch] controls. onChange(key, value) => Promise<boolean|void> */
  function bindPrefs(box, { privacy = false, onChange } = {}) {
    $$("[data-sw]", box).forEach((inp) => inp.addEventListener("change", async () => {
      const key = inp.dataset.sw, val = inp.checked;
      inp.disabled = true;
      const ok = await (onChange ? onChange(key, val) : prefs.set(key, val));
      inp.disabled = false;
      if (ok === false) { inp.checked = !val; toast("Could not save — check your connection"); } else toast("Saved");
    }));
    $$("[data-ch]", box).forEach((b) => b.addEventListener("click", async () => {
      const key = b.dataset.ch, val = b.dataset.v, group = b.parentElement;
      const before = $(".on", group)?.dataset.v;
      $$("button", group).forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-checked", x === b); });
      const ok = await (onChange ? onChange(key, val) : prefs.set(key, val));
      if (ok === false) { $$("button", group).forEach((x) => { x.classList.toggle("on", x.dataset.v === before); x.setAttribute("aria-checked", x.dataset.v === before); }); toast("Could not save — check your connection"); } else toast("Saved");
    }));
  }

  /* ============================================================
     1. MY PROFILE
     ============================================================ */
  function profileCard(u, { preview = false } = {}) {
    return `<div class="ss-profile ${preview ? "preview" : ""}">
      <div class="ss-avatar">${avatarOf(u)}</div>
      <h2>${esc(u.userFullname || "NetChat User")}</h2>
      <button class="ss-id" data-copy="${esc(u.netChatID || "")}" title="Copy NetChat ID">${esc(u.netChatID || "—")} ${icon("content_copy")}</button>
      ${u.about ? `<p class="ss-about">${esc(u.about)}</p>` : `<p class="ss-about muted">No about text yet</p>`}
      ${u.signature ? `<p class="ss-sig">“${esc(u.signature)}”</p>` : ""}
    </div>`;
  }
  function bindCopy(box) {
    $$("[data-copy]", box).forEach((b) => b.addEventListener("click", async () => {
      try { await navigator.clipboard.writeText(b.dataset.copy); toast("NetChat ID copied"); } catch { toast(b.dataset.copy); }
    }));
  }
  views["profile.home"] = { title: "My Profile", async render(box) {
    const u = await userDoc();
    const pr = u.privacy || {};
    box.innerHTML = `${profileCard(u)}
      <div class="ss-actions"><button class="ss-btn primary" data-go="profile.edit">${icon("edit")} Edit profile</button><button class="ss-btn ghost" data-go="profile.photo">${icon("photo_camera")} Change photo</button></div>
      <div class="ss-card"><h4 class="ss-h">How others see you</h4>
        <p class="ss-note">Your name, NetChat ID, about and signature are visible to people you chat with. Your photo and last-seen follow your privacy settings (photo: <b>${esc(pr.pfp || "Everyone")}</b>, last seen: <b>${esc(pr.lastSeen || "Everyone")}</b>).</p>
        ${profileCard({ ...u, profileImage: (pr.pfp === "Nobody") ? "" : u.profileImage }, { preview: true })}
      </div>
      <div class="ss-card ss-list"><div class="ss-row"><span><b>NetChat ID</b><small>Permanent — it can't be changed</small></span><code>${esc(u.netChatID || "—")}</code></div></div>`;
    bindGo(box); bindCopy(box);
  } };
  views["profile.edit"] = { title: "Edit Profile", async render(box) {
    const u = await userDoc();
    box.innerHTML = `<form class="ss-card ss-form" novalidate>
      <label>Name<input name="name" maxlength="80" value="${esc(u.userFullname || "")}" autocomplete="name" required></label>
      <label>About<textarea name="about" maxlength="200" rows="3" placeholder="Tell people a little about you">${esc(u.about || "")}</textarea><small class="ss-count" data-for="about"></small></label>
      <label>Signature<input name="signature" maxlength="100" value="${esc(u.signature || "")}" placeholder="A short line shown on your profile"><small class="ss-count" data-for="signature"></small></label>
      ${msgEl}
      <div class="ss-actions"><button class="ss-btn ghost" type="button" data-cancel>Cancel</button><button class="ss-btn primary" type="submit">Save changes</button></div></form>`;
    const f = $("form", box);
    const counters = () => $$(".ss-count", box).forEach((c) => { const el = f.elements[c.dataset.for]; c.textContent = `${el.value.length}/${el.maxLength}`; });
    f.addEventListener("input", counters); counters();
    $("[data-cancel]", box).onclick = () => back();
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = f.elements.name.value.trim(), about = f.elements.about.value.trim(), signature = f.elements.signature.value.trim();
      if (name.length < 2) return msg(box, "Your name must be at least 2 characters.", "err");
      const btn = $("button[type=submit]", f); btn.disabled = true; btn.textContent = "Saving…";
      try {
        await saveUser({ userFullname: name, about, signature });
        const pn = $("#profileName"); if (pn) pn.textContent = name;
        window.netChatSenderProfileCacheClear?.();
        toast("Profile updated"); toHome();
      } catch (err) { console.error(err); msg(box, "Could not save your profile. Check your connection and try again.", "err"); btn.disabled = false; btn.textContent = "Save changes"; }
    });
  } };
  views["profile.photo"] = { title: "Profile Photo", async render(box) {
    const u = await userDoc();
    box.innerHTML = `<div class="ss-card ss-center"><div class="ss-avatar big" id="ssPhotoPrev">${avatarOf(u)}</div>
      <p class="ss-note">JPG, PNG or WebP, up to 5 MB. Choose a photo to preview it before saving.</p>
      <input type="file" id="ssPhotoFile" accept="image/jpeg,image/png,image/webp" hidden>
      <div class="ss-bar" id="ssPhotoBar" hidden><i></i></div>${msgEl}
      <div class="ss-actions"><button class="ss-btn ghost" id="ssPick">${icon("add_photo_alternate")} Choose photo</button><button class="ss-btn primary" id="ssSavePhoto" disabled>Save photo</button></div>
      ${u.profileImage ? `<button class="ss-btn danger-ghost" id="ssRemovePhoto">Remove current photo</button>` : ""}</div>`;
    let file = null, objUrl = null;
    const input = $("#ssPhotoFile", box);
    $("#ssPick", box).onclick = () => input.click();
    input.addEventListener("change", () => {
      const f = input.files[0]; if (!f) return;
      if (!["image/jpeg", "image/png", "image/webp"].includes(f.type) || f.size > 5 * 1024 * 1024) { msg(box, "Choose a JPG, PNG or WebP image under 5 MB.", "err"); input.value = ""; return; }
      file = f; if (objUrl) URL.revokeObjectURL(objUrl); objUrl = URL.createObjectURL(f);
      $("#ssPhotoPrev", box).innerHTML = `<img src="${objUrl}" alt="Preview">`; $("#ssSavePhoto", box).disabled = false; msg(box, "");
    });
    onLeave(() => objUrl && URL.revokeObjectURL(objUrl));
    const upload = (preset) => new Promise((resolve, reject) => {
      const fd = new FormData(); fd.append("file", file); fd.append("upload_preset", preset);
      const xhr = new XMLHttpRequest(); xhr.open("POST", "https://api.cloudinary.com/v1_1/haludoui/image/upload");
      const bar = $("#ssPhotoBar", box); bar.hidden = false;
      xhr.upload.onprogress = (ev) => { if (ev.lengthComputable) $("i", bar).style.width = Math.round(ev.loaded / ev.total * 100) + "%"; };
      xhr.onerror = () => reject(new Error("Network error")); 
      xhr.onload = () => { let d = {}; try { d = JSON.parse(xhr.responseText); } catch {} xhr.status < 300 && d.secure_url ? resolve(d) : reject(new Error(d.error?.message || "Upload failed")); };
      xhr.send(fd);
    });
    $("#ssSavePhoto", box).onclick = async () => {
      if (!file) return; const btn = $("#ssSavePhoto", box); btn.disabled = true; btn.textContent = "Uploading…";
      try {
        let d; try { d = await upload("My_NetChat_profile"); } catch { d = await upload("My_NetChat_chat"); }
        await saveUser({ profileImage: d.secure_url, profileImagePublicId: d.public_id });
        for (const sel of ["#profileImage", "#myAvatarImg"]) { const el = $(sel); if (el) { el.src = d.secure_url; el.style.display = ""; } }
        toast("Profile photo updated"); toHome();
      } catch (err) { console.error(err); msg(box, "Could not upload the photo. " + (err.message || ""), "err"); btn.disabled = false; btn.textContent = "Save photo"; }
    };
    $("#ssRemovePhoto", box)?.addEventListener("click", async () => {
      if (!await confirmDialog({ title: "Remove profile photo?", body: "People will see the default avatar instead.", confirmText: "Remove", danger: true })) return;
      try { await saveUser({ profileImage: "", profileImagePublicId: "" }); for (const sel of ["#profileImage", "#myAvatarImg"]) { const el = $(sel); if (el) el.src = "default-avatar.png"; } toast("Photo removed"); toHome(); }
      catch { msg(box, "Could not remove the photo.", "err"); }
    });
  } };

  /* ============================================================
     2. ACCOUNT
     ============================================================ */
  views["account.home"] = { title: "Account", async render(box) {
    box.innerHTML = hero("shield_person", "Account", "Your sign-in details and security.") + navCard([
      ["account.info", "badge", "Account Information", "Email, ID and sign-in details"],
      ["account.password", "password", "Change Password", "Update the password you sign in with"],
      ["account.security", "security", "Security & Sessions", "This device and signing out everywhere"]
    ]);
    bindGo(box);
  } };
  function deviceInfo() {
    const ua = navigator.userAgent;
    const os = /Android/.test(ua) ? "Android" : /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /Linux/.test(ua) ? "Linux" : "Unknown OS";
    const br = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
    return `${br} on ${os}`;
  }
  views["account.info"] = { title: "Account Information", async render(box) {
    const u = await userDoc(), a = window.netChatAuthUser;
    const provider = (a?.providerData?.[0]?.providerId || "password") === "password" ? "Email & password" : (a?.providerData?.[0]?.providerId || "—");
    const row = (l, v, extra = "") => `<div class="ss-row"><span><b>${esc(l)}</b></span><span class="ss-val">${v}${extra}</span></div>`;
    box.innerHTML = `<div class="ss-card ss-list">
      ${row("Registered email", esc(a?.email || u.userEmail || "—"), a?.emailVerified ? ` <em class="ss-badge ok">Verified</em>` : ` <em class="ss-badge warn">Not verified</em>`)}
      ${row("NetChat ID", esc(u.netChatID || "—"))}
      ${row("Name", esc(u.userFullname || "—"))}
      ${row("Sign-in method", esc(provider))}
      ${row("Account created", a?.metadata?.creationTime ? esc(new Date(a.metadata.creationTime).toLocaleString()) : "—")}
      ${row("Last sign-in", a?.metadata?.lastSignInTime ? esc(new Date(a.metadata.lastSignInTime).toLocaleString()) : "—")}
    </div><p class="ss-note">Your email is your sign-in identity and is managed by the sign-in system, so it can't be edited here.</p>`;
  } };
  function authMessage(e) {
    switch (e?.code) {
      case "auth/wrong-password": case "auth/invalid-credential": case "auth/invalid-login-credentials": return "Your current password is incorrect.";
      case "auth/weak-password": return "The new password is too weak. Use at least 8 characters with a letter and a number.";
      case "auth/requires-recent-login": return "For security, please sign out, sign in again, and then change your password.";
      case "auth/too-many-requests": return "Too many attempts. Please wait a few minutes and try again.";
      case "auth/network-request-failed": return "Network error. Check your connection and try again.";
      case "auth/user-mismatch": case "auth/user-not-found": return "This account could not be verified. Sign in again.";
      default: return "Your password could not be changed. Please try again.";
    }
  }
  views["account.password"] = { title: "Change Password", async render(box) {
    const a = window.netChatAuthUser;
    if (a?.providerData?.length && !a.providerData.some((p) => p.providerId === "password")) { box.innerHTML = emptyState("lock", "Password sign-in isn't used", "This account signs in with another provider, so there is no NetChat password to change."); return; }
    box.innerHTML = `<form class="ss-card ss-form" novalidate autocomplete="off">
      <label>Current password<input type="password" name="cur" autocomplete="current-password" required></label>
      <label>New password<input type="password" name="new" autocomplete="new-password" required></label>
      <ul class="ss-rules"><li data-r="len">At least 8 characters</li><li data-r="let">Contains a letter</li><li data-r="num">Contains a number</li></ul>
      <label>Confirm new password<input type="password" name="conf" autocomplete="new-password" required></label>
      ${msgEl}<div class="ss-actions"><button class="ss-btn primary" type="submit">Update password</button></div>
      <p class="ss-note">Your password is sent only to Firebase Authentication. NetChat never stores it.</p></form>`;
    const f = $("form", box), np = f.elements.new;
    np.addEventListener("input", () => {
      const v = np.value; const t = { len: v.length >= 8, let: /[A-Za-z]/.test(v), num: /\d/.test(v) };
      $$("[data-r]", box).forEach((li) => li.classList.toggle("ok", t[li.dataset.r]));
    });
    f.addEventListener("submit", async (e) => {
      e.preventDefault();
      const cur = f.elements.cur.value, nw = np.value, conf = f.elements.conf.value;
      if (!cur) return msg(box, "Enter your current password.", "err");
      if (nw.length < 8 || !/[A-Za-z]/.test(nw) || !/\d/.test(nw)) return msg(box, "The new password needs at least 8 characters, a letter and a number.", "err");
      if (nw !== conf) return msg(box, "The new passwords don't match.", "err");
      if (nw === cur) return msg(box, "Choose a password different from your current one.", "err");
      const btn = $("button[type=submit]", f); btn.disabled = true; btn.textContent = "Updating…";
      try {
        const au = await AU(); const user = window.netChatAuth.currentUser;
        await au.reauthenticateWithCredential(user, au.EmailAuthProvider.credential(user.email, cur));
        await au.updatePassword(user, nw);
        f.reset(); $$("[data-r]", box).forEach((li) => li.classList.remove("ok"));
        msg(box, "Password updated. Use your new password the next time you sign in.", "ok");
      } catch (err) { console.warn("Password change failed:", err?.code); msg(box, authMessage(err), "err"); }
      btn.disabled = false; btn.textContent = "Update password";
    });
  } };
  views["account.security"] = { title: "Security & Sessions", async render(box) {
    const a = window.netChatAuthUser;
    box.innerHTML = `<div class="ss-card"><h4 class="ss-h">This device</h4>
      <div class="ss-row"><span><b>${esc(deviceInfo())}</b><small>Signed in ${a?.metadata?.lastSignInTime ? esc(new Date(a.metadata.lastSignInTime).toLocaleString()) : "—"}</small></span><em class="ss-badge ok">Current</em></div>
      <div class="ss-row"><span><b>Email verification</b></span><em class="ss-badge ${a?.emailVerified ? "ok" : "warn"}">${a?.emailVerified ? "Verified" : "Not verified"}</em></div></div>
      <div class="ss-card"><h4 class="ss-h">Sessions on other devices</h4>
        <p class="ss-note">NetChat can't list other devices' sessions (Firebase doesn't expose them to the app), but you can end all of them. Signing out everywhere revokes every sign-in, including this one. Other devices lose access within about an hour at most.</p>
        ${msgEl}
        <div class="ss-actions"><button class="ss-btn ghost" id="ssOut">${icon("logout")} Sign out of this device</button><button class="ss-btn danger" id="ssOutAll">${icon("devices")} Sign out everywhere</button></div></div>`;
    $("#ssOut", box).onclick = () => $("#logoutBtn")?.click();
    $("#ssOutAll", box).onclick = async () => {
      if (!await confirmDialog({ title: "Sign out everywhere?", body: "Every device signed in to your account, including this one, will be signed out.", confirmText: "Sign out everywhere", danger: true })) return;
      try {
        const fn = await FN(); const call = fn.httpsCallable(fn.getFunctions(window.netChatFirebaseApp, "us-central1"), "signOutEverywhere");
        await call({});
        msg(box, "All sessions were revoked. Signing you out…", "ok"); await sleep(900);
        $("#logoutConfirm")?.click();
      } catch (err) { console.warn(err); msg(box, err?.code === "functions/not-found" || err?.code === "functions/unavailable" ? "This needs the NetChat Cloud Functions to be deployed (see DEPLOYMENT.md)." : "Could not sign out other devices. Try again.", "err"); }
    };
  } };

  /* ============================================================
     3. PRIVACY — saved to Firestore, enforced by the app and by Firestore rules (group invitations)
     ============================================================ */
  async function savePrivacy(key, val) {
    try {
      const f = await FS();
      await f.updateDoc(f.doc(db(), "user", me()), { [`privacy.${key}`]: val });
      const d = window.netChatUserData || {}; window.netChatUserData = { ...d, privacy: { ...(d.privacy || {}), [key]: val } };
      if (key === "typing" && val === false) window.netChatStopTyping?.();
      return true;
    } catch (e) { console.error("Privacy save failed:", e); return false; }
  }
  views["privacy.home"] = { title: "Privacy", async render(box) {
    const u = await userDoc(), p = u.privacy || {};
    const norm = (v) => (v === "My Contacts" ? "Contacts" : v) || "Everyone";
    const AUD = ["Everyone", "Contacts", "Nobody"];
    box.innerHTML = hero("lock", "Privacy", "Choose who can see what. Changes save instantly and apply to everyone.") +
      `<div class="ss-card ss-list">
        ${choice("lastSeen", "Last seen & online", "Who can see when you were last active", AUD, norm(p.lastSeen))}
        ${choice("pfp", "Profile photo", "Who can see your photo", AUD, norm(p.pfp))}
        ${choice("grpInv", "Group invitations", "Who can add you to groups. Enforced by the server — others cannot bypass it.", AUD, norm(p.grpInv))}
      </div>
      <div class="ss-card ss-list">
        ${sw("readReceipts", "Read receipts", "Blue ticks appear when messages are read. If off, you don't send read receipts and don't see theirs.", p.readReceipts !== false)}
        ${sw("typing", "Typing indicators", "Let people see when you're typing. If off, your typing is never broadcast.", p.typing !== false)}
      </div>` + navCard([["privacy.blocked", "block", "Blocked users", "Manage people you've blocked"]]) +
      `<p class="ss-note">“Contacts” means people you've added as contacts who have also accepted you.</p>`;
    bindGo(box);
    bindPrefs(box, { onChange: (k, v) => savePrivacy(k, v) });
  } };
  views["privacy.blocked"] = { title: "Blocked Users", async render(box) {
    const f = await FS();
    async function load() {
      const snap = await f.getDocs(f.collection(db(), "user", me(), "blockedUsers"));
      const items = await Promise.all(snap.docs.map(async (d) => {
        const prof = await window.netChatGetSenderProfile?.(d.id).catch(() => null);
        return { id: d.id, ...d.data(), ...(prof || {}) };
      }));
      box.innerHTML = hero("block", "Blocked users", "Blocked people can't message you, and you can't message them.") +
        `<form class="ss-card ss-inline" id="ssBlockForm"><input name="id" placeholder="Block by NetChat ID (NC-XXXXXXXX)" maxlength="30" autocomplete="off"><button class="ss-btn primary" type="submit">Block</button></form>${msgEl}` +
        (items.length ? `<div class="ss-card ss-list">${items.map((b) => `<div class="ss-row"><span class="ss-av">${avatarOf(b)}</span><span><b>${esc(b.userFullname || "NetChat User")}</b><small>Blocked ${b.blockedAt?.toDate ? esc(b.blockedAt.toDate().toLocaleDateString()) : ""}</small></span><button class="ss-btn small ghost" data-unblock="${esc(b.id)}">Unblock</button></div>`).join("")}</div>` : emptyState("check_circle", "No blocked users", "People you block will appear here."));
      $$("[data-unblock]", box).forEach((btn) => btn.addEventListener("click", async () => {
        btn.disabled = true;
        try { await f.deleteDoc(f.doc(db(), "user", me(), "blockedUsers", btn.dataset.unblock)); toast("Unblocked"); load(); }
        catch (e) { console.error(e); toast("Could not unblock"); btn.disabled = false; }
      }));
      $("#ssBlockForm", box).addEventListener("submit", async (e) => {
        e.preventDefault(); const id = e.currentTarget.elements.id.value.trim().toUpperCase(); if (!id) return;
        try {
          const r = await f.getDocs(f.query(f.collection(db(), "user"), f.where("netChatID", "==", id), f.limit(1)));
          if (r.empty) return msg(box, "No user found with that NetChat ID.", "err");
          const t = r.docs[0]; if (t.id === me()) return msg(box, "You can't block yourself.", "err");
          await f.setDoc(f.doc(db(), "user", me(), "blockedUsers", t.id), { uid: t.id, userFullname: t.data().userFullname || "NetChat User", profileImage: t.data().profileImage || "", blockedAt: f.serverTimestamp() });
          toast("Blocked"); load();
        } catch (err) { console.error(err); msg(box, "Could not block this user.", "err"); }
      });
    }
    await load();
  } };

  /* ============================================================
     4. CHATS — settings, wallpaper, archive, starred, export
     ============================================================ */
  async function openChatById(chatId) {
    const f = await FS();
    const snap = await f.getDoc(f.doc(db(), "chats", chatId));
    if (!snap.exists()) throw new Error("This conversation no longer exists.");
    const c = snap.data(); const group = c.isGroup === true || c.type === "group";
    let target;
    if (group) target = { ...c, uid: chatId, userFullname: c.groupName || "Group", profileImage: c.groupImage || "", isGroup: true };
    else {
      const other = (c.participants || []).find((x) => x !== me());
      const prof = (await window.netChatGetSenderProfile?.(other).catch(() => null)) || {};
      target = { ...prof, uid: other, isGroup: false };
    }
    $("#chatsNavBtn")?.click(); $("#setBack")?.click();
    await window.netChatOpenConversation(target, chatId, { focus: true });
  }
  async function chatTitle(c, id) {
    if (c.isGroup === true || c.type === "group") return { title: c.groupName || "Group", photo: c.groupImage || "", group: true };
    const other = (c.participants || []).find((x) => x !== me());
    const p = (await window.netChatGetSenderProfile?.(other).catch(() => null)) || {};
    return { title: p.userFullname || "NetChat User", photo: p.profileImage || "", group: false };
  }

  views["chats.home"] = { title: "Chats", async render(box) {
    box.innerHTML = hero("chat_bubble", "Chats", "Preferences, wallpaper and your chat data.") + navCard([
      ["chats.settings", "tune", "Chat Settings", "Enter key, message ticks"],
      ["chats.wallpaper", "wallpaper", "Chat Wallpaper", "Pick a background for your chats"],
      ["chats.archived", "archive", "Archived Chats", "Chats hidden from your main list"],
      ["chats.starred", "star", "Starred Messages", "Messages you saved"],
      ["chats.export", "cloud_upload", "Export Chat Data", "Download your chats as JSON"]
    ]);
    bindGo(box);
  } };
  views["chats.settings"] = { title: "Chat Settings", async render(box) {
    box.innerHTML = hero("tune", "Chat Settings", "These apply across all your chats and sync to your account.") +
      `<div class="ss-card ss-list">
        ${sw("enterSend", "Enter key sends message", "Off: Enter adds a new line (Shift+Enter always does). Use the send button to send.", prefs.get("enterSend"))}
        ${sw("showTicks", "Show message ticks", "Show sent / delivered / read ticks on your messages", prefs.get("showTicks"))}
      </div>
      <p class="ss-note">Disappearing messages, muting, pinning and chat themes are set inside each chat (⋮ menu), because they belong to that conversation.</p>`;
    bindPrefs(box);
  } };
  views["chats.wallpaper"] = { title: "Chat Wallpaper", async render(box) {
    let pick = prefs.get("wallpaper") || "";
    const saved = pick;
    const sample = () => `<div class="ss-wall-prev" style="background:${wallpaperCss(pick) || "#0b0f17"}"><div class="b in">Hey! Is the wallpaper working?</div><div class="b out">Looks great ✨</div></div>`;
    box.innerHTML = hero("wallpaper", "Chat Wallpaper", "Applies to every chat that doesn't have its own chat theme.") +
      `<div class="ss-card" id="ssWallPrev">${sample()}</div>
       <div class="ss-grid">${WALLPAPERS.map((w) => `<button class="ss-tile ${w.id === pick ? "on" : ""}" data-w="${w.id}" style="background:${w.css || "#0b0f17"}"><span>${esc(w.name)}</span></button>`).join("")}</div>
       <div class="ss-actions"><button class="ss-btn ghost" id="ssWallReset" disabled>Reset</button><button class="ss-btn primary" id="ssWallApply" disabled>Apply wallpaper</button></div>`;
    const update = () => { $("#ssWallPrev", box).innerHTML = sample(); $$(".ss-tile", box).forEach((t) => t.classList.toggle("on", t.dataset.w === pick)); $("#ssWallApply", box).disabled = pick === saved; $("#ssWallReset", box).disabled = pick === saved; };
    $$(".ss-tile", box).forEach((t) => t.addEventListener("click", () => { pick = t.dataset.w; update(); }));
    $("#ssWallReset", box).onclick = () => { pick = saved; update(); };
    $("#ssWallApply", box).onclick = async () => { const ok = await prefs.set("wallpaper", pick); toast(ok ? "Wallpaper applied" : "Wallpaper applied on this device (couldn't sync)"); toHome(); };
  } };

  /* ---- archived chats: live list; open, send and receive keep working ---- */
  views["chats.archived"] = { title: "Archived Chats", async render(box) {
    const f = await FS();
    box.innerHTML = hero("archive", "Archived chats", "Archived chats stay fully usable. New messages never un-archive them, and unread counts are kept.") + `<div id="ssArch"></div>`;
    const host = $("#ssArch", box);
    let archived = new Map(), chats = new Map();
    const draw = async () => {
      const list = [...archived.entries()].filter(([id, a]) => !a.deletedAt && !a.deletedForMe && chats.has(id));
      if (!list.length) { host.innerHTML = emptyState("inventory_2", "No archived chats", "Archive a chat from the chat list and it will show up here."); return; }
      const cards = await Promise.all(list.map(async ([id]) => {
        const c = chats.get(id), t = await chatTitle(c, id), unread = Number(c.unreadCount?.[me()] || 0);
        return { id, c, t, unread, at: c.lastMessageAt?.toMillis?.() || 0 };
      }));
      cards.sort((a, b) => b.at - a.at);
      host.innerHTML = `<div class="ss-card ss-list">${cards.map(({ id, c, t, unread }) => `<div class="ss-row ss-chat"><span class="ss-av">${t.photo ? `<img src="${esc(t.photo)}" alt="">` : icon(t.group ? "groups" : "person")}</span>
        <span><b>${esc(t.title)}</b><small>${esc(c.lastMessage || "No messages yet")}</small></span>
        ${unread ? `<em class="ss-badge count">${unread > 99 ? "99+" : unread}</em>` : ""}
        <button class="ss-btn small primary" data-open="${esc(id)}">Open</button><button class="ss-btn small ghost" data-restore="${esc(id)}">Restore</button></div>`).join("")}</div>${msgEl}`;
      $$("[data-open]", host).forEach((b) => b.addEventListener("click", async () => { b.disabled = true; try { await openChatById(b.dataset.open); } catch (e) { msg(host, e.message || "Could not open this chat.", "err"); b.disabled = false; } }));
      $$("[data-restore]", host).forEach((b) => b.addEventListener("click", async () => {
        b.disabled = true;
        try { await f.deleteDoc(f.doc(db(), "user", me(), "archivedChats", b.dataset.restore)); toast("Chat restored to your main list"); }
        catch (e) { console.error(e); msg(host, "Could not restore this chat.", "err"); b.disabled = false; }
      }));
    };
    host.innerHTML = `<div class="ss-skel"></div><div class="ss-skel short"></div>`;
    const u1 = f.onSnapshot(f.collection(db(), "user", me(), "archivedChats"), (s) => { archived = new Map(s.docs.map((d) => [d.id, d.data()])); draw(); }, (e) => { host.innerHTML = errorState("Could not load archived chats", e.code); });
    const u2 = f.onSnapshot(f.query(f.collection(db(), "chats"), f.where("participants", "array-contains", me())), (s) => { chats = new Map(s.docs.map((d) => [d.id, d.data()])); draw(); }, () => {});
    onLeave(() => { u1(); u2(); });
  } };

  /* ---- starred messages ---- */
  const stripPreview = (m) => m.deleted ? "This message was deleted" : (m.text || (m.media?.length ? `📎 ${m.media.length} attachment${m.media.length > 1 ? "s" : ""}` : m.type === "poll" ? "📊 Poll" : "Message"));
  async function renderStarred(box) {
    const f = await FS();
    box.innerHTML = hero("star", "Starred messages", "Messages you starred, across all chats.") + `<div id="ssStar"><div class="ss-skel"></div></div>`;
    const host = $("#ssStar", box); const byChat = new Map(); const meta = new Map();
    const draw = async () => {
      const items = [];
      for (const [chatId, msgs] of byChat) for (const m of msgs) items.push({ chatId, ...m });
      if (!items.length) { host.innerHTML = emptyState("star_border", "No starred messages", "Long-press or open the menu on a message and choose Star to save it here."); return; }
      for (const id of new Set(items.map((i) => i.chatId))) if (!meta.has(id)) { const c = (await f.getDoc(f.doc(db(), "chats", id)).catch(() => null))?.data(); meta.set(id, c ? await chatTitle(c, id) : { title: "Conversation" }); }
      items.sort((a, b) => (b.ts || 0) - (a.ts || 0));
      host.innerHTML = `<div class="ss-card ss-list">${items.map((i) => `<div class="ss-row col ss-star"><div class="ss-star-top"><b>${esc(meta.get(i.chatId)?.title || "Conversation")}</b><small>${i.ts ? esc(new Date(i.ts).toLocaleString()) : ""}</small></div>
        <p>${esc(stripPreview(i.data))}</p><div class="ss-actions left"><button class="ss-btn small ghost" data-open="${esc(i.chatId)}">${icon("open_in_new")} Open conversation</button><button class="ss-btn small danger-ghost" data-unstar="${esc(i.chatId)}|${esc(i.id)}">${icon("star")} Unstar</button></div></div>`).join("")}</div>`;
      $$("[data-open]", host).forEach((b) => b.addEventListener("click", () => openChatById(b.dataset.open).catch((e) => toast(e.message || "Could not open"))));
      $$("[data-unstar]", host).forEach((b) => b.addEventListener("click", async () => {
        const [cid, mid] = b.dataset.unstar.split("|"); b.disabled = true;
        try { await f.updateDoc(f.doc(db(), "chats", cid, "messages", mid), { [`stars.${me()}`]: f.deleteField() }); toast("Removed from starred"); }
        catch (e) { console.error(e); toast("Could not unstar"); b.disabled = false; }
      }));
    };
    const chatsSnap = await f.getDocs(f.query(f.collection(db(), "chats"), f.where("participants", "array-contains", me())));
    if (chatsSnap.empty) { host.innerHTML = emptyState("star_border", "No starred messages", ""); return; }
    chatsSnap.docs.forEach((cd) => {
      const un = f.onSnapshot(f.query(f.collection(db(), "chats", cd.id, "messages"), f.where(`stars.${me()}`, "==", true)), (s) => {
        byChat.set(cd.id, s.docs.map((d) => ({ id: d.id, data: d.data(), ts: d.data().timestamp?.toMillis?.() || 0 })));
        draw();
      }, () => {});
      onLeave(un);
    });
    byChat.size || draw();
  }
  views["chats.starred"] = { title: "Starred Messages", render: renderStarred };
  views["starred.home"] = views["chats.starred"];

  /* ---- export ---- */
  views["chats.export"] = { title: "Export Chat Data", async render(box) {
    box.innerHTML = hero("cloud_upload", "Export chat data", "Download your conversations as a JSON file.") +
      `<div class="ss-card"><div class="ss-list">${sw("incMedia", "Include attachment details", "File names, types and sizes (not the files themselves)", true)}${sw("incSystem", "Include system notices", "e.g. “disappearing messages turned on”", false)}</div>
      <p class="ss-note">The export contains your profile basics and, for each chat, the participants' display names and NetChat IDs plus the messages you can see. It never includes anyone's email, phone number or password. Messages you deleted for yourself are left out.</p>
      <div class="ss-bar" id="ssExpBar" hidden><i></i></div>${msgEl}
      <div class="ss-actions"><button class="ss-btn primary" id="ssExport">${icon("download")} Export my chats</button></div></div>`;
    $("#ssExport", box).onclick = async () => {
      const btn = $("#ssExport", box); btn.disabled = true; const bar = $("#ssExpBar", box); bar.hidden = false;
      const incMedia = $('[data-sw="incMedia"]', box).checked, incSystem = $('[data-sw="incSystem"]', box).checked;
      try {
        const f = await FS(); const u = await userDoc();
        const chatsSnap = await f.getDocs(f.query(f.collection(db(), "chats"), f.where("participants", "array-contains", me())));
        const out = { app: "NetChat", appVersion: APP_VERSION, exportedAt: new Date().toISOString(), profile: { name: u.userFullname || "", netChatID: u.netChatID || "", about: u.about || "", signature: u.signature || "" }, chats: [] };
        const names = new Map([[me(), { name: u.userFullname || "Me", netChatID: u.netChatID || "" }]]);
        const nameOf = async (uid) => { if (!names.has(uid)) { const p = (await window.netChatGetSenderProfile?.(uid).catch(() => null)) || {}; names.set(uid, { name: p.userFullname || "NetChat User", netChatID: p.netChatID || "" }); } return names.get(uid); };
        let i = 0;
        for (const cd of chatsSnap.docs) {
          const c = cd.data(); if (c.groupDeleted) continue;
          const parts = await Promise.all((c.participants || []).map(async (uid) => ({ uid: uid === me() ? "me" : uid, ...(await nameOf(uid)) })));
          let msgs = [];
          try {
            const ms = await f.getDocs(f.query(f.collection(db(), "chats", cd.id, "messages"), f.orderBy("timestamp", "asc")));
            msgs = ms.docs.map((d) => ({ id: d.id, ...d.data() })).filter((m) => !(m.hiddenFor || []).includes(me()) && (incSystem || m.type !== "system")).map((m) => ({
              id: m.id, from: m.senderId === me() ? "me" : m.senderId, sentAt: m.timestamp?.toDate?.().toISOString() || null, type: m.type || "text",
              text: m.deleted ? null : (m.text || ""), deleted: m.deleted === true, edited: m.edited === true, starred: m.stars?.[me()] === true,
              status: m.senderId === me() ? m.status || null : undefined, expiresAt: m.expiresAt?.toDate?.().toISOString() || undefined,
              poll: m.type === "poll" ? { question: m.poll?.question, options: (m.poll?.options || []).map((o) => o.text), multiple: !!m.poll?.multiple } : undefined,
              attachments: incMedia && m.media?.length ? m.media.map((a) => ({ kind: a.resourceType, fileName: a.fileName || null, bytes: a.bytes || null, format: a.format || null })) : undefined
            }));
          } catch (e) { console.warn("export: could not read", cd.id, e.code); }
          out.chats.push({ id: cd.id, type: c.isGroup || c.type === "group" ? "group" : "private", name: c.groupName || undefined, participants: parts, archived: false, messageCount: msgs.length, messages: msgs });
          $("i", bar).style.width = Math.round(++i / chatsSnap.size * 100) + "%";
        }
        const arch = await f.getDocs(f.collection(db(), "user", me(), "archivedChats")).catch(() => ({ docs: [] }));
        const archIds = new Set(arch.docs.filter((d) => !d.data().deletedAt).map((d) => d.id)); out.chats.forEach((c) => { c.archived = archIds.has(c.id); });
        const blob = new Blob([JSON.stringify(out, null, 2)], { type: "application/json" });
        const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `netchat-export-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
        msg(box, `Exported ${out.chats.length} chat${out.chats.length === 1 ? "" : "s"} and ${out.chats.reduce((n, c) => n + c.messageCount, 0)} messages.`, "ok");
      } catch (e) { console.error(e); msg(box, "Export failed. Check your connection and try again.", "err"); }
      btn.disabled = false; bar.hidden = true;
    };
  } };

  /* ============================================================
     5. NOTIFICATIONS
     ============================================================ */
  let beepCtx;
  function testBeep(kind) {
    try {
      beepCtx ||= new (window.AudioContext || window.webkitAudioContext)(); beepCtx.resume?.();
      const o = beepCtx.createOscillator(), g = beepCtx.createGain(), hz = { sent: 620, received: 820, typing: 460, call: 740 }[kind] || 600;
      o.type = kind === "call" ? "sine" : "triangle"; o.frequency.value = hz;
      g.gain.setValueAtTime(0.0001, beepCtx.currentTime); g.gain.exponentialRampToValueAtTime(0.08, beepCtx.currentTime + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, beepCtx.currentTime + 0.3);
      o.connect(g).connect(beepCtx.destination); o.start(); o.stop(beepCtx.currentTime + 0.32);
    } catch { toast("Sound isn't available in this browser"); }
  }
  views["notifications.home"] = { title: "Notifications", async render(box) {
    const sounds = { sent: true, received: true, typing: false, call: true, ...(prefs.get("sounds", {}) || {}) };
    const np = "Notification" in window ? Notification.permission : "unsupported";
    const permText = np === "granted" ? "Allowed on this device" : np === "denied" ? "Blocked — allow notifications for this site in your browser settings" : np === "unsupported" ? "Not supported by this browser" : "Not enabled yet";
    box.innerHTML = hero("notifications", "Notifications", "Control alerts, sounds and vibration. Saved to your account.") +
      `<div class="ss-card ss-list">
        ${sw("msgNotif", "Message notifications", "Alerts, sounds and vibration when messages arrive", prefs.get("msgNotif"))}
        ${sw("grpNotif", "Group message sounds", "Sound and vibration for group messages", prefs.get("grpNotif"))}
        ${sw("previews", "Show message previews", "Show the message text in system notifications", prefs.get("previews"))}
        <div class="ss-row"><span><b>System notifications</b><small>${esc(permText)}</small></span>${np === "default" ? `<button class="ss-btn small primary" id="ssAskNotif">Enable</button>` : ""}</div>
      </div>
      <div class="ss-card ss-list"><h4 class="ss-h">Message sound cues</h4>
        ${["sent:Sent messages", "received:Received messages", "typing:Typing events", "call:Calls"].map((x) => { const [k, l] = x.split(":"); return `<div class="ss-row"><label class="ss-switch-row inline"><span><b>${l}</b></span><span class="ss-switch"><input type="checkbox" data-snd="${k}" ${sounds[k] ? "checked" : ""}><i></i></span></label><button class="ss-btn small ghost" data-test="${k}">Test</button></div>`; }).join("")}
      </div>
      <div class="ss-card ss-list">
        ${choice("vibrate", "Vibration", vibrationSupported() ? "Applied when a message arrives" : "", ["Default", "Long", "Off"], prefs.get("vibrate"))}
        ${vibrationSupported() ? `<div class="ss-row"><span><b>Try it</b></span><button class="ss-btn small ghost" id="ssVib">Vibrate now</button></div>` : `<div class="ss-row"><span class="ss-note inline">${icon("info")} This browser or device doesn't support vibration (iPhone/iPad and most desktops don't). The setting is saved but has no effect here.</span></div>`}
      </div>`;
    bindPrefs(box);
    $$("[data-snd]", box).forEach((i) => i.addEventListener("change", async () => {
      const cur = { sent: true, received: true, typing: false, call: true, ...(prefs.get("sounds", {}) || {}) }; cur[i.dataset.snd] = i.checked;
      const ok = await prefs.set("sounds", cur); toast(ok ? "Saved" : "Saved on this device only");
    }));
    $$("[data-test]", box).forEach((b) => b.addEventListener("click", () => testBeep(b.dataset.test)));
    $("#ssVib", box)?.addEventListener("click", () => { if (prefs.get("vibrate") === "Off") toast("Vibration is set to Off"); else vibrateNow(); });
    $("#ssAskNotif", box)?.addEventListener("click", async () => { try { await Notification.requestPermission(); } catch {} show("notifications.home", {}, false); });
  } };

  /* ============================================================
     6. APPEARANCE
     ============================================================ */
  views["appearance.home"] = { title: "Appearance", async render(box) {
    box.innerHTML = hero("palette", "Appearance", "Make NetChat yours. Settings are saved to your account.") + navCard([
      ["appearance.theme", "palette", "Theme", THEMES[prefs.get("theme")]?.name || "Midnight Neon"],
      ["appearance.chat", "format_color_fill", "Chat Appearance", "Bubbles, colours and wallpaper"],
      ["appearance.font", "format_size", "Font Size", prefs.get("fontSize")]
    ]);
    bindGo(box);
  } };
  views["appearance.theme"] = { title: "Theme", async render(box) {
    const cur = prefs.get("theme");
    box.innerHTML = `<div class="ss-themes">${Object.entries(THEMES).map(([id, t]) => `<button class="ss-theme ${id === cur ? "on" : ""}" data-theme="${id}" style="--tb:${t.bg};--ta:${t.accent}"><i></i><b>${esc(t.name)}</b><small>${esc(t.note)}</small></button>`).join("")}</div>`;
    $$("[data-theme]", box).forEach((b) => b.addEventListener("click", async () => {
      $$("[data-theme]", box).forEach((x) => x.classList.toggle("on", x === b));
      await prefs.setLocal("accent", THEMES[b.dataset.theme].accent); prefs.set("accent", THEMES[b.dataset.theme].accent);
      const ok = await prefs.set("theme", b.dataset.theme); toast(ok ? "Theme applied" : "Theme applied on this device");
    }));
  } };
  const SWATCHES_IN = ["", "#1e293b", "#2a2140", "#12302a", "#3a2418", "#1b2a3d"];
  const SWATCHES_OUT = ["", "#4338ca", "#0e7490", "#047857", "#b45309", "#be185d"];
  views["appearance.chat"] = { title: "Chat Appearance", async render(box) {
    const bubble = () => prefs.get("chatBubble");
    box.innerHTML = `<div class="ss-card"><div class="ss-wall-prev" id="ssChatPrev" style="background:${wallpaperCss(prefs.get("wallpaper")) || "#0b0f17"}"><div class="b in">Incoming message</div><div class="b out">Outgoing message ✓✓</div></div></div>
      <div class="ss-card ss-list">
        ${choice("chatBubble", "Message bubbles", "Shape of message bubbles", Object.values(BUBBLES), BUBBLES[bubble()] || "Rounded")}
        <div class="ss-row col"><span><b>Incoming bubbles</b></span><div class="ss-sw">${SWATCHES_IN.map((c) => `<button class="${(prefs.get("bubbleIn") || "") === c ? "on" : ""}" data-in="${c}" style="background:${c || "#1e293b"}" aria-label="${c || "Default"}">${c ? "" : "A"}</button>`).join("")}</div></div>
        <div class="ss-row col"><span><b>Outgoing bubbles</b></span><div class="ss-sw">${SWATCHES_OUT.map((c) => `<button class="${(prefs.get("bubbleOut") || "") === c ? "on" : ""}" data-out="${c}" style="background:${c || "#4338ca"}" aria-label="${c || "Default"}">${c ? "" : "A"}</button>`).join("")}</div></div>
        ${sw("showTicks", "Message ticks", "Show delivery and read ticks", prefs.get("showTicks"))}
      </div>` + navCard([["chats.wallpaper", "wallpaper", "Chat background", "Choose a wallpaper"]]) +
      `<p class="ss-note">Each chat can also have its own theme from the chat's ⋮ menu; that takes priority over these defaults.</p>`;
    bindGo(box);
    bindPrefs(box, { onChange: (k, v) => { if (k === "chatBubble") { const id = Object.keys(BUBBLES).find((x) => BUBBLES[x] === v) || "round"; return prefs.set("chatBubble", id); } return prefs.set(k, v); } });
    const pickColor = (attr, key) => $$(`[data-${attr}]`, box).forEach((b) => b.addEventListener("click", async () => { $$(`[data-${attr}]`, box).forEach((x) => x.classList.toggle("on", x === b)); await prefs.set(key, b.dataset[attr]); toast("Saved"); }));
    pickColor("in", "bubbleIn"); pickColor("out", "bubbleOut");
  } };
  views["appearance.font"] = { title: "Font Size", async render(box) {
    const cur = (prefs.get("fontSize") === "Compact" ? "Small" : prefs.get("fontSize"));
    box.innerHTML = `<div class="ss-card"><div class="ss-wall-prev font" style="background:#0b0f17"><div class="b in">How does this size look?</div><div class="b out">Great — easy to read.</div></div></div>
      <div class="ss-card ss-list">${Object.keys(FONT_PX).map((k) => `<button class="ss-opt ${k === cur ? "on" : ""}" data-font="${k}"><span><b style="font-size:${FONT_PX[k]}px">${k}</b><small>${FONT_PX[k]} px base size</small></span><i></i></button>`).join("")}</div>
      <p class="ss-note">The size applies to chats, the chat list, the composer and settings, and is remembered on your account.</p>`;
    $$("[data-font]", box).forEach((b) => b.addEventListener("click", async () => {
      $$("[data-font]", box).forEach((x) => x.classList.toggle("on", x === b));
      const ok = await prefs.set("fontSize", b.dataset.font); toast(ok ? `Font size: ${b.dataset.font}` : "Applied on this device");
    }));
  } };

  /* ============================================================
     7. STORAGE & DATA
     ============================================================ */
  const CATS = [
    { id: "image", label: "Photos", icon: "image", color: "var(--ss-c1)" },
    { id: "video", label: "Videos", icon: "videocam", color: "var(--ss-c2)" },
    { id: "audio", label: "Audio", icon: "graphic_eq", color: "var(--ss-c3)" },
    { id: "other", label: "Other files", icon: "draft", color: "var(--ss-c4)" }
  ];
  const catOf = (m) => (m.resourceType === "image" ? "image" : m.resourceType === "video" ? "video" : m.resourceType === "audio" ? "audio" : "other");
  const Storage = {
    items: null, scannedAt: 0,
    usedByMe() { return Number(prefs.get("storageUsedBytes", 0)) || 0; },
    quotaBytes() { return (Number(prefs.get("storageQuotaMB")) || 0) * 1048576; },
    /** Called by script.js before an upload. Returns an error message, or "" when the upload is allowed. */
    checkQuota(size) {
      const q = this.quotaBytes(); if (!q) return "";
      if (this.usedByMe() + (Number(size) || 0) > q) return `You've reached your attachment storage limit (${fmtBytes(q)}). Open Settings › Storage & Data and delete some of your attachments to free space, or raise the limit.`;
      return "";
    },
    noteUpload(bytes) { prefs.setLocal("storageUsedBytes", this.usedByMe() + (Number(bytes) || 0)); },
    /** Reads attachment metadata of every message in every chat you belong to. */
    async scan(onProgress) {
      const f = await FS();
      const chatsSnap = await f.getDocs(f.query(f.collection(db(), "chats"), f.where("participants", "array-contains", me())));
      const items = []; let done = 0; let partial = 0;
      for (const cd of chatsSnap.docs) {
        const c = cd.data(); if (c.groupDeleted) { done++; continue; }
        let docs = [];
        try { docs = (await f.getDocs(f.query(f.collection(db(), "chats", cd.id, "messages"), f.where("media", "!=", [])))).docs; }
        catch { try { docs = (await f.getDocs(f.collection(db(), "chats", cd.id, "messages"))).docs; } catch { partial++; } }
        for (const d of docs) {
          const m = d.data(); if (!Array.isArray(m.media) || (m.hiddenFor || []).includes(me())) continue;
          for (const a of m.media) {
            if (!a || a.uploadState === "uploading" || a.uploadState === "failed") continue;
            items.push({ chatId: cd.id, messageId: d.id, publicId: a.publicId || "", url: a.url || "", cat: catOf(a), bytes: Number(a.bytes) || 0, known: Number(a.bytes) > 0, name: a.fileName || "", mine: m.senderId === me(), ts: m.timestamp?.toMillis?.() || 0, chat: c.groupName || "", group: !!(c.isGroup || c.type === "group"), other: (c.participants || []).find((x) => x !== me()) });
          }
        }
        onProgress?.(++done / chatsSnap.size);
      }
      this.items = items; this.scannedAt = Date.now(); this.partial = partial;
      prefs.setLocal("storageUsedBytes", items.filter((i) => i.mine).reduce((n, i) => n + i.bytes, 0));
      return items;
    },
    summary(items = this.items || []) {
      const by = Object.fromEntries(CATS.map((c) => [c.id, { count: 0, bytes: 0, unknown: 0 }]));
      for (const i of items) { const b = by[i.cat]; b.count++; b.bytes += i.bytes; if (!i.known) b.unknown++; }
      return { by, count: items.length, bytes: items.reduce((n, i) => n + i.bytes, 0), unknown: items.filter((i) => !i.known).length, mineBytes: items.filter((i) => i.mine).reduce((n, i) => n + i.bytes, 0) };
    }
  };
  window.NXStorage = Storage;
  window.addEventListener("netchat:media-uploaded", (e) => Storage.noteUpload(e.detail?.bytes));

  views["storage.home"] = { title: "Storage & Data", async render(box) {
    box.innerHTML = hero("storage", "Storage & Data", "See what your attachments use and control downloads.") + navCard([
      ["storage.dashboard", "query_stats", "Calculate Media Usage", "Storage dashboard and media manager"],
      ["storage.autodl", "download", "Media Auto-Download", `Currently: ${prefs.get("autoDl")}`],
      ["storage.data", "data_saver_on", "Data Usage Mode", `Currently: ${prefs.get("dataMode")}`],
      ["storage.cache", "cleaning_services", "Clear Web Cache", "Free up app cache on this device"]
    ]);
    bindGo(box);
  } };
  views["storage.dashboard"] = { title: "Storage", async render(box) {
    box.innerHTML = `<div class="ss-card ss-center"><div class="ss-ring"><i></i></div><b>Calculating media usage…</b><p class="ss-note" id="ssScanPct">Reading attachment details</p></div>`;
    let items;
    try { items = await Storage.scan((p) => { const el = $("#ssScanPct"); if (el) el.textContent = `Scanning chats… ${Math.round(p * 100)}%`; }); }
    catch (e) { console.error(e); box.innerHTML = errorState("Couldn't calculate usage", "Check your connection and try again.") + `<div class="ss-actions"><button class="ss-btn primary" data-go="storage.dashboard">Try again</button></div>`; $("[data-go]", box).onclick = () => show("storage.dashboard", {}, false); return; }
    drawDashboard(box);
  } };
  function drawDashboard(box) {
    const S = Storage.summary(), total = S.bytes || 1, q = Storage.quotaBytes(), mine = S.mineBytes;
    const pct = q ? Math.min(100, Math.round(mine / q * 100)) : 0;
    const warn = q && mine >= q ? "full" : q && mine >= q * 0.8 ? "near" : "";
    box.innerHTML = `<div class="ss-card"><div class="ss-big"><b>${S.count}</b> attachment${S.count === 1 ? "" : "s"} · <b>${fmtBytes(S.bytes)}</b> known</div>
      ${S.unknown ? `<p class="ss-note">${S.unknown} attachment${S.unknown === 1 ? " has" : "s have"} no recorded size and ${S.unknown === 1 ? "isn't" : "aren't"} counted in the total.</p>` : ""}
      <div class="ss-meter" role="img" aria-label="Storage by type">${CATS.map((c) => `<i style="width:${S.bytes ? S.by[c.id].bytes / total * 100 : 0}%;background:${c.color}"></i>`).join("")}</div>
      <div class="ss-legend">${CATS.map((c) => `<span><i style="background:${c.color}"></i>${c.label} ${fmtBytes(S.by[c.id].bytes)}</span>`).join("")}</div>
      <p class="ss-note">This is the size of attachments in your chats. It is not your device's free space, which a web app can't see.</p></div>
      <div class="ss-card ss-list">${CATS.map((c) => `<button class="ss-nav" data-cat="${c.id}"><span class="ss-cat-ic" style="background:${c.color}">${icon(c.icon)}</span><span><b>${c.label}</b><small>${S.by[c.id].count} item${S.by[c.id].count === 1 ? "" : "s"} · ${fmtBytes(S.by[c.id].bytes)}</small></span>${icon("chevron_right")}</button>`).join("")}</div>
      <div class="ss-card"><h4 class="ss-h">Attachment limit</h4>
        <p class="ss-note">Optionally cap the total size of attachments <b>you</b> upload. New uploads are blocked once you reach it. You've uploaded <b>${fmtBytes(mine)}</b> (known sizes).</p>
        ${q ? `<div class="ss-bar ${warn}"><i style="width:${pct}%"></i></div><p class="ss-note ${warn}">${fmtBytes(mine)} of ${fmtBytes(q)} used (${pct}%)${warn === "full" ? " — limit reached. Delete some of your attachments below to free space." : warn === "near" ? " — you're close to your limit." : ""}</p>` : ""}
        <div class="ss-inline"><input id="ssQuota" type="number" min="0" max="102400" step="50" inputmode="numeric" placeholder="Limit in MB (0 = no limit)" value="${Math.round(q / 1048576) || ""}"><button class="ss-btn primary" id="ssQuotaSave">Save limit</button></div>${msgEl}</div>
      <div class="ss-actions"><button class="ss-btn ghost" id="ssRescan">${icon("refresh")} Recalculate</button></div>`;
    $$("[data-cat]", box).forEach((b) => b.addEventListener("click", () => show("storage.category", { cat: b.dataset.cat })));
    $("#ssRescan", box).onclick = () => show("storage.dashboard", {}, false);
    $("#ssQuotaSave", box).onclick = async () => {
      const v = Number($("#ssQuota", box).value || 0);
      if (!Number.isFinite(v) || v < 0 || v > 102400) return msg(box, "Enter a limit between 0 and 102,400 MB.", "err");
      await prefs.set("storageQuotaMB", Math.round(v)); toast(v ? "Limit saved" : "Limit removed"); drawDashboard(box);
    };
  }
  views["storage.category"] = { title: (p) => (CATS.find((c) => c.id === p.cat) || {}).label || "Media", async render(box, { cat }) {
    if (!Storage.items) await Storage.scan();
    const selected = new Set(); const key = (i) => `${i.chatId}|${i.messageId}|${i.publicId}`;
    const draw = () => {
      const list = (Storage.items || []).filter((i) => i.cat === cat).sort((a, b) => b.ts - a.ts);
      if (!list.length) { box.innerHTML = emptyState("folder_open", "Nothing here", "No attachments of this type were found."); return; }
      const deletable = list.filter((i) => i.mine && i.publicId);
      const selBytes = list.filter((i) => selected.has(key(i))).reduce((n, i) => n + i.bytes, 0);
      box.innerHTML = `<div class="ss-card ss-toolbar"><label class="ss-check"><input type="checkbox" id="ssAll" ${deletable.length && selected.size === deletable.length ? "checked" : ""} ${deletable.length ? "" : "disabled"}><span>Select all yours</span></label><span class="ss-note inline">${selected.size ? `${selected.size} selected · ${fmtBytes(selBytes)}` : `${list.length} item${list.length === 1 ? "" : "s"}`}</span>
        <button class="ss-btn small danger" id="ssDel" ${selected.size ? "" : "disabled"}>${icon("delete")} Delete</button></div>
        <p class="ss-note">You can delete attachments you sent. The message text stays; only the file is removed. Files others sent you can't be deleted by you.</p>
        <div class="${cat === "image" || cat === "video" ? "ss-media-grid" : "ss-card ss-list"}">${list.map((i) => {
          const k = key(i), can = i.mine && i.publicId;
          const thumb = cat === "image" ? `<img src="${esc(i.url)}" loading="lazy" alt="">` : cat === "video" ? `<video src="${esc(i.url)}#t=0.1" preload="metadata" muted></video>` : "";
          return cat === "image" || cat === "video"
            ? `<label class="ss-mi ${selected.has(k) ? "on" : ""} ${can ? "" : "locked"}">${thumb}<input type="checkbox" data-k="${esc(k)}" ${selected.has(k) ? "checked" : ""} ${can ? "" : "disabled"}><span class="sz">${i.known ? fmtBytes(i.bytes) : "?"}</span></label>`
            : `<label class="ss-row ss-file"><input type="checkbox" data-k="${esc(k)}" ${selected.has(k) ? "checked" : ""} ${can ? "" : "disabled"}><span><b>${esc(i.name || "Attachment")}</b><small>${i.known ? fmtBytes(i.bytes) : "Unknown size"} · ${i.mine ? "Sent by you" : "Received"}${i.ts ? " · " + esc(new Date(i.ts).toLocaleDateString()) : ""}</small></span></label>`;
        }).join("")}</div>${msgEl}`;
      $("#ssAll", box)?.addEventListener("change", (e) => { selected.clear(); if (e.target.checked) deletable.forEach((i) => selected.add(key(i))); draw(); });
      $$("[data-k]", box).forEach((c) => c.addEventListener("change", () => { c.checked ? selected.add(c.dataset.k) : selected.delete(c.dataset.k); draw(); }));
      $("#ssDel", box)?.addEventListener("click", async () => {
        const chosen = list.filter((i) => selected.has(key(i)));
        if (!await confirmDialog({ title: `Delete ${chosen.length} attachment${chosen.length === 1 ? "" : "s"}?`, body: `This permanently removes the file${chosen.length === 1 ? "" : "s"} (${fmtBytes(selBytes)}) for everyone in the chat. The messages themselves are kept. This can't be undone.`, confirmText: "Delete", danger: true })) return;
        const btn = $("#ssDel", box); btn.disabled = true; btn.textContent = "Deleting…";
        try {
          const fn = await FN(); const call = fn.httpsCallable(fn.getFunctions(window.netChatFirebaseApp, "us-central1"), "deleteAttachments");
          let freed = 0, okN = 0, failed = 0;
          for (let n = 0; n < chosen.length; n += 25) {
            const part = chosen.slice(n, n + 25);
            const { data } = await call({ items: part.map((i) => ({ chatId: i.chatId, messageId: i.messageId, publicId: i.publicId })) });
            for (const r of data.results || []) {
              if (r.ok) { okN++; freed += r.bytes || 0; Storage.items = Storage.items.filter((i) => !(i.chatId === r.chatId && i.messageId === r.messageId && i.publicId === r.publicId)); selected.delete(`${r.chatId}|${r.messageId}|${r.publicId}`); }
              else failed++;
            }
          }
          prefs.setLocal("storageUsedBytes", Storage.summary().mineBytes);
          draw();
          msg(box, failed ? `Deleted ${okN}; ${failed} could not be deleted and ${failed === 1 ? "was" : "were"} left unchanged. ${okN ? `Freed ${fmtBytes(freed)}.` : ""}` : `Deleted ${okN}. Freed ${fmtBytes(freed)}.`, failed ? "err" : "ok");
        } catch (e) {
          console.warn(e); draw();
          msg(box, e?.code === "functions/not-found" || e?.code === "functions/unavailable" || e?.code === "functions/internal" ? "Deleting files needs the NetChat Cloud Functions (with Cloudinary secrets) to be deployed. Nothing was deleted." : "Nothing was deleted. " + (e?.message || ""), "err");
        }
      });
    };
    draw();
  } };
  views["storage.autodl"] = { title: "Media Auto-Download", async render(box) {
    const t = net.type(); const known = t !== "unknown";
    box.innerHTML = hero("download", "Media auto-download", "Choose when photos and videos download by themselves in chats. Blocked media shows a “tap to download” button.") +
      `<div class="ss-card ss-list">${choice("autoDl", "When using mobile data", "", ["All", "Photos Only", "Wi-Fi Only", "Never"], prefs.get("autoDl"))}</div>
      <div class="ss-card"><p class="ss-note">${icon("wifi")} Detected connection: <b>${t === "wifi" ? "Wi-Fi / Ethernet" : t === "cellular" ? "Mobile data" : "Unknown"}</b>${known ? "" : ". This browser doesn't reveal the connection type, so “Wi-Fi Only” falls back to your browser's Data Saver flag and connection speed."}</p>
      <ul class="ss-help"><li><b>All</b> — always download</li><li><b>Photos Only</b> — photos always; videos only on Wi-Fi</li><li><b>Wi-Fi Only</b> — download only on Wi-Fi</li><li><b>Never</b> — always ask first</li></ul><p class="ss-note">Applies to newly displayed messages.</p></div>`;
    bindPrefs(box);
  } };
  views["storage.data"] = { title: "Data Usage Mode", async render(box) {
    box.innerHTML = hero("data_saver_on", "Data usage mode", "Use less data on slow or limited connections.") +
      `<div class="ss-card ss-list">${choice("dataMode", "Mode", "", ["Normal", "Data Saver"], prefs.get("dataMode"))}</div>
      <div class="ss-card"><b>Data Saver</b><ul class="ss-help"><li>Videos never download automatically</li><li>Photos load in a smaller, compressed size</li><li>Nothing downloads automatically on mobile data</li></ul>
      <p class="ss-note">${net.saveData() ? "Your browser's own Data Saver is also on." : "Your browser's own Data Saver is off."}</p></div>`;
    bindPrefs(box);
  } };
  views["storage.cache"] = { title: "Clear Web Cache", async render(box) {
    if (!("caches" in window)) { box.innerHTML = hero("cleaning_services", "Clear web cache", "") + emptyState("info", "Not supported", "This browser doesn't support Cache Storage, so there's nothing NetChat can clear."); return; }
    async function stats() { const names = await caches.keys(); let n = 0; for (const k of names) n += (await (await caches.open(k)).keys()).length; return { names, n }; }
    const s = await stats();
    box.innerHTML = hero("cleaning_services", "Clear web cache", "Removes cached app files stored by this browser. Your account, messages, settings and sign-in are not touched.") +
      `<div class="ss-card"><div class="ss-big"><b>${s.n}</b> cached entr${s.n === 1 ? "y" : "ies"} in <b>${s.names.length}</b> cache${s.names.length === 1 ? "" : "s"}</div>${msgEl}
      <div class="ss-actions"><button class="ss-btn primary" id="ssClear" ${s.n || s.names.length ? "" : "disabled"}>Clear cache</button></div>
      <p class="ss-note">NetChat re-downloads what it needs the next time you open it, so it may load slightly slower once.</p></div>`;
    $("#ssClear", box).onclick = async () => {
      const btn = $("#ssClear", box); btn.disabled = true;
      try {
        const before = await stats(); let removed = 0, cleared = 0;
        for (const k of before.names.filter((k) => !k.startsWith("netchat-shell-"))) { const c = await caches.open(k); const reqs = await c.keys(); for (const r of reqs) { if (await c.delete(r)) removed++; } if (await caches.delete(k)) cleared++; }
        msg(box, `Cleared ${removed} entr${removed === 1 ? "y" : "ies"} from ${cleared} cache${cleared === 1 ? "" : "s"}.`, "ok");
        $(".ss-big", box).innerHTML = `<b>0</b> cached entries in <b>0</b> caches`;
      } catch (e) { console.error(e); msg(box, "The cache could not be cleared completely. " + (e.message || ""), "err"); btn.disabled = false; }
    };
  } };

  /* ============================================================
     8. HELP & SUPPORT
     ============================================================ */
  const GUIDES = [
    ["Getting started", "rocket_launch", "Welcome to NetChat", "Verify your email, then add contacts (menu › Add contact, or share your NetChat ID from Settings › My Profile). Tap a contact to start chatting. Your NetChat ID is permanent; your name, about and signature can be changed any time in Settings › My Profile."],
    ["Sending messages", "send", "Send text, photos, files and voice", "Type in the composer and press Send (or Enter, if enabled in Settings › Chats › Chat Settings). Use the attachment buttons for photos, videos, audio and documents (images up to 10 MB, other files up to 25 MB). Press and hold a message to reply, react, edit, star or delete it."],
    ["Creating groups", "groups", "Create and manage a group", "Open the menu › New group, name it and choose contacts. Admins can add members, change the group info and set who can add others. People are only added if their Group invitations privacy setting allows you; anyone who doesn't accept your invitations is skipped and you're told."],
    ["Privacy settings", "lock", "Control who sees what", "Settings › Privacy lets you choose who can see your last seen and profile photo (Everyone, Contacts, Nobody), who can add you to groups, and turn read receipts and typing indicators on or off. Turning read receipts off means you also won't see when others have read your messages."],
    ["Account security", "shield", "Keep your account safe", "Use a strong, unique password (8+ characters with a letter and a number). Change it in Settings › Account › Change Password. If you lose a device, use Settings › Account › Security & Sessions › Sign out everywhere."],
    ["Notifications", "notifications", "Alerts, sounds and vibration", "Settings › Notifications controls message alerts, group sounds, sound cues for sending, receiving, typing and calls, and vibration. Vibration works only on devices and browsers that support it (mostly Android Chrome). System notifications need your browser's permission."],
    ["Storage management", "storage", "See and free up space", "Settings › Storage & Data shows attachment usage by type. You can delete attachments you sent (the message text stays), set an upload limit, choose what auto-downloads, switch on Data Saver and clear the web cache."],
    ["Archived chats", "archive", "Hide chats without losing them", "Archive a chat from the chat list. It moves to Settings › Chats › Archived Chats, and stays fully usable — you can open it, send and receive messages, and restore it any time. New messages never un-archive it."],
    ["Disappearing messages", "timer", "Messages that delete themselves", "Open a chat's ⋮ menu › Disappearing messages. New messages sent after you set a timer are deleted automatically from the server when the time is up, even if nobody has the app open. Earlier messages are not affected."],
    ["Polls", "poll", "Create polls and vote", "Attach › Poll. Choose single or multiple choice and an optional closing time. Each person can change or remove their own vote until the poll closes."],
    ["Troubleshooting", "build", "Something not working?", "Check your connection, then reload the app. If media won't load, check Settings › Storage & Data › Media Auto-Download and Data Usage Mode. Clear the web cache if the app looks out of date. If a problem persists, use Report a Problem."]
  ];
  views["help.home"] = { title: "Help & Support", async render(box) {
    box.innerHTML = hero("help", "Help & Support", "Guides, and a way to reach the NetChat team.") + navCard([
      ["help.center", "menu_book", "Help Center", "Searchable guides"],
      ["help.contact", "support_agent", "Contact NetChat Support", "Ask a question"],
      ["help.report", "flag", "Report a Problem", "Tell us what went wrong"]
    ]);
    bindGo(box);
  } };
  views["help.center"] = { title: "Help Center", async render(box) {
    box.innerHTML = `<div class="ss-card ss-search">${icon("search")}<input type="search" id="ssHelpQ" placeholder="Search help topics" autocomplete="off" aria-label="Search help topics"></div><div id="ssHelpList"></div>`;
    const list = $("#ssHelpList", box);
    const draw = (q = "") => {
      const needle = q.trim().toLowerCase();
      const hits = GUIDES.filter((g) => !needle || g.join(" ").toLowerCase().includes(needle));
      list.innerHTML = hits.length ? `<div class="ss-card ss-list">${hits.map((g, i) => `<details class="ss-faq" ${needle && hits.length < 4 ? "open" : ""}><summary>${icon(g[1])}<span><b>${esc(g[2])}</b><small>${esc(g[0])}</small></span>${icon("expand_more")}</summary><p>${esc(g[3])}</p></details>`).join("")}</div>` : emptyState("search_off", "No matching topics", "Try different words, or contact support.");
    };
    $("#ssHelpQ", box).addEventListener("input", (e) => draw(e.target.value)); draw();
  } };
  const CATEGORIES = [["account", "Account & sign-in"], ["messaging", "Messaging"], ["groups", "Groups"], ["privacy", "Privacy"], ["notifications", "Notifications"], ["storage", "Storage & media"], ["calls", "Calls"], ["polls", "Polls"], ["disappearing", "Disappearing messages"], ["other", "Something else"]];
  function supportForm(kind) {
    return { title: kind === "problem" ? "Report a Problem" : "Contact Support", async render(box) {
      const problem = kind === "problem";
      box.innerHTML = hero(problem ? "flag" : "support_agent", problem ? "Report a problem" : "Contact NetChat Support", problem ? "Describe what went wrong so we can fix it." : "Ask a question or tell us how we can help.") +
        `<form class="ss-card ss-form" novalidate>
          <label>Category<select name="category">${CATEGORIES.map(([v, l]) => `<option value="${v}">${esc(l)}</option>`).join("")}</select></label>
          <label>Subject<input name="subject" maxlength="120" placeholder="${problem ? "What went wrong?" : "What do you need help with?"}" required></label>
          <label>${problem ? "What happened? What did you expect?" : "Description"}<textarea name="description" rows="6" maxlength="4000" placeholder="${problem ? "Steps to reproduce, what you saw, what you expected…" : "Give us the details"}" required></textarea><small class="ss-count" id="ssDescCount">0/4000</small></label>
          <p class="ss-note">We attach your account email, app version (v${APP_VERSION}) and browser details so we can help. Don't include your password.</p>
          ${msgEl}<div class="ss-actions"><button class="ss-btn primary" type="submit">${problem ? "Submit report" : "Send request"}</button></div></form>`;
      const f = $("form", box);
      f.elements.description.addEventListener("input", () => { $("#ssDescCount", box).textContent = `${f.elements.description.value.length}/4000`; });
      f.addEventListener("submit", async (e) => {
        e.preventDefault();
        const subject = f.elements.subject.value.trim(), description = f.elements.description.value.trim();
        if (subject.length < 3) return msg(box, "Please enter a subject (at least 3 characters).", "err");
        if (description.length < 10) return msg(box, "Please describe the issue in at least 10 characters.", "err");
        const last = Number(sessionStorage.getItem("nx:lastSupport") || 0);
        if (Date.now() - last < 60000) return msg(box, "Please wait a minute before sending another message.", "err");
        const btn = $("button[type=submit]", f); btn.disabled = true; btn.textContent = "Sending…";
        try {
          const fs = await FS();
          const ref = await fs.addDoc(fs.collection(db(), "supportRequests"), { uid: me(), email: window.netChatAuthUser.email || "", kind, category: f.elements.category.value, subject, description, appVersion: APP_VERSION, userAgent: navigator.userAgent.slice(0, 300), status: "open", createdAt: fs.serverTimestamp() });
          try { sessionStorage.setItem("nx:lastSupport", String(Date.now())); } catch {}
          box.innerHTML = `<div class="ss-card ss-center">${icon("check_circle")}<h3>${problem ? "Report received" : "Request sent"}</h3><p class="ss-note">Thank you. Your reference is <code>${esc(ref.id)}</code>. We'll use your account email to reply.</p><div class="ss-actions"><button class="ss-btn primary" id="ssDoneHelp">Done</button></div></div>`;
          $("#ssDoneHelp", box).onclick = () => toHome();
        } catch (err) { console.error(err); msg(box, err?.code === "permission-denied" ? "Your support request could not be submitted right now. Please try again later." : "Your message couldn't be sent. Check your connection and try again.", "err"); btn.disabled = false; btn.textContent = problem ? "Submit report" : "Send request"; }
      });
    } };
  }
  views["help.contact"] = supportForm("support");
  views["help.report"] = supportForm("problem");

  /* ============================================================
     9. ABOUT
     ============================================================ */
  const OWNER = `<span class="ss-todo">[Owner to confirm]</span>`;
  views["about.home"] = { title: "About NetChat", async render(box) {
    box.innerHTML = `<div class="ss-about-hero"><div class="ss-logo">N</div><h2>NetChat</h2><p class="ss-ver">Version ${APP_VERSION}</p></div>
      <div class="ss-card"><p>NetChat is a modern messaging app for private chats, groups and communities — with photos, files, voice notes, polls, calls, statuses and an AI assistant (Vera), built to feel fast and personal.</p>
      <p class="ss-note">Our mission: make it easy and safe for people to stay connected, with privacy controls that are actually enforced. Messages are protected in transit and by access rules, but NetChat does not currently offer end-to-end encryption.</p></div>
      <div class="ss-card"><p><b>Support:</b> open Settings › Help &amp; Support to contact the team.</p><p class="ss-note">© ${new Date().getFullYear()} NetChat. All rights reserved.</p></div>` + navCard([
        ["about.version", "deployed_code", "Version & build", `v${APP_VERSION}`],
        ["about.terms", "gavel", "Terms of Service", "The rules for using NetChat"],
        ["about.privacy", "shield", "Privacy Policy", "How your data is handled"]
      ]);
    bindGo(box);
  } };
  views["about.version"] = { title: "Version", async render(box) {
    box.innerHTML = `<div class="ss-card ss-list"><div class="ss-row"><span><b>NetChat</b></span><span class="ss-val">v${APP_VERSION}</span></div><div class="ss-row"><span><b>Build date</b></span><span class="ss-val">${BUILD_DATE}</span></div><div class="ss-row"><span><b>Platform</b></span><span class="ss-val">${esc(deviceInfo())}</span></div></div>
      <p class="ss-note">The version number is defined once, in <code>settings-suite.js</code> (<code>APP_VERSION</code>), and shown everywhere in the app.</p>`;
  } };
  const legal = (title, updated, sections) => `<div class="ss-doc"><p class="ss-note">Last updated ${updated}</p>${sections.map(([h, p]) => `<h4>${h}</h4>${p.map((x) => `<p>${x}</p>`).join("")}`).join("")}</div>`;
  views["about.terms"] = { title: "Terms of Service", async render(box) {
    box.innerHTML = `<div class="ss-card">${legal("Terms", BUILD_DATE, [
      ["1. Using NetChat", ["By creating an account or using NetChat you agree to these terms. You must provide accurate registration details and verify your email address. NetChat is operated by " + OWNER + "."]],
      ["2. Your account", ["You are responsible for your password and for activity on your account. Tell us promptly if you think it has been accessed without permission. You may only use one account per person unless we agree otherwise."]],
      ["3. Acceptable use", ["Don't use NetChat to harass or threaten others, send spam or malware, share illegal content, impersonate people, or try to access other people's accounts or data. Don't attempt to bypass blocking, privacy or security controls."]],
      ["4. Your content", ["You keep ownership of what you send. You give NetChat the permission needed to store, transmit and display it to the people you send it to. You are responsible for having the right to share what you upload."]],
      ["5. Disappearing messages and deletion", ["Messages with a timer are hidden in the app once they expire and are removed from our database by an automatic Firestore time-to-live policy, which can take up to a day or more after expiry. Backups and copies that recipients made before expiry are outside our control."]],
      ["6. Enforcement", ["We may remove content or suspend accounts that break these terms or the law. " + OWNER + " — describe the appeals process."]],
      ["7. Service and liability", ["NetChat is provided “as is”. To the extent allowed by law we are not liable for indirect losses or for service interruptions. " + OWNER + " — governing law and jurisdiction."]],
      ["8. Changes and contact", ["We may update these terms and will show the new date here. Contact: use Help & Support in the app, or " + OWNER + " — a legal contact address."]]
    ])}</div><p class="ss-note">This page is a starting point written from how NetChat works. It is not legal advice; have it reviewed before publishing. Items marked <span class="ss-todo">[Owner to confirm]</span> need your input.</p>`;
  } };
  views["about.privacy"] = { title: "Privacy Policy", async render(box) {
    box.innerHTML = `<div class="ss-card">${legal("Privacy", BUILD_DATE, [
      ["Who we are", ["NetChat is operated by " + OWNER + ". Questions: use Help & Support in the app or " + OWNER + " — a privacy contact address."]],
      ["What we collect", ["<b>Account:</b> email address, name, NetChat ID, profile photo, about text and signature, and when you joined and last signed in (handled by Firebase Authentication).", "<b>Chats:</b> messages, reactions, stars, polls, attachments you send (file contents are stored with our media provider, Cloudinary; their details are stored with the message), contacts, groups, and block lists.", "<b>Activity:</b> online/last-seen status, typing status and read/delivered status (subject to your privacy settings), and call signalling data.", "<b>Settings:</b> your preferences (theme, notifications, storage and privacy choices).", "<b>Support:</b> the subject, description, category, app version, browser details and email you include when contacting us.", "<b>Vera AI:</b> if you use Vera, what you send to Vera (including attachments you choose) is processed by Google's Gemini service to produce a reply."]],
      ["How it's used", ["To deliver your messages and calls, show your profile to the people you choose, apply your privacy settings, keep the service secure, answer support requests and improve reliability. We don't sell your personal information " + OWNER + " — confirm this statement is true for your business."]],
      ["Who can see what", ["People you chat with can see your name, NetChat ID, about and signature. Your profile photo and last seen follow your Privacy settings (Everyone / Contacts / Nobody) and are applied by the app. Read receipts and typing indicators are only sent when enabled. Group invitations are enforced by our server rules according to your setting. Blocked people can't message you."]],
      ["Service providers", ["Google Firebase (authentication, database, hosting, functions), Cloudinary (media storage), Google Gemini (Vera), and " + OWNER + " — any hosting or analytics providers you use (e.g. Netlify, GitHub Pages)."]],
      ["Retention and deletion", ["Messages with a disappearing timer are hidden once they expire and are removed by an automatic Firestore time-to-live policy (this can take a day or more after expiry). You can delete attachments you sent from Settings › Storage & Data, and export your chat data from Settings › Chats. Other data is kept while your account exists. " + OWNER + " — retention periods, support-request retention and the process for deleting an account."]],
      ["Your choices", ["You can edit your profile, change privacy and notification settings, block people, export your chats and sign out of all devices from Settings."]],
      ["Children and location", [OWNER + " — minimum age, children's policy, and where data is stored/processed."]],
      ["Changes", ["We'll update the date above when this policy changes."]]
    ])}</div><p class="ss-note">Written from the data practices implemented in this app. It is not legal advice; items marked <span class="ss-todo">[Owner to confirm]</span> need your confirmation before you publish it.</p>`;
  } };

  /* ============================================================
     REGISTRATION with menu.js
     ============================================================ */
  for (const id of ["profile", "account", "privacy", "chats", "notifications", "appearance", "storage", "help", "about", "starred"]) window.NXSuite.pages[id] = true;
  window.NXSuite.open = openSection;
  // Used by Vera: every settings page by name, and a way to open one directly.
  window.NXSuite.listViews = () => Object.keys(views).filter((n) => n !== "storage.category" && n !== "starred.home" && typeof views[n].title === "string").map((n) => ({ name: n, title: views[n].title }));
  window.NXSuite.openView = (name) => { openSection(name.split(".")[0]); if (!name.endsWith(".home") && views[name]) { stack.length = 1; show(name, {}, true); } };
  window.NXSuite.deactivate = () => { window.NXSuite.active = false; runCleanup(); };
  window.NXSuite.toast = toast;

  /* Pull the account's saved preferences onto this device, then re-apply them. */
  (window.netChatUserReady || Promise.resolve({})).then((u) => {
    const s = u?.settings || {};
    for (const k of SYNC_KEYS) if (s[k] !== undefined) prefs.setLocal(k, s[k]);
    applyAll();
    if (Storage.quotaBytes() && !Storage.scannedAt) Storage.scan().catch(() => {});
  }).catch(() => {});
  document.addEventListener("DOMContentLoaded", () => { applyAll(); gateMedia(); });
})();
