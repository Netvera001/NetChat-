/* NetChat v2.4.1 — completion layer.
 * Registers feature screens (rendered by the existing feature-screen shell in script.js, so they
 * share its header, back button, spacing and nc-* components) for: Help Center, Contact Support,
 * Report a Problem, Storage & Data, Change Password, Account Information, Archived Chats,
 * Achievements + Invitations, Export Chat Data and Clear Web Cache.
 * It also adds the Archived row to the chat list and the media auto-download / Data Saver policy.
 * Authentication code is NOT modified: password change uses the signed-in Auth user's own
 * reauthenticate + updatePassword calls.
 */
import { app, passwordProblems } from "./firebase-core.js";
import * as ACH from "./netchat-achievements.js";
import { auth } from "./firebase-core.js";
import {
  doc, getDoc, getDocs, setDoc, deleteDoc, updateDoc, addDoc, collection, query, where, onSnapshot, serverTimestamp, writeBatch, getCountFromServer
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
import { EmailAuthProvider, reauthenticateWithCredential, updatePassword } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";

const APP_VERSION = "2.4.1";
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined">${n}</span>`;
const me = () => window.netChatAuthUser?.uid;
const db = () => window.netChatDB;
const pref = (k, d) => { try { const v = localStorage.getItem("nx:" + k); return v === null ? d : JSON.parse(v); } catch { return d; } };
const fmtBytes = (b) => !b ? "0 B" : b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(2)} GB`;
const fmtDate = (ms) => ms ? new Date(ms).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" }) : "";
const toMs = (v) => v?.toMillis ? v.toMillis() : v ? new Date(v).getTime() || 0 : 0;
const toast = (m) => window.netChatToast?.(m) || document.querySelector("#nxToast") && (() => { const t = document.querySelector("#nxToast"); t.textContent = m; t.classList.add("show"); setTimeout(() => t.classList.remove("show"), 2400); })();

const renderers = (window.netChatFeatureRenderers = window.netChatFeatureRenderers || {});
async function ready() { try { await window.netChatUserReady; } catch {} if (!me() || !db()) throw new Error("Please sign in to use this feature."); }

/* ================= confirm dialog (feature-shell styled) ================= */
function confirmBox(host, title, text, label = "Confirm") {
  return new Promise((resolve) => {
    const wrap = document.createElement("div");
    wrap.className = "nxc-confirm";
    wrap.innerHTML = `<div class="nxc-confirm-card" role="alertdialog" aria-modal="true"><h3>${esc(title)}</h3><p>${esc(text)}</p><div class="nxc-row"><button class="nc-btn secondary" data-no>Cancel</button><button class="nc-btn danger" data-yes>${esc(label)}</button></div></div>`;
    host.appendChild(wrap);
    wrap.addEventListener("click", (e) => {
      if (e.target.closest("[data-yes]")) { wrap.remove(); resolve(true); }
      else if (e.target === wrap || e.target.closest("[data-no]")) { wrap.remove(); resolve(false); }
    });
  });
}

/* ================= Help Center ================= */
const GUIDES = [
  ["Getting started", "Create your account", "Sign up with your email, then open the verification link we send you. You can use NetChat once your email is verified. Add your name, photo and About text from Settings → My Profile."],
  ["Getting started", "Find people and start a chat", "Open the contacts or search area, find a person by name or NetChat ID, send a contact request, and start a conversation once they accept."],
  ["Messaging", "Reply, react, edit, forward, delete and star", "Press and hold a message to open its actions. You can reply, react with an emoji, forward, star, edit your own message, or delete. Delete for me hides it only for you; delete for everyone is available on your own messages."],
  ["Messaging", "Disappearing messages", "Open a chat's menu and choose Disappearing messages. In groups, the setting applies to new messages for everyone. In private chats, a change needs the other person's approval. Messages sent before you switched it on are not affected. Expired messages are hidden immediately and removed from the server shortly after."],
  ["Messaging", "Polls", "Use the attachment menu to create a poll with 2–8 options, optionally allowing multiple answers and a closing time. Tap an option to vote; tap it again to remove your vote."],
  ["Groups", "Create and manage groups", "Choose New group, pick contacts, give it a name and optional photo. Group admins can manage members and who may add others. Your Group Invitations privacy setting controls who may add you to groups."],
  ["Privacy", "Who can see what", "Settings → Privacy lets you choose who sees your last seen and profile photo, turn read receipts and typing indicators on or off, manage blocked people and set who can add you to groups. Turning read receipts off means you also won't send them."],
  ["Security", "Change your password", "Settings → Account → Change Password. You'll confirm your current password first. If you forgot it, use the reset link on the sign-in page."],
  ["Notifications", "Sounds and vibration", "Settings → Notifications controls message and group sounds, individual sound cues, and vibration (Default, Long or Off). Vibration needs a device and browser that support it; most Android browsers do, iPhone browsers do not."],
  ["Media", "Sending photos, videos and files", "Use the attachment button in a chat to pick photos, videos or files, add a caption and send. Tap a photo or video to open the viewer."],
  ["Media", "Auto-download and Data Saver", "Settings → Storage & Data controls whether photos and videos load automatically (All, Photos Only, Wi-Fi Only, Never). Held media shows a Download button. Wi-Fi Only relies on the browser reporting your connection type; if it doesn't, media loads normally."],
  ["Storage", "Manage your attachments", "Settings → Storage & Data → Calculate Media Usage shows the attachments in your chats, grouped by type. You can remove attachments you sent. Removing an attachment removes it from the message; it cannot free space on your phone's own storage."],
  ["Storage", "Archived chats", "Swipe a chat left or press and hold, then choose Archive. Archived chats live under Archived at the top of your chat list. You can open them, send and receive messages there, and restore them at any time."],
  ["Troubleshooting", "Messages or media not loading", "Check your connection, make sure your email is verified, and try Settings → Storage & Data → Clear Web Cache. Then reload the app."],
  ["Troubleshooting", "Voting or sending fails", "Make sure you are in a conversation you belong to and are online. If it continues, use Report a Problem and describe what you tapped and what happened."]
];
renderers.help = async (body, h) => {
  const cats = [...new Set(GUIDES.map((g) => g[0]))];
  body.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("menu_book")}</div><div><h3>Help Center</h3><p>Guides for everything in NetChat.</p></div></div>
  <div class="nc-form"><label>Search guides<input id="nxcHelpSearch" type="search" placeholder="Search e.g. polls, privacy, archive" autocomplete="off"></label></div>
  <div id="nxcHelpList">${cats.map((c) => `<section class="nxc-section" data-cat><h4>${esc(c)}</h4>${GUIDES.filter((g) => g[0] === c).map((g) => `<details class="nxc-guide"><summary>${esc(g[1])}</summary><p>${esc(g[2])}</p></details>`).join("")}</section>`).join("")}</div>
  <div id="nxcHelpEmpty" class="nc-empty" hidden>${icon("search_off")}<h3>No guides found</h3><p>Try different words, or contact support.</p><button class="nc-btn" data-open-support>Contact support</button></div>
  <div class="nxc-row"><button class="nc-btn secondary" data-open-support>Contact support</button><button class="nc-btn secondary" data-open-report>Report a problem</button></div>`;
  const input = body.querySelector("#nxcHelpSearch");
  input.addEventListener("input", () => {
    const term = input.value.trim().toLowerCase(); let shown = 0;
    body.querySelectorAll(".nxc-guide").forEach((d) => { const hit = !term || d.textContent.toLowerCase().includes(term); d.hidden = !hit; if (hit) shown++; if (term && hit) d.open = true; });
    body.querySelectorAll("[data-cat]").forEach((s) => { s.hidden = ![...s.querySelectorAll(".nxc-guide")].some((d) => !d.hidden); });
    body.querySelector("#nxcHelpEmpty").hidden = shown > 0;
  });
  body.addEventListener("click", (e) => {
    if (e.target.closest("[data-open-support]")) window.netChatOpenFeature("support");
    if (e.target.closest("[data-open-report]")) window.netChatOpenFeature("report");
  });
};

