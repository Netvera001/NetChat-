/* NetChat — messaging features UI: reactions, edit, forward (+ multi-select), reply references, disappearing cleanup.
 * Upgrades the EXISTING message system (same message documents, same action menu). Logic lives in
 * netchat-messaging-core.js (unit-tested); security is enforced by firestore.rules, not by this file.
 * Exposes window.NCMsg for script.js (action menu, message rendering, composer).
 */
import {
  doc, getDoc, getDocs, setDoc, updateDoc, deleteDoc, deleteField, collection, query, where, serverTimestamp, increment, Timestamp
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
import { ref as rtRef, onValue } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js";
import * as K from "./netchat-messaging-core.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const me = () => window.netChatAuthUser?.uid;
const db = () => window.netChatDB;
const toast = (m) => (window.netChatToast ? window.netChatToast(m) : console.info(m));
const docs = () => window.currentChatSnapshotDocs || [];
const docById = (id) => docs().find((d) => d.id === id);
const chatId = () => window.netChatActiveChatDocId || "";

/* ---------- server clock (Firestore has no clock API; the realtime database reports the offset for free) ---------- */
let serverOffset = 0;
try { onValue(rtRef(window.netChatRealtimeDB, ".info/serverTimeOffset"), (s) => { serverOffset = Number(s.val()) || 0; }); } catch (_) {}
const serverNow = () => Date.now() + serverOffset;

/* ---------- profiles ---------- */
const profiles = new Map();
function profileOf(uid) {
  if (!uid) return Promise.resolve({ name: "NetChat user", photo: "" });
  if (!profiles.has(uid)) {
    profiles.set(uid, getDoc(doc(db(), "user", uid)).then((s) => { const d = s.exists() ? s.data() : {}; return { name: d.userFullname || "NetChat user", photo: /^https?:/.test(d.profileImage || "") ? d.profileImage : "" }; }).catch(() => ({ name: "NetChat user", photo: "" })));
  }
  return profiles.get(uid);
}
const nameNow = (uid) => (uid === me() ? (window.netChatUserData?.userFullname || "You") : (window.__ncNames?.get(uid) || ""));
const avatarHTML = (p) => `<span class="nxm-av">${p.photo ? `<img src="${esc(p.photo)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : icon("person")}</span>`;

/* ---------- small UI kit: bottom sheet (reuses NetChat glass look) ---------- */
function openSheet({ title, subtitle = "", body = "", footer = "", cls = "", onClose }) {
  const w = document.createElement("div"); w.className = `nxm-overlay ${cls}`; w.setAttribute("role", "dialog"); w.setAttribute("aria-modal", "true"); w.setAttribute("aria-label", title);
  w.innerHTML = `<div class="nxm-sheet"><header class="nxm-head"><div><h3>${esc(title)}</h3>${subtitle ? `<p>${esc(subtitle)}</p>` : ""}</div><button type="button" class="nxm-x" data-close aria-label="Close">${icon("close")}</button></header><div class="nxm-body">${body}</div>${footer ? `<footer class="nxm-foot">${footer}</footer>` : ""}</div>`;
  document.body.appendChild(w); document.documentElement.classList.add("nxm-lock");
  const close = () => { if (!w.isConnected) return; w.remove(); if (!document.querySelector(".nxm-overlay")) document.documentElement.classList.remove("nxm-lock"); document.removeEventListener("keydown", key, true); onClose?.(); };
  const key = (e) => { if (e.key === "Escape" && !document.querySelector(".clippardy-keyboard-panel:not([hidden])")) { e.stopPropagation(); close(); } };
  document.addEventListener("keydown", key, true);
  w.addEventListener("click", (e) => { if (e.target === w || e.target.closest("[data-close]")) close(); });
  return { root: w, body: w.querySelector(".nxm-body"), foot: w.querySelector(".nxm-foot"), close };
}

/* ================= REACTIONS ================= */
const reactBusy = new Set();
async function react(messageId, emoji) {
  const d = docById(messageId), uid = me(); if (!d || !uid) return false;
  const data = d.data(); if (data.deleted) { toast("This message was deleted"); return false; }
  if (reactBusy.has(messageId)) return false;                       // repeated taps can't create overlapping writes
  reactBusy.add(messageId);
  try {
    const next = K.nextReaction(data.reactions?.[uid], emoji);      // same emoji → remove, different → replace
    await updateDoc(d.ref, { [`reactions.${uid}`]: next === null ? deleteField() : next });
    return true;
  } catch (e) { console.warn("reaction failed", e); toast(e?.code === "permission-denied" ? "You can't react to this message." : "Reaction not saved. Check your connection."); return false; }
  finally { setTimeout(() => reactBusy.delete(messageId), 300); }
}
function reactionsHTML(reactions, myUid) {
  const { total, groups } = K.groupReactions(reactions, myUid);
  if (!total) return "";
  const shown = groups.slice(0, 3), rest = groups.length - shown.length;
  return `<div class="nxr-row" role="group" aria-label="${total} reaction${total === 1 ? "" : "s"}">${shown.map((g) => `<button type="button" class="nxr-badge ${g.mine ? "mine" : ""}" data-react-open="${esc(g.emoji)}" aria-label="${esc(g.emoji)} ${g.count}"><span class="nxr-e">${esc(g.emoji)}</span>${g.count > 1 || groups.length === 1 ? `<span class="nxr-n">${g.count}</span>` : ""}</button>`).join("")}${rest > 0 ? `<button type="button" class="nxr-badge more" data-react-open="" aria-label="${rest} more reactions">+${rest}</button>` : ""}${groups.length > 1 ? `<span class="nxr-total" aria-hidden="true">${total}</span>` : ""}</div>`;
}
let reactionSheet = null;
async function openReactionDetails(messageId, filter = "") {
  const d = docById(messageId); if (!d) return;
  reactionSheet?.close();
  let tab = filter;
  const sheet = openSheet({ title: "Reactions", cls: "nxm-reactions", onClose: () => { if (reactionSheet === sheet) reactionSheet = null; } });
  reactionSheet = sheet; sheet.messageId = messageId; sheet.tab = () => tab;
  const draw = async () => {
    const cur = docById(messageId); if (!cur) return sheet.close();
    const { total, groups } = K.groupReactions(cur.data().reactions, me());
    if (!total) { sheet.body.innerHTML = `<div class="nxm-empty">${icon("add_reaction")}<h4>No reactions yet</h4><p>Press and hold a message to react.</p></div>`; return; }
    if (tab && !groups.some((g) => g.emoji === tab)) tab = "";
    const rows = (tab ? groups.filter((g) => g.emoji === tab) : groups).flatMap((g) => g.uids.map((u) => ({ uid: u, emoji: g.emoji })));
    const ps = await Promise.all(rows.map((r) => profileOf(r.uid)));
    if (!sheet.root.isConnected) return;
    sheet.body.innerHTML = `<div class="nxm-tabs" role="tablist"><button type="button" class="nxm-tab ${tab === "" ? "on" : ""}" data-tab="" role="tab">All <b>${total}</b></button>${groups.map((g) => `<button type="button" class="nxm-tab ${tab === g.emoji ? "on" : ""}" data-tab="${esc(g.emoji)}" role="tab">${esc(g.emoji)} <b>${g.count}</b></button>`).join("")}</div>
      <ul class="nxm-list">${rows.map((r, i) => `<li class="nxm-row">${avatarHTML(ps[i])}<div class="nxm-row-main"><b>${esc(r.uid === me() ? "You" : ps[i].name)}</b>${r.uid === me() ? `<button type="button" class="nxm-link" data-remove>Tap to remove</button>` : ""}</div><span class="nxm-emoji">${esc(r.emoji)}</span></li>`).join("")}</ul>`;
  };
  sheet.refresh = draw;
  sheet.root.addEventListener("click", async (e) => {
    const t = e.target.closest("[data-tab]"); if (t) { tab = t.dataset.tab; draw(); return; }
    if (e.target.closest("[data-remove]")) { const mine = docById(messageId)?.data().reactions?.[me()]; if (mine) await react(messageId, mine); }
  });
  draw();
}
/* floating quick-reaction bar (used by the action menu and by media long-press). "+" opens the EXISTING emoji picker. */
let bar = null;
function closeReactionBar() { bar?.remove(); bar = null; document.removeEventListener("pointerdown", outside, true); }
function outside(e) { if (bar && !bar.contains(e.target)) closeReactionBar(); }
function reactionBarHTML(messageId) {
  const mine = docById(messageId)?.data().reactions?.[me()] || "";
  return `${K.QUICK_REACTIONS.map((e) => `<button type="button" class="nxr-quick ${mine === e ? "on" : ""}" data-pick="${esc(e)}" aria-label="React ${esc(e)}">${esc(e)}</button>`).join("")}<button type="button" class="nxr-quick plus" data-more aria-label="More emojis">${icon("add")}</button>`;
}
function wireReactionBar(root, messageId, done) {
  root.addEventListener("click", (e) => {
    const p = e.target.closest("[data-pick]"), m = e.target.closest("[data-more]");
    if (p) { done?.(); react(messageId, p.dataset.pick); }
    else if (m) {
      done?.();
      if (typeof window.netChatPickEmoji === "function") window.netChatPickEmoji((emoji) => { if (emoji) react(messageId, emoji); });   // the existing NetChat emoji picker
      else toast("The emoji picker isn't ready yet.");
    }
  });
}
function openReactionBar(messageId, x, y) {
  closeReactionBar();
  bar = document.createElement("div"); bar.className = "nxr-bar"; bar.innerHTML = reactionBarHTML(messageId);
  document.body.appendChild(bar);
  const w = bar.offsetWidth, h = bar.offsetHeight;
  bar.style.left = `${Math.min(window.innerWidth - w - 10, Math.max(10, (x || window.innerWidth / 2) - w / 2))}px`;
  bar.style.top = `${Math.min(window.innerHeight - h - 10, Math.max(70, (y || window.innerHeight / 2) - h - 18))}px`;
  wireReactionBar(bar, messageId, closeReactionBar);
  setTimeout(() => document.addEventListener("pointerdown", outside, true), 30);
}

/* ================= EDIT ================= */
const editing = new Set();
function openEditor(messageId) {
  const d = docById(messageId); if (!d) return;
  const data = d.data();
  if (!K.canEditMessage(data, me())) { toast("This message can't be edited."); return; }
  if (editing.has(messageId)) return; editing.add(messageId);
  const original = data.text || "";
  const sheet = openSheet({
    title: "Edit message", subtitle: "Only the text changes. Everyone will see “Edited”.", cls: "nxm-edit",
    body: `<label class="nxm-field"><span class="nxm-sr">Message text</span><textarea id="nxmEditText" rows="5" maxlength="${K.MAX_EDIT_LENGTH}" spellcheck="true"></textarea></label><div class="nxm-edit-meta"><span id="nxmEditErr" class="nxm-err" role="alert"></span><span id="nxmEditCount" class="nxm-count"></span></div>`,
    footer: `<button type="button" class="nxm-btn ghost" data-close>Cancel</button><button type="button" class="nxm-btn primary" id="nxmEditSave" disabled>${icon("check")}<span>Save</span></button>`,
    onClose: () => editing.delete(messageId)
  });
  const ta = sheet.root.querySelector("#nxmEditText"), save = sheet.root.querySelector("#nxmEditSave"), err = sheet.root.querySelector("#nxmEditErr"), cnt = sheet.root.querySelector("#nxmEditCount");
  ta.value = original; ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  const check = () => { const v = K.validateEditText(ta.value, original); save.disabled = !v.ok; err.textContent = v.ok || v.unchanged ? "" : v.reason; cnt.textContent = `${ta.value.length}/${K.MAX_EDIT_LENGTH}`; return v; };
  ta.addEventListener("input", check); check();
  const submit = async () => {
    const v = check(); if (!v.ok || save.disabled) return;
    save.disabled = true; save.classList.add("busy"); ta.disabled = true; err.textContent = "";
    try {
      const live = docById(messageId); if (!live || !K.canEditMessage(live.data(), me())) throw Object.assign(new Error("gone"), { code: "gone" });
      await updateDoc(live.ref, { text: v.text, edited: true, editedAt: serverTimestamp() });
      // keep the chat-list preview in step when this was the latest message
      try { const c = window.netChatActiveChatDoc; if (c?.lastMessageId === messageId) await updateDoc(doc(db(), "chats", chatId()), { lastMessage: v.text.slice(0, 120) }); } catch (_) {}
      sheet.close(); toast("Message edited");
    } catch (e) {
      console.warn("edit failed", e); save.classList.remove("busy"); ta.disabled = false; save.disabled = false;
      err.textContent = e.code === "permission-denied" ? "You can only edit your own text messages." : e.code === "gone" ? "This message can no longer be edited." : "Couldn't save. Check your connection and try again.";
    }
  };
  save.addEventListener("click", submit);
  ta.addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); submit(); } });
}

