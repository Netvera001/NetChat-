/* NetChat — QR codes. The QR contains ONLY a public link carrying the NetChat ID (NC + 11 digits). It is not a credential:
   scanning simply opens the same profile card as typing the ID in search, so contact requests, blocks, privacy and
   restrictions are enforced exactly as before (client checks + firestore.rules). */
import { drawQR } from "./netchat-qr-encoder.js";

const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const toast = (m) => { try { (window.netChatToast || console.log)(m); } catch { /* ignore */ } };
const ID_RE = /^NC[0-9]{11}$/;
const myData = () => window.netChatUserData || {};

export const linkFor = (id) => `${location.origin}${location.pathname}?nc=${encodeURIComponent(id)}`;
/** Accepts a raw NetChat ID or a NetChat profile link; returns a valid ID or "". Anything else (other sites, text) is rejected. */
export function parsePayload(text) {
  const t = String(text || "").trim();
  if (ID_RE.test(t.toUpperCase())) return t.toUpperCase();
  try {
    const u = new URL(t);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    const id = (u.searchParams.get("nc") || "").toUpperCase();
    return ID_RE.test(id) ? id : "";
  } catch { return ""; }
}
const LINK_RE = /^[A-Za-z0-9_-]{16,64}$/;
/** A device-link code (the QR shown under Settings › Linked devices › Link a device): the link itself or just its code. */
export function linkIdFrom(text) {
  const t = String(text || "").trim();
  try { const u = new URL(t); const v = u.searchParams.get("link"); if (v && LINK_RE.test(v)) return v; } catch { /* not a link */ }
  return LINK_RE.test(t) ? t : "";
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function overlay(title, cls) {
  const o = document.createElement("div"); o.className = `nq-overlay ${cls}`; o.setAttribute("role", "dialog"); o.setAttribute("aria-modal", "true"); o.setAttribute("aria-label", title);
  o.innerHTML = `<div class="nq-screen"><header class="nq-head"><button type="button" class="nq-back" data-close aria-label="Back">${icon("arrow_back")}</button><h2>${esc(title)}</h2><span class="nq-spacer"></span></header><div class="nq-body"></div></div>`;
  document.body.appendChild(o);
  return o;
}

/* ================= My QR Code ================= */
const roundRectPath = (g, x, y, w, h, r) => {
  g.beginPath();
  if (typeof g.roundRect === "function") { g.roundRect(x, y, w, h, r); return; }
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r); g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
};
async function cardCanvas(id, name, imgUrl) {
  const W = 720, H = 960, c = document.createElement("canvas"); c.width = W; c.height = H; const g = c.getContext("2d");
  const bg = g.createLinearGradient(0, 0, W, H); bg.addColorStop(0, "#0b0f17"); bg.addColorStop(1, "#1a1033"); g.fillStyle = bg; g.fillRect(0, 0, W, H);
  g.fillStyle = "#fff"; const r = 36, x = 60, y = 250, w = W - 120, h = w; roundRectPath(g, x, y, w, h, r); g.fill();
  const q = drawQR(document.createElement("canvas"), linkFor(id), 520); g.imageSmoothingEnabled = false; g.drawImage(q, x + (w - q.width) / 2, y + (h - q.height) / 2);
  g.textAlign = "center"; g.fillStyle = "#fff"; g.font = "700 44px -apple-system,Segoe UI,Roboto,sans-serif"; g.fillText(name.slice(0, 26), W / 2, 205);
  g.fillStyle = "#00f0ff"; g.font = "600 34px -apple-system,Segoe UI,Roboto,sans-serif"; g.fillText(id, W / 2, y + h + 70);
  g.fillStyle = "#94a3b8"; g.font = "500 26px -apple-system,Segoe UI,Roboto,sans-serif"; g.fillText("Scan with NetChat to connect", W / 2, y + h + 120);
  g.fillStyle = "#9d4edd"; g.font = "700 30px -apple-system,Segoe UI,Roboto,sans-serif"; g.fillText("NetChat", W / 2, H - 50);
  if (imgUrl) { // avatar is optional: cross-origin images that block canvas export are simply skipped
    try { const im = await new Promise((res, rej) => { const i = new Image(); i.crossOrigin = "anonymous"; i.onload = () => res(i); i.onerror = rej; i.src = imgUrl; setTimeout(rej, 4000); });
      g.save(); g.beginPath(); g.arc(W / 2, 100, 60, 0, Math.PI * 2); g.clip(); g.drawImage(im, W / 2 - 60, 40, 120, 120); g.restore(); } catch { /* skip avatar */ }
  }
  return c;
}
const toBlob = (c) => new Promise((res) => c.toBlob(res, "image/png"));
/** Saves the QR card image. Inside the Android app the WebView cannot download blob: files, so the app's native bridge is used. */
async function saveCardImage(id, name, img) {
  const canvas = await cardCanvas(id, name, img), fileName = `netchat-qr-${id}.png`;
  if (window.NetChatNative && typeof window.NetChatNative.saveImage === "function") {
    const ok = window.NetChatNative.saveImage(fileName, canvas.toDataURL("image/png").split(",")[1], "image/png");
    if (!ok) throw new Error("native save failed");
    return;
  }
  const blob = await toBlob(canvas); if (!blob) throw new Error("no blob");
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = fileName; a.rel = "noopener"; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

function openMyQR() {
  const d = myData(), id = d.netChatID;
  if ($(".nq-overlay.my")) return;
  const o = overlay("My QR Code", "my"), body = $(".nq-body", o);
  const close = () => o.remove();
  o.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) close(); });
  if (!window.netChatAuthUser) { body.innerHTML = `<div class="nq-state">${icon("lock")}<p>Sign in to see your QR code.</p></div>`; return; }
  if (!id || !ID_RE.test(id)) { body.innerHTML = `<div class="nq-state">${icon("hourglass_top")}<p>Your NetChat ID is still loading. Close this and try again in a moment.</p></div>`; return; }
  const name = d.userFullname || "NetChat User", img = /^https?:/.test(d.profileImage || "") ? d.profileImage : "";
  body.innerHTML = `<div class="nq-card">
      <div class="nq-ava">${img ? `<img src="${esc(img)}" alt="">` : icon("person")}</div>
      <h3>${esc(name)}</h3>
      <div class="nq-qrbox"><canvas id="nqCanvas" aria-label="Your NetChat QR code"></canvas></div>
      <button type="button" class="nq-id" data-copy aria-label="Copy NetChat ID">${esc(id)}${icon("content_copy")}</button>
      <p class="nq-sub">Anyone can scan this to open your profile and send a contact request. It never logs anyone in and doesn’t bypass your privacy settings.</p></div>
    <div class="nq-actions"><button type="button" class="nq-btn primary" data-share>${icon("share")}<span>Share</span></button><button type="button" class="nq-btn" data-save>${icon("download")}<span>Save</span></button><button type="button" class="nq-btn" data-copylink>${icon("link")}<span>Copy link</span></button></div>`;
  try { drawQR($("#nqCanvas", o), linkFor(id), 300); } catch (e) { body.innerHTML = `<div class="nq-state">${icon("error")}<p>The QR code could not be created.</p></div>`; console.warn(e); return; }
  body.addEventListener("click", async (e) => {
    if (e.target.closest("[data-copy]")) { try { await navigator.clipboard.writeText(id); toast("NetChat ID copied"); } catch { toast("Could not copy. Your ID is " + id); } }
    else if (e.target.closest("[data-copylink]")) { try { await navigator.clipboard.writeText(linkFor(id)); toast("Profile link copied"); } catch { toast("Could not copy. Your link is " + linkFor(id)); } }
    else if (e.target.closest("[data-save]")) {
      const b = e.target.closest("[data-save]"); b.disabled = true;
      try { await saveCardImage(id, name, img); toast("QR code saved"); }
      catch (err) { console.warn(err); toast(window.NetChatNative && typeof window.NetChatNative.saveImage !== "function" ? "Please update the NetChat app to save the QR image." : "Could not save the image on this device."); }
      b.disabled = false;
    } else if (e.target.closest("[data-share]")) {
      const b = e.target.closest("[data-share]"); b.disabled = true;
      try {
        const blob = await toBlob(await cardCanvas(id, name, img)), file = blob && new File([blob], `netchat-qr-${id}.png`, { type: "image/png" });
        if (file && navigator.canShare && navigator.canShare({ files: [file] })) await navigator.share({ files: [file], title: "My NetChat QR code", text: `Add me on NetChat: ${id}` });
        else if (navigator.share) await navigator.share({ title: "My NetChat profile", text: `Add me on NetChat: ${id}`, url: linkFor(id) });
        else { await navigator.clipboard.writeText(linkFor(id)); toast("Profile link copied"); }
      } catch (err) { if (!err || err.name !== "AbortError") { try { await navigator.clipboard.writeText(linkFor(id)); toast("Sharing isn’t available — profile link copied"); } catch { toast("Sharing isn’t available on this device."); } } }
      b.disabled = false;
    }
  });
}

