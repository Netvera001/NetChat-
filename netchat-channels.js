/* NetChat — Channels (broadcast: owner/admins publish, followers read). Separate from Groups and Communities.
   Firestore: channels/{CH#########}, channels/{id}/{private/meta, followers, followEvents, banned, posts}, user/{uid}/channelRefs.
   Everything is real data: follower counts come from getCountFromServer, "new followers" from create-only followEvents. */
import { sync } from "./netchat-dom.js";
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const toast = (m) => { try { (window.netChatToast || console.log)(m); } catch { /* ignore */ } };
const db = () => window.netChatDB;
const me = () => window.netChatAuthUser?.uid;
const fmtTime = (ts) => { const d = ts?.toDate ? ts.toDate() : null; return d ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "sending…"; };
const dayLabel = (ts) => { const d = ts?.toDate ? ts.toDate() : new Date(); const t = new Date(), y = new Date(Date.now() - 864e5); const same = (a, b) => a.toDateString() === b.toDateString(); return same(d, t) ? "Today" : same(d, y) ? "Yesterday" : d.toLocaleDateString([], { day: "numeric", month: "long", year: "numeric" }); };
const fmtDate = (ts, withTime) => { const d = ts?.toDate ? ts.toDate() : null; return d ? d.toLocaleString([], withTime ? { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", year: "numeric" }) : "just now"; };
const safeUrl = (u) => { try { const x = new URL(u); return x.protocol === "https:" || x.protocol === "http:" ? x.href : ""; } catch { return ""; } };
const vslot = (id) => `<span class="vb-slot" data-vk="channel_${esc(id)}"></span>`;
const ID_RE = /^CH[0-9A-Z]{9}$/;
const ALPHA = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const rand = (n) => { const a = new Uint32Array(n); crypto.getRandomValues(a); return [...a].map((x) => ALPHA[x % 36]).join(""); };
export const newChannelId = () => "CH" + rand(9);
export const newJoinCode = () => rand(12);
export const channelLink = (id, code) => `${location.origin}${location.pathname}?ch=${id}${code ? `&k=${code}` : ""}`;
const grow = () => window.NFGrowth;

/* ---------------- tiny UI kit ---------------- */
function screen(title, opts = {}) {
  const o = document.createElement("div"); o.className = "nch-overlay " + (opts.cls || ""); o.setAttribute("role", "dialog"); o.setAttribute("aria-modal", "true"); o.setAttribute("aria-label", title);
  o.innerHTML = `<div class="nch-screen"><header class="nch-head"><button type="button" class="nch-iconbtn" data-back aria-label="Back">${icon("arrow_back")}</button><h2 class="nch-title">${esc(title)}</h2><div class="nch-head-actions"></div></header><div class="nch-body"></div></div>`;
  document.body.appendChild(o);
  const api = { el: o, body: $(".nch-body", o), actions: $(".nch-head-actions", o), setTitle: (t) => { $(".nch-title", o).innerHTML = t; }, close: () => { api.onClose?.(); o.remove(); } };
  o.addEventListener("click", (e) => { if (e.target.closest("[data-back]") && e.target.closest(".nch-overlay") === o) api.close(); });
  return api;
}
function sheet(html, cls = "") {
  const o = document.createElement("div"); o.className = "nch-sheet-wrap"; o.innerHTML = `<div class="nch-sheet ${cls}" role="dialog" aria-modal="true">${html}</div>`;
  document.body.appendChild(o);
  const close = () => o.remove();
  o.addEventListener("mousedown", (e) => { if (e.target === o) close(); });
  return { el: o, close };
}
function confirmBox(title, text, ok = "Confirm", danger = true) {
  return new Promise((res) => {
    const s = sheet(`<h3>${esc(title)}</h3><p class="nch-muted">${esc(text)}</p><div class="nch-row-actions"><button class="nch-btn ghost" data-no>Cancel</button><button class="nch-btn ${danger ? "danger" : "primary"}" data-yes>${esc(ok)}</button></div>`, "small");
    s.el.addEventListener("click", (e) => { if (e.target.closest("[data-no]")) { s.close(); res(false); } else if (e.target.closest("[data-yes]")) { s.close(); res(true); } });
    s.el.addEventListener("mousedown", (e) => { if (e.target === s.el) res(false); });
  });
}
const stateBox = (ic, text, sub = "") => `<div class="nch-state">${icon(ic)}<p>${esc(text)}</p>${sub ? `<small>${esc(sub)}</small>` : ""}</div>`;
const avatarHTML = (c, cls = "") => c.imageUrl ? `<span class="nch-ava ${cls}"><img src="${esc(c.imageUrl)}" alt="" loading="lazy"></span>` : `<span class="nch-ava ph ${cls}">${esc((c.name || "?").trim().charAt(0).toUpperCase() || "?")}</span>`;
const userCache = new Map();
async function userInfo(uid) {
  if (userCache.has(uid)) return userCache.get(uid);
  let v = { uid, name: "NetChat user", image: "", nid: "" };
  try { const s = await F.getDoc(F.doc(db(), "user", uid)); if (s.exists()) { const d = s.data(); v = { uid, name: d.userFullname || "NetChat user", image: /^https?:/.test(d.profileImage || "") ? d.profileImage : "", nid: d.netChatID || "" }; } } catch { /* keep fallback */ }
  userCache.set(uid, v); return v;
}
const personAva = (u) => u.image ? `<span class="nch-ava sm"><img src="${esc(u.image)}" alt="" loading="lazy"></span>` : `<span class="nch-ava sm ph">${esc((u.name || "?").charAt(0).toUpperCase())}</span>`;
const countOf = async (q) => (await F.getCountFromServer(q)).data().count;

/* ---------------- data helpers ---------------- */
const chRef = (id) => F.doc(db(), "channels", id);
async function loadChannel(id) {
  const s = await F.getDoc(chRef(id));
  if (!s.exists() || s.data().deleted === true) return null;
  return { id, ...s.data() };
}
const roleOf = (c, followerSnap) => c.ownerId === me() ? "owner" : (c.admins || []).includes(me()) ? "admin" : followerSnap?.exists() ? "follower" : "none";
const canPost = (role) => role === "owner" || role === "admin";

/* ================= entry on the Updates tab ================= */
let refsUnsub = null;
function mountEntry() {
  const host = $("#recentSection");
  if (!host || $("#ncSection")) return !!$("#ncSection");
  const sec = document.createElement("div"); sec.className = "status-section nch-entry"; sec.id = "ncSection";
  sec.innerHTML = `<div class="status-section-title"><i></i>Channels</div>
    <div class="nch-entry-actions"><button type="button" class="nch-chip" data-ch="discover">${icon("explore")}<span>Discover</span></button><button type="button" class="nch-chip" data-ch="create">${icon("add_circle")}<span>Create channel</span></button></div>
    <div id="ncMine" class="nch-mine"></div>`;
  host.insertAdjacentElement("afterend", sec);
  sec.addEventListener("click", (e) => {
    const b = e.target.closest("[data-ch]"); if (b) { b.dataset.ch === "discover" ? openDiscover() : openCreate(); return; }
    const row = e.target.closest("[data-open]"); if (row) openChannel(row.dataset.open);
  });
  return true;
}
function listenMine() {
  if (refsUnsub || !me() || !db()) return;
  const box = $("#ncMine"); if (box) box.innerHTML = `<div class="nch-mini-state">Loading your channels…</div>`;
  refsUnsub = F.onSnapshot(F.collection(db(), "user", me(), "channelRefs"), async (snap) => {
    const box2 = $("#ncMine"); if (!box2) return;
    if (!snap.size) { box2.innerHTML = `<div class="nch-mini-state">You haven’t created or followed any channels yet. Tap Discover to find one.</div>`; return; }
    const rows = await Promise.all(snap.docs.map(async (d) => { try { const c = await loadChannel(d.id); return c ? { c, role: d.data().role } : { gone: d.id }; } catch { return { gone: d.id, err: true }; } }));
    box2.innerHTML = rows.map((r) => r.gone
      ? `<div class="nch-card gone">${icon("block")}<div class="nch-card-main"><b>Channel unavailable</b><small>${r.err ? "Could not be loaded right now" : "It was deleted or you no longer have access"}</small></div>${r.err ? "" : `<button type="button" class="nch-iconbtn" data-forget="${esc(r.gone)}" aria-label="Remove from list">${icon("close")}</button>`}</div>`
      : `<button type="button" class="nch-card" data-open="${esc(r.c.id)}">${avatarHTML(r.c)}<div class="nch-card-main"><b>${esc(r.c.name)}${vslot(r.c.id)}</b><small>${r.role === "owner" ? "You own this channel" : (r.c.admins || []).includes(me()) ? "You’re an admin" : "Following"}${r.c.visibility === "private" ? " · Private" : ""}</small></div>${icon("chevron_right")}</button>`).join("");
    window.NFVerify?.decorate?.(box2);
  }, (err) => { const b = $("#ncMine"); if (b) b.innerHTML = `<div class="nch-mini-state err">${err.code === "permission-denied" ? "Channels need the updated firestore.rules to be published." : "Your channels could not be loaded."}</div>`; refsUnsub = null; });
  $("#ncSection")?.addEventListener("click", async (e) => { const f = e.target.closest("[data-forget]"); if (f) { try { await F.deleteDoc(F.doc(db(), "user", me(), "channelRefs", f.dataset.forget)); } catch { toast("Could not remove it."); } } });
}

/* ================= Discover ================= */
async function openDiscover() {
  const s = screen("Discover channels", { cls: "nch-discover" });
  s.body.innerHTML = `<label class="nch-search">${icon("search")}<input type="search" id="ncQ" placeholder="Name or channel ID" autocomplete="off"></label><div id="ncList" class="nch-list"></div>`;
  const list = $("#ncList", s.el); let all = null, token = 0;
  list.innerHTML = stateBox("hourglass_top", "Loading channels…");
  try {
    const snap = await F.getDocs(F.query(F.collection(db(), "channels"), F.where("visibility", "==", "public"), F.where("deleted", "==", false), F.limit(100)));
    all = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
  } catch (e) { console.warn(e); list.innerHTML = stateBox("error", e.code === "permission-denied" ? "Channels need the updated firestore.rules to be published." : "Channels could not be loaded.", "Check your connection and try again."); return; }
  const paint = async () => {
    const q = $("#ncQ", s.el).value.trim(), ql = q.toLowerCase(), my = ++token;
    let rows = all.filter((c) => !ql || c.nameLower?.includes(ql) || (c.description || "").toLowerCase().includes(ql) || c.id.toLowerCase() === ql);
    if (ID_RE.test(q.toUpperCase()) && !rows.some((c) => c.id === q.toUpperCase())) { const c = await loadChannel(q.toUpperCase()).catch(() => null); if (my !== token) return; if (c) rows = [c, ...rows]; }
    if (!rows.length) { list.innerHTML = stateBox(q ? "search_off" : "campaign", q ? "No channels match your search." : "No public channels yet.", q ? "Try a different name, or paste the exact channel ID." : "Be the first — create one from the Updates tab."); return; }
    list.innerHTML = rows.map((c) => `<button type="button" class="nch-card" data-open="${esc(c.id)}">${avatarHTML(c)}<div class="nch-card-main"><b>${esc(c.name)}${vslot(c.id)}</b><small>${esc((c.description || "No description").slice(0, 90))}</small><em class="nch-count" data-count="${esc(c.id)}">…</em></div>${icon("chevron_right")}</button>`).join("");
    window.NFVerify?.decorate?.(list);
    rows.slice(0, 30).forEach(async (c) => { try { const n = await countOf(F.collection(db(), "channels", c.id, "followers")); const el = $(`[data-count="${c.id}"]`, list); if (el) el.textContent = `${n.toLocaleString()} follower${n === 1 ? "" : "s"}`; } catch { const el = $(`[data-count="${c.id}"]`, list); if (el) el.textContent = ""; } });
  };
  $("#ncQ", s.el).addEventListener("input", paint); paint();
  list.addEventListener("click", (e) => { const c = e.target.closest("[data-open]"); if (c) openChannel(c.dataset.open); });
}

/* ================= Create ================= */
function openCreate() {
  const s = screen("New channel", { cls: "nch-create" });
  s.body.innerHTML = `<form class="nch-form" id="ncForm" novalidate>
    <div class="nch-pic"><button type="button" class="nch-pic-btn" id="ncPicBtn" aria-label="Choose channel picture"><span id="ncPicPrev" class="nch-ava lg ph">${icon("add_a_photo")}</span></button><input type="file" id="ncPic" accept="image/*" hidden><small>Channel picture (optional)</small></div>
    <label class="nch-field"><span>Channel name</span><input id="ncName" maxlength="60" required placeholder="e.g. Campus News"><small class="nch-hint"><b id="ncNameN">0</b>/60</small></label>
    <label class="nch-field"><span>Description</span><textarea id="ncDesc" maxlength="300" rows="3" placeholder="What is this channel about?"></textarea><small class="nch-hint"><b id="ncDescN">0</b>/300</small></label>
    <div class="nch-field"><span>Who can find it</span><div class="nch-seg" role="radiogroup"><label><input type="radio" name="vis" value="public" checked><b>${icon("public")}Public</b><small>Appears in Discover. Anyone can follow.</small></label><label><input type="radio" name="vis" value="private"><b>${icon("lock")}Private</b><small>Hidden from Discover. Followers need your invite link or code.</small></label></div></div>
    <p class="nch-error" id="ncErr" role="alert" hidden></p>
    <button class="nch-btn primary block" type="submit" id="ncGo">${icon("campaign")}<span>Create channel</span></button></form>`;
  let file = null;
  const err = (m) => { const e = $("#ncErr", s.el); e.textContent = m || ""; e.hidden = !m; };
  $("#ncPicBtn", s.el).onclick = () => $("#ncPic", s.el).click();
  $("#ncPic", s.el).onchange = (e) => { const f = e.target.files?.[0]; if (!f) return; if (!/^image\//.test(f.type)) return err("Please choose an image."); if (f.size > 8 * 1024 * 1024) return err("Choose a picture under 8 MB."); err(""); file = f; $("#ncPicPrev", s.el).innerHTML = `<img src="${URL.createObjectURL(f)}" alt="">`; $("#ncPicPrev", s.el).classList.remove("ph"); };
  $("#ncName", s.el).addEventListener("input", (e) => { $("#ncNameN", s.el).textContent = e.target.value.length; });
  $("#ncDesc", s.el).addEventListener("input", (e) => { $("#ncDescN", s.el).textContent = e.target.value.length; });
  $("#ncForm", s.el).addEventListener("submit", async (e) => {
    e.preventDefault(); err("");
    const name = $("#ncName", s.el).value.trim().replace(/\s+/g, " "), description = $("#ncDesc", s.el).value.trim(), visibility = $("input[name=vis]:checked", s.el).value;
    if (name.length < 2) return err("Give your channel a name (at least 2 characters).");
    if (!me()) return err("Please wait for NetChat to finish signing you in.");
    const btn = $("#ncGo", s.el); btn.disabled = true; btn.querySelector("span:last-child").textContent = file ? "Uploading picture…" : "Creating…";
    try {
      let imageUrl = ""; if (file) { if (!window.netChatUploadMedia) throw new Error("Uploads aren’t ready yet."); imageUrl = (await window.netChatUploadMedia(file)).url; }
      btn.querySelector("span:last-child").textContent = "Creating…";
      let id = ""; for (let i = 0; i < 5; i++) { const cand = newChannelId(); if (!(await F.getDoc(chRef(cand)).catch(() => ({ exists: () => false }))).exists()) { id = cand; break; } }
      if (!id) throw new Error("Could not reserve a unique channel ID. Please try again.");
      const batch = F.writeBatch(db());
      batch.set(chRef(id), { name, nameLower: name.toLowerCase(), description, visibility, ownerId: me(), admins: [], imageUrl, createdAt: F.serverTimestamp(), deleted: false });
      batch.set(F.doc(db(), "channels", id, "private", "meta"), { joinCode: newJoinCode() });
      batch.set(F.doc(db(), "user", me(), "channelRefs", id), { channelId: id, role: "owner", addedAt: F.serverTimestamp() });
      await batch.commit();
      toast("Channel created"); s.close(); openChannel(id);
    } catch (ex) { console.warn(ex); err(ex.code === "permission-denied" ? "The channel couldn’t be saved (permission denied). Publish the updated firestore.rules." : (ex.message || "Could not create the channel.")); btn.disabled = false; btn.querySelector("span:last-child").textContent = "Create channel"; }
  });
}

/* ================= Channel screen ================= */
const seenTouch = new Map();
async function openChannel(id, opts = {}) {
  if (!ID_RE.test(id || "")) return toast("That isn’t a valid channel link.");
  const s = screen("Channel", { cls: "nch-channel" });
  s.body.innerHTML = stateBox("hourglass_top", "Opening channel…");
  let c, fsnap = null, banned = false;
  try {
    c = await loadChannel(id);
    if (!c) { s.body.innerHTML = stateBox("campaign", "This channel isn’t available.", "It may have been deleted."); return; }
    fsnap = await F.getDoc(F.doc(db(), "channels", id, "followers", me())).catch(() => null);
    banned = !fsnap?.exists() && (await F.getDoc(F.doc(db(), "channels", id, "banned", me())).catch(() => null))?.exists() === true;
  } catch (e) { console.warn(e); s.body.innerHTML = stateBox("error", e.code === "permission-denied" ? "You don’t have access to this channel." : "The channel could not be loaded.", "Check your connection and try again."); return; }
  const st = { c, role: roleOf(c, fsnap), banned, code: opts.code || "", unsub: null, posts: [], loaded: false };
  s.onClose = () => { st.unsub?.(); s.composerCleanup?.(); window.NFInlineSearch?.close?.(); document.querySelector(".nch-menu")?.remove(); };
  render(s, st);
}

async function followersCount(id) { try { return await countOf(F.collection(db(), "channels", id, "followers")); } catch { return null; } }

function render(s, st) {
  restoreComposer();   // the real chat composer lives inside this screen's body; put it back before the body is rebuilt
  const { c } = st, isAdm = canPost(st.role), isFollower = st.role === "follower";
  s.setTitle(`<span class="nch-hd">${avatarHTML(c, "sm")}<span class="nch-hd-t"><b>${esc(c.name)}${vslot(c.id)}</b><small><span id="ncFc">…</span> followers · ${c.visibility === "private" ? "Private" : "Public"}</small></span></span>`);
  s.actions.innerHTML = `<button type="button" class="nch-iconbtn" data-search aria-label="Search posts">${icon("search")}</button><button type="button" class="nch-iconbtn" data-menu aria-label="More options" aria-haspopup="menu">${icon("more_vert")}</button>`;
  const locked = c.visibility === "private" && st.role === "none";
  s.body.innerHTML = `<div class="nch-feed" id="ncFeed"></div>
    <div class="nch-chan-cta" id="ncCta"></div>
    ${isAdm ? `<div class="nch-compose" id="ncCompose"></div>` : ""}`;
  const ttl = $(".nch-title", s.el); ttl.onclick = () => openInfo(s, st); ttl.setAttribute("role", "button"); ttl.tabIndex = 0; ttl.onkeydown = (e) => { if (e.key === "Enter") openInfo(s, st); };
  window.NFVerify?.decorate?.(s.el);
  followersCount(c.id).then((n) => { const el = $("#ncFc", s.el); if (el) el.textContent = n === null ? "—" : n.toLocaleString(); });
  paintCta(s, st);
  if (locked) { $("#ncFeed", s.el).innerHTML = stateBox("lock", "This is a private channel.", st.banned ? "" : "Enter the invite code or open the invite link to follow it."); }
  else attachFeed(s, st);
  if (isAdm) mountComposer(s, st);
  if (isFollower) touchFollower(c.id);
  $(".nch-head-actions", s.el).onclick = (e) => { if (e.target.closest("[data-search]")) startSearch(s, st); else if (e.target.closest("[data-menu]")) openMenu(s, st, e.target.closest("[data-menu]")); };
}

function paintCta(s, st) {
  const box = $("#ncCta", s.el), { c } = st;
  box.hidden = false; box.className = "nch-chan-cta";
  if (st.role === "owner" || st.role === "admin") { box.hidden = true; box.innerHTML = ""; return; }   // the composer takes this place
  if (st.banned) { box.innerHTML = `<span class="nch-pill bad">${icon("block")}You can’t follow this channel</span>`; return; }
  if (st.role === "follower") { box.classList.add("is-follower"); box.innerHTML = `<button class="nch-btn ghost" data-unfollow>${icon("notifications_off")}<span>Unfollow</span></button>`; }
  else if (c.visibility === "private" && !st.code) { box.innerHTML = `<form class="nch-code" id="ncCode"><input id="ncCodeIn" maxlength="32" placeholder="Invite code" autocomplete="off" aria-label="Invite code"><button class="nch-btn primary" type="submit">${icon("key")}<span>Follow</span></button></form>`; }
  else { box.innerHTML = `<button class="nch-btn primary" data-follow>${icon("add")}<span>Follow</span></button>`; }
  box.onclick = async (e) => {
    const f = e.target.closest("[data-follow]"), u = e.target.closest("[data-unfollow]"); if (!f && !u) return;
    const b = e.target.closest("button"); b.disabled = true;
    if (f) await doFollow(s, st); else if (await confirmBox("Unfollow channel?", `You’ll stop receiving ${c.name}. You can follow again later.`, "Unfollow", false)) await doUnfollow(s, st);
    b.disabled = false;
  };
  const form = $("#ncCode", s.el); if (form) form.onsubmit = async (e) => { e.preventDefault(); st.code = $("#ncCodeIn", s.el).value.trim(); if (st.code.length < 8) { st.code = ""; return toast("Enter the full invite code."); } await doFollow(s, st); };
}
async function doFollow(s, st) {
  const { c } = st;
  try {
    const evRef = F.doc(db(), "channels", c.id, "followEvents", me());
    const hadEvent = (await F.getDoc(evRef).catch(() => null))?.exists() === true;   // returning followers never create a second "new follower" record
    const batch = F.writeBatch(db());
    const follower = { uid: me(), followedAt: F.serverTimestamp(), lastSeenAt: F.serverTimestamp() };
    if (c.visibility === "private" && st.code) follower.code = st.code;
    batch.set(F.doc(db(), "channels", c.id, "followers", me()), follower);
    if (!hadEvent) batch.set(evRef, { uid: me(), followedAt: F.serverTimestamp() });
    batch.set(F.doc(db(), "user", me(), "channelRefs", c.id), { channelId: c.id, role: "follower", addedAt: F.serverTimestamp() });
    await batch.commit();
    st.role = "follower"; st.banned = false; toast("You’re now following " + c.name); render(s, st);
  } catch (e) {
    console.warn(e);
    if (c.visibility === "private") { st.code = ""; toast("That invite code didn’t work, or you can’t follow this channel."); paintCta(s, st); }
    else toast(e.code === "permission-denied" ? "You can’t follow this channel." : "Could not follow. Check your connection and try again.");
  }
}
async function doUnfollow(s, st) {
  try {
    const batch = F.writeBatch(db());
    batch.delete(F.doc(db(), "channels", st.c.id, "followers", me())); batch.delete(F.doc(db(), "user", me(), "channelRefs", st.c.id));
    await batch.commit(); st.role = "none"; st.code = ""; toast("Unfollowed"); st.c.visibility === "private" ? render(s, st) : render(s, st);
  } catch (e) { console.warn(e); toast("Could not unfollow. Please try again."); }
}
function touchFollower(id) {
  const k = id, last = seenTouch.get(k) || 0; if (Date.now() - last < 20 * 60 * 1000) return; seenTouch.set(k, Date.now());
  F.updateDoc(F.doc(db(), "channels", id, "followers", me()), { lastSeenAt: F.serverTimestamp() }).catch(() => seenTouch.delete(k));
}
async function share(st) {
  const { c } = st; let code = "";
  if (c.visibility === "private" && canPost(st.role)) { try { code = (await F.getDoc(F.doc(db(), "channels", c.id, "private", "meta"))).data().joinCode; } catch { /* link without code */ } }
  const url = channelLink(c.id, code);
  try { if (navigator.share) await navigator.share({ title: c.name, text: `Follow ${c.name} on NetChat`, url }); else { await navigator.clipboard.writeText(url); toast(c.visibility === "private" ? "Invite link copied" : "Channel link copied"); } }
  catch (e) { if (e && e.name === "AbortError") return; try { await navigator.clipboard.writeText(url); toast("Link copied"); } catch { toast("Could not share. Channel ID: " + c.id); } }
}

/* ---------------- header menu, search, shared media, report ---------------- */
function startSearch(s, st) {
  const S = window.NFInlineSearch;
  if (!S) return toast("Search isn’t available right now. Reload the app and try again.");
  if (st.role === "none" && st.c.visibility === "private") return toast("Follow this channel to search its posts.");
  S.open({
    root: () => $("#ncFeed", s.el), rows: ".nch-post[data-pid]", id: (r) => r.dataset.pid, text: ".nch-text, .nch-link span:last-child",
    after: () => $(".nch-head", s.el), placeholder: "Search in this channel", hint: "Type to search this channel’s posts", where: "in this channel", noun: "post",
    info: (h) => { const p = st.posts.find((x) => x.id === h.id); return p ? fmtDate(p.createdAt, true) : ""; }
  });
}
function openMenu(s, st, anchor) {
  document.querySelector(".nch-menu")?.remove();
  const adm = canPost(st.role), items = [
    ["info", adm ? "settings" : "info", adm ? "Manage channel" : "Channel info"],
    ["search", "search", "Search posts"],
    ["media", "photo_library", "Media & links"],
    ["share", "share", st.c.visibility === "private" && adm ? "Share invite link" : "Share channel"]
  ];
  if (st.role === "follower") items.push(["unfollow", "notifications_off", "Unfollow"]);
  if (st.role === "admin") items.push(["stepdown", "logout", "Stop being an admin"]);
  if (!adm && !st.banned) items.push(["report", "flag", "Report channel"]);
  const m = document.createElement("div"); m.className = "nch-menu"; m.setAttribute("role", "menu");
  m.innerHTML = items.map(([k, ic, l]) => `<button type="button" role="menuitem" data-k="${k}" class="${k === "report" || k === "unfollow" || k === "stepdown" ? "warn" : ""}">${icon(ic)}<span>${l}</span></button>`).join("");
  s.el.appendChild(m);
  const off = (ev) => { if (!m.contains(ev.target)) { m.remove(); document.removeEventListener("pointerdown", off, true); } };
  setTimeout(() => document.addEventListener("pointerdown", off, true), 0);
  m.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-k]"); if (!b) return; m.remove(); document.removeEventListener("pointerdown", off, true);
    const k = b.dataset.k;
    if (k === "info") openInfo(s, st); else if (k === "search") startSearch(s, st); else if (k === "media") openMedia(st); else if (k === "share") share(st);
    else if (k === "report") openReport(st);
    else if (k === "stepdown" && await confirmBox("Stop being an admin?", "You will no longer be able to post or manage followers.", "Stop", false)) {
      try { await F.updateDoc(chRef(st.c.id), { admins: F.arrayRemove(me()) }); toast("You are no longer an admin"); s.close(); openChannel(st.c.id); }
      catch (er) { console.warn(er); toast(er.code === "permission-denied" ? "Publish the latest firestore.rules first." : "That didn’t work. Please try again."); }
    }
    else if (k === "unfollow" && await confirmBox("Unfollow channel?", `You’ll stop receiving ${st.c.name}. You can follow again later.`, "Unfollow", false)) await doUnfollow(s, st);
  });
}
function openMedia(st) {
  const sc = screen("Media & links", { cls: "nch-media-screen" });
  const posts = [...st.posts].reverse(), media = [], links = [];
  posts.forEach((p) => {
    (Array.isArray(p.media) ? p.media : []).forEach((m) => { const u = safeUrl(m.url); if (u) media.push({ u, video: m.resourceType === "video", t: p.createdAt }); });
    const found = new Set(); if (p.link && safeUrl(p.link)) found.add(safeUrl(p.link)); String(p.text || "").replace(/https?:\/\/[^\s<]+/g, (u) => { if (safeUrl(u)) found.add(safeUrl(u)); return u; });
    found.forEach((u) => links.push({ u, t: p.createdAt }));
  });
  const paint = (tab) => {
    $$(".nch-tabs button", sc.el).forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
    const box = $("#ncMediaBody", sc.el);
    if (tab === "media") box.innerHTML = media.length ? `<div class="nch-mgrid">${media.map((m) => `<a href="${esc(m.u)}" target="_blank" rel="noopener noreferrer" class="nch-mcell">${m.video ? `<video src="${esc(m.u)}#t=0.1" preload="metadata" muted playsinline></video><span class="nch-mplay">${icon("play_arrow")}</span>` : `<img src="${esc(m.u)}" alt="" loading="lazy">`}</a>`).join("")}</div>` : stateBox("photo_library", "No photos or videos yet.", "Media posted in this channel appears here.");
    else box.innerHTML = links.length ? `<div class="nch-links">${links.map((l) => `<a href="${esc(l.u)}" target="_blank" rel="noopener noreferrer nofollow" class="nch-linkrow2">${icon("link")}<span><b>${esc(l.u.replace(/^https?:\/\//, ""))}</b><small>${esc(fmtDate(l.t, true))}</small></span></a>`).join("")}</div>` : stateBox("link", "No links yet.", "Links shared in this channel appear here.");
  };
  sc.body.innerHTML = `<div class="nch-tabs" role="tablist"><button type="button" role="tab" data-tab="media">Media <i>${media.length}</i></button><button type="button" role="tab" data-tab="links">Links <i>${links.length}</i></button></div><div id="ncMediaBody"></div><p class="nch-muted sm">Based on the latest ${st.posts.length} posts loaded in this channel.</p>`;
  sc.body.querySelector(".nch-tabs").onclick = (e) => { const b = e.target.closest("[data-tab]"); if (b) paint(b.dataset.tab); };
  paint("media");
}
const REPORT_REASONS = ["Spam", "Scam or fraud", "Inappropriate content", "Impersonation", "Harassment or hate", "Other"];
function openReport(st) {
  const { c } = st;
  const sh = sheet(`<h3>Report channel</h3><p class="nch-muted">Reports go to NetChat administrators. The channel owner is not told who reported.</p>
    <div class="nch-seg" role="radiogroup">${REPORT_REASONS.map((r, i) => `<label><input type="radio" name="rr" value="${esc(r)}" ${i === 0 ? "checked" : ""}><b>${esc(r)}</b></label>`).join("")}</div>
    <textarea id="ncRepNote" rows="3" maxlength="500" placeholder="Add details (optional)" aria-label="Report details"></textarea><p class="nch-error" id="ncRepErr" role="alert" hidden></p>
    <div class="nch-row-actions"><button class="nch-btn ghost" data-no type="button">Cancel</button><button class="nch-btn primary" data-send type="button">${icon("flag")}<span>Send report</span></button></div>`);
  sh.el.addEventListener("click", async (e) => {
    if (e.target.closest("[data-no]")) return sh.close();
    const go = e.target.closest("[data-send]"); if (!go) return;
    const reason = $("input[name=rr]:checked", sh.el)?.value || "Other", note = $("#ncRepNote", sh.el).value.trim().slice(0, 500), err = $("#ncRepErr", sh.el);
    go.disabled = true; err.hidden = true;
    try {
      const ref = F.doc(F.collection(db(), "reports")), data = { reporterUid: me(), targetUid: c.id, targetType: "channel", targetName: String(c.name || "").slice(0, 120), channelOwnerId: c.ownerId || "", reason, category: reason.slice(0, 40), description: note, status: "submitted", createdAt: F.serverTimestamp() };
      const batch = F.writeBatch(db()); batch.set(ref, data); batch.set(F.doc(db(), "user", me(), "reports", ref.id), { reportId: ref.id, targetUid: c.id, targetType: "channel", reason, createdAt: F.serverTimestamp() });
      await batch.commit(); sh.close(); toast("Report sent. Thank you.");
    } catch (ex) { console.warn(ex); err.textContent = ex.code === "permission-denied" ? "The report couldn’t be saved (permission denied)." : "Couldn’t send the report. Check your connection and try again."; err.hidden = false; go.disabled = false; }
  });
}

/* ---------------- posts ---------------- */
function attachFeed(s, st) {
  const feed = $("#ncFeed", s.el); feed.innerHTML = stateBox("hourglass_top", "Loading posts…");
  st.unsub?.();
  st.unsub = F.onSnapshot(F.query(F.collection(db(), "channels", st.c.id, "posts"), F.orderBy("createdAt", "desc"), F.limit(100)), (snap) => {
    const first = !st.loaded; st.loaded = true; st.posts = snap.docs.map((d) => ({ id: d.id, ...d.data() })).reverse();
    paintPosts(s, st, first);
  }, (err) => { st.loaded = true; feed.innerHTML = stateBox("error", err.code === "permission-denied" ? "You don’t have permission to read this channel’s posts." : "Posts could not be loaded.", "Check your connection and try again."); });
}
const REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏", "👏"];   // same set as the chat reaction bar
const canReact = (st) => st.role === "owner" || st.role === "admin" || st.role === "follower";
function reactionsHTML(p, st) {
  const mine = (p.reactions || {})[me()], counts = new Map();
  Object.entries(p.reactions || {}).forEach(([u, e]) => { if (u && typeof e === "string" && e) counts.set(e, (counts.get(e) || 0) + 1); });
  const chips = [...counts].map(([e, n]) => `<button type="button" class="msg-reaction-chip ${mine === e ? "mine" : ""}" data-react="${esc(e)}" data-post="${esc(p.id)}" ${canReact(st) ? "" : "disabled"} aria-label="${esc(e)} ${n}${mine === e ? ", your reaction" : ""}">${esc(e)}${n > 1 ? ` <b>${n}</b>` : ""}</button>`).join("");
  const add = canReact(st) ? `<button type="button" class="nch-react-add" data-react-open="${esc(p.id)}" aria-label="Add reaction">${icon("add_reaction")}</button>` : "";
  return chips || add ? `<div class="nch-reacts">${chips}${add}</div>` : "";
}
async function setReaction(st, pid, emoji, forceSet = false) {
  const p = st.posts.find((x) => x.id === pid); if (!p || !canReact(st)) return;
  const mine = (p.reactions || {})[me()], ref = F.doc(db(), "channels", st.c.id, "posts", pid);
  try { await F.updateDoc(ref, { [`reactions.${me()}`]: mine === emoji && !forceSet ? F.deleteField() : emoji }); }
  catch (er) { console.warn(er); toast(er.code === "permission-denied" ? "Your reaction couldn’t be saved (publish the latest firestore.rules)." : "Your reaction couldn’t be saved."); }
}
function reactionPicker(anchor, st, pid) {
  document.querySelector(".nch-react-bar")?.remove();
  const bar = document.createElement("div"); bar.className = "nch-react-bar"; bar.setAttribute("role", "menu");
  bar.innerHTML = REACTIONS.map((e) => `<button type="button" role="menuitem" data-e="${e}" aria-label="React ${e}">${e}</button>`).join("");
  document.body.appendChild(bar);
  const r = anchor.getBoundingClientRect(), w = bar.offsetWidth, h = bar.offsetHeight;
  bar.style.left = Math.max(8, Math.min(innerWidth - w - 8, r.left)) + "px";
  bar.style.top = (r.top - h - 8 < 8 ? r.bottom + 8 : r.top - h - 8) + "px";
  const off = (ev) => { if (!bar.contains(ev.target)) { bar.remove(); document.removeEventListener("pointerdown", off, true); } };
  bar.addEventListener("click", (ev) => { const b = ev.target.closest("[data-e]"); if (!b) return; bar.remove(); document.removeEventListener("pointerdown", off, true); setReaction(st, pid, b.dataset.e); });
  setTimeout(() => document.addEventListener("pointerdown", off, true), 0);
}
function postHTML(p, st) {
  const adm = canPost(st.role), media = Array.isArray(p.media) ? p.media : [];
  const mediaHTML = media.length ? `<div class="nch-media" data-n="${Math.min(media.length, 4)}">${media.slice(0, 4).map((m) => { const u = safeUrl(m.url); if (!u) return ""; return m.resourceType === "video" ? `<video src="${esc(u)}" controls playsinline preload="metadata"></video>` : `<img src="${esc(u)}" alt="" loading="lazy" data-zoom="${esc(u)}">`; }).join("")}</div>` : "";
  let poll = "";
  if (p.type === "poll" && p.poll && Array.isArray(p.poll.options)) {
    const votes = Object.entries(p.pollVotes || {}), counts = Object.fromEntries(p.poll.options.map((o) => [o.id, 0]));
    votes.forEach(([, v]) => { if (typeof v === "string" && v in counts) counts[v]++; });
    const total = Object.values(counts).reduce((a, b) => a + b, 0), mine = (p.pollVotes || {})[me()], can = st.role === "follower", why = canPost(st.role) ? "Only followers can vote" : "Follow the channel to vote";
    poll = `<div class="nch-poll"><b>${icon("poll")}${esc(p.poll.question)}</b>${p.poll.options.map((o) => `<button type="button" class="nch-opt ${mine === o.id ? "sel" : ""}" data-vote="${esc(o.id)}" data-post="${esc(p.id)}" ${can ? "" : "disabled"}><i style="width:${total ? Math.round(counts[o.id] / total * 100) : 0}%"></i><span>${esc(o.text)}</span><em>${counts[o.id]}</em></button>`).join("")}<small>${total} vote${total === 1 ? "" : "s"}${can ? "" : " · " + why}</small></div>`;
  }
  const link = p.link && safeUrl(p.link) ? `<a class="nch-link" href="${esc(safeUrl(p.link))}" target="_blank" rel="noopener noreferrer nofollow">${icon("link")}<span>${esc(safeUrl(p.link))}</span></a>` : "";
  const text = p.text ? `<p class="nch-text">${esc(p.text).replace(/(https?:\/\/[^\s<]+)/g, (m) => safeUrl(m) ? `<a href="${m}" target="_blank" rel="noopener noreferrer nofollow">${m}</a>` : m)}</p>` : "";
  const tools = adm ? `<span class="nch-post-tools">${p.type !== "poll" ? `<button type="button" data-edit="${esc(p.id)}" aria-label="Edit post">${icon("edit")}</button>` : ""}<button type="button" data-del="${esc(p.id)}" aria-label="Delete post">${icon("delete")}</button></span>` : "";
  return `<article class="nch-post${media.length || poll ? " wide" : ""}" data-pid="${esc(p.id)}"><div class="nch-bubble">${mediaHTML}${poll}${text}${link}<footer>${tools}<span class="nch-time">${p.editedAt ? "edited · " : ""}${esc(fmtTime(p.createdAt))}</span></footer></div>${reactionsHTML(p, st)}</article>`;
}
function paintPosts(s, st, first) {
  const feed = $("#ncFeed", s.el); if (!feed) return;
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 120;
  let lastDay = "";
  const items = [], node = (html) => { const t = document.createElement("template"); t.innerHTML = html; return t.content.firstElementChild; };
  st.posts.forEach((p) => {
    const d = dayLabel(p.createdAt);
    if (d !== lastDay) items.push({ key: "day:" + d, tpl: node(`<div class="nch-day"><span>${esc(d)}</span></div>`) });
    lastDay = d; items.push({ key: p.id, tpl: node(postHTML(p, st)) });
  });
  if (!items.length) items.push({ key: "empty", tpl: node(`<div class="nch-empty">${avatarHTML(st.c, "lg")}<b>${esc(st.c.name)}</b>${st.c.description ? `<p>${esc(st.c.description)}</p>` : ""}<small>${canPost(st.role) ? "No posts yet. Write the first one below." : "No posts yet. New posts will appear here."}</small></div>`) });
  if (first) feed.textContent = "";
  sync(feed, items);
  if (first || nearBottom) feed.scrollTop = feed.scrollHeight;
  window.dispatchEvent(new CustomEvent("netchat:messages-rendered"));   // lets the shared search bar re-apply its highlights
  if (!feed._wired) {
    feed._wired = true;
    feed.addEventListener("click", async (e) => {
      const v = e.target.closest("[data-vote]"), d = e.target.closest("[data-del]"), ed = e.target.closest("[data-edit]"), z = e.target.closest("[data-zoom]");
      const rc = e.target.closest("[data-react]"), ro = e.target.closest("[data-react-open]");
      if (rc) return setReaction(st, rc.dataset.post, rc.dataset.react);
      if (ro) { const pid = ro.dataset.reactOpen; if (window.netChatPickEmoji) return window.netChatPickEmoji((emoji) => setReaction(st, pid, String(emoji).slice(0, 16), true)); return reactionPicker(ro, st, pid); }   // the app's own emoji picker; the 7-emoji bar is only a fallback
      if (z) return window.open(z.dataset.zoom, "_blank", "noopener");
      if (v) { const p = st.posts.find((x) => x.id === v.dataset.post); if (!p) return; const mine = (p.pollVotes || {})[me()], ref = F.doc(db(), "channels", st.c.id, "posts", p.id);
        try { await F.updateDoc(ref, { [`pollVotes.${me()}`]: mine === v.dataset.vote ? F.deleteField() : v.dataset.vote }); } catch (er) { console.warn(er); toast("Your vote couldn’t be saved."); } }
      else if (d) { if (await confirmBox("Delete this post?", "It will be removed for all followers.", "Delete")) { try { await F.deleteDoc(F.doc(db(), "channels", st.c.id, "posts", d.dataset.del)); toast("Post deleted"); } catch (er) { console.warn(er); toast("Could not delete the post."); } } }
      else if (ed) editPost(st, ed.dataset.edit);
    });
  }
}
function editPost(st, pid) {
  const p = st.posts.find((x) => x.id === pid); if (!p) return;
  const sh = sheet(`<h3>Edit post</h3><textarea id="ncEdText" rows="5" maxlength="4000">${esc(p.text || "")}</textarea>${p.type === "link" ? `<input id="ncEdLink" type="url" value="${esc(p.link || "")}" placeholder="https://">` : ""}<p class="nch-error" id="ncEdErr" hidden></p><div class="nch-row-actions"><button class="nch-btn ghost" data-no>Cancel</button><button class="nch-btn primary" data-save>Save</button></div>`);
  sh.el.addEventListener("click", async (e) => {
    if (e.target.closest("[data-no]")) return sh.close();
    if (!e.target.closest("[data-save]")) return;
    const text = $("#ncEdText", sh.el).value.trim(), linkEl = $("#ncEdLink", sh.el), link = linkEl ? linkEl.value.trim() : p.link;
    const err = (m) => { const x = $("#ncEdErr", sh.el); x.textContent = m; x.hidden = !m; };
    if (!text && !(p.media || []).length && !link) return err("A post can’t be empty.");
    if (linkEl && link && !safeUrl(link)) return err("Enter a valid link starting with https://");
    const upd = { text, editedAt: F.serverTimestamp() }; if (linkEl) upd.link = link;
    try { await F.updateDoc(F.doc(db(), "channels", st.c.id, "posts", pid), upd); sh.close(); toast("Post updated"); } catch (er) { console.warn(er); err("Could not save your changes."); }
  });
}

/* ---------------- composer (owner / admins) ----------------
 * Channels use NetChat's own chat composer (the same input bar: emoji, camera, gallery, attachments, polls).
 * While a channel is open the real composer elements are moved into the channel screen, and sendMessagePayload hands
 * the send to hook.send() below, which writes a channel POST instead of a chat message. Closing the channel moves
 * the composer back to the chat screen exactly where it was. */
let composerSlot = null;
function mountComposer(s, st) {
  const box = $("#ncCompose", s.el), bar = $(".chat-input-bar"), preview = $("#chatMediaPreview"), input = $("#messageInput");
  if (!box || !bar || !input) { if (box) box.innerHTML = `<p class="nch-mini-state err">The message box isn’t available right now. Reload the app and try again.</p>`; return; }
  restoreComposer();   // never nest two channel screens
  composerSlot = { bar, preview, barParent: bar.parentNode, barNext: bar.nextSibling, prevParent: preview?.parentNode, prevNext: preview?.nextSibling, ph: input.placeholder, replyHidden: $("#replyPreview")?.style.display };
  if (preview) box.appendChild(preview); box.appendChild(bar);
  box.classList.add("nch-native-composer"); bar.classList.add("nch-channel-mode"); document.body.classList.add("nch-composer-on");
  // The composer may still carry the locked/disabled state of the last chat that was open (e.g. an "admins only" group). Clear it for channels.
  bar.classList.remove("is-restricted"); $(".input-glass-pill", bar)?.classList.remove("composer-locked"); const note = $("#nxComposerRestriction"); if (note) note.hidden = true;
  input.disabled = false; input.placeholder = "Write a post…";
  ["#emojiBtn", "#attachFileBtn", "#chatImageBtn", "#chatGalleryBtn", "#sendMsgBtn"].forEach((q) => { const b2 = $(q); if (b2) b2.disabled = false; });
  const rp = $("#replyPreview"); if (rp) rp.style.display = "none";
  let busy = false;
  window.netChatSendHook = {
    active: () => !!composerSlot && document.body.contains(box),
    async send({ text, files, extra, upload }) {
      if (busy) return false;
      if (navigator.onLine === false) { toast("You’re offline. Connect to the internet and try again."); return false; }
      const data = { authorId: me(), createdAt: F.serverTimestamp() };
      const poll = extra?.poll;
      if (poll) {
        if (files.length) { toast("A poll can’t include media."); return false; }
        const opts = (poll.options || []).map((o, i) => ({ id: `option_${i + 1}`, text: String(o.text || "").trim() })).filter((o) => o.text);
        if (!String(poll.question || "").trim() || opts.length < 2 || opts.length > 8) { toast("A poll needs a question and 2–8 options."); return false; }
        const pl = { question: String(poll.question).trim().slice(0, 300), options: opts, multiple: false };   // channel polls are single-choice
        if (poll.closesAt) pl.closesAt = poll.closesAt;
        Object.assign(data, { type: "poll", text, poll: pl, pollVotes: {} });
      } else if (files.length) {
        if (files.some((f) => !/^(image|video)\//.test(f.type))) { toast("Channels support photos and videos. Documents and voice notes aren’t available here."); return false; }
        if (files.length > 10) { toast("You can attach up to 10 photos or videos."); return false; }
        data.text = text;
      } else { data.type = "text"; data.text = text; }
      busy = true;
      try {
        if (files.length) {
          const media = []; let i = 0;
          for (const f of files) { i++; toast(`Uploading ${i} of ${files.length}…`); const up = await upload(f); media.push({ url: up.url, resourceType: up.resourceType === "video" ? "video" : "image" }); }
          data.media = media; data.type = media.every((m) => m.resourceType === "video") ? "video" : "photo";
        }
        const postRef = await F.addDoc(F.collection(db(), "channels", st.c.id, "posts"), data);
        try { window.NCPush?.notifyChannel?.(st.c.id, postRef.id); } catch { /* push is best-effort; the post itself is already saved */ }
        return true;
      } catch (ex) { console.warn(ex); toast(ex.code === "permission-denied" ? "You don’t have permission to post here." : (ex.message || "Could not publish the post. Your draft is still here.")); return false; }
      finally { busy = false; }
    }
  };
  s.composerCleanup = restoreComposer;
}
function restoreComposer() {
  window.netChatSendHook = null;
  const c = composerSlot; if (!c) return; composerSlot = null;
  document.body.classList.remove("nch-composer-on");
  const input = $("#messageInput"); if (input) input.placeholder = /^write a post/i.test(c.ph || "") || !c.ph ? "Message..." : c.ph;
  c.bar.classList.remove("nch-channel-mode");
  if (c.barParent?.isConnected) c.barParent.insertBefore(c.bar, c.barNext?.parentNode === c.barParent ? c.barNext : null);
  if (c.preview && c.prevParent?.isConnected) c.prevParent.insertBefore(c.preview, c.prevNext?.parentNode === c.prevParent ? c.prevNext : null);
  const rp = $("#replyPreview"); if (rp && c.replyHidden !== undefined) rp.style.display = c.replyHidden;
}

/* ================= Info / management ================= */
async function openInfo(parent, st) {
  const { c } = st, adm = canPost(st.role), owner = st.role === "owner";
  const s = screen(adm ? "Manage channel" : "Channel info", { cls: "nch-info" });
  const owner_ = await userInfo(c.ownerId);
  s.body.innerHTML = `<div class="nch-chan-top">${avatarHTML(c, "lg")}<div class="nch-chan-meta"><h3>${esc(c.name)}${vslot(c.id)}</h3><p>${c.visibility === "private" ? `${icon("lock")} Private channel` : `${icon("public")} Public channel`}</p></div></div>
    ${c.description ? `<p class="nch-desc">${esc(c.description)}</p>` : ""}
    <dl class="nch-facts"><div><dt>Followers</dt><dd id="ncIFc">…</dd></div><div><dt>Created</dt><dd>${esc(fmtDate(c.createdAt))}</dd></div><div><dt>Owner</dt><dd class="nch-owner">${personAva(owner_)}<span>${esc(owner_.name)}<span class="vb-slot" data-vk="user_${esc(c.ownerId)}"></span></span></dd></div><div><dt>Channel ID</dt><dd><button type="button" class="nch-copy" data-copy="${esc(c.id)}">${esc(c.id)}${icon("content_copy")}</button></dd></div></dl>
    ${adm ? `<section class="nch-section"><h4>Growth</h4><div id="ncStats">${stateBox("hourglass_top", "Loading statistics…")}</div></section>
    <section class="nch-section"><h4>Verification</h4><button type="button" class="nch-row" data-verify>${icon("verified")}<span><b>Verification & growth</b><small>Challenge progress and verification status</small></span>${icon("chevron_right")}</button></section>
    <section class="nch-section"><h4>Channel settings</h4>
      ${owner ? `<button type="button" class="nch-row" data-edit>${icon("edit")}<span><b>Edit channel info</b><small>Name, description and picture</small></span>${icon("chevron_right")}</button>
      <button type="button" class="nch-row" data-privacy>${icon(c.visibility === "private" ? "public" : "lock")}<span><b>${c.visibility === "private" ? "Make channel public" : "Make channel private"}</b><small>${c.visibility === "private" ? "Show it in Discover" : "Hide it from Discover"}</small></span>${icon("chevron_right")}</button>` : ""}
      ${c.visibility === "private" ? `<button type="button" class="nch-row" data-invite>${icon("key")}<span><b>Invite link & code</b><small>Share it to let people follow</small></span>${icon("chevron_right")}</button>` : ""}
      <button type="button" class="nch-row" data-followers>${icon("group")}<span><b>Followers</b><small>${owner ? "Manage, remove, ban and appoint admins" : "Remove or ban followers"}</small></span>${icon("chevron_right")}</button>
      ${owner ? `<button type="button" class="nch-row danger" data-delete>${icon("delete_forever")}<span><b>Delete channel</b><small>Permanently hides it and its posts</small></span>${icon("chevron_right")}</button>` : ""}</section>` : ""}`;
  window.NFVerify?.decorate?.(s.el);
  followersCount(c.id).then((n) => { const el = $("#ncIFc", s.el); if (el) el.textContent = n === null ? "—" : n.toLocaleString(); });
  if (adm) loadStats(s, c);
  s.el.addEventListener("click", async (e) => {
    const cp = e.target.closest("[data-copy]"); if (cp) { try { await navigator.clipboard.writeText(cp.dataset.copy); toast("Copied"); } catch { toast(cp.dataset.copy); } return; }
    if (e.target.closest("[data-verify]")) return window.netChatOpenVerification ? window.netChatOpenVerification({ type: "channel", id: c.id, name: c.name }) : toast("Verification is still loading.");
    if (e.target.closest("[data-edit]")) return editInfo(s, st, parent);
    if (e.target.closest("[data-followers]")) return openFollowers(st);
    if (e.target.closest("[data-invite]")) return openInvite(st);
    if (e.target.closest("[data-privacy]")) return togglePrivacy(s, st, parent);
    if (e.target.closest("[data-delete]")) return deleteChannel(s, st, parent);
  });
}
async function loadStats(s, c) {
  const box = $("#ncStats", s.el);
  try {
    const g = await grow().stats("channel", c.id), max = Math.max(1, ...g.history.buckets.map((b) => b.count || 0));
    box.innerHTML = `<div class="nch-stats">${[["Followers", g.total], ["New · 24 h", g.d1], ["New · 2 days", g.d2], ["New · 7 days", g.d7], ["New · 30 days", g.d30], ["Active · 7 days", g.active.value === null ? "—" : g.active.value]].map(([l, v]) => `<div><b>${typeof v === "number" ? v.toLocaleString() : v}</b><span>${l}</span></div>`).join("")}</div>
      <div class="nch-chart" role="img" aria-label="New followers per day, last 30 days">${g.history.buckets.map((b) => `<i title="${esc(new Date(b.day).toLocaleDateString())}: ${b.count ?? "n/a"}" style="height:${b.count ? Math.max(6, Math.round(b.count / max * 100)) : 2}%"></i>`).join("")}</div>
      <p class="nch-muted sm">New followers per day (last 30 days). A returning follower isn’t counted twice. ${esc(g.active.note)}</p>`;
  } catch (e) { console.warn(e); box.innerHTML = stateBox("error", "Statistics could not be loaded.", e.code === "permission-denied" ? "Publish the updated firestore.rules." : "Check your connection and try again."); }
}
function editInfo(infoScreen, st, chanScreen) {
  const { c } = st, s = screen("Edit channel", { cls: "nch-create" });
  s.body.innerHTML = `<form class="nch-form" id="ncEF" novalidate><div class="nch-pic"><button type="button" class="nch-pic-btn" id="ncEPicBtn"><span id="ncEPrev" class="nch-ava lg ${c.imageUrl ? "" : "ph"}">${c.imageUrl ? `<img src="${esc(c.imageUrl)}" alt="">` : icon("add_a_photo")}</span></button><input type="file" id="ncEPic" accept="image/*" hidden><small>Tap to change the picture</small></div>
    <label class="nch-field"><span>Channel name</span><input id="ncEName" maxlength="60" value="${esc(c.name)}"></label><label class="nch-field"><span>Description</span><textarea id="ncEDesc" maxlength="300" rows="3">${esc(c.description || "")}</textarea></label>
    <p class="nch-error" id="ncEErr" hidden></p><button class="nch-btn primary block" type="submit" id="ncEGo">${icon("check")}<span>Save changes</span></button></form>`;
  let file = null; const err = (m) => { const e = $("#ncEErr", s.el); e.textContent = m || ""; e.hidden = !m; };
  $("#ncEPicBtn", s.el).onclick = () => $("#ncEPic", s.el).click();
  $("#ncEPic", s.el).onchange = (e) => { const f = e.target.files?.[0]; if (!f) return; if (!/^image\//.test(f.type) || f.size > 8 * 1024 * 1024) return err("Choose an image under 8 MB."); err(""); file = f; $("#ncEPrev", s.el).innerHTML = `<img src="${URL.createObjectURL(f)}" alt="">`; $("#ncEPrev", s.el).classList.remove("ph"); };
  $("#ncEF", s.el).onsubmit = async (e) => {
    e.preventDefault(); const name = $("#ncEName", s.el).value.trim().replace(/\s+/g, " "), description = $("#ncEDesc", s.el).value.trim();
    if (name.length < 2) return err("Give your channel a name (at least 2 characters)."); const btn = $("#ncEGo", s.el); btn.disabled = true;
    try { let imageUrl = c.imageUrl || ""; if (file) imageUrl = (await window.netChatUploadMedia(file)).url;
      const upd = { name, nameLower: name.toLowerCase(), description, imageUrl }; await F.updateDoc(chRef(c.id), upd); Object.assign(c, upd);
      toast("Channel updated"); s.close(); infoScreen.close(); render(chanScreen, st); openInfo(chanScreen, st);
    } catch (ex) { console.warn(ex); err(ex.code === "permission-denied" ? "Only the owner can edit this channel." : (ex.message || "Could not save changes.")); btn.disabled = false; }
  };
}
async function togglePrivacy(infoScreen, st, chanScreen) {
  const { c } = st, to = c.visibility === "private" ? "public" : "private";
  if (!(await confirmBox(to === "private" ? "Make this channel private?" : "Make this channel public?", to === "private" ? "It will disappear from Discover. Existing followers stay; new people need your invite link or code." : "It will appear in Discover and anyone can follow it.", "Continue", false))) return;
  try {
    if (to === "private") { const m = await F.getDoc(F.doc(db(), "channels", c.id, "private", "meta")).catch(() => null); if (!m?.exists()) await F.setDoc(F.doc(db(), "channels", c.id, "private", "meta"), { joinCode: newJoinCode() }); }
    await F.updateDoc(chRef(c.id), { visibility: to }); c.visibility = to; toast(`Channel is now ${to}`); infoScreen.close(); render(chanScreen, st); openInfo(chanScreen, st);
  } catch (e) { console.warn(e); toast("Could not change privacy. Please try again."); }
}
async function openInvite(st) {
  const { c } = st; let code = "";
  try { code = (await F.getDoc(F.doc(db(), "channels", c.id, "private", "meta"))).data().joinCode; } catch { return toast("The invite code could not be loaded."); }
  const sh = sheet(`<h3>Invite to ${esc(c.name)}</h3><p class="nch-muted">People with this link or code can follow your private channel.</p><div class="nch-code-box"><b>${esc(code)}</b></div><div class="nch-row-actions wrap"><button class="nch-btn primary" data-link>${icon("link")}<span>Copy invite link</span></button><button class="nch-btn" data-code>${icon("content_copy")}<span>Copy code</span></button>${st.role === "owner" ? `<button class="nch-btn ghost" data-new>${icon("autorenew")}<span>New code</span></button>` : ""}<button class="nch-btn ghost" data-no>Close</button></div>`);
  sh.el.addEventListener("click", async (e) => {
    if (e.target.closest("[data-no]")) return sh.close();
    if (e.target.closest("[data-link]")) { try { await navigator.clipboard.writeText(channelLink(c.id, code)); toast("Invite link copied"); } catch { toast("Could not copy."); } }
    else if (e.target.closest("[data-code]")) { try { await navigator.clipboard.writeText(code); toast("Code copied"); } catch { toast("Could not copy."); } }
    else if (e.target.closest("[data-new]")) { if (!(await confirmBox("Create a new code?", "The old code and invite links stop working for new followers.", "Create new code", false))) return; const n = newJoinCode(); try { await F.updateDoc(F.doc(db(), "channels", c.id, "private", "meta"), { joinCode: n }); toast("New code created"); sh.close(); openInvite(st); } catch { toast("Could not change the code."); } }
  });
}
async function deleteChannel(infoScreen, st, chanScreen) {
  if (!(await confirmBox("Delete this channel?", `“${st.c.name}” and its posts will no longer be available to anyone. This can’t be undone from the app.`, "Delete channel"))) return;
  try { await F.updateDoc(chRef(st.c.id), { deleted: true, deletedAt: F.serverTimestamp() }); F.deleteDoc(F.doc(db(), "user", me(), "channelRefs", st.c.id)).catch(() => {}); toast("Channel deleted"); infoScreen.close(); chanScreen.close(); }
  catch (e) { console.warn(e); toast("Could not delete the channel."); }
}

/* ---------------- followers management ---------------- */
async function openFollowers(st) {
  const { c } = st, owner = st.role === "owner", s = screen("Followers", { cls: "nch-followers" });
  s.body.innerHTML = `<div class="nch-tabs"><button class="on" data-tab="f">Followers</button><button data-tab="a">Admins</button><button data-tab="b">Banned</button></div><div id="ncFL" class="nch-list"></div>`;
  const list = $("#ncFL", s.el); let tab = "f";
  async function paint() {
    list.innerHTML = stateBox("hourglass_top", "Loading…");
    try {
      if (tab === "a") return await paintAdmins();
      const snap = await F.getDocs(F.query(F.collection(db(), "channels", c.id, tab === "f" ? "followers" : "banned"), F.limit(200)));
      const docs = snap.docs.map((d) => ({ uid: d.id, ...d.data() }));
      if (!docs.length) { list.innerHTML = stateBox(tab === "f" ? "group" : "block", tab === "f" ? "No followers yet." : "Nobody is banned."); return; }
      const users = await Promise.all(docs.slice(0, 100).map((d) => userInfo(d.uid)));
      list.innerHTML = users.map((u, i) => { const d = docs[i], isAdm = (c.admins || []).includes(u.uid);
        return `<div class="nch-person" data-uid="${esc(u.uid)}">${personAva(u)}<div class="nch-card-main"><b>${esc(u.name)}<span class="vb-slot" data-vk="user_${esc(u.uid)}"></span>${isAdm ? ` <em class="nch-tag">Admin</em>` : ""}</b><small>${tab === "f" ? `Followed ${esc(fmtDate(d.followedAt))}` : "Banned"}</small></div>
        <div class="nch-person-act">${tab !== "b" && !owner && (isAdm || u.uid === c.ownerId) ? "" : tab === "b" ? `<button class="nch-btn sm" data-unban>Unban</button>` : `${owner ? `<button class="nch-btn sm ghost" data-admin="${isAdm ? "remove" : "add"}">${isAdm ? "Remove admin" : "Make admin"}</button>` : ""}<button class="nch-iconbtn" data-remove aria-label="Remove follower" title="Remove">${icon("person_remove")}</button><button class="nch-iconbtn" data-ban aria-label="Ban follower" title="Ban">${icon("block")}</button>`}</div></div>`; }).join("") + (docs.length > 100 ? `<p class="nch-muted sm">Showing the first 100 of ${docs.length}+.</p>` : "");
      window.NFVerify?.decorate?.(list);
    } catch (e) { console.warn(e); list.innerHTML = stateBox("error", "The list could not be loaded.", e.code === "permission-denied" ? "Only channel admins can see this." : "Check your connection."); }
  }
  /* Read from the channel itself, so an admin who stopped following is still listed and can be removed. */
  async function paintAdmins() {
    const ids = [c.ownerId, ...(c.admins || [])], users = await Promise.all(ids.map((u) => userInfo(u)));
    if (tab !== "a") return;
    list.innerHTML = users.map((u, i) => `<div class="nch-person" data-uid="${esc(u.uid)}">${personAva(u)}<div class="nch-card-main"><b>${esc(u.name)}<span class="vb-slot" data-vk="user_${esc(u.uid)}"></span></b><small>${i ? "Posts and manages followers" : "Owner · full control"}</small></div>
      <div class="nch-person-act">${i && owner ? `<button class="nch-btn sm ghost" data-admin="remove">Remove admin</button>` : ""}</div></div>`).join("")
      + `<p class="nch-muted sm">${owner ? "To add an admin, open Followers and tap Make admin. " : ""}Only the owner can change channel info, privacy and admins, or delete the channel.</p>`;
    window.NFVerify?.decorate?.(list);
  }
  s.el.addEventListener("click", async (e) => {
    const t = e.target.closest("[data-tab]"); if (t) { tab = t.dataset.tab; $$(".nch-tabs button", s.el).forEach((b) => b.classList.toggle("on", b === t)); return paint(); }
    const row = e.target.closest(".nch-person"); if (!row) return; const uid = row.dataset.uid, u = await userInfo(uid);
    try {
      if (e.target.closest("[data-remove]")) { if (!(await confirmBox("Remove follower?", `${u.name} will stop following. They can follow again.`, "Remove"))) return; await F.deleteDoc(F.doc(db(), "channels", c.id, "followers", uid)); toast("Follower removed"); }
      else if (e.target.closest("[data-ban]")) { if (!(await confirmBox("Ban this person?", `${u.name} will be removed and can’t follow this channel again.`, "Ban"))) return; const b = F.writeBatch(db()); b.set(F.doc(db(), "channels", c.id, "banned", uid), { uid, by: me(), at: F.serverTimestamp() }); b.delete(F.doc(db(), "channels", c.id, "followers", uid)); if (owner && (c.admins || []).includes(uid)) b.update(chRef(c.id), { admins: F.arrayRemove(uid) }); await b.commit(); c.admins = (c.admins || []).filter((x) => x !== uid); toast("Person banned"); }
      else if (e.target.closest("[data-unban]")) { await F.deleteDoc(F.doc(db(), "channels", c.id, "banned", uid)); toast("Unbanned"); }
      else if (e.target.closest("[data-admin]")) { const add = e.target.closest("[data-admin]").dataset.admin === "add"; if (add && (c.admins || []).length >= 20) return toast("A channel can have up to 20 admins."); await F.updateDoc(chRef(c.id), { admins: add ? F.arrayUnion(uid) : F.arrayRemove(uid) }); c.admins = add ? [...(c.admins || []), uid] : (c.admins || []).filter((x) => x !== uid); toast(add ? `${u.name} is now an admin` : "Admin removed"); }
      paint();
    } catch (er) { console.warn(er); toast(er.code === "permission-denied" ? "You don’t have permission to do that." : "That didn’t work. Please try again."); }
  });
  paint();
}

/* ================= links: ?ch=CH…&k=code ================= */
window.netChatOpenChannel = openChannel;
window.netChatOpenChannels = openDiscover;
window.netChatCreateChannel = openCreate;
(async function deepLink() {
  try { const u = new URL(location.href), ch = u.searchParams.get("ch"), k = u.searchParams.get("k"); if (ch) { sessionStorage.setItem("nx:pendingChannel", JSON.stringify({ id: ch.toUpperCase(), code: k || "" })); u.searchParams.delete("ch"); u.searchParams.delete("k"); history.replaceState(null, "", u.pathname + (u.search || "") + u.hash); } } catch { /* ignore */ }
  let p = null; try { p = JSON.parse(sessionStorage.getItem("nx:pendingChannel") || "null"); } catch { /* ignore */ }
  if (!p || !ID_RE.test(p.id)) return;
  for (let i = 0; i < 90 && !(me() && db()); i++) await new Promise((r) => setTimeout(r, 1000));
  if (!(me() && db())) return;
  try { sessionStorage.removeItem("nx:pendingChannel"); } catch { /* ignore */ }
  openChannel(p.id, { code: p.code });
})();

/* ================= boot ================= */
(function boot() {
  let tries = 0;
  const t = setInterval(() => {
    tries++;
    if (mountEntry() && me() && db()) { listenMine(); clearInterval(t); }
    if (tries > 240) clearInterval(t);
  }, 500);
})();
