/* =====================================================================
   NetChat Calls v2 — voice/video calls for 1:1 and small groups (mesh).
   Vanilla JS + Firebase Firestore signalling (Spark plan, no Cloud Functions).

   Data model (extends the existing `calls` collection, 1:1 legacy fields kept):
     calls/{callId}                 { offer:{callerId,receiverId,conversationId,callType,createdAt},
                                      participants:[uid], ringing:[uid], status, callType, title,
                                      createdBy, answeredAt, endedAt, endedBy }
     calls/{callId}/members/{uid}   { state, micOn, camOn, sid, joinedAt, updatedAt }   (own doc only)
     calls/{callId}/signals/{id}    { from, to, fromSid, toSid, type, data, t }          (SDP + ICE)
   ===================================================================== */
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const { doc, collection, setDoc, updateDoc, getDoc, getDocs, addDoc, deleteDoc, onSnapshot, query, where, serverTimestamp, arrayRemove, arrayUnion } = F;

const MAX_PARTICIPANTS = 6;          // direct (mesh) calls: every participant uploads to every other one
const MAX_GROUP = 12;                // group calls go through the LiveKit server (firestore.rules must allow 12)
const TOKEN_URL = window.NETCHAT_TOKEN_URL || "https://netchat-calls.netchat37.workers.dev/token";
const SDK_URL = "https://cdn.jsdelivr.net/npm/livekit-client@2.15.0/dist/livekit-client.umd.min.js";
const RING_MS = Number(window.NETCHAT_CALL_RING_MS) || 45000;               // unanswered calls become "missed" after this
const STALE_RING_MS = 90000;         // ignore ringing records older than this (caller crashed)
const RESTART_LIMIT = 3;             // ICE restarts per outage before a peer is marked failed
const DISCONNECT_GRACE = 4000;       // wait before restarting a "disconnected" peer
const FAIL_GRACE = 45000;            // an outage this long marks the peer failed

const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const sleep = (n) => new Promise((r) => setTimeout(r, n));
const db = () => window.netChatDB;
const me = () => window.netChatAuthUser?.uid || null;
const toast = (m) => { try { (window.netChatToast || console.log)(m); } catch { /* ignore */ } };
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const ms = (t) => (t?.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : typeof t === "number" ? t : 0);
const DEFAULT_AVATAR = "default-avatar.png";

/* ---------- ICE configuration ----------
   STUN alone only works when both peers sit behind NATs that allow hole-punching. Symmetric NATs, many
   mobile carriers and corporate firewalls need a TURN relay. NetChat ships NO TURN server (a relay needs a
   public server with bandwidth, which no free Firebase plan provides). If you obtain TURN credentials, put
   them in netchat-ice-config.js → window.NETCHAT_ICE_SERVERS and they are used automatically. */
function iceConfig() {
  const extra = Array.isArray(window.NETCHAT_ICE_SERVERS) ? window.NETCHAT_ICE_SERVERS : [];
  return {
    iceServers: [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302", "stun:stun2.l.google.com:19302", "stun:stun.cloudflare.com:3478"] }, ...extra],
    iceCandidatePoolSize: 2
  };
}
const hasTurn = () => (window.NETCHAT_ICE_SERVERS || []).some((s) => [].concat(s.urls || []).some((u) => /^turns?:/i.test(u)));

/* ---------- profiles ---------- */
const profileCache = new Map();
async function profile(uid) {
  if (profileCache.has(uid)) return profileCache.get(uid);
  let p = { uid, name: "NetChat user", avatar: "" };
  try {
    const s = await getDoc(doc(db(), "user", uid));
    if (s.exists()) { const d = s.data(); p = { uid, name: d.userFullname || d.userName || "NetChat user", avatar: d.profileImage || "" }; }
  } catch { /* offline: keep placeholder */ }
  profileCache.set(uid, p);
  return p;
}
const initials = (n) => String(n || "?").trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() || "").join("") || "?";

/* ---------- state ---------- */
let S = null;               // active call session
let incoming = null;        // { id, data, caller } currently ringing on this device
let incomingUnsub = null;
let ui = null;              // cached DOM
let tick = null;
let wakeLock = null;
let tone = null;

/* ---------- ringtone (generated with WebAudio — no audio asset needed) ---------- */
function startTone(kind) {
  stopTone();
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext; if (!Ctx) return;
    const ctx = new Ctx(); const gain = ctx.createGain(); gain.gain.value = 0; gain.connect(ctx.destination);
    const osc = ctx.createOscillator(); osc.type = "sine"; osc.connect(gain); osc.start();
    const pattern = kind === "ring" ? [[880, 0.4], [660, 0.4], [0, 1.2]] : [[440, 1.0], [0, 3.0]];
    let i = 0, alive = true;
    const step = () => {
      if (!alive) return; const [f, d] = pattern[i++ % pattern.length];
      if (f) { osc.frequency.setValueAtTime(f, ctx.currentTime); gain.gain.setTargetAtTime(kind === "ring" ? 0.12 : 0.05, ctx.currentTime, 0.02); } else gain.gain.setTargetAtTime(0, ctx.currentTime, 0.02);
      tone.timer = setTimeout(step, d * 1000);
    };
    tone = { ctx, osc, timer: 0, stop() { alive = false; clearTimeout(this.timer); try { osc.stop(); } catch { /* */ } try { ctx.close(); } catch { /* */ } } };
    ctx.resume?.().catch(() => {}); step();
  } catch { /* audio blocked until a gesture; ringing UI still shows */ }
  if (kind === "ring") try { navigator.vibrate?.([400, 250, 400, 1200]); } catch { /* */ }
}
function stopTone() { tone?.stop(); tone = null; try { navigator.vibrate?.(0); } catch { /* */ } }

/* ---------- permission / media errors ---------- */
function mediaErrorText(e, wantVideo) {
  const n = e?.name || "";
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) return "Calls need a secure (HTTPS) connection and a browser that supports microphone access.";
  if (n === "NotAllowedError" || n === "SecurityError") return wantVideo ? "Camera or microphone permission was denied. Allow access in your browser or phone settings, then try again." : "Microphone permission was denied. Allow microphone access in your browser or phone settings, then try again.";
  if (n === "NotFoundError" || n === "OverconstrainedError") return "No microphone was found on this device.";
  if (n === "NotReadableError" || n === "AbortError") return "Your microphone or camera is being used by another app. Close it and try again.";
  return "Could not start your microphone" + (wantVideo ? " and camera" : "") + ". " + (e?.message || "");
}
async function acquireMedia(wantVideo, group) {
  if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) { const e = new Error("insecure"); throw e; }
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  const video = group ? { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 20, max: 24 } } : { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 } };
  try { return { stream: await navigator.mediaDevices.getUserMedia({ audio, video: wantVideo ? video : false }), camError: null }; }
  catch (e) {
    if (!wantVideo) throw e;
    // Camera failed but the microphone may still work: join with the camera off instead of failing the call.
    try { return { stream: await navigator.mediaDevices.getUserMedia({ audio, video: true }), camError: null }; } catch { /* camera really unavailable */ }
    return { stream: await navigator.mediaDevices.getUserMedia({ audio, video: false }), camError: e };
  }
}

/* ---------- signalling helpers ---------- */
const callRef = (id) => doc(db(), "calls", id);
const memberRef = (id, uid) => doc(db(), "calls", id, "members", uid);
const signals = (id) => collection(db(), "calls", id, "signals");
let sigCounter = 0;
async function sendSignal(p, type, data) {
  if (!S) return;
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  if (payload.length > 24000) throw new Error("Signal too large");
  await addDoc(signals(S.id), { from: S.myUid, to: p.uid, fromSid: S.sid, toSid: p.sid, type, data: payload, t: Date.now(), n: ++sigCounter });
}
function queueCandidate(p, cand) {
  p.candBuf.push(cand);
  clearTimeout(p.candTimer);
  p.candTimer = setTimeout(() => flushCandidates(p), 220);   // batch: one write instead of ~15
}
function flushCandidates(p) {
  clearTimeout(p.candTimer);
  if (!p.candBuf.length || !S) return;
  const batch = p.candBuf.splice(0); sendSignal(p, "candidates", batch).catch((e) => console.warn("NetChat call: candidate send failed", e));
}

