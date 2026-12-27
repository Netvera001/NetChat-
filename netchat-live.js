/* NetChat Live Rooms, stage 1: create, discover, join, listen, speak (host), mute, leave, end.
   Firestore liveRooms/{id} holds the room; the netchat-calls Worker checks access and issues LiveKit passes. */
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
const { doc, collection, setDoc, updateDoc, getDoc, getDocs, onSnapshot, query, where, serverTimestamp, arrayUnion } = F;

const API = window.NETCHAT_ROOMS_API || "https://netchat-calls.netchat37.workers.dev";
const SDK_URL = "https://cdn.jsdelivr.net/npm/livekit-client@2.15.0/dist/livekit-client.umd.min.js";
const CATEGORIES = ["General", "Entertainment", "Music", "Education", "Technology", "Business", "Sports", "Questions & answers", "Interviews", "Other"];
const STALE_MS = 90000;   // a room whose host has been silent this long is not shown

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
  if (asking) return;
  if (live) return renderRoom();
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
  if (live) return renderRoom();
  stopWatching(); rooms = new Map();
  view(`${header("Live Rooms", `<button class="nl-primary" data-act="new">${icon("add")} Create</button>`)}
    <input class="nl-input nl-search" type="search" placeholder="Search rooms" value="${esc(search)}">
    <div class="nl-chips">${["All", ...CATEGORIES].map((c) => `<button data-cat="${esc(c)}" class="${c === filter ? "on" : ""}">${esc(c)}</button>`).join("")}</div>
    <div class="nl-body" id="nlList"><p class="nl-empty">Loading rooms…</p></div>`);
  const seen = [new Map(), new Map()];
  const queries = [
    query(collection(db(), "liveRooms"), where("visibility", "==", "public"), where("status", "==", "live")),
    query(collection(db(), "liveRooms"), where("invited", "array-contains", me()))];
  queries.forEach((q, i) => watchers.push(onSnapshot(q, (snap) => {
    seen[i] = new Map(snap.docs.map((d) => [d.id, d.data({ serverTimestamps: "estimate" })]));
    rooms = new Map([...seen[0], ...seen[1]]); drawList();
  }, (e) => { console.warn("Live Rooms", e); const el = root.querySelector("#nlList"); if (el) el.innerHTML = `<p class="nl-empty">Couldn’t load rooms. Check your connection and the database rules.</p>`; })));
  listTimer = setInterval(drawList, 15000);
}
async function drawList() {
  const box = root?.querySelector("#nlList"); if (!box) return;
  const open = [...rooms].filter(([, r]) => r.status === "live" && Date.now() - ms(r.lastSeen) < STALE_MS
    && (filter === "All" || r.category === filter) && `${r.title} ${r.description}`.toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) => b[1].listenerCount - a[1].listenerCount);
  const cards = await Promise.all(open.map(async ([id, r]) => {
    const p = await profile(r.hostId);
    return `<button class="nl-card" data-room="${esc(id)}">${avatar(p)}<span class="nl-card-text"><b>${esc(r.title)}</b><small>${esc(p.name)} · ${esc(r.category)}</small></span>
      <span class="nl-card-side"><em class="nl-live">LIVE</em><small>${r.visibility === "private" ? icon("lock") : ""}${icon("headphones")} ${Number(r.listenerCount) || 0}</small></span></button>`;
  }));
  if (box.isConnected) box.innerHTML = cards.join("") || `<p class="nl-empty">No live rooms here yet. Tap <b>Create</b> to start one.</p>`;
}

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
    try {
      await setDoc(ref, { hostId: me(), title, description: form.description.value.trim(), category: form.category.value, visibility: form.visibility.value,
        status: "live", invited: [me(), ...invited].slice(0, 100), listenerCount: 0, createdAt: serverTimestamp(), lastSeen: serverTimestamp() });
    } catch (err) { console.warn(err); button.disabled = false; return toast("Couldn’t create the room."); }
    join(ref.id);
  };
}
async function openInvite() {
  const s = live, list = await contacts(s.data.invited);
  const sheet = document.createElement("div"); sheet.className = "nl-sheet";
  sheet.innerHTML = `<h3>Invite to this room</h3><div class="nl-sheet-list">${contactRows(list)}</div><button class="nl-primary wide">Invite</button><button class="nl-plain wide">Cancel</button>`;
  root.appendChild(sheet);
  const [ok, cancel] = sheet.querySelectorAll("button");
  cancel.onclick = () => sheet.remove();
  ok.onclick = async () => {
    const uids = [...sheet.querySelectorAll("input:checked")].map((i) => i.value); sheet.remove();
    if (!uids.length) return;
    try { await updateDoc(doc(db(), "liveRooms", s.id), { invited: arrayUnion(...uids) }); toast("Invited. They’ll see the room in Live Rooms."); }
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
async function api(path, roomId) {
  const res = await fetch(API + path, { method: "POST", headers: { Authorization: "Bearer " + await window.netChatAuthUser.getIdToken(), "Content-Type": "application/json" }, body: JSON.stringify({ roomId }) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "The room server did not respond");
  return data;
}
async function join(id) {
  if (live || joining) return renderRoom();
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
    s = live = { id, data, room, host: pass.host, hostProfile, speaking: new Set(), audio: new Set(), endsAt: ms(data.createdAt) + pass.maxMinutes * 60000, hostGone: 0, status: "" };
    const on = (fn) => (...a) => { if (live === s) fn(...a); };
    room.on(E.ParticipantConnected, on(changed)).on(E.ParticipantDisconnected, on(changed))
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
      s.data = d.data({ serverTimestamps: "estimate" }); renderRoom();
    }), on(() => end("You no longer have access to this room.", false))));
    screenOn(true); keepAwake(); s.timer = setInterval(tick, 1000); if (s.host) { s.beat = setInterval(heartbeat, 30000); heartbeat(); }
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
  if (s.host) { clearTimeout(s.countTimer); s.countTimer = setTimeout(heartbeat, 2000); }
}
function tick() {
  const s = live; if (!s) return;
  if (window.NetChatCalls?.isActive()) return end("You left the room for a call.");
  if (Date.now() >= s.endsAt) return end("The room reached its time limit.");
  if (!s.host && !s.room.remoteParticipants.has(s.data.hostId)) { if (++s.hostGone >= 60) return end("The host has left.", false); } else s.hostGone = 0;
  const el = root?.querySelector("#nlTime"); if (el) el.textContent = duration(s);
}
const duration = (s) => { const t = Math.max(0, Math.floor((Date.now() - ms(s.data.createdAt)) / 1000)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
async function renderRoom() {
  const s = live; if (!s || !root || root.querySelector(".nl-sheet")) return;
  stageDraw(s);
}
let drawing = 0;
async function stageDraw(s) {
  const turn = ++drawing;
  const hostThere = s.host ? s.room.localParticipant : s.room.remoteParticipants.get(s.data.hostId);
  const micOn = !!hostThere?.isMicrophoneEnabled, talking = micOn && s.speaking.has(s.data.hostId);
  const people = await Promise.all([...listeners(s).map((p) => p.identity), ...(s.host ? [] : [me()])].map(profile));
  if (turn !== drawing || live !== s || root.querySelector(".nl-sheet")) return;
  view(`${header("Live Room", `<em class="nl-live">LIVE</em>`)}<div class="nl-body">
    <h3 class="nl-title">${esc(s.data.title)}</h3>
    <p class="nl-meta">${esc(s.data.category)} · ${s.data.visibility === "private" ? "Private" : "Public"} · <span id="nlTime">${duration(s)}</span></p>
    ${s.data.description ? `<p class="nl-desc">${esc(s.data.description)}</p>` : ""}
    ${s.host && !micOn ? `<p class="nl-warn">Your mic is off. Tap <b>Start mic</b> so people can hear you.</p>` : ""}
    ${s.status ? `<p class="nl-warn">${esc(s.status)}</p>` : ""}
    <div class="nl-host ${talking ? "talking" : ""}">${avatar(s.hostProfile)}<b>${esc(s.hostProfile.name)}</b>
      <small>${icon(micOn ? "mic" : "mic_off")} Host${hostThere ? "" : " · not connected"}</small></div>
    <h4>Listeners (${listenerTotal(s)})</h4>
    <div class="nl-grid">${people.map((p) => `<div>${avatar(p)}<small>${esc(p.name)}</small></div>`).join("")}</div></div>
    <div class="nl-bar">
      ${s.room.canPlaybackAudio === false ? `<button class="nl-primary" data-act="hear">${icon("volume_up")} Tap to hear</button>` : ""}
      ${s.host ? `<button data-act="mic">${icon(micOn ? "mic" : "mic_off")}<span>${micOn ? "Mute" : "Start mic"}</span></button>` : ""}
      ${s.host && s.data.visibility === "private" ? `<button data-act="invite">${icon("person_add")}<span>Invite</span></button>` : ""}
      ${s.data.visibility === "public" ? `<button data-act="share">${icon("share")}<span>Share</span></button>` : ""}
      <button class="danger" data-act="leave">${icon("logout")}<span>${s.host ? "End room" : "Leave"}</span></button></div>`);
}
/* the host's mic starts only when tapped, so the phone's permission question appears at that moment */
async function toggleMic() {
  const s = live; if (!s?.host) return;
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

/* leave (listener) or end (host). Always releases the microphone and removes audio players. */
async function end(message, tellServer = true) {
  const s = live; if (!s) return; live = null; letSleep();
  clearInterval(s.timer); clearInterval(s.beat); clearTimeout(s.countTimer); stopWatching();
  if (s.host && tellServer) {
    try { await updateDoc(doc(db(), "liveRooms", s.id), { status: "ended", endedAt: serverTimestamp() }); await api("/room-end", s.id); } catch (e) { console.warn(e); }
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
  const b = e.target.closest("button"); if (!b) return;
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
const linked = new URLSearchParams(location.search).get("room");
if (/^[A-Za-z0-9_-]{1,100}$/.test(linked || "")) {
  const wait = setInterval(() => { if (me() && db()) { clearInterval(wait); join(linked); } }, 500);
  setTimeout(() => clearInterval(wait), 30000);
}
