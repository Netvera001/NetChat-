/* =====================================================================
   NetChat — voice message transcription (free, on-device).

   Why on-device: a hosted speech-to-text API needs a key and billing, and a server needs Cloud Functions —
   neither is allowed on Spark. Instead the received audio is decoded in the browser and transcribed with
   OpenAI Whisper (open-source "tiny" multilingual model) running locally through transformers.js (WASM).
   - First use downloads the model (~40 MB) from Hugging Face's CDN, then the browser caches it.
   - Audio never leaves the device. The original voice message is never modified.
   - Quality: "tiny" is fast but imperfect, especially for noisy audio and for low-resource languages.
     Whisper does NOT support Igbo; Yoruba, Hausa and Swahili are supported but weaker than English.
   ===================================================================== */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const store = { get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* */ } } };

const TRANSFORMERS = "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.2";
const MODEL = "Xenova/whisper-tiny";
const MAX_SECONDS = 600;                    // refuse absurdly long audio instead of freezing a phone
const LANGS = [["", "Auto-detect"], ["english", "English"], ["yoruba", "Yoruba"], ["hausa", "Hausa"], ["swahili", "Swahili"], ["french", "French"], ["spanish", "Spanish"], ["portuguese", "Portuguese"], ["arabic", "Arabic"], ["chinese", "Chinese"], ["german", "German"], ["italian", "Italian"], ["japanese", "Japanese"], ["korean", "Korean"], ["russian", "Russian"], ["hindi", "Hindi"], ["turkish", "Turkish"], ["dutch", "Dutch"], ["indonesian", "Indonesian"]];

/* ---------- audio decoding: any format the browser can play → mono 16 kHz Float32 ---------- */
async function decodeTo16k(arrayBuffer) {
  const AC = window.AudioContext || window.webkitAudioContext; if (!AC) throw coded("unsupported", "This browser can’t decode audio.");
  const ctx = new AC(); let buf;
  try { buf = await new Promise((res, rej) => ctx.decodeAudioData(arrayBuffer.slice(0), res, rej)); }
  catch { throw coded("format", "This browser can’t decode this audio format."); }
  finally { try { ctx.close(); } catch { /* */ } }
  if (buf.duration > MAX_SECONDS) throw coded("long", `This audio is longer than ${MAX_SECONDS / 60} minutes. Transcription is limited to shorter messages.`);
  if (buf.duration < 0.2) throw coded("empty", "This voice message has no audio to transcribe.");
  const off = new OfflineAudioContext(1, Math.ceil(buf.duration * 16000), 16000); const src = off.createBufferSource();
  src.buffer = buf; src.connect(off.destination); src.start();
  const out = await off.startRendering(); return { samples: out.getChannelData(0), seconds: buf.duration };
}
const coded = (code, message) => Object.assign(new Error(message), { code });

/* ---------- engine (Web Worker so the interface stays responsive) ---------- */
const workerSource = `
import { pipeline, env } from "${TRANSFORMERS}";
env.allowLocalModels = false;
let asr = null;
self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (!asr) asr = await pipeline("automatic-speech-recognition", m.model, { progress_callback: (p) => self.postMessage({ type: "progress", p }) });
    self.postMessage({ type: "status", id: m.id, s: "transcribing" });
    const opts = { chunk_length_s: 30, stride_length_s: 5, task: "transcribe", return_timestamps: false };
    if (m.language) opts.language = m.language;
    const out = await asr(m.audio, opts);
    self.postMessage({ type: "done", id: m.id, text: (out && out.text) || "" });
  } catch (err) { self.postMessage({ type: "error", id: m.id, message: String((err && err.message) || err) }); }
};`;
let worker = null, jobSeq = 0; const jobs = new Map();
function getWorker() {
  if (worker) return worker;
  const url = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
  worker = new Worker(url, { type: "module" });
  worker.onmessage = (e) => {
    const m = e.data;
    if (m.type === "progress") { jobs.forEach((j) => j.onProgress?.(m.p)); return; }
    const j = jobs.get(m.id); if (!j) return;
    if (m.type === "status") j.onProgress?.({ status: "transcribing" });
    else if (m.type === "done") { jobs.delete(m.id); j.resolve(m.text); }
    else if (m.type === "error") { jobs.delete(m.id); j.reject(coded("engine", m.message)); }
  };
  worker.onerror = (e) => { const err = coded("engine", e.message || "The speech engine failed to start."); jobs.forEach((j) => j.reject(err)); jobs.clear(); worker?.terminate(); worker = null; };
  return worker;
}
let engine = {      // replaceable (tests)
  async transcribe(samples, { language, onProgress }) {
    const id = ++jobSeq; const w = getWorker();
    return new Promise((resolve, reject) => { jobs.set(id, { resolve, reject, onProgress }); const copy = new Float32Array(samples); w.postMessage({ id, model: MODEL, language: language || null, audio: copy }, [copy.buffer]); });
  }
};