/* ---------- group calls: one upload to the LiveKit server (SFU) ---------- */
let sdk = null;
function loadSdk() {
  if (window.LivekitClient) return Promise.resolve(window.LivekitClient);
  return sdk ||= new Promise((ok, no) => {
    const el = document.createElement("script"); el.src = SDK_URL;
    el.onload = () => ok(window.LivekitClient);
    el.onerror = () => { sdk = null; el.remove(); no(new Error("Could not load the group call library")); };
    document.head.appendChild(el);
  });
}
function sfuPeer(uid) {
  let p = S.peers.get(uid);
  if (!p) { p = { uid, sfu: true, remote: new MediaStream(), state: "connected" }; S.peers.set(uid, p); }
  if (!S.startedAt) { S.startedAt = Date.now(); S.everConnected = true; stopTone(); }
  return p;
}
function sfuTrack(uid, track, add) {
  const p = sfuPeer(uid), t = track.mediaStreamTrack;
  p.remote = new MediaStream([...p.remote.getTracks().filter((x) => x.kind !== t.kind), ...(add ? [t] : [])]);
  scheduleRender();
}
/* keep what the server has in step with my microphone and camera */
function sfuSync(s = S) {
  if (!s?.room) return;
  s.syncChain = (s.syncChain || Promise.resolve()).then(async () => {
    if (S !== s || s.room.state !== "connected") return;
    for (const [kind, source] of [["audio", "microphone"], ["video", "camera"]]) {
      const want = s.local[kind], have = s.sent[kind];
      if (want === have) continue;
      if (have) await s.room.localParticipant.unpublishTrack(have, false);
      s.sent[kind] = null;
      if (want) { await s.room.localParticipant.publishTrack(want, { source, stream: "netchat", simulcast: kind === "video" }); s.sent[kind] = want; }
    }
  }).catch((e) => { console.warn("NetChat call: publish failed", e); toast("Your camera or microphone couldn’t be sent."); });
}
async function connectRoom(s, attempt = 1) {
  try {
    const LK = await loadSdk();
    const res = await fetch(TOKEN_URL, { method: "POST", headers: { Authorization: "Bearer " + await window.netChatAuthUser.getIdToken(), "Content-Type": "application/json" }, body: JSON.stringify({ callId: s.id }) });
    const pass = await res.json();
    if (!res.ok) throw new Error(pass.error || "Could not get a call pass");
    if (S !== s) return;
    const room = new LK.Room({ dynacast: true }), E = LK.RoomEvent;
    s.room = room; s.sent = { audio: null, video: null };
    const live = (fn) => (...a) => { if (S === s && s.room === room) fn(...a); };
    const all = (state) => { s.peers.forEach((p) => { p.state = state; }); setStatusLine(); scheduleRender(); };
    room.on(E.ParticipantConnected, live((who) => { sfuPeer(who.identity); scheduleRender(); }))
      .on(E.ParticipantDisconnected, live((who) => { s.peers.delete(who.identity); scheduleRender(); }))
      .on(E.TrackPublished, live((pub) => { if (s.peers.size > 3) pub.setVideoQuality?.(LK.VideoQuality.LOW); }))
      .on(E.TrackSubscribed, live((track, pub, who) => { if (track.kind === "video" && s.peers.size > 3) pub.setVideoQuality?.(LK.VideoQuality.LOW); sfuTrack(who.identity, track, true); }))
      .on(E.TrackUnsubscribed, live((track, pub, who) => { if (s.peers.has(who.identity)) sfuTrack(who.identity, track, false); }))
      .on(E.TrackMuted, live(scheduleRender)).on(E.TrackUnmuted, live(scheduleRender))
      .on(E.Reconnecting, live(() => all("reconnecting"))).on(E.Reconnected, live(() => { all("connected"); sfuSync(s); }))
      .on(E.Disconnected, live(() => {
        s.room = null; s.peers.clear(); scheduleRender(); showBanner("Connection lost. Reconnecting…");
        setTimeout(() => { if (S === s) connectRoom(s, 1); }, 3000);
      }));
    await room.connect(pass.url, pass.token);
    if (S !== s) { room.disconnect(); return; }
    hideBanner(); room.remoteParticipants.forEach((who) => sfuPeer(who.identity));
    sfuSync(s); setStatusLine(); scheduleRender();
  } catch (e) {
    console.warn("NetChat call: group connection failed", e);
    if (S !== s) return;
    s.room?.disconnect(); s.room = null;
    if (attempt < 4) { showBanner("Connecting to the group call…"); setTimeout(() => { if (S === s) connectRoom(s, attempt + 1); }, attempt * 2500); }
    else leave("Couldn’t join the group call. " + (e.message || ""));
  }
}

const alertCall = (callId, kind) => { window.NCPush?.notifyCall?.(callId, kind)?.catch?.(() => {}); };

/* ---------- peers ---------- */
function ensurePeer(uid) {
  if (!S || S.sfu || uid === S.myUid) return null;
  const m = S.members.get(uid);
  if (!m || m.state !== "joined" || !m.sid) return null;
  let p = S.peers.get(uid);
  if (p && p.sid === m.sid) return p;
  if (p) closePeer(uid);
  p = { uid, sid: m.sid, initiator: S.myUid < uid, pc: null, remote: new MediaStream(), candBuf: [], pendingRemote: [], state: "connecting", restarts: 0, making: false, disc: 0, fail: 0, candTimer: 0 };
  const pc = new RTCPeerConnection(iceConfig()); p.pc = pc;
  pc.onicecandidate = (e) => { if (e.candidate) queueCandidate(p, e.candidate.toJSON()); else flushCandidates(p); };
  pc.ontrack = (e) => { p.remote = new MediaStream([...p.remote.getTracks().filter((x) => x.kind !== e.track.kind), e.track]); e.track.onunmute = e.track.onmute = e.track.onended = () => scheduleRender(); scheduleRender(); };
  pc.oniceconnectionstatechange = () => onIce(p);
  pc.onconnectionstatechange = () => { if (pc.connectionState === "failed") onIce(p); };
  S.peers.set(uid, p);
  if (p.initiator) {                 // initiator creates the m-lines; the video sender starts empty when the camera is off
    pc.addTransceiver("audio", { direction: "sendrecv", streams: [S.local.stream] });
    pc.addTransceiver("video", { direction: "sendrecv", streams: [S.local.stream] });
    attachLocal(p);
    makeOffer(p, false).catch((e) => peerError(p, e));
  }
  scheduleRender();
  return p;
}
function attachLocal(p) {
  const jobs = [];
  for (const t of p.pc.getTransceivers()) {
    const kind = t.receiver?.track?.kind; if (!kind) continue;
    try { t.direction = "sendrecv"; } catch { /* */ }
    try { t.sender.setStreams?.(S.local.stream); } catch { /* */ }
    jobs.push(t.sender.replaceTrack(kind === "audio" ? S.local.audio : S.local.video || null).catch((e) => console.warn("NetChat call: could not send " + kind, e)));
  }
  return Promise.all(jobs);
}
async function makeOffer(p, iceRestart) {
  if (p.making || !S || p.pc.signalingState === "closed") return; p.making = true;
  try { const offer = await p.pc.createOffer({ iceRestart: !!iceRestart }); await p.pc.setLocalDescription(offer); await sendSignal(p, "offer", { type: offer.type, sdp: offer.sdp }); }
  finally { p.making = false; }
}
async function flushRemote(p) { while (p.pendingRemote.length && p.pc.remoteDescription) { const c = p.pendingRemote.shift(); await p.pc.addIceCandidate(c).catch(() => {}); } }
async function handleSignal(sig) {
  if (!S) return;
  const m = S.members.get(sig.from);
  if (sig.toSid !== S.sid) return;                                   // addressed to an earlier session of mine
  if (!m || m.sid !== sig.fromSid) { S.earlySignals.push(sig); return; }  // sender's member doc hasn't arrived yet
  const p = ensurePeer(sig.from); if (!p) return;
  let data; try { data = JSON.parse(sig.data); } catch { return; }
  const pc = p.pc;
  if (sig.type === "offer") {
    if (p.initiator && pc.signalingState !== "stable") return;       // glare is impossible by construction; ignore stray offers
    await pc.setRemoteDescription(data); await attachLocal(p); await flushRemote(p);
    const answer = await pc.createAnswer(); await pc.setLocalDescription(answer);
    await sendSignal(p, "answer", { type: answer.type, sdp: answer.sdp });
  } else if (sig.type === "answer") {
    if (pc.signalingState === "have-local-offer") { await pc.setRemoteDescription(data); await flushRemote(p); }
  } else if (sig.type === "candidates") {
    for (const c of data) { if (pc.remoteDescription) await pc.addIceCandidate(c).catch(() => {}); else p.pendingRemote.push(c); }
  } else if (sig.type === "restart") {
    if (p.initiator) await makeOffer(p, true);
  }
}
function consumeSignals(batch) {
  batch.sort((a, b) => (a.data_t - b.data_t) || (a.data_n - b.data_n));
  for (const s of batch) {
    S.sigChain = S.sigChain.then(() => handleSignal(s.data)).catch((e) => console.warn("NetChat call signal error", e))
      .finally(() => deleteDoc(s.ref).catch(() => {}));          // consumed → remove, keeps the subcollection empty
  }
}
function replayEarlySignals() {
  if (!S?.earlySignals.length) return;
  const keep = []; const ready = [];
  for (const s of S.earlySignals) { const m = S.members.get(s.from); (m && m.sid === s.fromSid ? ready : keep).push(s); }
  S.earlySignals = keep; ready.forEach((s) => { S.sigChain = S.sigChain.then(() => handleSignal(s)).catch(() => {}); });
}

