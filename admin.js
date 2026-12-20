import * as FirebaseCore from "./firebase-core.js";
import { initializeApp, getApps } from "https://www.gstatic.com/firebasejs/12.19.0/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-auth.js";
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  addDoc,
  updateDoc,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  onSnapshot,
  serverTimestamp,
  writeBatch,
  arrayUnion,
} from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
import { ADMIN_CONFIG } from "./admin-config.js";

function resolveFirebaseApp() {
  if (FirebaseCore.app) return FirebaseCore.app;
  if (FirebaseCore.default?.app) return FirebaseCore.default.app;
  if (window.NetChatFirebase?.app) return window.NetChatFirebase.app;
  if (getApps().length > 0) return getApps()[0];
  const cfg = FirebaseCore.firebaseConfig || FirebaseCore.default || window.__FIREBASE_CONFIG__;
  if (cfg && cfg.apiKey) {
    return initializeApp(cfg);
  }
  throw new Error("Firebase app not found. Check exports in firebase-core.js.");
}

const app = resolveFirebaseApp();
const auth = FirebaseCore.auth || window.NetChatFirebase?.auth || getAuth(app);
const db = FirebaseCore.db || window.NetChatFirebase?.db || getFirestore(app);



const state = {
  user: null,
  role: null, // 'owner' | 'moderator' | 'support_agent'
  activeSection: "overview",
  prefs: loadPrefs(),
  // Pagination cursors & caches
  usersPage: [],
  usersLastDoc: null,
  usersPageNum: 1,
  usersFilterStatus: "all",
  usersSearchTerm: "",
  selectedUser: null,
  reports: [],
  reportsLastDoc: null,
  selectedReport: null,
  tickets: [],
  ticketsLastDoc: null,
  selectedTicket: null,
  auditLogs: [],
  auditLastDoc: null,
  notifications: [],
  notifUnsub: null,
};

function loadPrefs() {
  try {
    const raw = localStorage.getItem("nc_admin_prefs_v1");
    if (!raw) {
      return {
        pageSize: ADMIN_CONFIG.limits.defaultPageSize,
        batchSize: ADMIN_CONFIG.limits.defaultBroadcastBatchSize,
        enableNotifListener: true,
      };
    }
    const parsed = JSON.parse(raw);
    return {
      pageSize: Number(parsed.pageSize) || ADMIN_CONFIG.limits.defaultPageSize,
      batchSize: Number(parsed.batchSize) || ADMIN_CONFIG.limits.defaultBroadcastBatchSize,
      enableNotifListener: parsed.enableNotifListener !== false,
    };
  } catch {
    return {
      pageSize: ADMIN_CONFIG.limits.defaultPageSize,
      batchSize: ADMIN_CONFIG.limits.defaultBroadcastBatchSize,
      enableNotifListener: true,
    };
  }
}

function savePrefs(next) {
  state.prefs = next;
  localStorage.setItem("nc_admin_prefs_v1", JSON.stringify(next));
}

function pickField(data, candidates, fallback = null) {
  if (!data) return fallback;
  for (const key of candidates) {
    if (data[key] !== undefined && data[key] !== null && data[key] !== "") {
      return data[key];
    }
  }
  return fallback;
}

function formatDate(val) {
  if (!val) return "—";
  const d = typeof val?.toDate === "function" ? val.toDate() : new Date(val);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString();
}