/* ================= Support + Report ================= */
const CATEGORIES = [["account", "Account"], ["messaging", "Messaging"], ["groups", "Groups"], ["privacy", "Privacy"], ["media", "Photos, videos & files"], ["notifications", "Notifications"], ["calls", "Calls"], ["other", "Something else"]];
function supportForm(kind) {
  return async (body) => {
    await ready();
    const isReport = kind === "problem";
    body.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon(isReport ? "flag" : "support_agent")}</div><div><h3>${isReport ? "Report a problem" : "Contact NetChat Support"}</h3><p>${isReport ? "Tell us what went wrong. Your app version and browser are attached to help us fix it." : "Send a request to the NetChat team. Requests are stored securely against your account."}</p></div></div>
    <form class="nc-form" id="nxcSupportForm" novalidate>
      <label>Subject<input name="subject" maxlength="120" required placeholder="${isReport ? "What went wrong?" : "How can we help?"}"></label>
      <label>Category<select name="category">${CATEGORIES.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></label>
      <label>Description<textarea name="description" rows="6" maxlength="2000" required placeholder="${isReport ? "Steps you took, what you expected and what happened" : "Describe your question or request"}"></textarea><small id="nxcCount">0 / 2000</small></label>
      <p class="nxc-error" id="nxcFormError" role="alert" hidden></p>
      <button class="nc-btn" type="submit">${isReport ? "Submit report" : "Send request"}</button>
    </form><div id="nxcMine"></div>`;
    const form = body.querySelector("#nxcSupportForm"), err = body.querySelector("#nxcFormError");
    form.description.addEventListener("input", () => { body.querySelector("#nxcCount").textContent = `${form.description.value.length} / 2000`; });
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const subject = form.subject.value.trim(), description = form.description.value.trim();
      const problem = subject.length < 3 ? "Enter a subject of at least 3 characters." : description.length < 10 ? "Describe the issue in at least 10 characters." : "";
      err.hidden = !problem; err.textContent = problem; if (problem) return;
      const btn = form.querySelector("button[type=submit]"); btn.disabled = true; btn.textContent = "Sending…";
      try {
        const send = () => addDoc(collection(db(), "supportRequests"), { uid: me(), email: window.netChatAuthUser?.email || "", kind, subject, category: form.category.value, description, appVersion: APP_VERSION, userAgent: navigator.userAgent.slice(0, 300), status: "open", createdAt: serverTimestamp() });
        try { await send(); }
        catch (first) {
          // A stale sign-in token (e.g. e-mail verified in another tab) is rejected by the rules as "unverified".
          // Refresh the token once and retry before reporting failure.
          if (first && first.code === "permission-denied" && window.netChatAuthUser?.getIdToken) { await window.netChatAuthUser.reload?.(); await window.netChatAuthUser.getIdToken(true); await send(); } else throw first;
        }
        body.innerHTML = `<div class="nc-empty">${icon("check_circle")}<h3>${isReport ? "Report received" : "Request received"}</h3><p>Your request has been submitted successfully. Our support team will review it.</p><button class="nc-btn" data-done>Done</button></div>`;
        body.querySelector("[data-done]").onclick = () => window.netChatCloseFeature();
      } catch (error) {
        console.error("Support submission failed:", error);
        err.hidden = false; err.textContent = (error && (error.code === "unavailable" || error.code === "deadline-exceeded" || navigator.onLine === false)) ? "Unable to connect. Please check your internet connection and try again." : (error && error.code === "permission-denied") ? "Your account could not submit this request. Please check your account status or contact support." : "Your request could not be submitted right now. Please try again later.";
        btn.disabled = false; btn.textContent = isReport ? "Submit report" : "Send request";
      }
    });
    try {
      const STATUS = { open: "New", pending: "Pending", in_progress: "In progress", resolved: "Resolved", closed: "Closed" };
      const snap = await getDocs(query(collection(db(), "supportRequests"), where("uid", "==", me())));
      const mine = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((d) => d.kind === kind).sort((a, b) => toMs(b.createdAt) - toMs(a.createdAt)).slice(0, 5);
      if (mine.length) {
        // Only replies marked internal:false are readable by the user (enforced by Firestore rules).
        const withReplies = await Promise.all(mine.map(async (m) => {
          try { const r = await getDocs(query(collection(db(), "supportRequests", m.id, "replies"), where("internal", "==", false))); return { ...m, replies: r.docs.map((x) => x.data()).sort((a, b) => toMs(a.createdAt) - toMs(b.createdAt)) }; } catch { return { ...m, replies: [] }; }
        }));
        body.querySelector("#nxcMine").innerHTML = `<h4 class="nxc-h">Your recent ${isReport ? "reports" : "requests"}</h4><div class="nc-list">${withReplies.map((m) => `<article class="nc-list-card" style="flex-wrap:wrap"><div class="nc-avatar">${icon(isReport ? "flag" : "mail")}</div><div class="nc-list-copy"><b>${esc(m.subject)}</b><p>${esc(STATUS[m.status] || m.status)} · ${fmtDate(toMs(m.createdAt))}${m.replies.length ? ` · ${m.replies.length} repl${m.replies.length === 1 ? "y" : "ies"}` : ""}</p></div>${m.replies.map((r) => `<div style="flex-basis:100%;margin:6px 0 0 52px;padding:8px 12px;border-radius:12px;background:rgba(34,228,255,.08)"><small>${esc(r.authorName || "NetChat Support")} · ${fmtDate(toMs(r.createdAt))}</small><p style="margin:2px 0 0;white-space:pre-wrap">${esc(r.body)}</p></div>`).join("")}</article>`).join("")}</div>`;
      }
    } catch {}
  };
}
renderers.support = supportForm("support");
renderers.report = supportForm("problem");

/* ================= Account information + Change password ================= */
renderers.accountInfo = async (body) => {
  await ready();
  const u = window.netChatAuthUser, p = window.netChatUserData || {};
  const rows = [
    ["person", "Name", p.userFullname], ["badge", "NetChat ID", p.netChatID], ["mail", "Email", u.email],
    ["verified", "Email verified", u.emailVerified ? "Yes" : "No"], ["info", "About", p.about || "—"],
    ["calendar_month", "Joined", u.metadata?.creationTime ? new Date(u.metadata.creationTime).toLocaleString() : "—"],
    ["login", "Last sign-in", u.metadata?.lastSignInTime ? new Date(u.metadata.lastSignInTime).toLocaleString() : "—"],
    ["devices", "This device", navigator.userAgent.replace(/\s*\(.*?\)\s*/, " ").slice(0, 90)]
  ];
  body.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("badge")}</div><div><h3>Account information</h3><p>Details from your signed-in account. Only this device's session is shown; NetChat does not keep a list of other devices.</p></div></div>
  <div class="nc-list">${rows.map(([i, l, v]) => `<article class="nc-list-card"><div class="nc-avatar">${icon(i)}</div><div class="nc-list-copy"><b>${esc(l)}</b><p>${esc(v || "—")}</p></div></article>`).join("")}</div>`;
};

renderers.changePassword = async (body) => {
  await ready();
  const user = window.netChatAuthUser;
  const hasPassword = (user.providerData || []).some((x) => x.providerId === "password");
  if (!hasPassword) { body.innerHTML = `<div class="nc-empty">${icon("lock")}<h3>No password on this account</h3><p>You sign in with another provider, so there is no NetChat password to change.</p></div>`; return; }
  body.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("password")}</div><div><h3>Change password</h3><p>Confirm your current password, then choose a new one. Passwords are handled by Firebase Authentication and never stored by NetChat.</p></div></div>
  <form class="nc-form" id="nxcPw" novalidate>
    <label>Current password<input name="current" type="password" autocomplete="current-password" required></label>
    <label>New password<input name="next" type="password" autocomplete="new-password" required></label>
    <label>Confirm new password<input name="confirm" type="password" autocomplete="new-password" required></label>
    <p class="nxc-error" id="nxcPwErr" role="alert" hidden></p>
    <button class="nc-btn" type="submit">Update password</button></form>`;
  const form = body.querySelector("#nxcPw"), err = body.querySelector("#nxcPwErr");
  const fail = (m) => { err.hidden = false; err.textContent = m; };
  form.addEventListener("submit", async (e) => {
    e.preventDefault(); err.hidden = true;
    const { current, next, confirm } = Object.fromEntries(new FormData(form));
    if (!current) return fail("Enter your current password.");
    const issues = typeof passwordProblems === "function" ? passwordProblems(next) : (next.length < 8 ? ["Use at least 8 characters."] : []);
    if (issues.length) return fail(Array.isArray(issues) ? issues[0] : String(issues));
    if (next !== confirm) return fail("The new passwords do not match.");
    if (next === current) return fail("Choose a password different from the current one.");
    const btn = form.querySelector("button[type=submit]"); btn.disabled = true; btn.textContent = "Updating…";
    try {
      await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, current));
      await updatePassword(user, next);
      form.reset(); btn.textContent = "Update password"; btn.disabled = false;
      toast("Password updated");
    } catch (error) {
      const map = { "auth/wrong-password": "Your current password is incorrect.", "auth/invalid-credential": "Your current password is incorrect.", "auth/too-many-requests": "Too many attempts. Wait a few minutes and try again.", "auth/weak-password": "That password is too weak.", "auth/requires-recent-login": "Please sign out and sign in again, then retry.", "auth/network-request-failed": "Network error. Check your connection." };
      fail(map[error.code] || "Could not update the password. Try again.");
      btn.disabled = false; btn.textContent = "Update password";
    }
  });
};

/* ================= Cache clearing ================= */
renderers.clearCache = async (body) => {
  body.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("delete")}</div><div><h3>Clear web cache</h3><p>Removes cached app files and media stored by this browser. You stay signed in and your messages are not touched.</p></div></div><button class="nc-btn" id="nxcClear">Clear cache</button><p id="nxcClearResult" class="nxc-note"></p>`;
  body.querySelector("#nxcClear").onclick = async (e) => {
    const btn = e.currentTarget; btn.disabled = true;
    const out = body.querySelector("#nxcClearResult");
    try {
      const before = (await navigator.storage?.estimate?.())?.usage ?? null;
      let removed = 0;
      if ("caches" in window) for (const k of await caches.keys()) { if (await caches.delete(k)) removed++; }
      const after = (await navigator.storage?.estimate?.())?.usage ?? null;
      out.textContent = !("caches" in window) ? "This browser has no Cache Storage to clear." : `Cleared ${removed} cache${removed === 1 ? "" : "s"}.${before != null && after != null && before > after ? ` About ${fmtBytes(before - after)} freed.` : ""} Reload the app to fetch fresh files.`;
    } catch (error) { out.textContent = "The cache could not be cleared in this browser."; }
    btn.disabled = false;
  };
};

