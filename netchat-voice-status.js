/* NetChat — Voice Status. Extends the EXISTING Status system (same collection user/{uid}/statuses, same 24-hour expiry,
   same privacy rules, same viewers/reactions/replies, same Cloudinary uploader). Nothing here is a separate status app. */
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const toast = (m) => { try { (window.netChatToast || console.log)(m); } catch { /* ignore */ } };
const DAY = 86400000, MAX_SECONDS = 120, MIN_SECONDS = 1;
const fmt = (s) => { s = Math.max(0, Math.round(s)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };

/** Pick the best recording format this browser really supports (Chrome/Firefox: WebM/Ogg Opus, Safari: MP4/AAC). */
export function pickMime() {
  if (typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) return "";
  return ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus", "audio/ogg"].find((t) => { try { return MediaRecorder.isTypeSupported(t); } catch { return false; } }) || "";
}
export const extFor = (mime) => (/mp4/.test(mime) ? "m4a" : /ogg/.test(mime) ? "ogg" : /mpeg|mp3/.test(mime) ? "mp3" : "webm");
export const recordingSupported = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && typeof MediaRecorder !== "undefined");
export function micError(e) {
  const n = e && e.name;
  if (n === "NotAllowedError" || n === "SecurityError") return "Microphone access is blocked. Allow the microphone for NetChat in your browser or phone settings, then try again.";
  if (n === "NotFoundError" || n === "OverconstrainedError") return "No microphone was found on this device.";
  if (n === "NotReadableError") return "The microphone is being used by another app. Close it and try again.";
  return "The microphone could not be started. Please try again.";
}
/** Cloudinary can deliver the same audio as MP3 by swapping the extension: used as a fallback for browsers that cannot play WebM. */
export const mp3Fallback = (url) => /res\.cloudinary\.com\/.+\/video\/upload\//.test(url || "") ? url.replace(/\.[a-z0-9]+(\?.*)?$/i, ".mp3") : "";