/* ---------- connection health, reconnection ---------- */
function onIce(p) {
  if (!S || S.peers.get(p.uid) !== p) return;
  const st = p.pc.iceConnectionState;
  if (st === "connected" || st === "completed") {
    clearTimeout(p.disc); clearTimeout(p.fail); p.fail = 0; p.restarts = 0; p.state = "connected";
    if (!S.startedAt) { S.startedAt = Date.now(); S.everConnected = true; stopTone(); }
    setStatusLine(); scheduleRender();
  } else if (st === "disconnected") {
    if (p.state === "connected") p.state = "reconnecting";
    clearTimeout(p.disc); p.disc = setTimeout(() => { if (S && p.pc.iceConnectionState !== "connected" && p.pc.iceConnectionState !== "completed") requestRestart(p); }, DISCONNECT_GRACE);
    armFail(p); scheduleRender();
  } else if (st === "failed") {
    p.state = "reconnecting"; requestRestart(p); armFail(p); scheduleRender();
  }
}
function armFail(p) {
  if (p.fail) return;
  p.fail = setTimeout(() => {
    p.fail = 0; if (!S || S.peers.get(p.uid) !== p || p.state === "connected") return;
    p.state = "failed"; scheduleRender();
    if (S.participantsCount() <= 2 && S.otherJoined().length <= 1) { toast("Connection lost" + (hasTurn() ? "." : ". Some networks block direct calls; a TURN relay would be needed.")); leave("Connection lost"); }
    else toast(`Couldn’t connect to ${S.nameOf(p.uid)}`);
  }, FAIL_GRACE);
}
function requestRestart(p) {
  if (!S || p.sfu || p.restarts >= RESTART_LIMIT) return; p.restarts++; p.lastRestart = Date.now();
  if (p.initiator) makeOffer(p, true).catch((e) => peerError(p, e));
  else sendSignal(p, "restart", {}).catch(() => {});
}
function peerError(p, e) { console.warn("NetChat call: peer error", e); p.state = "failed"; scheduleRender(); }
function closePeer(uid) {
  const p = S?.peers.get(uid); if (!p) return;
  clearTimeout(p.disc); clearTimeout(p.fail); clearTimeout(p.candTimer);
  try { p.pc.onicecandidate = p.pc.ontrack = p.pc.oniceconnectionstatechange = p.pc.onconnectionstatechange = null; p.pc.close(); } catch { /* */ }
  S.peers.delete(uid);
}
window.addEventListener("online", () => { if (!S) return; hideBanner(); S.peers.forEach((p) => { if (p.state !== "connected") { p.restarts = 0; requestRestart(p); } }); });
window.addEventListener("offline", () => { if (S) showBanner("You’re offline. Trying to reconnect…"); });

const LEVELS = ["Good connection", "Unstable connection", "Poor connection"];
/* turn WebRTC statistics reports into loss %, delay and jitter since the previous sample */
function readStats(reports, store) {
  let rtt = 0, jitter = 0, out = 0, lost = 0, got = 0;
  for (const report of reports) report?.forEach((x) => {
    if (x.type === "candidate-pair" && x.state === "succeeded" && x.nominated) rtt = Math.max(rtt, (x.currentRoundTripTime || 0) * 1000);
    if (x.type === "remote-inbound-rtp") { out = Math.max(out, (x.fractionLost || 0) * 100); rtt = Math.max(rtt, (x.roundTripTime || 0) * 1000); }
    if (x.type === "inbound-rtp") {
      const prev = store.get(x.id); store.set(x.id, { l: x.packetsLost || 0, r: x.packetsReceived || 0 });
      if (prev) { lost += Math.max(0, (x.packetsLost || 0) - prev.l); got += Math.max(0, (x.packetsReceived || 0) - prev.r); }
      jitter = Math.max(jitter, (x.jitter || 0) * 1000);
    }
  });
  const loss = Math.max(out, lost + got ? (100 * lost) / (lost + got) : 0);
  const level = loss > 8 || rtt > 600 || jitter > 100 ? 2 : loss > 3 || rtt > 300 || jitter > 50 ? 1 : 0;
  const why = loss > 3 ? `High packet loss (${Math.round(loss)}%)` : rtt > 300 ? `Slow response (${Math.round(rtt)} ms)` : jitter > 50 ? "Connection is unsteady" : "";
  return { level, why };
}
async function measure() {
  const s = S; if (!s) return;
  const reports = []; let server = 0;
  try {
    if (s.room) {
      const people = [s.room.localParticipant, ...s.room.remoteParticipants.values()];
      for (const who of people) {
        if (who.connectionQuality === "poor" || who.connectionQuality === "lost") server = 2;
        for (const pub of who.trackPublications?.values() || []) reports.push(await pub.track?.getRTCStatsReport?.());
      }
    } else for (const p of s.peers.values()) if (p.pc && p.state === "connected") reports.push(await p.pc.getStats());
  } catch { return; }
  if (S !== s || (!reports.some(Boolean) && !server)) return;
  const now = readStats(reports, s.stats ||= new Map());
  const level = Math.max(now.level, server);
  if (level === s.lastLevel) s.streak = (s.streak || 1) + 1; else { s.lastLevel = level; s.streak = 1; }
  if (s.streak >= 2) { s.quality = level; s.why = now.why || (level ? "Weak network" : ""); }
  if (s.streak === 3 && (level === 2 || level === 0)) saveData(s, level === 2);   // recover: send less on a bad link
  showQuality();
}
function saveData(s, on) {
  if (!!s.saving === on) return; s.saving = on;
  s.room?.remoteParticipants.forEach((who) => who.trackPublications?.forEach((pub) => { if (pub.kind === "video") pub.setVideoQuality?.(on ? 0 : 2); }));
  s.peers.forEach((p) => p.pc?.getSenders().forEach((sender) => {
    if (sender.track?.kind !== "video") return;
    const params = sender.getParameters(); if (!params.encodings?.length) return;
    if (on) Object.assign(params.encodings[0], { maxBitrate: 200000, scaleResolutionDownBy: 2 });
    else { delete params.encodings[0].maxBitrate; params.encodings[0].scaleResolutionDownBy = 1; }
    sender.setParameters(params).catch(() => {});
  }));
}
function showQuality() {
  if (!S || !ui) return;
  const reconnecting = !navigator.onLine || S.room?.state === "reconnecting" || [...S.peers.values()].some((p) => p.state === "reconnecting");
  const known = S.quality !== undefined && S.startedAt;
  ui.quality.hidden = !reconnecting && !known;
  const level = reconnecting ? 2 : S.quality || 0;
  ui.quality.dataset.level = level; ui.quality.textContent = reconnecting ? "Reconnecting" : LEVELS[level];
  ui.net.hidden = reconnecting || !known || !level;
  ui.net.textContent = `${S.why || "Weak network"} — audio and video may be affected.`;
}

/* every 3 s: resume paused players, keep retrying a dropped link, never leave a frozen picture on screen */
async function watchdog() {
  if (!S || !ui) return;
  measure();
  for (const t of [ui.self, ...ui.tiles.values()]) if (t?.video.srcObject && t.video.paused) t.video.play().catch(() => {});
  for (const p of S.peers.values()) {
    if (p.state === "reconnecting" && navigator.onLine && Date.now() - (p.lastRestart || 0) > 8000) { p.restarts = 0; requestRestart(p); }
    if (p.sfu || p.state !== "connected" || S.members.get(p.uid)?.camOn !== true) { p.still = 0; p.frozen = false; continue; }
    let frames = null;
    try { (await p.pc.getStats()).forEach((x) => { if (x.type === "inbound-rtp" && x.kind === "video") frames = (frames || 0) + (x.framesDecoded || 0); }); } catch { continue; }
    if (frames === null) continue;
    p.still = frames === p.frames ? (p.still || 0) + 1 : 0; p.frames = frames;
    const frozen = p.still >= 3; if (frozen !== !!p.frozen) { p.frozen = frozen; scheduleRender(); }
    if (p.still >= 5 && Date.now() - (p.lastRestart || 0) > 30000) { p.restarts = 0; requestRestart(p); }
  }
}