function showAlert(message, type = "info") {
  const el = document.getElementById("globalAlert");
  if (!message) {
    el.classList.add("hidden");
    return;
  }
  el.textContent = message;
  el.className = `alert-banner ${type}`;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Role Resolution: Owner UID is authoritative; otherwise active adminRoles/{uid} doc.
async function resolveUserRole(user) {
  if (!user) return null;
  if (user.uid === ADMIN_CONFIG.ownerUid) {
    return ADMIN_CONFIG.roles.OWNER;
  }
  const roleDoc = await getDoc(doc(db, ADMIN_CONFIG.collections.adminRoles, user.uid));
  if (!roleDoc.exists()) return null;
  const data = roleDoc.data();
  if (data.active === false) return null;
  const valid = Object.values(ADMIN_CONFIG.roles);
  return valid.includes(data.role) ? data.role : null;
}

function hasSectionAccess(role, section) {
  if (!role) return false;
  const btn = document.querySelector(`.nav-item[data-section="${section}"]`);
  if (!btn) return false;
  const allowed = (btn.dataset.roles || "").split(",").map((s) => s.trim());
  return allowed.includes(role);
}

function applyRoleNavigation(role) {
  document.querySelectorAll(".nav-item").forEach((btn) => {
    const allowed = (btn.dataset.roles || "").split(",").map((s) => s.trim());
    btn.classList.toggle("hidden", !allowed.includes(role));
  });
  document.getElementById("roleBadge").textContent = role.replace("_", " ");
  if (!hasSectionAccess(role, state.activeSection)) {
    switchSection("overview");
  }
}

async function logAuditAction(actionType, targetId, reason = "", metadata = {}) {
  if (!state.user || !state.role) return;
  try {
    await addDoc(collection(db, ADMIN_CONFIG.collections.adminAuditLogs), {
      actorUid: state.user.uid,
      actorRole: state.role,
      actionType,
      targetId: targetId || "",
      reason: reason || "",
      metadata,
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    console.warn("Audit log write skipped/failed:", err.message);
  }
}

async function createAdminNotification(type, title, message, targetPath = "overview", severity = "info") {
  try {
    await addDoc(collection(db, ADMIN_CONFIG.collections.adminNotifications), {
      type,
      title,
      message,
      targetPath,
      severity,
      readBy: [],
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    console.warn("Notification write failed:", err.message);
  }
}

// Modal helper with optional inputs
function openActionModal({ title, description, fields = [], confirmLabel = "Confirm", danger = false }) {
  return new Promise((resolve) => {
    const backdrop = document.getElementById("confirmModal");
    const titleEl = document.getElementById("modalTitle");
    const descEl = document.getElementById("modalDescription");
    const extraEl = document.getElementById("modalExtraFields");
    const cancelBtn = document.getElementById("modalCancelBtn");
    const confirmBtn = document.getElementById("modalConfirmBtn");

    titleEl.textContent = title;
    descEl.textContent = description;
    confirmBtn.textContent = confirmLabel;
    confirmBtn.className = danger ? "btn btn-danger" : "btn btn-primary";

    extraEl.innerHTML = fields
      .map((f) => {
        if (f.type === "select") {
          const opts = f.options
            .map((o) => `<option value="${escapeHtml(o.value)}">${escapeHtml(o.label)}</option>`)
            .join("");
          return `<label class="field-group"><span>${escapeHtml(f.label)}</span><select id="modalField_${f.id}">${opts}</select></label>`;
        }
        return `<label class="field-group"><span>${escapeHtml(f.label)}</span><input type="${f.type || "text"}" id="modalField_${f.id}" placeholder="${escapeHtml(f.placeholder || "")}" ${f.required ? "required" : ""} /></label>`;
      })
      .join("");

    backdrop.classList.remove("hidden");

    const cleanup = (result) => {
      backdrop.classList.add("hidden");
      cancelBtn.removeEventListener("click", onCancel);
      confirmBtn.removeEventListener("click", onConfirm);
      resolve(result);
    };

    const onCancel = () => cleanup(null);
    const onConfirm = () => {
      const values = {};
      for (const f of fields) {
        const input = document.getElementById(`modalField_${f.id}`);
        const val = input ? input.value.trim() : "";
        if (f.required && !val) {
          input?.focus();
          return;
        }
        values[f.id] = val;
      }
      cleanup({ confirmed: true, values });
    };

    cancelBtn.addEventListener("click", onCancel);
    confirmBtn.addEventListener("click", onConfirm);
  });
}

// Auth Lifecycle
onAuthStateChanged(auth, async (user) => {
  cleanupListeners();
  state.user = user;
  state.role = null;

  const gate = document.getElementById("authGate");
  const shell = document.getElementById("adminShell");
  const loginForm = document.getElementById("adminLoginForm");
  const unauthBox = document.getElementById("unauthorizedBox");

  if (!user) {
    shell.classList.add("hidden");
    gate.classList.remove("hidden");
    loginForm.classList.remove("hidden");
    unauthBox.classList.add("hidden");
    return;
  }

  try {
    const role = await resolveUserRole(user);
    if (!role) {
      shell.classList.add("hidden");
      gate.classList.remove("hidden");
      loginForm.classList.add("hidden");
      unauthBox.classList.remove("hidden");
      document.getElementById("unauthorizedReason").textContent =
        `Signed in as ${user.email || user.uid}, which does not have an active NetChat administrator role.`;
      return;
    }

    state.role = role;
    gate.classList.add("hidden");
    shell.classList.remove("hidden");
    document.getElementById("adminDisplayEmail").textContent = user.email || "Authenticated Admin";
    document.getElementById("adminDisplayUid").textContent = `UID: ${user.uid}`;

    applyRoleNavigation(role);
    setupNotificationsListener();
    await logAuditAction("admin_login", user.uid, "Signed into NetChat Admin Dashboard");
    await loadSection(state.activeSection);
  } catch (err) {
    showAlert(`Authentication check error: ${err.message}`, "error");
  }
});

function cleanupListeners() {
  if (typeof state.notifUnsub === "function") {
    state.notifUnsub();
    state.notifUnsub = null;
  }
}

document.getElementById("adminLoginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("adminEmailInput").value.trim();
  const password = document.getElementById("adminPasswordInput").value;
  const btn = document.getElementById("adminLoginBtn");
  btn.disabled = true;
  try {
    await signInWithEmailAndPassword(auth, email, password);
  } catch (err) {
    showAlert(`Sign-in failed: ${err.message}`, "error");
  } finally {
    btn.disabled = false;
  }
});

document.getElementById("gateSignOutBtn").addEventListener("click", () => signOut(auth));
document.getElementById("shellSignOutBtn").addEventListener("click", () => signOut(auth));

// Navigation
function switchSection(sectionName) {
  if (!hasSectionAccess(state.role, sectionName)) {
    showAlert("Your current role does not have permission to open that section.", "error");
    return;
  }
  state.activeSection = sectionName;
  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.section === sectionName);
  });
  document.querySelectorAll(".admin-section").forEach((sec) => {
    sec.classList.toggle("active", sec.id === `section-${sectionName}`);
  });
  const activeBtn = document.querySelector(`.nav-item[data-section="${sectionName}"]`);
  document.getElementById("pageHeading").textContent = activeBtn?.querySelector("span:last-child")?.textContent || "Admin";
  closeMobileSidebar();
  loadSection(sectionName);
}

document.querySelectorAll(".nav-item").forEach((btn) => {
  btn.addEventListener("click", () => switchSection(btn.dataset.section));
});

document.getElementById("refreshCurrentBtn").addEventListener("click", () => loadSection(state.activeSection));

function openMobileSidebar() {
  document.getElementById("sidebar").classList.add("open");
  document.getElementById("mobileBackdrop").classList.add("open");
}

function closeMobileSidebar() {
  document.getElementById("sidebar").classList.remove("open");
  document.getElementById("mobileBackdrop").classList.remove("open");
}

document.getElementById("openSidebarBtn").addEventListener("click", openMobileSidebar);
document.getElementById("closeSidebarBtn").addEventListener("click", closeMobileSidebar);
document.getElementById("mobileBackdrop").addEventListener("click", closeMobileSidebar);

async function loadSection(section) {
  showAlert("");
  switch (section) {
    case "overview":
      return loadOverview();
    case "users":
      return loadUsersPage(true);
    case "reports":
      return loadReports(true);
    case "support":
      return loadSupportTickets(true);
    case "broadcasts":
      return loadBroadcasts();
    case "analytics":
      return loadAnalytics();
    case "health":
      return runSystemHealthChecks();
    case "audit":
      return loadAuditLogs(true);
    case "settings":
      return loadAdminSettings();
  }
}

// Safe bounded count helper (avoids scanning full large collections repeatedly)
async function safeSampleCount(colName, constraints = [], maxSample = 200) {
  try {
    const q = query(collection(db, colName), ...constraints, limit(maxSample));
    const snap = await getDocs(q);
    return {
      count: snap.size,
      capped: snap.size >= maxSample,
      maxSample,
      docs: snap.docs,
    };
  } catch (err) {
    return { count: null, error: err.message, docs: [] };
  }
}

// 1. OVERVIEW
async function loadOverview() {
  const statsGrid = document.getElementById("statsGrid");
  statsGrid.innerHTML = `<div class="empty-state">Loading live Firestore metrics...</div>`;

  const [
    usersSample,
    suspendedSample,
    bannedSample,
    reportsPendingSample,
    supportOpenSample,
    broadcastsSample,
    recentAuditSample,
  ] = await Promise.all([
    safeSampleCount(ADMIN_CONFIG.collections.users, [], 250),
    safeSampleCount(ADMIN_CONFIG.collections.users, [where("accountStatus", "==", "suspended")], 200),
    safeSampleCount(ADMIN_CONFIG.collections.users, [where("accountStatus", "==", "banned")], 200),
    safeSampleCount(ADMIN_CONFIG.collections.userReports, [where("status", "==", "pending")], 200),
    safeSampleCount(ADMIN_CONFIG.collections.supportTickets, [where("status", "in", ["new", "pending", "in_progress"])], 200),
    safeSampleCount(ADMIN_CONFIG.collections.broadcasts, [], 200),
    getDocs(query(collection(db, ADMIN_CONFIG.collections.adminAuditLogs), orderBy("createdAt", "desc"), limit(ADMIN_CONFIG.limits.overviewRecentLimit))).catch(() => ({ docs: [] })),
  ]);

  let verifiedInSample = 0;
  let unverifiedInSample = 0;
  let onlineInSample = 0;
  for (const d of usersSample.docs) {
    const data = d.data();
    const isVer = pickField(data, ADMIN_CONFIG.userFields.emailVerified, null);
    if (isVer === true) verifiedInSample++;
    else if (isVer === false) unverifiedInSample++;
    if (pickField(data, ADMIN_CONFIG.userFields.isOnline, false) === true) onlineInSample++;
  }

  const fmtStat = (res, suffix = "") => {
    if (res.count === null) return `<div class="stat-value">N/A</div><div class="stat-note">${escapeHtml(res.error || "Unavailable")}</div>`;
    const capNote = res.capped ? `${res.maxSample}+ sampled (Spark cap)` : "Live Firestore count";
    return `<div class="stat-value">${res.count}${suffix}</div><div class="stat-note">${capNote}</div>`;
  };

  const cards = [
    { label: "Total Registered Users", html: fmtStat(usersSample) },
    { label: "Verified Users (in sample)", html: usersSample.count !== null ? `<div class="stat-value">${verifiedInSample}</div><div class="stat-note">From ${usersSample.docs.length} sampled users</div>` : fmtStat(usersSample) },
    { label: "Unverified Users (in sample)", html: usersSample.count !== null ? `<div class="stat-value">${unverifiedInSample}</div><div class="stat-note">From ${usersSample.docs.length} sampled users</div>` : fmtStat(usersSample) },
    { label: "Currently Online (in sample)", html: usersSample.count !== null ? `<div class="stat-value">${onlineInSample}</div><div class="stat-note">Based on online flag</div>` : fmtStat(usersSample) },
    { label: "Suspended Users", html: fmtStat(suspendedSample) },
    { label: "Banned Users", html: fmtStat(bannedSample) },
    { label: "Total Conversations", html: `<div class="stat-value">Not checked</div><div class="stat-note">Enable schema check in Health</div>` },
    { label: "Total Groups", html: `<div class="stat-value">Not checked</div><div class="stat-note">Verify existing group collection</div>` },
    { label: "Total Communities", html: `<div class="stat-value">Not checked</div><div class="stat-note">Verify existing community collection</div>` },
    { label: "Pending User Reports", html: fmtStat(reportsPendingSample) },
    { label: "Unresolved Support Requests", html: fmtStat(supportOpenSample) },
    { label: "Total Broadcasts", html: fmtStat(broadcastsSample) },
  ];

  statsGrid.innerHTML = cards
    .map((c) => `<div class="stat-card"><div class="stat-label">${escapeHtml(c.label)}</div>${c.html}</div>`)
    .join("");

  // Recent registrations
  renderSimpleList(
    "recentUsersList",
    usersSample.docs.slice(0, 5).map((d) => {
      const u = d.data();
      return {
        title: pickField(u, ADMIN_CONFIG.userFields.displayName, "Unnamed User"),
        meta: `@${pickField(u, ADMIN_CONFIG.userFields.username, "—")} • NC: ${pickField(u, ADMIN_CONFIG.userFields.netchatNumber, "—")}`,
        badge: pickField(u, ADMIN_CONFIG.userFields.accountStatus, "active"),
      };
    }),
    "No recent user records found."
  );

  // Recent reports
  const recentRepSnap = await getDocs(query(collection(db, ADMIN_CONFIG.collections.userReports), orderBy("createdAt", "desc"), limit(5))).catch(() => ({ docs: [] }));
  renderSimpleList(
    "recentReportsList",
    recentRepSnap.docs.map((d) => {
      const r = d.data();
      return {
        title: `${r.category || "Report"} — ${r.reportedUsername || r.reportedUserId || d.id}`,
        meta: formatDate(r.createdAt),
        badge: r.status || "pending",
      };
    }),
    "No reports recorded yet."
  );

  // Recent support
  const recentSupSnap = await getDocs(query(collection(db, ADMIN_CONFIG.collections.supportTickets), orderBy("createdAt", "desc"), limit(5))).catch(() => ({ docs: [] }));
  renderSimpleList(
    "recentSupportList",
    recentSupSnap.docs.map((d) => {
      const s = d.data();
      return {
        title: s.subject || s.category || `Ticket ${d.id}`,
        meta: `${s.username || s.userId || "User"} • ${formatDate(s.createdAt)}`,
        badge: s.status || "new",
      };
    }),
    "No support requests recorded yet."
  );

  // Recent admin actions
  renderSimpleList(
    "recentAuditList",
    recentAuditSample.docs.map((d) => {
      const a = d.data();
      return {
        title: `${a.actionType || "action"} → ${a.targetId || "—"}`,
        meta: `${a.actorRole || "admin"} • ${formatDate(a.createdAt)}`,
        badge: a.actorRole || "admin",
      };
    }),
    "No administrative actions logged yet."
  );
}

function renderSimpleList(containerId, items, emptyText) {
  const el = document.getElementById(containerId);
  if (!items.length) {
    el.innerHTML = `<div class="empty-state">${escapeHtml(emptyText)}</div>`;
    return;
  }
  el.innerHTML = items
    .map(
      (it) => `
      <div class="list-item">
        <div class="item-top">
          <strong>${escapeHtml(it.title)}</strong>
          <span class="pill">${escapeHtml(it.badge)}</span>
        </div>
        <div class="text-xs text-muted mt-xs">${escapeHtml(it.meta)}</div>
      </div>`
    )
    .join("");
}

// 2. USER MANAGEMENT
async function loadUsersPage(reset = false) {
  if (reset) {
    state.usersLastDoc = null;
    state.usersPageNum = 1;
  }
  const pageSize = state.prefs.pageSize;
  const wrap = document.getElementById("usersTableWrap");
  wrap.innerHTML = `<div class="empty-state">Loading users...</div>`;

  try {
    const constraints = [];
    if (state.usersFilterStatus !== "all") {
      constraints.push(where("accountStatus", "==", state.usersFilterStatus));
    }
    constraints.push(limit(pageSize));
    if (state.usersLastDoc && !reset) {
      constraints.push(startAfter(state.usersLastDoc));
    }

    const snap = await getDocs(query(collection(db, ADMIN_CONFIG.collections.users), ...constraints));
    let docs = snap.docs;

    if (state.usersSearchTerm) {
      const needle = state.usersSearchTerm.toLowerCase();
      docs = docs.filter((d) => {
        const data = d.data();
        const name = String(pickField(data, ADMIN_CONFIG.userFields.displayName, "")).toLowerCase();
        const uname = String(pickField(data, ADMIN_CONFIG.userFields.username, "")).toLowerCase();
        const ncNum = String(pickField(data, ADMIN_CONFIG.userFields.netchatNumber, "")).toLowerCase();
        const email = state.role === ADMIN_CONFIG.roles.OWNER
          ? String(pickField(data, ADMIN_CONFIG.userFields.email, "")).toLowerCase()
          : "";
        return d.id.toLowerCase().includes(needle) || name.includes(needle) || uname.includes(needle) || ncNum.includes(needle) || email.includes(needle);
      });
    }

    state.usersPage = docs.map((d) => ({ id: d.id, ...d.data() }));
    state.usersLastDoc = snap.docs[snap.docs.length - 1] || null;
    document.getElementById("usersPageIndicator").textContent = `Page ${state.usersPageNum}`;
    document.getElementById("usersNextBtn").disabled = snap.docs.length < pageSize;
    document.getElementById("usersCountLabel").textContent = `${state.usersPage.length} shown`;

    if (!state.usersPage.length) {
      wrap.innerHTML = `<div class="empty-state">No users matched the current filter.</div>`;
      return;
    }

    wrap.innerHTML = `
      <table>
        <thead>
          <tr>
            <th>User</th>
            <th>NetChat #</th>
            <th>Status</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          ${state.usersPage
            .map((u) => {
              const name = pickField(u, ADMIN_CONFIG.userFields.displayName, "Unnamed");
              const uname = pickField(u, ADMIN_CONFIG.userFields.username, "—");
              const nc = pickField(u, ADMIN_CONFIG.userFields.netchatNumber, "—");
              const status = pickField(u, ADMIN_CONFIG.userFields.accountStatus, "active");
              const pillClass = status === "banned" ? "danger" : status === "suspended" ? "warning" : "success";
              return `
                <tr>
                  <td><strong>${escapeHtml(name)}</strong><br><span class="text-xs text-muted">@${escapeHtml(uname)}</span></td>
                  <td>${escapeHtml(nc)}</td>
                  <td><span class="pill ${pillClass}">${escapeHtml(status)}</span></td>
                  <td><button type="button" class="btn btn-ghost" data-inspect-uid="${escapeHtml(u.id)}">Inspect</button></td>
                </tr>`;
            })
            .join("")}
        </tbody>
      </table>`;

    wrap.querySelectorAll("[data-inspect-uid]").forEach((btn) => {
      btn.addEventListener("click", () => inspectUser(btn.dataset.inspectUid));
    });
  } catch (err) {
    wrap.innerHTML = `<div class="empty-state">Could not load users: ${escapeHtml(err.message)}</div>`;
  }
}

async function inspectUser(uid) {
  const panel = document.getElementById("userDetailPanel");
  panel.innerHTML = `<div class="empty-state">Loading user profile &amp; history...</div>`;

  const userDoc = await getDoc(doc(db, ADMIN_CONFIG.collections.users, uid));
  if (!userDoc.exists()) {
    panel.innerHTML = `<div class="empty-state">User document not found.</div>`;
    return;
  }

  const u = { id: userDoc.id, ...userDoc.data() };
  state.selectedUser = u;

  const [modSnap, repSnap] = await Promise.all([
    getDocs(query(collection(db, ADMIN_CONFIG.collections.moderationActions), where("targetUserId", "==", uid), limit(15))).catch(() => ({ docs: [] })),
    getDocs(query(collection(db, ADMIN_CONFIG.collections.userReports), where("reportedUserId", "==", uid), limit(15))).catch(() => ({ docs: [] })),
  ]);

  const name = pickField(u, ADMIN_CONFIG.userFields.displayName, "Unnamed");
  const uname = pickField(u, ADMIN_CONFIG.userFields.username, "—");
  const nc = pickField(u, ADMIN_CONFIG.userFields.netchatNumber, "—");
  const email = state.role === ADMIN_CONFIG.roles.OWNER ? pickField(u, ADMIN_CONFIG.userFields.email, "—") : "Restricted to Owner";
  const verified = pickField(u, ADMIN_CONFIG.userFields.emailVerified, "Unknown");
  const status = pickField(u, ADMIN_CONFIG.userFields.accountStatus, "active");
  const online = pickField(u, ADMIN_CONFIG.userFields.isOnline, "Unknown");
  const lastActive = formatDate(pickField(u, ADMIN_CONFIG.userFields.lastActiveAt, null));
  const createdAt = formatDate(pickField(u, ADMIN_CONFIG.userFields.createdAt, null));

  panel.innerHTML = `
    <div class="card-header">
      <h3>${escapeHtml(name)} (@${escapeHtml(uname)})</h3>
      <span class="pill">${escapeHtml(status)}</span>
    </div>
    <div class="stack-md text-sm">
      <div><strong>UID:</strong> <code>${escapeHtml(u.id)}</code></div>
      <div><strong>NetChat Number:</strong> ${escapeHtml(nc)}</div>
      <div><strong>Email:</strong> ${escapeHtml(email)}</div>
      <div><strong>Email Verified:</strong> ${escapeHtml(String(verified))}</div>
      <div><strong>Online Status:</strong> ${escapeHtml(String(online))} • <strong>Last Active:</strong> ${escapeHtml(lastActive)}</div>
      <div><strong>Joined:</strong> ${escapeHtml(createdAt)}</div>
      <div><strong>Reported Count (in sample):</strong> ${repSnap.docs.length}</div>
    </div>

    <div class="toolbar-row mt-md">
      <button type="button" id="actWarnUser" class="btn btn-secondary">Issue Warning</button>
      <button type="button" id="actSuspendUser" class="btn btn-ghost">Suspend</button>
      <button type="button" id="actBanUser" class="btn btn-danger">Ban (App-Level)</button>
      <button type="button" id="actRestoreUser" class="btn btn-secondary">Restore</button>
    </div>

    <div class="mt-lg">
      <h4>Moderation History</h4>
      <div class="list-stack mt-xs">
        ${
          modSnap.docs.length
            ? modSnap.docs
                .map((m) => {
                  const md = m.data();
                  return `<div class="list-item"><div class="item-top"><strong>${escapeHtml(md.actionType)}</strong><span class="text-xs text-muted">${escapeHtml(formatDate(md.createdAt))}</span></div><div class="text-xs text-muted mt-xs">Reason: ${escapeHtml(md.reason || "—")}</div></div>`;
                })
                .join("")
            : `<div class="text-xs text-muted">No moderation actions recorded for this user.</div>`
        }
      </div>
    </div>
  `;

  document.getElementById("actWarnUser").addEventListener("click", () => applyUserModeration(u.id, "warning"));
  document.getElementById("actSuspendUser").addEventListener("click", () => applyUserModeration(u.id, "suspend"));
  document.getElementById("actBanUser").addEventListener("click", () => applyUserModeration(u.id, "ban"));
  document.getElementById("actRestoreUser").addEventListener("click", () => applyUserModeration(u.id, "restore"));
}

async function applyUserModeration(targetUserId, actionType, relatedReportId = null) {
  const fields = [
    { id: "reason", label: "Reason (Required)", placeholder: "Explain why this action is being taken", required: true },
  ];
  if (actionType === "suspend") {
    fields.push({ id: "hours", label: "Duration in Hours", type: "number", placeholder: "24", required: true });
  }

  const res = await openActionModal({
    title: `Confirm ${actionType.toUpperCase()}`,
    description: `Target User ID: ${targetUserId}. Note: Client-side moderation enforces application-level restrictions and records history; permanent Firebase Auth account deletion requires Admin SDK / server tooling.`,
    fields,
    confirmLabel: `Apply ${actionType}`,
    danger: actionType === "ban" || actionType === "suspend",
  });

  if (!res?.confirmed) return;

  const reason = res.values.reason;
  const durationHours = actionType === "suspend" ? Math.max(1, Number(res.values.hours) || 24) : null;
  const expiresAt = durationHours ? new Date(Date.now() + durationHours * 3600 * 1000) : null;

  const nextStatus =
    actionType === "suspend" ? "suspended" : actionType === "ban" ? "banned" : actionType === "restore" ? "active" : undefined;

  try {
    await addDoc(collection(db, ADMIN_CONFIG.collections.moderationActions), {
      targetUserId,
      actorUid: state.user.uid,
      actorRole: state.role,
      actionType,
      reason,
      durationHours,
      expiresAt,
      relatedReportId: relatedReportId || null,
      createdAt: serverTimestamp(),
    });

    if (nextStatus) {
      await updateDoc(doc(db, ADMIN_CONFIG.collections.users, targetUserId), {
        accountStatus: nextStatus,
        restrictionReason: nextStatus === "active" ? "" : reason,
        restrictionUntil: expiresAt,
        updatedAt: serverTimestamp(),
      });
    }

    await logAuditAction(`user_${actionType}`, targetUserId, reason, { durationHours, relatedReportId });
    await createAdminNotification(
      "moderation",
      `Moderation: ${actionType}`,
      `User ${targetUserId} — ${reason}`,
      "users",
      actionType === "ban" ? "danger" : "warning"
    );

    showAlert(`Moderation action (${actionType}) recorded successfully.`, "success");
    if (state.selectedUser?.id === targetUserId) {
      await inspectUser(targetUserId);
    }
    await loadUsersPage(true);
  } catch (err) {
    showAlert(`Failed to apply moderation action: ${err.message}`, "error");
  }
}

document.getElementById("userSearchBtn").addEventListener("click", () => {
  state.usersSearchTerm = document.getElementById("userSearchInput").value.trim();
  state.usersFilterStatus = document.getElementById("userStatusFilter").value;
  loadUsersPage(true);
});

document.getElementById("userResetBtn").addEventListener("click", () => {
  document.getElementById("userSearchInput").value = "";
  document.getElementById("userStatusFilter").value = "all";
  state.usersSearchTerm = "";
  state.usersFilterStatus = "all";
  loadUsersPage(true);
});

document.getElementById("usersNextBtn").addEventListener("click", () => {
  state.usersPageNum++;
  loadUsersPage(false);
});

document.getElementById("usersPrevBtn").addEventListener("click", () => {
  loadUsersPage(true);
});

// 3. REPORTS & CONVERSATION INVESTIGATION
async function loadReports(reset = false) {
  if (reset) {
    state.reports = [];
    state.reportsLastDoc = null;
  }
  const filter = document.getElementById("reportStatusFilter").value;
  const listEl = document.getElementById("reportsListWrap");
  if (reset) listEl.innerHTML = `<div class="empty-state">Loading reports...</div>`;

  try {
    const constraints = [orderBy("createdAt", "desc"), limit(state.prefs.pageSize)];
    if (state.reportsLastDoc && !reset) constraints.push(startAfter(state.reportsLastDoc));

    const snap = await getDocs(query(collection(db, ADMIN_CONFIG.collections.userReports), ...constraints));
    state.reportsLastDoc = snap.docs[snap.docs.length - 1] || null;

    let batchItems = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    const sevenDaysAgo = Date.now() - 7 * 24 * 3600 * 1000;

    if (filter === "recent") {
      batchItems = batchItems.filter((r) => {
        const dt = r.createdAt?.toDate ? r.createdAt.toDate().getTime() : 0;
        return dt >= sevenDaysAgo;
      });
    } else if (filter === "settled") {
      batchItems = batchItems.filter((r) => ["resolved", "dismissed", "action_taken"].includes(r.status));
    } else if (filter !== "all") {
      batchItems = batchItems.filter((r) => r.status === filter);
    }

    state.reports = reset ? batchItems : [...state.reports, ...batchItems];

    if (!state.reports.length) {
      listEl.innerHTML = `<div class="empty-state">No reports match this view.</div>`;
      return;
    }

    listEl.innerHTML = state.reports
      .map(
        (r) => `
        <div class="list-item" data-report-id="${escapeHtml(r.id)}">
          <div class="item-top">
            <strong>#${escapeHtml(r.id.slice(0, 8))} • ${escapeHtml(r.category || "General")}</strong>
            <span class="pill">${escapeHtml(r.status || "pending")}</span>
          </div>
          <div class="text-xs text-muted mt-xs">
            Reported: <strong>${escapeHtml(r.reportedUsername || r.reportedUserId || "—")}</strong>
            • By: ${escapeHtml(r.reporterUsername || r.reporterUserId || "—")}
          </div>
          <div class="text-xs text-muted mt-xs">${escapeHtml(formatDate(r.createdAt))}</div>
        </div>`
      )
      .join("");

    listEl.querySelectorAll("[data-report-id]").forEach((el) => {
      el.addEventListener("click", () => openReportDetail(el.dataset.reportId));
    });
  } catch (err) {
    listEl.innerHTML = `<div class="empty-state">Error loading reports: ${escapeHtml(err.message)}</div>`;
  }
}

async function openReportDetail(reportId) {
  const rep = state.reports.find((r) => r.id === reportId);
  if (!rep) return;
  state.selectedReport = rep;

  const panel = document.getElementById("reportInvestigationPanel");
  const evidenceLinks = Array.isArray(rep.evidenceUrls) && rep.evidenceUrls.length
    ? rep.evidenceUrls.map((url) => `<div><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Cloudinary Evidence Link</a></div>`).join("")
    : `<div class="text-xs text-muted">No attached media evidence URLs.</div>`;

  panel.innerHTML = `
    <div class="card-header">
      <h3>Report ${escapeHtml(rep.id)}</h3>
      <span class="pill">${escapeHtml(rep.status || "pending")}</span>
    </div>
    <div class="stack-md text-sm">
      <div><strong>Category:</strong> ${escapeHtml(rep.category || "—")}</div>
      <div><strong>Reporter:</strong> ${escapeHtml(rep.reporterName || "—")} (@${escapeHtml(rep.reporterUsername || "—")}) • NC: ${escapeHtml(rep.reporterNetchatNumber || "—")}</div>
      <div><strong>Reported User:</strong> ${escapeHtml(rep.reportedName || "—")} (@${escapeHtml(rep.reportedUsername || "—")}) • NC: ${escapeHtml(rep.reportedNetchatNumber || "—")}</div>
      <div><strong>Submitted:</strong> ${escapeHtml(formatDate(rep.createdAt))}</div>
      <div><strong>Description:</strong><p class="mt-xs">${escapeHtml(rep.description || "No description provided.")}</p></div>
      <div><strong>Evidence:</strong>${evidenceLinks}</div>
      ${rep.conversationId ? `<div><strong>Conversation ID:</strong> <code>${escapeHtml(rep.conversationId)}</code></div>` : ""}
    </div>

    <div class="toolbar-row mt-md">
      ${rep.conversationId ? `<button type="button" id="investigateConvBtn" class="btn btn-secondary">Investigate Conversation</button>` : ""}
      <button type="button" id="dismissReportBtn" class="btn btn-ghost">Dismiss</button>
      <button type="button" id="resolveReportBtn" class="btn btn-primary">Mark Resolved / Action Taken</button>
      ${rep.reportedUserId ? `<button type="button" id="modReportedUserBtn" class="btn btn-danger">Moderate Reported User</button>` : ""}
    </div>

    <div id="investigationThreadBox" class="mt-lg"></div>
  `;

  if (rep.conversationId) {
    document.getElementById("investigateConvBtn").addEventListener("click", () => investigateConversation(rep));
  }
  document.getElementById("dismissReportBtn").addEventListener("click", () => updateReportStatus(rep, "dismissed"));
  document.getElementById("resolveReportBtn").addEventListener("click", () => updateReportStatus(rep, "resolved"));
  if (rep.reportedUserId) {
    document.getElementById("modReportedUserBtn").addEventListener("click", () => {
      switchSection("users");
      inspectUser(rep.reportedUserId);
    });
  }
}

async function investigateConversation(rep) {
  const threadBox = document.getElementById("investigationThreadBox");
  if (![ADMIN_CONFIG.roles.OWNER, ADMIN_CONFIG.roles.MODERATOR].includes(state.role)) {
    threadBox.innerHTML = `<div class="alert-banner error">Only Owner or Moderator roles can open conversation investigations.</div>`;
    return;
  }

  threadBox.innerHTML = `<div class="empty-state">Opening authorized investigation &amp; loading relevant messages...</div>`;

  try {
    // Record investigation access first so Firestore rules know this investigation is authorized.
    const invId = `${rep.id}_${state.user.uid}`;
    await setDoc(
      doc(db, ADMIN_CONFIG.collections.investigations, invId),
      {
        reportId: rep.id,
        conversationId: rep.conversationId,
        reportedMessageIds: rep.reportedMessageIds || [],
        openedBy: state.user.uid,
        openedAt: serverTimestamp(),
        status: "open",
      },
      { merge: true }
    );

    await updateDoc(doc(db, ADMIN_CONFIG.collections.userReports, rep.id), {
      status: "under_review",
      investigationId: invId,
      updatedAt: serverTimestamp(),
    });

    await logAuditAction("investigation_opened", rep.conversationId, `Report ${rep.id}`, {
      reportId: rep.id,
      investigationId: invId,
    });

    const msgsSnap = await getDocs(
      query(
        collection(db, ADMIN_CONFIG.collections.conversations, rep.conversationId, ADMIN_CONFIG.collections.messagesSubcollection),
        orderBy("createdAt", "asc"),
        limit(50)
      )
    );

    if (!msgsSnap.docs.length) {
      threadBox.innerHTML = `<div class="empty-state">No messages found or messages are encrypted/unavailable for client inspection.</div>`;
      return;
    }

    const flaggedIds = new Set(Array.isArray(rep.reportedMessageIds) ? rep.reportedMessageIds : []);

    threadBox.innerHTML = `
      <h4>Authorized Investigation Context (${msgsSnap.docs.length} messages)</h4>
      <div class="list-stack mt-xs">
        ${msgsSnap.docs
          .map((m) => {
            const md = m.data();
            const isFlagged = flaggedIds.has(m.id);
            const mediaHtml = md.mediaUrl
              ? `<div class="mt-xs"><a href="${escapeHtml(md.mediaUrl)}" target="_blank" rel="noopener noreferrer">View Cloudinary Attachment</a></div>`
              : "";
            return `
              <div class="list-item" style="${isFlagged ? "border-color: var(--danger);" : ""}">
                <div class="item-top">
                  <strong>Sender: ${escapeHtml(md.senderName || md.senderId || "Unknown")}</strong>
                  <span class="text-xs text-muted">${escapeHtml(formatDate(md.createdAt))}</span>
                </div>
                <div class="text-xs text-muted">Msg ID: <code>${escapeHtml(m.id)}</code> ${isFlagged ? "• <strong>Reported Message</strong>" : ""}</div>
                <div class="mt-xs text-sm">${escapeHtml(md.text || md.body || "[Non-text / encrypted message]")}</div>
                ${mediaHtml}
              </div>`;
          })
          .join("")}
      </div>
    `;
  } catch (err) {
    threadBox.innerHTML = `<div class="alert-banner error">Investigation access blocked or failed: ${escapeHtml(err.message)}</div>`;
  }
}

async function updateReportStatus(rep, nextStatus) {
  const modalRes = await openActionModal({
    title: `Update Report → ${nextStatus}`,
    description: `Provide a decision reason for report ${rep.id}.`,
    fields: [{ id: "reason", label: "Decision Reason (Required)", required: true }],
    confirmLabel: "Save Decision",
  });
  if (!modalRes?.confirmed) return;

  try {
    await updateDoc(doc(db, ADMIN_CONFIG.collections.userReports, rep.id), {
      status: nextStatus,
      decisionReason: modalRes.values.reason,
      decidedBy: state.user.uid,
      updatedAt: serverTimestamp(),
    });
    await logAuditAction(`report_${nextStatus}`, rep.id, modalRes.values.reason);
    showAlert(`Report marked as ${nextStatus}.`, "success");
    await loadReports(true);
  } catch (err) {
    showAlert(`Failed to update report: ${err.message}`, "error");
  }
}

document.getElementById("reportStatusFilter").addEventListener("change", () => loadReports(true));
document.getElementById("loadMoreReportsBtn").addEventListener("click", () => loadReports(false));

// 4. HELP & SUPPORT CENTER
async function loadSupportTickets(reset = false) {
  if (reset) {
    state.tickets = [];
    state.ticketsLastDoc = null;
  }
  const statusFilter = document.getElementById("supportStatusFilter").value;
  const search = document.getElementById("supportSearchInput").value.trim().toLowerCase();
  const listEl = document.getElementById("supportTicketsList");
  if (reset) listEl.innerHTML = `<div class="empty-state">Loading support tickets...</div>`;

  try {
    const constraints = [orderBy("createdAt", "desc"), limit(state.prefs.pageSize)];
    if (state.ticketsLastDoc && !reset) constraints.push(startAfter(state.ticketsLastDoc));
    const snap = await getDocs(query(collection(db, ADMIN_CONFIG.collections.supportTickets), ...constraints));
    state.ticketsLastDoc = snap.docs[snap.docs.length - 1] || null;

    let items = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    if (statusFilter !== "all") {
      items = items.filter((t) => (t.status || "new") === statusFilter);
    }
    if (search) {
      items = items.filter((t) =>
        [t.id, t.subject, t.category, t.username, t.realName, t.netchatNumber]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(search))
      );
    }

    state.tickets = reset ? items : [...state.tickets, ...items];
    if (!state.tickets.length) {
      listEl.innerHTML = `<div class="empty-state">No support tickets found.</div>`;
      return;
    }

    listEl.innerHTML = state.tickets
      .map(
        (t) => `
        <div class="list-item" data-ticket-id="${escapeHtml(t.id)}">
          <div class="item-top">
            <strong>${escapeHtml(t.subject || t.category || "Support Request")}</strong>
            <span class="pill">${escapeHtml(t.status || "new")}</span>
          </div>
          <div class="text-xs text-muted mt-xs">${escapeHtml(t.realName || "User")} (@${escapeHtml(t.username || "—")}) • NC: ${escapeHtml(t.netchatNumber || "—")}</div>
          <div class="text-xs text-muted mt-xs">${escapeHtml(formatDate(t.createdAt))}</div>
        </div>`
      )
      .join("");

    listEl.querySelectorAll("[data-ticket-id]").forEach((el) => {
      el.addEventListener("click", () => openSupportTicket(el.dataset.ticketId));
    });
  } catch (err) {
    listEl.innerHTML = `<div class="empty-state">Error loading tickets: ${escapeHtml(err.message)}</div>`;
  }
}

