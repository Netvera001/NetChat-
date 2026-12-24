/* Admin-controlled maintenance screen and notice bar (Firestore appConfig/live). */
import { app, auth } from "./firebase-core.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";
import { getFirestore, doc, onSnapshot } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

let stop = null;
function box(id, css, text) {
  let el = document.getElementById(id);
  if (!text) return el?.remove();
  if (!el) { el = document.createElement("div"); el.id = id; el.setAttribute("role", "status"); el.style.cssText = css; document.body.appendChild(el); }
  el.textContent = text;
  return el;
}
function show(d) {
  box("ncMaint", "position:fixed;inset:0;z-index:2147483647;display:grid;place-items:center;padding:32px;text-align:center;background:#070a14;color:#fff;font:600 18px/1.5 system-ui",
    d.maintenance ? d.message || "NetChat is under maintenance. Please check back soon." : "");
  const bar = box("ncNotice", "position:fixed;left:12px;right:12px;top:calc(env(safe-area-inset-top,0px) + 8px);z-index:2147483000;padding:12px 16px;border-radius:12px;background:#1d2b55;color:#fff;font:500 14px/1.4 system-ui;cursor:pointer",
    d.notice && d.notice !== sessionStorage.getItem("ncNoticeSeen") ? d.notice : "");
  if (bar) { bar.title = "Tap to dismiss"; bar.onclick = () => { sessionStorage.setItem("ncNoticeSeen", d.notice); bar.remove(); }; }
}
onAuthStateChanged(auth, (u) => {
  stop?.(); stop = null;
  if (!u) return show({});
  stop = onSnapshot(doc(getFirestore(app), "appConfig", "live"), (s) => show(s.data() || {}), () => {});
});