/* ---------- local controls (independent per user) ---------- */
async function setMic(on) {
  if (!S?.local.audio) return;
  S.local.audio.enabled = on; S.local.micOn = on;
  await pushMember({ micOn: on }); scheduleRender();
}
async function setCamera(on) {
  if (!S) return;
  if (!on) {
    const v = S.local.video;
    S.local.video = null; S.local.camOn = false;
    S.peers.forEach((p) => p.pc?.getSenders().filter((s) => s.track && s.track.kind === "video").forEach((s) => s.replaceTrack(null).catch(() => {})));
    if (v) { try { v.stop(); } catch { /* */ } S.local.stream.removeTrack(v); }   // releases the camera hardware (LED off)
    sfuSync(); await pushMember({ camOn: false }); scheduleRender(); return;
  }
  try {
    const group = S.participantsCount() > 2;
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: S.local.facing, width: { ideal: group ? 640 : 1280 }, height: { ideal: group ? 480 : 720 }, frameRate: { ideal: 24, max: 30 } } });
    const track = stream.getVideoTracks()[0];
    track.onended = () => { if (S?.local.video === track) setCamera(false); };
    S.local.video = track; S.local.camOn = true; S.local.stream.addTrack(track);
    S.peers.forEach((p) => p.pc?.getTransceivers().filter((t) => t.receiver?.track?.kind === "video").forEach((t) => { try { t.direction = "sendrecv"; } catch { /* */ } t.sender.replaceTrack(track).catch(() => {}); }));
    sfuSync(); await pushMember({ camOn: true }); scheduleRender();
  } catch (e) { toast(mediaErrorText(e, true)); }
}
async function switchCamera() {
  if (!S || !S.local.camOn || S.switching) return; S.switching = true; ui.switchBtn.disabled = true;
  try {
    const cams = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
    const old = S.local.video; const settings = old?.getSettings?.() || {};
    let constraints;
    if (settings.facingMode || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent)) {
      const next = S.local.facing === "user" ? "environment" : "user"; constraints = { facingMode: { ideal: next } }; S.local.facing = next;
    } else {
      if (cams.length < 2) { toast("No other camera was found on this device."); return; }
      const i = cams.findIndex((c) => c.deviceId === settings.deviceId); constraints = { deviceId: { exact: cams[(i + 1) % cams.length].deviceId } };
    }
    old?.stop();      // some phones can only open one camera at a time, so release first
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ video: constraints }); }
    catch (e) {
      S.local.facing = S.local.facing === "user" ? "environment" : "user";
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: S.local.facing } });   // restore previous camera
      toast("That camera couldn’t be opened.");
    }
    const track = stream.getVideoTracks()[0]; track.onended = () => { if (S?.local.video === track) setCamera(false); };
    if (old) S.local.stream.removeTrack(old); S.local.stream.addTrack(track); S.local.video = track;
    S.peers.forEach((p) => p.pc?.getTransceivers().filter((t) => t.receiver?.track?.kind === "video").forEach((t) => t.sender.replaceTrack(track).catch(() => {})));
    sfuSync(); const real = track.getSettings?.().facingMode; if (real) S.local.facing = real;
    scheduleRender();
  } catch (e) { toast(mediaErrorText(e, true)); }
  finally { if (S) { S.switching = false; ui.switchBtn.disabled = false; } }
}
async function pushMember(patch) {
  if (!S) return;
  try { await setDoc(memberRef(S.id, S.myUid), { ...patch, updatedAt: serverTimestamp() }, { merge: true }); } catch (e) { console.warn("NetChat call: member update failed", e); }
}

/* ---------- session lifecycle ---------- */
function newSession(id, data, local, camError) {
  const sess = {
    id, myUid: me(), sid: Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4),
    type: data.callType || data.offer?.callType || "video", title: data.title || "", creator: data.createdBy || data.offer?.callerId,
    participants: [...(data.participants || [data.offer?.callerId, data.offer?.receiverId])], local,
    ringing: [...(data.ringing || [])], original: [...(data.ringing || [])], inviteTimers: [], sfu: !!data.title, conversationId: data.offer?.conversationId || "", room: null,
    peers: new Map(), members: new Map(), unsubs: [], earlySignals: [], sigChain: Promise.resolve(),
    startedAt: 0, everConnected: false, leaving: false, status: data.status || "calling", ringTimer: 0, switching: false,
    names: new Map(), camError,
    participantsCount() { return this.participants.length; },
    otherJoined() { return [...this.members.values()].filter((m) => m.uid !== this.myUid && m.state === "joined"); },
    nameOf(uid) { return this.names.get(uid)?.name || "Participant"; }
  };
  return sess;
}
async function joinSession(id, data, media, role) {
  const { stream, camError } = media;
  const audio = stream.getAudioTracks()[0] || null, video = stream.getVideoTracks()[0] || null;
  const local = { stream, audio, video, micOn: true, camOn: !!video, facing: "user" };
  S = newSession(id, data, local, camError);
  S.role = role;
  if (video) video.onended = () => { if (S?.local.video === video) setCamera(false); };
  await Promise.all(S.participants.map(async (u) => S.names.set(u, await profile(u))));
  buildUI(); showCallUI(); setStatusLine(); startTicker(); requestWake();
  if (camError) toast("Camera unavailable — joined with your camera off.");
  S.unsubs.push(onSnapshot(callRef(id), onCallDoc, (e) => console.warn("NetChat call: doc listener", e)));
  S.unsubs.push(onSnapshot(collection(db(), "calls", id, "members"), onMembers, (e) => console.warn("NetChat call: members listener", e)));
  S.unsubs.push(onSnapshot(query(signals(id), where("to", "==", S.myUid)), (snap) => {
    const batch = []; snap.docChanges().forEach((c) => { if (c.type === "added") { const d = c.doc.data(); batch.push({ ref: c.doc.ref, data: d, data_t: d.t || 0, data_n: d.n || 0 }); } });
    if (batch.length) consumeSignals(batch);
  }, (e) => console.warn("NetChat call: signal listener", e)));
  await setDoc(memberRef(id, S.myUid), { uid: S.myUid, state: "joined", sid: S.sid, micOn: true, camOn: !!video, joinedAt: serverTimestamp(), updatedAt: serverTimestamp() });
  if (S?.sfu) connectRoom(S);
}
function onCallDoc(snap) {
  if (!S || !snap.exists()) return;
  const d = snap.data(); S.status = d.status;
  if (Array.isArray(d.participants)) {
    const added = d.participants.filter((u) => !S.participants.includes(u));
    S.participants = [...d.participants];
    added.forEach(async (u) => { S.names.set(u, await profile(u)); scheduleRender(); });
  }
  S.ringing = d.ringing || [];
  if (["ended", "missed", "rejected"].includes(d.status) && !S.leaving) {
    const why = d.status === "missed" ? (S.role === "caller" ? "No answer" : "Call ended") : d.status === "rejected" ? "Call declined" : "Call ended";
    destroy(why);
  } else { if (!S.leaving) checkAlone(); scheduleRender(); }
}
function checkAlone() {
  clearTimeout(S.aloneTimer);
  if (S.everConnected && S.participantsCount() > 2 && S.otherJoined().length === 0 && !(S.ringing || []).length) {
    S.aloneTimer = setTimeout(() => { if (S && S.otherJoined().length === 0 && !(S.ringing || []).length) leave("Everyone else has left the call"); }, 2500);
  }
}
function onMembers(snap) {
  if (!S) return;
  snap.docChanges().forEach((c) => {
    const d = c.doc.data(); const prev = S.members.get(c.doc.id);
    if (c.type === "removed") S.members.delete(c.doc.id); else S.members.set(c.doc.id, { ...d, uid: c.doc.id });
    if (!S.sfu && prev && prev.sid !== d.sid && c.doc.id !== S.myUid) closePeer(c.doc.id);
  });
  for (const [uid, m] of S.members) {
    if (uid === S.myUid) continue;
    if (m.state === "joined") ensurePeer(uid); else if (!S.sfu && S.peers.has(uid)) closePeer(uid);
  }
  replayEarlySignals();
  // 1:1 caller: the callee declined / was busy → finish cleanly
  if (S.role === "caller" && S.participantsCount() === 2 && !S.everConnected) {
    const other = [...S.members.values()].find((m) => m.uid !== S.myUid);
    if (other && (other.state === "declined" || other.state === "busy")) { const busy = other.state === "busy"; destroy(busy ? "User is busy on another call" : "Call declined", { end: busy ? "missed" : "rejected" }); return; }
  }
  // group: everyone else has left and nobody is still being rung → end for the last person after a short grace period
  checkAlone();
  // someone else left a 1:1 call that had started: end it
  if (S.everConnected && S.participantsCount() === 2 && S.otherJoined().length === 0) { leave("Call ended"); return; }
  setStatusLine(); scheduleRender();
}

