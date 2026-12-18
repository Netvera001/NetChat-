/* NetChat — Linked devices: shared core (Feature 6).
 *
 * Used by script.js (to boot a linked session), auth.js (add an account from the sign-in page) and
 * netchat-devices.js (the Settings screens).
 *
 * HOW LINKING WORKS (Firebase Spark plan, no Cloud Functions, no custom auth tokens):
 *   1. The OWNER's device creates deviceLinkRequests/{id}. The id is a random 128-bit value and is the only
 *      thing inside the QR code. No password, no Firebase token, no account data is ever in a QR code.
 *   2. The NEW device scans it, signs in with Firebase *anonymous* auth (its own private identity), reads the
 *      request (owner name / ID shown for confirmation) and claims it once.
 *   3. The owner sees the claim (device name, type and a 6-digit confirmation code that both screens show) and
 *      must press Approve. Approval creates deviceSessions/{newDeviceUid} {ownerUid, status:"active"}.
 *   4. firestore.rules treat an anonymous user with an ACTIVE session as the owner (see actor() there).
 *      Revoking = status "revoked": every later request from that device is rejected by the database itself.
 *
 * Every account on a device runs in its own named Firebase app, so sessions never mix. Switching accounts
 * swaps this device's per-account local data and reloads the page.
 */
import { firebaseConfig, activeAccountKey, isLinkedMode, app, auth } from "./firebase-core.js";
import { initializeApp, getApps, deleteApp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js";
import { getAuth, signInAnonymously, signOut } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";
import {
  getFirestore, doc, getDoc, getDocFromServer, updateDoc, onSnapshot, serverTimestamp
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

export { activeAccountKey, isLinkedMode };

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
export const REQUEST_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;

export function toast(message) {
  try { if (window.netChatToast) return window.netChatToast(message); } catch (_) {}
  try { window.NXSuite?.toast?.(message); } catch (_) {}
  let el = document.getElementById("ncdToast");
  if (!el) { el = document.createElement("div"); el.id = "ncdToast"; el.className = "ncd-toast"; el.setAttribute("role", "status"); document.body.appendChild(el); }
  el.textContent = message; el.classList.add("show");
  clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.remove("show"), 3200);
}

/* ------------------------------------------------------------------ device description */
export function deviceInfo() {
  const ua = navigator.userAgent || "";
  const platform = /Android/.test(ua) ? "Android" : /iPhone|iPad|iPod/.test(ua) ? "iOS" : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /CrOS/.test(ua) ? "ChromeOS" : /Linux/.test(ua) ? "Linux" : "Unknown OS";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /SamsungBrowser\//.test(ua) ? "Samsung Internet" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const tablet = /iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua));
  const phone = /iPhone|iPod|Android.*Mobile|Mobile/.test(ua);
  const type = tablet ? "tablet" : phone ? "phone" : /Windows|Mac OS X|Linux|CrOS/.test(ua) ? "desktop" : "other";
  return { name: `${browser} on ${platform}`.slice(0, 60), type, platform: platform.slice(0, 80) };
}
export const deviceTypeIcon = (t) => t === "phone" ? "smartphone" : t === "tablet" ? "tablet_mac" : t === "desktop" ? "computer" : "devices";
export const deviceTypeLabel = (t) => ({ phone: "Phone", tablet: "Tablet", desktop: "Computer" }[t] || "Device");

/* ------------------------------------------------------------------ accounts on THIS device */
const RESERVED = (k) => k === "nc:accounts" || k === "nc:activeAccount" || k.startsWith("nc:snap:");
const isAppKey = (k) => /^(nx:|nc:|netchat:)/.test(k) && !RESERVED(k);
const LS = {
  get(k) { try { return localStorage.getItem(k); } catch (_) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); return true; } catch (_) { return false; } },
  del(k) { try { localStorage.removeItem(k); } catch (_) {} }
};
export function readAccounts() {
  try { const v = JSON.parse(LS.get("nc:accounts") || "[]"); return Array.isArray(v) ? v.filter((a) => a && typeof a.key === "string") : []; } catch (_) { return []; }
}
function writeAccounts(list) { LS.set("nc:accounts", JSON.stringify(list.slice(0, 40))); }
export function upsertAccount(entry) {
  const list = readAccounts(); const i = list.findIndex((a) => a.key === entry.key);
  if (i >= 0) list[i] = { ...list[i], ...entry }; else list.push(entry);
  writeAccounts(list); return entry;
}
export function removeAccount(key) { writeAccounts(readAccounts().filter((a) => a.key !== key)); LS.del("nc:snap:" + key); }
export const getActiveKey = () => activeAccountKey;