async function openSupportTicket(ticketId) {
  const ticket = state.tickets.find((t) => t.id === ticketId);
  if (!ticket) return;
  state.selectedTicket = ticket;

  const detail = document.getElementById("supportTicketDetail");
  detail.innerHTML = `<div class="empty-state">Loading conversation &amp; replies...</div>`;

  const repliesSnap = await getDocs(
    query(collection(db, ADMIN_CONFIG.collections.supportReplies), where("ticketId", "==", ticketId), limit(30))
  ).catch(() => ({ docs: [] }));

  const replies = repliesSnap.docs.map((d) => ({ id: d.id, ...d.data() }));

  detail.innerHTML = `
    <div class="card-header">
      <h3>${escapeHtml(ticket.subject || "Support Ticket")}</h3>
      <span class="pill">${escapeHtml(ticket.status || "new")}</span>
    </div>
    <div class="stack-md text-sm">
      <div><strong>Ticket ID:</strong> <code>${escapeHtml(ticket.id)}</code></div>
      <div><strong>User:</strong> ${escapeHtml(ticket.realName || "—")} (@${escapeHtml(ticket.username || "—")}) • NC: ${escapeHtml(ticket.netchatNumber || "—")}</div>
      <div><strong>Category:</strong> ${escapeHtml(ticket.category || "General")} • <strong>Submitted:</strong> ${escapeHtml(formatDate(ticket.createdAt))}</div>
      <div><strong>Description:</strong><p class="mt-xs">${escapeHtml(ticket.description || "")}</p></div>
    </div>

    <div class="mt-md">
      <h4>Replies &amp; Notes</h4>
      <div class="list-stack mt-xs">
        ${
          replies.length
            ? replies
                .map(
                  (r) => `
                  <div class="list-item">
                    <div class="item-top">
                      <strong>${r.isInternal ? "Internal Note" : "Support Reply"} (${escapeHtml(r.senderRole || "staff")})</strong>
                      <span class="text-xs text-muted">${escapeHtml(formatDate(r.createdAt))}</span>
                    </div>
                    <div class="mt-xs text-sm">${escapeHtml(r.message || "")}</div>
                  </div>`
                )
                .join("")
            : `<div class="text-xs text-muted">No replies yet.</div>`
        }
      </div>
    </div>

    <form id="supportReplyForm" class="stack-md mt-lg">
      <label class="field-group">
        <span>Update Status</span>
        <select id="ticketNextStatus" class="select-input">
          <option value="new" ${ticket.status === "new" ? "selected" : ""}>New</option>
          <option value="pending" ${ticket.status === "pending" ? "selected" : ""}>Pending</option>
          <option value="in_progress" ${ticket.status === "in_progress" ? "selected" : ""}>In Progress</option>
          <option value="resolved" ${ticket.status === "resolved" ? "selected" : ""}>Resolved</option>
          <option value="closed" ${ticket.status === "closed" ? "selected" : ""}>Closed</option>
        </select>
      </label>
      <label class="field-group">
        <span>Message</span>
        <textarea id="ticketReplyText" rows="3" required placeholder="Write a response to the user or an internal note..."></textarea>
      </label>
      <label class="row-check">
        <input type="checkbox" id="ticketReplyInternal" />
        <span>Internal administrative note (hidden from user)</span>
      </label>
      <button type="submit" class="btn btn-primary">Send &amp; Update Ticket</button>
    </form>
  `;

  document.getElementById("supportReplyForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const message = document.getElementById("ticketReplyText").value.trim();
    const isInternal = document.getElementById("ticketReplyInternal").checked;
    const nextStatus = document.getElementById("ticketNextStatus").value;
    if (!message) return;

    try {
      await addDoc(collection(db, ADMIN_CONFIG.collections.supportReplies), {
        ticketId: ticket.id,
        ticketOwnerId: ticket.userId,
        senderUid: state.user.uid,
        senderRole: state.role,
        message,
        isInternal,
        createdAt: serverTimestamp(),
      });

      await updateDoc(doc(db, ADMIN_CONFIG.collections.supportTickets, ticket.id), {
        status: nextStatus,
        updatedAt: serverTimestamp(),
      });

      await logAuditAction("support_reply", ticket.id, message, { isInternal, nextStatus });
      showAlert("Support ticket updated.", "success");
      await loadSupportTickets(true);
      await openSupportTicket(ticket.id);
    } catch (err) {
      showAlert(`Failed to update support ticket: ${err.message}`, "error");
    }
  });
}