/* ---------- starting calls ---------- */
async function start({ type, uids, conversationId, title }) {
  if (S || incoming) { toast("You’re already in a call."); return false; }
  const myUid = me(); if (!myUid || !db()) { toast("Sign in to make calls."); return false; }
  uids = [...new Set(uids)].filter((u) => u && u !== myUid).slice(0, (title ? MAX_GROUP : MAX_PARTICIPANTS) - 1);
  if (!uids.length) { toast("There’s nobody to call."); return false; }
  const group = uids.length > 1;
  if (!group) {
    const own = await getDoc(doc(db(), "user", myUid, "blockedUsers", uids[0])).catch(() => null);
    if (own?.exists()) { toast("Unblock this contact before calling them."); return false; }
  }
  if (!navigator.onLine) { toast("You’re offline. Connect to the internet to call."); return false; }
  let media;
  try { media = await acquireMedia(type === "video", group); }
  catch (e) { toast(mediaErrorText(e, type === "video")); return false; }
  const ref = doc(collection(db(), "calls"));
  const data = {
    offer: { callerId: myUid, receiverId: uids[0], conversationId: conversationId || "", callType: type, createdAt: serverTimestamp() },
    participants: [myUid, ...uids], ringing: uids, status: "calling", callType: type, title: title || "", createdBy: myUid, createdAt: serverTimestamp()
  };
  try { await setDoc(ref, data); }
  catch (e) { media.stream.getTracks().forEach((t) => t.stop()); console.error(e); toast(e?.code === "permission-denied" ? "You can’t call this contact right now." : "Couldn’t start the call. Check your connection."); return false; }
  try { await joinSession(ref.id, { ...data, participants: data.participants }, media, "caller"); }
  catch (e) { console.error(e); destroy("Couldn’t start the call"); return false; }
  window.netChatTrackAchievementEvent?.("call");
  if (!S || S.id !== ref.id) return false;          // already ended (e.g. the callee was busy and answered instantly)
  startTone("ringback");
  S.ringTimer = setTimeout(onRingTimeout, RING_MS);
  alertCall(ref.id, "invite");
  return true;
}
async function onRingTimeout() {
  if (!S || S.role !== "caller") return;
  const unanswered = S.original.filter((u) => S.members.get(u)?.state !== "joined" && (S.ringing || []).includes(u));
  const invitedLater = (S.ringing || []).some((u) => !S.original.includes(u));
  if (S.otherJoined().length === 0 && !invitedLater) { await updateDoc(callRef(S.id), { status: "missed", ringing: [], endedAt: serverTimestamp(), endedBy: S.myUid }).catch(() => {}); alertCall(S.id, "missed"); destroy("No answer", { skipDoc: true }); }
  else if (unanswered.length) { await updateDoc(callRef(S.id), { ringing: arrayRemove(...unanswered) }).catch(() => {}); alertCall(S.id, "missed"); scheduleRender(); }
}
async function startDirect({ conversationId, peerUid, type }) { return start({ type, uids: [peerUid], conversationId }); }
async function startGroup({ conversationId, members, type, title }) {
  const myUid = me(); const others = [...new Set(members || [])].filter((u) => u !== myUid);
  if (conversationId && !S && !incoming && await rejoin(conversationId, type)) return true;
  if (!others.length) { toast("There are no other members to call."); return false; }
  let chosen = others;
  if (others.length > MAX_GROUP - 1) {
    chosen = await pickPeople({ title: `Choose up to ${MAX_GROUP - 1} people to call`, uids: others, max: MAX_GROUP - 1 });
    if (!chosen?.length) return false;
  }
  return start({ type, uids: chosen, conversationId, title: title || "Group call" });
}
/* a group call of this kind is already running: join it (e.g. after leaving) instead of ringing everyone again */
async function rejoin(conversationId, type) {
  let found = null;
  try {
    const snap = await getDocs(query(collection(db(), "calls"), where("participants", "array-contains", me())));
    for (const d of snap.docs) {
      const c = d.data();
      if (c.offer?.conversationId !== conversationId || c.callType !== type || !["calling", "connected"].includes(c.status) || (c.participants || []).length < 3 || Date.now() - ms(c.createdAt) > 4 * 3600e3) continue;
      const members = await getDocs(collection(db(), "calls", d.id, "members"));
      if (members.docs.some((m) => m.id !== me() && m.data().state === "joined")) { found = { id: d.id, data: c }; break; }
    }
  } catch (e) { console.warn("NetChat call: could not check for a running call", e); }
  if (!found) return false;
  let media;
  try { media = await acquireMedia(type === "video", true); }
  catch (e) { toast(mediaErrorText(e, type === "video")); return true; }
  try { await joinSession(found.id, found.data, media, "callee"); await updateDoc(callRef(found.id), { ringing: arrayRemove(me()) }).catch(() => {}); }
  catch (e) { console.error(e); destroy("Couldn’t join the call"); }
  return true;
}

/* ---------- incoming calls ---------- */
function listen() {
  if (incomingUnsub || !me() || !db()) return;
  const q = query(collection(db(), "calls"), where("ringing", "array-contains", me()));
  incomingUnsub = onSnapshot(q, (snap) => {
    snap.docChanges().forEach((c) => {
      if (c.type === "removed") { handled.delete(c.doc.id); if (incoming?.id === c.doc.id) noteMissed(); return; }
      const d = c.doc.data(); const id = c.doc.id;
      if (!["calling", "connected"].includes(d.status) || d.createdBy === me() || handled.has(id)) return;
      const created = ms(d.createdAt) || Date.now();
      if (d.status === "calling" && Date.now() - created > STALE_RING_MS) { updateDoc(callRef(id), { ringing: arrayRemove(me()) }).catch(() => {}); return; }   // stale record: drop myself
      if (S?.id === id || incoming?.id === id) return;
      if (S || incoming) { busyReply(id); return; }
      showIncoming(id, d);
    });
    // a ringing doc that changed to ended/missed
    snap.docs.forEach((x) => { const d = x.data(); if (incoming?.id === x.id && !["calling", "connected"].includes(d.status)) noteMissed(); });
  }, (e) => console.warn("NetChat call: incoming listener", e));
}
async function busyReply(id) {
  try { await setDoc(memberRef(id, me()), { uid: me(), state: "busy", updatedAt: serverTimestamp() }); await updateDoc(callRef(id), { ringing: arrayRemove(me()) }); } catch { /* */ }
}
async function showIncoming(id, d) {
  const callerId = d.createdBy || d.offer?.callerId; const caller = await profile(callerId);
  if (handled.has(id) || incoming || S) return;
  incoming = { id, data: d, caller };
  incoming.timer = setTimeout(async () => {          // my own ringing limit, even if the person who invited me has gone
    if (incoming?.id !== id) return;
    const direct = (d.participants || []).length <= 2;
    handled.add(id); noteMissed();
    await updateDoc(callRef(id), direct ? { ringing: [], status: "missed", endedAt: serverTimestamp(), endedBy: me() } : { ringing: arrayRemove(me()) }).catch(() => {});
  }, RING_MS + 2000);
  setDoc(memberRef(id, me()), { uid: me(), state: "ringing", updatedAt: serverTimestamp() }).catch(() => {});
  buildUI();
  const n = (d.participants || []).length; const group = n > 2;
  ui.inAvatar.src = group ? (d.groupAvatar || caller.avatar || DEFAULT_AVATAR) : (caller.avatar || DEFAULT_AVATAR); ui.inAvatar.onerror = () => { ui.inAvatar.src = DEFAULT_AVATAR; };
  ui.inName.textContent = group && d.title ? d.title : caller.name;
  ui.inKind.textContent = (group ? "Group " : "") + ((d.callType || d.offer?.callType) === "voice" ? "voice call" : "video call") + (group ? ` · ${n} people` : "");
  ui.inSub.textContent = group ? `${caller.name} is calling` : "is calling you";
  ui.inAccept.innerHTML = icon((d.callType || d.offer?.callType) === "voice" ? "call" : "videocam") + "<span>Accept</span>";
  ui.incoming.hidden = false; document.body.classList.add("ncc-ringing"); startTone("ring");
  ui.inAccept.onclick = () => acceptIncoming(); ui.inDecline.onclick = () => declineIncoming();
  if (document.hidden && "Notification" in window && Notification.permission === "granted") {
    try { incoming.notif = new Notification(caller.name, { body: "Incoming " + ui.inKind.textContent, tag: "nc-call-" + id, icon: caller.avatar || DEFAULT_AVATAR, requireInteraction: true }); incoming.notif.onclick = () => { window.focus(); incoming?.notif?.close(); }; } catch { /* */ }
  }
}
const handled = new Set();   // invitations I have already answered or let expire
function noteMissed() {
  if (!incoming) return;
  const name = incoming.caller?.name || "a contact", kind = (incoming.data.callType || incoming.data.offer?.callType) === "voice" ? "voice" : "video";
  hideIncoming(); toast(`Missed ${kind} call from ${name}`);
  if (document.hidden && "Notification" in window && Notification.permission === "granted") try { new Notification("Missed call", { body: `Missed ${kind} call from ${name}`, tag: "nc-missed" }); } catch { /* */ }
}
function hideIncoming() { clearTimeout(incoming?.timer); stopTone(); try { incoming?.notif?.close(); } catch { /* */ } incoming = null; if (ui) ui.incoming.hidden = true; document.body.classList.remove("ncc-ringing"); }
async function acceptIncoming() {
  if (!incoming || S) return; const { id, data } = incoming; handled.add(id); hideIncoming();
  const type = data.callType || data.offer?.callType; const group = (data.participants || []).length > 2;
  let media;
  try { media = await acquireMedia(type === "video", group); }
  catch (e) { toast(mediaErrorText(e, type === "video")); await setDoc(memberRef(id, me()), { uid: me(), state: "declined", updatedAt: serverTimestamp() }).catch(() => {}); updateDoc(callRef(id), { ringing: arrayRemove(me()) }).catch(() => {}); return; }
  try {
    const fresh = await getDoc(callRef(id));
    if (!fresh.exists() || fresh.data().status === "ended" || fresh.data().status === "missed" || fresh.data().status === "rejected") { media.stream.getTracks().forEach((t) => t.stop()); toast("This call has already ended."); return; }
    await joinSession(id, fresh.data(), media, "callee");
    const patch = { ringing: arrayRemove(me()) }; if (fresh.data().status === "calling") { patch.status = "connected"; patch.answeredAt = serverTimestamp(); }
    await updateDoc(callRef(id), patch).catch(() => {});
  } catch (e) { console.error(e); destroy("Couldn’t join the call"); }
}
async function declineIncoming() {
  if (!incoming) return; const { id, data } = incoming; handled.add(id); hideIncoming();
  const direct = (data.participants || []).length <= 2;
  try {
    await setDoc(memberRef(id, me()), { uid: me(), state: "declined", updatedAt: serverTimestamp() });
    await updateDoc(callRef(id), direct ? { ringing: [], status: "rejected", endedAt: serverTimestamp(), endedBy: me() } : { ringing: arrayRemove(me()) });
  } catch (e) { console.warn("NetChat call: decline failed", e); }
}

