/* NetChat — Vera AI page: session bootstrap.
 *
 * veraai.html is a separate page, so it does not run script.js (the whole NetChat app). Vera still needs the same
 * signed-in session, so this file does ONLY the session part, using the SAME shared modules NetChat uses:
 *   - firebase-core.js          the one Firebase app / auth instance (same login, same linked-device selection)
 *   - netchat-devices-core.js   linked-device session check (same as script.js)
 * and publishes the same window globals vera used to read from NetChat:
 *   netChatAuthUser, netChatAuth, netChatDB, netChatUserRef, netChatUserData, netChatUserReady,
 *   netChatDoc, netChatUpdateDoc, netChatToast
 * Same rules as index.html: signed out -> auth.html, unverified e-mail -> auth.html?pending=1, missing profile
 * -> auth.html?complete=1. The page stays hidden (html.nc-auth-pending) until the session is confirmed.
 * The Vera backend independently verifies the Firebase ID token, and firestore.rules still apply to every write.
 */
import { app, auth, isLinkedMode } from "./firebase-core.js";
import { onAuthStateChanged, reload } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";
import {
  getFirestore, doc, getDoc, getDocFromCache, onSnapshot, updateDoc
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
import { bootLinkedSession, abandonLinkedAccount } from "./netchat-devices-core.js";

// Set synchronously so netchat-account-guard.js (loaded next) can wait on it, exactly as on index.html.
let resolveReady;
window.netChatUserReady = new Promise((resolve) => { resolveReady = resolve; });
window.resolveNetChatUserReady = resolveReady;

window.netChatDoc = doc;
window.netChatUpdateDoc = updateDoc;
window.netChatAuth = auth;
window.netChatFirebaseApp = app;

// Same toast helper as script.js (styled by #ncGlobalToast in veraai.css).
if (!window.netChatToast) {
  window.netChatToast = (message) => {
    let t = document.getElementById("ncGlobalToast");
    if (!t) { t = document.createElement("div"); t.id = "ncGlobalToast"; t.setAttribute("role", "status"); document.body.appendChild(t); }
    t.textContent = message; t.classList.add("show");
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), 2800);
    return true;
  };
}

const goAuth = (query) => location.replace("auth.html" + (query || ""));
function releaseGate() {
  document.getElementById("ncAuthGate")?.remove();
  document.documentElement.classList.remove("nc-auth-pending");
}

/** Resolves true once the signed-in, verified session is ready. Never resolves on a redirect (fail closed). */
export const sessionReady = new Promise((resolveSession) => {
  let started = false;
  onAuthStateChanged(auth, async (user) => {
    if (!user && isLinkedMode) { abandonLinkedAccount({ keepMessage: "session=expired" }); return; }
    if (!user) {
      let wasSignedIn = false;
      try { wasSignedIn = sessionStorage.getItem("netchat_was_signed_in") === "1" && sessionStorage.getItem("netchat_logout") !== "1"; } catch (_) {}
      goAuth(wasSignedIn ? "?session=expired" : "");
      return;
    }
    if (started) return;   // token refreshes fire this callback again; the page is already set up
    started = true;

    if (isLinkedMode) {
      const boot = await bootLinkedSession(user);
      if (!boot.ok) return;
      user = boot.user;
      window.netChatLinkedDevice = boot.info;
    } else if (!user.emailVerified) {
      try { await reload(user); }
      catch (error) {
        if (["auth/user-token-expired", "auth/user-disabled", "auth/user-not-found", "auth/invalid-user-token"].includes(error.code)) { goAuth("?session=expired"); return; }
      }
      if (!user.emailVerified) { goAuth("?pending=1"); return; }
    }

    window.netChatAuthUser = user;
    const db = getFirestore(app);
    window.netChatDB = db;
    const userDocRef = doc(db, "user", user.uid);
    window.netChatUserRef = userDocRef;

    let snap;
    try { snap = await getDocFromCache(userDocRef).catch(() => getDoc(userDocRef)); }
    catch (error) {
      // Offline and nothing cached: keep Vera usable with the basics (read-only; nothing is written).
      window.netChatUserData = {
        uid: user.uid,
        userFullname: user.displayName || (user.email ? user.email.split("@")[0] : "NetChat User"),
        userEmail: user.email || "",
        netChatID: `NC-${user.uid.slice(0, 8).toUpperCase()}`
      };
      releaseGate(); resolveReady(window.netChatUserData); resolveSession(true);
      return;
    }
    if (!snap.exists()) { goAuth("?complete=1"); return; }   // incomplete registration: auth.html finishes it

    window.netChatUserData = snap.data();
    onSnapshot(userDocRef, (fresh) => {
      if (fresh.exists()) window.netChatUserData = { ...(window.netChatUserData || {}), ...fresh.data() };
    }, (error) => console.warn("Profile refresh failed:", error));

    try { sessionStorage.setItem("netchat_was_signed_in", "1"); } catch (_) {}
    releaseGate();
    resolveReady(window.netChatUserData);
    resolveSession(true);
  });
});