/* ================= SELECTION MODE (multi-forward) ================= */
const selected = new Set();
let selecting = false, selBar = null;
function syncSelectionUI() {
  const body = document.getElementById("chatMessagesBody"); if (!body) return;
  body.classList.toggle("nxm-selecting", selecting);
  body.querySelectorAll(".msg-row[data-message-id]").forEach((row) => { const on = selected.has(row.dataset.messageId); row.classList.toggle("nxm-selected", on); row.setAttribute("aria-selected", selecting ? String(on) : "false"); });
  if (!selecting) { selBar?.remove(); selBar = null; return; }
  if (!selBar) {
    selBar = document.createElement("div"); selBar.className = "nxm-selbar"; selBar.setAttribute("role", "toolbar");
    selBar.innerHTML = `<button type="button" class="nxm-iconbtn" data-sel-cancel aria-label="Cancel selection">${icon("close")}</button><b id="nxmSelCount"></b><span class="nxm-grow"></span><button type="button" class="nxm-iconbtn" data-sel-copy aria-label="Copy">${icon("content_copy")}</button><button type="button" class="nxm-btn primary small" data-sel-forward>${icon("forward")}<span>Forward</span></button>`;
    document.body.appendChild(selBar);
    selBar.addEventListener("click", (e) => {
      if (e.target.closest("[data-sel-cancel]")) return endSelection();
      if (e.target.closest("[data-sel-copy]")) { const texts = K.orderForForwarding([...selected].map(docById).filter(Boolean).map((d) => ({ id: d.id, data: d.data() }))).map((x) => x.data.text).filter(Boolean); if (!texts.length) return toast("Nothing to copy"); navigator.clipboard?.writeText(texts.join("\n")).then(() => toast("Copied"), () => toast("Couldn't copy")); return; }
      if (e.target.closest("[data-sel-forward]")) openForward([...selected]);
    });
  }
  selBar.querySelector("#nxmSelCount").textContent = `${selected.size} selected`;
  selBar.querySelector("[data-sel-forward]").disabled = !selected.size;
}
function startSelection(messageId) { selecting = true; selected.clear(); if (messageId) toggleSelect(messageId); else syncSelectionUI(); }
function endSelection() { selecting = false; selected.clear(); syncSelectionUI(); }
function toggleSelect(messageId) {
  const d = docById(messageId); if (!d) return;
  if (!K.canForwardMessage(d.data())) { toast("This message can't be selected for forwarding."); return; }
  if (selected.has(messageId)) selected.delete(messageId);
  else { if (selected.size >= K.MAX_FORWARD_MESSAGES) { toast(`You can forward up to ${K.MAX_FORWARD_MESSAGES} messages at once.`); return; } selected.add(messageId); }
  syncSelectionUI(); if (!selected.size) endSelection();
}
document.addEventListener("click", (e) => {
  if (!selecting) return;
  const row = e.target.closest("#chatMessagesBody .msg-row[data-message-id]"); if (!row) return;
  e.preventDefault(); e.stopPropagation(); toggleSelect(row.dataset.messageId);
}, true);
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && selecting && !document.querySelector(".nxm-overlay")) endSelection(); });
window.addEventListener("netchat:chat-closed", () => { if (selecting) endSelection(); });

