/* NetChat — Linked Devices & Accounts screens (Feature 6).
 * Registers the "linkedDevices" feature renderer used by the existing feature-screen shell (Settings › Account,
 * and the chat-list menu). All security decisions are enforced by firestore.rules; see netchat-devices-core.js
 * for the protocol. Nothing on this screen is simulated: every row comes from Firestore or this device.
 */
import {
  doc, setDoc, updateDoc, deleteDoc, onSnapshot, query, collection, where, writeBatch, serverTimestamp, Timestamp
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
import { ref as rtRef, set as rtSet, remove as rtRemove, onValue } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js";
import { drawQR } from "./netchat-qr-encoder.js";
import {
  isLinkedMode, activeAccountKey, readAccounts, removeAccount, switchAccount, deviceInfo, deviceTypeIcon, deviceTypeLabel,
  newRequestId, linkUrlFor, confirmationCode, spaced, openLinkClaimUI, leaveThisDevice, parseLinkPayload, toast, describeLinkError
} from "./netchat-devices-core.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const me = () => window.netChatAuthUser?.uid;
const db = () => window.netChatDB;
const toMs = (v) => v?.toMillis ? v.toMillis() : v ? new Date(v).getTime() || 0 : 0;
const LINK_TTL_MS = 5 * 60 * 1000;

function ago(ms) {
  if (!ms) return "Never";
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return "Just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" });
}
const avatar = (url, cls = "") => `<span class="ncx-avatar ${cls}">${url && /^https?:/.test(url) ? `<img src="${esc(url)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">` : icon("person")}</span>`;
function sessionStatus(s) {
  if (s.status === "revoked") return { label: "Removed", tone: "bad" };
  const last = toMs(s.lastActive);
  return Date.now() - last < 15 * 60 * 1000 ? { label: "Connected", tone: "ok" } : { label: "Idle", tone: "warn" };
}
const pill = (t) => `<span class="ncx-pill ${t.tone}">${esc(t.label)}</span>`;
const row = (label, value) => `<div class="ncx-row"><span>${esc(label)}</span><b>${value}</b></div>`;

/* ---------------- new-device notice (one small listener for the whole app session) ---------------- */
let noticeStarted = false;
async function startNewDeviceNotice() {
  if (noticeStarted) return; noticeStarted = true;
  try { await window.netChatUserReady; } catch (_) {}
  if (!me() || !db()) return;
  let first = true;
  onSnapshot(query(collection(db(), "deviceSessions"), where("ownerUid", "==", me())), (snap) => {
    if (first) { first = false; return; }
    snap.docChanges().forEach((c) => {
      const s = c.doc.data();
      if (c.type === "added" && s.status === "active" && !c.doc.metadata.hasPendingWrites) toast(`New device linked: ${s.device?.name || "Unknown device"}. Not you? Open Linked Devices to remove it.`);
    });
  }, (e) => console.warn("device notice listener", e?.code));
}
startNewDeviceNotice();

/* ---------------- ?link= deep link (a phone camera scanned the QR code) ---------------- */
(async function pendingLink() {
  let id = "";
  try {
    const u = new URL(location.href), raw = u.searchParams.get("link");
    if (raw) { id = parseLinkPayload(raw); u.searchParams.delete("link"); history.replaceState(null, "", u.pathname + (u.search || "") + u.hash); }
    id = id || sessionStorage.getItem("nc:pendingLink") || "";
    if (id) sessionStorage.removeItem("nc:pendingLink");
  } catch (_) {}
  if (!id) return;
  try { await window.netChatUserReady; } catch (_) {}
  openLinkClaimUI({ prefillId: id });
})();

/* window.signOut (menu.js "Log out"): on a linked account this removes the account from this device instead. */
(function wrapSignOut() {
  const original = window.signOut;
  window.signOut = async function (...args) {
    if (isLinkedMode) { await leaveThisDevice(); return; }
    return original?.apply(this, args);
  };
})();

