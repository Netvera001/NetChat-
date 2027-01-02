/* NetChat Administration — entry point: auth gate, shell, router, notification centre. */
import { auth, F, db, S, can, ROLE_LABEL, $, $$, esc, icon, ago, ms, toast, friendlyError, clearListeners, auditNow, loading, errState, avatar, closeDrawer, getProfile, displayName } from "./admin-core.js";
import { onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";

const root = $("#app");
const NAV = [
  ["overview", "dashboard", "Overview", "overview"],
  ["users", "group", "Users", "users"],
  ["reports", "flag", "Reports", "reports"],
  ["support", "support_agent", "Support inbox", "support"],
  ["broadcast", "campaign", "Broadcast", "broadcast"],
  ["verification", "verified", "Verification", "verify"],
  ["channels", "campaign", "Channels", "verify"],
  ["vera", "smart_toy", "Vera AI", "settings"],
  ["analytics", "monitoring", "Analytics", "analytics"],
  ["health", "monitor_heart", "System health", "health"],
  ["audit", "history", "Activity log", "audit"],
  ["live", "construction", "Maintenance", "settings"],
  ["gifs", "gif_box", "GIF providers", "settings"],
  ["updates", "system_update", "App updates", "settings"],
  ["settings", "settings", "Settings", "settings"]
];
const VIEWS = {
  gifs: () => import("./admin-gifs.js"),
  live: () => import("./admin-live.js"),
  updates: () => import("./admin-updates.js"),
  overview: () => import("./admin-overview.js"), users: () => import("./admin-users.js"), reports: () => import("./admin-reports.js"),
  support: () => import("./admin-support.js"), verification: () => import("./admin-verification.js"), channels: () => import("./admin-channels.js"), vera: () => import("./admin-vera.js"), broadcast: () => import("./admin-broadcast.js"), analytics: () => import("./admin-analytics.js"),
  health: () => import("./admin-analytics.js"), audit: () => import("./admin-settings.js"), settings: () => import("./admin-settings.js")
};
let currentView = null, renderToken = 0;

/* ------------------------------------------------------------------ screens */
function screen(ic, title, text, actions = "") {
  root.innerHTML = `<main class="gate"><div class="glass gate-card">${icon(ic, "gate-ic")}<h1>${esc(title)}</h1><p>${text}</p><div class="gate-actions">${actions}</div></div></main>`;
}
function signedOutScreen() {
  screen("lock", "Administrator sign-in required", "Sign in to NetChat with your administrator account first, then return to this page.", `<a class="btn primary" href="auth.html">Sign in to NetChat</a>`);
}
function deniedScreen(user, why) {
  screen("block", "Access denied", esc(why) + " This page is protected by Firestore Security Rules, not by hiding it — without a role assigned by the platform owner no administration data can be read.",
    `<button class="btn ghost" id="ownerSetup">I am the platform owner — finish setup</button><button class="btn ghost" id="gateOut">Sign out</button><a class="btn ghost" href="index.html">Back to NetChat</a>`);
  $("#gateOut").onclick = () => signOut(auth);
  $("#ownerSetup").onclick = async () => {
    try {
      await F.setDoc(F.doc(db, "adminRoles", user.uid), { role: "owner", active: true, displayName: user.displayName || user.email || "", netChatID: "", grantedBy: user.uid, updatedAt: F.serverTimestamp() });
      toast("Owner record created. Loading dashboard…"); location.reload();
    } catch (e) {
      toast(e.code === "permission-denied" ? "This account is not the configured owner. Check ownerUid() in the deployed firestore.rules." : friendlyError(e, "create the owner record"), "err");
    }
  };
}

/* ------------------------------------------------------------------ auth gate */
onAuthStateChanged(auth, async (user) => {
  clearListeners(); S.user = null; S.role = null;
  if (!user) return signedOutScreen();
  root.innerHTML = `<main class="gate">${loading("Checking your permissions…")}</main>`;
  try { await user.reload(); await user.getIdToken(true); } catch {}
  if (!auth.currentUser || !auth.currentUser.emailVerified) return deniedScreen(user, "Your e-mail address is not verified.");
  let snap;
  try { snap = await F.getDoc(F.doc(db, "adminRoles", user.uid)); }
  catch (e) { return deniedScreen(user, e.code === "permission-denied" ? "The Firestore rules refused the role check (are the latest rules deployed?)." : friendlyError(e, "check your role")); }
  const d = snap.exists() ? snap.data() : null;
  if (!d || d.active !== true || !ROLE_LABEL[d.role]) return deniedScreen(user, "This account has no administrator role.");
  S.user = user; S.role = d.role; S.roleDoc = d;
  try { if (!sessionStorage.getItem("nxadm:login:" + user.uid)) { await auditNow("admin_login", user.uid, "", { ua: navigator.userAgent.slice(0, 120) }, "admin"); sessionStorage.setItem("nxadm:login:" + user.uid, "1"); } }
  catch (e) { console.warn("login audit failed", e); toast("Sign-in could not be written to the audit log.", "err"); }
  const { passGate } = await import("./admin-gate-ui.js");
  if (!(await passGate(user, root))) return;
  S.profile = await getProfile(user.uid);
  buildShell(); route();
});
window.addEventListener("hashchange", () => { if (S.user) route(); });

/* ------------------------------------------------------------------ shell */
function buildShell() {
  const items = NAV.filter(([, , , perm]) => can(perm));
  root.innerHTML = `
  <div class="shell">
    <aside class="side glass" id="side">
      <div class="brand"><span class="brand-av">${avatar(S.profile, 46)}</span><div><b>${esc(displayName(S.profile) || "NetChat")}</b><small>NetChat Administration</small></div></div>
      <nav>${items.map(([id, ic, label]) => `<a href="#/${id}" data-nav="${id}">${icon(ic)}<span>${label}</span></a>`).join("")}</nav>
      <div class="side-foot"><div class="me">${avatar(S.profile, 36)}<div><b>${esc(displayName(S.profile) || S.user.email)}</b><small>${ROLE_LABEL[S.role]}</small></div></div>
      <button class="btn ghost sm" id="outBtn">${icon("logout")}Sign out</button><a class="side-link" href="index.html">${icon("arrow_back")}Back to NetChat</a></div>
    </aside>
    <div class="main">
      <header class="top glass"><button class="icon-btn menu-btn" id="menuBtn" aria-label="Menu">${icon("menu")}</button><h2 id="pageTitle"></h2><div class="grow"></div>
        <div class="bell-wrap"><button class="icon-btn" id="bell" aria-label="Notifications" aria-haspopup="true">${icon("notifications")}<span class="dot" id="bellDot" hidden>0</span></button>
          <div class="notif glass" id="notif" hidden></div></div>
      </header>
      <main id="view" class="view" tabindex="-1"></main>
    </div>
  </div>`;
  $("#outBtn").onclick = () => signOut(auth);
  $("#menuBtn").onclick = () => $("#side").classList.toggle("open");
  $("#side").addEventListener("click", (e) => { if (e.target.closest("a")) $("#side").classList.remove("open"); });
  $("#bell").onclick = (e) => { e.stopPropagation(); const n = $("#notif"); n.hidden = !n.hidden; if (!n.hidden) renderNotifs(); };
  document.addEventListener("click", (e) => { if (!e.target.closest(".bell-wrap")) { const n = $("#notif"); if (n) n.hidden = true; } });
  startNotifications();
}

async function route() {
  const id = (location.hash.replace(/^#\/?/, "").split(/[/?]/)[0]) || "overview";
  const entry = NAV.find((n) => n[0] === id && can(n[3])) || NAV.find((n) => can(n[3]));
  const view = $("#view"); if (!view) return;
  const myToken = ++renderToken;
  $$("[data-nav]").forEach((a) => a.classList.toggle("on", a.dataset.nav === entry[0]));
  $("#pageTitle").textContent = entry[2];
  if (currentView && currentView.destroy) { try { currentView.destroy(); } catch {} }
  currentView = null; closeDrawer();
  view.innerHTML = loading();
  try {
    const mod = await VIEWS[entry[0]]();
    if (myToken !== renderToken) return;
    const fn = entry[0] === "health" ? mod.renderHealth : entry[0] === "audit" ? mod.renderAudit : mod.render;
    view.innerHTML = ""; currentView = mod;
    await fn(view, { navigate: (h) => { location.hash = h; } });
  } catch (e) {
    console.error(e); if (myToken === renderToken) { view.innerHTML = errState(friendlyError(e, "load this section")); const b = $("[data-retry]", view); if (b) b.onclick = route; }
  }
}

/* ------------------------------------------------------------------ notification centre
 * Deliberately small: at most 3 listeners (+1 optional), each limited to 20 documents. Reports and
 * support requests are derived from live queries (no user can write notification documents).
 * Read-state is stored per administrator in adminPrefs/{uid}. */
const N = { items: new Map(), read: new Set(), upTo: 0, prefs: { reports: true, support: true, registrations: false, system: true }, ready: false };
async function startNotifications() {
  try {
    const p = await F.getDoc(F.doc(db, "adminPrefs", S.user.uid));
    if (p.exists()) { const d = p.data(); N.read = new Set(d.readIds || []); N.upTo = ms(d.readUpTo); N.prefs = { ...N.prefs, ...(d.notify || {}) }; }
  } catch (e) { console.warn("notification prefs unavailable", e); }
  const add = (key, kind, ic, title, body, at, link) => { N.items.set(key, { key, kind, ic, title, body, at: ms(at), link }); paintBell(); };
  const listen = (q, mapper, label) => S.unsubs.push(F.onSnapshot(q, (snap) => {
    snap.docChanges().forEach((c) => { if (c.type === "removed") N.items.delete(c.doc.id); else { mapper(c.doc); if (c.type === "added" && N.ready && ms(c.doc.data().createdAt) > Date.now() - 20000) toast(label(c.doc.data()), "info"); } });
    paintBell();
  }, (e) => console.warn("notification listener", e.code)));
  if (can("reports") && N.prefs.reports) listen(F.query(F.collection(db, "reports"), F.where("status", "==", "submitted"), F.orderBy("createdAt", "desc"), F.limit(20)),
    (d) => add("r:" + d.id, "report", "flag", "New user report", `${d.data().reason || "Report"} · ${d.data().targetName || d.data().targetUid}`, d.data().createdAt, "#/reports"), () => "New user report received");
  if (can("support") && N.prefs.support) listen(F.query(F.collection(db, "supportRequests"), F.where("status", "==", "open"), F.orderBy("createdAt", "desc"), F.limit(20)),
    (d) => add("s:" + d.id, "support", "support_agent", d.data().kind === "appeal" ? "New appeal" : "New support request", d.data().subject, d.data().createdAt, "#/support"), () => "New support request received");
  if (can("audit") && N.prefs.system) listen(F.query(F.collection(db, "adminNotifications"), F.orderBy("createdAt", "desc"), F.limit(20)),
    (d) => add("n:" + d.id, "system", "warning", d.data().title, d.data().body, d.data().createdAt, d.data().type === "broadcast_failed" ? "#/broadcast" : "#/audit"), () => "New system notification");
  if (can("users") && N.prefs.registrations) listen(F.query(F.collection(db, "user"), F.where("createdAt", ">", F.Timestamp.now()), F.limit(10)),
    (d) => add("u:" + d.id, "user", "person_add", "New registration", d.data().userFullname || "New user", d.data().createdAt, "#/users"), (x) => "New registration: " + (x.userFullname || ""));
  setTimeout(() => { N.ready = true; }, 2500);
}
const isUnread = (it) => !N.read.has(it.key) && it.at > N.upTo;
function paintBell() {
  const n = [...N.items.values()].filter(isUnread).length, dot = $("#bellDot"); if (!dot) return;
  dot.hidden = n === 0; dot.textContent = n > 99 ? "99+" : n;
  const box = $("#notif"); if (box && !box.hidden) renderNotifs();
}
function renderNotifs() {
  const box = $("#notif"), list = [...N.items.values()].sort((a, b) => b.at - a.at);
  box.innerHTML = `<div class="notif-h"><b>Notifications</b><button class="link" id="readAll">Mark all read</button></div>` +
    (list.length ? list.map((it) => `<a class="notif-i ${isUnread(it) ? "unread" : ""}" href="${it.link}" data-k="${esc(it.key)}">${icon(it.ic)}<div><b>${esc(it.title)}</b><p>${esc(String(it.body || "").slice(0, 90))}</p><small>${ago(it.at)}</small></div></a>`).join("")
      : `<p class="notif-empty">You're all caught up.</p>`);
  $("#readAll").onclick = async (e) => { e.preventDefault(); N.upTo = Date.now(); N.read.clear(); paintBell(); await savePrefs({ readUpTo: F.Timestamp.now(), readIds: [] }); };
  $$(".notif-i", box).forEach((a) => a.addEventListener("click", async () => { N.read.add(a.dataset.k); paintBell(); await savePrefs({ readIds: [...N.read].slice(-200) }); }));
}
async function savePrefs(patch) { try { await F.setDoc(F.doc(db, "adminPrefs", S.user.uid), patch, { merge: true }); } catch (e) { console.warn("could not save read state", e); } }
export async function saveNotificationPrefs(notify) { N.prefs = { ...N.prefs, ...notify }; await savePrefs({ notify: N.prefs }); }
export const getNotificationPrefs = () => ({ ...N.prefs });
window.addEventListener("pagehide", clearListeners);