document.getElementById("supportStatusFilter").addEventListener("change", () => loadSupportTickets(true));
document.getElementById("supportSearchInput").addEventListener("input", () => loadSupportTickets(true));
document.getElementById("loadMoreSupportBtn").addEventListener("click", () => loadSupportTickets(false));

// 5. BROADCAST CENTER (Owner-only, paginated batches, {username} personalization)
function updateBroadcastPreview() {
  const tpl = document.getElementById("broadcastBody").value;
  document.getElementById("broadcastPreviewText").textContent = tpl.replaceAll("{username}", "NetChatUser");
}

document.getElementById("broadcastBody").addEventListener("input", updateBroadcastPreview);
document.getElementById("broadcastAudience").addEventListener("change", (e) => {
  document.getElementById("selectedUidsGroup").classList.toggle("hidden", e.target.value !== "selected");
});

document.getElementById("broadcastForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (state.role !== ADMIN_CONFIG.roles.OWNER) {
    showAlert("Only the Owner can send official broadcasts.", "error");
    return;
  }

  const title = document.getElementById("broadcastTitle").value.trim();
  const bodyTemplate = document.getElementById("broadcastBody").value.trim();
  const audienceType = document.getElementById("broadcastAudience").value;
  const selectedRaw = document.getElementById("broadcastSelectedUids").value.trim();

  if (!title || !bodyTemplate) return;

  const confirm = await openActionModal({
    title: "Confirm Official Broadcast",
    description: `Send "${title}" to audience "${audienceType}" in Spark-safe batches? Each recipient receives a personalized copy with {username} replaced.`,
    confirmLabel: "Start Broadcast",
    danger: audienceType === "all",
  });
  if (!confirm?.confirmed) return;

  const btn = document.getElementById("sendBroadcastBtn");
  btn.disabled = true;

  try {
    let recipients = [];
    if (audienceType === "selected") {
      const uids = [...new Set(selectedRaw.split(",").map((s) => s.trim()).filter(Boolean))];
      for (const uid of uids.slice(0, 100)) {
        const uSnap = await getDoc(doc(db, ADMIN_CONFIG.collections.users, uid));
        if (uSnap.exists()) {
          recipients.push({ uid: uSnap.id, ...uSnap.data() });
        }
      }
    } else {
      const constraints = [limit(100)];
      if (audienceType === "verified") {
        constraints.unshift(where("emailVerified", "==", true));
      }
      const uSnap = await getDocs(query(collection(db, ADMIN_CONFIG.collections.users), ...constraints));
      recipients = uSnap.docs.map((d) => ({ uid: d.id, ...d.data() }));
    }

    const broadcastRef = await addDoc(collection(db, ADMIN_CONFIG.collections.broadcasts), {
      title,
      bodyTemplate,
      audienceType,
      status: "processing",
      createdBy: state.user.uid,
      createdAt: serverTimestamp(),
      totalTargeted: recipients.length,
      successCount: 0,
      failedCount: 0,
    });

    const batchSize = Math.min(state.prefs.batchSize, ADMIN_CONFIG.limits.maxBroadcastBatchSize);
    let successCount = 0;
    let failedCount = 0;

    for (let i = 0; i < recipients.length; i += batchSize) {
      const chunk = recipients.slice(i, i + batchSize);
      const batch = writeBatch(db);

      for (const rec of chunk) {
        const actualUsername = pickField(rec, ADMIN_CONFIG.userFields.username, rec.uid);
        const rendered = bodyTemplate.replaceAll("{username}", String(actualUsername));
        const deliveryDocRef = doc(db, ADMIN_CONFIG.collections.broadcastDeliveries, `${broadcastRef.id}_${rec.uid}`);
        const officialMsgRef = doc(db, ADMIN_CONFIG.collections.officialMessages, `${broadcastRef.id}_${rec.uid}`);

        batch.set(
          deliveryDocRef,
          {
            broadcastId: broadcastRef.id,
            recipientUid: rec.uid,
            username: String(actualUsername),
            renderedMessage: rendered,
            status: "delivered",
            deliveredAt: serverTimestamp(),
          },
          { merge: true }
        );

        batch.set(
          officialMsgRef,
          {
            broadcastId: broadcastRef.id,
            recipientUid: rec.uid,
            senderType: "official_netchat",
            title,
            body: rendered,
            createdAt: serverTimestamp(),
          },
          { merge: true }
        );
      }

      try {
        await batch.commit();
        successCount += chunk.length;
      } catch {
        failedCount += chunk.length;
      }
    }

    const finalStatus = failedCount > 0 ? "partial_failed" : "completed";
    await updateDoc(doc(db, ADMIN_CONFIG.collections.broadcasts, broadcastRef.id), {
      status: finalStatus,
      successCount,
      failedCount,
      completedAt: serverTimestamp(),
    });

    await logAuditAction("broadcast_sent", broadcastRef.id, title, {
      totalTargeted: recipients.length,
      successCount,
      failedCount,
    });

    if (failedCount > 0) {
      await createAdminNotification(
        "broadcast_failed",
        "Broadcast Delivery Failures",
        `Broadcast "${title}" had ${failedCount} failed batch item(s).`,
        "broadcasts",
        "warning"
      );
    }

    showAlert(`Broadcast finished: ${successCount} delivered, ${failedCount} failed.`, failedCount > 0 ? "error" : "success");
    document.getElementById("broadcastForm").reset();
    updateBroadcastPreview();
    await loadBroadcasts();
  } catch (err) {
    showAlert(`Broadcast error: ${err.message}`, "error");
  } finally {
    btn.disabled = false;
  }
});

