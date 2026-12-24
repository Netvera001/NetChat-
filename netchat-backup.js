/* NetChat — Chat Backup & Restore screen (Feature 9). Crypto / planning lives in netchat-backup-core.js (unit-tested).
 *
 * Destination: the user's own Firestore sub-collection  user/{uid}/backups/{id}  (+ /chunks/{n}).
 * Why Firestore and not Cloudinary: Cloudinary delivery URLs are public by design and its upload preset is unsigned,
 * so it cannot hold private, owner-only data. Firestore + rules gives owner-only access on the free plan. Everything
 * is AES-GCM encrypted in the browser first, so Firestore only ever stores ciphertext.
 * Media files are NOT copied (they stay on Cloudinary): the backup keeps their references (URL, type, size, name).
 */
import {
  doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, collection, query, where, orderBy, limit, startAfter, serverTimestamp, Timestamp, writeBatch
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
import * as C from "./netchat-backup-core.js";
import { activeAccountKey, deviceInfo } from "./netchat-devices-core.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const me = () => window.netChatAuthUser?.uid;
const db = () => window.netChatDB;
const toMs = (v) => v?.toMillis ? v.toMillis() : v ? new Date(v).getTime() || 0 : 0;
const fmt = (b) => !b ? "0 B" : b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(2)} MB`;
const toast = (m) => window.netChatToast?.(m);
const when = (ms) => ms ? new Date(ms).toLocaleString([], { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—";
const LS = { get: (k) => { try { return localStorage.getItem(k); } catch (_) { return null; } }, set: (k, v) => { try { localStorage.setItem(k, v); } catch (_) {} }, del: (k) => { try { localStorage.removeItem(k); } catch (_) {} } };
const FREQ = { off: ["Manual only", 0], daily: ["Daily", 864e5], weekly: ["Weekly", 6048e5], monthly: ["Monthly", 2592e6] };
const KEEP = 5;

/* ---------- on-device key store (non-extractable CryptoKey in IndexedDB; only for automatic backups) ---------- */
function kdb() {
  return new Promise((res, rej) => { const r = indexedDB.open("netchat-backup-keys", 1); r.onupgradeneeded = () => r.result.createObjectStore("keys"); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
}
const kget = async (id) => { try { const d = await kdb(); return await new Promise((res) => { const q = d.transaction("keys").objectStore("keys").get(id); q.onsuccess = () => res(q.result || null); q.onerror = () => res(null); }); } catch (_) { return null; } };
const kset = async (id, v) => { const d = await kdb(); return new Promise((res, rej) => { const t = d.transaction("keys", "readwrite"); t.objectStore("keys").put(v, id); t.oncomplete = res; t.onerror = () => rej(t.error); }); };
const kdel = async (id) => { try { const d = await kdb(); await new Promise((res) => { const t = d.transaction("keys", "readwrite"); t.objectStore("keys").delete(id); t.oncomplete = res; t.onerror = res; }); } catch (_) {} };
const keyId = () => `${me()}`;

/* ---------- collecting the data ---------- */
async function collectPayload(onProgress, signal) {
  const uid = me(), d = window.netChatUserData || {};
  const cs = await getDocs(query(collection(db(), "chats"), where("participants", "array-contains", uid)));
  const chats = [], peopleIds = new Set(); let i = 0;
  for (const c of cs.docs) {
    if (signal?.aborted) throw new C.BackupError("aborted", "Backup cancelled.");
    const cd = c.data(); i++; onProgress?.({ phase: "Reading conversations", p: i / cs.size });
    if (cd.groupDeleted) continue;
    const messages = []; let last = null;
    for (;;) {
      const q = last ? query(collection(db(), "chats", c.id, "messages"), orderBy("timestamp", "asc"), startAfter(last), limit(500)) : query(collection(db(), "chats", c.id, "messages"), orderBy("timestamp", "asc"), limit(500));
      const snap = await getDocs(q);
      snap.docs.forEach((m) => {
        const md = m.data();
        if ((md.hiddenFor || []).includes(uid)) return;                           // you deleted it for yourself: stays gone
        if (md.expiresAt && toMs(md.expiresAt) && toMs(md.expiresAt) <= Date.now()) return;   // expired disappearing message
        messages.push(C.pickMessage(m.id, md)); if (md.senderId) peopleIds.add(md.senderId);
      });
      if (snap.size < 500) break; last = snap.docs[snap.docs.length - 1];
      onProgress?.({ phase: `Reading “${cd.groupName || "conversation"}”`, p: i / cs.size });
    }
    (cd.participants || []).forEach((p) => peopleIds.add(p));
    chats.push({ id: c.id, meta: C.pickChat(cd), messages: C.sortMessages(messages) });
  }
  const people = {};
  await Promise.all([...peopleIds].slice(0, 300).map(async (p) => { try { const s = await getDoc(doc(db(), "user", p)); if (s.exists()) { const u = s.data(); people[p] = { name: u.userFullname || "", netChatID: u.netChatID || "", photo: /^https?:/.test(u.profileImage || "") ? u.profileImage : "" }; } } catch (_) {} }));
  let contacts = [], archived = [];
  try { contacts = (await getDocs(collection(db(), "user", uid, "contacts"))).docs.map((x) => ({ id: x.id, ...C.toPlain(x.data()) })); } catch (_) {}
  try { archived = (await getDocs(collection(db(), "user", uid, "archivedChats"))).docs.map((x) => x.id); } catch (_) {}
  return { format: "netchat-backup", version: C.BACKUP_SCHEMA, createdAt: Date.now(), app: "NetChat", account: { uid, netChatID: d.netChatID || "", name: d.userFullname || "" }, people, contacts, archived, chats };
}

/* ---------- running a backup ---------- */
let running = false;
export async function runBackup({ key, salt, iterations, keyCheck, trigger = "manual", onProgress, signal }) {
  if (running) throw new C.BackupError("busy", "A backup is already running.");
  running = true; const uid = me(); let ref = null;
  try {
    if (!navigator.onLine) throw new C.BackupError("offline", "You are offline. Connect to the internet and try again.");
    const payload = await collectPayload(onProgress, signal);
    const stats = C.summarise(payload);
    ref = doc(collection(db(), "user", uid, "backups"));
    await setDoc(ref, { status: "uploading", createdAt: serverTimestamp(), schema: C.BACKUP_SCHEMA, kdf: "PBKDF2-SHA256", salt: C.b64(salt), iterations, keyCheck, chunkCount: 0, trigger, device: deviceInfo().name });
    onProgress?.({ phase: "Encrypting", p: 0 });
    const enc = await C.encryptPayload(payload, key, ref.id, (p) => onProgress?.({ phase: "Encrypting", p }));
    for (const ch of enc.chunks) {
      if (signal?.aborted) throw new C.BackupError("aborted", "Backup cancelled.");
      await setDoc(doc(ref, "chunks", String(ch.i).padStart(4, "0")), ch);
      onProgress?.({ phase: "Uploading encrypted backup", p: (ch.i + 1) / enc.chunks.length });
    }
    await updateDoc(ref, { status: "complete", completedAt: serverTimestamp(), chunkCount: enc.chunks.length, chunkHashes: enc.hashes, stats: { ...stats, bytes: enc.storedBytes, plainBytes: enc.plainBytes, compression: enc.compression, encryption: "AES-256-GCM", media: "references" } });
    LS.set("nc:backupLastOk", String(Date.now())); LS.del("nc:backupError"); LS.del("nc:backupNextTry");
    pruneOld(uid).catch(() => {});
    return { id: ref.id, stats };
  } catch (e) {
    const msg = e instanceof C.BackupError ? e.message : e?.code === "permission-denied" ? "The database refused the backup. Make sure the latest firestore.rules are published." : navigator.onLine === false ? "You went offline during the backup." : (e?.message || "The backup failed.");
    LS.set("nc:backupError", JSON.stringify({ at: Date.now(), message: msg, trigger }));
    if (ref) { try { await updateDoc(ref, { status: "failed", completedAt: serverTimestamp(), error: msg.slice(0, 300) }); } catch (_) {} cleanupChunks(ref).catch(() => {}); }
    if (!(e instanceof C.BackupError)) console.warn("backup failed", e);
    throw e instanceof C.BackupError ? e : new C.BackupError(e?.code || "failed", msg);
  } finally { running = false; }
}
async function cleanupChunks(ref) { const s = await getDocs(collection(ref, "chunks")); await Promise.all(s.docs.map((d) => deleteDoc(d.ref).catch(() => {}))); }
async function deleteBackup(id) { const ref = doc(db(), "user", me(), "backups", id); await cleanupChunks(ref); await deleteDoc(ref); }
async function pruneOld(uid) {
  const s = await getDocs(query(collection(db(), "user", uid, "backups"), orderBy("createdAt", "desc"), limit(30)));
  const done = s.docs.filter((d) => d.data().status === "complete"), extra = done.slice(KEEP);
  for (const d of extra) await deleteBackup(d.id);
  for (const d of s.docs.filter((x) => x.data().status !== "complete" && Date.now() - toMs(x.data().createdAt) > 36e5)) await deleteBackup(d.id).catch(() => {});
}
async function listBackups() {
  const s = await getDocs(query(collection(db(), "user", me(), "backups"), orderBy("createdAt", "desc"), limit(15)));
  return s.docs.map((d) => ({ id: d.id, ...d.data() }));
}

/* ---------- automatic backups (honest: only while NetChat is open) ---------- */
const schedule = () => { try { return JSON.parse(LS.get("nc:backupSchedule") || "{}"); } catch (_) { return {}; } };
async function autoDue() {
  const s = schedule(); if (!s.freq || s.freq === "off" || !FREQ[s.freq]) return false;
  if (running || document.hidden || !navigator.onLine || !me()) return false;
  const last = Number(LS.get("nc:backupLastOk") || 0), next = Number(LS.get("nc:backupNextTry") || 0);
  return Date.now() - last >= FREQ[s.freq][1] && Date.now() >= next;
}
let autoTimer = null;
async function maybeAutoBackup() {
  try {
    if (!(await autoDue())) return;
    const stored = await kget(keyId()); if (!stored?.key) { LS.set("nc:backupError", JSON.stringify({ at: Date.now(), message: "Automatic backup is on but this device has no saved key. Open Chat Backup and turn it on again.", trigger: "auto" })); return; }
    if (typeof navigator.locks?.request === "function") { await navigator.locks.request(`nc-backup-${me()}`, { ifAvailable: true }, async (lock) => { if (lock) await runBackup({ ...stored, trigger: "auto" }); }); }
    else { const lk = Number(LS.get("nc:backupLock") || 0); if (Date.now() - lk < 6e5) return; LS.set("nc:backupLock", String(Date.now())); try { await runBackup({ ...stored, trigger: "auto" }); } finally { LS.del("nc:backupLock"); } }
  } catch (e) { LS.set("nc:backupNextTry", String(Date.now() + 36e5)); console.warn("automatic backup did not complete:", e?.message); }
}
function startAuto() {
  if (autoTimer) return; autoTimer = setInterval(maybeAutoBackup, 30 * 60 * 1000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) maybeAutoBackup(); });
  window.addEventListener("online", () => maybeAutoBackup());
  setTimeout(maybeAutoBackup, 20000);
}
(async () => { try { await window.netChatUserReady; } catch (_) {} if (me()) startAuto(); })();

/* ---------- the screen ---------- */
window.netChatFeatureRenderers = window.netChatFeatureRenderers || {};
window.netChatFeatureRenderers.chatBackup = async function renderBackup(body, h) {
  try { await window.netChatUserReady; } catch (_) {}
  if (!me() || !db()) throw new Error("Please sign in to use this feature.");
  const alive = () => body.isConnected;
  let st = { view: "home", list: [], sel: null, payload: null, plan: null, chatSel: new Set(), viewChat: "", viewPage: 1 }, ctl = null;
  const back = (to = "home", label = "Back") => `<div class="ncx-toolbar"><button class="nc-btn secondary" data-view="${to}">${icon("arrow_back")} ${label}</button></div>`;
  const prog = (el, { phase, p }) => { if (!el) return; el.querySelector("[data-phase]").textContent = phase; el.querySelector("i").style.width = `${Math.round((p || 0) * 100)}%`; };
  const progressBox = (title) => `<div class="ncb-progress" role="status"><b>${esc(title)}</b><span data-phase>Starting…</span><div class="ncx-meter"><i style="width:0"></i></div><button class="nc-btn secondary" data-act="cancel">Cancel</button></div>`;
  const passField = (id, label, hint = "") => `<label class="ncx-field"><span>${label}</span><input id="${id}" type="password" autocomplete="off" minlength="8" placeholder="At least 8 characters">${hint ? `<small>${hint}</small>` : ""}</label>`;
  const confirm = (title, text, label, danger = true) => new Promise((resolve) => {
    const w = document.createElement("div"); w.className = "nxc-confirm";
    w.innerHTML = `<div class="nxc-confirm-card" role="alertdialog" aria-modal="true"><h3>${esc(title)}</h3><p>${text}</p><div class="nxc-row"><button class="nc-btn secondary" data-no>Cancel</button><button class="nc-btn ${danger ? "danger" : ""}" data-yes>${esc(label)}</button></div></div>`;
    body.appendChild(w); w.addEventListener("click", (e) => { if (e.target.closest("[data-yes]")) { w.remove(); resolve(true); } else if (e.target === w || e.target.closest("[data-no]")) { w.remove(); resolve(false); } });
  });
  const nameOf = (c, people) => c.meta.groupName || c.meta.name || (() => { const o = (c.meta.participants || []).find((u) => u !== me()); return people?.[o]?.name || "Conversation"; })();

  async function home(note = "") {
    body.innerHTML = `<div class="nc-loading">${icon("progress_activity")} Loading your backups…</div>`;
    try { st.list = await listBackups(); } catch (e) { return body.innerHTML = `<div class="nc-error">${icon("cloud_off")}<h3>Couldn’t load backups</h3><p>${esc(e?.code === "permission-denied" ? "The database rejected the request. Make sure the latest firestore.rules are published." : navigator.onLine === false ? "You are offline." : e?.message || "")}</p><button class="nc-btn" data-view="home">Try again</button></div>`; }
    if (!alive()) return;
    const ok = st.list.filter((b) => b.status === "complete"), last = ok[0], failed = st.list.find((b) => b.status === "failed" && toMs(b.createdAt) >= (last ? toMs(last.createdAt) : 0));
    let localErr = null; try { localErr = JSON.parse(LS.get("nc:backupError") || "null"); } catch (_) {}
    const err = localErr && (!last || localErr.at > toMs(last.completedAt || last.createdAt)) ? localErr : failed ? { at: toMs(failed.completedAt || failed.createdAt), message: failed.error || "The backup did not finish." } : null;
    const s = schedule(), freq = s.freq || "off", stored = await kget(keyId());
    const nextAt = freq !== "off" && FREQ[freq] ? (Number(LS.get("nc:backupLastOk") || 0) || Date.now()) + FREQ[freq][1] : 0;
    body.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("cloud_sync")}</div><div><h3>Chat backup & restore</h3><p>Encrypted copies of your conversations, only you can open.</p></div></div>${note ? `<div class="ncx-notice ok">${icon("check_circle")}<p>${esc(note)}</p></div>` : ""}
      <section class="ncx-section"><div class="ncx-section-head"><h4>Backup status</h4>${last ? `<span class="ncx-pill ok">Backed up</span>` : `<span class="ncx-pill warn">No backup yet</span>`}</div>
        <div class="ncx-card-plain">${row("Last successful backup", last ? esc(when(toMs(last.completedAt || last.createdAt))) : "Never")}${row("Backup size", last?.stats ? fmt(last.stats.bytes) + " (encrypted)" : "—")}${row("Conversations", last?.stats ? last.stats.conversations : "—")}${row("Messages", last?.stats ? last.stats.messages : "—")}
        ${row("Media", last?.stats ? `${last.stats.mediaRefs} reference${last.stats.mediaRefs === 1 ? "" : "s"} saved · files stay on Cloudinary` : "References only — files are not copied")}
        ${row("Completion", last ? (last.stats ? "Complete — verified with checksums" : "Complete") : "—")}</div>
        ${err ? `<div class="ncx-notice bad">${icon("error")}<p><b>Last backup error</b> (${esc(when(err.at))}): ${esc(err.message)}</p></div>` : ""}
        <div class="ncx-actions"><button class="nc-btn" data-view="backup">${icon("backup")} Back up now</button><button class="nc-btn secondary" data-view="restore" ${ok.length ? "" : "disabled"}>${icon("restore")} Restore</button></div></section>
      <section class="ncx-section"><div class="ncx-section-head"><h4>Automatic backup</h4><span class="ncx-pill ${freq !== "off" && stored ? "ok" : "mute"}">${freq !== "off" && stored ? FREQ[freq][0] : "Off"}</span></div>
        <div class="ncx-chips" role="radiogroup" aria-label="Backup schedule">${Object.entries(FREQ).map(([k, [l]]) => `<button class="ncx-chip ${freq === k ? "on" : ""}" data-freq="${k}" role="radio" aria-checked="${freq === k}">${l}</button>`).join("")}</div>
        <div class="ncx-card-plain">${freq !== "off" ? row("Next automatic backup", stored ? `On or after ${esc(when(nextAt))}, when NetChat is open` : "Needs your passphrase (turn it on again)") : row("Status", "Automatic backups are off")}${LS.get("nc:backupLastOk") ? row("Last backup on this device", esc(when(Number(LS.get("nc:backupLastOk"))))) : ""}</div>
        <div class="ncx-notice">${icon("info")}<p><b>How scheduling really works here.</b> NetChat is a web app on GitHub Pages: there is no server of its own, and Cloud Functions or any scheduler would need a paid Firebase plan. So automatic backups run <b>only while NetChat is open</b> on a device you enabled them on. If NetChat stays closed past the due date, the backup runs the next time you open it — it never claims a backup happened when it didn’t. Closed-app backups are not possible.</p></div></section>
      <section class="ncx-section"><div class="ncx-section-head"><h4>Your backups</h4><span class="ncx-count">${ok.length}</span></div>
        ${ok.length ? `<div class="nc-list">${ok.map((b) => `<button class="nc-list-card ncx-card" data-open-backup="${esc(b.id)}"><div class="nc-avatar">${icon("lock")}</div><div class="nc-list-copy"><b>${esc(when(toMs(b.completedAt || b.createdAt)))}</b><p>${b.stats?.conversations ?? "?"} conversations · ${b.stats?.messages ?? "?"} messages · ${fmt(b.stats?.bytes)}${b.trigger === "auto" ? " · automatic" : ""}</p></div>${icon("chevron_right")}</button>`).join("")}</div>` : `<div class="nc-empty">${icon("cloud_off")}<h3>No backups yet</h3><p>Make your first backup to protect your conversations.</p></div>`}
        <p class="ncx-hint">The newest ${KEEP} backups are kept; older ones are removed automatically to save your free storage.</p></section>
      <div class="ncx-notice">${icon("lock")}<p><b>Security.</b> Backups are encrypted on this device with a key made from your passphrase (AES-256-GCM). Only ciphertext reaches Firestore, which only you can read. The passphrase is never stored or sent — <b>if you forget it, nobody can recover the backup</b>, including NetChat. Passwords and sign-in tokens are never part of a backup.</p></div>`;
  }
  const row = (l, v) => `<div class="ncx-row"><span>${esc(l)}</span><b>${typeof v === "number" ? v : v}</b></div>`;

  function viewBackup() {
    body.innerHTML = `${back()}<h4 class="nxc-h">Back up now</h4>
      <div class="ncx-card-plain"><p>Saves your one-to-one and group conversations — text, times, senders, polls and attachment references — as an encrypted backup. Reading your messages uses part of your daily free Firestore read allowance.</p>
      ${passField("ncbPass", "Backup passphrase", "You will need this exact passphrase to restore. It is not stored anywhere.")}${passField("ncbPass2", "Confirm passphrase")}
      <label class="ncx-check"><input type="checkbox" id="ncbRemember"> <span><b>Use for automatic backups on this device</b><small>Keeps a non-extractable key in this browser so scheduled backups can run. Not shared and never uploaded.</small></span></label>
      <p class="ncx-msg" id="ncbMsg" role="alert"></p><div class="ncx-actions"><button class="nc-btn" data-act="runbackup">${icon("backup")} Start backup</button></div></div><div id="ncbProg"></div>`;
  }
  async function doBackup() {
    const p1 = body.querySelector("#ncbPass").value, p2 = body.querySelector("#ncbPass2").value, msg = body.querySelector("#ncbMsg"), remember = body.querySelector("#ncbRemember").checked;
    msg.className = "ncx-msg err";
    if (p1.length < 8) return (msg.textContent = "Use a passphrase of at least 8 characters.");
    if (p1 !== p2) return (msg.textContent = "The two passphrases don’t match.");
    msg.textContent = ""; const box = body.querySelector("#ncbProg"); box.innerHTML = progressBox("Backing up…"); body.querySelectorAll("input,[data-act=runbackup]").forEach((x) => (x.disabled = true));
    ctl = new AbortController();
    try {
      const salt = C.newSalt(), key = await C.deriveKey(p1, salt, C.PBKDF2_ITERATIONS), keyCheck = await C.makeKeyCheck(key);
      const r = await runBackup({ key, salt, iterations: C.PBKDF2_ITERATIONS, keyCheck, trigger: "manual", signal: ctl.signal, onProgress: (x) => alive() && prog(box.querySelector(".ncb-progress"), x) });
      if (remember) { await kset(keyId(), { key, salt, iterations: C.PBKDF2_ITERATIONS, keyCheck }); if (!schedule().freq || schedule().freq === "off") LS.set("nc:backupSchedule", JSON.stringify({ freq: "weekly" })); }
      if (alive()) { st.view = "home"; home(`Backup complete: ${r.stats.conversations} conversations, ${r.stats.messages} messages.`); }
    } catch (e) {
      if (!alive()) return; box.innerHTML = `<div class="ncx-notice bad">${icon("error")}<p><b>Backup did not complete.</b> ${esc(e.message)} Nothing was reported as saved.</p></div>`;
      body.querySelectorAll("input,[data-act=runbackup]").forEach((x) => (x.disabled = false));
    } finally { ctl = null; }
  }

  function viewRestoreList() {
    const ok = st.list.filter((b) => b.status === "complete");
    body.innerHTML = `${back()}<h4 class="nxc-h">Choose a backup</h4>${ok.length ? `<div class="nc-list">${ok.map((b) => `<button class="nc-list-card ncx-card" data-open-backup="${esc(b.id)}"><div class="nc-avatar">${icon("lock")}</div><div class="nc-list-copy"><b>${esc(when(toMs(b.completedAt || b.createdAt)))}</b><p>${b.stats?.conversations ?? "?"} conversations · ${b.stats?.messages ?? "?"} messages</p></div>${icon("chevron_right")}</button>`).join("")}</div>` : `<div class="nc-empty">${icon("cloud_off")}<h3>No backups</h3></div>`}`;
  }
  function viewBackupDetail() {
    const b = st.sel; if (!b) return home();
    body.innerHTML = `${back("restore")}<div class="ncx-profile slim"><span class="ncx-avatar">${icon("lock")}</span><h3>${esc(when(toMs(b.completedAt || b.createdAt)))}</h3><p>${b.trigger === "auto" ? "Automatic backup" : "Manual backup"} · ${esc(b.device || "")}</p></div>
      <div class="ncx-card-plain">${row("Conversations", b.stats?.conversations ?? "—")}${row("Messages", b.stats?.messages ?? "—")}${row("Media references", b.stats?.mediaRefs ?? "—")}${row("Stored size", fmt(b.stats?.bytes))}${row("Encryption", esc(b.stats?.encryption || "AES-256-GCM") + " · PBKDF2 " + (b.iterations || "").toLocaleString())}${row("Parts", b.chunkCount)}</div>
      <div class="ncx-notice warn">${icon("warning")}<p><b>Before you restore:</b> restoring only <b>adds</b> your own missing messages to conversations that still exist. It never overwrites or deletes anything. Messages that already exist are skipped, so duplicates are avoided. Other people’s messages can’t be re-inserted (security rules only let you write as yourself) — you can still read them in the backup viewer.</p></div>
      ${passField("ncbOpenPass", "Backup passphrase")}<p class="ncx-msg err" id="ncbMsg" role="alert"></p>
      <div class="ncx-actions col"><button class="nc-btn" data-act="open">${icon("lock_open")} Unlock & review</button><button class="nc-btn danger-ghost" data-act="delbackup">${icon("delete")} Delete this backup</button></div><div id="ncbProg"></div>`;
  }
  async function unlock() {
    const b = st.sel, pass = body.querySelector("#ncbOpenPass").value, msg = body.querySelector("#ncbMsg"); msg.textContent = "";
    if (pass.length < 8) return (msg.textContent = "Enter the passphrase you used for this backup.");
    const box = body.querySelector("#ncbProg"); box.innerHTML = progressBox("Verifying and decrypting…"); body.querySelector("[data-act=open]").disabled = true;
    ctl = new AbortController();
    try {
      const key = await C.deriveKey(pass, C.unb64(b.salt), b.iterations);
      if (!(await C.verifyKeyCheck(key, b.keyCheck))) throw new C.BackupError("wrong-key", "That passphrase is not correct for this backup.");
      const snap = await getDocs(collection(db(), "user", me(), "backups", b.id, "chunks"));
      const chunks = snap.docs.map((d) => d.data());
      st.payload = await C.decryptPayload(chunks, b, key, b.id, (p) => alive() && prog(box.querySelector(".ncb-progress"), { phase: "Verifying integrity", p }));
      if (st.payload.account?.uid !== me()) throw new C.BackupError("owner", "This backup belongs to a different account and can’t be restored here.");
      st.view = "preview"; await buildPreview();
    } catch (e) { if (!alive()) return; box.innerHTML = ""; msg.textContent = e.message || "Could not open the backup."; body.querySelector("[data-act=open]").disabled = false; if (!(e instanceof C.BackupError)) console.warn(e); }
    finally { ctl = null; }
  }
  async function buildPreview() {
    body.innerHTML = `<div class="nc-loading">${icon("progress_activity")} Comparing with your current conversations…</div>`;
    const me_ = me(), rows = [];
    for (const c of st.payload.chats) {
      let state = "ok", live = new Map();
      try { const cs = await getDoc(doc(db(), "chats", c.id)); if (!cs.exists() || !(cs.data().participants || []).includes(me_)) state = "missing"; else { const ms = await getDocs(collection(db(), "chats", c.id, "messages")); ms.docs.forEach((m) => live.set(m.id, C.pickMessage(m.id, m.data()))); } } catch (_) { state = "forbidden"; }
      const plan = state === "ok" ? C.planChatRestore(c, live, me_) : null; rows.push({ c, state, plan });
    }
    st.rows = rows; st.chatSel = new Set(rows.filter((r) => r.plan?.add.length).map((r) => r.c.id)); if (alive()) drawPreview();
  }
  function drawPreview() {
    const rows = st.rows, people = st.payload.people, totalAdd = rows.filter((r) => st.chatSel.has(r.c.id)).reduce((s, r) => s + (r.plan?.add.length || 0), 0);
    body.innerHTML = `${back("detail")}<h4 class="nxc-h">Review restore</h4>
      <div class="ncx-notice warn">${icon("warning")}<p><b>Possible duplicates and conflicts.</b> Existing messages are never overwritten. A message counts as a duplicate when its ID already exists, or the same sender, time and text is already in the chat. Edited messages keep their current version.</p></div>
      <div class="nc-list">${rows.map(({ c, state, plan }) => `<label class="nc-list-card ncx-card"><div class="nc-avatar">${icon(c.meta.isGroup || c.meta.type === "group" ? "groups" : "person")}</div><div class="nc-list-copy"><b>${esc(nameOf(c, people))}</b><p>${state !== "ok" ? (state === "missing" ? "Conversation no longer exists — viewer only" : "Not accessible") : `${plan.add.length} to restore · ${plan.present + plan.lookalike} already there${plan.conflicts.length ? ` · ${plan.conflicts.length} edited since` : ""}${plan.others ? ` · ${plan.others} from others (viewer only)` : ""}${plan.skipped.polls ? ` · ${plan.skipped.polls} poll${plan.skipped.polls === 1 ? "" : "s"} not re-sent` : ""}`}</p></div>${state === "ok" && plan.add.length ? `<input type="checkbox" data-chat="${esc(c.id)}" ${st.chatSel.has(c.id) ? "checked" : ""}>` : ""}</label>`).join("")}</div>
      <div class="ncx-actions col sticky"><button class="nc-btn" data-act="runrestore" ${totalAdd ? "" : "disabled"}>${icon("restore")} Restore ${totalAdd} message${totalAdd === 1 ? "" : "s"}</button><button class="nc-btn secondary" data-act="viewer">${icon("menu_book")} Read the backup</button></div><div id="ncbProg"></div>`;
  }
  async function doRestore() {
    const selected = [...st.chatSel]; if (!selected.length) return;
    if (!(await confirm("Restore these messages?", "Your own missing messages will be added back to the selected conversations with their original times. Nothing existing is changed or deleted. Members of those chats will see the older messages reappear.", "Restore", false))) return;
    const box = body.querySelector("#ncbProg"); box.innerHTML = progressBox("Restoring…"); body.querySelectorAll("[data-act=runrestore],[data-act=viewer]").forEach((x) => (x.disabled = true));
    ctl = new AbortController();
    const storeKey = `nc:restore:${st.sel.id}`;
    const io = {
      chatState: async (id) => { try { const s = await getDoc(doc(db(), "chats", id)); return s.exists() && (s.data().participants || []).includes(me()) ? "ok" : "missing"; } catch (_) { return "forbidden"; } },
      listMessages: async (id) => { const m = new Map(); (await getDocs(collection(db(), "chats", id, "messages"))).docs.forEach((d) => m.set(d.id, C.pickMessage(d.id, d.data()))); return m; },
      writeMessages: async (id, msgs) => {
        const b = writeBatch(db());
        msgs.forEach((m) => {
          const data = { senderId: m.senderId, text: m.text || "", media: Array.isArray(m.media) ? m.media : [], timestamp: Timestamp.fromMillis(C.tsMs(m.timestamp)), status: "sent", replyTo: m.replyTo ?? null };
          if (m.type && m.type !== "poll") data.type = m.type;
          b.set(doc(db(), "chats", id, "messages", m.id), data);
        });
        await b.commit();
      }
    };
    const store = { load: async () => { try { return JSON.parse(LS.get(storeKey) || "[]"); } catch (_) { return []; } }, save: async (x) => LS.set(storeKey, JSON.stringify(x)) };
    try {
      const rep = await C.executeRestore({ payload: st.payload, selected, me: me(), io, store, signal: ctl.signal, onProgress: (x) => alive() && prog(box.querySelector(".ncb-progress"), { phase: x.chatId ? `Restoring conversation ${x.index + 1} of ${x.total}` : "Finishing", p: x.total ? x.index / x.total : 1 }) });
      if (!rep.interrupted && rep.chats.every((c) => !c.error)) { LS.del(storeKey); }
      if (alive()) { st.report = rep; st.view = "report"; drawReport(); }
    } catch (e) { if (alive()) box.innerHTML = `<div class="ncx-notice bad">${icon("error")}<p><b>Restore stopped.</b> ${esc(e.message)} Nothing existing was changed; open the backup again to resume — already-restored messages are detected and skipped.</p></div>`; }
    finally { ctl = null; }
  }
  async function drawReport() {
    const rep = st.report, people = st.payload.people, added = rep.chats.reduce((s, c) => s + c.added, 0), bad = rep.chats.filter((c) => c.error || c.verified === false);
    body.innerHTML = `${back("home", "Done")}<div class="ncx-profile slim"><span class="ncx-avatar ${bad.length || rep.interrupted ? "" : "okk"}">${icon(rep.interrupted ? "pause_circle" : bad.length ? "warning" : "check_circle")}</span><h3>${rep.interrupted ? "Restore paused" : bad.length ? "Restore finished with notes" : "Restore complete"}</h3><p>${added} message${added === 1 ? "" : "s"} added</p></div>
      <div class="nc-list">${rep.chats.map((r) => { const c = st.payload.chats.find((x) => x.id === r.id); return `<div class="nc-list-card ncx-card static"><div class="nc-avatar">${icon(r.error ? "error" : r.verified ? "task_alt" : "warning")}</div><div class="nc-list-copy"><b>${esc(nameOf(c, people))}</b><p>${r.error ? esc(r.error) : `${r.added} restored · ${r.present + r.lookalike} duplicates skipped${r.conflicts ? ` · ${r.conflicts} kept as edited` : ""} · ${r.verified ? "verified: IDs, order and timestamps match" : "verification found differences"}`}</p></div></div>`; }).join("")}</div>
      <div id="ncbMedia" class="ncx-notice">${icon("hourglass_top")}<p>Checking that restored images are still available…</p></div>`;
    const imgs = []; rep.chats.forEach((r) => { const c = st.payload.chats.find((x) => x.id === r.id); c.messages.forEach((m) => (m.media || []).forEach((x) => { if (x.resourceType === "image" && (x.url || x.secure_url) && imgs.length < 30) imgs.push(x.url || x.secure_url); })); });
    const res = await Promise.all(imgs.map((u) => new Promise((r) => { const i = new Image(); const t = setTimeout(() => r(false), 6000); i.onload = () => { clearTimeout(t); r(true); }; i.onerror = () => { clearTimeout(t); r(false); }; i.src = u; })));
    const missing = res.filter((x) => !x).length, el = body.querySelector("#ncbMedia"); if (!el) return;
    el.className = `ncx-notice ${missing ? "warn" : "ok"}`;
    el.innerHTML = `${icon(missing ? "image_not_supported" : "check_circle")}<p>${imgs.length ? (missing ? `${missing} of ${imgs.length} sampled images are no longer available on Cloudinary. Those messages will show the media as unavailable; the text and times are intact.` : `All ${imgs.length} sampled images are still available.`) : "No image references to check."} Media files themselves are never copied by a backup.</p>`;
  }

  function viewViewer() {
    const p = st.payload, people = p.people;
    if (!st.viewChat) {
      body.innerHTML = `${back("preview")}<h4 class="nxc-h">Backup viewer</h4><p class="ncx-hint">Read-only. Opens on this device only; nothing is written to your chats.</p><div class="nc-list">${p.chats.map((c) => `<button class="nc-list-card ncx-card" data-vchat="${esc(c.id)}"><div class="nc-avatar">${icon(c.meta.isGroup || c.meta.type === "group" ? "groups" : "person")}</div><div class="nc-list-copy"><b>${esc(nameOf(c, people))}</b><p>${c.messages.length} message${c.messages.length === 1 ? "" : "s"}</p></div>${icon("chevron_right")}</button>`).join("")}</div><div class="ncx-actions"><button class="nc-btn secondary" data-act="export">${icon("download")} Download decrypted copy</button></div>`;
    } else {
      const c = p.chats.find((x) => x.id === st.viewChat), shown = c.messages.slice(-st.viewPage * 100);
      body.innerHTML = `<div class="ncx-toolbar"><button class="nc-btn secondary" data-vchat="">${icon("arrow_back")} Back</button></div><h4 class="nxc-h">${esc(nameOf(c, people))}</h4>${shown.length < c.messages.length ? `<div class="ncx-actions"><button class="nc-btn secondary" data-act="older">Show older (${c.messages.length - shown.length})</button></div>` : ""}
        <div class="ncb-thread">${shown.map((m) => { const mine = m.senderId === me(), nm = mine ? "You" : (people[m.senderId]?.name || "NetChat user"); return `<div class="ncb-msg ${mine ? "mine" : ""}"><small>${esc(nm)} · ${esc(when(C.tsMs(m.timestamp)))}</small>${m.deleted ? `<p class="dim">This message was deleted</p>` : `${m.text ? `<p>${esc(m.text)}</p>` : ""}${m.type === "poll" && m.poll ? `<p>📊 ${esc(m.poll.question)}</p>` : ""}${(m.media || []).map((x) => { const u = x.url || x.secure_url; return x.resourceType === "image" && u ? `<img src="${esc(u)}" alt="" loading="lazy" onerror="this.replaceWith(Object.assign(document.createElement('span'),{className:'ncx-broken',textContent:'Media unavailable'}))">` : `<span class="ncb-file">${icon("attach_file")}${esc(x.fileName || x.resourceType || "attachment")}</span>`; }).join("")}`}</div>`; }).join("")}</div>`;
    }
  }

  body.onclick = async (e) => {
    const t = e.target.closest("button"); if (!t) return;
    if (t.dataset.view) { const v = t.dataset.view; if (v === "detail") { st.view = "detail"; return viewBackupDetail(); } st.view = v; st.payload = v === "home" ? null : st.payload; if (v === "home") return home(); if (v === "backup") return viewBackup(); if (v === "restore") return viewRestoreList(); if (v === "preview") return drawPreview(); return; }
    if (t.dataset.freq) {
      const f = t.dataset.freq;
      if (f === "off") { LS.set("nc:backupSchedule", JSON.stringify({ freq: "off" })); await kdel(keyId()); toast("Automatic backup is off"); return home(); }
      if (!(await kget(keyId()))) { st.view = "backup"; viewBackup(); body.querySelector("#ncbRemember").checked = true; LS.set("nc:backupSchedule", JSON.stringify({ freq: f })); toast("Enter a passphrase and run a backup to turn on automatic backups"); return; }
      LS.set("nc:backupSchedule", JSON.stringify({ freq: f })); toast(`Automatic backup: ${FREQ[f][0]}`); return home();
    }
    if (t.dataset.openBackup) { st.sel = st.list.find((b) => b.id === t.dataset.openBackup); st.view = "detail"; return viewBackupDetail(); }
    if (t.dataset.vchat !== undefined) { st.viewChat = t.dataset.vchat; st.viewPage = 1; return viewViewer(); }
    const a = t.dataset.act; if (!a) return;
    if (a === "cancel") { ctl?.abort(); t.disabled = true; t.textContent = "Cancelling…"; }
    else if (a === "runbackup") doBackup();
    else if (a === "open") unlock();
    else if (a === "runrestore") doRestore();
    else if (a === "viewer") { st.view = "viewer"; st.viewChat = ""; viewViewer(); }
    else if (a === "older") { st.viewPage++; viewViewer(); }
    else if (a === "export") { if (!(await confirm("Download a decrypted copy?", "The file will contain your messages in readable form. Keep it somewhere private.", "Download", false))) return; const blob = new Blob([JSON.stringify(st.payload, null, 2)], { type: "application/json" }), url = URL.createObjectURL(blob), l = document.createElement("a"); l.href = url; l.download = `netchat-backup-${new Date().toISOString().slice(0, 10)}.json`; l.click(); setTimeout(() => URL.revokeObjectURL(url), 1500); }
    else if (a === "delbackup") { if (!(await confirm("Delete this backup?", "The encrypted backup is permanently removed. Your conversations are not affected.", "Delete"))) return; t.disabled = true; try { await deleteBackup(st.sel.id); toast("Backup deleted"); home(); } catch (_) { t.disabled = false; toast("Could not delete the backup"); } }
  };
  body.onchange = (e) => { const c = e.target.closest("input[data-chat]"); if (!c) return; c.checked ? st.chatSel.add(c.dataset.chat) : st.chatSel.delete(c.dataset.chat); drawPreview(); };
  home();
};