/* ================= FORWARD ================= */
let fwdOpen = false;
async function loadDestinations() {
  const uid = me(), out = new Map();
  const cs = await getDocs(query(collection(db(), "chats"), where("participants", "array-contains", uid)));
  cs.docs.forEach((c) => {
    const d = c.data(); if (d.groupDeleted) return;
    const group = d.isGroup === true || d.type === "group";
    if (group && !(d.participants || []).includes(uid)) return;
    const admin = d.createdBy === uid || d.ownerId === uid || (d.admins || []).includes(uid) || (d.adminIds || []).includes(uid);
    out.set(c.id, { id: c.id, group, name: d.groupName || d.name || "", photo: d.groupImage || "", other: group ? "" : (d.participants || []).find((p) => p !== uid) || "", last: K.toMs(d.lastMessageAt), blocked: group && d.onlyAdminsCanMessage === true && !admin, note: group && d.onlyAdminsCanMessage === true && !admin ? "Only admins can send" : group ? "Group" : "" , disappearing: Number(d.disappearingSeconds) || 0 });
  });
  try {
    const ct = await getDocs(collection(db(), "user", uid, "contacts"));
    ct.docs.forEach((c) => { const id = [uid, c.id].sort().join("_"); if (!out.has(id) && c.id !== uid) out.set(id, { id, group: false, name: "", photo: "", other: c.id, last: 0, note: "Contact", disappearing: 0, newChat: true }); });
  } catch (_) {}
  const list = [...out.values()];
  await Promise.all(list.filter((x) => !x.group && x.other).map(async (x) => { const p = await profileOf(x.other); x.name = p.name; x.photo = p.photo; }));
  list.forEach((x) => { if (!x.name) x.name = x.group ? "Group chat" : "NetChat user"; });
  return list.sort((a, b) => (b.last - a.last) || a.name.localeCompare(b.name));
}
async function openForward(ids, opts = {}) {
  if (fwdOpen) return;
  const items = K.orderForForwarding(ids.map(docById).filter(Boolean).map((d) => ({ id: d.id, ref: d.ref, data: d.data() })).filter((x) => K.canForwardMessage(x.data)));
  // Forwarding ONE attachment from the viewer: send just that photo/video, not the whole multi-photo message.
  if (items.length === 1 && Number.isInteger(opts.mediaIndex) && items[0].data.media?.[opts.mediaIndex]?.url) {
    items[0] = { ...items[0], data: { ...items[0].data, media: [items[0].data.media[opts.mediaIndex]], text: "" } };
  }
  if (!items.length) { toast("Nothing here can be forwarded."); return; }
  fwdOpen = true;
  const batchId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const srcChat = chatId(); const chosen = new Map(), done = new Map(); let dests = [], busy = false, q = "";
  const sheet = openSheet({
    title: "Forward to…", subtitle: items.length === 1 ? K.forwardPreview(items[0].data) : `${items.length} messages`, cls: "nxm-forward",
    body: `<div class="nxm-search">${icon("search")}<input id="nxmFSearch" type="search" placeholder="Search contacts and groups" autocomplete="off" aria-label="Search"></div><div class="nxm-chosen" id="nxmFChosen" hidden></div><ul class="nxm-list" id="nxmFList"><li class="nxm-loading">${icon("progress_activity")} Loading your chats…</li></ul>`,
    footer: `<span class="nxm-foot-note" id="nxmFNote"></span><button type="button" class="nxm-btn ghost" data-close>Cancel</button><button type="button" class="nxm-btn primary" id="nxmFGo" disabled>${icon("send")}<span class="nxm-lbl">Forward</span></button>`,
    onClose: () => { fwdOpen = false; }
  });
  const $ = (s) => sheet.root.querySelector(s);
  const go = $("#nxmFGo"), list = $("#nxmFList"), chosenEl = $("#nxmFChosen"), note = $("#nxmFNote");
  const paintChosen = () => {
    chosenEl.hidden = !chosen.size; chosenEl.innerHTML = [...chosen.values()].map((c) => `<button type="button" class="nxm-chip" data-unpick="${esc(c.id)}" aria-label="Remove ${esc(c.name)}"><span>${esc(c.name)}</span>${icon("close")}</button>`).join("");
    const n = chosen.size; go.disabled = busy || !n; go.querySelector(".nxm-lbl").textContent = busy ? "Forwarding…" : n ? `Forward to ${n}` : "Forward"; go.classList.toggle("busy", busy);
  };
  const paintList = () => {
    const f = dests.filter((d) => !q || d.name.toLowerCase().includes(q));
    list.innerHTML = f.length ? f.map((d) => { const st = done.get(d.id); return `<li><button type="button" class="nxm-row pick ${chosen.has(d.id) ? "on" : ""}" data-dest="${esc(d.id)}" ${d.blocked || st === "ok" ? "disabled" : ""}>${avatarHTML({ photo: d.photo })}<div class="nxm-row-main"><b>${esc(d.name)}</b><small>${esc(st === "ok" ? "Sent" : st ? "Failed — tap to retry" : d.note)}</small></div><span class="nxm-check ${st === "ok" ? "sent" : ""}">${icon(st === "ok" ? "done_all" : "check")}</span></button></li>`; }).join("") : `<li class="nxm-empty">${icon("search_off")}<h4>No matches</h4><p>${q ? "Try a different name." : "You have no chats or contacts to forward to yet."}</p></li>`;
  };
  try { dests = await loadDestinations(); } catch (e) { console.warn(e); list.innerHTML = `<li class="nxm-empty">${icon("cloud_off")}<h4>Couldn't load your chats</h4><p>${esc(navigator.onLine ? "Please try again." : "You are offline.")}</p></li>`; return; }
  paintList(); paintChosen();
  $("#nxmFSearch").addEventListener("input", (e) => { q = e.target.value.trim().toLowerCase(); paintList(); });
  sheet.root.addEventListener("click", (e) => {
    const u = e.target.closest("[data-unpick]"); if (u) { chosen.delete(u.dataset.unpick); paintChosen(); paintList(); return; }
    const t = e.target.closest("[data-dest]"); if (!t || busy) return;
    const d = dests.find((x) => x.id === t.dataset.dest); if (!d || d.blocked) return;
    if (chosen.has(d.id)) chosen.delete(d.id); else { if (chosen.size >= 15) return toast("You can forward to up to 15 chats at once."); chosen.set(d.id, d); }
    paintChosen(); paintList();
  });
  go.addEventListener("click", async () => {
    if (busy || !chosen.size) return; busy = true; paintChosen(); note.textContent = "";
    let okN = 0, failN = 0;
    for (const d of [...chosen.values()]) {
      try { await sendForwarded(d, items, batchId, srcChat); done.set(d.id, "ok"); chosen.delete(d.id); okN++; }
      catch (err) { console.warn("forward failed", d.id, err); done.set(d.id, "fail"); failN++; }
      paintList(); paintChosen();
    }
    busy = false; paintChosen();
    if (!failN) { sheet.close(); endSelection(); toast(okN === 1 ? "Forwarded" : `Forwarded to ${okN} chats`); }
    else note.textContent = `${okN} sent · ${failN} failed. Failed chats stay selected — tap Forward to retry (sent ones won't repeat).`;
  });
}
/** Writes NEW message documents (deterministic ids ⇒ a retry or double tap can never duplicate). The originals are never touched. */
async function sendForwarded(dest, items, batchId, srcChat) {
  const uid = me(), chatRef = doc(db(), "chats", dest.id);
  let chatSnap = await getDoc(chatRef).catch(() => null);
  if (!chatSnap?.exists()) {
    if (dest.group) throw new Error("This group no longer exists");
    await setDoc(chatRef, { unreadCount: { [dest.other]: 0, [uid]: 0 }, participants: [uid, dest.other], lastMessage: "", lastMessageSenderId: uid, lastMessageAt: serverTimestamp(), lastMessageStatus: "sent", createdAt: serverTimestamp() });
    chatSnap = await getDoc(chatRef);
  }
  const cd = chatSnap.data(), sec = Number(cd.disappearingSeconds) || 0, expiresAtMs = K.computeExpiryMs(sec, Date.now(), serverOffset);
  const colRef = collection(chatRef, "messages"); let last = null, count = 0;
  const myName = window.netChatUserData?.userFullname || "";
  for (let i = 0; i < items.length; i++) {
    const it = items[i], id = K.forwardMessageId(batchId, dest.id, i);
    const sName = it.data.senderId === uid ? myName : ((await profileOf(it.data.senderId)).name);
    const p = K.buildForwardPayload({ source: it.data, sourceChatId: srcChat, sourceMessageId: it.id, senderName: sName, myUid: uid, id });
    const msg = { clientId: p.clientId, senderId: p.senderId, text: p.text, media: p.media, timestamp: serverTimestamp(), status: "sent", forwarded: p.forwarded };
    if (expiresAtMs) msg.expiresAt = Timestamp.fromMillis(expiresAtMs);
    try { await setDoc(doc(colRef, id), msg); count++; last = { id, data: it.data }; }
    catch (e) { if (e?.code === "permission-denied" && (await getDoc(doc(colRef, id)).then((s) => s.exists()).catch(() => false))) { count++; last = { id, data: it.data }; continue; } throw e; }   // already delivered on an earlier attempt
  }
  if (!last) return;
  const upd = { lastMessage: `↪ ${K.forwardPreview(last.data)}`.slice(0, 120), lastMessageSenderId: uid, lastMessageAt: serverTimestamp(), lastMessageStatus: "sent", lastMessageId: last.id };
  (cd.participants || []).filter((p) => p !== uid).forEach((p) => { upd[`unreadCount.${p}`] = increment(count); });
  try { await updateDoc(chatRef, upd); } catch (e) { console.warn("forwarded, but chat-list preview not updated", e?.code); }
  window.netChatTrackAchievementEvent?.("message");
}