async function loadBroadcasts() {
  const listEl = document.getElementById("broadcastHistoryList");
  listEl.innerHTML = `<div class="empty-state">Loading broadcasts...</div>`;
  try {
    const snap = await getDocs(query(collection(db, ADMIN_CONFIG.collections.broadcasts), orderBy("createdAt", "desc"), limit(20)));
    if (!snap.docs.length) {
      listEl.innerHTML = `<div class="empty-state">No broadcasts sent yet.</div>`;
      return;
    }
    listEl.innerHTML = snap.docs
      .map((d) => {
        const b = d.data();
        return `
          <div class="list-item">
            <div class="item-top">
              <strong>${escapeHtml(b.title || "Announcement")}</strong>
              <span class="pill">${escapeHtml(b.status || "completed")}</span>
            </div>
            <div class="text-xs text-muted mt-xs">
              Audience: ${escapeHtml(b.audienceType || "all")} • Delivered: ${b.successCount ?? 0} / ${b.totalTargeted ?? 0} • Failed: ${b.failedCount ?? 0}
            </div>
            <div class="text-xs text-muted mt-xs">${escapeHtml(formatDate(b.createdAt))}</div>
            <div class="mt-xs text-sm">${escapeHtml(b.bodyTemplate || "")}</div>
          </div>`;
      })
      .join("");
  } catch (err) {
    listEl.innerHTML = `<div class="empty-state">Error loading broadcasts: ${escapeHtml(err.message)}</div>`;
  }
}

