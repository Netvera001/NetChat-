import { F, R, db, rtdb, S, can, $, $$, esc, icon, ago, fmtDate, ms, avatar, pill, statusTone, empty, errState, loading, friendlyError, toast, confirmDialog, openDrawer, closeDrawer, getProfile, displayName, maskEmail, auditInBatch, REPORT_STATUS, SUPPORT_STATUS } from "./admin-core.js";
import { notifySystem } from "./admin-push.js";
import { col } from "./admin-stats.js";

const PAGE = 25;
let state;

/* ------------------------------------------------------------------ moderation (shared with reports view) */
export const DURATIONS = () => {
  const base = [[1, "1 hour"], [6, "6 hours"], [24, "1 day"], [72, "3 days"], [168, "7 days"], [336, "14 days"], [696, "29 days"]];
  return can("userBan") ? base.concat([[2160, "90 days"], [8760, "1 year"]]) : base;   // moderators are capped (29 d) by the rules (30 d)
};
const INBOX = {
  warn: (r) => ({ type: "warning", title: "Warning from NetChat", body: `Your account received a warning for violating NetChat's rules.\n\nReason: ${r}\n\nFurther violations may lead to a suspension.` }),
  suspend: (r, h) => ({ type: "restriction", title: "Your account has been suspended", body: `Your account is temporarily suspended for ${h >= 24 ? Math.round(h / 24) + " day(s)" : h + " hour(s)"}. You cannot send messages or start calls until it ends.\n\nReason: ${r}\n\nIf you believe this is a mistake you can appeal from the notice shown in the app or via Help & Support.` }),
  ban: (r) => ({ type: "restriction", title: "Your account has been banned", body: `Your account has been permanently restricted.\n\nReason: ${r}\n\nIf you believe this is a mistake you can submit an appeal.` }),
  restore: (r) => ({ type: "restoration", title: "Your account has been restored", body: `Your account restrictions were lifted.\n\nNote: ${r}` })
};
/** One atomic batch: moderation record + (restriction) + notice to the user + audit entry. */
export async function applyModeration({ targetUid, action, reason, hours = 0, reportId = "", targetName = "", report = null }) {
  const b = F.writeBatch(db), actionRef = F.doc(col("moderationActions"));
  const rec = { targetUid, adminUid: S.user.uid, adminRole: S.role, action, reason, createdAt: F.serverTimestamp() };
  let until = null;
  if (action === "suspend") { until = F.Timestamp.fromMillis(Date.now() + hours * 3600000); rec.durationHours = hours; rec.until = until; }
  if (reportId) rec.reportId = reportId;
  b.set(actionRef, rec);
  if (action === "suspend" || action === "ban" || action === "restore") {
    const r = { status: action === "suspend" ? "suspended" : action === "ban" ? "banned" : "active", reason, actionId: actionRef.id, updatedBy: S.user.uid, updatedAt: F.serverTimestamp() };
    if (until) r.until = until;
    b.set(F.doc(db, "userRestrictions", targetUid), r);
  }
  const pushItems = [];
  if (INBOX[action]) { const m = INBOX[action](reason, hours); const ir = F.doc(collection_(targetUid)); pushItems.push({ uid: targetUid, id: ir.id }); b.set(ir, { ...m, actionId: actionRef.id, read: false, createdAt: F.serverTimestamp() }); }
  auditInBatch(b, "user_" + action, targetUid, reason, { reportId, hours: hours || null, name: targetName }, "user");
  if (report) {   // settle the report in the SAME batch: decision, investigation close, and a neutral notice to the reporter
    const status = action === "dismiss" ? "dismissed" : action === "resolve" ? "resolved" : "action_taken";
    b.update(F.doc(db, "reports", report.id), { status, decision: action, decisionReason: reason, reviewedBy: S.user.uid, reviewedAt: F.serverTimestamp() });
    if (report.investigationOpenedBy && (report.investigationOpenedBy === S.user.uid || can("userBan"))) b.update(F.doc(db, "investigations", report.id), { status: "closed", decision: action, decisionReason: reason, closedAt: F.serverTimestamp() });
    if (report.reporterUid) { const rr = F.doc(collection_(report.reporterUid)); pushItems.push({ uid: report.reporterUid, id: rr.id }); b.set(rr, { type: "report_update", title: "Your report was reviewed", body: "Thank you for reporting. Our team reviewed your report and has closed it. We don't share the details of actions taken on other accounts.", reportId: report.id, read: false, createdAt: F.serverTimestamp() }); }
    auditInBatch(b, "report_" + status, report.id, reason, { action, targetUid }, "report");
  }
  if (action === "ban") b.set(F.doc(col("adminNotifications")), { type: "moderation", title: "Account banned", body: `${targetName || targetUid} was banned: ${reason.slice(0, 80)}`, targetId: targetUid, createdBy: S.user.uid, createdAt: F.serverTimestamp() });
  await b.commit();
  if (pushItems.length) notifySystem(pushItems).catch(() => {});   // phone alerts (best-effort)
  S.cache.delete("u:" + targetUid);
  return actionRef.id;
}
const collection_ = (uid) => F.collection(db, "systemInbox", uid, "items");
export async function restrictionOf(uid) {
  try { const s = await F.getDoc(F.doc(db, "userRestrictions", uid)); if (!s.exists()) return { status: "active" }; const d = s.data();
    if (d.status === "suspended" && ms(d.until) <= Date.now()) return { ...d, status: "active", expired: true };
    return d; } catch (e) { return { status: "unknown", error: e }; }
}
const statusPill = (r) => r.status === "suspended" ? pill("Suspended until " + fmtDate(r.until), "warn") : r.status === "banned" ? pill("Banned", "bad") : r.status === "unknown" ? pill("Unknown", "mute") : pill("Active", "ok");