/* ================= REPLY REFERENCES ================= */
function replyFor(messageId, mediaIndex) {
  const d = docById(messageId); if (!d) return null;
  const data = d.data();
  const name = data.senderId === me() ? (window.netChatUserData?.userFullname || "You") : (window.__ncNames?.get(data.senderId) || "");
  return K.buildReplyTo({ id: messageId, chatId: chatId(), data, senderName: name || "NetChat user", mediaIndex });
}
function quoteHTML(replyTo, myUid) {
  const orig = replyTo.messageId ? docById(replyTo.messageId) : null;
  const st = K.replyPreviewState(replyTo, orig?.data());
  const who = replyTo.senderId === myUid ? "You" : (replyTo.senderName || "NetChat user");
  const kindLabel = K.KIND_LABEL[st.kind] || "Message";
  let main;
  if (st.state === "deleted") main = `<span class="nxq-gone">${icon("block")}Original message deleted</span>`;
  else if (st.state === "unavailable") main = `<span class="nxq-gone">${icon("hourglass_disabled")}Original message unavailable</span>`;
  else if (st.kind === "document") main = `<span class="nxq-line">${icon(K.KIND_ICON.document)}<span>${esc(st.fileName || "Document")}${st.size ? ` · ${esc(K.fileSizeLabel(st.size))}` : ""}</span></span>`;
  else if (st.kind === "voice" || st.kind === "audio") main = `<span class="nxq-line">${icon(K.KIND_ICON[st.kind])}<span>${esc(kindLabel)}${st.text ? ` · ${esc(st.text)}` : ""}</span></span>`;
  else if (st.kind === "image" || st.kind === "video") main = `<span class="nxq-line">${icon(K.KIND_ICON[st.kind])}<span>${esc(st.text || kindLabel)}</span></span>`;
  else main = `<span class="nxq-text">${esc(st.text || "Message")}</span>`;
  const live = st.state === "live" || st.state === "plain";
  const thumb = live && st.thumb ? `<span class="nxq-thumb" data-open-media="${st.mediaIndex}" role="button" tabindex="0" aria-label="Open ${esc(kindLabel.toLowerCase())}"><img src="${esc(st.thumb)}" alt="" loading="lazy" onerror="this.closest('.nxq-thumb').remove()">${st.kind === "video" ? `<i>${icon("play_arrow")}</i>` : ""}</span>` : "";
  return `<div class="message-reply nxq ${st.state !== "live" && st.state !== "plain" ? "is-gone" : ""}" role="button" tabindex="0" data-reply-to="${esc(replyTo.messageId || "")}" data-reply-media="${st.mediaIndex}" data-reply-state="${st.state}"><span class="nxq-bar" aria-hidden="true"></span><div class="message-reply-content"><small class="nxq-who">${esc(who)}</small>${main}</div>${thumb}</div>`;
}
function composerPreview(reply) {
  const k = reply.type || "text", label = K.KIND_LABEL[k] || "Message";
  const body = k === "document" ? `${esc(reply.fileName || "Document")}${reply.size ? ` · ${esc(K.fileSizeLabel(reply.size))}` : ""}` : (k === "voice" || k === "audio") ? esc(label) : esc(reply.text || label);
  return { name: reply.senderId === me() ? "You" : (reply.senderName || "NetChat user"), kind: k, label, html: body, thumb: reply.thumb || "" };
}
/** Navigate to the exact original message by its permanent id: scroll, highlight, optionally open that media. */
function jumpTo(messageId, { mediaIndex = -1, openMedia = false } = {}) {
  const body = document.getElementById("chatMessagesBody");
  const row = body && [...body.querySelectorAll(".msg-row[data-message-id]")].find((r) => r.dataset.messageId === messageId);
  const d = docById(messageId);
  if (!row || !d) { toast("The original message is no longer available."); return false; }
  if (d.data().deleted) { toast("The original message was deleted."); return false; }
  row.scrollIntoView({ behavior: "smooth", block: "center" });
  setTimeout(() => { row.classList.add("reply-highlight"); setTimeout(() => row.classList.remove("reply-highlight"), 1800); }, 350);
  if (openMedia) {
    const media = (d.data().media || []).filter((m) => m && (m.resourceType === "image" || m.resourceType === "video" || (!m.resourceType && m.url)));
    const real = d.data().media?.[mediaIndex]; const idx = real ? media.indexOf(real) : -1;
    if (media.length && idx >= 0) setTimeout(() => { window.netChatOpenMediaAt?.(media, idx, messageId); }, 450);
  }
  return true;
}

