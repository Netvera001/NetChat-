import { F, db, S, can, $, $$, esc, icon, ago, fmtDate, ms, avatar, pill, empty, errState, loading, friendlyError, toast, confirmDialog, getProfile, displayName, auditInBatch, ROLE_LABEL, PERMISSION_TABLE, rolesWith } from "./admin-core.js";
import { col } from "./admin-stats.js";
import { saveNotificationPrefs, getNotificationPrefs } from "./admin-app.js";

/* ------------------------------------------------------------------ activity log */
const TYPES = ["admin_login", "role_assign", "role_change", "role_remove", "user_warn", "user_suspend", "user_ban", "user_restore", "report_action_taken", "report_dismissed", "report_resolved", "report_under_review", "investigation_open", "investigation_access", "support_reply", "support_internal_note", "support_status", "broadcast_create", "broadcast_complete"];
export async function renderAudit(el) {
  let type = "", cursor = null, rows = [];
  el.innerHTML = `<div class="toolbar glass"><select id="atype"><option value="">All actions</option>${TYPES.map((t) => `<option value="${t}">${t.replace(/_/g, " ")}</option>`).join("")}</select><span class="grow"></span></div><div id="alist">${loading()}</div><div class="more" id="amore"></div>
    <div class="note glass">${icon("shield")}<p><b>What protects this log:</b> Firestore rules let staff <i>add</i> entries about their own actions and let only the owner and administrators read them. No app user — including administrators and the owner — can edit or delete an entry through the app. It is <b>not</b> cryptographically immutable: someone with Firebase Console or Admin SDK access to the project could still change data.</p></div>`;
  const load = async (reset) => {
    const box = $("#alist", el); if (reset) { cursor = null; rows = []; box.innerHTML = loading(); }
    try {
      const s = await F.getDocs(F.query(col("adminAuditLogs"), ...(type ? [F.where("type", "==", type)] : []), F.orderBy("createdAt", "desc"), ...(cursor ? [F.startAfter(cursor)] : []), F.limit(25)));
      rows = rows.concat(s.docs.map((d) => ({ id: d.id, ...d.data() }))); cursor = s.docs[s.docs.length - 1] || cursor;
      const profs = (await Promise.all([...new Set(rows.map((r) => r.actorUid).filter(Boolean))].map((u) => getProfile(u)))).filter(Boolean), nm = Object.fromEntries(profs.map((p) => [p.uid, displayName(p)]));
      box.innerHTML = rows.length ? `<div class="table glass"><div class="tr th r6"><span>When</span><span>Administrator</span><span>Action</span><span class="hide-sm">Target</span><span class="hide-sm">Reason</span><span class="hide-sm">Action ID</span></div>` + rows.map((r) => `<div class="tr r6 static"><span>${fmtDate(r.createdAt)}</span><span>${esc(nm[r.actorUid] || r.actorUid)} <small class="mute">${esc(r.actorRole)}</small></span><span><b>${esc(String(r.type).replace(/_/g, " "))}</b></span><span class="hide-sm"><code>${esc(String(r.targetId).slice(0, 14))}</code></span><span class="hide-sm" title="${esc(JSON.stringify(r.meta || {}))}">${esc(r.reason || "—")}</span><span class="hide-sm"><code>${esc(r.id.slice(0, 8))}</code></span></div>`).join("") + `</div>` : empty("history", "No entries", "Administrative actions will be recorded here.");
      $("#amore", el).innerHTML = s.size === 25 ? `<button class="btn ghost" id="amb">Load more</button>` : ""; const m = $("#amb", el); if (m) m.onclick = () => { m.disabled = true; load(false); };
    } catch (e) { box.innerHTML = errState(friendlyError(e, "load the activity log")); const b = $("[data-retry]", box); if (b) b.onclick = () => load(true); }
  };
  $("#atype", el).onchange = (e) => { type = e.target.value; load(true); }; await load(true);
}