/* ================= Chat data export ================= */
window.netChatExportChatData = async function exportChatData() {
  await ready();
  toast("Preparing export…");
  const uid = me();
  const chats = await getDocs(query(collection(db(), "chats"), where("participants", "array-contains", uid)));
  const out = { exportedAt: new Date().toISOString(), appVersion: APP_VERSION, account: { uid, netChatID: window.netChatUserData?.netChatID || null, name: window.netChatUserData?.userFullname || null }, note: "Your own messages include text. Other participants' messages include metadata only.", chats: [] };
  for (const c of chats.docs) {
    const d = c.data();
    const msgs = await getDocs(collection(db(), "chats", c.id, "messages"));
    out.chats.push({
      id: c.id, type: d.isGroup || d.type === "group" ? "group" : "private", name: d.groupName || d.name || null, participants: d.participants || [],
      messages: msgs.docs.map((m) => { const x = m.data(); const own = x.senderId === uid; return { id: m.id, sentAt: toMs(x.timestamp) ? new Date(toMs(x.timestamp)).toISOString() : null, from: own ? "me" : x.senderId, type: x.type || "message", ...(own ? { text: x.text || "" } : {}), attachments: (x.media || []).map((a) => ({ kind: a.resourceType, bytes: a.bytes || null, name: a.fileName || null })), starredByMe: !!x.stars?.[uid] };
      }).sort((a, b) => (a.sentAt || "").localeCompare(b.sentAt || ""))
    });
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: "application/json" }));
  const a = document.createElement("a"); a.href = url; a.download = `netchat-chat-export-${new Date().toISOString().slice(0, 10)}.json`; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast(`Exported ${out.chats.length} chat${out.chats.length === 1 ? "" : "s"}`);
};