/* =============================== RECORDER SHEET =============================== */
function openRecorder() {
  if ($(".nv-overlay")) return;
  const user = window.netChatAuthUser, db = window.netChatDB;
  if (!user || !db) return toast("Please wait for NetChat to finish signing you in.");
  const supported = recordingSupported();
  const root = document.createElement("div");
  root.className = "nv-overlay"; root.setAttribute("role", "dialog"); root.setAttribute("aria-modal", "true"); root.setAttribute("aria-label", "Voice status");
  root.innerHTML = `<div class="nv-sheet">
    <div class="nv-head"><h2>Voice status</h2><button type="button" class="nv-x" data-act="close" aria-label="Close">${icon("close")}</button></div>
    <div class="nv-body">
      <div class="nv-stage" id="nvStage"></div>
      <p class="nv-note" id="nvNote"></p>
      <div class="nv-actions" id="nvActions"></div>
    </div></div>`;
  document.body.appendChild(root);
  const stage = $("#nvStage", root), note = $("#nvNote", root), actions = $("#nvActions", root);

  const S = { phase: "idle", stream: null, rec: null, chunks: [], blob: null, mime: "", t0: 0, elapsed: 0, timer: null, raf: null, ctx: null, analyser: null, url: "", audio: null, uploading: false };

  const stopStream = () => { try { S.stream?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ } S.stream = null; try { S.ctx?.close(); } catch { /* ignore */ } S.ctx = null; cancelAnimationFrame(S.raf); clearInterval(S.timer); };
  const reset = () => { stopStream(); if (S.url) URL.revokeObjectURL(S.url); if (S.audio) { S.audio.pause(); S.audio = null; } Object.assign(S, { phase: "idle", rec: null, chunks: [], blob: null, url: "", elapsed: 0 }); };
  const close = () => { if (S.uploading) return toast("Please wait — your voice status is uploading."); try { if (S.rec && S.rec.state !== "inactive") { S.rec.onstop = null; S.rec.stop(); } } catch { /* ignore */ } reset(); root.remove(); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  root.addEventListener("mousedown", (e) => { if (e.target === root) close(); });

  const btn = (act, label, ic, cls = "") => `<button type="button" class="nv-btn ${cls}" data-act="${act}">${icon(ic)}<span>${label}</span></button>`;

  function draw() {
    if (S.phase === "idle") {
      stage.innerHTML = `<button type="button" class="nv-mic" data-act="record" aria-label="Start recording" ${supported ? "" : "disabled"}>${icon("mic")}</button><div class="nv-time">0:00</div><div class="nv-hint">${supported ? "Tap to record" : "Recording isn’t available here"}</div>`;
      note.textContent = supported ? `Up to ${MAX_SECONDS / 60} minutes. Your voice status is visible for 24 hours to the contacts allowed by your status privacy.` : "This browser or device can’t record audio. You can upload a short audio file instead.";
      actions.innerHTML = `<label class="nv-btn ghost nv-file">${icon("upload_file")}<span>Upload audio file</span><input type="file" accept="audio/*" hidden id="nvFile"></label>`;
      $("#nvFile", root).onchange = onFile;
    } else if (S.phase === "recording") {
      stage.innerHTML = `<canvas class="nv-wave" id="nvWave" width="600" height="120" aria-hidden="true"></canvas><div class="nv-time rec" id="nvTime">0:00</div><div class="nv-hint"><i class="nv-dot"></i>Recording…</div>`;
      note.textContent = "Speak clearly. Tap stop when you’re done.";
      actions.innerHTML = btn("cancel", "Cancel", "delete", "ghost danger") + btn("stop", "Stop", "stop_circle", "primary");
    } else if (S.phase === "review") {
      stage.innerHTML = `<div class="nv-player"><button type="button" class="nv-play" data-act="play" aria-label="Play recording">${icon("play_arrow")}</button>
        <div class="nv-track"><input type="range" id="nvSeek" min="0" max="1000" value="0" aria-label="Playback position"><div class="nv-times"><span id="nvCur">0:00</span><span id="nvTot">${fmt(S.elapsed / 1000)}</span></div></div></div>`;
      note.textContent = "Listen to your recording. Nothing is published until you tap Publish.";
      actions.innerHTML = btn("discard", "Delete", "delete", "ghost danger") + btn("again", "Record again", "refresh", "ghost") + btn("publish", "Publish", "send", "primary");
      wireReview();
    } else if (S.phase === "uploading") {
      stage.innerHTML = `<div class="nv-upload"><div class="nv-bar"><i id="nvBar" style="width:0%"></i></div><div class="nv-hint" id="nvPct">Uploading… 0%</div></div>`;
      note.textContent = "Keep this screen open until the upload finishes.";
      actions.innerHTML = "";
    }
  }

  function wireReview() {
    const a = S.audio = new Audio(S.url);
    const seek = $("#nvSeek", root), cur = $("#nvCur", root), play = $("[data-act=play]", root);
    a.addEventListener("timeupdate", () => { const d = (S.elapsed / 1000) || a.duration || 1; seek.value = Math.min(1000, (a.currentTime / d) * 1000); cur.textContent = fmt(a.currentTime); });
    a.addEventListener("play", () => { play.innerHTML = icon("pause"); play.setAttribute("aria-label", "Pause recording"); });
    ["pause", "ended"].forEach((ev) => a.addEventListener(ev, () => { play.innerHTML = icon("play_arrow"); play.setAttribute("aria-label", "Play recording"); }));
    a.addEventListener("error", () => { note.textContent = "This recording could not be played back on this device."; });
    seek.addEventListener("input", () => { const d = (S.elapsed / 1000) || a.duration || 0; if (d) a.currentTime = (seek.value / 1000) * d; });
  }

  async function start() {
    note.textContent = "Requesting microphone…";
    try {
      S.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    } catch (e) { note.textContent = micError(e); toast(micError(e)); S.phase = "idle"; draw(); note.textContent = micError(e); return; }
    S.mime = pickMime(); S.chunks = [];
    try { S.rec = S.mime ? new MediaRecorder(S.stream, { mimeType: S.mime }) : new MediaRecorder(S.stream); } catch (e) { stopStream(); toast("Recording isn’t supported on this device."); return; }
    S.mime = S.rec.mimeType || S.mime || "audio/webm";
    S.rec.ondataavailable = (e) => { if (e.data && e.data.size) S.chunks.push(e.data); };
    S.rec.onerror = () => { toast("Recording stopped unexpectedly."); reset(); S.phase = "idle"; draw(); };
    S.rec.onstop = () => {
      const blob = new Blob(S.chunks, { type: S.mime }); stopStream();
      if (S.elapsed < MIN_SECONDS * 1000 || !blob.size) { toast("That was too short — hold on a little longer."); reset(); draw(); return; }
      S.blob = blob; S.url = URL.createObjectURL(blob); S.phase = "review"; draw();
    };
    S.phase = "recording"; draw();
    S.rec.start(250); S.t0 = performance.now(); S.elapsed = 0;
    try { // real input level visualisation (not decorative)
      const AC = window.AudioContext || window.webkitAudioContext; S.ctx = new AC(); S.analyser = S.ctx.createAnalyser(); S.analyser.fftSize = 128;
      S.ctx.createMediaStreamSource(S.stream).connect(S.analyser);
      const cv = $("#nvWave", root), g = cv.getContext("2d"), data = new Uint8Array(S.analyser.frequencyBinCount);
      const loop = () => { if (S.phase !== "recording") return; S.analyser.getByteFrequencyData(data); g.clearRect(0, 0, cv.width, cv.height);
        const bars = 40, w = cv.width / bars; for (let i = 0; i < bars; i++) { const v = data[Math.floor(i * data.length / bars)] / 255, h = Math.max(4, v * cv.height); g.fillStyle = i % 2 ? "#00f0ff" : "#9d4edd"; g.fillRect(i * w + 3, (cv.height - h) / 2, w - 6, h); }
        S.raf = requestAnimationFrame(loop); }; loop();
    } catch { /* visualiser is optional */ }
    S.timer = setInterval(() => { S.elapsed = performance.now() - S.t0; const t = $("#nvTime", root); if (t) t.textContent = fmt(S.elapsed / 1000); if (S.elapsed >= MAX_SECONDS * 1000) stopRec(); }, 200);
  }
  function stopRec() { clearInterval(S.timer); S.elapsed = Math.min(S.elapsed || (performance.now() - S.t0), MAX_SECONDS * 1000); try { if (S.rec && S.rec.state !== "inactive") S.rec.stop(); } catch { /* ignore */ } }

  async function onFile(e) {
    const f = e.target.files && e.target.files[0]; e.target.value = ""; if (!f) return;
    if (!/^audio\//.test(f.type)) return toast("Please choose an audio file.");
    if (f.size > 8 * 1024 * 1024) return toast("Choose an audio file under 8 MB.");
    const url = URL.createObjectURL(f), probe = new Audio(url);
    probe.addEventListener("loadedmetadata", () => {
      const d = probe.duration;
      if (!isFinite(d) || d < MIN_SECONDS) { URL.revokeObjectURL(url); return toast("That file’s length could not be read."); }
      if (d > MAX_SECONDS) { URL.revokeObjectURL(url); return toast(`Voice statuses can be up to ${MAX_SECONDS / 60} minutes.`); }
      reset(); S.blob = f; S.mime = f.type; S.url = url; S.elapsed = d * 1000; S.phase = "review"; draw();
    }, { once: true });
    probe.addEventListener("error", () => { URL.revokeObjectURL(url); toast("This audio file can’t be played on this device."); }, { once: true });
  }

  async function publish() {
    if (S.uploading || !S.blob) return;
    if (navigator.onLine === false) return toast("You’re offline. Connect to the internet and try again.");
    if (!window.netChatUploadMedia) return toast("Uploads aren’t ready yet. Please try again in a moment.");
    S.uploading = true; S.audio && S.audio.pause(); S.phase = "uploading"; draw();
    try {
      const mime = (S.mime || "audio/webm").split(";")[0];
      const file = new File([S.blob], `voice-status-${Date.now()}.${extFor(mime)}`, { type: mime });
      const up = await window.netChatUploadMedia(file, (p) => { const b = $("#nvBar", root), t = $("#nvPct", root); if (b) b.style.width = p + "%"; if (t) t.textContent = `Uploading… ${p}%`; });
      const duration = Math.max(1, Math.min(MAX_SECONDS + 3, Math.round(S.elapsed / 1000)));
      await F.addDoc(F.collection(db, "user", user.uid, "statuses"), { type: "voice", mediaUrl: up.url, mime, duration, createdAt: F.serverTimestamp(), expiresAt: new Date(Date.now() + DAY) });
      window.netChatTrackAchievementEvent?.("status");
      S.uploading = false; reset(); root.remove(); document.removeEventListener("keydown", onKey);
      toast("Voice status posted"); window.netChatRefreshStatus?.();
    } catch (err) {
      console.warn("Voice status failed:", err);
      S.uploading = false; S.phase = "review"; draw();
      note.textContent = err && err.code === "permission-denied" ? "Your voice status could not be saved (permission denied). Publish the updated firestore.rules." : `Upload failed: ${(err && err.message) || "please try again"}. Your recording is still here.`;
    }
  }

  root.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]"); if (!b) return;
    const act = b.dataset.act;
    if (act === "close") close();
    else if (act === "record") start();
    else if (act === "stop") stopRec();
    else if (act === "cancel") { try { if (S.rec) { S.rec.onstop = null; if (S.rec.state !== "inactive") S.rec.stop(); } } catch { /* ignore */ } reset(); draw(); }
    else if (act === "discard") { reset(); draw(); toast("Recording deleted"); }
    else if (act === "again") { reset(); draw(); }
    else if (act === "play") { if (S.audio) S.audio.paused ? S.audio.play().catch(() => toast("Playback was blocked by the browser.")) : S.audio.pause(); }
    else if (act === "publish") publish();
  });
  draw();
}
window.netChatOpenVoiceStatus = openRecorder;