/* ------------------------------------------------------------------ settings */
export async function render(el) {
  const owner = can("roles"), prefs = getNotificationPrefs();
  el.innerHTML = `<section class="grid2">
    <div class="card glass"><h3>${icon("verified_user")} Owner account</h3><dl class="kv"><dt>Signed in as</dt><dd>${esc(S.user.email || "")}</dd><dt>Your role</dt><dd>${ROLE_LABEL[S.role]}</dd><dt>Your user ID</dt><dd><code>${esc(S.user.uid)}</code></dd></dl>
      <p class="hint">The owner is the UID written in <code>ownerUid()</code> inside the deployed <code>firestore.rules</code>. It can only be changed by editing and re-deploying the rules — never from this page.</p></div>
    <div class="card glass"><h3>${icon("notifications")} Notification preferences</h3><p class="hint">Fewer active listeners means fewer Firestore reads. Changes apply the next time you open the dashboard.</p>
      ${[["reports", "New user reports", "reports"], ["support", "New support requests", "support"], ["system", "Moderation & broadcast alerts", "audit"], ["registrations", "New registrations (live while open)", "users"]].filter((x) => can(x[2])).map(([k, l]) => `<label class="chk"><input type="checkbox" data-n="${k}" ${prefs[k] ? "checked" : ""}> ${l}</label>`).join("")}</div>
    <div class="card glass span2"><h3>${icon("badge")} Staff &amp; roles</h3><div id="staff">${loading()}</div></div>
    <div class="card glass span2"><h3>${icon("rule")} Permission overview</h3><div class="table"><div class="tr th rp"><span>Capability</span>${["owner", "admin", "moderator", "support"].map((r) => `<span>${ROLE_LABEL[r]}</span>`).join("")}</div>${PERMISSION_TABLE.map(([l, p]) => `<div class="tr rp static"><span>${l}</span>${["owner", "admin", "moderator", "support"].map((r) => `<span>${rolesWith(p).includes(r) ? icon("check", "okc") : `<span class="mute">—</span>`}</span>`).join("")}</div>`).join("")}</div>
      <p class="hint">This table describes the UI. The real enforcement is in <code>firestore.rules</code> and is checked on every read and write.</p></div>
    <div class="card glass"><h3>${icon("campaign")} Broadcast settings <small class="mute">(enforced defaults)</small></h3><ul class="plain"><li>Batch size: 100 recipients (200 writes) per atomic batch</li><li>Duplicate window: identical broadcasts blocked for 24 hours</li><li>Selected-user limit: 200 per broadcast</li><li>Broadcast to everyone requires typing SEND</li><li>Daily-quota guard: blocks sends needing over 19,000 writes</li></ul></div>
    <div class="card glass"><h3>${icon("gavel")} Moderation settings <small class="mute">(enforced by rules)</small></h3><ul class="plain"><li>Moderators: warn, and suspend up to 29 days</li><li>Only administrators and the owner can ban or lift a ban</li><li>Every decision needs a written reason (5+ characters)</li><li>Reports never trigger automatic penalties</li><li>Evidence is readable only after a logged investigation is opened</li></ul></div>
    <div class="card glass"><h3>${icon("tune")} Dashboard preferences</h3><label class="chk"><input type="checkbox" id="pcompact" ${localStorage.getItem("nxadm:compact") === "1" ? "checked" : ""}> Compact tables</label><label class="fld">Default analytics range<select id="prange">${[7, 30, 90].map((d) => `<option value="${d}" ${Number(localStorage.getItem("nxadm:range") || 30) === d ? "selected" : ""}>Last ${d} days</option>`).join("")}</select></label><p class="hint">Stored in this browser only.</p></div>
  </section>`;
  $$("[data-n]", el).forEach((c) => c.onchange = async () => { try { await saveNotificationPrefs({ [c.dataset.n]: c.checked }); toast("Notification preference saved."); } catch (e) { toast(friendlyError(e, "save this preference"), "err"); } });
  $("#pcompact", el).onchange = (e) => { try { localStorage.setItem("nxadm:compact", e.target.checked ? "1" : "0"); } catch {} document.body.classList.toggle("compact", e.target.checked); };
  $("#prange", el).onchange = (e) => { try { localStorage.setItem("nxadm:range", e.target.value); } catch {} toast("Saved."); };
  loadStaff(el, owner);
}
async function loadStaff(el, owner) {
  const box = $("#staff", el);
  try {
    const s = await F.getDocs(F.query(col("adminRoles"), F.limit(100))), rows = await Promise.all(s.docs.map(async (d) => ({ uid: d.id, ...d.data(), p: await getProfile(d.id) })));
    rows.sort((a, b) => ["owner", "admin", "moderator", "support"].indexOf(a.role) - ["owner", "admin", "moderator", "support"].indexOf(b.role));
    box.innerHTML = `<div class="table"><div class="tr th r5"><span>Member</span><span>Role</span><span class="hide-sm">NetChat no.</span><span>Active</span><span></span></div>${rows.map((r) => `<div class="tr r5 static"><span class="cell-u">${avatar(r.p, 32)}<b>${esc(displayName(r.p))}</b></span><span>${pill(ROLE_LABEL[r.role] || r.role, r.role === "owner" ? "ok" : "info")}</span><span class="hide-sm">${esc(r.p.netChatID || r.netChatID || "")}</span><span>${r.active ? "Yes" : "No"}</span><span>${owner && r.role !== "owner" ? `<button class="btn ghost sm" data-role="${r.uid}">Change</button><button class="btn danger sm" data-del="${r.uid}">Remove</button>` : ""}</span></div>`).join("")}</div>
      ${owner ? `<h4>Add a team member</h4><div class="toolbar"><div class="search">${icon("search")}<input id="newm" placeholder="NetChat number (NC…) or exact e-mail"></div><select id="newr"><option value="moderator">Moderator</option><option value="support">Support agent</option><option value="admin">Administrator</option></select><button class="btn primary" id="addm">Add</button></div><p class="hint">The person must already have a verified NetChat account. Only the owner can change roles; Firestore rules reject everyone else.</p>` : `<p class="hint">Only the owner can assign or remove roles.</p>`}`;
    if (!owner) return;
    const writeRole = async (uid, role, active, p, type, reason) => { const b = F.writeBatch(db); b.set(F.doc(db, "adminRoles", uid), { role, active, displayName: displayName(p), netChatID: p.netChatID || "", grantedBy: S.user.uid, updatedAt: F.serverTimestamp() }); auditInBatch(b, type, uid, reason, { role, active, name: displayName(p) }, "admin"); await b.commit(); };
    $("#addm", el).onclick = async () => {
      const v = $("#newm", el).value.trim(), role = $("#newr", el).value; if (!v) return;
      try {
        const q = /^NC\d{11}$/i.test(v) ? F.where("netChatID", "==", v.toUpperCase()) : F.where("userEmail", "==", v.toLowerCase());
        let u = await F.getDocs(F.query(col("user"), q, F.limit(1)));
        if (u.empty && v.includes("@")) {
          const hit = await F.getDocs(F.query(col("userPrivate"), F.where("email", "==", v.toLowerCase()), F.limit(1)));
          if (!hit.empty) u = await F.getDocs(F.query(col("user"), F.where("theNewCreatedUser", "==", hit.docs[0].id), F.limit(1)));
        }
        if (u.empty) return toast("No NetChat user matches that NetChat number or e-mail.", "err");
        const p = { uid: u.docs[0].id, ...u.docs[0].data() }; if (p.uid === S.user.uid) return toast("You are the owner already.", "err");
        const c = await confirmDialog({ title: "Grant " + ROLE_LABEL[role], body: `<p>Give <b>${esc(displayName(p))}</b> (${esc(p.netChatID)}) the <b>${ROLE_LABEL[role]}</b> role?</p>`, confirmLabel: "Grant role", reason: true }); if (!c.ok) return;
        await writeRole(p.uid, role, true, p, "role_assign", c.reason); toast("Role granted."); loadStaff(el, owner);
      } catch (e) { toast(friendlyError(e, "grant this role"), "err"); }
    };
    $$("[data-role]", el).forEach((b) => b.onclick = async () => { const r = rows.find((x) => x.uid === b.dataset.role);
      const c = await confirmDialog({ title: "Change role", body: `<p>${esc(displayName(r.p))}</p>`, extra: `<label class="fld">New role<select id="dlgRole">${["admin", "moderator", "support"].map((x) => `<option value="${x}" ${x === r.role ? "selected" : ""}>${ROLE_LABEL[x]}</option>`).join("")}</select></label><label class="chk"><input type="checkbox" id="dlgAct" ${r.active ? "checked" : ""}> Active</label>`, reason: true, confirmLabel: "Save" }); if (!c.ok) return;
      try { await writeRole(r.uid, $("#dlgRole", c.root).value, $("#dlgAct", c.root).checked, r.p, "role_change", c.reason); toast("Role updated."); loadStaff(el, owner); } catch (e) { toast(friendlyError(e, "change this role"), "err"); } });
    $$("[data-del]", el).forEach((b) => b.onclick = async () => { const r = rows.find((x) => x.uid === b.dataset.del);
      const c = await confirmDialog({ title: "Remove from staff", danger: true, body: `<p>Remove <b>${esc(displayName(r.p))}</b>'s ${ROLE_LABEL[r.role]} role? They immediately lose all administrative access.</p>`, reason: true, confirmLabel: "Remove" }); if (!c.ok) return;
      try { const bt = F.writeBatch(db); bt.delete(F.doc(db, "adminRoles", r.uid)); auditInBatch(bt, "role_remove", r.uid, c.reason, { role: r.role, name: displayName(r.p) }, "admin"); await bt.commit(); toast("Role removed."); loadStaff(el, owner); } catch (e) { toast(friendlyError(e, "remove this role"), "err"); } });
  } catch (e) { box.innerHTML = e.code === "permission-denied" ? empty("lock", "Staff list is visible to the owner and administrators") : errState(friendlyError(e, "load staff"), false); }
}
