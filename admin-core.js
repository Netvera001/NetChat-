/*
 * NetChat Administration — shared core.
 * Re-uses the app's single Firebase initialisation (firebase-core.js) so the existing configuration
 * and authentication system are preserved. Nothing in this file grants any power: every privileged
 * operation is validated by firestore.rules; the role held here is only used to decide what to DRAW.
 */
import { app, auth } from "./firebase-core.js";
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
import * as R from "https://www.gstatic.com/firebasejs/12.19.0/firebase-database.js";

export { auth, F, R };
export const db = F.getFirestore(app);
export const rtdb = R.getDatabase(app);

/* ------------------------------------------------------------------ session state */
export const S = { user: null, role: null, roleDoc: null, unsubs: [], cache: new Map() };

/* ------------------------------------------------------------------ permissions (UI only) */
const P = {
  owner:     { overview: 1, users: 1, userSuspend: 1, userBan: 1, reports: 1, investigate: 1, support: 1, broadcast: 1, broadcastSend: 1, analytics: 1, health: 1, audit: 1, settings: 1, roles: 1, seeEmail: 1, verify: 1 },
  admin:     { overview: 1, users: 1, userSuspend: 1, userBan: 1, reports: 1, investigate: 1, support: 1, broadcast: 1, analytics: 1, health: 1, audit: 1, settings: 1, seeEmail: 1, verify: 1 },
  moderator: { overview: 1, users: 1, userSuspend: 1, reports: 1, investigate: 1 },
  support:   { overview: 1, support: 1 }
};
export const can = (perm) => !!(P[S.role] && P[S.role][perm]);
export const ROLE_LABEL = { owner: "Owner", admin: "Administrator", moderator: "Moderator", support: "Support agent" };
export const PERMISSION_TABLE = [
  ["Open the dashboard", "overview"], ["Manage users (view, warn)", "users"], ["Suspend / restore accounts", "userSuspend"],
  ["Permanently ban (application level)", "userBan"], ["Review reports", "reports"], ["Open investigations / evidence", "investigate"],
  ["Support inbox & replies", "support"], ["View broadcast history", "broadcast"], ["Send broadcasts", "broadcastSend"],
  ["Analytics & system health", "analytics"], ["Audit log", "audit"], ["Assign / remove roles", "roles"], ["See user e-mail addresses", "seeEmail"], ["Verification (challenges, requests, badges)", "verify"]
];
export const rolesWith = (perm) => Object.keys(P).filter((r) => P[r][perm]);

/* ------------------------------------------------------------------ tiny DOM + format helpers */
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export const ms = (t) => (t && t.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : typeof t === "number" ? t : t ? new Date(t).getTime() : 0);
export const fmtDate = (t) => { const m = ms(t); return m ? new Date(m).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "—"; };
export function ago(t) {
  const m = ms(t); if (!m) return "—";
  const s = Math.max(0, (Date.now() - m) / 1000);
  if (s < 60) return "just now"; if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + " h ago"; if (s < 2592000) return Math.floor(s / 86400) + " d ago";
  return fmtDate(m);
}
export const icon = (n, cls = "") => `<span class="material-symbols-outlined ${cls}" aria-hidden="true">${n}</span>`;
export const initials = (n) => String(n || "?").trim().split(/\s+/).slice(0, 2).map((x) => x[0]).join("").toUpperCase() || "?";
export function avatar(p, size = 40) {
  const img = p && p.profileImage && /^https:\/\//.test(p.profileImage) ? p.profileImage : "";
  return img ? `<img class="av" style="width:${size}px;height:${size}px" src="${esc(img)}" alt="" loading="lazy" referrerpolicy="no-referrer">`
    : `<span class="av av-ph" style="width:${size}px;height:${size}px;font-size:${Math.round(size / 2.6)}px">${esc(initials(p && p.userFullname))}</span>`;
}
export const maskEmail = (e) => { const [a, b] = String(e || "").split("@"); return b ? a.slice(0, 2) + "•••@" + b : "hidden"; };

