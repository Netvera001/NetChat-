/* User-side half of the NetChat administration system (Spark-compatible, no Cloud Functions).
 *  - Account restrictions: shows suspended/banned accounts a clear notice with an appeal form.
 *    Sending is ALSO blocked by Firestore rules (notRestricted()), not only by this screen.
 *  - Notices: official NetChat announcements, support replies, warnings and report updates, shown as an
 *    "NetChat" row at the top of the chat list and a notices screen using the existing nc-* components. */
import {
  doc, collection, query, orderBy, limit, onSnapshot, updateDoc, addDoc, serverTimestamp
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined">${n}</span>`;
const ms = (v) => v?.toMillis ? v.toMillis() : v ? new Date(v).getTime() || 0 : 0;
const fmt = (v) => ms(v) ? new Date(ms(v)).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "";
const renderers = (window.netChatFeatureRenderers = window.netChatFeatureRenderers || {});
let notices = [], lastSeen = new Set(), first = true, restriction = null, timer = null;

function toast(m) { const t = document.querySelector("#nxToast"); if (!t) return; t.textContent = m; t.classList.add("show"); setTimeout(() => t.classList.remove("show"), 3200); }

/* ---------- restriction gate ---------- */
function activeRestriction(r) {
  if (!r) return null;
  if (r.status === "banned") return r;
  if (r.status === "suspended" && ms(r.until) > Date.now()) return r;
  return null;
}
function showGate() {
  document.getElementById("nxcRestrict")?.remove(); clearTimeout(timer);
  const r = activeRestriction(restriction); if (!r) return;
  const el = document.createElement("div"); el.id = "nxcRestrict"; el.className = "nxc-gate";
  el.innerHTML = `<div class="nxc-gate-card" role="alertdialog" aria-modal="true">${icon(r.status === "banned" ? "block" : "pause_circle")}<h2>${r.status === "banned" ? "Your account has been restricted" : "Your account is suspended"}</h2><p>${esc(r.reason || "")}</p>${r.status === "suspended" ? `<p class="nxc-note">Suspension ends ${fmt(r.until)}.</p>` : ""}<p class="nxc-note">While restricted you cannot send messages. If you think this is a mistake, you can appeal.</p>
  <form id="nxcAppeal" class="nc-form"><label>Appeal<textarea name="m" rows="4" maxlength="1000" placeholder="Explain why this decision should be reviewed"></textarea></label><p class="nxc-error" id="nxcAppealErr" hidden></p><button class="nc-btn" type="submit">Send appeal</button></form><button class="nc-btn secondary" id="nxcOut">Log out</button></div>`;
  document.body.appendChild(el);
  el.querySelector("#nxcOut").onclick = () => document.getElementById("logoutBtn")?.click();
  el.querySelector("#nxcAppeal").onsubmit = async (e) => {
    e.preventDefault(); const m = e.target.m.value.trim(), err = el.querySelector("#nxcAppealErr");
    if (m.length < 10) { err.hidden = false; err.textContent = "Please write at least 10 characters."; return; }
    try { await addDoc(collection(window.netChatDB, "appeals"), { uid: window.netChatAuthUser.uid, message: m, status: "pending", createdAt: serverTimestamp() }); e.target.innerHTML = `<p>Your appeal was received. A moderator will review it.</p>`; }
    catch { err.hidden = false; err.textContent = "Your appeal could not be sent right now. Please try again later."; }
  };
  if (r.status === "suspended") timer = setTimeout(showGate, Math.max(1000, Math.min(ms(r.until) - Date.now() + 500, 2 ** 31 - 1)));
}

/* ---------- notices ---------- */
const unread = () => notices.filter((n) => !n.read).length;
function ensureRow() {
  const list = document.getElementById("chatList"); if (!list) return;
  let row = list.querySelector(".nxc-notice-row");
  if (!notices.length) { row?.remove(); return; }
  const html = `${icon("verified")}<b>NetChat</b><span>${esc(notices[0].title)}</span>${unread() ? `<span class="nxc-badge">${unread()}</span>` : ""}`;
  if (!row) { row = document.createElement("button"); row.type = "button"; row.className = "nxc-archive-row nxc-notice-row"; row.onclick = () => window.netChatOpenFeature("notices"); list.prepend(row); }
  if (row.innerHTML !== html) row.innerHTML = html;
  if (list.firstElementChild !== row) list.prepend(row);
}
renderers.notices = async (body) => {
  const draw = () => {
    body.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("verified")}</div><div><h3>NetChat notices</h3><p>Official announcements and messages from the NetChat team.</p></div></div>${notices.length ? notices.map((n) => `<article class="nc-form" style="border-left:3px solid #9d4edd"><small>${esc(n.fromName || "NetChat")} · ${fmt(n.createdAt)}${n.read ? "" : " · new"}</small><b>${esc(n.title)}</b><p style="margin:0;white-space:pre-wrap">${esc(n.body)}</p></article>`).join("") : `<div class="nc-empty">${icon("notifications")}<h3>No notices</h3><p>Announcements and support replies will appear here.</p></div>`}`;
  };
  draw();
  window.addEventListener("nxc:notices", () => body.isConnected && draw());
  const uid = window.netChatAuthUser?.uid;
  for (const n of notices.filter((x) => !x.read).slice(0, 20)) updateDoc(doc(window.netChatDB, "user", uid, "notices", n.id), { read: true }).catch(() => {});
};

(async () => {
  try { await window.netChatUserReady; } catch {}
  const uid = window.netChatAuthUser?.uid, db = window.netChatDB; if (!uid || !db) return;
  onSnapshot(doc(db, "accountRestrictions", uid), (s) => {
    restriction = s.exists() ? s.data() : null; showGate();
    if (restriction?.status === "warned" && !sessionStorage.getItem("nxc-warned")) { sessionStorage.setItem("nxc-warned", "1"); toast("You have a new warning from NetChat. See NetChat notices."); }
  }, () => {});
  onSnapshot(query(collection(db, "user", uid, "notices"), orderBy("createdAt", "desc"), limit(30)), (s) => {
    notices = s.docs.map((d) => ({ id: d.id, ...d.data() })).filter((n) => ms(n.createdAt) || n.createdAt === null);
    if (!first) notices.filter((n) => !n.read && !lastSeen.has(n.id)).slice(0, 1).forEach((n) => toast(`NetChat: ${n.title}`));
    first = false; lastSeen = new Set(notices.map((n) => n.id));
    ensureRow(); window.dispatchEvent(new Event("nxc:notices"));
  }, () => {});
  const list = document.getElementById("chatList");
  if (list) new MutationObserver(() => { if (notices.length && list.firstElementChild?.className?.indexOf("nxc-notice-row") < 0) ensureRow(); }).observe(list, { childList: true });
})();