/* ================= Storage & data ================= */
const KINDS = { image: ["Photos", "photo_library"], video: ["Videos", "videocam"], audio: ["Audio", "mic"], other: ["Other files", "description"] };
const kindOf = (m) => (m.resourceType === "image" || m.resourceType === "video" || m.resourceType === "audio") ? m.resourceType : "other";
async function collectAttachments() {
  const uid = me(), items = [];
  const chats = await getDocs(query(collection(db(), "chats"), where("participants", "array-contains", uid)));
  for (const c of chats.docs) {
    const snap = await getDocs(collection(db(), "chats", c.id, "messages"));
    snap.docs.forEach((m) => { const d = m.data(); (d.media || []).forEach((media, index) => { if (!media || !(media.url || media.secure_url)) return; items.push({ key: `${c.id}/${m.id}/${index}`, chatId: c.id, messageId: m.id, index, media, kind: kindOf(media), bytes: Number(media.bytes) || 0, mine: d.senderId === uid, at: toMs(d.timestamp) }); }); });
  }
  return items;
}
renderers.storage = async (body, h) => {
  await ready();
  body.innerHTML = `<div class="nc-loading">${icon("progress_activity")} Calculating from your attachment records…</div>`;
  let items = await collectAttachments(), view = null;
  const selected = new Set();
  const draw = () => view ? drawCategory() : drawOverview();
  function drawOverview() {
    const total = items.reduce((s, i) => s + i.bytes, 0), unknown = items.filter((i) => !i.bytes).length;
    const by = Object.fromEntries(Object.keys(KINDS).map((k) => [k, items.filter((i) => i.kind === k)]));
    const colours = { image: "#00f0ff", video: "#9d4edd", audio: "#34d399", other: "#fbbf24" };
    body.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("pie_chart")}</div><div><h3>${items.length} attachment${items.length === 1 ? "" : "s"}</h3><p>${fmtBytes(total)} known${unknown ? ` · ${unknown} without size information` : ""}. This counts attachments in your chats, not your device's free space.</p></div></div>
    <div class="nxc-meter" role="img" aria-label="Attachment usage by type">${Object.keys(KINDS).map((k) => { const b = by[k].reduce((s, i) => s + i.bytes, 0); return total && b ? `<i style="width:${(b / total * 100).toFixed(2)}%;background:${colours[k]}"></i>` : ""; }).join("")}</div>
    <div class="nc-list">${Object.entries(KINDS).map(([k, [label, ic]]) => { const list = by[k], b = list.reduce((s, i) => s + i.bytes, 0); return `<button class="nc-list-card nxc-cat" data-cat="${k}"><div class="nc-avatar" style="color:${colours[k]}">${icon(ic)}</div><div class="nc-list-copy"><b>${label}</b><p>${list.length} item${list.length === 1 ? "" : "s"} · ${fmtBytes(b)}</p></div>${icon("chevron_right")}</button>`; }).join("")}</div>
    <p class="nxc-note">You can remove attachments you sent. Files received from others can only be removed by their sender. Removing an attachment takes it out of the message but does not delete the conversation.</p>`;
  }
  function drawCategory() {
    const [label] = KINDS[view];
    const list = items.filter((i) => i.kind === view).sort((a, b) => b.at - a.at);
    body.innerHTML = `<div class="nxc-toolbar"><button class="nc-btn secondary" data-back>${icon("arrow_back")} Back</button><span>${selected.size} selected</span></div>
    <h4 class="nxc-h">${label} (${list.length})</h4>
    ${list.length ? `<div class="${view === "image" || view === "video" ? "nxc-grid" : "nc-list"}">${list.map((i) => thumb(i)).join("")}</div>` : `<div class="nc-empty">${icon("inbox")}<h3>Nothing here</h3><p>No ${label.toLowerCase()} in your chats.</p></div>`}
    <div class="nxc-row"><button class="nc-btn secondary" data-selmine ${list.some((i) => i.mine) ? "" : "disabled"}>Select all mine</button><button class="nc-btn danger" data-del ${selected.size ? "" : "disabled"}>Delete selected</button></div>`;
  }
  function thumb(i) {
    const url = i.media.url || i.media.secure_url, name = i.media.fileName || `${KINDS[i.kind][0].slice(0, -1)}`;
    const check = `<input type="checkbox" data-key="${esc(i.key)}" ${selected.has(i.key) ? "checked" : ""} ${i.mine ? "" : "disabled"} aria-label="Select ${esc(name)}">`;
    if (i.kind === "image") return `<label class="nxc-tile"><img src="${esc(url)}" alt="" loading="lazy">${check}<small>${fmtBytes(i.bytes)}</small></label>`;
    if (i.kind === "video") return `<label class="nxc-tile nxc-tile-video"><video src="${esc(url)}#t=0.1" preload="metadata" muted playsinline></video>${check}<small>${fmtBytes(i.bytes)}</small></label>`;
    return `<label class="nc-list-card"><div class="nc-avatar">${icon(KINDS[i.kind][1])}</div><div class="nc-list-copy"><b>${esc(name)}</b><p>${fmtBytes(i.bytes)} · ${fmtDate(i.at)}${i.mine ? "" : " · received"}</p></div>${check}</label>`;
  }
  async function deleteSelected() {
    const chosen = items.filter((i) => selected.has(i.key) && i.mine);
    if (!chosen.length) return;
    if (!(await confirmBox(body, "Delete attachments?", `Remove ${chosen.length} attachment${chosen.length === 1 ? "" : "s"} from your messages. This cannot be undone. Conversations are not deleted.`, "Delete"))) return;
    const byMessage = new Map();
    chosen.forEach((i) => { const k = `${i.chatId}/${i.messageId}`; (byMessage.get(k) || byMessage.set(k, []).get(k)).push(i); });
    let ok = 0, failed = 0;
    for (const [k, group] of byMessage) {
      const [chatId, messageId] = k.split("/");
      try {
        const ref = doc(db(), "chats", chatId, "messages", messageId);
        const snap = await getDoc(ref); if (!snap.exists()) continue;
        const data = snap.data(); const drop = new Set(group.map((g) => g.index));
        const remaining = (data.media || []).filter((_, idx) => !drop.has(idx));
        const patch = { media: remaining };
        if (!remaining.length && !String(data.text || "").trim()) { patch.deleted = true; }
        await updateDoc(ref, patch); ok += group.length;
      } catch (error) { console.error("Attachment removal failed", error); failed += group.length; }
    }
    selected.clear();
    if (failed) toast(`${ok} removed, ${failed} could not be removed`); else toast(`${ok} attachment${ok === 1 ? "" : "s"} removed`);
    items = await collectAttachments(); draw();
  }
  body.addEventListener("click", (e) => {
    const cat = e.target.closest("[data-cat]"); if (cat) { view = cat.dataset.cat; selected.clear(); draw(); return; }
    if (e.target.closest("[data-back]")) { view = null; selected.clear(); draw(); return; }
    if (e.target.closest("[data-selmine]")) { items.filter((i) => i.kind === view && i.mine).forEach((i) => selected.add(i.key)); draw(); return; }
    if (e.target.closest("[data-del]")) deleteSelected();
  });
  body.addEventListener("change", (e) => { const c = e.target.closest("input[data-key]"); if (!c) return; c.checked ? selected.add(c.dataset.key) : selected.delete(c.dataset.key); const n = body.querySelector(".nxc-toolbar span"); if (n) n.textContent = `${selected.size} selected`; const d = body.querySelector("[data-del]"); if (d) d.disabled = !selected.size; });
  draw();
};

/* ================= Archived chats (real, list-based, fully usable) ================= */
const live = { archived: new Map(), chats: new Map(), profiles: new Map(), subscribed: false };
function subscribe() {
  if (live.subscribed || !me() || !db()) return; live.subscribed = true;
  onSnapshot(collection(db(), "user", me(), "archivedChats"), (s) => { live.archived = new Map(s.docs.filter((d) => !d.data().deletedAt).map((d) => [d.id, d.data()])); window.dispatchEvent(new Event("nxc:archive")); }, (e) => console.warn("archive listener", e));
  onSnapshot(query(collection(db(), "chats"), where("participants", "array-contains", me())), (s) => { live.chats = new Map(s.docs.map((d) => [d.id, d.data()])); window.dispatchEvent(new Event("nxc:archive")); }, (e) => console.warn("chats listener", e));
}
const archivedIds = () => [...live.archived.keys()].filter((id) => live.chats.has(id) && !live.chats.get(id).groupDeleted);
const unreadOf = (id) => Number(live.chats.get(id)?.unreadCount?.[me()] || 0);
async function profileOf(uid) { if (!live.profiles.has(uid)) { const s = await getDoc(doc(db(), "user", uid)).catch(() => null); live.profiles.set(uid, s?.exists() ? s.data() : {}); } return live.profiles.get(uid); }
async function targetFor(chatId) {
  const d = live.chats.get(chatId); const group = d.isGroup || d.type === "group";
  if (group) return { ...d, uid: chatId, userFullname: d.groupName || d.name || "Group chat", profileImage: d.groupImage || "", isGroup: true, groupName: d.groupName || d.name || "Group chat" };
  const other = (d.participants || []).find((u) => u !== me()); const p = await profileOf(other);
  return { ...p, uid: other, isGroup: false };
}
renderers.archived = async (body, h) => {
  await ready(); subscribe();
  const draw = async () => {
    const ids = archivedIds().sort((a, b) => toMs(live.chats.get(b).lastMessageAt) - toMs(live.chats.get(a).lastMessageAt));
    const rows = await Promise.all(ids.map(async (id) => { const t = await targetFor(id); return { id, t, d: live.chats.get(id) }; }));
    body.innerHTML = `<div class="nc-hero"><div class="nc-hero-icon">${icon("archive")}</div><div><h3>Archived chats</h3><p>These chats stay fully active. Open one to keep messaging; new messages won't move it back to your inbox.</p></div></div>
    ${rows.length ? `<div class="nc-list">${rows.map(({ id, t, d }) => `<article class="nc-list-card nxc-arch" data-open="${esc(id)}" tabindex="0" role="button"><div class="nc-avatar">${t.profileImage ? `<img src="${esc(t.profileImage)}" alt="">` : icon(t.isGroup ? "groups" : "person")}</div><div class="nc-list-copy"><b>${esc(t.userFullname || "NetChat user")}</b><p>${esc(d.lastMessage || "No messages yet")}</p></div>${unreadOf(id) ? `<span class="nxc-badge">${unreadOf(id)}</span>` : ""}<button class="nc-btn secondary" data-restore="${esc(id)}">Restore</button></article>`).join("")}</div>` : h.empty("Nothing archived", "Swipe a chat left or press and hold it, then choose Archive.")}`;
  };
  const onChange = () => { if (body.isConnected) draw(); else window.removeEventListener("nxc:archive", onChange); };
  window.addEventListener("nxc:archive", onChange);
  body.onclick = async (e) => {
    const restore = e.target.closest("[data-restore]");
    if (restore) { e.stopPropagation(); restore.disabled = true; try { await deleteDoc(doc(db(), "user", me(), "archivedChats", restore.dataset.restore)); toast("Chat restored"); } catch (er) { console.error(er); toast("Could not restore chat"); restore.disabled = false; } return; }
    const row = e.target.closest("[data-open]"); if (!row) return;
    const target = await targetFor(row.dataset.open); window.netChatCloseFeature?.(); await window.netChatOpenConversation(target, row.dataset.open, { focus: true });
  };
  body.onkeydown = (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.matches("[data-open]")) { e.preventDefault(); e.target.click(); } };
  await draw();
};
/* "Archived" row at the top of the chat list, as in WhatsApp. */
function ensureArchiveRow() {
  const list = document.getElementById("chatList"); if (!list || !me()) return;
  const ids = archivedIds(); let row = list.querySelector(".nxc-archive-row");
  if (!ids.length) { row?.remove(); return; }
  const unread = ids.reduce((s, id) => s + unreadOf(id), 0);
  const html = `${icon("archive")}<b>Archived</b><span>${ids.length}</span>${unread ? `<span class="nxc-badge">${unread}</span>` : ""}`;
  if (!row) { row = document.createElement("button"); row.type = "button"; row.className = "nxc-archive-row"; row.onclick = () => window.netChatOpenFeature("archived"); list.prepend(row); }
  if (row.innerHTML !== html) row.innerHTML = html;
  if (list.firstElementChild !== row) list.prepend(row);
}
window.addEventListener("nxc:archive", ensureArchiveRow);
const chatListEl = document.getElementById("chatList");
if (chatListEl) new MutationObserver(() => { if (!chatListEl.querySelector(".nxc-archive-row") || chatListEl.firstElementChild?.className !== "nxc-archive-row") ensureArchiveRow(); }).observe(chatListEl, { childList: true });

/* ================= Achievements + invitations ================= */
const LEVEL_NAMES = { bronze: "Bronze", silver: "Silver", gold: "Gold", diamond: "Diamond" };
const rewards = { bronze: "Bronze badge", silver: "Silver badge", gold: "Gold badge", diamond: "Diamond badge" };
let cfgCache = null;
async function loadConfig() { if (!cfgCache) cfgCache = await (await fetch("achievements-config.json", { cache: "no-cache" })).json(); return cfgCache; }
/* Public invitation links ALWAYS use the real website, never localhost / the current address. */
const PUBLIC_SITE = "https://netvera001.github.io/NetChat-/";
function inviteLink(code) { return `${PUBLIC_SITE}index.html?ref=${encodeURIComponent(String(code || "").toUpperCase())}`; }
/* Default invitation wording (original NetChat text); the sender's own link is inserted automatically. */
const inviteMessage = (link) => `You're invited to join NetChat!

Stay connected with friends and family through simple, fast and convenient messaging and calling.

Join NetChat today and let's stay connected!

Register here: ${link}

We look forward to connecting with you on NetChat.`;

/* Outside NetChat: native share sheet (WhatsApp, Telegram, SMS …); otherwise copy the full message. */
async function shareExternally(code) {
  const link = inviteLink(code), text = inviteMessage(link);
  try { if (navigator.share) { await navigator.share({ title: "NetChat invitation", text }); return; } } catch (e) { if (e.name === "AbortError") return; }
  try { await navigator.clipboard.writeText(text); toast("Invitation message copied. Paste it into any app."); return; } catch {}
  try { const t = document.createElement("textarea"); t.value = text; t.style.cssText = "position:fixed;opacity:0"; document.body.appendChild(t); t.select(); const ok = document.execCommand("copy"); t.remove(); if (ok) { toast("Invitation message copied. Paste it into any app."); return; } } catch {}
  prompt("Copy your invitation:", text);
}

/* Contact selector: real contacts from user/{me}/contacts (accepted), profile data from user/{uid}. */
async function openInviteSelector(code, onSent) {
  const uid = me(); if (!uid) return;
  document.querySelector(".nxi-modal")?.remove();
  const modal = document.createElement("div");
  modal.className = "nxi-modal"; modal.setAttribute("role", "dialog"); modal.setAttribute("aria-modal", "true"); modal.setAttribute("aria-label", "Share invitation");
  modal.innerHTML = `<div class="nxi-sheet"><header class="nxi-sheet-head"><div><h3>Share invitation</h3><p>Choose who should receive your NetChat invitation.</p></div><button type="button" class="nxi-x" data-close aria-label="Close">${icon("close")}</button></header>
    <div class="nxi-toolbar"><button type="button" class="nxi-link" data-all disabled>Select all</button><span class="nxi-count" aria-live="polite">0 contacts selected</span></div>
    <div class="nxi-list" data-list><div class="nxi-state">${icon("progress_activity")}<span>Loading your contacts…</span></div></div>
    <footer class="nxi-sheet-foot"><button type="button" class="nxi-btn nxi-btn-primary" data-send disabled>${icon("send")}Send invitation</button><button type="button" class="nxi-btn" data-ext>${icon("ios_share")}Share outside NetChat</button></footer></div>`;
  document.body.appendChild(modal); document.documentElement.classList.add("nxi-lock");
  const close = () => { modal.remove(); document.documentElement.classList.remove("nxi-lock"); document.removeEventListener("keydown", onKey); };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  document.addEventListener("keydown", onKey);
  modal.addEventListener("click", (e) => { if (e.target === modal) close(); });
  modal.querySelector("[data-close]").onclick = close;
  modal.querySelector("[data-ext]").onclick = () => shareExternally(code);
  const list = modal.querySelector("[data-list]"), sendBtn = modal.querySelector("[data-send]"), allBtn = modal.querySelector("[data-all]"), countEl = modal.querySelector(".nxi-count");
  let people = [];
  try {
    const [cs, sent] = await Promise.all([getDocs(collection(db(), "user", uid, "contacts")), getDocs(collection(db(), "user", uid, "sentInvites"))]);
    const sentSet = new Set(sent.docs.map((d) => d.id));
    const ids = cs.docs.filter((d) => d.data().status === "accepted" && d.id !== uid).map((d) => d.id);
    const profiles = await Promise.all(ids.map((id) => getDoc(doc(db(), "user", id)).then((s) => (s.exists() ? { id, ...s.data() } : null)).catch(() => null)));
    people = profiles.filter(Boolean).map((p) => ({ id: p.id, name: p.userFullname || "NetChat user", nid: p.netChatID || "", img: /^https?:/.test(p.profileImage || "") ? p.profileImage : "default-avatar.png", invited: sentSet.has(p.id) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  } catch (e) { console.error("contacts failed", e); list.innerHTML = `<div class="nxi-state">${icon("error")}<span>Couldn't load your contacts. You can still share outside NetChat.</span></div>`; return; }
  if (!people.length) { list.innerHTML = `<div class="nxi-state">${icon("group")}<span>You have no NetChat contacts yet. Use “Share outside NetChat” to invite people.</span></div>`; return; }
  list.innerHTML = people.map((p) => `<label class="nxi-row${p.invited ? " is-invited" : ""}"><img src="${esc(p.img)}" alt="" width="44" height="44" loading="lazy"><span class="nxi-who"><b>${esc(p.name)}</b><small>${esc(p.nid)}</small></span>${p.invited ? `<span class="nxi-badge">Invited</span>` : `<input type="checkbox" value="${esc(p.id)}" aria-label="Select ${esc(p.name)}"><span class="nxi-check">${icon("check")}</span>`}</label>`).join("");
  const boxes = () => [...list.querySelectorAll("input[type=checkbox]")];
  const refresh = () => { const n = boxes().filter((b) => b.checked).length; countEl.textContent = `${n} contact${n === 1 ? "" : "s"} selected`; sendBtn.disabled = n === 0; sendBtn.lastChild.textContent = n ? `Send to ${n}` : "Send invitation"; const all = boxes().length && boxes().every((b) => b.checked); allBtn.textContent = all ? "Deselect all" : "Select all"; allBtn.disabled = !boxes().length; };
  list.addEventListener("change", refresh);
  allBtn.onclick = () => { const all = boxes().every((b) => b.checked); boxes().forEach((b) => (b.checked = !all)); refresh(); };
  refresh();
  sendBtn.onclick = async () => {
    const chosen = boxes().filter((b) => b.checked).map((b) => b.value); if (!chosen.length || sendBtn.disabled) return;
    sendBtn.disabled = true; allBtn.disabled = true;
    const prof = (await getDoc(doc(db(), "user", uid))).data() || {};
    const text = inviteMessage(inviteLink(prof.netChatID || code));
    const results = await Promise.allSettled(chosen.map((to) => {
      const b = writeBatch(db());
      b.set(doc(db(), "systemInbox", to, "items", "invite_" + uid), { type: "invitation", title: "NetChat invitation", body: text, fromUid: uid, createdAt: serverTimestamp(), read: false });
      b.set(doc(db(), "user", uid, "sentInvites", to), { to, createdAt: serverTimestamp() });
      return b.commit();
    }));
    const ok = results.filter((r) => r.status === "fulfilled").length, bad = results.length - ok;
    results.forEach((r, i) => { if (r.status === "rejected") console.warn("invite failed", chosen[i], r.reason?.code); else { const row = list.querySelector(`input[value="${CSS.escape(chosen[i])}"]`)?.closest(".nxi-row"); if (row) { row.classList.add("is-invited"); row.querySelector("input").remove(); row.querySelector(".nxi-check")?.remove(); row.insertAdjacentHTML("beforeend", `<span class="nxi-badge">Invited</span>`); } } });
    if (ok) onSent?.();
    toast(bad ? (ok ? `Sent to ${ok}. ${bad} could not be sent (already invited or no longer a contact).` : "Couldn't send. They may already have been invited, or are no longer contacts.") : `Invitation sent to ${ok} contact${ok === 1 ? "" : "s"}.`);
    refresh();
  };
}
renderers.achievements = async (body, h) => {
  await ready();
  body.innerHTML = `<div class="nc-loading">${icon("progress_activity")} Verifying your progress…</div>`;
  let cfg, state, userDoc = {}, invite = null;
  try { cfg = await loadConfig(); const uSnap = await getDoc(doc(db(), "user", me())); userDoc = uSnap.data() || {}; state = await ACH.syncAchievements({ db: db(), uid: me(), cfg, userDoc }); }
  catch (error) {
    console.error("Achievements failed:", error);
    body.innerHTML = `<div class="nc-error">${icon("cloud_off")}<h3>Achievements are unavailable</h3><p>${error.code === "permission-denied" ? `Firestore rejected the request while trying to: ${esc(error.step || "load your data")}. Make sure the latest firestore.rules are published to THIS project, then retry.` : error.code === "failed-precondition" ? "A Firestore index is missing. Deploy firestore.indexes.json (or open the link in the browser console error) and retry." : esc(error.message || "Could not load your progress.")}</p><button class="nc-btn" data-retry>Retry</button></div>`;
    body.querySelector("[data-retry]").onclick = h.reopen; return;
  }
  const stats = state.stats || {};
  if (userDoc.netChatID) invite = { code: userDoc.netChatID, credited: Number(stats.invitesCredited || 0), sent: (await getCountFromServer(collection(db(), "user", me(), "sentInvites")).then((s) => s.data().count).catch(() => 0)) };
  const pstat = ACH.profileStatus(userDoc);
  const stats_ = stats, unlocked = state.unlocked || {}, LV = cfg.levels;
  const sum = state.summary || { tiersUnlocked: 0, tiersTotal: 0 };
  const pct = sum.tiersTotal ? Math.round(sum.tiersUnlocked / sum.tiersTotal * 100) : 0;
  const cats = [...new Set(cfg.achievements.map((a) => a.category))];
  const card = (a) => {
    const value = Number(stats[a.metric] || 0), u = unlocked[a.id], next = a.tiers.find((t) => value < t.goal), prevGoal = next ? (a.tiers[a.tiers.indexOf(next) - 1]?.goal || 0) : a.tiers[a.tiers.length - 1].goal;
    const p = next ? Math.min(100, Math.round((value - prevGoal) / (next.goal - prevGoal) * 100)) : 100;
    return `<article class="nc-achievement ${u ? "unlocked" : "locked"} nxc-lv-${u?.level || "none"}"><div class="nc-achievement-icon">${icon(u ? a.icon : "lock")}</div><div class="nc-achievement-copy"><b>${esc(a.name)}${u ? ` <em class="nxc-level">${LEVEL_NAMES[u.level]}</em>` : ""}</b><p>${esc(a.desc)}</p>
      <div class="nc-progress"><i style="width:${p}%"></i></div>
      <small>${next ? `${Math.min(value, next.goal)} / ${next.goal} ${esc(a.unit)} to ${LEVEL_NAMES[next.level]} · ${p}%` : `Maxed out · ${value} ${esc(a.unit)}`}</small>
      <div class="nxc-tiers">${a.tiers.map((t) => { const at = u?.history?.[t.level]; return `<span class="${at ? "done" : ""}" title="${at ? "Unlocked " + fmtDate(at) : "Locked"}">${LEVEL_NAMES[t.level]} · ${t.goal}${at ? ` · ${fmtDate(at)}` : ""}</span>`; }).join("")}</div>
      ${u ? `<small class="nxc-reward">Reward: ${rewards[u.level]}</small>` : ""}</div></article>`;
  };
  body.innerHTML = `<div class="nc-achievement-summary"><div class="nc-achievement-medal">${icon("emoji_events")}</div><div><strong>${sum.tiersUnlocked} / ${sum.tiersTotal}</strong><p>Levels unlocked · ${sum.achievementsStarted} of ${sum.achievementsTotal} achievements started</p><div class="nc-progress"><i style="width:${pct}%"></i></div></div></div>
  ${invite ? `<section class="nxi"><div class="nxi-top"><span class="nxi-icon">${icon("group_add")}</span><div><h3>Invite friends to NetChat</h3><p>Share your personal link. You get credit when someone finishes registering with it.</p></div></div>
    <div class="nxi-id"><span>Your referral ID</span><b>${esc(invite.code)}</b></div>
    <div class="nxi-stats"><div><b>${invite.credited}</b><span>Joined with your link</span></div><div><b>${invite.sent}</b><span>Invitations sent</span></div></div>
    <button type="button" class="nxi-share" data-share>${icon("share")}Share invitation</button>
    <small class="nxi-note">Only completed, verified registrations count. Link clicks and unfinished sign-ups aren't counted.</small></section>` : ""}
  ${pstat.missing.length ? `<section class="nxc-invite" id="nxProfileFill"><div><b>Finish "Make It Yours"</b><p>Only what's missing from your profile is listed — nothing you already filled in will change.</p>${pstat.missing.includes("name") ? `<input class="nxc-in" data-fill="userFullname" maxlength="60" placeholder="Your name" aria-label="Your name">` : ""}${pstat.missing.includes("about") ? `<textarea class="nxc-in" data-fill="about" maxlength="200" rows="2" placeholder="About you" aria-label="About you"></textarea>` : ""}${pstat.missing.includes("photo") ? `<p><small>Profile photo is missing.</small></p><button class="nc-btn secondary" data-fill-photo>${icon("add_a_photo")} Add photo</button>` : ""}</div>${pstat.missing.some((m) => m !== "photo") ? `<button class="nc-btn" data-fill-save>Save</button>` : ""}</section>` : ""}
  ${cats.map((c) => `<section class="nxc-section"><h4>${esc(c)}</h4><div class="nc-achievement-grid">${cfg.achievements.filter((a) => a.category === c).map(card).join("")}</div></section>`).join("")}
  <p class="nxc-note">Progress is worked out from your real chats, contacts, calls and profile, saved to your account (so it follows you to other devices) and unlock dates are set by the server and can't be edited. It is not fully tamper-proof: without a paid server, a technical user could still write inflated numbers to their own account. Archive progress counts restores made from now on.</p>${state.unavailable?.length ? `<p class="nxc-note">Couldn't refresh: ${esc(state.unavailable.join("; "))}.</p>` : ""}`;
  body.querySelector("[data-share]")?.addEventListener("click", () => openInviteSelector(invite.code));
  body.querySelector("[data-fill-photo]")?.addEventListener("click", () => { window.netChatCloseFeature?.(); window.NXSuite?.open?.("profile"); });
  body.querySelector("[data-fill-save]")?.addEventListener("click", async (e) => {
    const upd = {}; body.querySelectorAll("[data-fill]").forEach((el) => { const v = el.value.trim(); if (v) upd[el.dataset.fill] = v; });
    if (!Object.keys(upd).length) return toast("Fill in at least one field");
    e.target.disabled = true;
    try { await updateDoc(doc(db(), "user", me()), upd); toast("Saved"); h.reopen(); } catch (err) { console.error(err); toast("Could not save your profile"); e.target.disabled = false; }
  });
};

