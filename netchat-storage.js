/* NetChat — Advanced Storage Manager (Feature 7). Upgrades the EXISTING "Storage & Data" feature screen
 * (netchat-complete.js delegates renderers.storage / renderers.clearCache here); the Settings row is unchanged.
 *
 * What is measured, and where it lives — kept strictly separate on screen:
 *   • Cloudinary-hosted files  : sizes read from the attachment records (media.bytes) of your chats. NOT on this device.
 *   • Firestore metadata       : counted (conversations / messages scanned). Firestore does not report bytes to clients.
 *   • This device (browser)    : navigator.storage.estimate(), Cache Storage entries, localStorage — only what the browser reports.
 * Deleting an attachment removes its reference from the message you sent (the existing, rules-permitted operation).
 * The file itself stays on Cloudinary: deleting there needs an API secret, which must never be in browser code, and
 * Cloud Functions are unavailable on the Spark plan. The screen says so instead of pretending otherwise.
 */
import {
  doc, getDoc, getDocs, updateDoc, collection, query, where
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const me = () => window.netChatAuthUser?.uid;
const db = () => window.netChatDB;
const toMs = (v) => v?.toMillis ? v.toMillis() : v ? new Date(v).getTime() || 0 : 0;
const fmt = (b) => !b ? "0 B" : b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(2)} GB`;
const toast = (m) => window.netChatToast?.(m);
const KINDS = {
  image: { label: "Images", one: "image", ic: "photo_library", color: "#00f0ff" },
  video: { label: "Videos", one: "video", ic: "videocam", color: "#9d4edd" },
  voice: { label: "Voice messages", one: "voice message", ic: "mic", color: "#34d399" },
  audio: { label: "Audio files", one: "audio file", ic: "music_note", color: "#38bdf8" },
  doc: { label: "Documents", one: "document", ic: "description", color: "#fbbf24" }
};
const kindOf = (m) => {
  const t = m.resourceType, name = String(m.fileName || "");
  if (t === "image") return "image"; if (t === "video") return "video";
  if (t === "audio") return m.isVoice || /^voice[-_]/i.test(name) ? "voice" : "audio";
  return "doc";
};
const emptyKinds = () => Object.fromEntries(Object.keys(KINDS).map((k) => [k, { count: 0, bytes: 0 }]));

/* ---------- scan (cached for the session; "Rescan" forces a fresh read) ---------- */
let cache = null;
async function scan(onProgress, force) {
  if (cache && !force && Date.now() - cache.at < 10 * 60 * 1000) return cache;
  const uid = me(), items = [], chats = [], profiles = new Map();
  const cs = await getDocs(query(collection(db(), "chats"), where("participants", "array-contains", uid)));
  let done = 0, messages = 0, partial = 0;
  for (const c of cs.docs) {
    const cd = c.data(); done++; onProgress?.(done / cs.size);
    if (cd.groupDeleted) continue;
    const isGroup = cd.isGroup === true || cd.type === "group";
    let snap;
    try { snap = await getDocs(query(collection(db(), "chats", c.id, "messages"), where("media", "!=", []))); }
    catch (_) { try { snap = await getDocs(collection(db(), "chats", c.id, "messages")); } catch (e) { partial++; continue; } }
    const entry = { id: c.id, isGroup, name: cd.groupName || cd.name || "", photo: cd.groupImage || "", other: (cd.participants || []).find((u) => u !== uid) || "", by: emptyKinds(), bytes: 0, count: 0 };
    snap.docs.forEach((m) => {
      const d = m.data(); messages++;
      if (!Array.isArray(d.media) || (d.hiddenFor || []).includes(uid)) return;
      d.media.forEach((media, index) => {
        const url = media?.url || media?.secure_url; if (!url || media.uploadState === "uploading" || media.uploadState === "failed") return;
        const kind = kindOf(media), bytes = Number(media.bytes) || 0;
        items.push({ key: `${c.id}/${m.id}/${index}`, chatId: c.id, messageId: m.id, index, media, kind, bytes, known: bytes > 0, at: toMs(d.timestamp), mine: d.senderId === uid, name: media.fileName || KINDS[kind].one, url, publicId: media.publicId || "" });
        entry.by[kind].count++; entry.by[kind].bytes += bytes; entry.bytes += bytes; entry.count++;
      });
    });
    chats.push(entry);
  }
  // names / photos of 1:1 chats come from the other person's profile (live data, not copied)
  await Promise.all(chats.filter((c) => !c.isGroup && c.other).map(async (c) => {
    if (!profiles.has(c.other)) profiles.set(c.other, await getDoc(doc(db(), "user", c.other)).then((s) => (s.exists() ? s.data() : {})).catch(() => ({})));
    const p = profiles.get(c.other); c.name = p.userFullname || "NetChat user"; c.photo = p.profileImage || "";
  }));
  chats.forEach((c) => { if (!c.name) c.name = "Group chat"; });
  // duplicates: same Cloudinary asset forwarded/re-sent, or identical name + size
  const groups = new Map();
  items.forEach((i) => { const k = i.publicId ? `p:${i.publicId}` : i.known && i.media.fileName ? `n:${i.media.fileName}:${i.bytes}` : ""; if (k) (groups.get(k) || groups.set(k, []).get(k)).push(i); });
  items.forEach((i) => { i.dupGroup = ""; });
  [...groups.entries()].filter(([, g]) => g.length > 1).forEach(([k, g]) => g.forEach((i) => { i.dupGroup = k; }));
  cache = { at: Date.now(), items, chats, messages, partial, conversations: cs.size };
  return cache;
}

/* ---------- local device measurements (only what the browser reports) ---------- */
async function localStats() {
  const out = { usage: null, quota: null, details: null, persisted: null, cacheEntries: 0, cacheNames: 0, cacheBytes: 0, ls: 0 };
  try { const e = await navigator.storage?.estimate?.(); if (e) { out.usage = e.usage ?? null; out.quota = e.quota ?? null; out.details = e.usageDetails || null; } } catch (_) {}
  try { out.persisted = await navigator.storage?.persisted?.(); } catch (_) {}
  try { let n = 0; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); n += (k.length + (localStorage.getItem(k) || "").length) * 2; } out.ls = n; } catch (_) {}
  if ("caches" in window) {
    try { const names = await caches.keys(); out.cacheNames = names.length; for (const n of names) { const c = await caches.open(n); const reqs = await c.keys(); out.cacheEntries += reqs.length; } } catch (_) {}
  }
  return out;
}
async function cacheEntries(limit = 400) {
  const list = [];
  if (!("caches" in window)) return list;
  for (const n of await caches.keys()) {
    const c = await caches.open(n); const reqs = (await c.keys()).slice(0, limit);
    for (const r of reqs) {
      let bytes = 0, type = "";
      try { const res = await c.match(r); type = res?.headers.get("content-type") || ""; const len = Number(res?.headers.get("content-length")); bytes = len > 0 ? len : (await res.clone().blob()).size; } catch (_) {}
      const kind = type.startsWith("image/") ? "image" : type.startsWith("video/") ? "video" : type.startsWith("audio/") ? "audio" : /javascript|css|html|json/.test(type) ? "app" : "other";
      list.push({ key: `${n}|${r.url}`, cacheName: n, url: r.url, bytes, kind, type });
    }
  }
  return list;
}

/* ---------- the screen ---------- */
export async function renderStorage(body, h) {
  const uid = me(); if (!uid || !db()) throw new Error("Please sign in to use this feature.");
  const st = { view: "home", chat: "", filter: "all", sort: "size", sel: new Set(), page: 1, data: null, local: null, cacheList: null };
  const alive = () => body.isConnected;
  const confirm = (title, text, label, danger = true) => new Promise((resolve) => {
    const w = document.createElement("div"); w.className = "nxc-confirm";
    w.innerHTML = `<div class="nxc-confirm-card" role="alertdialog" aria-modal="true"><h3>${esc(title)}</h3><p>${text}</p><div class="nxc-row"><button class="nc-btn secondary" data-no>Cancel</button><button class="nc-btn ${danger ? "danger" : ""}" data-yes>${esc(label)}</button></div></div>`;
    body.appendChild(w); w.querySelector("[data-yes]").focus();
    w.addEventListener("click", (e) => { if (e.target.closest("[data-yes]")) { w.remove(); resolve(true); } else if (e.target === w || e.target.closest("[data-no]")) { w.remove(); resolve(false); } });
  });
  const loading = (t) => { body.innerHTML = `<div class="nc-loading">${icon("progress_activity")} <span id="ncxProg">${esc(t)}</span></div>`; };
  const av = (url, ic = "person") => `<span class="ncx-avatar">${url && /^https?:/.test(url) ? `<img src="${esc(url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : icon(ic)}</span>`;
  const bar = (by, total) => `<div class="nxc-meter" role="img" aria-label="Usage by type">${Object.keys(KINDS).map((k) => total && by[k].bytes ? `<i style="width:${(by[k].bytes / total * 100).toFixed(2)}%;background:${KINDS[k].color}"></i>` : "").join("")}</div>`;
  const legend = (by) => `<div class="ncx-legend">${Object.entries(KINDS).map(([k, v]) => `<span><i style="background:${v.color}"></i>${v.label} <b>${fmt(by[k].bytes)}</b></span>`).join("")}</div>`;

  async function load(force) {
    loading("Reading your attachment records…");
    try {
      st.data = await scan((p) => { const e = body.querySelector("#ncxProg"); if (e) e.textContent = `Reading your conversations… ${Math.round(p * 100)}%`; }, force);
      st.local = await localStats();
    } catch (e) {
      console.warn("storage scan failed", e);
      body.innerHTML = `<div class="nc-error">${icon("cloud_off")}<h3>Couldn’t read your storage</h3><p>${esc(navigator.onLine === false ? "You are offline." : e?.code === "permission-denied" ? "The database rejected the request. Make sure the latest firestore.rules are published." : e?.message || "Please try again.")}</p><button class="nc-btn" data-act="reload">Try again</button></div>`;
      return false;
    }
    return true;
  }
  const totals = () => { const by = emptyKinds(); st.data.items.forEach((i) => { by[i.kind].count++; by[i.kind].bytes += i.bytes; }); return { by, bytes: st.data.items.reduce((s, i) => s + i.bytes, 0), unknown: st.data.items.filter((i) => !i.known).length }; };
  const filtered = (list) => {
    let l = list;
    if (st.filter === "dup") l = l.filter((i) => i.dupGroup); else if (st.filter !== "all") l = l.filter((i) => i.kind === st.filter);
    return [...l].sort(st.sort === "size" ? (a, b) => b.bytes - a.bytes : st.sort === "old" ? (a, b) => a.at - b.at : (a, b) => b.at - a.at);
  };
  const filterBar = () => `<div class="ncx-chips" role="group" aria-label="Filter">${[["all", "All"], ...Object.entries(KINDS).map(([k, v]) => [k, v.label]), ["dup", "Duplicates"]].map(([k, l]) => `<button class="ncx-chip ${st.filter === k ? "on" : ""}" data-filter="${k}">${esc(l)}</button>`).join("")}</div>
    <div class="ncx-sortrow"><label>Sort <select data-sort><option value="size" ${st.sort === "size" ? "selected" : ""}>Largest first</option><option value="new" ${st.sort === "new" ? "selected" : ""}>Newest first</option><option value="old" ${st.sort === "old" ? "selected" : ""}>Oldest first</option></select></label></div>`;

  function thumb(i) {
    const isImg = i.kind === "image", isVid = i.kind === "video", mine = i.mine;
    const media = isImg ? `<img src="${esc(i.url)}" alt="" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'ncx-broken',textContent:'File unavailable'}))">` : isVid ? `<video src="${esc(i.url)}#t=0.1" preload="metadata" muted playsinline></video>` : `<span class="ncx-filetype">${icon(KINDS[i.kind].ic)}</span>`;
    return `<label class="ncx-media ${st.sel.has(i.key) ? "on" : ""} ${mine ? "" : "locked"}">${media}<div class="ncx-media-meta"><b>${esc(i.name)}</b><small>${i.known ? fmt(i.bytes) : "Unknown size"} · ${i.at ? new Date(i.at).toLocaleDateString() : ""}${mine ? "" : " · received"}${i.dupGroup ? " · duplicate" : ""}</small></div><input type="checkbox" data-key="${esc(i.key)}" ${st.sel.has(i.key) ? "checked" : ""} ${mine ? "" : "disabled"} aria-label="Select ${esc(i.name)}"></label>`;
  }
  function mediaList(list, backTo, title) {
    const f = filtered(list), page = f.slice(0, st.page * 40), mineN = f.filter((i) => i.mine).length, selBytes = list.filter((i) => st.sel.has(i.key)).reduce((s, i) => s + i.bytes, 0);
    return `<div class="ncx-toolbar"><button class="nc-btn secondary" data-view="${backTo}">${icon("arrow_back")} Back</button><span class="ncx-sel">${st.sel.size ? `${st.sel.size} selected · ${fmt(selBytes)}` : `${f.length} item${f.length === 1 ? "" : "s"}`}</span></div>
      <h4 class="nxc-h">${esc(title)}</h4>${filterBar()}
      ${f.length ? `<div class="ncx-medialist">${page.map(thumb).join("")}</div>${page.length < f.length ? `<div class="ncx-actions"><button class="nc-btn secondary" data-act="more">Show more (${f.length - page.length} left)</button></div>` : ""}` : `<div class="nc-empty">${icon("inbox")}<h3>Nothing here</h3><p>No matching attachments.</p></div>`}
      <div class="ncx-actions sticky"><button class="nc-btn secondary" data-act="selmine" ${mineN ? "" : "disabled"}>Select all mine</button>${st.filter === "dup" ? `<button class="nc-btn secondary" data-act="seldup">Select extra copies</button>` : ""}<button class="nc-btn danger" data-act="delete" ${st.sel.size ? "" : "disabled"}>${icon("delete")} Remove selected</button></div>
      <p class="ncx-hint">Only attachments <b>you sent</b> can be removed. Removing one takes the file out of that message for everyone in the chat; the conversation stays. The file itself remains on Cloudinary (see “About deleting”).</p>`;
  }

  function draw() {
    if (!alive()) return;
    const T = totals(), L = st.local, D = st.data;
    if (st.view === "home") {
      const dev = L.usage != null;
      body.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("pie_chart")}</div><div><h3>Storage Manager</h3><p>See what your chats store, where it lives, and free space safely.</p></div></div>
        <section class="ncx-section"><div class="ncx-section-head"><h4>${icon("cloud")} Cloud media (Cloudinary)</h4><span class="ncx-tag cloud">Not on this device</span></div>
          <div class="ncx-card-plain"><div class="ncx-big">${fmt(T.bytes)}<small>${D.items.length} attachment${D.items.length === 1 ? "" : "s"} in your chats</small></div>${bar(T.by, T.bytes)}${legend(T.by)}
          ${T.unknown ? `<p class="ncx-hint">${T.unknown} attachment${T.unknown === 1 ? " has" : "s have"} no recorded size and ${T.unknown === 1 ? "isn’t" : "aren’t"} counted.</p>` : ""}</div>
          <div class="nc-list">${Object.entries(KINDS).map(([k, v]) => `<button class="nc-list-card nxc-cat" data-open-kind="${k}"><div class="nc-avatar" style="color:${v.color}">${icon(v.ic)}</div><div class="nc-list-copy"><b>${v.label}</b><p>${T.by[k].count} item${T.by[k].count === 1 ? "" : "s"} · ${fmt(T.by[k].bytes)}</p></div>${icon("chevron_right")}</button>`).join("")}</div></section>
        <section class="ncx-section"><div class="ncx-section-head"><h4>${icon("smartphone")} This device (browser)</h4><span class="ncx-tag local">On this device</span></div>
          <div class="ncx-card-plain">${dev ? `<div class="ncx-big">${fmt(L.usage)}<small>used by NetChat in this browser${L.quota ? ` · ${fmt(L.quota)} available to it` : ""}</small></div>${L.quota ? `<div class="ncx-meter"><i style="width:${Math.min(100, L.usage / L.quota * 100).toFixed(2)}%"></i></div>` : ""}` : `<p class="ncx-hint">This browser does not report storage use.</p>`}
          ${row("Cache Storage", `${L.cacheEntries} entr${L.cacheEntries === 1 ? "y" : "ies"} in ${L.cacheNames} cache${L.cacheNames === 1 ? "" : "s"}`)}
          ${L.details ? Object.entries(L.details).map(([k, v]) => row(k === "indexedDB" ? "IndexedDB" : k === "serviceWorkerRegistrations" ? "Service worker" : k === "caches" ? "Cache bytes" : k, fmt(v))).join("") : ""}
          ${row("Saved settings & lists", fmt(L.ls))}</div>
          <div class="ncx-actions"><button class="nc-btn secondary" data-view="cache">${icon("cleaning_services")} Manage cache</button><button class="nc-btn secondary" data-view="local">${icon("folder_open")} Local files</button></div></section>
        <section class="ncx-section"><div class="ncx-section-head"><h4>${icon("database")} Firestore metadata</h4><span class="ncx-tag meta">Counted, not sized</span></div>
          <div class="ncx-card-plain">${row("Conversations scanned", D.conversations)}${row("Messages with attachments read", D.messages)}${D.partial ? row("Conversations that could not be read", D.partial) : ""}</div>
          <p class="ncx-hint">Firestore does not tell the app how many bytes its documents use, so only counts are shown — never an invented size.</p></section>
        <section class="ncx-section"><div class="nc-list">
          <button class="nc-list-card nxc-cat" data-view="chats"><div class="nc-avatar">${icon("forum")}</div><div class="nc-list-copy"><b>Storage by chat</b><p>${D.chats.filter((c) => c.count).length} conversation${D.chats.filter((c) => c.count).length === 1 ? "" : "s"} with media</p></div>${icon("chevron_right")}</button>
          <button class="nc-list-card nxc-cat" data-view="large"><div class="nc-avatar">${icon("sort")}</div><div class="nc-list-copy"><b>Large files & duplicates</b><p>Sort, filter and remove what you sent</p></div>${icon("chevron_right")}</button></div></section>
        <div class="ncx-actions"><button class="nc-btn secondary" data-act="rescan">${icon("refresh")} Recalculate</button><button class="nc-btn secondary" data-view="about">${icon("info")} About deleting</button></div>
        <p class="ncx-hint">Calculated ${new Date(D.at).toLocaleTimeString()} from your attachment records. Recalculating re-reads your chats, so it is cached for 10 minutes to save your free-plan read quota.</p>`;
    } else if (st.view === "chats") {
      const list = D.chats.filter((c) => c.count).sort((a, b) => b.bytes - a.bytes), page = list.slice(0, st.page * 20);
      body.innerHTML = `<div class="ncx-toolbar"><button class="nc-btn secondary" data-view="home">${icon("arrow_back")} Back</button></div><h4 class="nxc-h">Storage by chat</h4>
        ${list.length ? `<div class="nc-list">${page.map((c) => `<button class="nc-list-card ncx-card" data-open-chat="${esc(c.id)}">${av(c.photo, c.isGroup ? "groups" : "person")}<div class="nc-list-copy"><b>${esc(c.name)}</b><p>${fmt(c.bytes)} · ${c.by.image.count} image${c.by.image.count === 1 ? "" : "s"} · ${c.by.video.count} video${c.by.video.count === 1 ? "" : "s"} · ${c.by.voice.count} voice · ${c.by.doc.count} doc${c.by.doc.count === 1 ? "" : "s"}</p></div>${icon("chevron_right")}</button>`).join("")}</div>${page.length < list.length ? `<div class="ncx-actions"><button class="nc-btn secondary" data-act="more">Show more</button></div>` : ""}` : `<div class="nc-empty">${icon("inbox")}<h3>No media yet</h3><p>Photos, videos, voice messages and files you exchange will appear here.</p></div>`}`;
    } else if (st.view === "chat") {
      const c = D.chats.find((x) => x.id === st.chat); if (!c) { st.view = "chats"; return draw(); }
      body.innerHTML = `<div class="ncx-profile slim">${av(c.photo, c.isGroup ? "groups" : "person")}<h3>${esc(c.name)}</h3><p>${fmt(c.bytes)} total · ${c.count} attachment${c.count === 1 ? "" : "s"}</p></div>${bar(c.by, c.bytes)}${legend(c.by)}<div class="ncx-sep"></div>${mediaList(D.items.filter((i) => i.chatId === c.id), "chats", "Media in this chat")}`;
    } else if (st.view === "large" || st.view === "kind") {
      body.innerHTML = mediaList(D.items, "home", st.view === "kind" ? `${KINDS[st.filter]?.label || "Media"}` : "Large files & duplicates");
    } else if (st.view === "cache") drawCache();
    else if (st.view === "local") drawLocal();
    else if (st.view === "about") {
      body.innerHTML = `<div class="ncx-toolbar"><button class="nc-btn secondary" data-view="home">${icon("arrow_back")} Back</button></div><h4 class="nxc-h">About deleting media</h4>
        <div class="ncx-card-plain"><p><b>What “Remove” does.</b> It removes the attachment from the message you sent, for everyone in that chat. If the message had no text it becomes “This message was deleted”. No empty or broken image is left behind.</p>
        <p><b>What it can’t do.</b> The original file stays in NetChat’s Cloudinary storage. Deleting it needs a Cloudinary API secret, which must never be placed in a website, and server code (Cloud Functions) is not available on the free Firebase plan. The file is no longer linked from any message you removed it from, but it still counts against the Cloudinary account.</p>
        <p><b>Shared files.</b> You can only remove attachments you sent. Files others sent you can’t be touched. If the same file was sent in several messages, only the messages you pick are changed; the other messages keep working.</p>
        <p><b>Duplicates.</b> Items with the same Cloudinary file, or the same name and size, are flagged. “Select extra copies” keeps the newest copy and selects the rest — you still confirm before anything is removed.</p></div>`;
    }
  }

  /* ---- cache + local views ---- */
  async function drawCache() {
    const L = await localStats();
    body.innerHTML = `<div class="ncx-toolbar"><button class="nc-btn secondary" data-view="home">${icon("arrow_back")} Back</button></div><h4 class="nxc-h">Cache</h4>
      <div class="ncx-card-plain"><div class="ncx-big">${L.cacheEntries}<small>cached entr${L.cacheEntries === 1 ? "y" : "ies"} in ${L.cacheNames} cache${L.cacheNames === 1 ? "" : "s"}</small></div>
        <p class="ncx-hint">${"caches" in window ? "These are files the browser keeps so NetChat opens faster." : "This browser does not support Cache Storage, so there is nothing NetChat can clear."}</p></div>
      <div class="ncx-notice ok">${icon("verified_user")}<p><b>Will be cleared:</b> cached app files and cached media in Cache Storage.<br><b>Will NOT be touched:</b> your sign-in, account, conversations, messages, cloud media, contacts and settings.</p></div>
      <div class="ncx-actions"><button class="nc-btn danger" data-act="clearcache" ${L.cacheEntries || L.cacheNames ? "" : "disabled"}>${icon("cleaning_services")} Clear cache</button></div><p class="ncx-msg" id="ncxCacheMsg" role="status"></p>`;
  }
  async function drawLocal() {
    body.innerHTML = `<div class="ncx-toolbar"><button class="nc-btn secondary" data-view="home">${icon("arrow_back")} Back</button></div><div class="nc-loading">${icon("progress_activity")} Reading local files…</div>`;
    st.cacheList = await cacheEntries(); if (!alive() || st.view !== "local") return;
    const f = st.cacheList.filter((e) => st.filter === "all" || e.kind === st.filter).sort((a, b) => b.bytes - a.bytes);
    const selBytes = st.cacheList.filter((e) => st.sel.has(e.key)).reduce((s, e) => s + e.bytes, 0);
    body.innerHTML = `<div class="ncx-toolbar"><button class="nc-btn secondary" data-view="home">${icon("arrow_back")} Back</button><span class="ncx-sel">${st.sel.size ? `${st.sel.size} selected · ${fmt(selBytes)}` : `${f.length} file${f.length === 1 ? "" : "s"}`}</span></div>
      <h4 class="nxc-h">Local files (browser cache)</h4>
      <div class="ncx-chips">${[["all", "All"], ["image", "Images"], ["video", "Videos"], ["audio", "Audio"], ["app", "App files"], ["other", "Other"]].map(([k, l]) => `<button class="ncx-chip ${st.filter === k ? "on" : ""}" data-lfilter="${k}">${l}</button>`).join("")}</div>
      ${f.length ? `<div class="nc-list">${f.slice(0, 120).map((e) => `<label class="nc-list-card ncx-card"><div class="nc-avatar">${icon(e.kind === "image" ? "image" : e.kind === "video" ? "videocam" : e.kind === "audio" ? "music_note" : "draft")}</div><div class="nc-list-copy"><b>${esc(decodeURIComponent(e.url.split("/").pop().split("?")[0] || e.url).slice(0, 60))}</b><p>${fmt(e.bytes)} · ${esc(e.cacheName)}</p></div><input type="checkbox" data-lkey="${esc(e.key)}" ${st.sel.has(e.key) ? "checked" : ""}></label>`).join("")}</div>` : `<div class="nc-empty">${icon("inbox")}<h3>No local files</h3><p>NetChat is not keeping any files in this browser’s Cache Storage. Images you view are held by the browser’s own HTTP cache, which web apps are not allowed to list or delete.</p></div>`}
      <div class="ncx-actions sticky"><button class="nc-btn danger" data-act="dellocal" ${st.sel.size ? "" : "disabled"}>${icon("delete")} Delete selected</button></div>`;
  }

  /* ---- actions ---- */
  async function removeSelected() {
    const chosen = st.data.items.filter((i) => st.sel.has(i.key) && i.mine); if (!chosen.length) return;
    const bytes = chosen.reduce((s, i) => s + i.bytes, 0);
    const shared = chosen.filter((i) => i.publicId && st.data.items.some((o) => o.publicId === i.publicId && !chosen.includes(o))).length;
    if (!(await confirm(`Remove ${chosen.length} attachment${chosen.length === 1 ? "" : "s"}?`, `This takes ${chosen.length === 1 ? "it" : "them"} (${fmt(bytes)}) out of your sent messages for everyone in the chat. Conversations are kept.${shared ? ` ${shared} of these files are also used in other messages; those other messages keep working.` : ""} The files stay in Cloudinary storage. This cannot be undone.`, "Remove"))) return;
    const byMsg = new Map(); chosen.forEach((i) => { const k = `${i.chatId}/${i.messageId}`; (byMsg.get(k) || byMsg.set(k, []).get(k)).push(i); });
    let ok = 0, failed = 0;
    for (const [k, group] of byMsg) {
      const [chatId, messageId] = k.split("/");
      try {
        const ref = doc(db(), "chats", chatId, "messages", messageId), snap = await getDoc(ref);
        if (!snap.exists()) { ok += group.length; continue; }
        const data = snap.data(); if (data.senderId !== uid) { failed += group.length; continue; }
        const drop = new Set(group.map((g) => g.index)), remaining = (data.media || []).filter((_, idx) => !drop.has(idx));
        const patch = { media: remaining }; if (!remaining.length && !String(data.text || "").trim()) patch.deleted = true;
        await updateDoc(ref, patch); ok += group.length;
      } catch (e) { console.warn("attachment removal failed", e); failed += group.length; }
    }
    st.sel.clear(); toast(failed ? `${ok} removed, ${failed} could not be removed` : `${ok} attachment${ok === 1 ? "" : "s"} removed`);
    if (await load(true)) draw();
  }

  body.onclick = async (e) => {
    const t = e.target.closest("button"); if (!t) return;
    if (t.dataset.view) { st.view = t.dataset.view; st.sel.clear(); st.page = 1; if (st.view === "large") st.filter = "all"; return draw(); }
    if (t.dataset.openKind) { st.view = "kind"; st.filter = t.dataset.openKind; st.sel.clear(); st.page = 1; return draw(); }
    if (t.dataset.openChat) { st.view = "chat"; st.chat = t.dataset.openChat; st.filter = "all"; st.sel.clear(); st.page = 1; return draw(); }
    if (t.dataset.filter) { st.filter = t.dataset.filter; st.sel.clear(); st.page = 1; return draw(); }
    if (t.dataset.lfilter) { st.filter = t.dataset.lfilter; st.sel.clear(); return draw(); }
    const act = t.dataset.act; if (!act) return;
    if (act === "reload") { if (await load(false)) draw(); }
    else if (act === "rescan") { if (await load(true)) draw(); }
    else if (act === "more") { st.page++; draw(); }
    else if (act === "selmine") { const scope = st.view === "chat" ? st.data.items.filter((i) => i.chatId === st.chat) : st.data.items; filtered(scope).filter((i) => i.mine).forEach((i) => st.sel.add(i.key)); draw(); }
    else if (act === "seldup") { const g = new Map(); filtered(st.data.items).forEach((i) => i.mine && i.dupGroup && (g.get(i.dupGroup) || g.set(i.dupGroup, []).get(i.dupGroup)).push(i)); st.data.items.filter((i) => i.dupGroup && !i.mine).forEach((i) => { /* a received copy counts as the one to keep */ g.delete(i.dupGroup); }); g.forEach((l) => { l.sort((a, b) => b.at - a.at).slice(1).forEach((i) => st.sel.add(i.key)); }); draw(); }
    else if (act === "delete") { t.disabled = true; await removeSelected(); }
    else if (act === "clearcache") {
      if (!(await confirm("Clear the cache?", "Removes cached app files and cached media stored by this browser. You stay signed in; your account, conversations, cloud media and settings are not touched. NetChat may load slightly slower once.", "Clear cache"))) return;
      t.disabled = true; const msg = body.querySelector("#ncxCacheMsg");
      try {
        const before = (await navigator.storage?.estimate?.())?.usage ?? null; let removed = 0, entries = 0;
        for (const k of (await caches.keys()).filter((k) => !k.startsWith("netchat-shell-"))) { const c = await caches.open(k); entries += (await c.keys()).length; if (await caches.delete(k)) removed++; }
        const after = (await navigator.storage?.estimate?.())?.usage ?? null;
        msg.className = "ncx-msg ok"; msg.textContent = `Cleared ${entries} entr${entries === 1 ? "y" : "ies"} from ${removed} cache${removed === 1 ? "" : "s"}.${before != null && after != null && before > after ? ` About ${fmt(before - after)} freed.` : ""}`;
      } catch (err) { msg.className = "ncx-msg err"; msg.textContent = "The cache could not be cleared completely in this browser."; t.disabled = false; }
    } else if (act === "dellocal") {
      const chosen = st.cacheList.filter((x) => st.sel.has(x.key)); if (!chosen.length) return;
      if (!(await confirm(`Delete ${chosen.length} local file${chosen.length === 1 ? "" : "s"}?`, "Deletes only the copies saved in this browser. Nothing in your chats or in the cloud is affected.", "Delete"))) return;
      let n = 0; for (const x of chosen) { try { const c = await caches.open(x.cacheName); if (await c.delete(x.url)) n++; } catch (_) {} }
      st.sel.clear(); toast(`${n} local file${n === 1 ? "" : "s"} deleted`); drawLocal();
    }
  };
  body.onchange = (e) => {
    const c = e.target.closest("input[data-key], input[data-lkey]");
    if (c) { const k = c.dataset.key || c.dataset.lkey; c.checked ? st.sel.add(k) : st.sel.delete(k); c.closest("label")?.classList.toggle("on", c.checked); const sel = body.querySelector(".ncx-sel"); if (sel && c.dataset.key) { const b = st.data.items.filter((i) => st.sel.has(i.key)).reduce((s, i) => s + i.bytes, 0); sel.textContent = st.sel.size ? `${st.sel.size} selected · ${fmt(b)}` : "Select files"; } body.querySelectorAll("[data-act=delete],[data-act=dellocal]").forEach((b) => { b.disabled = !st.sel.size; }); return; }
    if (e.target.matches("[data-sort]")) { st.sort = e.target.value; draw(); }
  };
  if (await load(false)) draw();
}
const row = (l, v) => `<div class="ncx-row"><span>${esc(l)}</span><b>${esc(v)}</b></div>`;

export async function renderClearCache(body, h) { return renderStorage(body, h).then(() => { body.querySelector("[data-view=cache]")?.click(); }); }