/* ---------------- the screen ---------------- */
window.netChatFeatureRenderers = window.netChatFeatureRenderers || {};
window.netChatFeatureRenderers.linkedDevices = async function renderDevices(body, h) {
  try { await window.netChatUserReady; } catch (_) {}
  if (!me() || !db()) throw new Error("Please sign in to use this feature.");
  let unsubs = [], sessions = [], sessionsReady = false, state = { view: "home", key: "", sid: "" }, linkCtl = null;
  const alive = () => body.isConnected;
  const stopAll = () => { unsubs.splice(0).forEach((u) => { try { u(); } catch (_) {} }); if (linkCtl) { linkCtl.stop(); linkCtl = null; } };
  const go = (view, extra = {}) => { stopAll(); state = { view, key: "", sid: "", ...extra }; draw(); body.scrollTop = 0; };
  const back = (to = "home") => `<button class="nc-btn secondary ncx-back" data-go="${to}">${icon("arrow_back")} Back</button>`;
  const confirm = (title, text, label) => new Promise((resolve) => {
    const w = document.createElement("div"); w.className = "nxc-confirm";
    w.innerHTML = `<div class="nxc-confirm-card" role="alertdialog" aria-modal="true"><h3>${esc(title)}</h3><p>${esc(text)}</p><div class="nxc-row"><button class="nc-btn secondary" data-no>Cancel</button><button class="nc-btn danger" data-yes>${esc(label)}</button></div></div>`;
    body.appendChild(w);
    w.addEventListener("click", (e) => { if (e.target.closest("[data-yes]")) { w.remove(); resolve(true); } else if (e.target === w || e.target.closest("[data-no]")) { w.remove(); resolve(false); } });
  });

  // Sessions of THIS account (the devices that can use it). One query, live.
  unsubs.push(onSnapshot(query(collection(db(), "deviceSessions"), where("ownerUid", "==", me())), (snap) => {
    sessions = snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => toMs(b.createdAt) - toMs(a.createdAt)); sessionsReady = true;
    if (alive() && (state.view === "home" || state.view === "device")) draw(true);
  }, (e) => { sessionsReady = true; console.warn("sessions", e?.code); }));
  // keep the shared listener list for the home screen only; stopAll() on navigation re-subscribes via draw()
  const keepSessionListener = unsubs[0]; unsubs = [];
  const prevStop = stopAll;
  const cleanupAll = () => { prevStop(); try { keepSessionListener(); } catch (_) {} };
  const watchGone = setInterval(() => { if (!alive()) { clearInterval(watchGone); cleanupAll(); } }, 2000);

  function accountsList() {
    // Only accounts that were LINKED to this device are listed. Your own primary login is not shown here,
    // except as a "switch back" entry while you are inside a linked account.
    const all = readAccounts();
    const list = all.filter((a) => a.kind === "linked");
    const d = window.netChatUserData || {};
    const act = list.find((a) => a.key === activeAccountKey);
    if (act) { act.name = d.userFullname || act.name; act.netChatID = d.netChatID || act.netChatID; act.photo = /^https?:/.test(d.profileImage || "") ? d.profileImage : act.photo; }
    if (isLinkedMode) { const primary = all.find((a) => a.key === "primary"); if (primary) list.unshift({ ...primary, isOwn: true }); }
    return list;
  }

  function subscribeProfiles(list) {
    list.forEach((a) => {
      if (!a.uid || a.key === activeAccountKey) { if (a.key === activeAccountKey) paintStatus(a.key, "online-self"); return; }
      unsubs.push(onSnapshot(doc(db(), "user", a.uid), (s) => {
        if (!alive() || !s.exists()) return; const p = s.data();
        body.querySelectorAll(`[data-acct="${CSS.escape(a.key)}"]`).forEach((el) => {
          const n = el.querySelector("[data-n]"); if (n && p.userFullname) n.textContent = p.userFullname;
          const id = el.querySelector("[data-id]"); if (id && p.netChatID) id.textContent = p.netChatID;
          const av = el.querySelector(".ncx-avatar"); if (av && /^https?:/.test(p.profileImage || "")) av.innerHTML = `<img src="${esc(p.profileImage)}" alt="" referrerpolicy="no-referrer" onerror="this.remove()">`;
        });
      }, () => {}));
      unsubs.push(onValue(rtRef(window.netChatRealtimeDB, `presence/${a.uid}`), (s) => paintStatus(a.key, s.val()?.online === true ? "online" : s.exists() ? "offline" : "unknown"), () => paintStatus(a.key, "unknown")));
    });
  }
  function paintStatus(key, st) {
    body.querySelectorAll(`[data-acct="${CSS.escape(key)}"] [data-presence]`).forEach((el) => {
      const map = { "online-self": ["Active on this device", "ok"], online: ["Online", "ok"], offline: ["Offline", "mute"], unknown: ["Status unavailable", "mute"] };
      const [t, tone] = map[st] || map.unknown; el.className = `ncx-presence ${tone}`; el.innerHTML = `<i></i>${esc(t)}`;
    });
  }

  function draw(soft = false) {
    if (!alive()) return;
    if (state.view === "home") return drawHome(soft);
    if (state.view === "account") return drawAccount();
    if (state.view === "device") return drawDevice();
    if (state.view === "link") return drawLink();
  }

  /* ---- home ---- */
  function drawHome(soft) {
    if (soft) { unsubs.filter((u) => u !== keepSessionListener).forEach((u) => { try { u(); } catch (_) {} }); unsubs = []; }
    const list = accountsList(), dev = deviceInfo();
    const active = sessions.filter((s) => s.status === "active");
    body.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("devices")}</div><div><h3>Linked devices & accounts</h3><p>${isLinkedMode ? "This device is linked to an account by its owner." : "Use your account on more devices, and keep several accounts on this one."}</p></div></div>
      <section class="ncx-section"><div class="ncx-section-head"><h4>Linked accounts on this device</h4><span class="ncx-count">${list.filter((a) => !a.isOwn).length}</span></div>
        ${list.length ? `<div class="nc-list ncx-list">${list.map((a) => `<button class="nc-list-card ncx-card ${a.key === activeAccountKey ? "is-active" : ""}" data-acct="${esc(a.key)}" data-open-account="${esc(a.key)}">
          ${avatar(a.photo)}<div class="nc-list-copy"><b data-n>${esc(a.name || "NetChat user")}</b><p data-id>${esc(a.netChatID || "")}</p><span data-presence class="ncx-presence mute"><i></i>Checking…</span></div>
          <div class="ncx-card-end">${a.key === activeAccountKey ? `<span class="ncx-pill ok">Current</span>` : a.isOwn ? `<span class="ncx-pill">My account</span>` : ""}${icon("chevron_right")}</div></button>`).join("")}</div>`
        : `<div class="nc-empty">${icon("manage_accounts")}<h3>No linked accounts yet</h3><p>Accounts you link to this device will appear here. Your own account is not listed.</p></div>`}
        <div class="ncx-actions"><button class="nc-btn" data-add>${icon("qr_code_scanner")} Add an account</button></div>
        <p class="ncx-hint">Each linked account keeps its own chats, contacts, notifications and settings on this device. Adding an account needs the owner’s approval.</p></section>
      ${isLinkedMode ? `<section class="ncx-section"><div class="ncx-notice">${icon("verified_user")}<p><b>Linked device.</b> The account owner manages which devices have access. You can remove this account from this device at any time from its details.</p></div></section>` : `
      <section class="ncx-section"><div class="ncx-section-head"><h4>Devices that can use your account</h4><span class="ncx-count">${active.length}</span></div>
        ${!sessionsReady ? `<div class="nc-loading">${icon("progress_activity")} Loading devices…</div>` : sessions.length ? `<div class="nc-list ncx-list">
          <div class="nc-list-card ncx-card static">${avatar("", "dev")}<div class="nc-list-copy"><b>This device</b><p>${esc(dev.name)}</p><span class="ncx-presence ok"><i></i>Your primary login</span></div></div>
          ${sessions.map((s) => `<button class="nc-list-card ncx-card" data-open-device="${esc(s.id)}"><span class="ncx-avatar dev">${icon(deviceTypeIcon(s.device?.type))}</span><div class="nc-list-copy"><b>${esc(s.device?.name || "Linked device")}</b><p>${esc(deviceTypeLabel(s.device?.type))} · Last active ${esc(ago(toMs(s.lastActive)))}</p></div><div class="ncx-card-end">${pill(sessionStatus(s))}${icon("chevron_right")}</div></button>`).join("")}</div>`
          : `<div class="nc-empty">${icon("devices_off")}<h3>No other devices yet</h3><p>Link a phone or computer and it will appear here, with the option to remove it at any time.</p></div>`}
        <div class="ncx-actions"><button class="nc-btn" data-link>${icon("qr_code_2")} Link a device</button></div></section>`}`;
    subscribeProfiles(list);
  }

  /* ---- account on this device ---- */
  function drawAccount() {
    const a = accountsList().find((x) => x.key === state.key); if (!a) return go("home");
    const cur = a.key === activeAccountKey, linked = a.kind === "linked";
    body.innerHTML = `<div class="ncx-toolbar">${back()}</div>
      <div class="ncx-profile">${avatar(a.photo, "xl")}<h3>${esc(a.name || "NetChat user")}</h3><p>${esc(a.netChatID || "")}</p><span data-presence class="ncx-presence mute"><i></i>Checking…</span></div>
      <section class="ncx-section"><div class="ncx-card-plain">
        ${row("Connection", cur ? pill({ label: "Connected", tone: "ok" }) : pill({ label: linked ? "Linked" : "Signed in", tone: "mute" }))}
        ${row("Access type", linked ? "Linked device (owner-approved)" : "Primary login")}
        ${row("Device name", esc(a.deviceName || deviceInfo().name))}
        ${row("Device type", esc(deviceTypeLabel(a.deviceType || deviceInfo().type)))}
        ${row("Last active", cur ? "Now" : esc(ago(a.lastUsed || a.addedAt)))}
        ${linked ? row("Linked on", esc(a.addedAt ? new Date(a.addedAt).toLocaleString() : "—")) : ""}</div></section>
      <section class="ncx-section"><h4 class="ncx-sub">Security</h4><div class="ncx-notice">${icon("lock")}<p>${linked ? "This device signs in with its own private identity. No password or login token for this account is stored here, and the owner can remove this device at any moment." : "This is the main login on this device. Its password is never shared with linked devices."}</p></div></section>
      <div class="ncx-actions col">${cur ? "" : `<button class="nc-btn" data-switch="${esc(a.key)}">${icon("swap_horiz")} Switch to this account</button>`}
        ${linked ? `<button class="nc-btn danger" data-remove="${esc(a.key)}">${icon("link_off")} ${cur ? "Unlink this device" : "Remove from this device"}</button>` : ""}</div>`;
    subscribeProfiles([a]);
  }

  /* ---- a device that can use MY account ---- */
  function drawDevice() {
    const s = sessions.find((x) => x.id === state.sid); if (!s) return go("home");
    const st = sessionStatus(s), unfamiliar = Date.now() - toMs(s.createdAt) < 24 * 3600 * 1000;
    body.innerHTML = `<div class="ncx-toolbar">${back()}</div>
      <div class="ncx-profile"><span class="ncx-avatar dev xl">${icon(deviceTypeIcon(s.device?.type))}</span><h3>${esc(s.device?.name || "Linked device")}</h3><p>${esc(deviceTypeLabel(s.device?.type))} · ${esc(s.device?.platform || "")}</p>${pill(st)}</div>
      <section class="ncx-section"><div class="ncx-card-plain">
        ${row("Connection", pill(st))}${row("Last active", esc(ago(toMs(s.lastActive))))}
        ${row("Linked on", esc(toMs(s.createdAt) ? new Date(toMs(s.createdAt)).toLocaleString() : "—"))}
        ${s.status === "revoked" ? row("Removed", esc(toMs(s.revokedAt) ? new Date(toMs(s.revokedAt)).toLocaleString() : "—") + (s.revokedBy === "device" ? " (by that device)" : "")) : ""}</div></section>
      <section class="ncx-section"><h4 class="ncx-sub">Security</h4><div class="ncx-notice ${s.status === "active" && unfamiliar ? "warn" : ""}">${icon(s.status === "active" && unfamiliar ? "warning" : "lock")}<p>${s.status === "active" ? `This device has full access to your account while it is connected. ${unfamiliar ? "It was linked in the last 24 hours — if you do not recognise it, remove it now and change your password." : "If you do not recognise it, remove it and change your password."}` : "This device can no longer open your account."}</p></div></section>
      <div class="ncx-actions col">${isLinkedMode ? "" : s.status === "active" ? `<button class="nc-btn danger" data-revoke="${esc(s.id)}">${icon("link_off")} Remove this device</button>` : `<button class="nc-btn secondary" data-forget="${esc(s.id)}">${icon("delete")} Delete this record</button>`}</div>`;
  }

  /* ---- Link a device (QR) ---- */
  async function drawLink() {
    if (isLinkedMode) return go("home");
    const d = window.netChatUserData || {};
    body.innerHTML = `<div class="ncx-toolbar">${back()}</div><div class="nc-loading">${icon("progress_activity")} Creating a secure one-time code…</div>`;
    const id = newRequestId(), expires = Date.now() + LINK_TTL_MS, ref = doc(db(), "deviceLinkRequests", id);
    let finished = false, timer = null, unsub = null;
    const cancelReq = async () => { if (finished) return; finished = true; clearInterval(timer); try { unsub?.(); } catch (_) {} try { await updateDoc(ref, { status: "cancelled", decidedAt: serverTimestamp() }); } catch (_) {} setTimeout(() => deleteDoc(ref).catch(() => {}), 1500); };
    linkCtl = { stop: () => { cancelReq(); } };
    try {
      await setDoc(ref, { ownerUid: me(), ownerName: String(d.userFullname || "NetChat user").slice(0, 100), ownerNetChatID: String(d.netChatID || "").slice(0, 24), ownerPhoto: /^https?:/.test(d.profileImage || "") && d.profileImage.length < 600 ? d.profileImage : "", status: "open", createdAt: serverTimestamp(), expiresAt: Timestamp.fromMillis(expires) });
    } catch (e) {
      console.warn("link create", e);
      body.innerHTML = `<div class="ncx-toolbar">${back()}</div><div class="nc-error">${icon("error")}<h3>Couldn’t create a link code</h3><p>${esc(e?.code === "permission-denied" ? "The database rejected the request. Make sure the latest firestore.rules are published and your device clock is correct." : describeLinkError(e))}</p><button class="nc-btn" data-link>Try again</button></div>`;
      finished = true; linkCtl = null; return;
    }
    if (!alive() || state.view !== "link") { cancelReq(); return; }
    const url = linkUrlFor(id);
    body.innerHTML = `<div class="ncx-toolbar">${back()}</div>
      <div class="ncx-qr-card"><h3>Scan to link a device</h3><p>On the other device open NetChat, then <b>Add an account</b> (or scan with its camera).</p>
        <div class="ncx-qr"><canvas id="ncxQR" width="240" height="240" aria-label="Device link QR code"></canvas></div>
        <p class="ncx-timer" id="ncxTimer" role="timer"></p>
        <details class="ncx-manual"><summary>Can’t scan? Copy the link</summary><input readonly value="${esc(url)}" aria-label="Link" onclick="this.select()"><button class="nc-btn secondary" data-copy>${icon("content_copy")} Copy link</button></details></div>
      <div id="ncxClaim"></div>
      <div class="ncx-notice">${icon("shield_lock")}<p>This code works once and expires in 5 minutes. It contains no password and no login token. Whoever scans it still needs <b>your approval</b> on this screen.</p></div>`;
    try { drawQR(body.querySelector("#ncxQR"), url, 240); } catch (e) { console.warn("QR draw failed", e); body.querySelector(".ncx-qr").innerHTML = `<p class="ncx-hint">The QR image could not be drawn. Use the link below.</p>`; body.querySelector(".ncx-manual").open = true; }
    body.querySelector("[data-copy]")?.addEventListener("click", async () => { try { await navigator.clipboard.writeText(url); toast("Link copied"); } catch (_) { body.querySelector(".ncx-manual input").select(); toast("Select and copy the link"); } });
    const timerEl = body.querySelector("#ncxTimer"), claim = body.querySelector("#ncxClaim");
    const tick = () => { const s = Math.max(0, Math.round((expires - Date.now()) / 1000)); timerEl.textContent = s ? `Expires in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : "This code has expired."; if (!s && !finished) { cancelReq(); body.querySelector(".ncx-qr-card").insertAdjacentHTML("beforeend", `<button class="nc-btn" data-link>${icon("refresh")} Create a new code</button>`); body.querySelector(".ncx-qr").classList.add("dead"); } };
    tick(); timer = setInterval(() => { if (!alive()) return clearInterval(timer); tick(); }, 1000);
    unsub = onSnapshot(ref, async (snap) => {
      const r = snap.data(); if (!r || finished) return;
      if (r.status === "claimed") {
        const code = await confirmationCode(id, r.claimedBy), dv = r.device || {};
        claim.innerHTML = `<div class="ncx-claim"><h4>${icon("devices")} A device wants access</h4><div class="ncx-card-plain">${row("Device", esc(dv.name || "Unknown"))}${row("Type", esc(deviceTypeLabel(dv.type)))}${row("Platform", esc(dv.platform || "—"))}</div>
          <p class="ncx-hint">Confirm this code is the same on the other screen:</p><div class="ncx-code">${spaced(code)}</div>
          <p class="ncx-hint warn">Only approve if you are linking this device yourself. It will have full access to your messages and contacts.</p>
          <div class="ncx-actions"><button class="nc-btn" data-approve>${icon("check")} Approve</button><button class="nc-btn secondary" data-deny>Deny</button></div></div>`;
        body.querySelector(".ncx-qr-card")?.classList.add("hidden");
        claim.querySelector("[data-approve]").onclick = async (ev) => {
          const btn = ev.currentTarget; btn.disabled = true;
          try {
            const batch = writeBatch(db());
            batch.set(doc(db(), "deviceSessions", r.claimedBy), { ownerUid: me(), status: "active", requestId: id, device: { name: dv.name, type: dv.type, platform: dv.platform || "" }, createdAt: serverTimestamp(), lastActive: serverTimestamp() });
            batch.update(ref, { status: "approved", decidedAt: serverTimestamp() });
            await batch.commit(); finished = true; clearInterval(timer); unsub?.();
            rtSet(rtRef(window.netChatRealtimeDB, `linkedSessions/${r.claimedBy}`), { owner: me(), at: Date.now() }).catch((e) => console.warn("RTDB mirror (presence for the new device) not written:", e?.code));
            setTimeout(() => deleteDoc(ref).catch(() => {}), 4000);
            linkCtl = null; toast(`${dv.name || "Device"} linked`);
            go("home");
          } catch (e) { console.warn("approve failed", e); btn.disabled = false; toast(e?.code === "permission-denied" ? "Approval was rejected — the code may have expired." : describeLinkError(e)); }
        };
        claim.querySelector("[data-deny]").onclick = async () => { finished = true; clearInterval(timer); unsub?.(); try { await updateDoc(ref, { status: "denied", decidedAt: serverTimestamp() }); } catch (_) {} setTimeout(() => deleteDoc(ref).catch(() => {}), 1500); linkCtl = null; toast("Request denied"); go("home"); };
      }
    }, (e) => { console.warn("link listener", e?.code); });
  }

  /* ---- events ---- */
  body.onclick = async (e) => {
    const t = e.target.closest("button"); if (!t) return;
    if (t.dataset.go) return go(t.dataset.go);
    if (t.hasAttribute("data-link")) return go("link");
    if (t.hasAttribute("data-add")) return openLinkClaimUI({ onLinked: () => { if (alive()) draw(); } });
    if (t.dataset.openAccount) return go("account", { key: t.dataset.openAccount });
    if (t.dataset.openDevice) return go("device", { sid: t.dataset.openDevice });
    if (t.dataset.switch) return switchAccount(t.dataset.switch);
    if (t.dataset.remove) {
      const key = t.dataset.remove, a = readAccounts().find((x) => x.key === key);
      if (!(await confirm(key === activeAccountKey ? "Unlink this device?" : "Remove this account from the device?", `${a?.name || "This account"} will be removed from this device and its access here ends. The account and its messages are not deleted.`, "Remove"))) return;
      t.disabled = true;
      if (key === activeAccountKey) { await leaveThisDevice(); return; }
      try {
        // Another linked account on this device: end its server-side session too, using its own sign-in.
        const { getApps } = await import("https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js");
        const { getAuth, signOut } = await import("https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js");
        const { getFirestore } = await import("https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js");
        const capp = getApps().find((x) => x.name === "nc-" + key);
        if (capp) { const cu = getAuth(capp).currentUser; if (cu) { await updateDoc(doc(getFirestore(capp), "deviceSessions", cu.uid), { status: "revoked", revokedAt: serverTimestamp(), revokedBy: "device" }).catch(() => {}); await signOut(getAuth(capp)).catch(() => {}); } }
      } catch (_) {}
      removeAccount(key); toast("Account removed from this device"); go("home"); return;
    }
    if (t.dataset.revoke) {
      const s = sessions.find((x) => x.id === t.dataset.revoke); if (!s) return;
      if (!(await confirm("Remove this device?", `${s.device?.name || "This device"} will lose access to your account immediately, even if it is offline right now. Your other devices stay connected and no messages are deleted.`, "Remove device"))) return;
      t.disabled = true;
      const [fs, rt] = await Promise.allSettled([
        updateDoc(doc(db(), "deviceSessions", s.id), { status: "revoked", revokedAt: serverTimestamp(), revokedBy: "owner" }),
        rtRemove(rtRef(window.netChatRealtimeDB, `linkedSessions/${s.id}`))
      ]);
      if (fs.status === "rejected") { t.disabled = false; console.warn(fs.reason); return toast("Could not remove the device. Check your connection and try again."); }
      if (rt.status === "rejected") console.warn("RTDB mirror not removed (presence access may linger until it is):", rt.reason?.code);
      toast("Device removed"); go("home"); return;
    }
    if (t.dataset.forget) { try { await deleteDoc(doc(db(), "deviceSessions", t.dataset.forget)); toast("Record deleted"); go("home"); } catch (_) { toast("Could not delete the record"); } }
  };
  draw();
};