/* ---------- state, cache, queue ---------- */
const STATE = new Map();       // key -> { status: idle|loading|ok|error, text, err, hidden, lang, progress, phase }
const inflight = new Map();    // key -> Promise (no duplicate requests)
let queue = Promise.resolve();
const cacheKey = (url) => { let h = 5381; for (let i = 0; i < url.length; i++) h = ((h << 5) + h + url.charCodeAt(i)) | 0; return `nt:${h}:${url.length}`; };
const cacheGet = (url) => store.get("nc:transcripts", {})[cacheKey(url)] || null;
function cacheSet(url, text, lang) { const c = store.get("nc:transcripts", {}); c[cacheKey(url)] = { text, lang, at: Date.now() }; const k = Object.keys(c); if (k.length > 120) k.sort((a, b) => c[a].at - c[b].at).slice(0, k.length - 120).forEach((x) => delete c[x]); store.set("nc:transcripts", c); }

async function transcribe(key, url, language) {
  if (inflight.has(key)) return inflight.get(key);
  const st = STATE.get(key) || {}; Object.assign(st, { status: "loading", err: "", phase: "Preparing audio…", progress: null }); STATE.set(key, st); paintAll();
  const p = (queue = queue.then(async () => {
    const onProgress = (p) => {
      if (p?.status === "transcribing") { st.phase = "Transcribing…"; st.progress = null; }
      else if (p?.status === "progress" && p.total) { st.phase = `Downloading speech model… ${Math.round((p.loaded / p.total) * 100)}%`; st.progress = p.loaded / p.total; }
      else if (p?.status === "initiate" || p?.status === "download") st.phase = "Downloading speech model…";
      paintAll();
    };
    let res; try { res = await fetch(url, { mode: "cors" }); } catch { throw coded("network", "Couldn’t download the voice message. Check your connection."); }
    if (!res.ok) throw coded("network", "Couldn’t download the voice message (" + res.status + ").");
    const { samples } = await decodeTo16k(await res.arrayBuffer());
    st.phase = "Transcribing…"; paintAll();
    const text = String(await engine.transcribe(samples, { language, onProgress })).trim();
    if (!text) throw coded("empty", "No speech was recognised in this voice message.");
    return text;
  }).then((text) => { Object.assign(st, { status: "ok", text, lang: language || "", hidden: false, err: "" }); cacheSet(url, text, language || ""); })
    .catch((e) => { console.warn("Transcribe:", e); Object.assign(st, { status: "error", err: explain(e) }); })
    .finally(() => { inflight.delete(key); paintAll(); }));
  inflight.set(key, p); return p;
}
function explain(e) {
  if (e?.code === "engine") return /Failed to fetch|NetworkError|load/i.test(e.message || "") ? "The speech model couldn’t be downloaded. Check your connection and try again." : "The speech engine failed: " + (e.message || "unknown error").slice(0, 140);
  return e?.message || "Transcription failed. Please try again.";
}

/* ---------- consent + language ---------- */
function ask(force) {
  const lang = store.get("nc:trLang", "");
  const needConsent = !store.get("nc:trOk", false);
  if (!needConsent && !force && !store.get("nc:trAsk", false)) return Promise.resolve(lang);
  return new Promise((resolve) => {
    const o = document.createElement("div"); o.className = "nt-overlay";
    o.innerHTML = `<section class="nt-sheet" role="dialog" aria-modal="true" aria-label="Transcribe voice message"><b>Transcribe voice message</b>
      ${needConsent ? `<p class="nt-note">${icon("memory")}<span>Transcription runs <b>on your device</b>. The first time, NetChat downloads a small speech model (about 40 MB) from the Hugging Face CDN; after that it works from your browser’s cache. The audio is not sent to any server.</span></p>` : ""}
      <label class="nt-field"><span>Spoken language</span><select id="ntLang">${LANGS.map(([v, l]) => `<option value="${v}" ${v === lang ? "selected" : ""}>${l}</option>`).join("")}</select></label>
      <p class="nt-hint">Auto-detect works best for common languages. Igbo isn’t supported by the speech model.</p>
      <div class="nt-actions"><button type="button" class="nt-text" data-x>Cancel</button><button type="button" class="nt-go" data-go>Transcribe</button></div></section>`;
    document.body.appendChild(o); const done = (v) => { o.remove(); resolve(v); };
    $("[data-x]", o).onclick = () => done(null); o.addEventListener("pointerdown", (e) => { if (e.target === o) done(null); });
    $("[data-go]", o).onclick = () => { const v = $("#ntLang", o).value; store.set("nc:trOk", true); store.set("nc:trLang", v); done(v); };
    $("[data-go]", o).focus();
  });
}