/* =============================== VIEWER (inside the existing status viewer) =============================== */
window.netChatRenderVoiceStatus = (it, stage, api) => {
  const wrap = document.createElement("div");
  wrap.className = "nf-voice-stage";
  const who = it.author ? (it.author.profileImage || "") : (window.netChatUserData?.profileImage || "");
  wrap.innerHTML = `<div class="nv-card"><div class="nv-ava ${who ? "" : "ph"}">${who ? `<img src="${esc(who)}" alt="" data-avatar="true">` : icon("mic")}<i class="nv-ring"></i>${who ? `<span class="nv-badge">${icon("mic")}</span>` : ""}</div>
    <div class="nv-eq" aria-hidden="true">${"<i></i>".repeat(27)}</div>
    <div class="nv-title">${icon("mic")}Voice status</div>
    <button type="button" class="nv-bigplay" aria-label="Pause">${icon("pause")}</button>
    <div class="nv-track viewer"><div class="nv-pbar"><i style="width:0%"></i></div><div class="nv-times"><span class="c">0:00</span><span class="t">${fmt(it.duration || 0)}</span></div></div>
    <p class="nv-msg" hidden></p></div>`;
  stage.prepend(wrap);
  const a = new Audio(); a.preload = "auto"; a.playsInline = true;
  const fallback = mp3Fallback(it.mediaUrl);
  const canNative = !it.mime || a.canPlayType(it.mime) !== "";
  let usedFallback = false;
  a.src = !canNative && fallback ? (usedFallback = true, fallback) : it.mediaUrl;
  api.viewer.videoEl = a;                       // the existing viewer's pause/resume/cleanup now control this audio too
  const bar = $(".nv-pbar i", wrap), cur = $(".c", wrap), tot = $(".t", wrap), big = $(".nv-bigplay", wrap), msg = $(".nv-msg", wrap);
  const setIcon = (n) => { big.innerHTML = icon(n); big.setAttribute("aria-label", n === "pause" ? "Pause" : "Play"); wrap.classList.toggle("playing", n === "pause"); };
  let timerStarted = false;
  a.addEventListener("loadedmetadata", () => {
    const d = isFinite(a.duration) && a.duration > 0 ? a.duration : (it.duration || 10);
    tot.textContent = fmt(d);
    if (!timerStarted) { timerStarted = true; api.startTimer(Math.min(d * 1000 + 300, 125000)); }
    a.play().catch(() => { api.pauseAll(); setIcon("play_arrow"); msg.hidden = false; msg.textContent = "Tap play to listen."; });
  });
  a.addEventListener("timeupdate", () => { const d = isFinite(a.duration) && a.duration > 0 ? a.duration : (it.duration || 1); bar.style.width = Math.min(100, (a.currentTime / d) * 100) + "%"; cur.textContent = fmt(a.currentTime); });
  a.addEventListener("play", () => setIcon("pause")); a.addEventListener("pause", () => setIcon("play_arrow"));
  a.addEventListener("error", () => {
    if (!usedFallback && fallback) { usedFallback = true; a.src = fallback; a.load(); return; }
    msg.hidden = false; msg.textContent = "This voice status can’t be played on your device."; setIcon("play_arrow");
    if (!timerStarted) { timerStarted = true; api.startTimer(5000); }
  });
  big.addEventListener("click", (e) => { e.stopPropagation(); if (a.paused) api.resumeAll(); else api.pauseAll(); });
  wrap.addEventListener("pointerdown", (e) => e.stopPropagation());
  wrap._nfCleanup = () => { try { a.pause(); a.removeAttribute("src"); a.load(); } catch { /* ignore */ } };
};
