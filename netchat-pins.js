/* NetChat — Pin Important Messages. Pointer documents only: chats/{chatId}/pins/{messageId}
   {messageId, pinnedBy, pinnedAt, senderId, kind}. No message content is copied, so a deleted message leaves nothing behind.
   Private chats: either participant may pin/unpin. Groups: admins pin; admins or the pinner unpin (enforced by firestore.rules). */
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const $ = (s, r = document) => r.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const toast = (m) => { try { (window.netChatToast || console.log)(m); } catch { /* ignore */ } };
const active = () => window.netChatGetActiveConversation?.() || {};
const me = () => window.netChatAuthUser?.uid;
const isGroup = (c) => !!c && (c.isGroup === true || c.type === "group");
const isAdmin = (c) => !!c && (c.createdBy === me() || (c.admins || []).includes(me()));

const P = { chatId: null, unsub: null, pins: new Map(), index: 0, loaded: false, error: "" };

/** What kind of message is this (used for the icon/label only; never stores text). */
export function kindOf(m) {
  if (!m) return "text";
  if (m.type === "poll") return "poll";
  const media = Array.isArray(m.media) ? m.media : [];
  const k = media[0]?.resourceType;
  if (k === "image") return "image";
  if (k === "video") return "video";
  if (k === "audio") return "audio";
  if (media.length) return "file";
  return "text";
}
const KIND_ICON = { text: "chat", image: "image", video: "videocam", audio: "mic", file: "description", poll: "poll" };
const KIND_LABEL = { text: "Message", image: "Photo", video: "Video", audio: "Voice message", file: "File", poll: "Poll" };

function canPin(chat) { return !isGroup(chat) || isAdmin(chat); }
function canUnpin(chat, pin) { return !isGroup(chat) || isAdmin(chat) || pin?.pinnedBy === me(); }

function liveDoc(id) { return (window.currentChatSnapshotDocs || []).find((d) => d.id === id); }
function preview(id, pin) {
  const d = liveDoc(id), m = d && d.data();
  if (!m) return { text: "Message not loaded yet", ic: KIND_ICON[pin.kind] || "chat", missing: false };
  if (m.deleted) return { text: "This message was deleted", ic: "block", missing: true };
  const k = kindOf(m);
  return { text: m.text ? m.text.slice(0, 140) : KIND_LABEL[k], ic: KIND_ICON[k], missing: false };
}
function nameOf(uid) {
  if (uid === me()) return "You";
  const c = active();
  return window.netChatProfileName?.(uid) || (!isGroup(c.chatData) && c.target?.userFullname) || "a member";
}
const when = (ts) => { const d = ts?.toDate ? ts.toDate() : null; return d ? d.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "just now"; };
const sorted = () => [...P.pins.values()].sort((a, b) => (b.pinnedAt?.toMillis?.() || Date.now()) - (a.pinnedAt?.toMillis?.() || Date.now()));

/* ---------------- actions ---------------- */
async function pin(chatId, id, data) {
  try {
    await F.setDoc(F.doc(window.netChatDB, "chats", chatId, "pins", id), { messageId: id, pinnedBy: me(), pinnedAt: F.serverTimestamp(), senderId: data.senderId || "", kind: kindOf(data) });
    toast("Message pinned");
  } catch (e) { console.warn(e); toast(e.code === "permission-denied" ? "You don’t have permission to pin in this chat." : "Could not pin the message. Please try again."); }
}
async function unpin(chatId, id) {
  try { await F.deleteDoc(F.doc(window.netChatDB, "chats", chatId, "pins", id)); toast("Message unpinned"); }
  catch (e) { console.warn(e); toast(e.code === "permission-denied" ? "You don’t have permission to unpin this message." : "Could not unpin. Please try again."); }
}

window.netChatPinActions = (messageId, data) => {
  const { conversationId, chatData } = active();
  if (!conversationId || !data || data.deleted || data.type === "system") return null;
  const existing = P.pins.get(messageId);
  if (existing) return canUnpin(chatData, existing) ? { label: "Unpin message", icon: "keep_off", run: () => unpin(conversationId, messageId) } : null;
  if (!canPin(chatData)) return null;
  return { label: "Pin message", icon: "keep", run: () => pin(conversationId, messageId, data) };
};

/* ---------------- jump to original ---------------- */
export function jumpTo(id) {
  const find = () => $(`#chatMessagesBody [data-message-id="${CSS.escape(id)}"]`);
  const row = find();
  if (!row) return toast("That message is not loaded on this screen yet. Scroll up to load earlier messages.");
  row.scrollIntoView({ behavior: "smooth", block: "center" });
  setTimeout(() => { row.classList.add("reply-highlight"); setTimeout(() => row.classList.remove("reply-highlight"), 1800); }, 300);
}