/* ------------------------------------------------------------------ errors */
export function friendlyError(e, what = "complete this action") {
  const code = (e && e.code) || "";
  console.error("[admin]", what, e);
  if (code === "permission-denied") return `You don't have permission to ${what}. If you believe you should, check your role and that the latest Firestore rules are deployed.`;
  if (code === "failed-precondition" && /index/i.test(e.message || "")) { const u = (String(e.message).match(/https:\/\/console\.firebase\.google\.com\S+/) || [""])[0]; return "This view needs a Firestore index that is not created yet. Run “firebase deploy --only firestore:indexes”" + (u ? " or open this link and press Create: " + u : "") + " (indexes take a few minutes to build)."; }
  if (code === "unavailable" || code === "deadline-exceeded" || (navigator.onLine === false)) return "NetChat's database could not be reached. Check your connection and try again.";
  if (code === "resource-exhausted") return "The free-plan Firestore quota has been reached for now. Try again later.";
  if (code === "already-exists") return "That record already exists.";
  return `Could not ${what}. ${e && e.message ? e.message : "Please try again."}`;
}

/* ------------------------------------------------------------------ toast + dialogs */
export function toast(msg, kind = "ok") {
  let box = $("#toasts"); if (!box) { box = document.createElement("div"); box.id = "toasts"; document.body.appendChild(box); }
  const t = document.createElement("div"); t.className = "toast " + kind; t.setAttribute("role", "status"); t.textContent = msg;
  box.appendChild(t); setTimeout(() => t.classList.add("out"), 4200); setTimeout(() => t.remove(), 4800);
}

/** Confirmation dialog. opts: {title, body(html), confirmLabel, danger, reason:true|{min}, extra(html)} -> {ok, reason, root} */
export function confirmDialog(opts) {
  return new Promise((resolve) => {
    const min = opts.reason ? (opts.reason.min || 5) : 0;
    const wrap = document.createElement("div"); wrap.className = "modal-back";
    wrap.innerHTML = `<div class="modal glass" role="dialog" aria-modal="true" aria-label="${esc(opts.title)}">
      <h3>${esc(opts.title)}</h3><div class="modal-body">${opts.body || ""}</div>${opts.extra || ""}
      ${opts.reason ? `<label class="fld">Reason (required, shown in the audit log${opts.reasonShownToUser ? " and to the user" : ""})<textarea id="dlgReason" rows="3" maxlength="500" placeholder="Explain the decision…"></textarea></label>` : ""}
      <p class="err" id="dlgErr" hidden></p>
      <div class="modal-actions"><button class="btn ghost" data-no>Cancel</button><button class="btn ${opts.danger ? "danger" : "primary"}" data-yes>${esc(opts.confirmLabel || "Confirm")}</button></div></div>`;
    document.body.appendChild(wrap);
    const close = (v) => { wrap.remove(); resolve(v); };
    $("[data-no]", wrap).onclick = () => close({ ok: false });
    wrap.addEventListener("mousedown", (e) => { if (e.target === wrap) close({ ok: false }); });
    $("[data-yes]", wrap).onclick = () => {
      const reason = opts.reason ? $("#dlgReason", wrap).value.trim() : "";
      if (opts.reason && reason.length < min) { const er = $("#dlgErr", wrap); er.hidden = false; er.textContent = `Please give a reason of at least ${min} characters.`; return; }
      const v = { ok: true, reason, root: wrap }; wrap.remove(); resolve(v);
    };
    (opts.reason ? $("#dlgReason", wrap) : $("[data-yes]", wrap)).focus();
  });
}

export function openDrawer(html, onClose) {
  closeDrawer();
  const d = document.createElement("div"); d.className = "drawer-back"; d.id = "drawer";
  d.innerHTML = `<aside class="drawer glass" role="dialog" aria-modal="true"><button class="drawer-x" aria-label="Close">${icon("close")}</button><div class="drawer-body">${html}</div></aside>`;
  document.body.appendChild(d);
  const close = () => { d.remove(); if (onClose) onClose(); };
  $(".drawer-x", d).onclick = close; d.addEventListener("mousedown", (e) => { if (e.target === d) close(); });
  d._close = close; return $(".drawer-body", d);
}
export function closeDrawer() { const d = $("#drawer"); if (d) d.remove(); }