// 6. PLATFORM ANALYTICS (Actual sampled Firestore records only)
async function loadAnalytics() {
  const days = Number(document.getElementById("analyticsWindowSelect").value) || 30;
  const cutoff = Date.now() - days * 24 * 3600 * 1000;

  const [uSnap, rSnap, sSnap] = await Promise.all([
    safeSampleCount(ADMIN_CONFIG.collections.users, [], ADMIN_CONFIG.limits.analyticsSampleLimit),
    safeSampleCount(ADMIN_CONFIG.collections.userReports, [], ADMIN_CONFIG.limits.analyticsSampleLimit),
    safeSampleCount(ADMIN_CONFIG.collections.supportTickets, [], ADMIN_CONFIG.limits.analyticsSampleLimit),
  ]);

  const bucketByDay = (docs, dateFields) => {
    const map = new Map();
    for (const d of docs) {
      const data = d.data();
      const rawDate = pickField(data, dateFields, null);
      const dt = rawDate?.toDate ? rawDate.toDate() : rawDate ? new Date(rawDate) : null;
      if (!dt || Number.isNaN(dt.getTime()) || dt.getTime() < cutoff) continue;
      const key = dt.toISOString().slice(0, 10);
      map.set(key, (map.get(key) || 0) + 1);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  };

  const regSeries = bucketByDay(uSnap.docs, ADMIN_CONFIG.userFields.createdAt);
  const repSeries = bucketByDay(rSnap.docs, ["createdAt"]);
  const supSeries = bucketByDay(sSnap.docs, ["createdAt"]);

  renderBarChart("registrationsChart", regSeries, "No registration timestamps in selected window.");

  const mergedModSup = new Map();
  for (const [k, v] of repSeries) mergedModSup.set(k, (mergedModSup.get(k) || 0) + v);
  for (const [k, v] of supSeries) mergedModSup.set(k, (mergedModSup.get(k) || 0) + v);
  renderBarChart("moderationSupportChart", [...mergedModSup.entries()].sort((a, b) => a[0].localeCompare(b[0])), "No report or support events in selected window.");

  document.getElementById("analyticsSummaryCards").innerHTML = `
    <div class="stat-card"><div class="stat-label">Sampled Users (${days}d window)</div><div class="stat-value">${regSeries.reduce((s, [, v]) => s + v, 0)}</div><div class="stat-note">From up to ${ADMIN_CONFIG.limits.analyticsSampleLimit} docs</div></div>
    <div class="stat-card"><div class="stat-label">Sampled Reports (${days}d window)</div><div class="stat-value">${repSeries.reduce((s, [, v]) => s + v, 0)}</div><div class="stat-note">Actual recorded reports</div></div>
    <div class="stat-card"><div class="stat-label">Sampled Support Tickets (${days}d window)</div><div class="stat-value">${supSeries.reduce((s, [, v]) => s + v, 0)}</div><div class="stat-note">Actual recorded tickets</div></div>
  `;
}

function renderBarChart(containerId, entries, emptyMsg) {
  const el = document.getElementById(containerId);
  if (!entries.length) {
    el.innerHTML = `<div class="empty-state">${escapeHtml(emptyMsg)}</div>`;
    return;
  }
  const maxVal = Math.max(...entries.map(([, v]) => v), 1);
  el.innerHTML = entries
    .map(([label, val]) => {
      const pct = Math.round((val / maxVal) * 100);
      return `
        <div class="bar-row">
          <span>${escapeHtml(label)}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
          <strong>${val}</strong>
        </div>`;
    })
    .join("");
}

document.getElementById("analyticsWindowSelect").addEventListener("change", loadAnalytics);

// 7. SYSTEM HEALTH (Honest client-side checks)
async function runSystemHealthChecks() {
  const grid = document.getElementById("healthChecksGrid");
  grid.innerHTML = `<div class="empty-state">Running client-side checks...</div>`;

  let firestoreOk = false;
  let firestoreDetail = "Not checked";
  try {
    await getDoc(doc(db, ADMIN_CONFIG.collections.adminRoles, state.user.uid));
    firestoreOk = true;
    firestoreDetail = "Read check succeeded (Spark quota active)";
  } catch (err) {
    firestoreDetail = err.message;
  }

  const authDetail = state.user
    ? `Authenticated (${state.user.emailVerified ? "Email verified" : "Email unverified"})`
    : "Not signed in";

  const cloudinaryStatus = ADMIN_CONFIG.cloudinary.cloudName
    ? `Configured (${ADMIN_CONFIG.cloudinary.cloudName})`
    : "Unknown (Set cloudName in admin-config.js to verify)";

  const checks = [
    {
      title: "Firestore Connectivity",
      status: firestoreOk ? "Healthy" : "Attention",
      pill: firestoreOk ? "success" : "danger",
      detail: firestoreDetail,
    },
    {
      title: "Authentication State",
      status: state.user ? "Active" : "Signed Out",
      pill: state.user ? "success" : "warning",
      detail: authDetail,
    },
    {
      title: "Cloudinary Media Storage",
      status: ADMIN_CONFIG.cloudinary.cloudName ? "Configured" : "Unknown",
      pill: ADMIN_CONFIG.cloudinary.cloudName ? "success" : "warning",
      detail: cloudinaryStatus,
    },
    {
      title: "Spark Plan & Server Jobs",
      status: "Client-Side Only",
      pill: "warning",
      detail: "No Cloud Functions/Blaze; disappearing-message TTL cleanup & scheduled cron require external/client triggers.",
    },
  ];

  grid.innerHTML = checks
    .map(
      (c) => `
      <div class="health-card">
        <div class="item-top"><strong>${escapeHtml(c.title)}</strong><span class="pill ${c.pill}">${escapeHtml(c.status)}</span></div>
        <div class="text-xs text-muted mt-xs">${escapeHtml(c.detail)}</div>
      </div>`
    )
    .join("");
}

document.getElementById("runHealthCheckBtn").addEventListener("click", runSystemHealthChecks);

// 8. ACTIVITY LOG
async function loadAuditLogs(reset = false) {
  if (reset) {
    state.auditLogs = [];
    state.auditLastDoc = null;
  }
  const el = document.getElementById("auditLogList");
  if (reset) el.innerHTML = `<div class="empty-state">Loading audit log...</div>`;

  try {
    const constraints = [orderBy("createdAt", "desc"), limit(state.prefs.pageSize)];
    if (state.auditLastDoc && !reset) constraints.push(startAfter(state.auditLastDoc));
    const snap = await getDocs(query(collection(db, ADMIN_CONFIG.collections.adminAuditLogs), ...constraints));
    state.auditLastDoc = snap.docs[snap.docs.length - 1] || null;

    const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    state.auditLogs = reset ? rows : [...state.auditLogs, ...rows];

    if (!state.auditLogs.length) {
      el.innerHTML = `<div class="empty-state">No audit records yet.</div>`;
      return;
    }

    el.innerHTML = state.auditLogs
      .map(
        (a) => `
        <div class="list-item">
          <div class="item-top">
            <strong>${escapeHtml(a.actionType)}</strong>
            <span class="text-xs text-muted">${escapeHtml(formatDate(a.createdAt))}</span>
          </div>
          <div class="text-xs text-muted mt-xs">Actor: <code>${escapeHtml(a.actorUid)}</code> (${escapeHtml(a.actorRole)}) • Target: <code>${escapeHtml(a.targetId || "—")}</code></div>
          ${a.reason ? `<div class="text-xs mt-xs">Reason: ${escapeHtml(a.reason)}</div>` : ""}
        </div>`
      )
      .join("");
  } catch (err) {
    el.innerHTML = `<div class="empty-state">Error loading audit log: ${escapeHtml(err.message)}</div>`;
  }
}

document.getElementById("loadMoreAuditBtn").addEventListener("click", () => loadAuditLogs(false));

// 9. ADMIN NOTIFICATIONS
function setupNotificationsListener() {
  if (!state.prefs.enableNotifListener) return;
  try {
    const q = query(collection(db, ADMIN_CONFIG.collections.adminNotifications), orderBy("createdAt", "desc"), limit(15));
    state.notifUnsub = onSnapshot(
      q,
      (snap) => {
        state.notifications = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
        renderNotifications();
      },
      (err) => console.warn("Notification listener error:", err.message)
    );
  } catch (err) {
    console.warn("Could not start notification listener:", err.message);
  }
}

function renderNotifications() {
  const uid = state.user?.uid;
  const unread = state.notifications.filter((n) => !Array.isArray(n.readBy) || !n.readBy.includes(uid));
  const badge = document.getElementById("notifBadge");
  if (unread.length > 0) {
    badge.textContent = String(unread.length);
    badge.classList.remove("hidden");
  } else {
    badge.classList.add("hidden");
  }

  const list = document.getElementById("notifList");
  if (!state.notifications.length) {
    list.innerHTML = `<div class="empty-state">No admin notifications.</div>`;
    return;
  }

  list.innerHTML = state.notifications
    .map((n) => {
      const isUnread = !Array.isArray(n.readBy) || !n.readBy.includes(uid);
      return `
        <div class="list-item" data-notif-id="${escapeHtml(n.id)}" style="${isUnread ? "border-color: var(--violet);" : "opacity: 0.75;"}">
          <div class="item-top"><strong>${escapeHtml(n.title || "Alert")}</strong><span class="text-xs text-muted">${escapeHtml(formatDate(n.createdAt))}</span></div>
          <div class="text-xs text-muted mt-xs">${escapeHtml(n.message || "")}</div>
        </div>`;
    })
    .join("");

  list.querySelectorAll("[data-notif-id]").forEach((el) => {
    el.addEventListener("click", async () => {
      const nid = el.dataset.notifId;
      await updateDoc(doc(db, ADMIN_CONFIG.collections.adminNotifications, nid), {
        readBy: arrayUnion(uid),
      }).catch(() => {});
    });
  });
}

document.getElementById("notifBellBtn").addEventListener("click", () => {
  document.getElementById("notifDropdown").classList.toggle("hidden");
});

document.getElementById("markAllReadBtn").addEventListener("click", async () => {
  const uid = state.user?.uid;
  if (!uid) return;
  const unread = state.notifications.filter((n) => !Array.isArray(n.readBy) || !n.readBy.includes(uid));
  for (const n of unread) {
    await updateDoc(doc(db, ADMIN_CONFIG.collections.adminNotifications, n.id), {
      readBy: arrayUnion(uid),
    }).catch(() => {});
  }
});

// 10. ADMIN SETTINGS & ROLE MANAGEMENT
async function loadAdminSettings() {
  document.getElementById("ownerInfoBox").innerHTML = `
    <div class="text-sm"><strong>Configured Owner UID:</strong> <code>${escapeHtml(ADMIN_CONFIG.ownerUid)}</code></div>
    <div class="text-xs text-muted mt-xs">Only the Owner UID can assign or modify administrator roles.</div>
  `;

  document.getElementById("prefPageSize").value = String(state.prefs.pageSize);
  document.getElementById("prefBatchSize").value = String(state.prefs.batchSize);
  document.getElementById("prefEnableNotifListener").checked = Boolean(state.prefs.enableNotifListener);

  const isOwner = state.role === ADMIN_CONFIG.roles.OWNER;
  document.getElementById("roleTargetUid").disabled = !isOwner;
  document.getElementById("roleSelect").disabled = !isOwner;
  document.getElementById("roleActiveCheck").disabled = !isOwner;
  document.getElementById("saveRoleBtn").disabled = !isOwner;

  const rolesWrap = document.getElementById("rolesListWrap");
  try {
    const snap = await getDocs(query(collection(db, ADMIN_CONFIG.collections.adminRoles), limit(30)));
    if (!snap.docs.length) {
      rolesWrap.innerHTML = `<div class="text-xs text-muted">No secondary role documents in adminRoles yet (Owner UID is active).</div>`;
      return;
    }
    rolesWrap.innerHTML = snap.docs
      .map((d) => {
        const r = d.data();
        return `
          <div class="list-item">
            <div class="item-top"><strong><code>${escapeHtml(d.id)}</code></strong><span class="pill">${escapeHtml(r.role)}</span></div>
            <div class="text-xs text-muted mt-xs">Active: ${r.active === false ? "No" : "Yes"}</div>
          </div>`;
      })
      .join("");
  } catch (err) {
    rolesWrap.innerHTML = `<div class="text-xs text-muted">Unable to list roles: ${escapeHtml(err.message)}</div>`;
  }
}

document.getElementById("assignRoleForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (state.role !== ADMIN_CONFIG.roles.OWNER) {
    showAlert("Only the Owner can assign or update roles.", "error");
    return;
  }
  const targetUid = document.getElementById("roleTargetUid").value.trim();
  const role = document.getElementById("roleSelect").value;
  const active = document.getElementById("roleActiveCheck").checked;
  if (!targetUid) return;

  try {
    await setDoc(
      doc(db, ADMIN_CONFIG.collections.adminRoles, targetUid),
      {
        uid: targetUid,
        role,
        active,
        assignedBy: state.user.uid,
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
    await logAuditAction("role_updated", targetUid, `Role=${role}, active=${active}`, { role, active });
    showAlert(`Role updated for ${targetUid}.`, "success");
    document.getElementById("assignRoleForm").reset();
    document.getElementById("roleActiveCheck").checked = true;
    await loadAdminSettings();
  } catch (err) {
    showAlert(`Failed to update role: ${err.message}`, "error");
  }
});

document.getElementById("adminPrefsForm").addEventListener("submit", (e) => {
  e.preventDefault();
  savePrefs({
    pageSize: Number(document.getElementById("prefPageSize").value) || 20,
    batchSize: Number(document.getElementById("prefBatchSize").value) || 25,
    enableNotifListener: document.getElementById("prefEnableNotifListener").checked,
  });
  cleanupListeners();
  setupNotificationsListener();
  showAlert("Preferences saved locally.", "success");
});