/* ================= DISAPPEARING MESSAGES: safe, idempotent cleanup (no Cloud Functions) ================= */
const attempts = new Map(), inflight = new Set();
function sweepExpired() {
  if (!navigator.onLine || document.hidden) return;
  K.selectExpired(docs().map((d) => ({ id: d.id, ref: d.ref, data: d.data() })), Date.now(), serverOffset).forEach((x) => {
    const k = x.ref.path, n = attempts.get(k) || 0;
    if (inflight.has(k) || n >= 5) return;
    inflight.add(k); attempts.set(k, n + 1);
    // deleteDoc on a document another device already removed still succeeds, so racing devices can't conflict.
    deleteDoc(x.ref).then(() => { inflight.delete(k); attempts.delete(k); }, (e) => {
      if (e?.code === "permission-denied") { attempts.set(k, 99); inflight.delete(k); return; }
      setTimeout(() => inflight.delete(k), 10000 * (n + 1));          // transient failure: retry later with back-off
    });
  });
}
setInterval(sweepExpired, 60000);
window.addEventListener("online", sweepExpired);
document.addEventListener("visibilitychange", () => { if (!document.hidden) sweepExpired(); });

/* ================= public API ================= */
window.NCMsg = {
  serverNow, serverOffset: () => serverOffset, core: K,
  react, reactionsHTML, openReactionDetails, openReactionBar, reactionBarHTML, wireReactionBar, closeReactionBar,
  openEditor, canEdit: (d) => K.canEditMessage(d, me()), canForward: K.canForwardMessage,
  startSelection, endSelection, isSelecting: () => selecting, afterRender: () => { syncSelectionUI(); reactionSheet?.refresh?.(); sweepExpired(); },
  openForward, replyFor, quoteHTML, composerPreview, jumpTo, sweepExpired
};