/* ------------------------------------------------------------------ list + search */
export async function render(el) {
  state = { el, mode: "latest", q: "", cursor: null, rows: [], more: false };
  el.innerHTML = `<div class="toolbar glass"><div class="search">${icon("search")}<input id="uq" type="search" placeholder="Search name, NetChat number (NC…), e-mail or exact user ID" autocomplete="off"></div><button class="btn primary" id="usearch">Search</button><button class="btn ghost" id="ureset">Latest</button></div>
    <p class="hint" id="uhint">Showing the newest registrations. Search is prefix-based (see note).</p><div id="ulist">${loading()}</div><div class="more" id="umore"></div>
    <details class="note glass"><summary>${icon("info")} How search works</summary><p>Firestore has no full-text search. NetChat searches the real fields with indexed <b>prefix</b> queries: <b>name</b> (as typed, Capitalised, lower- and UPPER-case — Firestore is case-sensitive), <b>NetChat number</b> (exact, e.g. NC12345678901), <b>e-mail</b> (lower-case prefix) and <b>user ID</b> (exact). The profile has no separate username field; the display name is used as the username. Searching the middle of a name is not supported without a paid search service.</p></details>`;
  $("#usearch").onclick = () => runSearch(); $("#uq").addEventListener("keydown", (e) => { if (e.key === "Enter") runSearch(); });
  $("#ureset").onclick = () => { $("#uq").value = ""; state.mode = "latest"; loadLatest(true); };
  $("#ulist").addEventListener("click", (e) => { const r = e.target.closest("[data-uid]"); if (r) openUser(r.dataset.uid); });
  await loadLatest(true);
  const m = /uid=([A-Za-z0-9_-]+)/.exec(location.hash); if (m) openUser(m[1]);
}
async function loadLatest(reset) {
  const list = $("#ulist"); if (reset) { state.cursor = null; state.rows = []; list.innerHTML = loading(); $("#uhint").textContent = "Showing the newest registrations. Search is prefix-based (see note)."; }
  try {
    const q = F.query(col("user"), F.orderBy("createdAt", "desc"), ...(state.cursor ? [F.startAfter(state.cursor)] : []), F.limit(PAGE));
    const s = await F.getDocs(q);
    state.rows = state.rows.concat(s.docs.map((d) => ({ uid: d.id, ...d.data() }))); state.cursor = s.docs[s.docs.length - 1] || state.cursor; state.more = s.size === PAGE;
    await paint();
  } catch (e) { list.innerHTML = errState(friendlyError(e, "load users")); const b = $("[data-retry]", list); if (b) b.onclick = () => loadLatest(true); }
}
async function runSearch() {
  const raw = $("#uq").value.trim(); if (!raw) return loadLatest(true);
  state.mode = "search"; const list = $("#ulist"); list.innerHTML = loading("Searching…"); $("#umore").innerHTML = "";
  try {
    const found = new Map(), add = (s) => s.docs.forEach((d) => found.set(d.id, { uid: d.id, ...d.data() })), jobs = [];
    const up = raw.toUpperCase().replace(/\s+/g, "");
    if (/^NC\d{1,11}$/.test(up) || /^\d{11}$/.test(up)) { const id = up.startsWith("NC") ? up : "NC" + up; jobs.push(F.getDocs(F.query(col("user"), F.where("netChatID", ">=", id), F.where("netChatID", "<=", id + ""), F.limit(PAGE))).then(add)); }
    if (raw.includes("@")) { const e = raw.toLowerCase(); jobs.push(F.getDocs(F.query(col("userPrivate"), F.where("email", ">=", e), F.where("email", "<=", e + "\uf8ff"), F.limit(PAGE))).then(async (s) => { for (const x of s.docs) { const d = await F.getDoc(F.doc(db, "user", x.id)); if (d.exists()) found.set(d.id, { uid: d.id, ...d.data(), userEmail: x.data().email }); } })); }
    if (/^[A-Za-z0-9_-]{20,40}$/.test(raw)) jobs.push(F.getDoc(F.doc(db, "user", raw)).then((d) => { if (d.exists()) found.set(d.id, { uid: d.id, ...d.data() }); }));
    if (!raw.includes("@") && !/^NC?\d+$/i.test(raw)) {
      const cap = raw.replace(/\b\w/g, (c) => c.toUpperCase());
      [...new Set([raw, cap, raw.toLowerCase(), raw.toUpperCase()])].forEach((v) => jobs.push(F.getDocs(F.query(col("user"), F.where("userFullname", ">=", v), F.where("userFullname", "<=", v + ""), F.limit(PAGE))).then(add)));
    }
    await Promise.all(jobs);
    state.rows = [...found.values()]; state.more = false; $("#uhint").textContent = `${state.rows.length} result(s) for “${raw}”.`;
    await paint();
  } catch (e) { list.innerHTML = errState(friendlyError(e, "search users")); }
}
async function paint() {
  const list = $("#ulist");
  if (!state.rows.length) { list.innerHTML = empty("person_search", "No users found", state.mode === "search" ? "Try a different spelling or the NetChat number." : "No profiles exist yet."); $("#umore").innerHTML = ""; return; }
  // Restriction status for the visible rows in at most ceil(n/30) queries (reads only for restricted users).
  const ids = state.rows.map((r) => r.uid), restr = new Map();
  if (can("userSuspend")) try { for (let i = 0; i < ids.length; i += 30) (await F.getDocs(F.query(col("userRestrictions"), F.where(F.documentId(), "in", ids.slice(i, i + 30))))).docs.forEach((d) => restr.set(d.id, d.data())); } catch (e) { console.warn(e); }
  list.innerHTML = `<div class="table glass"><div class="tr th"><span>User</span><span>NetChat no.</span><span class="hide-sm">E-mail</span><span class="hide-sm">Joined</span><span>Status</span></div>` + state.rows.map((u) => {
    const r = restr.get(u.uid) || { status: "active" }; const rr = r.status === "suspended" && ms(r.until) <= Date.now() ? { status: "active" } : r;
    return `<button class="tr" data-uid="${esc(u.uid)}"><span class="cell-u">${avatar(u, 36)}<b>${esc(displayName(u))}</b></span><span>${esc(u.netChatID || "—")}</span><span class="hide-sm">${can("seeEmail") ? esc(u.userEmail || "—") : esc(maskEmail(u.userEmail))}</span><span class="hide-sm">${fmtDate(u.createdAt)}</span><span>${statusPill(rr)}</span></button>`;
  }).join("") + `</div>`;
  $("#umore").innerHTML = state.more ? `<button class="btn ghost" id="loadMore">Load more</button>` : "";
  const lm = $("#loadMore"); if (lm) lm.onclick = () => { lm.disabled = true; loadLatest(false); };
}