/* ---------- ending ---------- */
async function leave(message) {
  if (!S || S.leaving) return; S.leaving = true; const s = S;
  clearTimeout(s.ringTimer);
  try { await setDoc(memberRef(s.id, s.myUid), { state: "left", updatedAt: serverTimestamp() }, { merge: true }); } catch { /* */ }
  const others = s.otherJoined().length;
  if (s.participantsCount() <= 2 || others === 0) {
    const status = s.everConnected ? "ended" : "missed";
    try { await updateDoc(callRef(s.id), { status, ringing: [], endedAt: serverTimestamp(), endedBy: s.myUid }); } catch { /* the other side may already have ended it */ }
    if (status === "missed") alertCall(s.id, "missed");
  }
  destroy(message || "Call ended", { skipDoc: true });
}
async function destroy(message, opts = {}) {
  const s = S; if (!s) return;
  S = null;
  try { s.room?.disconnect(); } catch { /* */ }
  clearTimeout(s.ringTimer); clearTimeout(s.aloneTimer); s.inviteTimers.forEach(clearTimeout); stopTone(); clearInterval(tick); tick = null; releaseWake();
  if (opts.end && !opts.skipDoc) updateDoc(callRef(s.id), { status: opts.end, ringing: [], endedAt: serverTimestamp(), endedBy: s.myUid }).catch(() => {});
  s.unsubs.forEach((u) => { try { u(); } catch { /* */ } });
  s.peers.forEach((p) => { clearTimeout(p.disc); clearTimeout(p.fail); clearTimeout(p.candTimer); try { p.pc.close(); } catch { /* */ } });
  s.local.stream?.getTracks().forEach((t) => { try { t.stop(); } catch { /* */ } });
  // remove signalling documents I wrote that were never consumed
  try { const mine = await getDocs(query(signals(s.id), where("from", "==", s.myUid))); mine.forEach((d) => deleteDoc(d.ref).catch(() => {})); } catch { /* */ }
  if (ui) { ui.root.hidden = true; ui.mini.hidden = true; ui.stage.innerHTML = ""; ui.pipHost.innerHTML = ""; ui.rosterList.innerHTML = ""; ui.root.classList.remove("roster-open"); hideBanner(); }
  document.body.classList.remove("ncc-active");
  if (message) toast(message);
}
window.addEventListener("pagehide", () => { if (S && !S.leaving) { try { setDoc(memberRef(S.id, S.myUid), { state: "left", updatedAt: serverTimestamp() }, { merge: true }); } catch { /* */ } } });

/* ---------- screen wake lock (keeps the call alive while the screen is on) ---------- */
async function requestWake() { try { window.NetChatPushNative?.setKeepScreenOn?.(true); } catch { /* older app */ } try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* not supported or denied */ } }
function releaseWake() { try { window.NetChatPushNative?.setKeepScreenOn?.(false); } catch { /* older app */ } try { wakeLock?.release(); } catch { /* */ } wakeLock = null; }
document.addEventListener("visibilitychange", async () => {
  if (!S || document.hidden) return;
  requestWake();
  if (S.local.camOn && (!S.local.video || S.local.video.readyState === "ended" || S.local.video.muted)) { const old = S.local.video; if (old) { old.stop(); S.local.stream.removeTrack(old); } await setCamera(true); }
});

/* ---------- add people ---------- */
async function pickPeople({ title, uids, max, exclude = [] }) {
  buildUI();
  return new Promise(async (resolve) => {
    const dlg = ui.picker; dlg.hidden = false; ui.pickTitle.textContent = title; ui.pickList.innerHTML = `<div class="ncc-empty">Loading…</div>`; ui.pickSearch.value = "";
    let ids = uids;
    if (!ids) { try { const s = await getDocs(collection(db(), "user", me(), "contacts")); ids = s.docs.map((d) => d.id); } catch { ids = []; } }
    ids = ids.filter((u) => u !== me() && !exclude.includes(u)).slice(0, 80);
    const people = await Promise.all(ids.map(profile)); const chosen = new Set();
    const draw = () => {
      const q = ui.pickSearch.value.trim().toLowerCase(); const list = people.filter((p) => p.name.toLowerCase().includes(q));
      ui.pickList.innerHTML = list.length ? list.map((p) => `<button type="button" class="ncc-person ${chosen.has(p.uid) ? "on" : ""}" data-uid="${esc(p.uid)}" role="checkbox" aria-checked="${chosen.has(p.uid)}"><img src="${esc(p.avatar || DEFAULT_AVATAR)}" alt="" onerror="this.src='${DEFAULT_AVATAR}'"><span>${esc(p.name)}</span><i>${icon(chosen.has(p.uid) ? "check_circle" : "radio_button_unchecked")}</i></button>`).join("") : `<div class="ncc-empty">${ids.length ? "No one matches your search." : "You have no contacts to invite yet."}</div>`;
      ui.pickDone.disabled = !chosen.size; ui.pickDone.textContent = chosen.size ? `Add ${chosen.size}` : "Add";
    };
    const close = (v) => { dlg.hidden = true; ui.pickList.onclick = ui.pickSearch.oninput = ui.pickDone.onclick = ui.pickCancel.onclick = null; resolve(v); };
    ui.pickList.onclick = (e) => { const b = e.target.closest("[data-uid]"); if (!b) return; const u = b.dataset.uid; if (chosen.has(u)) chosen.delete(u); else if (chosen.size < max) chosen.add(u); else toast(`You can add up to ${max} more.`); draw(); };
    ui.pickSearch.oninput = draw; ui.pickCancel.onclick = () => close(null); ui.pickDone.onclick = () => close([...chosen]); draw();
  });
}
async function addPeople() {
  if (!S) return; const limit = S.sfu ? MAX_GROUP : MAX_PARTICIPANTS, room = limit - S.participantsCount();
  if (room <= 0) { toast(`Calls support up to ${limit} people.`); return; }
  let uids;   // in a group call only members of that group can be added
  if (S.sfu && S.conversationId) { try { uids = (await getDoc(doc(db(), "chats", S.conversationId))).data()?.participants || []; } catch { uids = []; } }
  const picked = await pickPeople({ title: "Add people to this call", uids, max: room, exclude: S.participants });
  if (!picked?.length || !S) return;
  try { const s = S;
    await updateDoc(callRef(s.id), { participants: arrayUnion(...picked), ringing: arrayUnion(...picked) });
    alertCall(s.id, "invite");
    s.inviteTimers.push(setTimeout(async () => {
      if (S !== s) return;
      const unanswered = picked.filter((u) => s.members.get(u)?.state !== "joined" && (s.ringing || []).includes(u));
      if (!unanswered.length) return;
      await updateDoc(callRef(s.id), { ringing: arrayRemove(...unanswered) }).catch(() => {});
      alertCall(s.id, "missed");
      toast(`No answer from ${unanswered.map((u) => s.nameOf(u)).join(", ")}`);
    }, RING_MS)); toast(`Calling ${picked.length} ${picked.length === 1 ? "person" : "people"}…`); }
  catch (e) { console.warn(e); toast("Couldn’t add those people."); }
}

