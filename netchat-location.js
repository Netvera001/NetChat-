/* =====================================================================
   NetChat Location — send current location and share live location.
   Real device geolocation only. Firestore Spark, no Cloud Functions.

   Message (chats/{cid}/messages):   type:"location", location:{ lat, lng, accuracy, live, sharedAtMs,
                                       sessionId?, durationMin?, expiresAtMs? }
   Live session (chats/{cid}/liveLocations/{sessionId}):
        { ownerUid, lat, lng, accuracy, heading, speed, fixAtMs, startedAt, updatedAt, expiresAt, expiresAtMs,
          active, stoppedAt, purgeAt }   — only the owner can write; only chat participants can read.
   ===================================================================== */
import { googleViewer } from "./netchat-map.js?v=2";
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
const { doc, setDoc, updateDoc, getDoc, deleteDoc, onSnapshot, serverTimestamp, Timestamp } = F;

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const toast = (m) => { try { (window.netChatToast || console.log)(m); } catch { /* */ } };
const db = () => window.netChatDB;
const me = () => window.netChatAuthUser?.uid || null;
const ms = (t) => (t?.toMillis ? t.toMillis() : typeof t === "number" ? t : 0);
const now = () => Date.now();

/* tuning — chosen to keep Firestore writes and battery use modest */
const MOVE_MIN_M = 25;          // write when moved at least this far…
const MOVE_MIN_GAP_MS = 8000;   // …but never more often than this
const HEARTBEAT_MS = 60000;     // write at least this often so recipients can tell the session is alive
const STALE_MS = 150000;        // no update for this long → recipients are told updates stopped
const DURATIONS = [[15, "15 minutes"], [60, "1 hour"], [480, "8 hours"]];
const LS_ACTIVE = () => `nc:live:v1:${me()}`;
const LS_DONE = () => `nc:live:done:v1:${me()}`;
const LEAFLET_JS = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.js";
const LEAFLET_CSS = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.css";

/* ---------- geometry / formatting ---------- */
const dist = (a, b) => { const R = 6371000, r = Math.PI / 180, dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r, x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(x)); };
const r6 = (n) => Math.round(n * 1e6) / 1e6;
const fmtTime = (t) => new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const fmtLeft = (n) => { const m = Math.max(0, Math.ceil(n / 60000)); return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60 ? (m % 60) + " min" : ""}`.trim() : `${m} min`; };
const ago = (t) => { const s = Math.max(0, Math.round((now() - t) / 1000)); return s < 10 ? "just now" : s < 60 ? `${s} s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };
const accText = (a) => (a == null ? "" : `±${a < 1000 ? Math.round(a) + " m" : (a / 1000).toFixed(1) + " km"}`);
const validCoord = (p) => p && Number.isFinite(p.lat) && Number.isFinite(p.lng) && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180;
const mapsUrl = (lat, lng) => `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=17/${lat}/${lng}`;
const geoUrl = (lat, lng) => `geo:${lat},${lng}?q=${lat},${lng}`;

/* ---------- static map (OpenStreetMap tiles, no library, no key) ---------- */
function project(lat, lng, z) { const s = 256 * 2 ** z, sin = Math.sin(lat * Math.PI / 180); return { x: (lng + 180) / 360 * s, y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * s }; }
function staticMapInner(lat, lng, z = 16) {
  if (!validCoord({ lat, lng })) return "";
  const c = project(lat, lng, z), n = 2 ** z, W = 480, H = 260;       // wide enough for any bubble; centred with CSS
  const x0 = Math.floor((c.x - W / 2) / 256), x1 = Math.floor((c.x + W / 2) / 256), y0 = Math.floor((c.y - H / 2) / 256), y1 = Math.floor((c.y + H / 2) / 256);
  let html = "";
  for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
    if (ty < 0 || ty >= n) continue; const wx = ((tx % n) + n) % n;
    html += `<img src="https://tile.openstreetmap.org/${z}/${wx}/${ty}.png" alt="" draggable="false" loading="lazy" style="left:calc(50% + ${(tx * 256 - c.x).toFixed(1)}px);top:calc(50% + ${(ty * 256 - c.y).toFixed(1)}px)" onerror="this.style.visibility='hidden'">`;
  }
  return html + `<span class="nl-pin" aria-hidden="true">${icon("location_on")}</span>`;
}

/* ---------- Leaflet (interactive map), loaded on first use ---------- */
let leafletP = null;
function loadLeaflet() {
  if (window.L?.map) return Promise.resolve(window.L);
  if (leafletP) return leafletP;
  leafletP = new Promise((resolve, reject) => {
    const css = document.createElement("link"); css.rel = "stylesheet"; css.href = LEAFLET_CSS; document.head.appendChild(css);
    const js = document.createElement("script"); js.src = LEAFLET_JS; js.onload = () => (window.L?.map ? resolve(window.L) : reject(new Error("Leaflet missing")));
    js.onerror = () => { leafletP = null; reject(new Error("Map library could not be loaded")); }; document.head.appendChild(js);
  });
  return leafletP;
}