/* ------------------------------------------------------------------ profile drawer */
export async function openUser(uid) {
  const body = openDrawer(loading("Loading profile…"));
  try {
    const [p, r] = await Promise.all([getProfile(uid), restrictionOf(uid)]);
    if (p.missing) { body.innerHTML = empty("person_off", "Profile not found", "This account has no NetChat profile document."); return; }
    let presence = null; try { const s = await R.get(R.ref(rtdb, "presence/" + uid)); presence = s.exists() ? s.val() : null; } catch {}
    try { const s = await F.getDoc(F.doc(db, "userPrivate", uid)); if (s.exists()) p.userEmail = s.data().email; } catch {}
    const email = can("seeEmail") ? p.userEmail : maskEmail(p.userEmail);
    body.innerHTML = `<div class="prof"><div class="prof-h">${avatar(p, 72)}<div><h2>${esc(displayName(p))}</h2><p class="mute">${esc(p.netChatID || "—")}</p>${statusPill(r)}</div></div>
      <dl class="kv"><dt>Real name / username</dt><dd>${esc(displayName(p))}</dd><dt>NetChat number</dt><dd>${esc(p.netChatID || "—")}</dd><dt>E-mail</dt><dd>${esc(email || "—")}</dd>
        <dt>Account created</dt><dd>${fmtDate(p.createdAt)}</dd><dt>E-mail verification</dt><dd>Verified at sign-up (profile exists only after verification)</dd>
        <dt>Online</dt><dd>${presence ? (presence.online ? pill("Online (approx.)", "ok") : pill("Offline", "mute")) : "Unknown"}</dd><dt>Last active</dt><dd>${presence && presence.lastSeen ? fmtDate(presence.lastSeen) : "Unknown"}</dd><dt>User ID</dt><dd><code>${esc(uid)}</code></dd>
        ${r.status !== "active" && r.status !== "unknown" ? `<dt>Restriction reason</dt><dd>${esc(r.reason || "")}</dd>` : ""}</dl>
      <div class="actions" id="uact"></div><div class="tabs"><button class="on" data-tab="hist">Moderation history</button><button data-tab="rep">Reports about this user</button>${can("support") ? `<button data-tab="sup">Support &amp; appeals</button>` : ""}</div><div id="utab">${loading()}</div></div>`;
    const act = $("#uact", body);
    if (can("users")) act.innerHTML += `<button class="btn ghost" data-a="warn">${icon("warning")}Issue warning</button>`;
    if (can("userSuspend") && r.status !== "banned") act.innerHTML += `<button class="btn warn" data-a="suspend">${icon("pause_circle")}Suspend</button>`;
    if (can("userBan") && r.status !== "banned") act.innerHTML += `<button class="btn danger" data-a="ban">${icon("gpp_bad")}Ban permanently</button>`;
    if (can("userSuspend") && (r.status === "suspended" || (r.status === "banned" && can("userBan")))) act.innerHTML += `<button class="btn primary" data-a="restore">${icon("lock_open")}Restore account</button>`;
    if (uid === S.user.uid) act.innerHTML = `<p class="mute">You cannot moderate your own account.</p>`;
    act.addEventListener("click", (e) => { const b = e.target.closest("[data-a]"); if (b) moderate(b.dataset.a, uid, p); });
    const tab = async (t) => {
      $$(".tabs button", body).forEach((x) => x.classList.toggle("on", x.dataset.tab === t)); const box = $("#utab", body); box.innerHTML = loading();
      try {
        if (t === "hist") { const s = await F.getDocs(F.query(col("moderationActions"), F.where("targetUid", "==", uid), F.limit(50)));
          const hs = s.docs.slice().sort((a, b) => ms(b.data().createdAt) - ms(a.data().createdAt));
          box.innerHTML = s.empty ? empty("verified_user", "No moderation history", "No warnings, suspensions or bans have been recorded.") : `<ul class="rows">${hs.map((d) => { const x = d.data(); return `<li><span class="dotic">${icon("gavel")}</span><div><b>${esc(x.action)}${x.durationHours ? " · " + x.durationHours + " h" : ""}</b><small>${esc(x.reason)}</small></div><span class="when">${fmtDate(x.createdAt)}</span></li>`; }).join("")}</ul>`; }
        if (t === "rep") { const s = await F.getDocs(F.query(col("reports"), F.where("targetUid", "==", uid), F.limit(30)));
          const rs = s.docs.slice().sort((a, b) => ms(b.data().createdAt) - ms(a.data().createdAt));
          box.innerHTML = s.empty ? empty("flag", "No reports about this user") : `<ul class="rows">${rs.map((d) => { const x = d.data(); return `<li data-go="#/reports?id=${d.id}"><span class="dotic">${icon("flag")}</span><div><b>${esc(x.reason)}</b><small>${esc((x.description || "").slice(0, 80))}</small></div>${pill(REPORT_STATUS[x.status] || x.status, statusTone(x.status))}</li>`; }).join("")}</ul><p class="hint">Reports alone never trigger an automatic penalty; each needs an investigation and a reasoned decision.</p>`;
          $$("[data-go]", box).forEach((li) => li.onclick = () => { closeDrawer(); location.hash = li.dataset.go; }); }
        if (t === "sup") { const s = await F.getDocs(F.query(col("supportRequests"), F.where("uid", "==", uid), F.limit(30)));
          const ss = s.docs.slice().sort((a, b) => ms(b.data().createdAt) - ms(a.data().createdAt));
          box.innerHTML = s.empty ? empty("support_agent", "No support requests or appeals") : `<ul class="rows">${ss.map((d) => { const x = d.data(); return `<li><span class="dotic">${icon(x.kind === "appeal" ? "gavel" : "mail")}</span><div><b>${esc(x.subject)}</b><small>${esc(x.kind)} · ${fmtDate(x.createdAt)}</small></div>${pill(SUPPORT_STATUS[x.status] || x.status, statusTone(x.status))}</li>`; }).join("")}</ul>`; }
      } catch (e) { box.innerHTML = errState(friendlyError(e, "load this tab"), false); }
    };
    $$(".tabs button", body).forEach((b) => b.onclick = () => tab(b.dataset.tab)); tab("hist");
  } catch (e) { body.innerHTML = errState(friendlyError(e, "load this profile"), false); }
}