/* ---------- UI ---------- */
let raf = 0;
function scheduleRender() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }
function fmtDur(sec) { const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0"); }
function startTicker() { clearInterval(tick); let n = 0; tick = setInterval(() => { if (S) { setStatusLine(); if (++n % 3 === 0) watchdog(); } }, 1000); }
function showBanner(t) { if (ui) { ui.banner.textContent = t; ui.banner.hidden = false; } }
function hideBanner() { if (ui) ui.banner.hidden = true; }
function setStatusLine() {
  if (!S || !ui) return;
  const others = S.otherJoined(); const group = S.participantsCount() > 2;
  const reconnecting = [...S.peers.values()].some((p) => p.state === "reconnecting");
  const ringingMember = [...S.members.values()].some((m) => m.uid !== S.myUid && m.state === "ringing");
  let t;
  if (S.startedAt) t = (reconnecting ? "Reconnecting… · " : "") + fmtDur(Math.floor((Date.now() - S.startedAt) / 1000));
  else if (others.length) t = "Connecting…";
  else if (S.role === "caller") t = ringingMember ? "Ringing…" : "Calling…";
  else t = "Connecting…";
  ui.status.textContent = t; ui.miniStatus.textContent = t; showQuality();
  ui.count.textContent = String(1 + others.length); ui.countWrap.hidden = !group && S.participantsCount() <= 2;
}

function buildUI() {
  if (ui) return;
  const root = document.createElement("div");
  root.innerHTML = `
  <section id="ncCall" class="ncc" hidden role="dialog" aria-modal="true" aria-label="Call">
    <div class="ncc-stage" id="nccStage"></div>
    <div class="ncc-pip-host" id="nccPipHost"></div>
    <header class="ncc-top">
      <button type="button" class="ncc-ic" id="nccMin" aria-label="Minimise call">${icon("keyboard_arrow_down")}</button>
      <div class="ncc-title"><b id="nccTitle">Call</b><span id="nccStatus">Calling…</span><em class="ncc-quality" id="nccQuality" hidden></em></div>
      <button type="button" class="ncc-count" id="nccCountWrap" aria-label="Show participants">${icon("group")}<span id="nccCount">1</span></button>
    </header>
    <div class="ncc-banner" id="nccBanner" role="status" hidden></div>
    <div class="ncc-net" id="nccNet" role="status" hidden></div>
    <footer class="ncc-bar" id="nccBar">
      <button type="button" class="ncc-btn" id="nccMic" aria-label="Mute microphone" aria-pressed="false">${icon("mic")}<small>Mute</small></button>
      <button type="button" class="ncc-btn" id="nccCam" aria-label="Turn camera off" aria-pressed="false">${icon("videocam")}<small>Camera</small></button>
      <button type="button" class="ncc-btn" id="nccSwitch" aria-label="Switch camera">${icon("flip_camera_ios")}<small>Flip</small></button>
      <button type="button" class="ncc-btn" id="nccSpeaker" aria-label="Audio output" hidden>${icon("volume_up")}<small>Speaker</small></button>
      <button type="button" class="ncc-btn" id="nccAdd" aria-label="Add people">${icon("person_add")}<small>Add</small></button>
      <button type="button" class="ncc-btn end" id="nccEnd" aria-label="Leave call">${icon("call_end")}<small>Leave</small></button>
    </footer>
    <aside class="ncc-roster" id="nccRoster" aria-label="Participants"><div class="ncc-roster-head"><b>Participants</b><button type="button" class="ncc-ic" id="nccRosterClose" aria-label="Close participants">${icon("close")}</button></div><ul id="nccRosterList"></ul></aside>
    <div class="ncc-menu" id="nccOutMenu" hidden></div>
  </section>
  <button type="button" class="ncc-mini" id="nccMini" hidden aria-label="Return to call">${icon("call")}<span><b id="nccMiniName">Call</b><small id="nccMiniStatus">Connected</small></span></button>
  <section class="nci" id="nccIncoming" hidden role="alertdialog" aria-label="Incoming call">
    <div class="nci-card">
      <div class="nci-avatar"><img id="nciAvatar" src="${DEFAULT_AVATAR}" alt=""></div>
      <h2 id="nciName">NetChat user</h2><p id="nciSub">is calling you</p><p class="nci-kind" id="nciKind">video call</p>
      <div class="nci-actions"><button type="button" class="nci-btn decline" id="nciDecline" aria-label="Decline call">${icon("call_end")}<span>Decline</span></button><button type="button" class="nci-btn accept" id="nciAccept" aria-label="Accept call">${icon("videocam")}<span>Accept</span></button></div>
    </div>
  </section>
  <section class="ncc-picker" id="nccPicker" hidden role="dialog" aria-modal="true" aria-label="Choose people">
    <div class="ncc-picker-card"><div class="ncc-picker-head"><b id="nccPickTitle">Add people</b></div>
    <label class="ncc-search">${icon("search")}<input id="nccPickSearch" type="search" placeholder="Search" autocomplete="off"></label>
    <div class="ncc-picker-list" id="nccPickList"></div>
    <div class="ncc-picker-actions"><button type="button" class="ncc-text" id="nccPickCancel">Cancel</button><button type="button" class="ncc-solid" id="nccPickDone" disabled>Add</button></div></div>
  </section>`;
  while (root.firstChild) document.body.appendChild(root.firstChild);
  const g = (id) => document.getElementById(id);
  ui = { root: g("ncCall"), stage: g("nccStage"), pipHost: g("nccPipHost"), title: g("nccTitle"), status: g("nccStatus"), count: g("nccCount"), countWrap: g("nccCountWrap"), banner: g("nccBanner"),
    mic: g("nccMic"), cam: g("nccCam"), switchBtn: g("nccSwitch"), speaker: g("nccSpeaker"), add: g("nccAdd"), end: g("nccEnd"), rosterList: g("nccRosterList"), outMenu: g("nccOutMenu"),
    mini: g("nccMini"), miniName: g("nccMiniName"), miniStatus: g("nccMiniStatus"),
    incoming: g("nccIncoming"), inAvatar: g("nciAvatar"), inName: g("nciName"), inSub: g("nciSub"), inKind: g("nciKind"), inAccept: g("nciAccept"), inDecline: g("nciDecline"),
    picker: g("nccPicker"), pickTitle: g("nccPickTitle"), pickSearch: g("nccPickSearch"), pickList: g("nccPickList"), pickDone: g("nccPickDone"), pickCancel: g("nccPickCancel"),
    quality: g("nccQuality"), net: g("nccNet"), tiles: new Map(), self: null };
  ui.mic.onclick = () => S && setMic(!S.local.micOn);
  ui.cam.onclick = () => S && setCamera(!S.local.camOn);
  ui.switchBtn.onclick = switchCamera;
  ui.add.onclick = addPeople;
  ui.end.onclick = () => leave("Call ended");
  g("nccMin").onclick = () => { ui.root.hidden = true; ui.mini.hidden = false; document.body.classList.remove("ncc-active"); };
  ui.mini.onclick = () => { ui.mini.hidden = true; ui.root.hidden = false; document.body.classList.add("ncc-active"); scheduleRender(); };
  ui.countWrap.onclick = () => ui.root.classList.toggle("roster-open");
  g("nccRosterClose").onclick = () => ui.root.classList.remove("roster-open");
  ui.speaker.onclick = openOutputMenu;
  makeDraggable(ui.mini);
  makeDraggable(ui.pipHost);
  ui.pipHost.addEventListener("click", () => { if (ui.pipHost.classList.contains("collapsed")) { ui.pipHost.classList.remove("collapsed"); return; } ui.swapped = !ui.swapped; scheduleRender(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !ui.picker.hidden) ui.pickCancel.click(); });
}
function showCallUI() {
  ui.root.hidden = false; ui.mini.hidden = true; document.body.classList.add("ncc-active");
  ui.stage.innerHTML = ""; ui.pipHost.innerHTML = ""; ui.tiles.clear(); ui.self = null; ui.root.classList.remove("roster-open");
  ui.swapped = false; ui.pipHost.classList.remove("collapsed"); ui.pipHost.style.left = ui.pipHost.style.top = ui.pipHost.style.right = "";
  ui.self = makeTile(S.myUid, true);
  ui.speaker.hidden = true; ui.quality.hidden = true; ui.net.hidden = true; detectOutputs();
  scheduleRender();
}
function makeTile(uid, isSelf) {
  const el = document.createElement("div"); el.className = "ncc-tile" + (isSelf ? " self" : ""); el.dataset.uid = uid;
  el.innerHTML = `<video playsinline autoplay ${isSelf ? "muted" : ""}></video><div class="ncc-ph"><div class="ncc-ph-av"><img alt=""><b></b></div></div>
    <div class="ncc-tag"><span class="ncc-nm"></span><span class="ncc-flags"></span></div><div class="ncc-state"></div><button type="button" class="ncc-retry" hidden>${icon("refresh")}<span>Retry</span></button>
    ${isSelf ? `<button type="button" class="ncc-pip-min" aria-label="Minimise your preview">${icon("close_fullscreen")}</button>` : ""}`;
  const v = $("video", el); if (isSelf) v.muted = true;
  const t = { el, video: v, ph: $(".ncc-ph", el), img: $("img", el), ini: $(".ncc-ph-av b", el), nm: $(".ncc-nm", el), flags: $(".ncc-flags", el), state: $(".ncc-state", el), retry: $(".ncc-retry", el), src: null };
  t.img.onerror = () => { t.img.hidden = true; };
  if (!isSelf) t.retry.onclick = (e) => { e.stopPropagation(); const p = S?.peers.get(uid); if (p) { p.restarts = 0; p.state = "reconnecting"; requestRestart(p); armFail(p); scheduleRender(); } };
  else $(".ncc-pip-min", el).onclick = (e) => { e.stopPropagation(); ui.pipHost.classList.toggle("collapsed"); };
  return t;
}
function setVideo(t, stream) {
  if (t.src === stream) return;
  t.video.srcObject = stream; t.src = stream;
  if (!stream) return;
  t.video.play?.().catch((e) => {
    if (e?.name === "AbortError") return;      // element was re-targeted or removed: harmless
    showBanner("Tap anywhere to enable call audio.");
    document.addEventListener("pointerdown", () => { t.video.play?.().catch(() => {}); hideBanner(); }, { once: true });
  });
}

function render() {
  if (!S || !ui || ui.root.hidden && ui.mini.hidden) return;
  const group = S.participantsCount() > 2;
  const direct = !group;
  const otherUids = S.participants.filter((u) => u !== S.myUid);
  const myP = S.names.get(S.myUid) || { name: "You", avatar: "" };
  ui.title.textContent = group ? (S.title || "Group call") : S.nameOf(otherUids[0]); ui.miniName.textContent = ui.title.textContent;
  // visible remote tiles: everyone still in the call or being rung
  const visible = otherUids.filter((u) => { const m = S.members.get(u); const ringing = (S.ringing || []).includes(u) || m?.state === "ringing"; return m?.state === "joined" || ringing || (direct); });
  [...ui.tiles.keys()].forEach((u) => { if (!visible.includes(u)) { ui.tiles.get(u).el.remove(); ui.tiles.delete(u); } });
  visible.forEach((u) => {
    let t = ui.tiles.get(u); if (!t) { t = makeTile(u, false); ui.tiles.set(u, t); }
    const m = S.members.get(u) || {}; const prof = S.names.get(u) || { name: "Participant", avatar: "" }; const p = S.peers.get(u);
    t.nm.textContent = prof.name; t.ini.textContent = initials(prof.name);
    if (prof.avatar) { if (t.img.getAttribute("src") !== prof.avatar) { t.img.hidden = false; t.img.src = prof.avatar; } } else t.img.hidden = true;
    const hasVideo = !!p && !p.frozen && m.state === "joined" && m.camOn === true && p.remote.getVideoTracks().some((x) => x.readyState === "live");
    t.el.classList.toggle("has-video", hasVideo); if (hasVideo || p) setVideo(t, p?.remote || null);
    t.flags.innerHTML = (m.state === "joined" && m.micOn === false ? icon("mic_off") : "") + (m.state === "joined" && m.camOn === false ? icon("videocam_off") : "");
    let st = ""; const ringing = m.state !== "joined" && (S.ringing || []).includes(u);
    if (m.state === "joined") st = p?.state === "failed" ? "Couldn’t connect" : p?.state === "reconnecting" ? "Reconnecting…" : p?.state === "connected" ? (p.frozen ? "Video paused" : "") : "Connecting…";
    else if (m.state === "declined") st = "Declined"; else if (m.state === "busy") st = "Busy"; else if (ringing) st = m.state === "ringing" ? "Ringing…" : "Calling…"; else st = m.state === "left" ? "Left" : "No answer";
    t.state.textContent = st; t.state.hidden = !st; t.retry.hidden = p?.state !== "failed";
    t.el.classList.toggle("muted-remote", m.micOn === false);
  });
  // self tile
  const st = ui.self; st.nm.textContent = group ? "You" : "You"; st.ini.textContent = initials(myP.name);
  if (myP.avatar) { if (st.img.getAttribute("src") !== myP.avatar) { st.img.hidden = false; st.img.src = myP.avatar; } } else st.img.hidden = true;
  st.el.classList.toggle("has-video", !!S.local.camOn && !!S.local.video); st.el.classList.toggle("mirror", S.local.facing === "user");
  setVideo(st, S.local.camOn ? S.local.stream : null); if (!S.local.camOn) { st.video.srcObject = null; st.src = null; }
  st.flags.innerHTML = (S.local.micOn ? "" : icon("mic_off")) + (S.local.camOn ? "" : icon("videocam_off"));
  // layout
  const n = visible.length + 1; ui.root.dataset.layout = direct ? "direct" : "grid"; ui.stage.dataset.count = String(direct ? 1 : n);
  if (direct) {
    const other = ui.tiles.get(visible[0]);
    const big = ui.swapped && other ? other : st, small = big === st ? other : st;
    if (big.el.parentNode !== ui.stage) { ui.stage.appendChild(big.el); big.video.play?.().catch(() => {}); }
    if (small && small.el.parentNode !== ui.pipHost) { ui.pipHost.appendChild(small.el); small.video.play?.().catch(() => {}); }
    ui.pipHost.hidden = !small;
  } else {
    ui.pipHost.hidden = true; ui.pipHost.classList.remove("collapsed");
    if (st.el.parentNode !== ui.stage) ui.stage.insertBefore(st.el, ui.stage.firstChild);
    visible.forEach((u) => { const t = ui.tiles.get(u); if (t.el.parentNode !== ui.stage) ui.stage.appendChild(t.el); });
  }
  // controls
  const mic = ui.mic; mic.classList.toggle("off", !S.local.micOn); mic.setAttribute("aria-pressed", String(!S.local.micOn)); mic.setAttribute("aria-label", S.local.micOn ? "Mute microphone" : "Unmute microphone"); mic.innerHTML = icon(S.local.micOn ? "mic" : "mic_off") + `<small>${S.local.micOn ? "Mute" : "Unmute"}</small>`;
  const cam = ui.cam; cam.classList.toggle("off", !S.local.camOn); cam.setAttribute("aria-pressed", String(!S.local.camOn)); cam.setAttribute("aria-label", S.local.camOn ? "Turn camera off" : "Turn camera on"); cam.innerHTML = icon(S.local.camOn ? "videocam" : "videocam_off") + `<small>${S.local.camOn ? "Camera" : "Camera off"}</small>`;
  ui.switchBtn.hidden = !S.local.camOn; ui.add.hidden = S.participantsCount() >= (S.sfu ? MAX_GROUP : MAX_PARTICIPANTS);
  // roster
  ui.rosterList.innerHTML = S.participants.map((u) => {
    const m = u === S.myUid ? { state: "joined", micOn: S.local.micOn, camOn: S.local.camOn } : (S.members.get(u) || {}); const prof = S.names.get(u) || { name: "Participant", avatar: "" };
    const stateText = m.state === "joined" ? (u === S.myUid ? "You" : (S.peers.get(u)?.state === "connected" ? "Connected" : "Connecting…")) : m.state === "declined" ? "Declined" : m.state === "busy" ? "Busy" : m.state === "left" ? "Left" : (S.ringing || []).includes(u) ? "Ringing…" : "No answer";
    return `<li><img src="${esc(prof.avatar || DEFAULT_AVATAR)}" alt="" onerror="this.src='${DEFAULT_AVATAR}'"><span class="nm"><b>${esc(prof.name)}${u === S.myUid ? " (you)" : ""}</b><small>${esc(stateText)}</small></span><span class="fl">${m.state === "joined" ? (m.micOn === false ? icon("mic_off") : icon("mic")) + (m.camOn === false ? icon("videocam_off") : icon("videocam")) : ""}</span></li>`;
  }).join("");
  setStatusLine();
}

/* audio output selection (setSinkId) — only shown where the browser really supports routing */
async function detectOutputs() {
  try {
    if (!("setSinkId" in HTMLMediaElement.prototype) || !navigator.mediaDevices?.enumerateDevices) return;
    const outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audiooutput");
    if (outs.length > 1 && ui) ui.speaker.hidden = false;
  } catch { /* hidden */ }
}
async function openOutputMenu() {
  const outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audiooutput");
  const menu = ui.outMenu; menu.innerHTML = outs.map((d, i) => `<button type="button" data-id="${esc(d.deviceId)}">${esc(d.label || "Speaker " + (i + 1))}</button>`).join(""); menu.hidden = false;
  const off = (e) => { if (!menu.contains(e.target)) { menu.hidden = true; document.removeEventListener("pointerdown", off, true); } };
  setTimeout(() => document.addEventListener("pointerdown", off, true), 0);
  menu.onclick = async (e) => { const b = e.target.closest("[data-id]"); if (!b) return; menu.hidden = true; for (const t of ui.tiles.values()) { try { await t.video.setSinkId(b.dataset.id); } catch { toast("Couldn’t switch the audio output."); } } };
}
function makeDraggable(el) {
  let sx = 0, sy = 0, ox = 0, oy = 0, moved = false, pid = null;
  const onMove = (e) => {
    if (e.pointerId !== pid) return; const dx = e.clientX - sx, dy = e.clientY - sy;
    if (!moved && Math.abs(dx) + Math.abs(dy) > 8) moved = true;       // below the threshold it is still a tap, so inner buttons keep working
    if (!moved) return;
    el.style.left = Math.max(8, Math.min(innerWidth - el.offsetWidth - 8, ox + dx)) + "px"; el.style.top = Math.max(8, Math.min(innerHeight - el.offsetHeight - 8, oy + dy)) + "px"; el.style.right = "auto";
  };
  const onUp = (e) => { if (e.pointerId !== pid) return; document.removeEventListener("pointermove", onMove); document.removeEventListener("pointerup", onUp); document.removeEventListener("pointercancel", onUp); };
  el.addEventListener("pointerdown", (e) => {
    if (e.button > 0) return; moved = false; pid = e.pointerId; sx = e.clientX; sy = e.clientY; const r = el.getBoundingClientRect(); ox = r.left; oy = r.top;
    document.addEventListener("pointermove", onMove); document.addEventListener("pointerup", onUp); document.addEventListener("pointercancel", onUp);
  });
  el.addEventListener("click", (e) => { if (moved) { e.stopImmediatePropagation(); e.preventDefault(); moved = false; } }, true);
}

window.addEventListener("resize", () => { if (ui) ui.pipHost.style.left = ui.pipHost.style.top = ui.pipHost.style.right = ""; });

/* ---------- boot ---------- */
(async function boot() {
  for (let i = 0; i < 300; i++) { if (db() && me()) break; await sleep(200); }
  if (db() && me()) listen();
})();

window.NetChatCalls = { start, startDirect, startGroup, listen, leave: () => leave("Call ended"), isActive: () => !!S, MAX_PARTICIPANTS, _debug: () => ({ S, incoming, forceRestart: (uid) => { const p = S?.peers.get(uid); if (p) { p.restarts = 0; requestRestart(p); } } }) };