/* ----- invitation capture (invitee side) ----- */
/* Referrals are recorded when the NEW account's profile is created (auth.js), so nothing is claimed here. */
async function settleInvite() {}

/* ================= Media auto-download + Data Saver ================= */
function onWifi() { const c = navigator.connection; if (!c) return null; if (c.type) return c.type === "wifi" || c.type === "ethernet"; return null; }
function allowed(kind) {
  const mode = pref("autoDl", "All"), saver = pref("dataMode", "Normal") === "Data Saver" || navigator.connection?.saveData === true;
  if (kind === "video" && saver) return false;
  if (mode === "Never") return false;
  if (mode === "Photos Only") return kind === "image";
  if (mode === "Wi-Fi Only") return onWifi() !== false;
  return true;
}
const BLANK = "data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==";
function applyPolicy(root) {
  root.querySelectorAll("img.chat-message-image:not([data-nx-pol]), video.chat-message-video:not([data-nx-pol])").forEach((el) => {
    el.dataset.nxPol = "1"; const video = el.tagName === "VIDEO"; const kind = video ? "video" : "image";
    if (video) el.preload = "none"; else el.loading = "lazy";
    if (allowed(kind) || !(el.getAttribute("src") || "").startsWith("http")) return;
    const real = el.getAttribute("src"); el.dataset.nxSrc = real; if (video) { el.removeAttribute("src"); el.removeAttribute("controls"); } else el.src = BLANK;
    const holder = el.closest(".chat-media-container") || el.parentElement; holder.classList.add("nxc-held");
    const b = document.createElement("button"); b.type = "button"; b.className = "nxc-download"; b.innerHTML = `${icon("download")}<span>${video ? "Video" : "Photo"}</span>`;
    b.onclick = (ev) => { ev.stopPropagation(); ev.preventDefault(); el.src = real; if (video) { el.setAttribute("controls", ""); el.preload = "metadata"; } holder.classList.remove("nxc-held"); b.remove(); };
    holder.appendChild(b);
  });
}
const msgBody = document.getElementById("chatMessagesBody");
if (msgBody) { new MutationObserver(() => applyPolicy(msgBody)).observe(msgBody, { childList: true, subtree: true }); applyPolicy(msgBody); }