/** Remember who the primary (e-mail) login is, so it can be shown and switched back to from a linked account. */
export function rememberPrimary(uid, profile = {}) {
  if (!uid || isLinkedMode) return;
  upsertAccount({
    key: "primary", kind: "primary", uid, name: profile.userFullname || profile.name || "", netChatID: profile.netChatID || "",
    photo: /^https?:/.test(profile.profileImage || "") ? profile.profileImage : "", lastUsed: Date.now()
  });
}

function stashCurrentLocalData(forKey) {
  const snap = {};
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && isAppKey(k)) snap[k] = localStorage.getItem(k); }
  LS.set("nc:snap:" + forKey, JSON.stringify(snap));
  Object.keys(snap).forEach((k) => LS.del(k));
}
function restoreLocalData(forKey) {
  let snap = {}; try { snap = JSON.parse(LS.get("nc:snap:" + forKey) || "{}"); } catch (_) {}
  Object.entries(snap).forEach(([k, v]) => { if (isAppKey(k) && typeof v === "string") LS.set(k, v); });
  LS.del("nc:snap:" + forKey);
}
/**
 * Make `targetKey` the active account and reload. This device's cached local data (preferences, chat-list
 * cache, mute flags…) is stored per account and swapped, so nothing from one account is shown in another.
 */
export function switchAccount(targetKey, { discardCurrent = false, to = "index.html" } = {}) {
  const current = activeAccountKey;
  if (targetKey !== current || discardCurrent) {
    if (discardCurrent) { for (let i = localStorage.length - 1; i >= 0; i--) { const k = localStorage.key(i); if (k && isAppKey(k)) LS.del(k); } }
    else stashCurrentLocalData(current);
    restoreLocalData(targetKey);
  }
  LS.set("nc:activeAccount", targetKey);
  try { sessionStorage.removeItem("netchat_was_signed_in"); } catch (_) {}
  location.replace(new URL(to, location.href).href.split("#")[0]);
}
// Another tab changed the account: reload this one so two accounts can never be mixed on screen.
window.addEventListener("storage", (e) => { if (e.key === "nc:activeAccount" && (e.newValue || "primary") !== activeAccountKey && !/\/auth\.html$/i.test(location.pathname)) location.reload(); });

/* ------------------------------------------------------------------ link payloads */
export function linkUrlFor(requestId) {
  const u = new URL("auth.html", location.href); u.search = ""; u.hash = ""; u.searchParams.set("link", requestId); return u.href;
}
/** Accepts the QR link, or just the code. Anything else (other sites, text) is rejected. */
export function parseLinkPayload(text) {
  const t = String(text || "").trim();
  if (REQUEST_ID_RE.test(t)) return t;
  try {
    const u = new URL(t); if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    const id = u.searchParams.get("link") || ""; return REQUEST_ID_RE.test(id) ? id : "";
  } catch (_) { return ""; }
}
export function newRequestId() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
/** 6 digits derived from (request id, device uid). BOTH screens show it; the owner compares before approving. */
export async function confirmationCode(requestId, deviceUid) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(requestId + ":" + deviceUid));
  return String(new DataView(buf).getUint32(0) % 1000000).padStart(6, "0");
}
export const spaced = (c) => `${c.slice(0, 3)} ${c.slice(3)}`;

