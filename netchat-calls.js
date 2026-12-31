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

const { doc, collection, setDoc, updateDoc, getDoc, getDocs, addDoc, deleteDoc, onSnapshot, query, where, serverTimestamp, arrayRemove, arrayUnion, runTransaction } = F;

const MAX_PARTICIPANTS = 6;          // direct (mesh) calls: every participant uploads to every other one
const MAX_GROUP = 20;                // active people in a group call; enforced by the Worker and LiveKit
const MAX_INVITED = 50;              // group members that can be invited
const WAVE_MS = Number(window.NETCHAT_CALL_WAVE_MS) || 45000;                // unanswered members are rung again this often
const STALE_CALL_MS = 120000;        // a group call with no heartbeat this long is over (server rules use 90 s; slack for phone clocks)
const GRACE_MS = 90000;              // how long we keep trying to get back after losing the network
/* set window.NETCHAT_CALLS_API (netchat-ice-config.js) to use a local or staging Worker */
const callsUrl = () => String(window.NETCHAT_CALLS_API || "https://netchat-calls.netchat37.workers.dev").replace(/\/+$/, "");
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
let waiting = null;         // second call that arrived while I am in one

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
      if (want) { await s.room.localParticipant.publishTrack(want, kind === "video" ? { source, stream: "netchat", simulcast: true, degradationPreference: "balanced" } : { source, stream: "netchat", dtx: true, red: true }); s.sent[kind] = want; }
    }
  }).catch((e) => { console.warn("NetChat call: publish failed", e); toast("Your camera or microphone couldn’t be sent."); });
}
const alertCall = (callId, kind, wave = 0) => { window.NCPush?.notifyCall?.(callId, kind, wave)?.catch?.(() => {}); };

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
window.addEventListener("online", () => { if (!S) return; hideBanner(); if (S.sfu && !S.room) { S.lostAt = Date.now(); S.tries = 0; clearTimeout(S.retry); connectGroup(S); } S.peers.forEach((p) => { if (p.state !== "connected") { p.restarts = 0; requestRestart(p); } }); });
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
  if (s.sfu) return adapt(s);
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
  if (!S) return;
  if (S.local.audio) S.local.audio.enabled = on; S.local.micOn = on; scheduleRender();
  if (on && S.room) S.room.localParticipant.trackPublications?.forEach((pub) => { if (pub.source === "microphone" && pub.isMuted) pub.unmute().catch(() => {}); });
  await pushMember({ micOn: on }); scheduleRender();
}
async function setCamera(on) {
  if (!S) return;
  if (S.sfu) { S.local.camOn = on; scheduleRender(); if (on) await S.media; if (!S || S.local.camOn !== on) return; }
  if (!on) {
    const v = S.local.video;
    S.local.video = null; S.local.camOn = false;
    S.peers.forEach((p) => p.pc?.getSenders().filter((s) => s.track && s.track.kind === "video").forEach((s) => s.replaceTrack(null).catch(() => {})));
    if (v) { try { v.stop(); } catch { /* */ } S.local.stream.removeTrack(v); }   // releases the camera hardware (LED off)
    sfuSync(); await pushMember({ camOn: false }); scheduleRender(); return;
  }
  try {
    const group = S.sfu || S.participantsCount() > 2;
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: S.local.facing, width: { ideal: group ? 640 : 1280 }, height: { ideal: group ? 480 : 720 }, frameRate: { ideal: 24, max: 30 } } });
    const track = stream.getVideoTracks()[0];
    track.onended = () => { if (S?.local.video === track) setCamera(false); };
    S.local.video = track; S.local.camOn = true; S.local.stream.addTrack(track);
    S.peers.forEach((p) => p.pc?.getTransceivers().filter((t) => t.receiver?.track?.kind === "video").forEach((t) => { try { t.direction = "sendrecv"; } catch { /* */ } t.sender.replaceTrack(track).catch(() => {}); }));
    sfuSync(); await pushMember({ camOn: true }); scheduleRender();
  } catch (e) { if (S) { S.local.camOn = false; scheduleRender(); } toast(mediaErrorText(e, true)); }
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
  if (!S || S.sfu && !S.joined) return;
  try { await setDoc(memberRef(S.id, S.myUid), { ...patch, updatedAt: serverTimestamp() }, { merge: true }); } catch (e) { console.warn("NetChat call: member update failed", e); }
}