/* ---------- geolocation helpers ---------- */
function geoError(e) {
  if (!window.isSecureContext || !("geolocation" in navigator)) return "This browser can’t provide your location here. Location needs a secure (HTTPS) page and a browser with location support.";
  switch (e?.code) {
    case 1: return "Location permission is blocked. Allow location for NetChat in your browser or phone settings, then try again.";
    case 2: return "Your location isn’t available right now. Turn on Location / GPS in your phone settings and try again.";
    case 3: return "Finding your location took too long. Move to an open area or check that GPS is on, then retry.";
    default: return "Couldn’t get your location. " + (e?.message || "");
  }
}
const fixOf = (pos) => ({ lat: r6(pos.coords.latitude), lng: r6(pos.coords.longitude), accuracy: Math.round(pos.coords.accuracy ?? 0), heading: Number.isFinite(pos.coords.heading) ? Math.round(pos.coords.heading) : null, speed: Number.isFinite(pos.coords.speed) ? Math.round(pos.coords.speed * 10) / 10 : null, at: pos.timestamp || now() });

/* =====================================================================
   SENDER-SIDE TRACKER
   ===================================================================== */
const sessions = new Map();       // sessionId -> { cid, sid, expiresAtMs, startedAtMs, lastWrite:{lat,lng}, lastWriteAt, lastOk, state }
let watchId = null, lastFix = null, expiryTimer = 0, wake = null, hiddenAt = 0;
const bar = { el: null };

const sessRef = (cid, sid) => doc(db(), "chats", cid, "liveLocations", sid);
function persist() {
  try { localStorage.setItem(LS_ACTIVE(), JSON.stringify([...sessions.values()].map(({ cid, sid, expiresAtMs, startedAtMs }) => ({ cid, sid, expiresAtMs, startedAtMs })))); } catch { /* */ }
}
function rememberDone(cid, sid) {
  try { const l = JSON.parse(localStorage.getItem(LS_DONE()) || "[]"); l.push({ cid, sid, at: now() }); localStorage.setItem(LS_DONE(), JSON.stringify(l.slice(-40))); } catch { /* */ }
}
async function sweepOld() {                     // delete my ended sessions 24 h after they ended (best effort, client-side)
  try {
    const l = JSON.parse(localStorage.getItem(LS_DONE()) || "[]"); const keep = [];
    for (const x of l) { if (now() - x.at > 86400000) await deleteDoc(sessRef(x.cid, x.sid)).catch(() => keep.push(x)); else keep.push(x); }
    localStorage.setItem(LS_DONE(), JSON.stringify(keep));
  } catch { /* */ }
}
function ensureWatch() {
  if (watchId != null || !sessions.size || !("geolocation" in navigator)) return;
  watchId = navigator.geolocation.watchPosition(onFix, onFixError, { enableHighAccuracy: true, maximumAge: 3000, timeout: 30000 });
  clearInterval(expiryTimer); expiryTimer = setInterval(tickSessions, 5000);
  requestWake();
}
function releaseWatch() {
  if (watchId != null && !sessions.size) { navigator.geolocation.clearWatch(watchId); watchId = null; clearInterval(expiryTimer); expiryTimer = 0; try { wake?.release(); } catch { /* */ } wake = null; lastFix = null; }
}
async function requestWake() { try { wake = await navigator.wakeLock?.request("screen"); } catch { /* unsupported or denied */ } }
document.addEventListener("visibilitychange", () => {
  if (!sessions.size) return;
  if (document.hidden) { hiddenAt = now(); return; }
  requestWake();
  if (hiddenAt && now() - hiddenAt > 60000) toast("Live location may pause while NetChat is in the background. Updates resumed.");
  hiddenAt = 0; drawBar();
});
function onFixError(e) {
  for (const s of sessions.values()) s.state = e.code === 1 ? "denied" : "nofix";
  if (e.code === 1) { toast("Location permission was turned off. Live location sharing stopped."); [...sessions.keys()].forEach((sid) => stopSession(sid, "denied")); }
  drawBar();
}
function onFix(pos) {
  lastFix = fixOf(pos);
  for (const s of [...sessions.values()]) {
    if (now() >= s.expiresAtMs) { stopSession(s.sid, "expired"); continue; }
    s.state = lastFix.accuracy > 200 ? "poor" : "ok";
    maybeWrite(s, lastFix);
  }
  drawBar();
}
// One rule for "should this fix be sent?": first fix, moved far enough (rate-limited), or heartbeat due.
function maybeWrite(s, f) {
  const first = !s.lastWrite, moved = first ? Infinity : dist(s.lastWrite, f), gap = now() - (s.lastWriteAt || 0);
  if (first || (moved >= MOVE_MIN_M && gap >= MOVE_MIN_GAP_MS) || gap >= HEARTBEAT_MS) writeFix(s, f);
}
async function writeFix(s, f) {
  if (navigator.onLine === false) { s.state = "offline"; return; }       // never queue stale positions to be stamped "now" later
  try {
    await updateDoc(sessRef(s.cid, s.sid), { lat: f.lat, lng: f.lng, accuracy: f.accuracy, heading: f.heading, speed: f.speed, fixAtMs: f.at, updatedAt: serverTimestamp() });
    s.lastWrite = { lat: f.lat, lng: f.lng }; s.lastWriteAt = now(); s.lastOk = now(); if (s.state === "offline") s.state = "ok";
  } catch (e) { console.warn("NetChat location: update failed", e); s.state = e?.code === "permission-denied" ? "ended" : "offline"; if (e?.code === "permission-denied") stopSession(s.sid, "expired"); }
  drawBar();
}
function tickSessions() {
  for (const s of [...sessions.values()]) if (now() >= s.expiresAtMs) stopSession(s.sid, "expired");
  // watchPosition can stay silent (no new fix) — keep the heartbeat honest using the last fix we have
  // a fix that arrived inside the rate-limit window is re-checked here; GPS can be silent between movements
  if (lastFix && now() - lastFix.at < 3 * HEARTBEAT_MS) for (const s of sessions.values()) maybeWrite(s, lastFix);
  drawBar();
}
async function stopSession(sid, why = "user") {
  const s = sessions.get(sid); if (!s) return;
  sessions.delete(sid); persist(); releaseWatch();
  try { await updateDoc(sessRef(s.cid, sid), { active: false, stoppedAt: serverTimestamp() }); rememberDone(s.cid, sid); }
  catch (e) { console.warn("NetChat location: stop write failed", e); queueStop(s.cid, sid); }
  if (why === "expired") toast("Live location sharing ended."); else if (why === "user") toast("You stopped sharing your live location.");
  drawBar(); window.dispatchEvent(new CustomEvent("netchat:live-stopped", { detail: { sid } }));
}
function queueStop(cid, sid) { try { const k = `nc:live:stopq:${me()}`; const q = JSON.parse(localStorage.getItem(k) || "[]"); q.push({ cid, sid }); localStorage.setItem(k, JSON.stringify(q.slice(-20))); } catch { /* */ } }
async function flushStopQueue() {
  const k = `nc:live:stopq:${me()}`; let q; try { q = JSON.parse(localStorage.getItem(k) || "[]"); } catch { q = []; }
  const left = [];
  for (const x of q) { try { await updateDoc(sessRef(x.cid, x.sid), { active: false, stoppedAt: serverTimestamp() }); rememberDone(x.cid, x.sid); } catch (e) { if (e?.code !== "not-found" && e?.code !== "permission-denied") left.push(x); } }
  try { localStorage.setItem(k, JSON.stringify(left)); } catch { /* */ }
}
window.addEventListener("online", () => { flushStopQueue(); for (const s of sessions.values()) if (lastFix) writeFix(s, lastFix); });
window.addEventListener("pagehide", () => { /* nothing is collected after the page is gone; the session shows as stale to recipients and expires on schedule */ });