/* ================= Scan QR Code ================= */
let jsQRp = null;
const loadScript = (src) => new Promise((res, rej) => { const s = document.createElement("script"); s.src = src; s.onload = () => (window.jsQR ? res(window.jsQR) : rej(new Error("jsQR missing"))); s.onerror = () => rej(new Error("jsQR failed to load")); document.head.appendChild(s); });
const loadJsQR = () => jsQRp || (jsQRp = (window.jsQR ? Promise.resolve(window.jsQR) : loadScript(new URL("jsQR.js?v=1", import.meta.url).href).catch(() => loadScript("https://cdnjs.cloudflare.com/ajax/libs/jsQR/1.4.0/jsQR.min.js"))).catch((e) => { jsQRp = null; throw e; }));

function openScan() {
  if ($(".nq-overlay.scan")) return;
  const o = overlay("Scan QR Code", "scan"), body = $(".nq-body", o);
  body.innerHTML = `<div class="nq-view" id="nqView"><video id="nqVideo" playsinline muted></video><div class="nq-frame" aria-hidden="true"><i></i><i></i><i></i><i></i></div><div class="nq-msg" id="nqMsg" role="status"></div></div>
    <div class="nq-manual"><p>Can’t scan? Type or paste a NetChat ID, a NetChat link or a device-link code, or choose a picture of a QR code.</p>
      <form id="nqForm" autocomplete="off"><input id="nqId" type="text" inputmode="text" placeholder="NetChat ID, link or code" maxlength="400" autocapitalize="none" spellcheck="false" aria-label="NetChat ID, link or code"><button type="submit" class="nq-btn primary">${icon("search")}<span>Find</span></button></form>
      <label class="nq-btn ghost nq-pic">${icon("image")}<span>Choose QR picture</span><input type="file" accept="image/*" id="nqPic" hidden></label></div>`;
  const video = $("#nqVideo", o), msg = $("#nqMsg", o), view = $("#nqView", o);
  let stream = null, raf = 0, alive = true, handling = false, detector = null, canvas = null, last = 0, misses = 0;
  const say = (t, err) => { msg.textContent = t; msg.classList.toggle("err", !!err); msg.hidden = !t; };
  const stop = () => { alive = false; cancelAnimationFrame(raf); try { stream?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ } stream = null; video.srcObject = null; };
  const close = () => { stop(); o.remove(); };
  o.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) close(); });

  async function handle(text) {
    if (handling) return; const id = parsePayload(text);
    if (!id) {
      const linkId = linkIdFrom(text);
      if (linkId) {   // a device-link code: continue in the "add this device" screen
        handling = true; say("Opening device link…");
        try { const core = await import("./netchat-devices-core.js"); stop(); o.remove(); core.openLinkClaimUI({ prefillId: linkId }); }
        catch (e) { console.warn(e); handling = false; say("Device linking isn’t available right now. Reload NetChat and try again.", true); }
        return;
      }
      say("That isn’t a NetChat QR code.", true); setTimeout(() => alive && say("Point the camera at a NetChat QR code"), 2200); return; }
    handling = true; say("Opening profile…");
    if (id === myData().netChatID) { handling = false; say("That’s your own QR code.", true); setTimeout(() => alive && say("Point the camera at a NetChat QR code"), 2200); return; }
    try {
      if (!window.netChatOpenProfileByID) throw new Error("not ready");
      stop(); o.remove();
      const found = await window.netChatOpenProfileByID(id);
      if (!found) toast("No NetChat user was found for that QR code.");
    } catch (e) { console.warn(e); toast("Could not open that profile. Check your connection and try again."); handling = false; if (!document.body.contains(o)) openScan(); }
  }

  async function decodeSource(src, thorough) {
    if (detector) {
      try { const r = await detector.detect(src); if (r[0]?.rawValue) return r[0].rawValue; }
      catch { detector = null; }                       // the built-in detector is broken on this device: use jsQR from now on
      if (detector && !thorough && ++misses % 2) return "";         // detector works but saw nothing: let jsQR double-check every other frame
    }
    let jq; try { jq = await loadJsQR(); } catch { return ""; }
    const w = src.videoWidth || src.naturalWidth || src.width, h = src.videoHeight || src.naturalHeight || src.height; if (!w || !h) return "";
    const sc = Math.min(1, 640 / Math.max(w, h)); canvas = canvas || document.createElement("canvas"); canvas.width = Math.round(w * sc); canvas.height = Math.round(h * sc);
    const g = canvas.getContext("2d", { willReadFrequently: true }); g.drawImage(src, 0, 0, canvas.width, canvas.height);
    const px = g.getImageData(0, 0, canvas.width, canvas.height); const r = jq(px.data, px.width, px.height, { inversionAttempts: "attemptBoth" }); return r ? r.data : "";
  }
  async function initDetector() {
    if ("BarcodeDetector" in window) {
      try {
        const fm = await BarcodeDetector.getSupportedFormats?.();
        if (!fm || fm.includes("qr_code")) { const d = new BarcodeDetector({ formats: ["qr_code"] }); const probe = document.createElement("canvas"); probe.width = probe.height = 32; await d.detect(probe); detector = d; }   // the probe throws when the browser's detector service is missing
      } catch { detector = null; }
    }
    try { await loadJsQR(); return true; } catch { return !!detector; }
  }
  async function loop(t) {
    if (!alive) return;
    if (t - last > 120 && video.readyState >= 2 && !handling) { last = t; const v = await decodeSource(video); if (v && alive) await handle(v); }
    raf = requestAnimationFrame(loop);
  }
  async function startCamera() {
    if (!navigator.mediaDevices?.getUserMedia) { view.classList.add("off"); say("Camera scanning isn’t available in this browser. Use the options below.", true); return; }
    say("Starting camera…");
    try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } }, audio: false }); }
    catch (e) { view.classList.add("off"); say(e && (e.name === "NotAllowedError" || e.name === "SecurityError") ? "Camera access was denied. Allow the camera in your browser settings, or use the options below." : e && e.name === "NotFoundError" ? "No camera was found. Use the options below." : "The camera could not be started. Use the options below.", true); return; }
    if (!alive) { stream.getTracks().forEach((t) => t.stop()); return; }
    video.srcObject = stream; try { await video.play(); } catch { /* autoplay quirks */ }
    if (!(await initDetector())) { say("QR decoding isn’t available right now. Enter the NetChat ID below instead.", true); return; }
    say("Point the camera at a NetChat QR code"); raf = requestAnimationFrame(loop);
  }
  $("#nqForm", o).addEventListener("submit", (e) => { e.preventDefault(); const v = $("#nqId", o).value; if (!parsePayload(v) && !linkIdFrom(v)) return say("Enter a NetChat ID (NC followed by 11 digits), a NetChat link or a device-link code.", true); handle(v); });
  $("#nqPic", o).addEventListener("change", async (e) => {
    const f = e.target.files?.[0]; e.target.value = ""; if (!f) return; say("Reading picture…");
    try {
      if (!detector && !(await initDetector())) return say("QR decoding isn’t available right now.", true);
      const bmp = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(f); });
      const v = await decodeSource(bmp, true); URL.revokeObjectURL(bmp.src);
      if (!v) return say("No QR code was found in that picture.", true); handle(v);
    } catch (err) { console.warn(err); say("That picture could not be read.", true); }
  });
  startCamera();
}