/* ---------- session lifecycle ---------- */
function newSession(id, data, local, camError) {
  const sess = {
    id, myUid: me(), sid: Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4),
    type: data.callType || data.offer?.callType || "video", title: data.title || "", creator: data.createdBy || data.offer?.callerId,
    participants: [...(data.participants || [data.offer?.callerId, data.offer?.receiverId])], local,
    ringing: [...(data.ringing || [])], original: [...(data.ringing || [])], inviteTimers: [], sfu: data.kind === "group", conversationId: data.offer?.conversationId || "", room: null,
    peers: new Map(), members: new Map(), unsubs: [], earlySignals: [], sigChain: Promise.resolve(),
    startedAt: 0, everConnected: false, retry: 0, leaving: false, status: data.status || "calling", ringTimer: 0, switching: false,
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
async function start({ type, uids, conversationId }) {
  if (S || incoming) { toast("You’re already in a call."); return false; }
  const myUid = me(); if (!myUid || !db()) { toast("Sign in to make calls."); return false; }
  uids = [...new Set(uids)].filter((u) => u && u !== myUid).slice(0, MAX_PARTICIPANTS - 1);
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
    participants: [myUid, ...uids], ringing: uids, status: "calling", callType: type, title: "", createdBy: myUid, createdAt: serverTimestamp()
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
/* group calls: see the GROUP CALLS section */

/* ---------- incoming calls ---------- */
function listen() {
  if (incomingUnsub || !me() || !db()) return;
  const q = query(collection(db(), "calls"), where("ringing", "array-contains", me()));
  incomingUnsub = onSnapshot(q, (snap) => {
    snap.docChanges().forEach((c) => {
      if (c.type === "removed") { handled.delete(c.doc.id); if (waiting?.id === c.doc.id) hideWaiting(); if (incoming?.id === c.doc.id) ringStopped(c.doc.id); return; }
      const d = c.doc.data(); const id = c.doc.id;
      if (!["calling", "connected"].includes(d.status) || d.createdBy === me() || handled.has(id)) return;
      const created = ms(d.createdAt) || Date.now();
      const group = d.kind === "group";
      const dead = group ? !liveDoc(d) : d.status === "calling" && Date.now() - created > STALE_RING_MS;
      if (dead) { if (incoming?.id === id) ringStopped(id); updateDoc(callRef(id), { ringing: arrayRemove(me()) }).catch(() => {}); return; }   // stale record: drop myself
      if (group && d.locked && !(d.admitted || []).includes(me())) { if (incoming?.id === id) hideIncoming(); return; }
      if (incoming?.id === id) { incoming.data = d; if (group && (d.wave || 0) > incoming.wave) ringIncoming(d); return; }
      if (S?.id === id || waiting?.id === id) return;
      if (S) { if (waiting) busyReply(id); else showWaiting(id, d); return; }
      if (incoming) { busyReply(id); return; }
      showIncoming(id, d);
    });
    // a ringing doc that changed to ended/missed
    snap.docs.forEach((x) => { const d = x.data(); if (!["calling", "connected"].includes(d.status)) { if (incoming?.id === x.id) ringStopped(x.id); if (waiting?.id === x.id) hideWaiting(); } });
  }, (e) => console.warn("NetChat call: incoming listener", e));
}
async function busyReply(id) {
  try { await setDoc(memberRef(id, me()), { uid: me(), state: "busy", updatedAt: serverTimestamp() }); await updateDoc(callRef(id), { ringing: arrayRemove(me()) }); } catch { /* */ }
}
async function showIncoming(id, d) {
  const callerId = d.createdBy || d.offer?.callerId; const caller = await profile(callerId);
  if (handled.has(id) || incoming || S) return;
  incoming = { id, data: d, caller, wave: d.wave || 0 };
  armRing(id);
  setDoc(memberRef(id, me()), { uid: me(), state: "ringing", updatedAt: serverTimestamp() }).catch(() => {});
  buildUI();
  const n = (d.participants || []).length; const group = d.kind === "group" || n > 2;
  ui.inAvatar.src = group ? (d.groupAvatar || caller.avatar || DEFAULT_AVATAR) : (caller.avatar || DEFAULT_AVATAR); ui.inAvatar.onerror = () => { ui.inAvatar.src = DEFAULT_AVATAR; };
  ui.inName.textContent = group && d.title ? d.title : caller.name;
  ui.inKind.textContent = (group ? "Group " : "") + ((d.callType || d.offer?.callType) === "voice" ? "voice call" : "video call") + "";
  ui.inSub.textContent = group ? `${caller.name} is calling` : "is calling you";
  ui.inAccept.innerHTML = icon((d.callType || d.offer?.callType) === "voice" ? "call" : "videocam") + "<span>Accept</span>";
  ui.incoming.hidden = false; document.body.classList.add("ncc-ringing"); startTone("ring");
  ui.inAccept.onclick = () => acceptIncoming(); ui.inDecline.onclick = () => declineIncoming();
  if (document.hidden && "Notification" in window && Notification.permission === "granted") {
    try { incoming.notif = new Notification(caller.name, { body: "Incoming " + ui.inKind.textContent, tag: "nc-call-" + id, icon: caller.avatar || DEFAULT_AVATAR, requireInteraction: true }); incoming.notif.onclick = () => { window.focus(); incoming?.notif?.close(); }; } catch { /* */ }
  }
}
const handled = new Set();   // invitations I have already answered or let expire
/* my own ringing limit. A group invitation goes quiet but stays on screen, and rings again when the host repeats it. */
function armRing(id) {
  clearTimeout(incoming.timer);
  incoming.timer = setTimeout(async () => {
    if (incoming?.id !== id) return;
    const d = incoming.data;
    if (d.kind === "group") {
      stopTone(); ui.inSub.textContent = "Call in progress";
      const check = async () => { if (incoming?.id !== id) return; const x = await getDoc(callRef(id)).catch(() => null); if (x && (!x.exists() || !liveDoc(x.data()))) return noteMissed(); incoming.timer = setTimeout(check, 30000); };
      incoming.timer = setTimeout(check, 30000); return;
    }
    const direct = (d.participants || []).length <= 2;
    handled.add(id); noteMissed();
    await updateDoc(callRef(id), direct ? { ringing: [], status: "missed", endedAt: serverTimestamp(), endedBy: me() } : { ringing: arrayRemove(me()) }).catch(() => {});
  }, RING_MS + 2000);
}
function ringIncoming(d) { incoming.wave = d.wave || 0; ui.inSub.textContent = `${incoming.caller.name} is calling`; startTone("ring"); armRing(incoming.id); }
/* ringing ended: was it answered or declined on my other device, or did I really miss it? */
async function ringStopped(id) {
  const m = await getDoc(memberRef(id, me())).catch(() => null);
  if (incoming?.id !== id) return;
  if (["joined", "declined", "left"].includes(m?.data?.()?.state)) hideIncoming(); else noteMissed();
}
/* a second call while I'm on one: silent notice, the current call is never touched unless I choose to */
async function showWaiting(id, d) {
  waiting = { id, data: d };
  const caller = await profile(d.createdBy || d.offer?.callerId);
  if (waiting?.id !== id || !S) return;
  waiting.caller = caller;
  ui.waitText.textContent = `${caller.name}${d.kind === "group" ? ` · ${d.title || "Group call"}` : ""} is calling`;
  ui.waiting.hidden = false;
  setDoc(memberRef(id, me()), { uid: me(), state: "ringing", updatedAt: serverTimestamp() }).catch(() => {});
  if (d.kind !== "group") waiting.timer = setTimeout(() => { if (waiting?.id === id) { hideWaiting(); handled.add(id); busyReply(id); toast(`Missed call from ${caller.name}`); } }, RING_MS - 3000);
}
function hideWaiting() { clearTimeout(waiting?.timer); waiting = null; if (ui) ui.waiting.hidden = true; }
async function declineWaiting() {
  if (!waiting) return; const { id, data, caller } = waiting; hideWaiting(); handled.add(id);
  incoming = { id, data, caller }; await declineIncoming();
}
async function switchToWaiting() {
  if (!waiting?.caller) return; const { id, data, caller } = waiting; hideWaiting();
  handled.add(id);
  await leave("Call ended");
  incoming = { id, data, caller }; await acceptIncoming();
}
function noteMissed() {
  if (!incoming) return;
  const name = incoming.caller?.name || "a contact", kind = (incoming.data.callType || incoming.data.offer?.callType) === "voice" ? "voice" : "video";
  hideIncoming(); toast(`Missed ${kind} call from ${name}`);
  if (document.hidden && "Notification" in window && Notification.permission === "granted") try { new Notification("Missed call", { body: `Missed ${kind} call from ${name}`, tag: "nc-missed" }); } catch { /* */ }
}
function hideIncoming() { clearTimeout(incoming?.timer); stopTone(); try { incoming?.notif?.close(); } catch { /* */ } incoming = null; if (ui) ui.incoming.hidden = true; document.body.classList.remove("ncc-ringing"); }
async function acceptIncoming() {
  if (!incoming || S) return; const { id, data } = incoming; handled.add(id); hideIncoming();
  if (data.kind === "group") {
    const now = await getDoc(callRef(id)).catch(() => null);
    if (!now?.exists() || !liveDoc(now.data())) { toast("This call has already ended."); return; }
    await joinGroup(id, now.data()); return;
  }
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
  const direct = data.kind !== "group" && (data.participants || []).length <= 2;
  try {
    await setDoc(memberRef(id, me()), { uid: me(), state: "declined", updatedAt: serverTimestamp() });
    await updateDoc(callRef(id), direct ? { ringing: [], status: "rejected", endedAt: serverTimestamp(), endedBy: me() } : { ringing: arrayRemove(me()) });
  } catch (e) { console.warn("NetChat call: decline failed", e); }
}

/* ---------- ending ---------- */
async function leave(message) {
  if (S?.sfu) return leaveGroup(message);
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
  clearTimeout(s.retry); nativeCall(false); hideWaiting();
  try { s.room?.disconnect(); } catch { /* */ }
  clearTimeout(s.ringTimer); clearTimeout(s.aloneTimer); s.inviteTimers.forEach(clearTimeout); stopTone(); clearInterval(tick); tick = null; releaseWake();
  if (opts.end && !opts.skipDoc) updateDoc(callRef(s.id), { status: opts.end, ringing: [], endedAt: serverTimestamp(), endedBy: s.myUid }).catch(() => {});
  s.unsubs.forEach((u) => { try { u(); } catch { /* */ } });
  s.peers.forEach((p) => { clearTimeout(p.disc); clearTimeout(p.fail); clearTimeout(p.candTimer); try { p.pc.close(); } catch { /* */ } });
  s.local.stream?.getTracks().forEach((t) => { try { t.stop(); } catch { /* */ } });
  // remove signalling documents I wrote that were never consumed
  try { const mine = await getDocs(query(signals(s.id), where("from", "==", s.myUid))); mine.forEach((d) => deleteDoc(d.ref).catch(() => {})); } catch { /* */ }
  if (ui) { ui.audios.forEach((a) => a.remove()); ui.audios.clear(); ui.pager.hidden = true; ui.endMenu.hidden = true; ui.rosterHtml = ""; ui.root.hidden = true; ui.mini.hidden = true; ui.stage.innerHTML = ""; ui.pipHost.innerHTML = ""; ui.rosterList.innerHTML = ""; ui.root.classList.remove("roster-open"); hideBanner(); }
  document.body.classList.remove("ncc-active");
  if (message) toast(message);
}
window.addEventListener("pagehide", () => { if (S && !S.leaving && (!S.sfu || S.joined)) { try { setDoc(memberRef(S.id, S.myUid), { state: "left", updatedAt: serverTimestamp() }, { merge: true }); } catch { /* */ } } });

/* ---------- screen wake lock (keeps the call alive while the screen is on) ---------- */
async function requestWake() { try { window.NetChatPushNative?.setKeepScreenOn?.(true); } catch { /* older app */ } try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { /* not supported or denied */ } }
function releaseWake() { try { window.NetChatPushNative?.setKeepScreenOn?.(false); } catch { /* older app */ } try { wakeLock?.release(); } catch { /* */ } wakeLock = null; }
document.addEventListener("visibilitychange", async () => {
  if (S?.sfu) applySubs(S);            // no video downloads while the app is in the background
  if (!S || document.hidden) return;
  requestWake();
  if (S.local.camOn && (!S.local.video || S.local.video.readyState === "ended" || S.local.video.muted)) { const old = S.local.video; if (old) { old.stop(); S.local.stream.removeTrack(old); } await setCamera(true); }
});

/* ---------- add people ---------- */
async function pickPeople({ title, uids, max, exclude = [], preselect = false, verb = "Add" }) {
  buildUI();
  return new Promise(async (resolve) => {
    const dlg = ui.picker; dlg.hidden = false; ui.pickTitle.textContent = title; ui.pickList.innerHTML = `<div class="ncc-empty">Loading…</div>`; ui.pickSearch.value = "";
    let ids = uids;
    if (!ids) { try { const s = await getDocs(collection(db(), "user", me(), "contacts")); ids = s.docs.map((d) => d.id); } catch { ids = []; } }
    ids = ids.filter((u) => u !== me() && !exclude.includes(u)).slice(0, 100);
    const people = await Promise.all(ids.map(profile)); const chosen = new Set(preselect ? ids.slice(0, max) : []);
    const draw = () => {
      const q = ui.pickSearch.value.trim().toLowerCase(); const list = people.filter((p) => p.name.toLowerCase().includes(q));
      ui.pickList.innerHTML = list.length ? list.map((p) => `<button type="button" class="ncc-person ${chosen.has(p.uid) ? "on" : ""}" data-uid="${esc(p.uid)}" role="checkbox" aria-checked="${chosen.has(p.uid)}"><img src="${esc(p.avatar || DEFAULT_AVATAR)}" alt="" onerror="this.src='${DEFAULT_AVATAR}'"><span>${esc(p.name)}</span><i>${icon(chosen.has(p.uid) ? "check_circle" : "radio_button_unchecked")}</i></button>`).join("") : `<div class="ncc-empty">${ids.length ? "No one matches your search." : "You have no contacts to invite yet."}</div>`;
      ui.pickDone.disabled = !chosen.size; ui.pickDone.textContent = chosen.size ? `${verb} ${chosen.size}` : verb;
      ui.pickAll.hidden = !ids.length || ids.length > max; ui.pickAll.textContent = chosen.size === ids.length ? "Clear all" : "Select everyone";
    };
    const close = (v) => { dlg.hidden = true; ui.pickList.onclick = ui.pickSearch.oninput = ui.pickDone.onclick = ui.pickCancel.onclick = ui.pickAll.onclick = null; resolve(v); };
    ui.pickList.onclick = (e) => { const b = e.target.closest("[data-uid]"); if (!b) return; const u = b.dataset.uid; if (chosen.has(u)) chosen.delete(u); else if (chosen.size < max) chosen.add(u); else toast(`You can add up to ${max} more.`); draw(); };
    ui.pickSearch.oninput = draw;
    ui.pickAll.onclick = () => { if (chosen.size === ids.length) chosen.clear(); else ids.forEach((u) => chosen.add(u)); draw(); }; ui.pickCancel.onclick = () => close(null); ui.pickDone.onclick = () => close([...chosen]); draw();
  });
}
async function addPeople() {
  if (!S) return; if (S.sfu) return inviteGroup();
  const limit = MAX_PARTICIPANTS, room = limit - S.participantsCount();
  if (room <= 0) { toast(`Calls support up to ${limit} people.`); return; }
  let uids;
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

/* =====================================================================
   GROUP CALLS (LiveKit SFU, up to 20 active people; groups of up to 50)
     calls/{id}             kind:"group", createdBy = host, participants = invited, ringing = unanswered,
                            locked, removed[], admitted[], wave (re-ring counter), lastSeen (heartbeat)
     callLocks/{chatId}     { callId } — one running call per group
   LiveKit (not Firestore) is the authority on who is actually in the call.
   ===================================================================== */
const liveDoc = (d) => !!d && ["calling", "connected"].includes(d.status) && (!ms(d.lastSeen) || Date.now() - ms(d.lastSeen) < STALE_CALL_MS);
async function api(path, body) {
  const res = await fetch(callsUrl() + path, { method: "POST", headers: { Authorization: "Bearer " + await window.netChatAuthUser.getIdToken(), "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const out = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(out.error || "The call server didn’t answer"); e.code = out.code || ""; e.status = res.status; throw e; }
  return out;
}

async function startGroup({ conversationId, members, type, title }) {
  const myUid = me(); if (!myUid || !db()) { toast("Sign in to make calls."); return false; }
  if (S) { if (S.sfu && S.conversationId === conversationId) { maximise(); return true; } toast("You’re already in a call."); return false; }
  if (!conversationId) return false;
  if (!navigator.onLine) { toast("You’re offline. Connect to the internet to call."); return false; }
  const running = await runningCall(conversationId);
  if (running) return joinGroup(running.id, running.data);
  const others = [...new Set(members || [])].filter((u) => u && u !== myUid).slice(0, MAX_INVITED - 1);
  if (!others.length) { toast("There are no other members to call."); return false; }
  const chosen = await pickPeople({ title: "Who do you want to call?", uids: others, max: others.length, preselect: true, verb: "Call" });
  if (!chosen?.length || S) return false;

  const ref = doc(collection(db(), "calls"));
  const data = {
    kind: "group", offer: { callerId: myUid, receiverId: chosen[0], conversationId, callType: type, createdAt: serverTimestamp() },
    participants: [myUid, ...chosen], ringing: chosen, status: "calling", callType: type, title: title || "Group call",
    createdBy: myUid, createdAt: serverTimestamp(), locked: false, removed: [], admitted: [], wave: 0, lastSeen: serverTimestamp()
  };
  const s = openGroup(ref.id, data, "caller");        // the call screen opens now; everything else catches up
  try {
    const lock = doc(db(), "callLocks", conversationId);
    await runTransaction(db(), async (tx) => { await tx.get(lock); tx.set(ref, data); tx.set(lock, { callId: ref.id, by: myUid, at: serverTimestamp() }); });
  } catch (e) {
    console.warn("NetChat call: could not create the group call", e);
    if (S !== s) return false;
    destroy("", { skipDoc: true });
    const other = await runningCall(conversationId);
    if (other) return joinGroup(other.id, other.data);
    toast(e?.code === "permission-denied" ? "A call is already running in this group. Ask its host to invite you." : "Couldn’t start the call. Check your connection.", 4000);
    return false;
  }
  if (S !== s) { updateDoc(ref, { status: "missed", ringing: [], endedAt: serverTimestamp(), endedBy: myUid }).catch(() => {}); return false; }
  s.created = true; s.lastWaveAt = Date.now();
  alertCall(ref.id, "invite", 0);
  window.netChatTrackAchievementEvent?.("call");
  watchGroup(s); connectGroup(s);
  return true;
}
async function runningCall(conversationId) {
  try {
    const lock = await getDoc(doc(db(), "callLocks", conversationId));
    if (!lock.exists()) return null;
    const call = await getDoc(callRef(lock.data().callId));      // refused if I wasn't invited
    return call.exists() && liveDoc(call.data()) ? { id: lock.data().callId, data: call.data() } : null;
  } catch { return null; }
}
async function joinGroup(id, data) {
  if (S) return false;
  if ((data.removed || []).includes(me())) { toast("The host removed you from this call."); return false; }
  const s = openGroup(id, data, "callee"); s.created = true;
  watchGroup(s); connectGroup(s);
  return true;
}

function openGroup(id, data, role) {
  const wantVideo = data.callType === "video";
  const local = { stream: new MediaStream(), audio: null, video: null, micOn: true, camOn: wantVideo, facing: "user" };
  const s = S = newSession(id, data, local, null);
  Object.assign(s, { role, sfu: true, host: data.createdBy === me(), locked: !!data.locked, removed: data.removed || [], wave: data.wave || 0, order: [], page: 0, spoke: new Map(), ceil: 2, joined: false, created: false, lastBeat: Date.now() });
  s.names.set(s.myUid, { name: "You", avatar: "" });
  buildUI(); showCallUI(); setStatusLine(); startTicker(); requestWake();
  s.participants.forEach(async (u) => { const p = await profile(u); s.names.set(u, p); if (S === s) scheduleRender(); });
  loadSdk().catch(() => {});
  s.media = startMedia(s, wantVideo);
  nativeCall(true, wantVideo);
  return s;
}
/* camera and microphone start alongside the connection; the buttons already work and are applied when the tracks arrive */
async function startMedia(s, wantVideo) {
  let media;
  try { media = await acquireMedia(wantVideo, true); }
  catch (e) { if (S === s) leave(mediaErrorText(e, wantVideo)); return; }
  const audio = media.stream.getAudioTracks()[0] || null; let video = media.stream.getVideoTracks()[0] || null;
  if (S !== s) { media.stream.getTracks().forEach((t) => t.stop()); return; }
  if (video && !s.local.camOn) { video.stop(); video = null; }
  if (media.camError) toast("Camera unavailable — joined with your camera off.");
  if (audio) { audio.enabled = s.local.micOn; s.local.audio = audio; s.local.stream.addTrack(audio); }
  if (video) { s.local.video = video; s.local.stream.addTrack(video); video.onended = () => { if (S?.local.video === video) setCamera(false); }; }
  s.local.camOn = !!video;
  sfuSync(s); if (s.joined) pushMember({ micOn: s.local.micOn, camOn: s.local.camOn }); scheduleRender();
}
function watchGroup(s) {
  s.unsubs.push(onSnapshot(callRef(s.id), (snap) => onGroupDoc(s, snap), (e) => console.warn("NetChat call: doc listener", e)));
  s.unsubs.push(onSnapshot(collection(db(), "calls", s.id, "members"), (snap) => {
    if (S !== s) return;
    snap.docChanges().forEach((c) => { if (c.type === "removed") s.members.delete(c.doc.id); else s.members.set(c.doc.id, { ...c.doc.data(), uid: c.doc.id }); });
    scheduleRender();
  }, (e) => console.warn("NetChat call: members listener", e)));
}
function onGroupDoc(s, snap) {
  if (S !== s || s.leaving || !snap.exists()) return;
  const d = snap.data(); s.status = d.status;
  if ((d.removed || []).includes(s.myUid)) { destroy("The host removed you from the call", { skipDoc: true }); return; }
  if (!["calling", "connected"].includes(d.status)) { destroy(s.host ? "Call ended" : "The host ended the call", { skipDoc: true }); return; }
  const added = (d.participants || []).filter((u) => !s.participants.includes(u));
  s.participants = [...(d.participants || [])]; s.ringing = d.ringing || []; s.removed = d.removed || [];
  s.wave = d.wave || 0; s.locked = !!d.locked;
  added.forEach(async (u) => { s.names.set(u, await profile(u)); scheduleRender(); });
  scheduleRender();
}

async function connectGroup(s) {
  if (S !== s || s.connecting || s.room) return;
  s.connecting = true;
  let room = null;
  try {
    const [LK, pass] = await Promise.all([loadSdk(), api("/token", { callId: s.id })]);
    if (S !== s) return;
    room = new LK.Room({ dynacast: true }); const E = LK.RoomEvent;
    s.room = room; s.sent = { audio: null, video: null };
    const live = (fn) => (...a) => { if (S === s && s.room === room) fn(...a); };
    const all = (state) => { s.peers.forEach((p) => { p.state = state; }); setStatusLine(); scheduleRender(); };
    room.on(E.ParticipantConnected, live((who) => { addPeer(s, who.identity); toast(`${s.nameOf(who.identity)} joined`); scheduleRender(); }))
      .on(E.ParticipantDisconnected, live((who) => { dropPeer(s, who.identity); toast(`${s.nameOf(who.identity)} left`); scheduleRender(); }))
      .on(E.TrackPublished, live((pub, who) => { addPeer(s, who.identity); if (pub.kind === "audio") pub.setSubscribed(true); scheduleRender(); }))
      .on(E.TrackSubscribed, live((track, pub, who) => { groupTrack(s, who.identity, track, true); }))
      .on(E.TrackUnsubscribed, live((track, pub, who) => { if (s.peers.has(who.identity)) groupTrack(s, who.identity, track, false); }))
      .on(E.TrackMuted, live((pub, who) => { if (who === room.localParticipant) hostSilenced(s, pub); else scheduleRender(); }))
      .on(E.TrackUnmuted, live(scheduleRender))
      .on(E.ActiveSpeakersChanged, live((list) => promoteSpeakers(s, list.map((x) => x.identity))))
      .on(E.Reconnecting, live(() => all("reconnecting")))
      .on(E.Reconnected, live(() => { all("connected"); hideBanner(); sfuSync(s); scheduleRender(); }))
      .on(E.Disconnected, live((reason) => {
        const R = LK.DisconnectReason || {};
        s.room = null; [...s.peers.keys()].forEach((u) => dropPeer(s, u)); scheduleRender();
        if (reason === R.DUPLICATE_IDENTITY) return destroy("The call moved to your other device", { skipDoc: true });
        if (reason === R.PARTICIPANT_REMOVED) return destroy("The host removed you from the call", { skipDoc: true });
        if (reason === R.ROOM_DELETED) return destroy("Call ended", { skipDoc: true });
        showBanner("Connection lost. Reconnecting…"); s.lostAt = Date.now(); s.tries = 0; retryGroup(s);
      }));
    await room.connect(pass.url, pass.token, { autoSubscribe: false });
    if (S !== s || s.room !== room) { room.disconnect(); return; }
    s.host = !!pass.host; s.lostAt = 0; s.tries = 0; hideBanner();
    room.remoteParticipants.forEach((who) => { addPeer(s, who.identity); who.trackPublications.forEach((pub) => { if (pub.kind === "audio") pub.setSubscribed(true); }); });
    await enterGroup(s);
    sfuSync(s); setStatusLine(); scheduleRender();
  } catch (e) {
    if (S !== s) return;
    console.warn("NetChat call: group connection failed", e);
    if (s.room === room) s.room = null; room?.disconnect();
    if (["full", "locked", "removed", "forbidden"].includes(e.code) || e.status === 410) {
      // no slot taken and no queue: stop ringing and say why
      updateDoc(callRef(s.id), { ringing: arrayRemove(s.myUid) }).catch(() => {});
      destroy(e.message, { skipDoc: true }); return;
    }
    s.lostAt ||= Date.now(); showBanner("Connecting to the group call…"); retryGroup(s);
  } finally { s.connecting = false; }
}
function retryGroup(s) {
  clearTimeout(s.retry);
  if (Date.now() - s.lostAt > GRACE_MS) { leave("Couldn’t reconnect to the call."); return; }
  s.tries = (s.tries || 0) + 1;
  s.retry = setTimeout(() => connectGroup(s), Math.min(10000, 1000 * 2 ** (s.tries - 1)));
}
/* only now does this person count as "in the call" */
async function enterGroup(s) {
  if (!s.joined) {
    s.joined = true;
    await setDoc(memberRef(s.id, s.myUid), { uid: s.myUid, state: "joined", sid: s.sid, micOn: s.local.micOn, camOn: s.local.camOn, joinedAt: serverTimestamp(), updatedAt: serverTimestamp() }).catch(() => {});
    if (!s.host) {
      const patch = { ringing: arrayRemove(s.myUid) };
      if (s.status === "calling") { patch.status = "connected"; patch.answeredAt = serverTimestamp(); }
      await updateDoc(callRef(s.id), patch).catch(() => updateDoc(callRef(s.id), { ringing: arrayRemove(s.myUid) }).catch(() => {}));
    }
  }
  if (!s.startedAt) s.startedAt = Date.now();
  s.everConnected = true;
}
function addPeer(s, uid) {
  if (!s.peers.has(uid)) { s.peers.set(uid, { uid, sfu: true, remote: new MediaStream(), state: "connected" }); s.order.push(uid); }
  return s.peers.get(uid);
}
function dropPeer(s, uid) {
  s.peers.delete(uid); s.order = s.order.filter((u) => u !== uid); ui?.audios.get(uid)?.remove(); ui?.audios.delete(uid);
}
function groupTrack(s, uid, track, add) {
  const p = addPeer(s, uid), t = track.mediaStreamTrack;
  if (track.kind === "audio") {     // audio has its own player, so it never stops when tiles are paged or resized
    let a = ui.audios.get(uid);
    if (!a) { a = document.createElement("audio"); a.autoplay = true; ui.audios.set(uid, a); ui.audioHost.appendChild(a); if (s.sink) a.setSinkId?.(s.sink).catch(() => {}); }
    a.srcObject = add ? new MediaStream([t]) : null;
    if (add) a.play?.().catch(() => { showBanner("Tap anywhere to enable call audio."); document.addEventListener("pointerdown", () => { ui.audios.forEach((x) => x.play().catch(() => {})); hideBanner(); }, { once: true }); });
  } else p.remote = new MediaStream(add ? [t] : []);
  scheduleRender();
}

/* ---------- which video to download ---------- */
const pageSize = () => (innerWidth < 600 ? 5 : 8);      // remote tiles per page (plus your own)
function pageUids(s) {
  const size = pageSize(), pages = Math.max(1, Math.ceil(s.order.length / size));
  s.page = Math.min(s.page, pages - 1);
  return { pages, uids: s.order.slice(s.page * size, (s.page + 1) * size) };
}
function promoteSpeakers(s, ids) {
  const now = Date.now(), size = pageSize();
  ids.forEach((u) => s.spoke.set(u, now));
  if (s.page === 0) for (const u of ids) {
    const at = s.order.indexOf(u); if (at < size) continue;
    let quiet = 0; for (let i = 1; i < size; i++) if ((s.spoke.get(s.order[i]) || 0) < (s.spoke.get(s.order[quiet]) || 0)) quiet = i;
    [s.order[quiet], s.order[at]] = [s.order[at], s.order[quiet]];
  }
  s.speaking = new Set(ids); scheduleRender();
}
function applySubs(s = S) {
  if (!s?.sfu || !s.room?.remoteParticipants) return;
  const watching = !!ui && !ui.root.hidden && !document.hidden;
  const shown = new Set(watching ? pageUids(s).uids : []);
  const byCount = shown.size > 3 ? 0 : shown.size > 1 ? 1 : 2;       // LiveKit VideoQuality: LOW, MEDIUM, HIGH
  s.room.remoteParticipants.forEach((who) => who.trackPublications.forEach((pub) => {
    if (pub.kind !== "video") return;
    const want = shown.has(who.identity);
    if (pub.isDesired !== want) pub.setSubscribed(want);
    if (want) { const q = Math.min(byCount, s.ceil); if (pub.ncQ !== q) { pub.ncQ = q; pub.setVideoQuality?.(q); } }
  }));
}
/* drop quality at once on a weak link; climb back one step at a time */
function adapt(s) {
  const cq = s.room?.localParticipant?.connectionQuality;
  if (cq === "poor" || cq === "lost") { s.ceil = 0; s.good = 0; s.quality = 2; s.why = "Weak network"; }
  else { s.quality = 0; s.why = ""; if (++s.good >= 5 || !Number.isFinite(s.good)) { s.good = 0; s.ceil = Math.min(2, s.ceil + 1); } }
  applySubs(s); showQuality();
}
/* the host switched my microphone or camera off (the server can never switch them on) */
function hostSilenced(s, pub) {
  if (pub.source === "microphone" && s.local.micOn) { setMic(false); toast("The host muted your microphone"); }
  if (pub.source === "camera" && s.local.camOn) { setCamera(false); toast("The host turned off your camera"); }
}

/* every second: heartbeat, and ring unanswered people again (host) */
function groupTick(s) {
  if (!s.joined || s.room?.state !== "connected") return;
  const now = Date.now();
  if (s.sent && ((s.local.audio && !s.sent.audio) || (s.local.video && !s.sent.video))) sfuSync(s);      // a failed publish is tried again
  if (now - s.lastBeat >= 30000) { s.lastBeat = now; updateDoc(callRef(s.id), { lastSeen: serverTimestamp() }).catch(() => {}); }
  if (s.host && s.ringing.length && !s.locked && now - (s.lastWaveAt || 0) >= WAVE_MS) ringAgain(s);
}
function ringAgain(s) {
  s.lastWaveAt = Date.now(); const wave = s.wave + 1; s.wave = wave;
  updateDoc(callRef(s.id), { wave, lastSeen: serverTimestamp() }).then(() => { if (wave <= 10) alertCall(s.id, "invite", wave); }).catch(() => {});
}

/* ---------- host controls ---------- */
async function hostDo(action, uid) {
  const s = S; if (!s?.host) return;
  try {
    if (action === "remove") await updateDoc(callRef(s.id), { removed: arrayUnion(uid), ringing: arrayRemove(uid) });
    await api("/host", { callId: s.id, action, uid });
  } catch (e) { toast(e.message || "That didn’t work."); }
}
async function toggleLock() {
  const s = S; if (!s?.host) return;
  const locked = !s.locked; s.locked = locked; scheduleRender();
  try { await updateDoc(callRef(s.id), { locked, admitted: locked ? [s.myUid, ...s.peers.keys()] : [] }); toast(locked ? "Call locked. Nobody new can join." : "Call unlocked"); }
  catch { s.locked = !locked; scheduleRender(); toast("Couldn’t change the lock."); }
}
async function inviteGroup() {
  const s = S; if (!s?.host) return;
  if (s.locked) { toast("Unlock the call to invite people."); return; }
  if (s.peers.size + 1 >= MAX_GROUP) { toast("Call is full"); return; }
  let uids = [];
  try { uids = (await getDoc(doc(db(), "chats", s.conversationId))).data()?.participants || []; } catch { /* offline */ }
  const picked = await pickPeople({ title: "Invite to this call", uids, max: MAX_INVITED, exclude: [...s.peers.keys()], verb: "Invite" });
  if (!picked?.length || S !== s) return;
  try {
    await updateDoc(callRef(s.id), { participants: arrayUnion(...picked), ringing: arrayUnion(...picked), ...(picked.some((u) => s.removed.includes(u)) ? { removed: arrayRemove(...picked) } : {}) });
    ringAgain(s); toast(`Calling ${picked.length} ${picked.length === 1 ? "person" : "people"}…`);
  } catch (e) { console.warn(e); toast("Couldn’t invite them. A call can include up to 50 group members."); }
}
async function endForAll(message) {
  const s = S; if (!s?.host || s.leaving) return; s.leaving = true;
  const status = s.peers.size || s.status === "connected" ? "ended" : "missed";
  if (s.created) {
    try { await updateDoc(callRef(s.id), { status, ringing: [], endedAt: serverTimestamp(), endedBy: s.myUid }); alertCall(s.id, "missed"); await api("/host", { callId: s.id, action: "end" }).catch((e) => console.warn("NetChat call: room cleanup failed", e)); }
    catch (e) { console.warn("NetChat call: could not end for everyone", e); s.leaving = false; toast("Couldn’t end the call for everyone. Check your connection."); return; }
  }
  destroy(message || "Call ended", { skipDoc: true });
}
async function leaveGroup(message) {
  const s = S; if (!s || s.leaving) return;
  if (s.host && !s.peers.size) return endForAll(message);       // nobody else is here
  s.leaving = true;
  if (s.joined) setDoc(memberRef(s.id, s.myUid), { state: "left", updatedAt: serverTimestamp() }, { merge: true }).catch(() => {});
  destroy(message || "You left the call", { skipDoc: true });
}

/* ---------- group screen ---------- */
function renderGroup(s) {
  ui.title.textContent = (s.locked ? "🔒 " : "") + (s.title || "Group call"); ui.miniName.textContent = ui.title.textContent;
  const { pages, uids } = pageUids(s);
  [...ui.tiles.keys()].forEach((u) => { if (!uids.includes(u)) { ui.tiles.get(u).el.remove(); ui.tiles.delete(u); } });
  uids.forEach((u) => {
    let t = ui.tiles.get(u); if (!t) { t = makeTile(u, false); t.video.muted = true; ui.tiles.set(u, t); }
    const m = s.members.get(u) || {}; const prof = s.names.get(u) || { name: "Participant", avatar: "" }; const p = s.peers.get(u);
    t.nm.textContent = prof.name; t.ini.textContent = initials(prof.name);
    if (prof.avatar) { if (t.img.getAttribute("src") !== prof.avatar) { t.img.hidden = false; t.img.src = prof.avatar; } } else t.img.hidden = true;
    const hasVideo = m.camOn !== false && !!p && p.remote.getVideoTracks().some((x) => x.readyState === "live");
    t.el.classList.toggle("has-video", hasVideo); setVideo(t, hasVideo ? p.remote : null);
    t.el.classList.toggle("speaking", !!s.speaking?.has(u));
    t.flags.innerHTML = (m.micOn === false ? icon("mic_off") : "") + (m.camOn === false ? icon("videocam_off") : "");
    t.state.textContent = p?.state === "reconnecting" ? "Reconnecting…" : ""; t.state.hidden = p?.state !== "reconnecting"; t.retry.hidden = true;
    if (t.el.parentNode !== ui.stage) ui.stage.appendChild(t.el);
  });
  renderSelf(s);
  if (ui.self.el.parentNode !== ui.stage) ui.stage.insertBefore(ui.self.el, ui.stage.firstChild);
  ui.pipHost.hidden = true; ui.root.dataset.layout = "grid"; ui.stage.dataset.count = String(uids.length + 1);
  ui.pager.hidden = pages < 2; ui.pageLabel.textContent = `${s.page + 1} / ${pages}`;
  renderControls(s); ui.add.hidden = !s.host;
  // participant list: in the call first, then everyone invited
  const rank = (u) => (u === s.myUid ? 0 : s.peers.has(u) ? 1 : s.ringing.includes(u) ? 2 : 3);
  const everyone = [...new Set([...s.participants, ...s.peers.keys()])].sort((a, b) => rank(a) - rank(b));
  const tools = s.host ? `<li class="ncc-host"><button type="button" data-host="lock">${icon(s.locked ? "lock_open" : "lock")}${s.locked ? "Unlock call" : "Lock call"}</button><button type="button" data-host="invite">${icon("person_add")}Invite</button></li>` : (s.locked ? `<li class="ncc-host">${icon("lock")}The host has locked this call</li>` : "");
  const html = tools + everyone.map((u) => {
    const mine = u === s.myUid, here = mine || s.peers.has(u);
    const m = mine ? { micOn: s.local.micOn, camOn: s.local.camOn } : (s.members.get(u) || {}); const prof = s.names.get(u) || { name: "Participant", avatar: "" };
    const state = here ? (mine ? "You" : "In the call") : s.removed.includes(u) ? "Removed" : s.ringing.includes(u) ? (m.state === "ringing" ? "Ringing…" : "Calling…") : m.state === "declined" ? "Declined" : m.state === "busy" ? "Busy" : m.state === "joined" ? "Disconnected" : m.state === "left" ? "Left" : "Not answered";
    const acts = s.host && here && !mine ? `<span class="ncc-acts"><button type="button" data-host="mute" data-uid="${esc(u)}" aria-label="Mute ${esc(prof.name)}" ${m.micOn === false ? "disabled" : ""}>${icon("mic_off")}</button><button type="button" data-host="camera" data-uid="${esc(u)}" aria-label="Turn off ${esc(prof.name)}’s camera" ${m.camOn === false ? "disabled" : ""}>${icon("videocam_off")}</button><button type="button" data-host="remove" data-uid="${esc(u)}" aria-label="Remove ${esc(prof.name)}">${icon("person_remove")}</button></span>`
      : `<span class="fl">${here ? icon(m.micOn === false ? "mic_off" : "mic") + icon(m.camOn === false ? "videocam_off" : "videocam") : ""}</span>`;
    return `<li><img src="${esc(prof.avatar || DEFAULT_AVATAR)}" alt="" onerror="this.src='${DEFAULT_AVATAR}'"><span class="nm"><b>${esc(prof.name)}${mine ? " (you)" : ""}${u === s.creator ? " · Host" : ""}</b><small>${esc(state)}</small></span>${acts}</li>`;
  }).join("");
  if (ui.rosterHtml !== html) { ui.rosterHtml = html; ui.rosterList.innerHTML = html; }
  applySubs(s); setStatusLine();
}

/* ---------- UI ---------- */
let raf = 0;
function scheduleRender() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; render(); }); }
function fmtDur(sec) { const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60; return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0"); }
function startTicker() { clearInterval(tick); let n = 0; tick = setInterval(() => { if (S) { setStatusLine(); if (S.sfu) groupTick(S); if (++n % 3 === 0) watchdog(); } }, 1000); }
function showBanner(t) { if (ui) { ui.banner.textContent = t; ui.banner.hidden = false; } }
function hideBanner() { if (ui) ui.banner.hidden = true; }
function setStatusLine() {
  if (!S || !ui) return;
  const others = S.sfu ? [...S.peers.values()] : S.otherJoined(); const group = S.sfu || S.participantsCount() > 2;
  const reconnecting = [...S.peers.values()].some((p) => p.state === "reconnecting");
  const ringingMember = [...S.members.values()].some((m) => m.uid !== S.myUid && m.state === "ringing");
  let t;
  if (S.sfu && !S.startedAt) t = "Connecting…";
  else if (S.sfu && !S.peers.size) t = S.ringing.length ? "Ringing… you can start talking" : "Waiting for others";
  else if (S.startedAt) t = (reconnecting ? "Reconnecting… · " : "") + fmtDur(Math.floor((Date.now() - S.startedAt) / 1000));
  else if (others.length) t = "Connecting…";
  else if (S.role === "caller") t = ringingMember ? "Ringing…" : "Calling…";
  else t = "Connecting…";
  ui.status.textContent = t; ui.miniStatus.textContent = t; showQuality();
  ui.count.textContent = String(1 + others.length); ui.countWrap.hidden = !group;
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
    <div class="ncc-wait" id="nccWait" role="alert" hidden><span id="nccWaitText"></span><div><button type="button" class="ncc-text" id="nccWaitNo">Decline</button><button type="button" class="ncc-solid" id="nccWaitYes">End and answer</button></div></div>
    <div class="ncc-pager" id="nccPager" hidden><button type="button" class="ncc-ic" id="nccPrev" aria-label="Previous people">${icon("chevron_left")}</button><span id="nccPage"></span><button type="button" class="ncc-ic" id="nccNext" aria-label="More people">${icon("chevron_right")}</button></div>
    <div class="ncc-menu ncc-endmenu" id="nccEndMenu" hidden><button type="button" id="nccEndAll">End for everyone</button><button type="button" id="nccLeaveOnly">Leave call</button><button type="button" id="nccStay">Stay</button></div>
    <div id="nccAudio" hidden></div>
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
    <div class="ncc-picker-actions"><button type="button" class="ncc-text" id="nccPickAll" hidden>Select everyone</button><button type="button" class="ncc-text" id="nccPickCancel">Cancel</button><button type="button" class="ncc-solid" id="nccPickDone" disabled>Add</button></div></div>
  </section>`;
  while (root.firstChild) document.body.appendChild(root.firstChild);
  const g = (id) => document.getElementById(id);
  ui = { root: g("ncCall"), stage: g("nccStage"), pipHost: g("nccPipHost"), title: g("nccTitle"), status: g("nccStatus"), count: g("nccCount"), countWrap: g("nccCountWrap"), banner: g("nccBanner"),
    mic: g("nccMic"), cam: g("nccCam"), switchBtn: g("nccSwitch"), speaker: g("nccSpeaker"), add: g("nccAdd"), end: g("nccEnd"), rosterList: g("nccRosterList"), outMenu: g("nccOutMenu"),
    mini: g("nccMini"), miniName: g("nccMiniName"), miniStatus: g("nccMiniStatus"),
    incoming: g("nccIncoming"), inAvatar: g("nciAvatar"), inName: g("nciName"), inSub: g("nciSub"), inKind: g("nciKind"), inAccept: g("nciAccept"), inDecline: g("nciDecline"),
    picker: g("nccPicker"), pickTitle: g("nccPickTitle"), pickSearch: g("nccPickSearch"), pickList: g("nccPickList"), pickDone: g("nccPickDone"), pickCancel: g("nccPickCancel"),
    quality: g("nccQuality"), net: g("nccNet"), tiles: new Map(), self: null,
    waiting: g("nccWait"), waitText: g("nccWaitText"), pager: g("nccPager"), pageLabel: g("nccPage"), endMenu: g("nccEndMenu"), audioHost: g("nccAudio"), audios: new Map(), pickAll: g("nccPickAll"), rosterHtml: "" };
  ui.mic.onclick = () => S && setMic(!S.local.micOn);
  ui.cam.onclick = () => S && setCamera(!S.local.camOn);
  ui.switchBtn.onclick = switchCamera;
  ui.add.onclick = addPeople;
  ui.end.onclick = () => { if (S?.sfu && S.host && S.peers.size) ui.endMenu.hidden = false; else leave("Call ended"); };
  g("nccEndAll").onclick = () => { ui.endMenu.hidden = true; endForAll(); };
  g("nccLeaveOnly").onclick = () => { ui.endMenu.hidden = true; leave("You left the call"); };
  g("nccStay").onclick = () => { ui.endMenu.hidden = true; };
  g("nccWaitNo").onclick = declineWaiting; g("nccWaitYes").onclick = switchToWaiting;
  g("nccPrev").onclick = () => { if (S) { S.page = Math.max(0, S.page - 1); scheduleRender(); } };
  g("nccNext").onclick = () => { if (S) { S.page++; scheduleRender(); } };
  let armed = null;
  ui.rosterList.addEventListener("click", (e) => {
    const b = e.target.closest("[data-host]"); if (!b) return; const { host: act, uid } = b.dataset;
    if (act === "lock") return toggleLock();
    if (act === "invite") return inviteGroup();
    if (act === "remove" && armed !== uid) { armed = uid; toast(`Tap again to remove ${S?.nameOf(uid)}`); setTimeout(() => { armed = null; }, 4000); return; }
    armed = null; hostDo(act, uid);
  });
  g("nccMin").onclick = minimise;
  ui.mini.onclick = maximise;
  ui.countWrap.onclick = () => ui.root.classList.toggle("roster-open");
  g("nccRosterClose").onclick = () => ui.root.classList.remove("roster-open");
  ui.speaker.onclick = openOutputMenu;
  makeDraggable(ui.mini);
  makeDraggable(ui.pipHost);
  ui.pipHost.addEventListener("click", () => { if (ui.pipHost.classList.contains("collapsed")) { ui.pipHost.classList.remove("collapsed"); return; } ui.swapped = !ui.swapped; scheduleRender(); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !ui.picker.hidden) ui.pickCancel.click(); });
}
function minimise() { ui.root.hidden = true; ui.mini.hidden = false; document.body.classList.remove("ncc-active"); applySubs(); if (waiting?.caller) toast(`${waiting.caller.name} is calling. Open your call to answer.`); }
function maximise() { ui.mini.hidden = true; ui.root.hidden = false; document.body.classList.add("ncc-active"); scheduleRender(); }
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

function renderSelf(s) {
  const st = ui.self, my = s.names.get(s.myUid) || { name: "You", avatar: "" }; st.nm.textContent = "You"; st.ini.textContent = initials(my.name);
  if (my.avatar) { if (st.img.getAttribute("src") !== my.avatar) { st.img.hidden = false; st.img.src = my.avatar; } } else st.img.hidden = true;
  const show = !!s.local.camOn && !!s.local.video;
  st.el.classList.toggle("has-video", show); st.el.classList.toggle("mirror", s.local.facing === "user");
  setVideo(st, show ? s.local.stream : null); if (!show) { st.video.srcObject = null; st.src = null; }
  st.flags.innerHTML = (s.local.micOn ? "" : icon("mic_off")) + (s.local.camOn ? "" : icon("videocam_off"));
}
function renderControls(s) {
  const mic = ui.mic; mic.classList.toggle("off", !s.local.micOn); mic.setAttribute("aria-pressed", String(!s.local.micOn)); mic.setAttribute("aria-label", s.local.micOn ? "Mute microphone" : "Unmute microphone"); mic.innerHTML = icon(s.local.micOn ? "mic" : "mic_off") + `<small>${s.local.micOn ? "Mute" : "Unmute"}</small>`;
  const cam = ui.cam; cam.classList.toggle("off", !s.local.camOn); cam.setAttribute("aria-pressed", String(!s.local.camOn)); cam.setAttribute("aria-label", s.local.camOn ? "Turn camera off" : "Turn camera on"); cam.innerHTML = icon(s.local.camOn ? "videocam" : "videocam_off") + `<small>${s.local.camOn ? "Camera" : "Camera off"}</small>`;
  ui.switchBtn.hidden = !s.local.camOn;
}
function render() {
  if (!S || !ui || ui.root.hidden && ui.mini.hidden) return;
  if (S.sfu) return renderGroup(S);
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
  renderControls(S); ui.add.hidden = S.participantsCount() >= MAX_PARTICIPANTS;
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
  menu.onclick = async (e) => { const b = e.target.closest("[data-id]"); if (!b) return; menu.hidden = true; if (S) S.sink = b.dataset.id; for (const t of [...ui.tiles.values()].map((x) => x.video).concat([...ui.audios.values()])) { try { await t.setSinkId(b.dataset.id); } catch { toast("Couldn’t switch the audio output."); } } };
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

/* Android: keep the call alive in the background, and act on Accept / Decline from the notification */
function nativeCall(active, video) { try { window.NetChatPushNative?.setCallState?.(!!active, !!video); } catch { /* older app */ } }
async function fromNotification(callId, action) {
  for (let i = 0; i < 100 && !(db() && me()); i++) await sleep(100);
  if (S?.id === callId) return maximise();
  for (let i = 0; i < 60 && incoming?.id !== callId && waiting?.id !== callId; i++) await sleep(100);
  if (incoming?.id === callId) { if (action === "accept") acceptIncoming(); else if (action === "decline") declineIncoming(); }
  else if (waiting?.id === callId && action === "decline") declineWaiting();
}
if (window.NetChatPendingCall) { fromNotification(window.NetChatPendingCall.callId, window.NetChatPendingCall.action); window.NetChatPendingCall = null; }

window.NetChatCalls = { start, startDirect, startGroup, listen, fromNotification, leave: () => leave("Call ended"), isActive: () => !!S, MAX_PARTICIPANTS, _debug: () => ({ S, incoming, waiting, hostDo, toggleLock, endForAll, forceRestart: (uid) => { const p = S?.peers.get(uid); if (p) { p.restarts = 0; requestRestart(p); } } }) };