/* ---------------- pinned bar ---------------- */
function bar() {
  let b = $("#nxPinBar");
  if (!b) {
    const header = $(".chat-header"); if (!header) return null;
    b = document.createElement("div"); b.id = "nxPinBar"; b.className = "np-bar"; b.hidden = true;
    header.insertAdjacentElement("afterend", b);
    b.addEventListener("click", (e) => {
      if (e.target.closest("[data-pin-list]")) return openList();
      const list = sorted(); const p = list[P.index % list.length]; if (!p) return;
      jumpTo(p.messageId); P.index = (P.index + 1) % list.length; renderBar();
    });
  }
  return b;
}
function renderBar() {
  const b = bar(); if (!b) return;
  const list = sorted();
  if (!list.length) { b.hidden = true; document.body.classList.remove("has-pin-bar"); return; }
  P.index = P.index % list.length;
  const p = list[P.index], pv = preview(p.messageId, p);
  b.hidden = false; document.body.classList.add("has-pin-bar");
  b.innerHTML = `<div class="np-ticks">${list.slice(0, 4).map((_, i) => `<i class="${i === P.index % Math.min(4, list.length) ? "on" : ""}"></i>`).join("")}</div>
    <div class="np-main">${icon(pv.ic)}<div class="np-txt"><b>${list.length > 1 ? `Pinned message ${P.index + 1} of ${list.length}` : "Pinned message"}</b><span>${esc(pv.text)}</span></div></div>
    <button type="button" class="np-list" data-pin-list aria-label="View all pinned messages">${icon("push_pin")}</button>`;
}

/* ---------------- pinned list sheet ---------------- */
function openList() {
  closeList();
  const { conversationId, chatData } = active(); if (!conversationId) return;
  const o = document.createElement("div"); o.className = "np-overlay"; o.id = "npOverlay";
  o.innerHTML = `<div class="np-sheet" role="dialog" aria-modal="true" aria-label="Pinned messages"><div class="np-sh-head"><h2>Pinned messages</h2><button type="button" class="np-x" aria-label="Close">${icon("close")}</button></div><div class="np-sh-body"></div></div>`;
  document.body.appendChild(o);
  const body = $(".np-sh-body", o);
  const paint = () => {
    const list = sorted();
    if (!P.loaded) body.innerHTML = `<div class="np-empty">${icon("hourglass_top")}<p>Loading pinned messages…</p></div>`;
    else if (P.error) body.innerHTML = `<div class="np-empty">${icon("error")}<p>${esc(P.error)}</p></div>`;
    else if (!list.length) body.innerHTML = `<div class="np-empty">${icon("push_pin")}<p>No pinned messages yet.</p><small>${isGroup(chatData) && !isAdmin(chatData) ? "Group admins can pin important messages." : "Open a message’s menu and choose Pin message."}</small></div>`;
    else body.innerHTML = list.map((p) => { const pv = preview(p.messageId, p);
      return `<div class="np-item ${pv.missing ? "gone" : ""}" data-id="${esc(p.messageId)}"><button type="button" class="np-go" ${pv.missing ? "disabled" : ""}>${icon(pv.ic)}<div><span class="np-t">${esc(pv.text)}</span><small>Pinned by ${esc(nameOf(p.pinnedBy))} · ${esc(when(p.pinnedAt))}</small></div></button>${canUnpin(chatData, p) ? `<button type="button" class="np-un" aria-label="Unpin">${icon("keep_off")}</button>` : ""}</div>`; }).join("");
  };
  o._paint = paint; paint();
  o.addEventListener("click", (e) => {
    if (e.target === o || e.target.closest(".np-x")) return closeList();
    const it = e.target.closest(".np-item"); if (!it) return;
    if (e.target.closest(".np-un")) return unpin(conversationId, it.dataset.id);
    if (e.target.closest(".np-go")) { closeList(); jumpTo(it.dataset.id); }
  });
}
function closeList() { $("#npOverlay")?.remove(); }

/* ---------------- listener per active chat ---------------- */
function attach(chatId) {
  P.unsub?.(); P.unsub = null; P.failed = false; P.pins = new Map(); P.loaded = false; P.error = ""; P.index = 0; P.chatId = chatId;
  renderBar();
  if (!chatId || !window.netChatDB) return;
  P.unsub = F.onSnapshot(F.collection(window.netChatDB, "chats", chatId, "pins"), (snap) => {
    if (P.chatId !== chatId) return;
    P.pins = new Map(snap.docs.map((d) => [d.id, { ...d.data(), messageId: d.id }])); P.loaded = true; P.error = "";
    renderBar(); $("#npOverlay")?._paint?.();
  }, (err) => { console.warn("Pins listener:", err); P.loaded = true; P.failed = true; P.error = err.code === "permission-denied" ? "Pinned messages need the updated firestore.rules." : "Pinned messages could not be loaded."; renderBar(); $("#npOverlay")?._paint?.(); });
}
function sync() {
  const id = active().conversationId || null;
  const cs = $("#chatScreen"); const chatOpen = !!cs && cs.style.display !== "none" && getComputedStyle(cs).display !== "none";
  const want = chatOpen ? id : null;
  if (want !== P.chatId) attach(want);
}
setInterval(sync, 800);                                   // cheap id comparison; the app has no chat-open event
window.addEventListener("netchat:messages-rendered", () => { sync();
  // A brand-new private chat has no chat document until the first message, so the first listen is refused. Listen again once it exists.
  if (P.failed && P.chatId && (window.currentChatSnapshotDocs || []).some((d) => !d.metadata?.hasPendingWrites)) attach(P.chatId);
  renderBar(); $("#npOverlay")?._paint?.(); });