/* ---------- DOM ---------- */
function keyFor(note) { const row = note.closest("[data-message-id]"); const idx = note.dataset.audioIndex || "0"; return row ? `${row.dataset.messageId}:${idx}` : null; }
function urlFor(note) { return $("audio", note)?.getAttribute("src") || ""; }
function wrapFor(note) {
  let w = note.nextElementSibling; if (w?.classList.contains("nt-wrap")) return w;
  w = document.createElement("div"); w.className = "nt-wrap"; note.insertAdjacentElement("afterend", w);
  w.addEventListener("click", (e) => onClick(e, note, w)); return w;
}
function paint(note) {
  const key = keyFor(note), url = urlFor(note); if (!key || !url) return;
  const w = wrapFor(note); const st = STATE.get(key) || { status: "idle" };
  if (st.status === "idle") { const c = cacheGet(url); if (c) { Object.assign(st, { status: "ok", text: c.text, lang: c.lang, hidden: true }); STATE.set(key, st); } }
  let html = "";
  if (st.status === "idle") html = `<button type="button" class="nt-btn" data-a="go">${icon("subtitles")}<span>Transcribe</span></button>`;
  else if (st.status === "loading") html = `<div class="nt-loading" role="status"><span class="nt-spin" aria-hidden="true"></span><span>${esc(st.phase || "Working…")}</span>${st.progress != null ? `<i class="nt-bar"><b style="width:${Math.round(st.progress * 100)}%"></b></i>` : ""}</div>`;
  else if (st.status === "error") html = `<div class="nt-err" role="alert">${icon("error")}<span>${esc(st.err)}</span></div><button type="button" class="nt-btn" data-a="go">${icon("refresh")}<span>Try again</span></button>`;
  else html = st.hidden ? `<button type="button" class="nt-btn" data-a="toggle">${icon("subtitles")}<span>Show transcript</span></button>` : `<div class="nt-text-box" lang="${esc(({ english: "en", yoruba: "yo", hausa: "ha", swahili: "sw", french: "fr", spanish: "es" })[st.lang] || "")}"><p></p></div><div class="nt-row"><button type="button" class="nt-btn" data-a="toggle">${icon("visibility_off")}<span>Hide transcript</span></button><button type="button" class="nt-btn" data-a="redo">${icon("refresh")}<span>Redo</span></button></div>`;
  if (w.dataset.h !== html + (st.text || "")) { w.innerHTML = html; w.dataset.h = html + (st.text || ""); if (st.status === "ok" && !st.hidden) $(".nt-text-box p", w).textContent = st.text; }
}
function paintAll() { $$("#chatMessagesBody .nx-voice-note").forEach(paint); }
async function onClick(e, note, w) {
  const a = e.target.closest("[data-a]")?.dataset.a; if (!a) return; e.stopPropagation();
  const key = keyFor(note), url = urlFor(note), st = STATE.get(key) || { status: "idle" }; STATE.set(key, st);
  if (a === "toggle") { st.hidden = !st.hidden; paint(note); return; }
  if (a === "go" || a === "redo") {
    if (inflight.has(key)) return;
    const lang = await ask(a === "redo" || st.status === "error"); if (lang === null) return;
    if (a === "redo") { const c = store.get("nc:transcripts", {}); delete c[cacheKey(url)]; store.set("nc:transcripts", c); }
    transcribe(key, url, lang);
  }
}
window.addEventListener("netchat:messages-rendered", paintAll);
window.addEventListener("netchat:chat-closed", () => { STATE.clear(); });

window.NetChatTranscribe = { decodeTo16k, setLanguagePrompt(on) { store.set("nc:trAsk", !!on); }, _test: { setEngine(e) { engine = e; }, STATE, paintAll } };
