/* NetChat Live Rooms, stage 1: create, discover, join, listen, speak (host), mute, leave, end.
   Firestore liveRooms/{id} holds the room; the netchat-calls Worker checks access and issues LiveKit passes. */
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
const { arrayRemove, doc, collection, addDoc, deleteDoc, setDoc, updateDoc, getDoc, getDocs, onSnapshot, query, where, serverTimestamp, arrayUnion } = F;

const API = window.NETCHAT_ROOMS_API || "https://netchat-calls.netchat37.workers.dev";
const SDK_URL = "https://cdn.jsdelivr.net/npm/livekit-client@2.15.0/dist/livekit-client.umd.min.js";
const CATEGORIES = ["General", "Entertainment", "Music", "Education", "Technology", "Business", "Sports", "Questions & answers", "Interviews", "Other"];
const REACTIONS = ["👏", "❤️", "😂", "🔥", "👍"];
const STALE_MS = 90000;
const GIFTS = ["🌹", "🎁", "💎", "👑", "🏆"];       // free: no money and no balance
const LANGUAGES = ["English", "Pidgin", "Igbo", "Yoruba", "Hausa", "French", "Other"];
const https = (u) => (/^https:\/\/[^"'\s]+$/.test(u || "") ? u : "");
const startOf = (d) => ms(d.startedAt || d.createdAt);
const stamp = (t) => new Date(ms(t)).toLocaleString([], { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
let follows = new Set(), reminders = new Set(), reminded = new Set();
const alertRoom = (roomId, kind, uids) => { window.NCPush?.notifyRoom?.(roomId, kind, uids)?.catch?.(() => {}); };   // a room whose host has been silent this long is not shown

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const db = () => window.netChatDB;
const me = () => window.netChatAuthUser?.uid || null;
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const ms = (t) => t?.toMillis?.() ?? Date.now();
const profiles = new Map();
async function profile(uid) {
  if (!profiles.has(uid)) {
    const d = (await getDoc(doc(db(), "user", uid)).catch(() => null))?.data() || {};
    profiles.set(uid, { name: d.userFullname || "NetChat user", photo: /^https:\/\//.test(d.profileImage || "") ? d.profileImage : "" });
  }
  return profiles.get(uid);
}
const avatar = (p) => p.photo ? `<img class="nl-av" src="${esc(p.photo)}" alt="">` : `<span class="nl-av">${esc((p.name || "?")[0].toUpperCase())}</span>`;

let root = null, watchers = [], rooms = new Map(), filter = "All", search = "", live = null, listTimer = 0, joining = false;

function toast(text) {
  const el = document.createElement("div"); el.className = "nl-toast"; el.textContent = text; el.setAttribute("role", "status");
  document.body.appendChild(el); setTimeout(() => el.remove(), 4000);
}
function view(html) {
  if (!root) { root = document.createElement("section"); root.id = "ncLive"; root.setAttribute("aria-label", "Live Rooms"); document.body.appendChild(root); }
  root.hidden = false; root.innerHTML = html;
}
const header = (title, extra = "") => `<div class="nl-head"><button class="nl-icon" data-act="back" aria-label="Back">${icon("arrow_back")}</button><h2>${title}</h2>${extra}</div>`;
function stopWatching() { watchers.forEach((u) => u()); watchers = []; clearInterval(listTimer); }
function close() { stopWatching(); if (root) root.hidden = true; }

/* ---------- permissions, asked when Live Rooms is opened ---------- */
let asking = false;
async function askPermissions() {
  try {   // shows the phone's microphone question if not already allowed; the mic is released at once
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
  } catch { toast("Microphone is off. You can still listen, but you need it to host a room."); }
  try {   // after the microphone, so the two questions never collide
    const native = window.NetChatPushNative;
    if (native) { if (!JSON.parse(native.getPushInfo()).notificationsEnabled) native.requestNotificationPermission(); }
    else if (window.Notification?.permission === "default") await Notification.requestPermission();
  } catch (e) { console.warn("Live Rooms: notification question failed", e); }
}
async function enter() {
  if (!open4me || asking) return;
  if (live) return showRoom();
  asking = true;
  try { await askPermissions(); } finally { asking = false; }
  openList();
}

/* keep the screen on while in a room; the phone releases this whenever the app is hidden */
let wake = null;
const screenOn = (on) => { try { window.NetChatPushNative?.setKeepScreenOn?.(on); } catch { /* older app */ } };
async function keepAwake() {
  try {
    if (!live || (wake && !wake.released) || document.visibilityState !== "visible") return;
    const lock = await navigator.wakeLock?.request("screen");
    if (live) wake = lock; else lock?.release();
  } catch { /* not supported, or refused by battery saver */ }
}
function letSleep() { screenOn(false); wake?.release().catch(() => {}); wake = null; }
document.addEventListener("visibilitychange", keepAwake);

/* ---------- discovery ---------- */
function openList() {
  if (!me()) return toast("Sign in first.");
  if (live) return showRoom();
  stopWatching(); rooms = new Map();
  view(`${header("Live Rooms", `<button class="nl-primary" data-act="new">${icon("add")} Create</button>`)}
    <input class="nl-input nl-search" type="search" placeholder="Search rooms" value="${esc(search)}">
    <div class="nl-chips">${["All", ...CATEGORIES].map((c) => `<button data-cat="${esc(c)}" class="${c === filter ? "on" : ""}">${esc(c)}</button>`).join("")}</div>
    <div class="nl-body" id="nlList"><p class="nl-empty">Loading rooms…</p></div>`);
  const seen = [new Map(), new Map(), new Map()];
  for (const [name, field, set] of [["liveFollows", "followerId", (v) => { follows = v; }], ["liveReminders", "uid", (v) => { reminders = v; }]])
    watchers.push(onSnapshot(query(collection(db(), name), where(field, "==", me())), (snap) => { set(new Set(snap.docs.map((d) => d.data()[name === "liveFollows" ? "hostId" : "roomId"]))); drawList(); }, (e) => console.warn(name, e)));
  const queries = [
    query(collection(db(), "liveRooms"), where("visibility", "==", "public"), where("status", "==", "live")),
    query(collection(db(), "liveRooms"), where("invited", "array-contains", me())),
    query(collection(db(), "liveRooms"), where("visibility", "==", "public"), where("status", "==", "scheduled"))];
  queries.forEach((q, i) => watchers.push(onSnapshot(q, (snap) => {
    seen[i] = new Map(snap.docs.map((d) => [d.id, d.data({ serverTimestamps: "estimate" })]));
    rooms = new Map([...seen[0], ...seen[1], ...seen[2]]); drawList();
  }, (e) => { console.warn("Live Rooms", e); const el = root.querySelector("#nlList"); if (el) el.innerHTML = `<p class="nl-empty">Couldn’t load rooms. Check your connection and the database rules.</p>`; })));
  listTimer = setInterval(drawList, 15000);
}
async function card(id, r) {
  const p = await profile(r.hostId), mine = r.hostId === me(), lock = r.visibility === "private" ? icon("lock") : "";
  const art = https(r.cover) ? `<img class="nl-cover" src="${esc(r.cover)}" alt="">` : avatar(p);
  const text = `<span class="nl-card-text"><b>${esc(r.title)}</b><small>${esc(p.name)} · ${esc(r.category)}${r.language ? " · " + esc(r.language) : ""}</small>`;
  if (r.status === "live") return `<button class="nl-card" data-room="${esc(id)}">${art}${text}</span><span class="nl-card-side"><em class="nl-live">LIVE</em><small>${lock}${icon("headphones")} ${Number(r.listenerCount) || 0}</small></span></button>`;
  if (r.status === "scheduled") return `<div class="nl-card">${art}${text}<small>${lock}${esc(stamp(r.startsAt))}</small></span><span class="nl-card-side">${mine
    ? `<button class="nl-primary" data-start="${esc(id)}">Start now</button><button class="nl-plain" data-cancel="${esc(id)}">Cancel</button>`
    : `<button class="nl-plain" data-remind="${esc(id)}">${icon(reminders.has(id) ? "notifications_active" : "notifications_none")} ${reminders.has(id) ? "Reminder on" : "Remind me"}</button>`}</span></div>`;
  const t = r.stats || {};
  return `<div class="nl-card">${art}${text}<small>${esc(stamp(r.endedAt || r.createdAt))}</small><small>${t.minutes || 0} min · ${t.listeners || 0} listeners · peak ${t.peak || 0} · ${t.speakers || 0} speakers · ${t.reactions || 0} reactions · ${t.gifts || 0} gifts</small></span></div>`;
}
async function drawList() {
  const box = root?.querySelector("#nlList"); if (!box) return;
  const match = ([, r]) => (filter === "All" || r.category === filter) && `${r.title} ${r.description}`.toLowerCase().includes(search.toLowerCase());
  const all = [...rooms];
  const open = all.filter((x) => x[1].status === "live" && Date.now() - ms(x[1].lastSeen) < STALE_MS && match(x)).sort((a, b) => b[1].listenerCount - a[1].listenerCount);
  const following = open.filter(([, r]) => follows.has(r.hostId));
  const trending = open.filter((x) => !following.includes(x) && x[1].visibility === "public" && x[1].listenerCount >= 3).slice(0, 3);
  const rest = open.filter((x) => !following.includes(x) && !trending.includes(x));
  const upcoming = all.filter((x) => x[1].status === "scheduled" && ms(x[1].startsAt) > Date.now() - 3600000 && match(x)).sort((a, b) => ms(a[1].startsAt) - ms(b[1].startsAt));
  const past = all.filter((x) => x[1].status === "ended" && x[1].hostId === me() && x[1].stats && match(x)).sort((a, b) => ms(b[1].createdAt) - ms(a[1].createdAt)).slice(0, 5);
  for (const [id, r] of upcoming) if (reminders.has(id) && !reminded.has(id) && ms(r.startsAt) - Date.now() < 600000) { reminded.add(id); toast(`“${r.title}” starts soon.`); }
  const sections = await Promise.all([["From people you follow", following], ["Trending", trending], ["Live now", rest], ["Upcoming", upcoming], ["Your past rooms", past]]
    .filter(([, list]) => list.length).map(async ([name, list]) => `<h4>${name}</h4>` + (await Promise.all(list.map(([id, r]) => card(id, r)))).join("")));
  if (box.isConnected) box.innerHTML = sections.join("") || `<p class="nl-empty">No rooms here yet. Tap <b>Create</b> to start one.</p>`;
}
async function listAction(b) {
  const id = b.dataset.start || b.dataset.cancel || b.dataset.remind, ref = doc(db(), "liveRooms", id);
  try {
    if (b.dataset.start) { await updateDoc(ref, { status: "live", startedAt: serverTimestamp(), lastSeen: serverTimestamp() }); alertRoom(id, "live"); join(id); }
    else if (b.dataset.cancel) { await updateDoc(ref, { status: "ended", endedAt: serverTimestamp() }); toast("Scheduled room cancelled."); }
    else if (reminders.has(id)) await deleteDoc(doc(db(), "liveReminders", `${me()}_${id}`));
    else { await setDoc(doc(db(), "liveReminders", `${me()}_${id}`), { uid: me(), roomId: id, createdAt: serverTimestamp() }); toast("You’ll be told when it starts."); }
  } catch (e) { console.warn(e); toast("That didn’t work. Publish the newest Firebase rules."); }
}
/* host statistics: counted from what really happened while the host was connected */
function count(s) {
  if (!s.host) return;
  const t = s.stats ||= { people: new Set(), speakers: new Set(), peak: 0, seen: new Set(), reactions: 0, gifts: 0, messages: 0 };
  const others = [...s.room.remoteParticipants.values()];
  others.forEach((p) => { t.people.add(p.identity); if (p.permissions?.canPublish) t.speakers.add(p.identity); });
  t.peak = Math.max(t.peak, others.length);
  (s.messages || []).forEach((m) => { if (t.seen.has(m.id)) return; t.seen.add(m.id); if (m.kind === "react") t.reactions++; else if (m.kind === "gift") t.gifts++; else t.messages++; });
}
const summary = (s) => { const t = s.stats; return { minutes: Math.round((Date.now() - startOf(s.data)) / 60000), listeners: t.people.size, peak: t.peak, speakers: t.speakers.size, reactions: t.reactions, gifts: t.gifts, messages: t.messages }; };

/* ---------- create + invite ---------- */
async function contacts(exclude = []) {
  const snap = await getDocs(collection(db(), "user", me(), "contacts"));
  return Promise.all(snap.docs.map((d) => d.id).filter((u) => !exclude.includes(u)).map(async (u) => ({ uid: u, ...(await profile(u)) })));
}
const contactRows = (list) => list.map((c) => `<label class="nl-person">${avatar(c)}<span>${esc(c.name)}</span><input type="checkbox" value="${esc(c.uid)}"></label>`).join("") || `<p class="nl-empty">No contacts to invite.</p>`;
function openCreate() {
  stopWatching();
  view(`${header("Create room")}<form class="nl-body nl-form">
    <label>Title<input class="nl-input" name="title" maxlength="60" minlength="3" required></label>
    <label>Description<textarea class="nl-input" name="description" maxlength="300" rows="3"></textarea></label>
    <label>Category<select class="nl-input" name="category">${CATEGORIES.map((c) => `<option>${esc(c)}</option>`).join("")}</select></label>
    <label>Who can join<select class="nl-input" name="visibility"><option value="public">Public: any NetChat user</option><option value="private">Private: only people I invite</option></select></label>
    <div id="nlInvitees" hidden></div>
    <label>Language<select class="nl-input" name="language">${LANGUAGES.map((c) => `<option>${c}</option>`).join("")}</select></label>
    <label>Room rules (optional)<textarea class="nl-input" name="rules" maxlength="500" rows="2"></textarea></label>
    <label>Cover image (optional)<input class="nl-input" type="file" name="cover" accept="image/*"></label>
    <label>Schedule for later (optional)<input class="nl-input" type="datetime-local" name="when"></label>
    <label><input type="checkbox" name="nochat"> Turn listener chat off</label>
    <label><input type="checkbox" name="nohands"> Do not allow raised hands</label>
    <button class="nl-plain wide" type="button" data-act="preview">${icon("visibility")} Preview</button>
    <button class="nl-primary wide" type="submit">${icon("mic")} Start room</button></form>`);
  const form = root.querySelector("form"), box = root.querySelector("#nlInvitees");
  form.visibility.onchange = async () => {
    box.hidden = form.visibility.value !== "private";
    if (!box.hidden && !box.innerHTML) box.innerHTML = contactRows(await contacts());
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const title = form.title.value.trim(); if (title.length < 3) return toast("Give the room a title.");
    const invited = form.visibility.value === "private" ? [...box.querySelectorAll("input:checked")].map((i) => i.value) : [];
    const ref = doc(collection(db(), "liveRooms")), button = form.querySelector("[type=submit]");
    button.disabled = true;
    const when = form.when.value ? new Date(form.when.value) : null;
    if (when && !(when.getTime() > Date.now())) { button.disabled = false; return toast("Choose a time in the future."); }
    try {
      let cover = "";
      const file = form.cover.files[0];
      if (file) {
        if (!file.type.startsWith("image/") || file.size > 5e6) throw new Error("Choose an image under 5 MB");
        const up = await window.netChatUploadMedia(file, () => {}); cover = https(typeof up === "string" ? up : up?.secure_url || up?.url) || "";
      }
      await setDoc(ref, { hostId: me(), title, description: form.description.value.trim(), category: form.category.value, visibility: form.visibility.value,
        status: when ? "scheduled" : "live", ...(when ? { startsAt: F.Timestamp.fromDate(when) } : {}), cover, rules: form.rules.value.trim(), language: form.language.value, invited: [me(), ...invited].slice(0, 100), listenerCount: 0, createdAt: serverTimestamp(), lastSeen: serverTimestamp() });
    } catch (err) { console.warn(err); button.disabled = false; return toast("Couldn’t create the room. " + (err.message || "")); }
    if (form.nochat.checked || form.nohands.checked) await updateDoc(ref, { chatOn: !form.nochat.checked, handsOn: !form.nohands.checked }).catch(() => {});
    if (invited.length) alertRoom(ref.id, "invite", invited);
    if (when) { toast("Room scheduled."); return openList(); }
    alertRoom(ref.id, "live"); join(ref.id);
  };
}
async function openInvite() {
  const s = live, list = await contacts(s.data.invited);
  const already = await Promise.all((s.data.invited || []).filter((u) => u !== me()).map(async (u) => ({ uid: u, ...(await profile(u)) })));
  const sheet = document.createElement("div"); sheet.className = "nl-sheet";
  sheet.innerHTML = `<h3>Invite to this room</h3><div class="nl-sheet-list">${contactRows(list)}${already.length ? "<h4>Invited</h4>" + already.map((c) => `<div class="nl-person">${avatar(c)}<span>${esc(c.name)}</span><i data-uninvite="${esc(c.uid)}">Cancel invite</i></div>`).join("") : ""}</div><button class="nl-primary wide">Invite</button><button class="nl-plain wide">Cancel</button>`;
  root.appendChild(sheet);
  const [ok, cancel] = sheet.querySelectorAll("button");
  cancel.onclick = () => sheet.remove();
  sheet.querySelectorAll("[data-uninvite]").forEach((el) => { el.onclick = async () => {
    const uid = el.dataset.uninvite;
    try { await updateDoc(doc(db(), "liveRooms", s.id), { invited: arrayRemove(uid) }); await api("/moderate", s.id, { uid }).catch(() => {}); el.closest(".nl-person").remove(); toast("Invitation cancelled."); }
    catch { toast("Couldn’t cancel the invitation."); }
  }; });
  ok.onclick = async () => {
    const uids = [...sheet.querySelectorAll("input:checked")].map((i) => i.value); sheet.remove();
    if (!uids.length) return;
    try { await updateDoc(doc(db(), "liveRooms", s.id), { invited: arrayUnion(...uids) }); alertRoom(s.id, "invite", uids); toast("Invited. They’ll see the room in Live Rooms."); }
    catch { toast("Couldn’t send the invitation."); }
  };
}

/* ---------- the room ---------- */
let sdk = null;
function loadSdk() {
  if (window.LivekitClient) return Promise.resolve(window.LivekitClient);
  return sdk ||= new Promise((ok, no) => {
    const el = document.createElement("script"); el.src = SDK_URL;
    el.onload = () => ok(window.LivekitClient); el.onerror = () => { sdk = null; el.remove(); no(new Error("Could not load the audio library")); };
    document.head.appendChild(el);
  });
}
async function api(path, roomId, extra = {}) {
  const res = await fetch(API + path, { method: "POST", headers: { Authorization: "Bearer " + await window.netChatAuthUser.getIdToken(), "Content-Type": "application/json" }, body: JSON.stringify({ roomId, ...extra }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "The room server did not respond");
  return data;
}
async function join(id) {
  if (!open4me) return toast("Live Rooms are not available yet.");
  if (live || joining) return showRoom();
  if (window.NetChatCalls?.isActive()) return toast("Finish your call before joining a room.");
  joining = true; stopWatching();
  view(`${header("Live Room")}<div class="nl-body"><p class="nl-empty">Joining…</p></div>`);
  let s = null, mine = false;
  try {
    const snap = await getDoc(doc(db(), "liveRooms", id)); if (!snap.exists()) throw new Error("This room no longer exists");
    const data = snap.data({ serverTimestamps: "estimate" });
    mine = data.hostId === me();
    const [LK, pass, hostProfile] = await Promise.all([loadSdk(), api("/room", id), profile(data.hostId)]);
    const room = new LK.Room(), E = LK.RoomEvent;
    s = live = { id, data, room, host: pass.host, hostProfile, speaking: new Set(), audio: new Set(), endsAt: startOf(data) + pass.maxMinutes * 60000, hostGone: 0, status: "" };
    const on = (fn) => (...a) => { if (live === s) fn(...a); };
    room.on(E.ParticipantConnected, on(changed)).on(E.ParticipantDisconnected, on(changed))
      .on(E.ParticipantPermissionsChanged, on((before, p) => {
        if (p === room.localParticipant && canSpeak(p) !== !!before?.canPublish) { toast(canSpeak(p) ? "You can speak now. Tap Unmute." : "You’re back with the listeners."); if (!canSpeak(p)) p.setMicrophoneEnabled(false).catch(() => {}); }
        changed();
      }))
      .on(E.TrackMuted, on(changed)).on(E.TrackUnmuted, on(changed)).on(E.TrackPublished, on(changed))
      .on(E.TrackSubscribed, on((track) => { if (track.kind !== "audio") return; const el = track.attach(); el.hidden = true; document.body.appendChild(el); s.audio.add(el); changed(); }))
      .on(E.TrackUnsubscribed, on((track) => track.detach().forEach((el) => { el.remove(); s.audio.delete(el); })))
      .on(E.ActiveSpeakersChanged, on((who) => { s.speaking = new Set(who.map((p) => p.identity)); renderRoom(); }))
      .on(E.AudioPlaybackStatusChanged, on(renderRoom))
      .on(E.Reconnecting, on(() => { s.status = "Reconnecting…"; renderRoom(); })).on(E.Reconnected, on(() => { s.status = ""; changed(); }))
      .on(E.Disconnected, on(() => end("You were disconnected from the room.")));
    await room.connect(pass.url, pass.token);
    if (live !== s) return room.disconnect();
    watchers.push(onSnapshot(doc(db(), "liveRooms", id), on((d) => {
      if (!d.exists() || d.data().status !== "live") return end("The host ended the room.", false);
      s.data = d.data({ serverTimestamps: "estimate" });
      if (!s.host && (s.data.banned || []).includes(me())) return end("You were removed from this room.", false);
      watchHands(s); renderRoom();
    }), on(() => end("You no longer have access to this room.", false))));
    watchRoom(s); if (!s.host) getDoc(doc(db(), "liveFollows", `${me()}_${s.data.hostId}`)).then((d) => { if (d.exists()) { follows.add(s.data.hostId); renderRoom(); } }).catch(() => {}); screenOn(true); keepAwake(); s.timer = setInterval(tick, 1000); if (s.host) { s.beat = setInterval(heartbeat, 30000); heartbeat(); }
    changed();
  } catch (e) {
    console.warn("Live Rooms: join failed", e);
    s?.room.disconnect(); live = null;
    if (mine) await updateDoc(doc(db(), "liveRooms", id), { status: "ended", endedAt: serverTimestamp() }).catch(() => {});
    toast("Couldn’t join the room. " + (e.message || "")); joining = false; return openList();
  } finally { joining = false; }
}
const listeners = (s) => [...s.room.remoteParticipants.values()].filter((p) => p.identity !== s.data.hostId);
const listenerTotal = (s) => listeners(s).length + (s.host ? 0 : 1);
function heartbeat() { const s = live; if (s?.host) updateDoc(doc(db(), "liveRooms", s.id), { lastSeen: serverTimestamp(), listenerCount: listenerTotal(s) }).catch(() => {}); }
function changed() {
  const s = live; if (!s) return;
  renderRoom();
  if (s.host) { count(s); clearTimeout(s.countTimer); s.countTimer = setTimeout(heartbeat, 2000); }
}
function tick() {
  const s = live; if (!s) return;
  if (window.NetChatCalls?.isActive()) return end("You left the room for a call.");
  if (Date.now() >= s.endsAt) return end("The room reached its time limit.");
  if (!s.host && !s.room.remoteParticipants.has(s.data.hostId)) { if (++s.hostGone >= 60) return end("The host has left.", false); } else s.hostGone = 0;
  const el = root?.querySelector("#nlTime"); if (el) el.textContent = duration(s);
}
const duration = (s) => { const t = Math.max(0, Math.floor((Date.now() - startOf(s.data)) / 1000)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
/* ---------- safety: moderators, remove, ban, reports ---------- */
const isMod = (s, uid = me()) => (s.data.mods || []).includes(uid);
const staff = (s) => s.host || isMod(s);
const roomDoc = (s) => doc(db(), "liveRooms", s.id);
function sheet(title, html) {
  root.querySelector(".nl-sheet")?.remove();
  const el = document.createElement("div"); el.className = "nl-sheet";
  el.innerHTML = `<h3>${esc(title)}</h3><div class="nl-sheet-list">${html}</div><button class="nl-plain wide" data-act="close-sheet">Close</button>`;
  root.appendChild(el);
}
async function personSheet(uid) {
  const s = live, p = await profile(uid); if (live !== s) return;
  const person = s.room.remoteParticipants.get(uid), b = (act, ic, label) => `<button class="nl-action" data-mod="${act}" data-uid="${esc(uid)}">${icon(ic)} ${label}</button>`;
  const mayAct = uid !== s.data.hostId && (s.host || (isMod(s) && !isMod(s, uid)));
  sheet(p.name, (mayAct ? (person && canSpeak(person) ? b("mute", "mic_off", "Move to listeners") : "") + b("remove", "person_remove", "Remove from room") + b("ban", "block", "Ban from this room") : "")
    + (s.host && person && !canSpeak(person) ? b("speak", "mic", "Invite to speak") : "") + (s.host && !isMod(s, uid) ? b("cohost", "stars", "Make co-host") : "") + (s.host ? b("mod", "shield", isMod(s, uid) ? "Remove as moderator" : "Make moderator") : "") + b("report", "flag", "Report"));
}
function reportSheet(targetUid, message = "") {
  sheet(targetUid ? "Report this person" : "Report this room", ["Abuse or bullying", "Hate speech", "Sexual content", "Scam or spam", "Something else"]
    .map((why) => `<button class="nl-action" data-reason="${why}" data-uid="${esc(targetUid)}" data-message="${esc(message)}">${why}</button>`).join(""));
}
async function safetyAction(b) {
  const s = live; if (!s) return;
  const { mod, uid, reason } = b.dataset;
  root.querySelector(".nl-sheet")?.remove();
  try {
    if (reason) {
      await addDoc(collection(db(), "liveReports"), { roomId: s.id, reporterId: me(), targetUid: uid, message: (b.dataset.message || "").slice(0, 300), reason, status: "open", createdAt: serverTimestamp() });
      toast("Report sent to the NetChat team.");
    } else if (mod === "report") reportSheet(uid);
    else if (mod === "speak") { await api("/speaker", s.id, { uid, allow: true }); toast("Invited to speak. Their mic stays off until they tap Unmute."); }
    else if (mod === "cohost") { if ((s.data.mods || []).length >= 5) return toast("A room can have 5 moderators."); await updateDoc(roomDoc(s), { mods: [...(s.data.mods || []), uid] }); await api("/speaker", s.id, { uid, allow: true }); toast("Co-host added."); }
    else if (mod === "mute") await api("/speaker", s.id, { uid, allow: false });
    else if (mod === "remove") { await api("/moderate", s.id, { uid }); toast("Removed from the room."); }
    else if (mod === "ban") { await updateDoc(roomDoc(s), { banned: arrayUnion(uid) }); await api("/moderate", s.id, { uid }); toast("Banned from this room."); }
    else if (mod === "mod") {
      const has = isMod(s, uid), list = (s.data.mods || []).filter((x) => x !== uid);
      if (!has && list.length >= 5) return toast("A room can have 5 moderators.");
      await updateDoc(roomDoc(s), { mods: has ? list : [...list, uid] }); toast(has ? "Moderator removed." : "Moderator added.");
    }
  } catch (e) { console.warn("Live Rooms", e); toast(/permission/i.test(`${e.code} ${e.message}`) ? "Not allowed by the database. Publish the newest Firebase rules." : e.message || "That didn’t work."); }
}
/* the host and moderators see raised hands; started again if I become a moderator */
function watchHands(s) {
  if (!staff(s)) { s.stopHands?.(); s.stopHands = null; s.hands = []; return; }
  if (s.stopHands) return;
  s.stopHands = onSnapshot(collection(db(), "liveRooms", s.id, "requests"), (snap) => {
    if (live !== s) return;
    const next = snap.docs.map((d) => d.id);
    if (next.some((u) => !(s.hands || []).includes(u))) toast("Someone raised their hand.");
    s.hands = next; renderRoom();
  }, (e) => console.warn("Live Rooms hands", e));
  watchers.push(s.stopHands);
}

/* ---------- room screen: the frame is built once, so typing and scrolling survive updates ---------- */
const canSpeak = (p) => !!p?.permissions?.canPublish;
function frame(s) {
  view(`<div class="nl-head"><button class="nl-icon" data-act="back" aria-label="Back">${icon("expand_more")}</button><h2><em class="nl-live">LIVE</em> <span id="nlTime">${duration(s)}</span></h2>
      <button class="nl-exit" data-act="leave">${icon("logout")} ${s.host ? "End room" : "Leave"}</button></div>
    <div class="nl-body" id="nlRoom" data-room-id="${esc(s.id)}"><div id="nlTop"></div><div id="nlHands"></div><div id="nlPeople"></div><div id="nlChat"></div></div>
    <div class="nl-pop" id="nlEmoji" hidden>${REACTIONS.map((r) => `<button data-react="${r}" aria-label="React ${r}">${r}</button>`).join("")}</div>
    <div class="nl-menu" id="nlMore" hidden></div>
    <div class="nl-dock"><form class="nl-say"><input name="text" maxlength="300" placeholder="Say something" autocomplete="off"><button aria-label="Send">${icon("send")}</button></form><div id="nlBar"></div></div>`);
  root.querySelector(".nl-say").onsubmit = (e) => {
    e.preventDefault(); const input = e.target.text, text = input.value.trim(); if (!text) return;
    input.value = ""; post("chat", text).catch(() => { input.value = text; toast("Couldn’t send the message."); });
  };
  drawChat(s);
}
const post = (kind, text) => addDoc(collection(db(), "liveRooms", live.id, "messages"), { uid: me(), kind, text, createdAt: serverTimestamp() });
function put(id, html) { const el = root?.querySelector("#" + id); if (el && el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; } }
let drawing = 0;
function showRoom() { if (root) root.hidden = false; return renderRoom(); }
async function renderRoom() {
  const s = live; if (!s || !root || root.hidden) return;
  if (root.querySelector("#nlRoom")?.dataset.roomId !== s.id) frame(s);
  const turn = ++drawing, local = s.room.localParticipant, chatOn = s.data.chatOn !== false;
  const all = [local, ...s.room.remoteParticipants.values()].map((p) => ({ p, uid: p === local ? me() : p.identity }));
  const info = new Map(await Promise.all(all.map(async (x) => [x.uid, await profile(x.uid)])));
  const hands = await Promise.all((s.hands || []).filter((u) => info.has(u)).map(async (u) => ({ u, ...(await profile(u)) })));
  if (turn !== drawing || live !== s) return;
  const host = all.find((x) => x.uid === s.data.hostId), others = all.filter((x) => x.uid !== s.data.hostId);
  const speakers = others.filter((x) => canSpeak(x.p)), audience = others.filter((x) => !canSpeak(x.p));
  const micOn = !!host?.p.isMicrophoneEnabled;
  const person = (x) => `<div ${x.uid === me() ? "" : `data-person="${esc(x.uid)}"`}>${avatar(info.get(x.uid))}<small>${isMod(s, x.uid) ? "🛡️ " : ""}${esc(info.get(x.uid).name)}</small></div>`;
  put("nlTop", `<div class="nl-card-top"><h3 class="nl-title">${esc(s.data.title)}</h3><p class="nl-meta">${esc(s.data.category)} · ${s.data.visibility === "private" ? "Private" : "Public"}</p>
    ${s.data.description ? `<p class="nl-desc">${esc(s.data.description)}</p>` : ""}${s.data.rules ? `<p class="nl-desc">${icon("gavel")} ${esc(s.data.rules)}</p>` : ""}</div>
    ${s.host && !micOn ? `<p class="nl-warn">Your mic is off. Tap <b>Start mic</b> so people can hear you.</p>` : ""}${s.status ? `<p class="nl-warn">${esc(s.status)}</p>` : ""}`);
  put("nlHands", hands.length && staff(s) ? `<h4>Raised hands (${hands.length})</h4>` + hands.map((h) => `<div class="nl-person">${avatar(h)}<span>${esc(h.name)}</span>
      <button class="nl-primary" data-approve="${esc(h.u)}">Approve</button><button class="nl-plain" data-reject="${esc(h.u)}">Reject</button></div>`).join("") : "");
  const seat = (uid, p, role, mic, extra = "") => `<div ${uid === me() ? "" : `data-person="${esc(uid)}"`} class="nl-seat ${mic && s.speaking.has(uid) ? "talking" : ""}">${avatar(p)}<i>${icon(mic ? "mic" : "mic_off")}</i><b>${esc(p.name)}</b><small>${role}</small>${extra}</div>`;
  put("nlPeople", `<div class="nl-stage">${seat(s.data.hostId, s.hostProfile, host ? "Host" : "Host · away", micOn)}${speakers.map((x) => seat(x.uid, info.get(x.uid), isMod(s, x.uid) ? "Moderator" : "Speaker", x.p.isMicrophoneEnabled,
      staff(s) ? `<button class="nl-remove" data-unstage="${esc(x.uid)}">Remove</button>` : "")).join("")}</div>
    <h4>Listeners (${audience.length})</h4><div class="nl-row">${audience.map(person).join("") || `<p class="nl-meta">No listeners yet.</p>`}</div>`);
  const btn = (act, ic, label, cls = "") => `<button class="${cls}" data-act="${act}">${icon(ic)}<span>${label}</span></button>`;
  const speaking = s.host || canSpeak(local), share = s.data.visibility === "public" ? btn("share", "share", "Share") : "";
  const main = speaking ? btn("mic", local.isMicrophoneEnabled ? "mic" : "mic_off", local.isMicrophoneEnabled ? "Mute" : s.host ? "Start mic" : "Unmute", local.isMicrophoneEnabled ? "on" : "")
    : s.data.handsOn !== false ? btn("hand", "back_hand", s.raised ? "Lower hand" : "Raise hand", s.raised ? "on" : "") : "";
  const extras = (s.host ? btn("chat", chatOn ? "chat" : "speaker_notes_off", chatOn ? "Turn chat off" : "Turn chat on") + btn("hands", "back_hand", s.data.handsOn === false ? "Allow raised hands" : "Stop raised hands")
      + (s.data.visibility === "private" ? btn("invite", "person_add", "Invite people") : share) : speaking ? btn("unstage", "arrow_downward", "Leave stage") + share : "");
  put("nlBar", (s.room.canPlaybackAudio === false ? btn("hear", "volume_up", "Hear", "on") : "") + btn("emoji", "add_reaction", "React") + main + btn("more", "more_horiz", "More"));
  const safety = (s.host ? btn("lock", s.data.locked ? "lock_open" : "lock", s.data.locked ? "Unlock room" : "Lock room") : btn("report-room", "flag", "Report room"));
  const social = s.host ? "" : btn("follow", follows.has(s.data.hostId) ? "person_remove" : "person_add", follows.has(s.data.hostId) ? "Unfollow host" : "Follow host") + btn("gift", "redeem", "Send a free gift");
  put("nlMore", social + extras + safety);
  const say = root.querySelector(".nl-say input"); say.disabled = !chatOn; say.placeholder = chatOn ? "Say something" : "The host turned chat off";
}
async function drawChat(s) {
  const list = (s.messages || []).filter((m) => m.kind !== "react").slice(-50);
  const rows = await Promise.all(list.map(async (m) => {
    const p = await profile(m.uid), time = new Date(ms(m.createdAt)).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    return `<div class="nl-msg">${avatar(p)}<div><small>${esc(p.name)} · ${time}</small><p>${m.kind === "gift" ? "sent a gift " : ""}${esc(m.text)}</p></div>${m.uid !== me() ? `<button class="nl-plain" data-flag="${esc(m.id)}" aria-label="Report message">${icon("flag")}</button>` : ""}${staff(s) || m.uid === me() ? `<button class="nl-plain" data-del="${esc(m.id)}" aria-label="Delete message">${icon("delete")}</button>` : ""}</div>`;
  }));
  if (live !== s) return;
  const body = root.querySelector("#nlRoom"), atEnd = body && body.scrollHeight - body.scrollTop - body.clientHeight < 80;
  put("nlChat", rows.join("") || `<p class="nl-meta">No messages yet.</p>`);
  if (atEnd) body.scrollTop = body.scrollHeight;
}
function burst(emoji) {
  const el = document.createElement("span"); el.className = "nl-burst"; el.textContent = emoji; el.style.left = 15 + Math.random() * 70 + "%";
  root?.appendChild(el); setTimeout(() => el.remove(), 2200);
}
/* chat, reactions and raised hands */
function watchRoom(s) {
  const col = collection(db(), "liveRooms", s.id, "messages");
  const recent = F.orderBy && F.limit ? F.query(col, F.orderBy("createdAt", "desc"), F.limit(60)) : col;
  let first = true; const seen = new Set();
  watchers.push(onSnapshot(recent, (snap) => {
    if (live !== s) return;
    s.messages = snap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: "estimate" }) })).sort((a, b) => ms(a.createdAt) - ms(b.createdAt));
    s.messages.forEach((m) => { if (!seen.has(m.id) && !first && (m.kind === "react" ? REACTIONS : m.kind === "gift" ? GIFTS : []).includes(m.text)) burst(m.text); seen.add(m.id); });
    count(s);
    first = false; drawChat(s);
  }, (e) => console.warn("Live Rooms chat", e)));
  watchHands(s);
  if (!s.host) watchers.push(onSnapshot(doc(db(), "liveRooms", s.id, "requests", me()), (d) => {
    if (live !== s) return;
    const was = s.raised; s.raised = d.exists(); renderRoom();
    if (was && !s.raised && !s.lowered) setTimeout(() => { if (live === s && !canSpeak(s.room.localParticipant)) toast("The host didn’t approve your request this time."); }, 3000);
    s.lowered = false;
  }, (e) => console.warn("Live Rooms hand", e)));
}
const requestRef = (s, uid) => doc(db(), "liveRooms", s.id, "requests", uid);
let lastReaction = 0;
async function roomAction(b) {
  const s = live; if (!s) return false;
  const d = b.dataset, act = d.act;
  try {
    if (d.react) { if (Date.now() - lastReaction > 1500) { lastReaction = Date.now(); await post("react", d.react); } }
    else if (d.del) await deleteDoc(doc(db(), "liveRooms", s.id, "messages", d.del));
    else if (d.approve) { await api("/speaker", s.id, { uid: d.approve, allow: true }); await deleteDoc(requestRef(s, d.approve)); }
    else if (d.reject) await deleteDoc(requestRef(s, d.reject));
    else if (d.unstage) await api("/speaker", s.id, { uid: d.unstage, allow: false });
    else if (act === "unstage") await api("/speaker", s.id, { uid: me(), allow: false });
    else if (act === "hand") {
      const was = s.raised; s.raised = !was; s.lowered = was; renderRoom();
      try {
        if (was) await deleteDoc(requestRef(s, me()));
        else { await setDoc(requestRef(s, me()), { createdAt: serverTimestamp() }); toast("Hand raised. Waiting for the host."); }
      } catch (err) { s.raised = was; s.lowered = true; renderRoom(); throw err; }
    }
    else if (act === "chat") await updateDoc(doc(db(), "liveRooms", s.id), { chatOn: s.data.chatOn === false });
    else if (act === "hands") await updateDoc(doc(db(), "liveRooms", s.id), { handsOn: s.data.handsOn === false });
    else return false;
  } catch (e) { console.warn("Live Rooms", e); toast(e.code === "permission-denied" || /permission/i.test(e.message || "") ? "The database refused this. The new Firestore rules need to be published." : e.message || "That didn’t work. Please try again."); }
  return true;
}
/* the host's mic starts only when tapped, so the phone's permission question appears at that moment */
async function toggleMic() {
  const s = live; if (!s || !(s.host || canSpeak(s.room.localParticipant))) return;
  const lp = s.room.localParticipant;
  try {
    if (lp.isMicrophoneEnabled) await lp.setMicrophoneEnabled(false);
    else {
      (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach((t) => t.stop());   // asks for permission
      if (live !== s) return;
      await lp.setMicrophoneEnabled(true);
    }
  } catch (e) { console.warn("Live Rooms: microphone", e); if (live === s) micHelp(e); }
  changed();
}
function micHelp(error) {
  const blocked = error?.name === "NotAllowedError" || error?.name === "SecurityError";
  const why = blocked ? "NetChat is not allowed to use your microphone." : error?.name === "NotFoundError" ? "No microphone was found on this device." : "Your microphone is busy. Close any call or voice recorder.";
  const steps = !blocked ? "" : /; wv\)/.test(navigator.userAgent)
    ? "<ol><li>Open your phone’s <b>Settings</b>.</li><li>Tap <b>Apps</b>, then <b>NetChat</b>.</li><li>Tap <b>Permissions</b>, then <b>Microphone</b>.</li><li>Choose <b>Allow</b>, then come back and tap Try again.</li></ol>"
    : "<ol><li>Tap the icon beside the web address.</li><li>Open <b>Permissions</b>.</li><li>Set <b>Microphone</b> to <b>Allow</b>.</li><li>Come back and tap Try again.</li></ol>";
  root.querySelector(".nl-sheet")?.remove();
  const sheet = document.createElement("div"); sheet.className = "nl-sheet";
  sheet.innerHTML = `<h3>Turn on your microphone</h3><div class="nl-sheet-list"><p>${why}</p>${steps}</div><button class="nl-primary wide">${icon("mic")} Try again</button><button class="nl-plain wide">Not now</button>`;
  root.appendChild(sheet);
  const [retry, later] = sheet.querySelectorAll("button");
  retry.onclick = () => { sheet.remove(); toggleMic(); };
  later.onclick = () => { sheet.remove(); renderRoom(); };
}

async function toggleFollow() {
  const s = live, host = s.data.hostId, ref = doc(db(), "liveFollows", `${me()}_${host}`);
  try {
    if (follows.has(host)) { await deleteDoc(ref); follows.delete(host); toast("Unfollowed."); }
    else { await setDoc(ref, { followerId: me(), hostId: host }); follows.add(host); toast("Following. You’ll be told when they go live."); }
    renderRoom();
  } catch { toast("Publish the newest Firebase rules first."); }
}
/* leave (listener) or end (host). Always releases the microphone and removes audio players. */
async function end(message, tellServer = true) {
  const s = live; if (!s) return; live = null; letSleep();
  clearInterval(s.timer); clearInterval(s.beat); clearTimeout(s.countTimer); stopWatching();
  if (s.host && tellServer) {
    try { count(s); await updateDoc(doc(db(), "liveRooms", s.id), { status: "ended", endedAt: serverTimestamp(), stats: summary(s) }); await api("/room-end", s.id); } catch (e) { console.warn(e); }
  }
  s.room.disconnect(); s.audio.forEach((el) => el.remove());
  if (message) toast(message);
  openList();
}
async function share() {
  const s = live, url = `${location.origin}${location.pathname}?room=${s.id}`;
  try { if (navigator.share) await navigator.share({ title: s.data.title, text: `Join “${s.data.title}” on NetChat`, url }); else { await navigator.clipboard.writeText(url); toast("Room link copied."); } }
  catch (e) { if (e?.name !== "AbortError") toast("Couldn’t share. Link: " + url); }
}

/* ---------- wiring ---------- */
document.addEventListener("click", (e) => {
  if (e.target.closest("#liveRoomsBtn")) return enter();
  if (!root || !root.contains(e.target)) return;
  const b = e.target.closest("button");
  if (!b) { const who = e.target.closest("[data-person]"); if (who && live) personSheet(who.dataset.person); return; }
  if (b.closest(".nl-say")) return;
  if (b.dataset.act === "close-sheet") return void b.closest(".nl-sheet").remove();
  if (live && (b.dataset.mod || b.dataset.reason)) return void safetyAction(b);
  if (live && b.dataset.flag) { const m = live.messages.find((x) => x.id === b.dataset.flag); return m && reportSheet(m.uid, m.text); }
  if (live && b.dataset.act === "report-room") { root.querySelector("#nlMore").hidden = true; return reportSheet(""); }
  if (live && b.dataset.act === "lock") { root.querySelector("#nlMore").hidden = true; return void updateDoc(roomDoc(live), { locked: !live.data.locked }).catch(() => toast("Publish the newest Firebase rules first.")); }
  if (live && (b.dataset.act === "emoji" || b.dataset.act === "more")) {
    const open = root.querySelector(b.dataset.act === "emoji" ? "#nlEmoji" : "#nlMore"), show = open.hidden;
    root.querySelectorAll(".nl-pop, .nl-menu").forEach((el) => { el.hidden = true; }); open.hidden = !show; return;
  }
  root.querySelectorAll(".nl-pop, .nl-menu").forEach((el) => { el.hidden = true; });
  if (live && (b.dataset.react || b.dataset.del || b.dataset.approve || b.dataset.reject || b.dataset.unstage || ["unstage", "hand", "chat", "hands"].includes(b.dataset.act))) return void roomAction(b);
  if (live && b.dataset.act === "follow") return void toggleFollow();
  if (live && b.dataset.act === "gift") return sheet("Send a free gift to the host", GIFTS.map((g) => `<button class="nl-gift" data-gift="${g}">${g}</button>`).join(""));
  if (live && b.dataset.gift) { b.closest(".nl-sheet").remove(); return void post("gift", b.dataset.gift).catch(() => toast("Couldn’t send the gift.")); }
  if (b.dataset.start || b.dataset.cancel || b.dataset.remind) return void listAction(b);
  if (b.dataset.act === "preview") {
    const f = root.querySelector("form");
    return sheet("Preview", `<div class="nl-card">${f.cover.files[0] ? `<img class="nl-cover" src="${URL.createObjectURL(f.cover.files[0])}" alt="">` : ""}<span class="nl-card-text"><b>${esc(f.title.value || "Room title")}</b><small>${esc(f.category.value)} · ${esc(f.language.value)} · ${esc(f.visibility.value)}</small><small>${esc(f.description.value)}</small><small>${esc(f.rules.value)}</small></span></div>`);
  }
  if (b.dataset.room) return join(b.dataset.room);
  if (b.dataset.cat) { filter = b.dataset.cat; root.querySelectorAll("[data-cat]").forEach((c) => c.classList.toggle("on", c === b)); return drawList(); }
  const act = b.dataset.act;
  if (act === "new") openCreate();
  else if (act === "back") { if (live) close(); else if (root.querySelector("form")) openList(); else close(); }   // back keeps you in the room
  else if (act === "mic") toggleMic();
  else if (act === "invite") openInvite();
  else if (act === "share") share();
  else if (act === "leave") end(live?.host ? "Room ended." : "You left the room.");
  else if (act === "hear") live?.room.startAudio().then(renderRoom);
});
document.addEventListener("input", (e) => { if (e.target.classList?.contains("nl-search")) { search = e.target.value; drawList(); } });
window.addEventListener("pagehide", () => { live?.room.disconnect(); });

/* a shared link (?room=ID) opens that room once you are signed in */
/* closed by default: the icon appears only when an admin opens Live Rooms, or for listed test accounts */
var open4me = false;
function applyAccess(value) {
  open4me = value;
  const button = document.getElementById("liveRoomsBtn"); if (button) button.style.display = value ? "" : "none";
  if (value) return;
  if (live) end("Live Rooms have been closed.");
  close();
}
let watchedFor = null, stopAccess = null;
setInterval(async () => {
  const uid = me(); if (!db() || uid === watchedFor) return;
  watchedFor = uid; stopAccess?.(); stopAccess = null; applyAccess(false);
  if (!uid) return;
  const myId = (await getDoc(doc(db(), "user", uid)).catch(() => null))?.data()?.netChatID || "";
  if (watchedFor !== uid) return;
  stopAccess = onSnapshot(doc(db(), "appConfig", "liveRooms"), (d) => {
    const c = d.data() || {};
    applyAccess(c.enabled === true || (c.testers || []).includes(myId));
  }, () => applyAccess(false));
}, 1000);

const linked = new URLSearchParams(location.search).get("room");
if (/^[A-Za-z0-9_-]{1,100}$/.test(linked || "")) {
  const wait = setInterval(() => { if (me() && db() && open4me) { clearInterval(wait); join(linked); } }, 500);
  setTimeout(() => clearInterval(wait), 30000);
}
