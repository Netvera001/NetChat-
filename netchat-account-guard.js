/* NetChat account guard — application-level enforcement of suspensions and bans.
 * Reads the signed-in user's own userRestrictions/{uid} document (1 live listener). While a restriction is
 * active the app is covered by a notice with the reason and an appeal form. The SAME restriction is also
 * enforced by firestore.rules (sending messages, creating chats/calls/contact requests is rejected), so
 * removing this overlay in the browser does not restore the ability to write.
 * Limitation: Firebase Auth accounts cannot be disabled from client code; sign-in itself still works. */
import { doc, onSnapshot, addDoc, collection, serverTimestamp } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
import { signOut } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";

const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let timer = null;

function hide() { document.getElementById("nxGuard")?.remove(); document.documentElement.style.overflow = ""; }
function show(r) {
  hide();
  const until = r.until?.toMillis ? r.until.toMillis() : 0, banned = r.status === "banned";
  const el = document.createElement("div"); el.id = "nxGuard";
  el.style.cssText = "position:fixed;inset:0;z-index:2147483000;background:rgba(5,7,16,.97);color:#e8ecff;display:grid;place-items:center;padding:20px;font-family:system-ui,sans-serif;overflow:auto";
  el.innerHTML = `<div style="max-width:480px;width:100%;padding:28px;border-radius:20px;border:1px solid rgba(255,91,122,.5);background:#0e1328;text-align:center">
    <span class="material-symbols-outlined" style="font-size:44px;color:#ff5b7a">gpp_maybe</span>
    <h2 style="margin:.4rem 0">${banned ? "Your account has been banned" : "Your account is suspended"}</h2>
    <p style="color:#9aa4c7">${banned ? "This restriction is permanent unless it is lifted after an appeal." : `You can use NetChat again on <b>${new Date(until).toLocaleString()}</b>.`}</p>
    <p style="padding:10px 14px;border-radius:12px;background:rgba(255,255,255,.05);text-align:left"><b>Reason:</b> ${esc(r.reason || "Violation of NetChat's rules")}</p>
    <form id="nxAppeal" style="text-align:left"><label style="font-size:.88rem;color:#9aa4c7">Think this is a mistake? Appeal (min. 10 characters)
      <textarea name="d" rows="4" maxlength="2000" required style="width:100%;margin-top:6px;border-radius:12px;padding:10px;background:#141a36;color:#fff;border:1px solid rgba(255,255,255,.12)"></textarea></label>
      <p id="nxAppealMsg" style="min-height:1.2em;font-size:.88rem"></p>
      <button class="nc-btn" style="width:100%;padding:11px;border-radius:12px;border:0;background:linear-gradient(135deg,#22e4ff,#8b5cff);font-weight:700;cursor:pointer">Send appeal</button></form>
    <button id="nxGuardOut" style="margin-top:12px;background:none;border:0;color:#9aa4c7;cursor:pointer">Sign out</button></div>`;
  document.body.appendChild(el); document.documentElement.style.overflow = "hidden";
  el.querySelector("#nxGuardOut").onclick = () => signOut(window.netChatAuth).catch(() => {});
  el.querySelector("#nxAppeal").onsubmit = async (e) => {
    e.preventDefault(); const msg = el.querySelector("#nxAppealMsg"), d = e.target.d.value.trim(); if (d.length < 10) { msg.textContent = "Please write at least 10 characters."; return; }
    try {
      await addDoc(collection(window.netChatDB, "supportRequests"), { uid: window.netChatAuthUser.uid, email: window.netChatAuthUser.email || "", kind: "appeal", category: "appeal", subject: banned ? "Appeal: account ban" : "Appeal: account suspension", description: d, relatedActionId: r.actionId || "", appVersion: "2.4.1", userAgent: navigator.userAgent.slice(0, 300), status: "open", createdAt: serverTimestamp() });
      msg.style.color = "#2ee6a0"; msg.textContent = "Your appeal has been received. Our team will review it."; e.target.querySelector("button").disabled = true;
    } catch (err) { console.error("Appeal failed:", err); msg.style.color = "#ff5b7a"; msg.textContent = "Your appeal could not be submitted right now. Please try again later."; }
  };
}

(window.netChatUserReady || Promise.resolve()).then(() => {
  const user = window.netChatAuthUser; if (!user || !window.netChatDB) return;
  onSnapshot(doc(window.netChatDB, "userRestrictions", user.uid), (snap) => {
    clearTimeout(timer);
    const r = snap.exists() ? snap.data() : null;
    if (!r || r.status === "active") return hide();
    if (r.status === "suspended") {
      const until = r.until?.toMillis ? r.until.toMillis() : 0;
      if (until <= Date.now()) return hide();
      timer = setTimeout(hide, Math.min(until - Date.now(), 2147483000));   // suspension ends by itself
    }
    show(r);
  }, (e) => console.warn("Account restriction check failed:", e.code));
});