async function resumeSessions() {          // a reload must not silently stop (or silently continue past expiry)
  let list = []; try { list = JSON.parse(localStorage.getItem(LS_ACTIVE()) || "[]"); } catch { /* */ }
  for (const x of list) {
    if (now() >= x.expiresAtMs) { try { await updateDoc(sessRef(x.cid, x.sid), { active: false, stoppedAt: serverTimestamp() }); rememberDone(x.cid, x.sid); } catch { queueStop(x.cid, x.sid); } continue; }
    sessions.set(x.sid, { ...x, lastWrite: null, lastWriteAt: 0, lastOk: 0, state: "ok" });
  }
  persist();
  if (sessions.size) {
    if (!("geolocation" in navigator)) { [...sessions.keys()].forEach((sid) => stopSession(sid, "denied")); return; }
    try { const st = await navigator.permissions?.query({ name: "geolocation" }); if (st && st.state === "denied") { [...sessions.keys()].forEach((sid) => stopSession(sid, "denied")); return; } } catch { /* */ }
    ensureWatch(); toast("Resumed sharing your live location.");
  }
  drawBar();
}

/* sender status bar (shown while any live session of mine is active) */
function drawBar() {
  if (!bar.el) { bar.el = document.createElement("div"); bar.el.className = "nl-bar"; bar.el.setAttribute("role", "status"); bar.el.hidden = true; document.body.appendChild(bar.el); bar.el.addEventListener("click", (e) => { const b = e.target.closest("[data-stop]"); if (b) stopSession(b.dataset.stop, "user"); }); }
  const list = [...sessions.values()]; bar.el.hidden = !list.length; if (!list.length) { bar.el.innerHTML = ""; return; }
  bar.el.innerHTML = list.map((s) => {
    const left = fmtLeft(s.expiresAtMs - now());
    let note = s.lastOk ? `Last update ${fmtTime(s.lastOk)}` : "Waiting for first update…";
    if (s.state === "poor") note += ` · weak GPS ${accText(lastFix?.accuracy)}`;
    else if (s.state === "offline") note = `Offline — last sent ${s.lastOk ? fmtTime(s.lastOk) : "never"}`;
    else if (s.state === "nofix") note = "Can’t get a GPS fix right now";
    if (document.hidden) note += " · paused in background";
    return `<div class="nl-bar-row"><span class="nl-bar-dot ${s.state === "ok" ? "" : "warn"}"></span><span class="nl-bar-txt"><b>Sharing live location</b><small>${esc(left)} left · ${esc(note)}</small></span><button type="button" data-stop="${esc(s.sid)}">Stop</button></div>`;
  }).join("");
}