export function describeLinkError(e) {
  const code = e?.code || "";
  if (code === "auth/operation-not-allowed" || code === "auth/admin-restricted-operation")
    return "Device linking needs Anonymous sign-in to be switched on in Firebase (Authentication → Sign-in method → Anonymous). The NetChat administrator must enable it once.";
  if (code === "auth/network-request-failed" || code === "unavailable" || navigator.onLine === false) return "No internet connection. Check your connection and try again.";
  if (code === "permission-denied") return "This QR code is no longer valid. It may have expired, been used already, or been cancelled.";
  if (code === "auth/too-many-requests") return "Too many attempts. Please wait a few minutes and try again.";
  return e?.message ? `Something went wrong: ${e.message}` : "Something went wrong. Please try again.";
}

/* ------------------------------------------------------------------ QR scanner (camera + picture + paste) */
let jsQRp = null;
const loadScript = (src) => new Promise((res, rej) => {
  const el = document.createElement("script"); el.src = src;
  el.onload = () => (window.jsQR ? res(window.jsQR) : rej(new Error("jsQR missing"))); el.onerror = () => rej(new Error("jsQR failed to load"));
  document.head.appendChild(el);
});
const loadJsQR = () => jsQRp || (jsQRp = (window.jsQR ? Promise.resolve(window.jsQR) : loadScript(new URL("jsQR.js?v=1", import.meta.url).href).catch(() => loadScript("https://cdnjs.cloudflare.com/ajax/libs/jsQR/1.4.0/jsQR.min.js"))).catch((e) => { jsQRp = null; throw e; }));

/** Starts the camera inside `view`. Returns { stop, decodeFile }. onValue(text) may be called many times. */
export function createScanner(view, video, say, onValue) {
  let stream = null, raf = 0, alive = true, detector = null, canvas = null, last = 0, busy = false, misses = 0;
  const stop = () => { alive = false; cancelAnimationFrame(raf); try { stream?.getTracks().forEach((t) => t.stop()); } catch (_) {} stream = null; video.srcObject = null; };
  async function initDetector() {
    if ("BarcodeDetector" in window) {
      try {
        const f = await BarcodeDetector.getSupportedFormats?.();
        if (!f || f.includes("qr_code")) { const d = new BarcodeDetector({ formats: ["qr_code"] }); const probe = document.createElement("canvas"); probe.width = probe.height = 32; await d.detect(probe); detector = d; }   // the probe throws when the browser's detector service is missing
      } catch (_) { detector = null; }
    }
    try { await loadJsQR(); return true; } catch (_) { return !!detector; }
  }
  async function decode(src, thorough) {
    if (detector) {
      try { const r = await detector.detect(src); if (r[0]?.rawValue) return r[0].rawValue; }
      catch (_) { detector = null; }                   // built-in detector is broken on this device: use jsQR from now on
      if (detector && !thorough && ++misses % 2) return "";   // detector works but saw nothing: let jsQR double-check every other frame
    }
    let jq; try { jq = await loadJsQR(); } catch (_) { return ""; }
    const w = src.videoWidth || src.naturalWidth || src.width, h = src.videoHeight || src.naturalHeight || src.height; if (!w || !h) return "";
    const sc = Math.min(1, 640 / Math.max(w, h)); canvas = canvas || document.createElement("canvas");
    canvas.width = Math.round(w * sc); canvas.height = Math.round(h * sc);
    const g = canvas.getContext("2d", { willReadFrequently: true }); g.drawImage(src, 0, 0, canvas.width, canvas.height);
    const px = g.getImageData(0, 0, canvas.width, canvas.height);
    const r = jq(px.data, px.width, px.height, { inversionAttempts: "attemptBoth" }); return r ? r.data : "";
  }
  async function loop(t) {
    if (!alive) return;
    if (t - last > 140 && video.readyState >= 2 && !busy) {
      last = t; busy = true;
      try { const v = await decode(video); if (v && alive) await onValue(v); } finally { busy = false; }
    }
    raf = requestAnimationFrame(loop);
  }
  async function start() {
    if (!navigator.mediaDevices?.getUserMedia) { view.classList.add("off"); say("Camera scanning isn’t available in this browser. Paste the link or code below instead.", true); return; }
    say("Starting camera…");
    try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 } }, audio: false }); }
    catch (e) {
      view.classList.add("off");
      say(e && (e.name === "NotAllowedError" || e.name === "SecurityError") ? "Camera access was denied. Allow the camera in your browser settings, or paste the link or code below." : "No usable camera was found. Paste the link or code below instead.", true); return;
    }
    if (!alive) { stream.getTracks().forEach((t) => t.stop()); return; }
    video.srcObject = stream; try { await video.play(); } catch (_) {}
    if (!(await initDetector())) { say("QR decoding isn’t available right now. Paste the link or code below instead.", true); return; }
    say("Point the camera at the QR code on the other device"); raf = requestAnimationFrame(loop);
  }
  async function decodeFile(file) {
    if (!detector && !(await initDetector())) throw new Error("QR decoding isn’t available right now.");
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = URL.createObjectURL(file); });
    const v = await decode(img, true); URL.revokeObjectURL(img.src); return v;
  }
  start();
  return { stop, decodeFile };
}