window.netChatOpenMyQR = openMyQR;
window.netChatOpenScanQR = openScan;

/* ================= profile links (?nc=NCxxxxxxxxxxx) ================= */
(async function deepLink() {
  try {
    const u = new URL(location.href), raw = u.searchParams.get("nc");
    if (raw) { sessionStorage.setItem("nx:pendingProfile", raw); u.searchParams.delete("nc"); history.replaceState(null, "", u.pathname + (u.search || "") + u.hash); }
  } catch { /* ignore */ }
  let id = ""; try { id = parsePayload(sessionStorage.getItem("nx:pendingProfile") || ""); } catch { /* ignore */ }
  if (!id) { try { sessionStorage.removeItem("nx:pendingProfile"); } catch { /* ignore */ } return; }
  for (let i = 0; i < 90; i++) {                            // wait (up to ~90 s) for sign-in
    if (window.netChatAuthUser && window.netChatOpenProfileByID && window.netChatUserData) break; await sleep(1000);
    if (i === 89) return;
  }
  try { sessionStorage.removeItem("nx:pendingProfile"); } catch { /* ignore */ }
  if (id === myData().netChatID) return toast("That’s your own profile link.");
  const found = await window.netChatOpenProfileByID(id).catch(() => false);
  if (!found) toast("No NetChat user was found for that link.");
})();