/* =====================================================================
   SHARE SHEET
   ===================================================================== */
let sheet = null;
async function openSheet() {
  const chat = window.netChatGetActiveChat?.();
  if (!chat?.id) { toast("Open a conversation first."); return; }
  if (chat.channelActive) { toast("Location can’t be shared in channels."); return; }
  if (sheet) return;
  const el = document.createElement("div"); el.className = "nl-overlay";
  el.innerHTML = `<section class="nl-sheet" role="dialog" aria-modal="true" aria-labelledby="nlTitle">
    <div class="nl-grab" aria-hidden="true"></div>
    <header class="nl-head"><b id="nlTitle">Share location</b><button type="button" class="nl-x" aria-label="Close">${icon("close")}</button></header>
    <div class="nl-prev" id="nlPrev"><div class="nl-prev-msg"><span class="nl-spin"></span><span>Finding your location…</span></div></div>
    <div class="nl-acc" id="nlAcc" aria-live="polite"></div>
    <div class="nl-modes" role="radiogroup" aria-label="Sharing type">
      <button type="button" role="radio" aria-checked="true" data-mode="current"><i>${icon("my_location")}</i><span><b>Send current location</b><small>Share where you are right now</small></span></button>
      <button type="button" role="radio" aria-checked="false" data-mode="live"><i>${icon("share_location")}</i><span><b>Share live location</b><small>Updates as you move</small></span></button>
    </div>
    <div class="nl-dur" id="nlDur" hidden role="radiogroup" aria-label="Sharing duration">${DURATIONS.map(([m, l], i) => `<button type="button" role="radio" aria-checked="${i === 1}" data-min="${m}">${l}</button>`).join("")}</div>
    <p class="nl-note" id="nlNote" hidden>${icon("info")}<span>Keep NetChat open with your screen on for continuous updates. Phones may pause location in the background; recipients always see the time of your last update. You can stop any time.</span></p>
    <footer class="nl-foot"><button type="button" class="nl-ic" id="nlRefresh" aria-label="Refresh my location">${icon("refresh")}</button><button type="button" class="nl-go" id="nlGo" disabled>Send location</button></footer>
  </section>`;
  document.body.appendChild(el); document.body.classList.add("nl-lock");
  const q = (s) => $(s, el); let mode = "current", minutes = 60, pos = null, watch = null, closed = false;
  sheet = { el, close };
  function close() { if (closed) return; closed = true; if (watch != null) navigator.geolocation.clearWatch(watch); el.remove(); document.body.classList.remove("nl-lock"); sheet = null; document.removeEventListener("keydown", onKey); }
  const onKey = (e) => { if (e.key === "Escape") close(); }; document.addEventListener("keydown", onKey);
  el.addEventListener("pointerdown", (e) => { if (e.target === el) close(); });
  q(".nl-x").onclick = close;
  const paint = () => {
    const prev = q("#nlPrev"), acc = q("#nlAcc"), go = q("#nlGo");
    if (!pos) return;
    prev.innerHTML = staticMapInner(pos.lat, pos.lng, pos.accuracy > 400 ? 15 : 16);
    acc.textContent = `${pos.accuracy ? "Accurate to " + accText(pos.accuracy).replace("±", "±") : "Accuracy unknown"}${pos.accuracy > 200 ? " — weak signal, location may be off" : ""}`; acc.className = "nl-acc" + (pos.accuracy > 200 ? " warn" : "");
    go.disabled = false;
  };
  const fail = (e) => { q("#nlPrev").innerHTML = `<div class="nl-prev-msg err">${icon("location_off")}<span>${esc(geoError(e))}</span></div>`; q("#nlAcc").textContent = ""; q("#nlGo").disabled = true; };
  const locate = () => {
    if (!("geolocation" in navigator) || !window.isSecureContext) { fail(null); return; }
    pos = null; q("#nlGo").disabled = true; q("#nlPrev").innerHTML = `<div class="nl-prev-msg"><span class="nl-spin"></span><span>Finding your location…</span></div>`; q("#nlAcc").textContent = "";
    if (watch != null) navigator.geolocation.clearWatch(watch);
    const t0 = now();
    watch = navigator.geolocation.watchPosition((p) => {          // keep refining for a few seconds so the pin settles on a good fix
      pos = fixOf(p); paint();
      if (pos.accuracy <= 30 || now() - t0 > 15000) { navigator.geolocation.clearWatch(watch); watch = null; }
    }, (e) => { if (!pos) fail(e); }, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  };
  q("#nlRefresh").onclick = locate;
  el.querySelector(".nl-modes").addEventListener("click", (e) => {
    const b = e.target.closest("[data-mode]"); if (!b) return; mode = b.dataset.mode;
    $$("[data-mode]", el).forEach((x) => x.setAttribute("aria-checked", String(x === b)));
    q("#nlDur").hidden = mode !== "live"; q("#nlNote").hidden = mode !== "live"; q("#nlGo").textContent = mode === "live" ? "Start sharing" : "Send location";
  });
  q("#nlDur").addEventListener("click", (e) => { const b = e.target.closest("[data-min]"); if (!b) return; minutes = Number(b.dataset.min); $$("[data-min]", el).forEach((x) => x.setAttribute("aria-checked", String(x === b))); });
  q("#nlGo").onclick = async () => {
    if (!pos) return; const go = q("#nlGo"); go.disabled = true; go.textContent = "Sending…";
    const ok = mode === "live" ? await startLive(chat, pos, minutes) : await sendCurrent(pos);
    if (ok) close(); else { go.disabled = false; go.textContent = mode === "live" ? "Start sharing" : "Send location"; }
  };
  locate();
}
async function sendCurrent(p) {
  const location = { lat: p.lat, lng: p.lng, accuracy: p.accuracy, live: false, sharedAtMs: now() };
  const ok = await window.netChatSendMessage?.({ text: "", extra: { type: "location", location } });
  if (!ok) toast("Location not sent."); return !!ok;
}
async function startLive(chat, p, minutes) {
  if ([...sessions.values()].some((s) => s.cid === chat.id)) { toast("You’re already sharing live location in this chat. Stop it first to start a new one."); return false; }
  const sid = (crypto.randomUUID?.() || Math.random().toString(36).slice(2) + now().toString(36)).replace(/-/g, "").slice(0, 32);
  const startedAtMs = now(), expiresAtMs = startedAtMs + minutes * 60000;
  const location = { lat: p.lat, lng: p.lng, accuracy: p.accuracy, live: true, sessionId: sid, durationMin: minutes, expiresAtMs, sharedAtMs: startedAtMs };
  const chatExists = (await getDoc(doc(db(), "chats", chat.id)).catch(() => null))?.exists?.();
  const createSession = () => setDoc(sessRef(chat.id, sid), {
    ownerUid: me(), lat: p.lat, lng: p.lng, accuracy: p.accuracy, heading: p.heading, speed: p.speed, fixAtMs: p.at, active: true,
    startedAt: serverTimestamp(), updatedAt: serverTimestamp(), expiresAt: Timestamp.fromMillis(expiresAtMs), expiresAtMs, purgeAt: Timestamp.fromMillis(expiresAtMs + 86400000)
  });
  try {
    if (chatExists) await createSession();                       // session first, so the card never points at nothing
    const sent = await window.netChatSendMessage?.({ text: "", extra: { type: "location", location } });
    if (!sent) { if (chatExists) deleteDoc(sessRef(chat.id, sid)).catch(() => {}); toast("Live location not started."); return false; }
    if (!chatExists) await createSession();                      // brand-new chat: the message created the chat document first
  } catch (e) {
    console.error(e); toast(e?.code === "permission-denied" ? "You can’t share location in this chat." : "Couldn’t start live location. Check your connection."); return false;
  }
  sessions.set(sid, { cid: chat.id, sid, expiresAtMs, startedAtMs, lastWrite: { lat: p.lat, lng: p.lng }, lastWriteAt: now(), lastOk: now(), state: "ok" });
  persist(); ensureWatch(); drawBar(); toast(`Sharing live location for ${DURATIONS.find((d) => d[0] === minutes)?.[1] || minutes + " minutes"}.`);
  return true;
}

/* =====================================================================
   CHAT CARDS
   ===================================================================== */
function cardHTML(m, mid, cid, myUid) {
  const L = m.location || {}; if (!validCoord(L)) return "";
  const live = L.live === true && typeof L.sessionId === "string", mine = m.senderId === myUid;
  const attrs = `data-cid="${esc(cid)}" data-mid="${esc(mid)}" data-lat="${L.lat}" data-lng="${L.lng}" data-acc="${L.accuracy ?? ""}" data-sender="${esc(m.senderId || "")}" data-at="${L.sharedAtMs || ms(m.timestamp) || ""}"` + (live ? ` data-sid="${esc(L.sessionId)}" data-exp="${L.expiresAtMs || 0}" data-live="1"` : "");
  const stopBtn = live && mine ? `<button type="button" class="nl-card-stop" data-stop="${esc(L.sessionId)}">Stop sharing</button>` : "";
  return `<div class="nl-card" ${attrs} role="button" tabindex="0" aria-label="${live ? "Live location" : "Location"}. Open map">
    <div class="nl-static">${staticMapInner(L.lat, L.lng, 16)}</div>
    <div class="nl-card-info"><span class="nl-card-ic">${icon(live ? "share_location" : "location_on")}</span><span class="nl-card-txt"><b>${live ? "Live location" : "Location"}</b><small class="nl-card-sub">${live ? "Checking status…" : esc(fmtTime(L.sharedAtMs || ms(m.timestamp) || now())) + (L.accuracy ? " · " + accText(L.accuracy) : "")}</small></span></div>${stopBtn}</div>`;
}
const cardSubs = new Map();      // sessionId -> { unsub, data }
function stateOf(exp, data) {
  const t = now();
  if (!data) return t >= exp ? { k: "ended", fix: 0 } : { k: "waiting", fix: 0 };
  const fix = data.fixAtMs || ms(data.updatedAt) || 0;
  if (data.active === false || t >= (data.expiresAtMs || exp)) return { k: "ended", fix };
  if (t - fix > STALE_MS) return { k: "stale", fix };
  return { k: "live", fix };
}
function paintCard(card, data) {
  const exp = Number(card.dataset.exp) || 0, st = stateOf(exp, data); card.dataset.state = st.k;
  const sub = $(".nl-card-sub", card); if (!sub) return;
  const left = (data?.expiresAtMs || exp) - now();
  sub.textContent = st.k === "live" ? `Live · updated ${ago(st.fix)} · ${fmtLeft(left)} left`
    : st.k === "stale" ? `No recent updates · last seen ${fmtTime(st.fix)}`
    : st.k === "waiting" ? "Waiting for first update…"
    : `Live location ended${st.fix ? " · last seen " + fmtTime(st.fix) : ""}`;
  card.classList.toggle("is-live", st.k === "live"); card.classList.toggle("is-ended", st.k === "ended");
  if (data && validCoord(data) && st.k !== "ended") { const lat = String(data.lat), lng = String(data.lng); if (card.dataset.curLat !== lat || card.dataset.curLng !== lng) { card.dataset.curLat = lat; card.dataset.curLng = lng; $(".nl-static", card).innerHTML = staticMapInner(data.lat, data.lng, 16); } }
  if (st.k === "ended") $(".nl-card-stop", card)?.remove();
  updateStrip();
}
function hydrate() {
  if (!db() || !me()) return;
  const cards = $$("#chatMessagesBody .nl-card[data-sid]"); const wanted = new Set(cards.map((c) => c.dataset.sid));
  for (const [sid, v] of cardSubs) if (!wanted.has(sid)) { v.unsub(); cardSubs.delete(sid); }
  cards.slice(-12).forEach((card) => {                       // only the most recent live cards need listeners
    const sid = card.dataset.sid; let v = cardSubs.get(sid);
    if (!v) {
      v = { data: null, unsub: null }; cardSubs.set(sid, v);
      v.unsub = onSnapshot(sessRef(card.dataset.cid, sid), (s) => { v.data = s.exists() ? s.data() : null; $$(`#chatMessagesBody .nl-card[data-sid="${CSS.escape(sid)}"]`).forEach((c) => paintCard(c, v.data)); viewerUpdate(sid, v.data); },
        (e) => { console.warn("NetChat location: listener", e); v.data = null; $$(`#chatMessagesBody .nl-card[data-sid="${CSS.escape(sid)}"]`).forEach((c) => paintCard(c, null)); });
    }
    paintCard(card, v.data);
  });
}
setInterval(() => { $$("#chatMessagesBody .nl-card[data-sid]").forEach((c) => paintCard(c, cardSubs.get(c.dataset.sid)?.data || null)); }, 15000);
window.addEventListener("netchat:messages-rendered", hydrate);
window.addEventListener("netchat:chat-closed", () => { cardSubs.forEach((v) => v.unsub()); cardSubs.clear(); strip?.remove(); strip = null; closeViewer(); });

/* who is sharing right now — strip under the chat header */
let strip = null;
async function updateStrip() {
  const live = $$("#chatMessagesBody .nl-card[data-state='live']").filter((c) => c.dataset.sender && c.dataset.sender !== me());
  const header = $("#chatScreen .chat-header"); if (!header) return;
  if (!live.length) { strip?.remove(); strip = null; return; }
  if (!strip) { strip = document.createElement("button"); strip.type = "button"; strip.className = "nl-strip"; header.insertAdjacentElement("afterend", strip); strip.onclick = () => $$("#chatMessagesBody .nl-card[data-state='live']").filter((c) => c.dataset.sender !== me()).pop()?.click(); }
  const names = [...new Set(live.map((c) => c.dataset.sender))]; const labels = await Promise.all(names.map(nameOf));
  strip.innerHTML = `<span class="nl-bar-dot"></span><span class="nl-strip-txt">${esc(labels.length > 2 ? labels.length + " people are" : labels.join(" and ") + (labels.length > 1 ? " are" : " is"))} sharing live location</span><span class="nl-strip-go">View ${icon("chevron_right")}</span>`;
}
const nameCache = new Map();
async function nameOf(uid) {
  if (uid === me()) return "You"; if (nameCache.has(uid)) return nameCache.get(uid);
  let n = "Someone"; try { const s = await getDoc(doc(db(), "user", uid)); if (s.exists()) n = s.data().userFullname || n; } catch { /* */ }
  nameCache.set(uid, n); return n;
}

/* =====================================================================
   MAP VIEWER
   ===================================================================== */
let viewer = null;
function closeViewer() { if (!viewer) return; viewer.map?.remove(); viewer.el.remove(); document.body.classList.remove("nl-lock"); document.removeEventListener("keydown", viewer.onKey); clearInterval(viewer.timer); viewer = null; }
async function openViewer(card) {
  if (viewer) closeViewer();
  const info = { cid: card.dataset.cid, sid: card.dataset.sid || "", lat: Number(card.dataset.lat), lng: Number(card.dataset.lng), acc: Number(card.dataset.acc) || 0, sender: card.dataset.sender, at: Number(card.dataset.at) || now(), exp: Number(card.dataset.exp) || 0, live: card.dataset.live === "1" };
  const el = document.createElement("div"); el.className = "nl-view"; el.setAttribute("role", "dialog"); el.setAttribute("aria-modal", "true"); el.setAttribute("aria-label", info.live ? "Live location" : "Location");
  const who = await nameOf(info.sender);
  el.innerHTML = `<header class="nl-view-top"><button type="button" class="nl-ic" data-x aria-label="Close map">${icon("arrow_back")}</button><div class="nl-view-title"><b>${esc(who === "You" ? "Your location" : who + "’s location")}</b><small id="nlVSub"></small></div></header>
    <div class="nl-view-map" id="nlVMap"><div class="nl-static big">${staticMapInner(info.lat, info.lng, 16)}</div></div>
    <footer class="nl-view-foot"><button type="button" class="nl-btn" data-center>${icon("my_location")}<span>Centre</span></button><a class="nl-btn" data-open target="_blank" rel="noopener">${icon("open_in_new")}<span>Open in Maps</span></a>${info.live && info.sender === me() ? `<button type="button" class="nl-btn danger" data-stop="${esc(info.sid)}">${icon("stop_circle")}<span>Stop sharing</span></button>` : ""}</footer>`;
  document.body.appendChild(el); document.body.classList.add("nl-lock");
  const onKey = (e) => { if (e.key === "Escape") closeViewer(); }; document.addEventListener("keydown", onKey);
  viewer = { el, info, onKey, map: null, marker: null, circle: null, trail: null, trailPts: [], data: cardSubs.get(info.sid)?.data || null, timer: 0 };
  el.querySelector("[data-x]").onclick = closeViewer;
  el.querySelector("[data-open]").href = geoUrl(info.lat, info.lng).startsWith("geo:") && /Android/i.test(navigator.userAgent) ? geoUrl(info.lat, info.lng) : mapsUrl(info.lat, info.lng);
  el.querySelector("[data-stop]")?.addEventListener("click", () => stopSession(info.sid, "user"));
  el.querySelector("[data-center]").onclick = () => { const p = curPos(); viewer.map?.setView([p.lat, p.lng], Math.max(viewer.map.getZoom(), 16), { animate: true }); };
  viewer.timer = setInterval(() => viewerUpdate(info.sid, viewer?.data), 1000);
  viewerUpdate(info.sid, viewer.data);
  // Google Maps first; the free map if Google cannot load, is refused, or the person asks for it.
  const mine = viewer;
  const draw = async (free) => {
    if (viewer !== mine) return;
    viewer.map?.remove(); viewer.map = viewer.marker = null;
    const box = document.createElement("div"); box.style.cssText = "width:100%;height:100%;color:#111";
    el.querySelector("#nlVMap").replaceChildren(box);
    const p = curPos(); let made = null;
    if (!free) try { made = await googleViewer(box, p, info.live); } catch (e) { console.warn(e); box.replaceChildren(); }
    const google = !!made;
    if (!made) try {
      const L = await loadLeaflet(); box.replaceChildren();
      const map = L.map(box, { zoomControl: true, attributionControl: true }).setView([p.lat, p.lng], 16);
      L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: "© OpenStreetMap contributors" }).addTo(map);
      made = {
        map,
        marker: L.marker([p.lat, p.lng], { icon: L.divIcon({ className: "nl-leaf-pin", html: `<span class="${info.live ? "live" : ""}"></span>`, iconSize: [22, 22], iconAnchor: [11, 11] }), keyboard: false }).addTo(map),
        circle: L.circle([p.lat, p.lng], { radius: Math.max(p.acc, 5), color: "#00f0ff", weight: 1, fillColor: "#00f0ff", fillOpacity: .12 }).addTo(map),
        trail: L.polyline([], { color: "#9d4edd", weight: 3, opacity: .8 }).addTo(map)
      };
    } catch { holder_fallback(el); return; }
    if (viewer !== mine) return;
    Object.assign(viewer, made); viewer.trail.setLatLngs(viewer.trailPts.slice(-200));
    setTimeout(() => viewer?.map?.invalidateSize(), 60);
    el.querySelector("[data-free]").hidden = !google;
  };
  const freeButton = document.createElement("button"); freeButton.type = "button"; freeButton.className = "nl-btn"; freeButton.dataset.free = ""; freeButton.hidden = true;
  freeButton.textContent = "Free map"; freeButton.onclick = () => draw(true);
  el.querySelector(".nl-view-foot").append(freeButton);
  window.addEventListener("nc:map-refused", () => draw(true), { once: true });
  draw(false);
  function holder_fallback(root) { const sub = root.querySelector("#nlVMap"); if (sub && !sub.querySelector(".nl-view-warn")) sub.insertAdjacentHTML("beforeend", `<div class="nl-view-warn">${icon("wifi_off")}<span>Interactive map couldn’t load. Showing a still map; use Open in Maps for navigation.</span></div>`); }
}
function curPos() { const d = viewer?.data; return d && validCoord(d) ? { lat: d.lat, lng: d.lng, acc: d.accuracy || 0 } : { lat: viewer.info.lat, lng: viewer.info.lng, acc: viewer.info.acc }; }
function viewerUpdate(sid, data) {
  if (!viewer || (viewer.info.sid && viewer.info.sid !== sid)) return; if (data !== undefined && sid === viewer.info.sid) viewer.data = data;
  const v = viewer, info = v.info, sub = v.el.querySelector("#nlVSub"); const p = curPos();
  if (!info.live) { sub.textContent = `Shared at ${fmtTime(info.at)}${info.acc ? " · " + accText(info.acc) : ""}`; }
  else {
    const st = stateOf(info.exp, v.data), left = (v.data?.expiresAtMs || info.exp) - now();
    sub.textContent = st.k === "live" ? `Live · updated ${ago(st.fix)} · ${fmtLeft(left)} left${p.acc ? " · " + accText(p.acc) : ""}`
      : st.k === "stale" ? `No recent updates · last seen ${fmtTime(st.fix)}` : st.k === "waiting" ? "Waiting for first update…" : `Live location ended${st.fix ? " · last seen " + fmtTime(st.fix) : ""}`;
    v.el.classList.toggle("ended", st.k === "ended"); v.el.classList.toggle("stale", st.k === "stale");
    if (st.k === "ended") v.el.querySelector("[data-stop]")?.remove();
  }
  if (v.map && v.marker) {
    const prev = v.marker.getLatLng(); if (prev.lat !== p.lat || prev.lng !== p.lng) {
      v.marker.setLatLng([p.lat, p.lng]); v.circle.setLatLng([p.lat, p.lng]).setRadius(Math.max(p.acc, 5)); v.trailPts.push([p.lat, p.lng]); v.trail.setLatLngs(v.trailPts.slice(-200));
      if (!v.map.getBounds().pad(-0.2).contains([p.lat, p.lng])) v.map.panTo([p.lat, p.lng], { animate: true });
    }
  }
}

/* ---------- delegated clicks ---------- */
document.addEventListener("click", (e) => {
  const stop = e.target.closest(".nl-card-stop, .nl-bar [data-stop]"); if (stop) { e.stopPropagation(); stopSession(stop.dataset.stop, "user"); return; }
  const card = e.target.closest("#chatMessagesBody .nl-card"); if (card) openViewer(card);
}, true);
document.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.classList?.contains("nl-card")) { e.preventDefault(); openViewer(e.target); } });

/* ---------- boot ---------- */
(async function boot() {
  for (let i = 0; i < 300; i++) { if (db() && me()) break; await new Promise((r) => setTimeout(r, 200)); }
  if (!db() || !me()) return;
  flushStopQueue(); sweepOld(); resumeSessions();
})();

window.NetChatLocation = { open: openSheet, cardHTML, stopAll: () => [...sessions.keys()].forEach((sid) => stopSession(sid, "user")), activeSessions: () => [...sessions.values()], _test: { project, staticMapInner, stateOf, dist } };