async function moderate(action, uid, p) {
  const name = displayName(p);
  const labels = { warn: ["Issue a warning", "Send an official warning to"], suspend: ["Suspend account", "Temporarily suspend"], ban: ["Permanently ban account", "Permanently ban (application level) —"], restore: ["Restore account", "Lift all restrictions for"] };
  let extra = "";
  if (action === "suspend") extra = `<label class="fld">Duration<select id="dlgHours">${DURATIONS().map(([h, l]) => `<option value="${h}">${l}</option>`).join("")}</select></label>`;
  const r = await confirmDialog({ title: labels[action][0], body: `<p>${labels[action][1]} <b>${esc(name)}</b> (${esc(p.netChatID || uid)}).</p><p class="mute">${action === "ban" ? "The account cannot send messages or start calls. This is enforced by Firestore rules and the app; the Firebase sign-in itself is not disabled (see limitations). " : ""}The user will be notified with the reason below, and the action is recorded in the audit log.</p>`, extra, confirmLabel: labels[action][0], danger: action === "ban" || action === "suspend", reason: true, reasonShownToUser: true });
  if (!r.ok) return;
  const hours = action === "suspend" ? Number($("#dlgHours", r.root).value) : 0;
  try { await applyModeration({ targetUid: uid, action, reason: r.reason, hours, targetName: name }); toast("Done — the action was recorded and the user was notified."); openUser(uid); if (state && state.mode) paint(); }
  catch (e) { toast(friendlyError(e, "apply this action"), "err"); }
}