/* Vibration chip: report real device support and give a test buzz. */
document.addEventListener("click", (e) => {
  const chip = e.target.closest('.set-row[data-key="vibrate"] [data-val]'); if (!chip) return;
  setTimeout(() => { if (!navigator.vibrate) toast("This browser or device doesn't support vibration"); else if (chip.dataset.val !== "Off") navigator.vibrate(chip.dataset.val === "Long" ? 250 : 60); }, 50);
});
document.addEventListener("click", (e) => { const chip = e.target.closest('.set-row[data-key="autoDl"] [data-val]'); if (chip && chip.dataset.val === "Wi-Fi Only" && onWifi() === null) setTimeout(() => toast("This browser can't tell Wi-Fi from mobile data, so media will load normally"), 80); });

/* export from settings rows */
document.addEventListener("click", (e) => { const r = e.target.closest('[data-action="exportAccount"]'); if (r) { e.stopImmediatePropagation(); e.preventDefault(); window.netChatExportChatData().catch((er) => { console.error(er); toast("Export failed. Check your connection."); }); } }, true);

/* boot */
(async () => { try { await window.netChatUserReady; } catch {} if (me()) { subscribe(); settleInvite(); } })();
window.addEventListener("netchat:conversation-opened", () => msgBody && applyPolicy(msgBody));