const profileIdFrom = (text) => {
  const t = String(text || "").trim();
  if (/^NC[0-9]{11}$/i.test(t)) return t.toUpperCase();
  try { const id = (new URL(t).searchParams.get("nc") || "").toUpperCase(); return /^NC[0-9]{11}$/.test(id) ? id : ""; } catch (_) { return ""; }
};

/* ------------------------------------------------------------------ the "scan and link this device" flow */
let claimOpen = false;
/**
 * Opens the full-screen flow on the NEW device: scan → review the account → request → show the confirmation
 * code → wait for the owner's approval → account added to this device.
 * opts.prefillId: link id from a ?link= URL.  opts.onLinked(entry): called after success.
 */
export function openLinkClaimUI(opts = {}) {
  if (claimOpen) return; claimOpen = true;
  const o = document.createElement("div");
  o.className = "ncd-overlay"; o.setAttribute("role", "dialog"); o.setAttribute("aria-modal", "true"); o.setAttribute("aria-label", "Add an account to this device");
  o.innerHTML = `<div class="ncd-sheet"><header class="ncd-head"><button type="button" class="ncd-icon-btn" data-close aria-label="Close">${icon("close")}</button><h2>Add account to this device</h2><span class="ncd-head-spacer"></span></header><div class="ncd-body" id="ncdClaimBody"></div></div>`;
  document.body.appendChild(o);
  const body = o.querySelector("#ncdClaimBody");
  let scanner = null, unsub = null, timer = null, capp = null, requestId = "", closed = false, doneEntry = null, handing = false;

  const cleanupFlow = async (dropApp) => {
    try { scanner?.stop(); } catch (_) {} scanner = null;
    try { unsub?.(); } catch (_) {} unsub = null; clearInterval(timer); timer = null;
    if (dropApp && capp) { try { await signOut(getAuth(capp)); } catch (_) {} try { await deleteApp(capp); } catch (_) {} capp = null; }
  };
  const close = async () => { if (closed) return; closed = true; await cleanupFlow(!doneEntry); o.remove(); claimOpen = false; };
  o.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) close(); });
  document.addEventListener("keydown", function onKey(e) { if (closed) return document.removeEventListener("keydown", onKey); if (e.key === "Escape") close(); });

  const stateView = (ic, title, text, extra = "", tone = "") => { body.innerHTML = `<div class="ncd-state ${tone}">${icon(ic)}<h3>${esc(title)}</h3><p>${esc(text)}</p>${extra}</div>`; };
  const spinner = (title, text) => { body.innerHTML = `<div class="ncd-state"><div class="ncd-spin" aria-hidden="true"></div><h3>${esc(title)}</h3><p>${esc(text)}</p></div>`; };
  const showError = (message, retry = true) => {
    stateView("error", "Couldn’t link this device", message, `<div class="ncd-actions">${retry ? `<button class="ncd-btn primary" data-retry>Try again</button>` : ""}<button class="ncd-btn ghost" data-close>Close</button></div>`, "err");
    body.querySelector("[data-retry]")?.addEventListener("click", async () => { await cleanupFlow(true); viewScan(); });
  };

  function viewScan() {
    body.innerHTML = `<p class="ncd-lead">On the device that owns the account, open <b>Settings › Account › Linked Devices › Link a Device</b>, then scan the QR code it shows.</p>
      <div class="ncd-scan" id="ncdScan"><video id="ncdVideo" playsinline muted></video><div class="ncd-frame" aria-hidden="true"><i></i><i></i><i></i><i></i></div><div class="ncd-scan-msg" id="ncdScanMsg" role="status"></div></div>
      <form class="ncd-manual" id="ncdManual" autocomplete="off"><label for="ncdCode">Can’t scan? Paste the link or code</label>
        <div class="ncd-manual-row"><input id="ncdCode" type="text" inputmode="text" placeholder="Link or code from the other device" maxlength="400" spellcheck="false" autocapitalize="off"><button class="ncd-btn primary" type="submit">Continue</button></div>
        <label class="ncd-btn ghost ncd-pic">${icon("image")}<span>Choose a picture of the QR code</span><input type="file" accept="image/*" id="ncdPic" hidden></label></form>`;
    const view = body.querySelector("#ncdScan"), video = body.querySelector("#ncdVideo"), msg = body.querySelector("#ncdScanMsg");
    const say = (t, err) => { msg.textContent = t; msg.classList.toggle("err", !!err); msg.hidden = !t; };
    const take = async (text) => {
      if (handing) return; const id = parseLinkPayload(text);
      if (!id) {
        const pid = profileIdFrom(text);
        if (pid && window.netChatOpenProfileByID) { handing = true; await close(); window.netChatOpenProfileByID(pid).catch(() => toast("Could not open that profile.")); return; }   // a contact (profile) QR code: open that profile instead
        say(pid ? "That is a profile QR code. To add a contact, use Scan QR Code in NetChat’s menu." : "That isn’t a NetChat device-link code.", true); setTimeout(() => !closed && say("Point the camera at the QR code on the other device"), 2400); return; }
      handing = true; try { scanner?.stop(); } catch (_) {} await review(id); handing = false;
    };
    scanner = createScanner(view, video, say, take);
    body.querySelector("#ncdManual").addEventListener("submit", (e) => { e.preventDefault(); const v = body.querySelector("#ncdCode").value; if (!parseLinkPayload(v) && !profileIdFrom(v)) return say("That isn’t a valid link or code.", true); take(v); });
    body.querySelector("#ncdPic").addEventListener("change", async (e) => {
      const f = e.target.files?.[0]; e.target.value = ""; if (!f) return; say("Reading picture…");
      try { const v = await scanner.decodeFile(f); if (!v) return say("No QR code was found in that picture.", true); take(v); } catch (_) { say("That picture could not be read.", true); }
    });
  }

  async function review(id) {
    requestId = id; spinner("Checking the code…", "Connecting securely to NetChat.");
    try {
      const appName = "nc-d_" + id;
      capp = getApps().find((a) => a.name === appName) || initializeApp(firebaseConfig, appName);
      const cauth = getAuth(capp);
      if (!cauth.currentUser) await signInAnonymously(cauth);
      const cdb = getFirestore(capp), ref = doc(cdb, "deviceLinkRequests", id);
      const snap = await getDoc(ref);
      if (closed) return;
      if (!snap.exists()) return showError("This QR code is not valid, or it was already used.");
      const r = snap.data(), exp = r.expiresAt?.toMillis?.() || 0;
      if (r.status !== "open") return showError(r.status === "claimed" ? "This QR code was already scanned. Ask the owner to create a new one." : "This QR code is no longer active. Ask the owner to create a new one.");
      if (!exp || exp <= Date.now()) return showError("This QR code has expired. Ask the owner to create a new one.");
      const dupe = readAccounts().find((a) => a.uid && a.uid === r.ownerUid && (a.kind === "linked" || a.kind === "primary"));
      if (dupe) return showError(`${r.ownerName || "This account"} is already on this device.`, false);
      const dev = deviceInfo();
      body.innerHTML = `<div class="ncd-owner"><div class="ncd-avatar xl">${r.ownerPhoto && /^https?:/.test(r.ownerPhoto) ? `<img src="${esc(r.ownerPhoto)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : icon("person")}</div>
          <h3>${esc(r.ownerName || "NetChat user")}</h3><p class="ncd-id">${esc(r.ownerNetChatID || "")}</p></div>
        <div class="ncd-warn">${icon("shield_lock")}<p><b>This gives this device full access to ${esc(r.ownerName || "this")} account</b> — messages, contacts and media. Only continue if the account owner is with you or asked you to do this. The owner can remove this device at any time.</p></div>
        <label class="ncd-field"><span>Name this device</span><input id="ncdDevName" maxlength="60" value="${esc(dev.name)}"></label>
        <p class="ncd-note" id="ncdExp"></p><p class="ncd-msg" id="ncdMsg" role="alert" hidden></p>
        <div class="ncd-actions"><button class="ncd-btn primary" id="ncdRequest">${icon("link")}Request access</button><button class="ncd-btn ghost" data-close>Cancel</button></div>`;
      const expEl = body.querySelector("#ncdExp"), tick = () => { const s = Math.max(0, Math.round((exp - Date.now()) / 1000)); expEl.textContent = s ? `This code expires in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "This code has expired."; if (!s) body.querySelector("#ncdRequest").disabled = true; };
      tick(); clearInterval(timer); timer = setInterval(tick, 1000);
      body.querySelector("#ncdRequest").onclick = async (ev) => {
        const btn = ev.currentTarget, msg = body.querySelector("#ncdMsg"); btn.disabled = true; msg.hidden = true;
        const name = (body.querySelector("#ncdDevName").value || dev.name).trim().slice(0, 60) || dev.name;
        try {
          await updateDoc(ref, { status: "claimed", claimedBy: cauth.currentUser.uid, claimedAt: serverTimestamp(), device: { name, type: dev.type, platform: dev.platform } });
          clearInterval(timer); await waitForApproval(r, ref, cdb, cauth.currentUser.uid, name, dev);
        } catch (e) { console.warn("claim failed", e); msg.textContent = describeLinkError(e); msg.hidden = false; btn.disabled = false; }
      };
    } catch (e) { console.warn("review failed", e); if (!closed) showError(describeLinkError(e)); }
  }

  async function waitForApproval(r, ref, cdb, deviceUid, deviceName, dev) {
    const code = await confirmationCode(requestId, deviceUid), exp = r.expiresAt?.toMillis?.() || Date.now() + 300000;
    body.innerHTML = `<div class="ncd-state"><div class="ncd-pulse" aria-hidden="true">${icon("verified_user")}</div><h3>Waiting for approval</h3>
      <p>Ask <b>${esc(r.ownerName || "the account owner")}</b> to approve this device. They will see this code — make sure it matches:</p>
      <div class="ncd-code" aria-label="Confirmation code">${spaced(code)}</div><p class="ncd-note" id="ncdWait"></p>
      <div class="ncd-actions"><button class="ncd-btn ghost" id="ncdCancelWait">Cancel request</button></div></div>`;
    const wait = body.querySelector("#ncdWait"), tick = () => { const s = Math.max(0, Math.round((exp - Date.now()) / 1000)); wait.textContent = s ? `Request expires in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "This request has expired."; if (!s && !doneEntry) { unsub?.(); showError("The request expired before it was approved. Ask the owner for a new QR code."); } };
    tick(); clearInterval(timer); timer = setInterval(tick, 1000);
    body.querySelector("#ncdCancelWait").onclick = () => close();
    unsub = onSnapshot(ref, async (snap) => {
      const d = snap.data(); if (!d || doneEntry) return;
      if (d.status === "approved") {
        try {
          unsub?.(); unsub = null; clearInterval(timer);
          const s = await getDocFromServer(doc(cdb, "deviceSessions", deviceUid));
          if (!s.exists() || s.data().status !== "active") throw new Error("The approval could not be verified.");
          doneEntry = upsertAccount({ key: "d_" + requestId, kind: "linked", uid: s.data().ownerUid, deviceUid, name: r.ownerName || "", netChatID: r.ownerNetChatID || "", photo: r.ownerPhoto || "", deviceName, deviceType: dev.type, addedAt: Date.now() });
          viewDone(doneEntry);
        } catch (e) { console.warn(e); showError(describeLinkError(e)); }
      } else if (d.status === "denied" || d.status === "cancelled") { unsub?.(); clearInterval(timer); showError(d.status === "denied" ? "The account owner declined this request." : "The account owner cancelled this request.", false); }
    }, (e) => { console.warn(e); if (!doneEntry) showError(describeLinkError(e)); });
  }

  function viewDone(entry) {
    stateView("check_circle", "Device linked", `${entry.name || "The account"} was added to this device. It keeps its own chats, contacts and settings — nothing is shared with other accounts here.`,
      `<div class="ncd-actions"><button class="ncd-btn primary" id="ncdSwitchNow">${icon("swap_horiz")}Open ${esc(entry.name || "account")}</button><button class="ncd-btn ghost" id="ncdStay">Stay here</button></div>`, "ok");
    body.querySelector("#ncdSwitchNow").onclick = () => { try { opts.onLinked?.(entry, true); } catch (_) {} switchAccount(entry.key); };
    body.querySelector("#ncdStay").onclick = async () => { try { opts.onLinked?.(entry, false); } catch (_) {} await close(); };
  }

  if (opts.prefillId && REQUEST_ID_RE.test(opts.prefillId)) review(opts.prefillId); else viewScan();
}

/* ------------------------------------------------------------------ BOOTING A LINKED SESSION (called by script.js) */
let locked = false;
function lockScreen(name, reason, onContinue) {
  document.getElementById("ncdLock")?.remove();
  const el = document.createElement("div"); el.id = "ncdLock"; el.className = "ncd-lock"; el.setAttribute("role", "alertdialog"); el.setAttribute("aria-modal", "true");
  el.innerHTML = `<div class="ncd-lock-card">${icon("phonelink_erase")}<h2>${esc(reason.title)}</h2><p>${esc(reason.text.replace("{name}", name || "this account"))}</p><button class="ncd-btn primary" id="ncdLockOk">Continue</button></div>`;
  document.body.appendChild(el); document.documentElement.style.overflow = "hidden";
  el.querySelector("#ncdLockOk").onclick = onContinue;
}
/** Drop this linked account from the device and fall back to the primary login (or the sign-in page). */
export async function abandonLinkedAccount({ keepMessage = "" } = {}) {
  const key = activeAccountKey;
  try { await signOut(auth); } catch (_) {}
  removeAccount(key);
  const hasPrimary = readAccounts().some((a) => a.key === "primary");
  switchAccount("primary", { discardCurrent: true, to: hasPrimary ? "index.html" : "auth.html" + (keepMessage ? "?" + keepMessage : "") });
}
function lockOut(reasonKey, name) {
  if (locked) return; locked = true;
  const reasons = {
    revoked: { title: "This device was removed", text: "The owner of {name} removed this device. It can no longer open the account. Your other accounts are not affected." },
    left: { title: "Device unlinked", text: "This device no longer has access to {name}." },
    invalid: { title: "Access is no longer valid", text: "This device’s access to {name} could not be verified, so it was closed for safety." }
  };
  lockScreen(name, reasons[reasonKey] || reasons.invalid, () => abandonLinkedAccount({ keepMessage: "session=expired" }));
}

/**
 * Verifies the active linked session against the database and starts the watchers.
 * Returns { ok: true, user, info } with a user object shaped like a Firebase user whose uid is the OWNER's uid
 * (so the rest of NetChat works unchanged), or { ok: false } after showing the right screen.
 */
export async function bootLinkedSession(anonUser) {
  const db = getFirestore(app);
  const entry = readAccounts().find((a) => a.key === activeAccountKey) || {};
  const sessionRef = doc(db, "deviceSessions", anonUser.uid);
  let session;
  try { session = await getDocFromServer(sessionRef); }
  catch (e) {
    if (e?.code === "permission-denied") { lockOut("invalid", entry.name); return { ok: false }; }
    if (e?.code === "unavailable" || navigator.onLine === false) { alert("NetChat requires an internet connection."); return { ok: false, offline: true }; }
    console.warn("linked session check failed", e); lockOut("invalid", entry.name); return { ok: false };
  }
  if (!session.exists()) { lockOut("revoked", entry.name); return { ok: false }; }
  const s = session.data();
  if (s.status !== "active") { lockOut("revoked", entry.name); return { ok: false }; }

  // Live watcher: the moment the owner revokes this device, lock it out (also fires on reconnect after being offline).
  onSnapshot(sessionRef, (snap) => {
    if (!snap.exists() || snap.data().status !== "active") lockOut("revoked", entry.name);
  }, (e) => { if (e?.code === "permission-denied") lockOut("revoked", entry.name); });
  const beat = () => { if (!locked && !document.hidden) updateDoc(sessionRef, { lastActive: serverTimestamp() }).catch((e) => { if (e?.code === "permission-denied") lockOut("revoked", entry.name); }); };
  beat(); setInterval(beat, 10 * 60 * 1000);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || locked) return;
    getDocFromServer(sessionRef).then((x) => { if (!x.exists() || x.data().status !== "active") lockOut("revoked", entry.name); else beat(); }).catch((e) => { if (e?.code === "permission-denied") lockOut("revoked", entry.name); });
  });

  const user = {
    uid: s.ownerUid, displayName: entry.name || "", email: "", emailVerified: true, isAnonymous: false, isLinkedDevice: true,
    photoURL: entry.photo || "", providerData: [], deviceUid: anonUser.uid,
    getIdToken: (force) => anonUser.getIdToken(force), getIdTokenResult: (force) => anonUser.getIdTokenResult(force), reload: async () => {}
  };
  const info = { key: activeAccountKey, ownerUid: s.ownerUid, deviceUid: anonUser.uid, deviceName: s.device?.name || entry.deviceName || "", deviceType: s.device?.type || "other", linkedAt: s.createdAt?.toMillis?.() || entry.addedAt || 0 };
  document.documentElement.dataset.linkedDevice = "1";
  return { ok: true, user, info };
}

/** A linked device gives up its own access ("Remove this account from this device"). */
export async function leaveThisDevice() {
  if (!isLinkedMode) return false;
  const uid = auth.currentUser?.uid;
  try { if (uid) await updateDoc(doc(getFirestore(app), "deviceSessions", uid), { status: "revoked", revokedAt: serverTimestamp(), revokedBy: "device" }); }
  catch (e) { console.warn("leave: session not updated", e?.code); }
  locked = true;
  await abandonLinkedAccount();
  return true;
}