export const loading = (t = "Loading…") => `<div class="state"><span class="spin"></span><p>${esc(t)}</p></div>`;
export const empty = (ic, title, text = "") => `<div class="state">${icon(ic, "state-ic")}<h4>${esc(title)}</h4>${text ? `<p>${esc(text)}</p>` : ""}</div>`;
const linkify = (t) => esc(t).replace(/(https:\/\/[^\s]+)/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">Create index</a>`);
export const errState = (msg, retry = true) => `<div class="state err-state">${icon("error", "state-ic")}<h4>Something went wrong</h4><p>${linkify(msg)}</p>${retry ? `<button class="btn ghost" data-retry>Try again</button>` : ""}</div>`;

/* ------------------------------------------------------------------ user lookup (cached, 1 read each) */
export async function getProfile(uid) {
  if (!uid) return null;
  const c = S.cache.get("u:" + uid); if (c && Date.now() - c.t < 120000) return c.v;
  let v = null;
  try { const s = await F.getDoc(F.doc(db, "user", uid)); v = s.exists() ? { uid, ...s.data() } : { uid, userFullname: "Deleted user", missing: true }; }
  catch (e) { v = { uid, userFullname: "Unavailable", error: true }; }
  S.cache.set("u:" + uid, { t: Date.now(), v }); return v;
}
export const displayName = (p) => (p && p.userFullname) || "NetChat user";
/** NetChat has no separate "username" field: the display name (userFullname) is the username. */
export const username = displayName;

/* ------------------------------------------------------------------ audit log */
/** Adds an audit entry to a write batch (so it commits atomically with the action) and returns its id. */
export function auditInBatch(batch, type, targetId, reason = "", meta = {}, targetType = "") {
  const ref = F.doc(F.collection(db, "adminAuditLogs"));
  batch.set(ref, { actorUid: S.user.uid, actorRole: S.role, type, targetId: String(targetId || ""), targetType, reason: String(reason || "").slice(0, 500), meta, createdAt: F.serverTimestamp() });
  return ref.id;
}
export async function auditNow(type, targetId, reason = "", meta = {}, targetType = "") {
  const b = F.writeBatch(db); const id = auditInBatch(b, type, targetId, reason, meta, targetType); await b.commit(); return id;
}

/* ------------------------------------------------------------------ misc */
export function lazyListener(unsub) { S.unsubs.push(unsub); return unsub; }
export function clearListeners() { S.unsubs.forEach((u) => { try { u(); } catch {} }); S.unsubs = []; }
export const sleep = (n) => new Promise((r) => setTimeout(r, n));
export const dayStart = (d) => { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; };

export const REPORT_STATUS = { submitted: "Pending", under_review: "Under review", action_taken: "Action taken", dismissed: "Dismissed", resolved: "Resolved" };
export const SUPPORT_STATUS = { open: "New", pending: "Pending", in_progress: "In progress", resolved: "Resolved", closed: "Closed" };
export const pill = (label, tone = "") => `<span class="pill ${tone}">${esc(label)}</span>`;
export const statusTone = (s) => ({ submitted: "warn", open: "warn", under_review: "info", pending: "info", in_progress: "info", action_taken: "ok", resolved: "ok", closed: "mute", dismissed: "mute", suspended: "warn", banned: "bad", active: "ok" }[s] || "");

/** Simple SVG bar chart. data: [{label, value}] — draws nothing if there is no data. */
export function barChart(data, { height = 140, unit = "" } = {}) {
  if (!data.length || data.every((d) => !d.value)) return empty("bar_chart", "No data in this range", "There is nothing to chart yet.");
  const max = Math.max(...data.map((d) => d.value), 1), W = 600, H = height, pad = 22, bw = (W - 10) / data.length;
  const bars = data.map((d, i) => {
    const h = Math.max(2, ((H - pad) * d.value) / max), x = 5 + i * bw, y = H - pad - h;
    return `<g><title>${esc(d.label)}: ${d.value}${unit}</title><rect class="bar" x="${x + 2}" y="${y}" width="${Math.max(2, bw - 4)}" height="${h}" rx="3"/>${data.length <= 16 || i % Math.ceil(data.length / 12) === 0 ? `<text x="${x + bw / 2}" y="${H - 6}" text-anchor="middle">${esc(d.label)}</text>` : ""}</g>`;
  }).join("");
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Bar chart, maximum ${max}${unit}" preserveAspectRatio="none"><text x="0" y="10" class="mx">${max}</text>${bars}</svg>`;
}
