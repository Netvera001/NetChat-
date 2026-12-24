/* NetChat Administration — Verification (users, channels, groups, communities).
   Administrators have the final say. Nothing is automatic: challenges are issued by an admin, completion only unlocks a
   REQUEST, and the badge exists only when an admin writes verifications/{type_id}. Every action is audited and, where the
   owner must know, a notice is placed in their existing SystemInbox. */
import { F, db, S, can, $, $$, esc, icon, fmtDate, ms, avatar, pill, empty, errState, loading, friendlyError, toast, openDrawer, closeDrawer, getProfile, displayName, auditInBatch } from "./admin-core.js";
import { queueSystemPush } from "./admin-push.js";
import { createGrowth, normChallenge, TYPE_LABEL, NOUN, entityKey, ENTITY_TYPES } from "./netchat-growth.js";

const G = createGrowth(db);
const BADGE_SVG = `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" style="vertical-align:-3px"><circle cx="12" cy="12" r="10.5" fill="#1d9bf0"/><path d="M7.4 12.6l3.1 3.1 6.1-6.6" stroke="#fff" stroke-width="2.3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const HOUR = 3600000, DAY = 24 * HOUR;
const TERMINAL = ["cancelled", "replaced", "retry_declined", "completed", "expired"];
const TONE = { active: "info", scheduled: "info", completed: "ok", expired: "bad", cancelled: "", replaced: "", retry_offered: "warn", retry_declined: "", pending: "warn", approved: "ok", rejected: "bad", verified: "ok", revoked: "bad" };
const KIND = (c) => c.kind === "continuation" ? `Continuation retry${c.attempt ? ` #${c.attempt}` : ""}` : c.status === "replaced" ? "Replaced" : "New challenge";
const ts = (n) => F.Timestamp.fromMillis(n);
const fmtShort = (t) => { const m = ms(t); return m ? new Date(m).toLocaleString([], { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "—"; };
const toLocalInput = (n) => { const d = new Date(n - new Date(n).getTimezoneOffset() * 60000); return d.toISOString().slice(0, 16); };
const keyFor = (c) => c.entityKey || entityKey(c.entityType, c.entityId);
const lc = (type) => ({ user: "account", channel: "channel", group: "group", community: "community" }[type]);

let st;
export async function render(el) {
  st = { el, tab: "requests", type: "", rstatus: "pending", rows: [] };
  if (!can("verify")) { el.innerHTML = empty("lock", "No access", "Verification is managed by owners and administrators."); return; }
  el.innerHTML = `<div class="toolbar glass vf-toolbar"><select id="vfType" aria-label="Entity type"><option value="">All types</option>${ENTITY_TYPES.map((t) => `<option value="${t}">${TYPE_LABEL[t]}</option>`).join("")}</select>
    <form id="vfFind" class="vf-find"><select id="vfFT" aria-label="Look up type">${ENTITY_TYPES.map((t) => `<option value="${t}">${TYPE_LABEL[t]}</option>`).join("")}</select><div class="search">${icon("search")}<input id="vfFI" placeholder="NetChat ID (NC…), channel ID (CH…), group or community ID" aria-label="Entity identifier"></div><button class="btn primary" type="submit">${icon("open_in_new")}Open</button></form></div>
    <p class="hint">Look up any user, channel, group or community to see its real growth statistics, issue or manage a challenge, verify it manually, or remove verification. Challenge progress is computed from recorded join/follow/registration events.</p>
    <div class="tabs" id="vfTabs"><button data-t="requests" class="on">Requests <span class="pill warn" id="vfPend" hidden></span></button><button data-t="challenges">Challenges</button><button data-t="verified">Verified &amp; removed</button></div>
    <div id="vfSub"></div><div id="vfList">${loading()}</div>`;
  $("#vfType").onchange = (e) => { st.type = e.target.value; load(); };
  $("#vfTabs").onclick = (e) => { const b = e.target.closest("[data-t]"); if (!b) return; st.tab = b.dataset.t; $$("#vfTabs button").forEach((x) => x.classList.toggle("on", x === b)); load(); };
  $("#vfFind").onsubmit = async (e) => { e.preventDefault(); const t = $("#vfFT").value, v = $("#vfFI").value.trim(); if (!v) return; await openByInput(t, v); };
  $("#vfList").addEventListener("click", (e) => {
    const r = e.target.closest("[data-open]"); if (r) openEntity(r.dataset.type, r.dataset.open, { requestId: r.dataset.req });
    const rs = e.target.closest("[data-rs]"); if (rs) { st.rstatus = rs.dataset.rs; load(); }
  });
  await sweep(true);
  try { const pf = JSON.parse(sessionStorage.getItem("nfVfPrefill") || "null"); sessionStorage.removeItem("nfVfPrefill"); if (pf && pf.type && pf.id) { $("#vfFT").value = pf.type; $("#vfFI").value = pf.id; await openByInput(pf.type, pf.id); } } catch { /* ignore */ }
  await load();
}

/* ------------------------------------------------------------------ lookup */
async function openByInput(type, raw) {
  try {
    let id = raw.trim();
    if (type === "user") {
      if (/^NC\d{11}$/i.test(id)) { const q = await F.getDocs(F.query(F.collection(db, "user"), F.where("netChatID", "==", id.toUpperCase()), F.limit(1))); if (q.empty) return toast("No user has that NetChat ID.", "err"); id = q.docs[0].id; }
    } else if (type === "channel") id = id.toUpperCase();
    return openEntity(type, id);
  } catch (e) { toast(friendlyError(e, "look that up"), "err"); }
}

/* ------------------------------------------------------------------ entities */
export async function loadEntity(type, id) {
  if (type === "user") { const p = await getProfile(id); if (!p || p.missing) return null; return { type, id, key: entityKey(type, id), name: displayName(p), image: p.profileImage || "", ownerUid: id, extra: p.netChatID || "" }; }
  const path = type === "channel" ? ["channels", id] : type === "community" ? ["communities", id] : ["chats", id];
  const s = await F.getDoc(F.doc(db, ...path)); if (!s.exists()) return null; const d = s.data();
  if (type === "group" && !(d.isGroup === true || d.type === "group")) return null;
  const name = type === "group" ? (d.groupName || d.name || "Group") : d.name;
  return { type, id, key: entityKey(type, id), name, image: type === "group" ? (d.groupImage || "") : (d.imageUrl || ""), ownerUid: type === "group" ? d.createdBy : d.ownerId, deleted: d.deleted === true, extra: type === "channel" ? d.visibility : type === "group" ? `${(d.participants || []).length} members` : d.visibility };
}

/* ------------------------------------------------------------------ notices (existing SystemInbox) */
const INBOX = (uid) => F.collection(db, "systemInbox", uid, "items");
/** Adds a notice to the batch unless an item with this deterministic id already exists (no duplicates on retries). */
async function addNotice(batch, uid, id, { title, body, type = "verification", entityType, entityId, challengeId }) {
  if (!uid) return false;
  const ref = id ? F.doc(INBOX(uid), id) : F.doc(INBOX(uid));
  if (id && (await F.getDoc(ref).catch(() => null))?.exists()) return false;
  const data = { type, title: String(title).slice(0, 140), body: String(body).slice(0, 4000), read: false, createdAt: F.serverTimestamp() };
  if (entityType) { data.entityType = entityType; data.entityId = entityId; } if (challengeId) data.challengeId = challengeId;
  batch.set(ref, data); queueSystemPush(uid, ref.id); return true;   // phone alert is sent a few seconds later, after the caller commits
}
const whereToOpen = (type) => type === "user" ? "Open Settings → My Profile → Verification & Growth" : `Open the ${lc(type)}’s Verification & growth screen`;
const N = {
  issued: (e, c) => ({ title: "Verification challenge started", body: `The NetChat Administration Team started a verification challenge for your ${lc(e.type)}${e.type === "user" ? "" : ` “${e.name}”`}.\n\nGoal: ${c.target.toLocaleString()} new ${NOUN[e.type]}.\nStarts: ${fmtShort(c.startsAt)}\nDeadline: ${fmtShort(c.deadline)}\n\nOnly new ${NOUN[e.type]} after the start time count. Your existing ${NOUN[e.type]} and statistics are never reduced.${c.activity?.min ? `\nActivity requirement: ${c.activity.min} ${e.type === "channel" ? "active followers" : "messages"}.` : ""}${c.message ? `\n\nMessage from the team: ${c.message}` : ""}\n\n${whereToOpen(e.type)} to follow your progress.` }),
  completed: (e, p, t) => ({ title: "Challenge completed", body: `You completed your verification challenge${e.type === "user" ? "" : ` for “${e.name}”`} with ${p.toLocaleString()} of ${t.toLocaleString()}.\n\nCompleting a challenge doesn’t verify you automatically. ${whereToOpen(e.type)} and tap Request Verification so the team can review it.` }),
  expired: (e, p, t) => ({ title: "Verification challenge ended", body: `Your verification challenge${e.type === "user" ? "" : ` for “${e.name}”`} ended with ${p.toLocaleString()} of ${t.toLocaleString()}.\n\nYour ${NOUN[e.type]} and statistics are not affected. The team may offer you a retry that continues from your progress.` }),
  retry: (e, c) => ({ title: "Retry offered", body: `The NetChat Administration Team offered you another chance${e.type === "user" ? "" : ` for “${e.name}”`}.\n\nYour earned progress of ${c.baseProgress.toLocaleString()} is kept and continues toward ${c.target.toLocaleString()}. You’ll have ${c.durationHours >= 48 && c.durationHours % 24 === 0 ? `${c.durationHours / 24} days` : `${c.durationHours} hours`} starting when you accept.\n\n${whereToOpen(e.type)} to accept or decline.${c.message ? `\n\nMessage from the team: ${c.message}` : ""}` }),
  cancelled: (e) => ({ title: "Verification challenge cancelled", body: `The NetChat Administration Team cancelled the verification challenge${e.type === "user" ? "" : ` for “${e.name}”`}. Your ${NOUN[e.type]} and statistics are not affected.` }),
  updated: (e, c, prev) => ({ title: "Verification challenge updated", body: `The NetChat Administration Team updated your verification challenge${e.type === "user" ? "" : ` for “${e.name}”`}.\n\nGoal: ${prev.target.toLocaleString()} → ${c.target.toLocaleString()}\nDeadline: ${fmtShort(c.deadline)}\n\nYour earned progress is kept.` }),
  verified: (e) => ({ title: "You’re verified", body: e.type === "user" ? "Congratulations! Your NetChat account has officially been verified by the NetChat Administration Team. Your profile now displays the verified badge." : `Congratulations! Your NetChat ${lc(e.type)} “${e.name}” has officially been verified by the NetChat Administration Team. It now displays the verified badge.` }),
  rejected: (e, reason) => ({ title: "Verification request reviewed", body: `The NetChat Administration Team reviewed your verification request${e.type === "user" ? "" : ` for “${e.name}”`} and isn’t able to approve it right now.${reason ? `\n\n${reason}` : ""}\n\nYour ${NOUN[e.type]} and statistics are not affected.` }),
  revoked: (e, reason) => ({ title: "Verified badge removed", body: `The NetChat Administration Team removed the verified badge${e.type === "user" ? " from your account" : ` from “${e.name}”`}.${reason ? `\n\nReason: ${reason}` : ""}\n\nYour ${NOUN[e.type]} and statistics are not affected.` }),
  unverified: (e) => ({ title: "Verified badge removed", body: `The verified badge${e.type === "user" ? " on your account" : ` on “${e.name}”`} was removed by the NetChat Administration Team. Your ${NOUN[e.type]} and statistics are not affected.` })
};

/* ------------------------------------------------------------------ sweep: persist transitions that happened by time */
async function sweep(quiet) {
  try {
    const snap = await F.getDocs(F.query(F.collection(db, "verificationChallenges"), F.where("status", "==", "active"), F.limit(200)));
    let n = 0;
    for (const d of snap.docs) {
      const ch = { id: d.id, ...d.data() }, ev = await G.evaluate(ch);
      if (ev.status !== "completed" && ev.status !== "expired") continue;
      if (await persistOutcome(ch, ev)) n++;
    }
    if (n && !quiet) toast(`${n} challenge${n === 1 ? "" : "s"} updated.`);
    return n;
  } catch (e) { console.warn("Verification sweep failed", e); if (!quiet) toast(friendlyError(e, "refresh challenges"), "err"); return 0; }
}
async function persistOutcome(ch, ev) {
  const ent = { type: ch.entityType, id: ch.entityId, name: ch.entityName || ch.entityId };
  const b = F.writeBatch(db);
  b.update(F.doc(db, "verificationChallenges", ch.id), { status: ev.status, result: { progress: ev.progress, target: ev.target, at: Date.now(), by: "admin-sweep" }, updatedBy: S.user.uid, updatedAt: F.serverTimestamp() });
  const msg = ev.status === "completed" ? N.completed(ent, ev.progress, ev.target) : N.expired(ent, ev.progress, ev.target);
  await addNotice(b, ch.ownerUid, `vc_${ch.id}_${ev.status}`, { ...msg, entityType: ch.entityType, entityId: ch.entityId, challengeId: ch.id });
  auditInBatch(b, `verification_challenge_${ev.status}`, keyFor(ch), "", { entityType: ch.entityType, entityId: ch.entityId, challengeId: ch.id, previousStatus: "active", newStatus: ev.status, progress: ev.progress, target: ev.target }, "verification");
  try { await b.commit(); return true; } catch (e) { console.warn("persistOutcome", e); return false; }
}

/* ------------------------------------------------------------------ lists */
async function load() {
  const list = $("#vfList"), sub = $("#vfSub"); if (!list) return; list.innerHTML = loading(); sub.innerHTML = "";
  try {
    if (st.tab === "requests") {
      const snap = await F.getDocs(F.query(F.collection(db, "verificationRequests"), F.orderBy("createdAt", "desc"), F.limit(100)));
      let rows = snap.docs.map((d) => ({ id: d.id, ...d.data() })); const pend = rows.filter((r) => r.status === "pending").length;
      const pb = $("#vfPend"); if (pb) { pb.hidden = !pend; pb.textContent = pend; }
      sub.innerHTML = `<div class="seg vf-seg">${["pending", "approved", "rejected", ""].map((s) => `<button data-rs="${s}" class="${st.rstatus === s ? "on" : ""}">${s ? s[0].toUpperCase() + s.slice(1) : "All"}</button>`).join("")}</div>`;
      rows = rows.filter((r) => (!st.type || r.entityType === st.type) && (!st.rstatus || r.status === st.rstatus));
      if (!rows.length) { list.innerHTML = empty("verified", st.rstatus === "pending" ? "No pending requests" : "No requests", "Requests appear when an owner completes a challenge and asks to be verified."); return; }
      const ch = new Map(); await Promise.all([...new Set(rows.map((r) => r.challengeId))].map(async (id) => { const s = await F.getDoc(F.doc(db, "verificationChallenges", id)).catch(() => null); if (s?.exists()) ch.set(id, { id, ...s.data() }); }));
      const prog = new Map(); await Promise.all(rows.slice(0, 25).map(async (r) => { const c = ch.get(r.challengeId); if (c) prog.set(r.id, await G.evaluate(c).catch(() => null)); }));
      list.innerHTML = `<div class="table glass"><div class="tr th vf-r4"><span>Entity</span><span>Progress</span><span class="hide-sm">Requested</span><span>Status</span></div>${rows.map((r) => { const e = prog.get(r.id);
        return `<button class="tr vf-r4" data-open="${esc(r.entityId)}" data-type="${esc(r.entityType)}" data-req="${esc(r.id)}"><span><b>${esc(r.entityName || r.entityId)}</b><small class="mute block">${esc(TYPE_LABEL[r.entityType] || r.entityType)}</small></span><span>${e ? `${e.progress.toLocaleString()} / ${e.target.toLocaleString()}` : "—"}</span><span class="hide-sm">${esc(fmtShort(r.createdAt))}</span><span>${pill(r.status, TONE[r.status])}</span></button>`; }).join("")}</div>`;
    } else if (st.tab === "challenges") {
      const snap = await F.getDocs(F.query(F.collection(db, "verificationChallenges"), F.orderBy("createdAt", "desc"), F.limit(100)));
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((c) => !st.type || c.entityType === st.type);
      if (!rows.length) { list.innerHTML = empty("flag", "No challenges yet", "Open a user, channel, group or community above to issue one."); return; }
      const evs = new Map(); await Promise.all(rows.slice(0, 30).map(async (c) => evs.set(c.id, await G.evaluate(c).catch(() => null))));
      list.innerHTML = `<div class="table glass"><div class="tr th vf-r4"><span>Entity</span><span>Progress</span><span class="hide-sm">Deadline</span><span>Status</span></div>${rows.map((c) => { const e = evs.get(c.id), n = normChallenge(c);
        return `<button class="tr vf-r4" data-open="${esc(c.entityId)}" data-type="${esc(c.entityType)}"><span><b>${esc(c.entityName || c.entityId)}</b><small class="mute block">${esc(TYPE_LABEL[c.entityType])} · ${esc(KIND(c))}</small></span><span>${e ? `${e.progress.toLocaleString()} / ${e.target.toLocaleString()}` : `— / ${c.target}`}</span><span class="hide-sm">${esc(fmtShort(n.deadline))}</span><span>${pill(e ? e.label : c.status, TONE[e ? e.status : c.status])}</span></button>`; }).join("")}</div>`;
    } else {
      const snap = await F.getDocs(F.query(F.collection(db, "verifications"), F.orderBy("updatedAt", "desc"), F.limit(100)));
      const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((v) => !st.type || v.entityType === st.type);
      if (!rows.length) { list.innerHTML = empty("verified", "Nobody is verified yet", "Verified and removed profiles appear here."); return; }
      list.innerHTML = `<div class="table glass"><div class="tr th vf-r4"><span>Entity</span><span>Type</span><span class="hide-sm">Updated</span><span>Status</span></div>${rows.map((v) => `<button class="tr vf-r4" data-open="${esc(v.entityId)}" data-type="${esc(v.entityType)}"><span><b>${esc(v.entityName || v.entityId)}</b><small class="mute block">${v.manual ? "Verified directly by an administrator" : v.requestId ? "Approved from a request" : ""}</small></span><span>${esc(TYPE_LABEL[v.entityType])}</span><span class="hide-sm">${esc(fmtShort(v.updatedAt))}</span><span>${pill(v.status === "verified" ? "Verified" : "Removed", TONE[v.status])}</span></button>`).join("")}</div>`;
    }
  } catch (e) { console.warn(e); list.innerHTML = errState(friendlyError(e, "load this list")); const b = $("[data-retry]", list); if (b) b.onclick = load; }
}

/* ------------------------------------------------------------------ small modal with validation */
function modal(title, bodyHTML, { submit = "Save", danger = false, validate, onSubmit, wide = false } = {}) {
  return new Promise((resolve) => {
    const w = document.createElement("div"); w.className = "modal-back vf-modal-back";
    w.innerHTML = `<form class="modal glass vf-modal ${wide ? "wide" : ""}" role="dialog" aria-modal="true" aria-label="${esc(title)}"><h3>${esc(title)}</h3><div class="modal-body vf-mbody">${bodyHTML}</div><p class="err" id="vfErr" hidden></p><div class="modal-actions"><button type="button" class="btn ghost" data-no>Cancel</button><button type="submit" class="btn ${danger ? "danger" : "primary"}" data-yes>${esc(submit)}</button></div></form>`;
    document.body.appendChild(w);
    const form = $("form", w), err = (m) => { const e = $("#vfErr", w); e.textContent = m || ""; e.hidden = !m; };
    const close = (v) => { w.remove(); resolve(v); };
    $("[data-no]", w).onclick = () => close(false); w.addEventListener("mousedown", (e) => { if (e.target === w) close(false); });
    form.addEventListener("input", () => err(""));
    form.onsubmit = async (e) => {
      e.preventDefault(); const bad = validate ? validate(w) : ""; if (bad) return err(bad);
      const btn = $("[data-yes]", w); btn.disabled = true;
      try { await onSubmit(w); close(true); } catch (ex) { console.warn(ex); err(ex.code === "permission-denied" ? "The Firestore rules refused this action. Publish the latest firestore.rules." : friendlyError(ex, "save this")); btn.disabled = false; }
    };
    const first = $("input:not([type=hidden]),textarea,select", w); if (first) first.focus();
  });
}
const reasonField = (label = "Reason (kept in the audit log)") => `<label class="fld">${label}<textarea id="vfReason" rows="3" maxlength="500" placeholder="Explain why you are doing this…"></textarea></label>`;
const reasonVal = (w) => $("#vfReason", w).value.trim();
const needReason = (w) => (reasonVal(w).length < 5 ? "Please give a reason of at least 5 characters." : "");

/* ------------------------------------------------------------------ entity drawer */
async function openEntity(type, id, opts = {}) {
  const body = openDrawer(loading("Loading…"));
  try {
    const ent = await loadEntity(type, id);
    if (!ent) { body.innerHTML = empty("search_off", `${TYPE_LABEL[type]} not found`, "Check the identifier and try again."); return; }
    const key = ent.key;
    const [vSnap, chSnap, rqSnap, auSnap, stats, owner] = await Promise.all([
      F.getDoc(F.doc(db, "verifications", key)), F.getDocs(F.query(F.collection(db, "verificationChallenges"), F.where("entityKey", "==", key), F.limit(60))),
      F.getDocs(F.query(F.collection(db, "verificationRequests"), F.where("entityKey", "==", key), F.limit(60))),
      F.getDocs(F.query(F.collection(db, "adminAuditLogs"), F.where("targetId", "==", key), F.limit(60))).catch(() => ({ docs: [] })),
      G.stats(type, id).catch((e) => ({ error: e })), getProfile(ent.ownerUid)
    ]);
    const ver = vSnap.exists() ? vSnap.data() : null;
    const chs = chSnap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
    const reqs = rqSnap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
    const audits = auSnap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
    const evs = new Map(); await Promise.all(chs.map(async (c) => evs.set(c.id, await G.evaluate(c).catch(() => null))));
    const open = chs.find((c) => ["active", "retry_offered"].includes(c.status)) || null;
    const last = chs[0] || null;
    const ctx = { ent, ver, chs, evs, reqs, open, last, owner };
    body.innerHTML = drawerHTML(ctx, stats, audits, opts);
    wireDrawer(body, ctx, () => { openEntity(type, id, opts); });
  } catch (e) { console.warn(e); body.innerHTML = errState(friendlyError(e, "load this page")); }
}

function statsHTML(stats, type) {
  if (!stats || stats.error) return `<p class="err">Statistics could not be loaded${stats?.error?.code === "permission-denied" ? " (permission denied — publish the latest firestore.rules)" : ""}.</p>`;
  const noun = NOUN[type], max = Math.max(1, ...stats.history.buckets.map((b) => b.count || 0));
  return `<div class="vf-tiles">${[[`Total ${noun}`, stats.total], ["New · 24 h", stats.d1], ["New · 2 days", stats.d2], ["New · 7 days", stats.d7], ["New · 30 days", stats.d30], ["Active · 7 d", stats.active.value === null ? "—" : stats.active.value]].map(([l, v]) => `<div class="vf-tile"><b>${typeof v === "number" ? v.toLocaleString() : v}</b><span>${l}</span></div>`).join("")}</div>
    <div class="vf-chart" role="img" aria-label="New ${noun} per day">${stats.history.buckets.map((b) => `<i class="${b.count === null ? "na" : ""}" title="${esc(new Date(b.day).toLocaleDateString())}: ${b.count === null ? "not tracked" : b.count}" style="height:${b.count ? Math.max(6, Math.round(b.count / max * 100)) : 2}%"></i>`).join("")}</div>
    <p class="hint">New ${noun} per day (30 days). ${stats.trackingSince ? `History for this type starts ${esc(new Date(stats.trackingSince).toLocaleDateString())}; earlier days are grey = not tracked (not zero). ` : ""}${esc(stats.active.note)}</p>`;
}
function challengeBlock(c, ev, ent) {
  const n = normChallenge(c), st2 = ev ? ev.status : c.status;
  return `<div class="vf-ch" data-ch="${esc(c.id)}"><div class="vf-ch-h"><b>${esc(KIND(c))}</b>${pill(ev ? ev.label : c.status, TONE[st2])}</div>
    ${ev ? `<div class="vf-bar"><i style="width:${ev.pct}%"></i></div><div class="vf-nums"><b>${ev.progress.toLocaleString()} / ${ev.target.toLocaleString()}</b><span>${ev.remaining.toLocaleString()} to go</span></div>` : ""}
    <dl class="kv"><dt>Target</dt><dd>${c.target.toLocaleString()} new ${NOUN[ent.type]}</dd><dt>Starts</dt><dd>${esc(fmtShort(c.startsAt))}${c.status === "retry_offered" ? " (when the owner accepts)" : ""}</dd><dt>Deadline</dt><dd>${esc(c.status === "retry_offered" ? `${c.durationHours} h after acceptance` : fmtShort(n.deadline))}</dd>
    ${c.kind === "continuation" ? `<dt>Carried over</dt><dd>${(c.baseProgress || 0).toLocaleString()} from the previous attempt${c.previousId ? ` (<code>${esc(c.previousId.slice(0, 8))}…</code>)` : ""}</dd>` : ""}
    ${c.activity?.min ? `<dt>Activity requirement</dt><dd>${c.activity.min} ${ent.type === "channel" ? "active followers" : "messages"}${ev?.activity ? ` · now ${ev.activity.value ?? "n/a"} ${ev.activity.ok ? "✓" : ""}` : ""}</dd>` : ""}
    <dt>Retry allowed</dt><dd>${c.retryAllowed === false ? "No" : "Yes"}</dd>${c.message ? `<dt>Message to owner</dt><dd>${esc(c.message)}</dd>` : ""}${c.result ? `<dt>Final result</dt><dd>${c.result.progress?.toLocaleString?.() ?? c.result.progress} / ${c.result.target} · ${esc(fmtShort(c.result.at))}</dd>` : ""}<dt>Created</dt><dd>${esc(fmtShort(c.createdAt))}</dd></dl></div>`;
}
function drawerHTML(ctx, stats, audits, opts) {
  const { ent, ver, chs, evs, reqs, open, last, owner } = ctx, type = ent.type;
  const verified = ver?.status === "verified", pendingReq = reqs.find((r) => r.status === "pending");
  const lastEv = last ? evs.get(last.id) : null, canRetry = last && !open && ["expired", "retry_declined"].includes(lastEv?.status || last.status);
  const hist = chs.filter((c) => c !== open);
  return `<div class="prof vf-prof"><div class="prof-h">${avatar({ userFullname: ent.name, profileImage: ent.image }, 56)}<div><h2>${esc(ent.name)}${verified ? ` <span class="vf-badge" title="Verified">${BADGE_SVG}</span>` : ""}</h2><p>${pill(TYPE_LABEL[type], "info")} ${verified ? pill("Verified", "ok") : ver?.status === "revoked" ? pill("Verification removed", "bad") : pill("Not verified")} ${ent.deleted ? pill("Deleted", "bad") : ""}</p></div></div>
    <dl class="kv"><dt>${type === "user" ? "NetChat ID" : "Identifier"}</dt><dd><code>${esc(type === "user" ? (ent.extra || ent.id) : ent.id)}</code></dd>${type !== "user" ? `<dt>Owner</dt><dd>${esc(displayName(owner))} <span class="mute">${esc(owner?.netChatID || "")}</span></dd>` : ""}${ent.extra && type !== "user" ? `<dt>Details</dt><dd>${esc(ent.extra)}</dd>` : ""}
    ${ver ? `<dt>Verification</dt><dd>${ver.status === "verified" ? `Verified ${esc(fmtShort(ver.verifiedAt))}${ver.manual ? " · manually by an administrator" : ""}` : `Removed ${esc(fmtShort(ver.updatedAt))}`}${ver.reason ? `<br><span class="mute">${esc(ver.reason)}</span>` : ""}</dd>` : ""}</dl>
    <div class="actions vf-actions">
      ${open ? `<button class="btn" data-a="edit">${icon("tune")}Change target / deadline</button><button class="btn warn" data-a="replace">${icon("swap_horiz")}Replace challenge</button><button class="btn danger" data-a="cancel">${icon("cancel")}Cancel challenge</button>` : `<button class="btn primary" data-a="create">${icon("flag")}Create challenge</button>`}
      ${canRetry ? `<button class="btn" data-a="retry">${icon("replay")}Offer retry (continue progress)</button>` : ""}
      <button class="btn" data-a="message">${icon("mail")}Send message</button>
      ${verified ? `<button class="btn warn" data-a="revoke">${icon("gpp_bad")}Revoke</button><button class="btn ghost" data-a="unverify">${icon("remove_moderator")}Unverify</button>` : `<button class="btn" data-a="manual">${icon("verified")}Verify manually</button>`}
    </div>
    <h4>Growth</h4>${statsHTML(stats, type)}
    ${pendingReq ? `<h4>Verification request</h4><div class="vf-req"><div><b>Requested ${esc(fmtShort(pendingReq.createdAt))}</b><small class="mute block">${pendingReq.activityReport ? `Owner’s snapshot: ${pendingReq.activityReport.progress} / ${pendingReq.activityReport.target} — re-measured below from the records.` : ""}</small></div><div class="vf-req-a"><button class="btn primary" data-a="approve" data-req="${esc(pendingReq.id)}">${icon("check")}Approve</button><button class="btn danger" data-a="reject" data-req="${esc(pendingReq.id)}">${icon("close")}Reject</button></div></div>` : ""}
    <h4>Current challenge</h4>${open ? challengeBlock(open, evs.get(open.id), ent) : `<p class="hint">No active challenge. Normal growth above is unaffected.</p>`}
    ${hist.length ? `<h4>Challenge history</h4>${hist.map((c) => challengeBlock(c, evs.get(c.id), ent)).join("")}` : ""}
    ${reqs.length ? `<h4>Requests</h4>${reqs.map((r) => `<div class="vf-line"><span>${esc(fmtShort(r.createdAt))}</span><span>${pill(r.status, TONE[r.status])}</span><span class="mute">${esc(r.decisionReason || "")}</span></div>`).join("")}` : ""}
    <h4>Audit trail</h4>${audits.length ? audits.map((a) => `<div class="vf-line"><span>${esc(fmtShort(a.createdAt))}</span><span><b>${esc(String(a.type).replace(/^verification_/, "").replace(/_/g, " "))}</b>${a.meta?.previousStatus || a.meta?.newStatus ? ` <span class="mute">${esc(a.meta.previousStatus || "—")} → ${esc(a.meta.newStatus || "—")}</span>` : ""}</span><span class="mute">${esc(a.actorRole || "")}${a.reason ? ` · ${esc(a.reason)}` : ""}</span></div>`).join("") : `<p class="hint">No verification actions recorded yet.</p>`}</div>`;
}

/* ------------------------------------------------------------------ actions */
function durationFields(defaultHours = 168) {
  const d = defaultHours % 24 === 0 ? defaultHours / 24 : defaultHours, u = defaultHours % 24 === 0 ? "24" : "1";
  return `<div class="fld"><span>Duration</span><div class="vf-inline"><input id="vfDur" type="number" min="1" max="2160" step="1" value="${d}" inputmode="numeric"><select id="vfUnit"><option value="1" ${u === "1" ? "selected" : ""}>hours</option><option value="24" ${u === "24" ? "selected" : ""}>days</option></select></div></div>`;
}
const readHours = (w) => Math.round(Number($("#vfDur", w).value) * Number($("#vfUnit", w).value));
const checkHours = (h) => (!Number.isInteger(h) || h < 1 || h > 2160 ? "Choose a duration between 1 hour and 90 days." : "");

async function createChallenge(ctx, replacing) {
  const { ent, open } = ctx;
  const body = `${replacing ? `<p class="hint warn">The current challenge will be marked <b>Replaced</b> and keeps its history. The new one starts from <b>0</b> because you are explicitly creating a new, independent challenge. To keep earned progress instead, use <i>Change target / deadline</i> or <i>Offer retry</i>.</p>` : ""}
    <label class="fld">Target (new ${NOUN[ent.type]})<input id="vfTarget" type="number" min="1" max="10000000" step="1" inputmode="numeric" placeholder="e.g. 500"></label>${durationFields(168)}
    <div class="fld"><span>Activation time</span><div class="vf-seg2"><label><input type="radio" name="vfStart" value="now" checked> Start now</label><label><input type="radio" name="vfStart" value="later"> Schedule</label></div><input id="vfStartAt" type="datetime-local" min="${toLocalInput(Date.now())}" disabled></div>
    <label class="fld">Optional activity requirement (${ent.type === "channel" ? "followers who opened the channel" : ent.type === "user" ? "not applicable" : "messages sent"} during the challenge)<input id="vfAct" type="number" min="0" step="1" inputmode="numeric" placeholder="Leave empty for none" ${ent.type === "user" ? "disabled" : ""}></label>
    <label class="fld">Message to the owner (optional)<textarea id="vfMsg" rows="3" maxlength="600" placeholder="Shown in their notice and challenge card"></textarea></label>
    <label class="chk"><input type="checkbox" id="vfRetry" checked> Allow a retry that continues from earned progress</label>${reasonField()}`;
  const done = modal(replacing ? "Replace challenge" : "Create challenge", body, {
    submit: replacing ? "Replace and start" : "Create challenge", wide: true,
    validate: (w) => { const t = Number($("#vfTarget", w).value); if (!Number.isInteger(t) || t < 1 || t > 10000000) return "Enter a whole-number target between 1 and 10,000,000."; const h = checkHours(readHours(w)); if (h) return h;
      if ($("input[name=vfStart]:checked", w).value === "later") { const v = new Date($("#vfStartAt", w).value).getTime(); if (!v || v < Date.now() - 60000) return "Choose a start time in the future."; if (v > Date.now() + 90 * DAY) return "Schedule within 90 days."; }
      const a = $("#vfAct", w).value; if (a !== "" && (!Number.isInteger(Number(a)) || Number(a) < 0)) return "Activity requirement must be a whole number."; return needReason(w); },
    onSubmit: async (w) => {
      const target = Number($("#vfTarget", w).value), hours = readHours(w), later = $("input[name=vfStart]:checked", w).value === "later";
      const startMs = later ? new Date($("#vfStartAt", w).value).getTime() : Date.now(), actMin = $("#vfAct", w).value === "" ? 0 : Number($("#vfAct", w).value), message = $("#vfMsg", w).value.trim(), reason = reasonVal(w);
      const ref = F.doc(F.collection(db, "verificationChallenges")), b = F.writeBatch(db);
      const data = { entityType: ent.type, entityId: ent.id, entityKey: ent.key, entityName: ent.name, ownerUid: ent.ownerUid, kind: "new", attempt: 1, target, baseProgress: 0, startsAt: ts(startMs), deadline: ts(startMs + hours * HOUR), durationHours: hours, status: "active", activity: actMin ? { min: actMin } : null, message, retryAllowed: $("#vfRetry", w).checked, createdBy: S.user.uid, createdAt: F.serverTimestamp() };
      if (replacing && open) {
        const ev = ctx.evs.get(open.id);
        b.update(F.doc(db, "verificationChallenges", open.id), { status: "replaced", result: { progress: ev ? ev.progress : 0, target: open.target, at: Date.now(), by: "admin-replace" }, updatedBy: S.user.uid, updatedAt: F.serverTimestamp() });
        auditInBatch(b, "verification_challenge_replaced", ent.key, reason, { entityType: ent.type, entityId: ent.id, challengeId: open.id, previousStatus: open.status, newStatus: "replaced", replacedBy: ref.id }, "verification");
      }
      b.set(ref, data);
      auditInBatch(b, "verification_challenge_created", ent.key, reason, { entityType: ent.type, entityId: ent.id, challengeId: ref.id, previousStatus: replacing ? "replaced" : "none", newStatus: "active", target, hours, startsAt: startMs }, "verification");
      await addNotice(b, ent.ownerUid, `vc_${ref.id}_issued`, { ...N.issued(ent, { ...data, startsAt: ts(startMs), deadline: ts(startMs + hours * HOUR), activity: actMin ? { min: actMin } : null }), entityType: ent.type, entityId: ent.id, challengeId: ref.id });
      await b.commit();
    }
  });
  const w = document.querySelector(".vf-modal-back");
  if (w) w.addEventListener("change", (e) => { if (e.target.name === "vfStart") { const at = $("#vfStartAt", w); at.disabled = e.target.value !== "later"; if (!at.disabled) at.focus(); } });
  return done;
}

async function editChallenge(ctx) {
  const { ent, open } = ctx, c = normChallenge(open), ev = ctx.evs.get(open.id);
  const body = `<p class="hint">Earned progress (<b>${ev ? ev.progress.toLocaleString() : 0}</b>) is never reset: it is always counted from the recorded events, so changing the target keeps what the owner already earned.</p>
    <label class="fld">Target<input id="vfTarget" type="number" min="1" max="10000000" step="1" value="${open.target}"></label>
    <div class="fld"><span>New deadline</span><input id="vfDeadline" type="datetime-local" value="${toLocalInput(ms(c.deadline))}"></div>
    <label class="fld">Message to the owner (optional)<textarea id="vfMsg" rows="2" maxlength="600">${esc(open.message || "")}</textarea></label>
    <label class="chk"><input type="checkbox" id="vfNotify" checked> Notify the owner in their NetChat inbox</label>${reasonField()}`;
  return modal("Change target / deadline", body, {
    validate: (w) => { const t = Number($("#vfTarget", w).value); if (!Number.isInteger(t) || t < 1 || t > 10000000) return "Enter a whole-number target between 1 and 10,000,000."; const d = new Date($("#vfDeadline", w).value).getTime(), s = ms(c.startsAt);
      if (!d) return "Choose a deadline."; if (d <= s) return "The deadline must be after the start time."; if (d - s > 2160 * HOUR) return "The window can be at most 90 days."; if (d < Date.now() && !(ev && ev.status === "expired")) return "Choose a deadline in the future."; return needReason(w); },
    onSubmit: async (w) => {
      const target = Number($("#vfTarget", w).value), dl = new Date($("#vfDeadline", w).value).getTime(), reason = reasonVal(w), s = ms(c.startsAt), hours = Math.max(1, Math.min(2160, Math.round((dl - s) / HOUR)));
      const upd = { target, deadline: ts(dl), durationHours: hours, message: $("#vfMsg", w).value.trim(), updatedBy: S.user.uid, updatedAt: F.serverTimestamp() }, b = F.writeBatch(db);
      b.update(F.doc(db, "verificationChallenges", open.id), upd);
      auditInBatch(b, "verification_challenge_updated", ent.key, reason, { entityType: ent.type, entityId: ent.id, challengeId: open.id, previousStatus: open.status, newStatus: "active", previousTarget: open.target, newTarget: target, previousDeadline: ms(c.deadline), newDeadline: dl, progressKept: ev ? ev.progress : null }, "verification");
      if ($("#vfNotify", w).checked) await addNotice(b, ent.ownerUid, null, { ...N.updated(ent, { target, deadline: ts(dl) }, { target: open.target }), entityType: ent.type, entityId: ent.id, challengeId: open.id });
      await b.commit();
    }
  });
}

async function cancelChallenge(ctx) {
  const { ent, open } = ctx, ev = ctx.evs.get(open.id);
  return modal("Cancel challenge", `<p class="hint">The challenge is marked <b>Cancelled</b> and stays in the history with its last progress (${ev ? ev.progress.toLocaleString() : 0} / ${open.target.toLocaleString()}). Followers/members/registrations are never reduced.</p><label class="chk"><input type="checkbox" id="vfNotify" checked> Notify the owner</label>${reasonField()}`, {
    submit: "Cancel challenge", danger: true, validate: needReason,
    onSubmit: async (w) => {
      const reason = reasonVal(w), b = F.writeBatch(db);
      b.update(F.doc(db, "verificationChallenges", open.id), { status: "cancelled", result: { progress: ev ? ev.progress : 0, target: open.target, at: Date.now(), by: "admin-cancel" }, updatedBy: S.user.uid, updatedAt: F.serverTimestamp() });
      auditInBatch(b, "verification_challenge_cancelled", ent.key, reason, { entityType: ent.type, entityId: ent.id, challengeId: open.id, previousStatus: open.status, newStatus: "cancelled", progress: ev ? ev.progress : 0 }, "verification");
      if ($("#vfNotify", w).checked) await addNotice(b, ent.ownerUid, `vc_${open.id}_cancelled`, { ...N.cancelled(ent), entityType: ent.type, entityId: ent.id, challengeId: open.id });
      await b.commit();
    }
  });
}

async function offerRetry(ctx) {
  const { ent, last } = ctx, ev = ctx.evs.get(last.id), progress = ev ? ev.progress : (last.result?.progress ?? 0), prevTarget = last.target;
  const body = `<p class="hint"><b>Continuation retry.</b> The owner keeps the <b>${progress.toLocaleString()}</b> already earned; the new window counts only <i>new</i> ${NOUN[ent.type]} after they accept, added on top. Progress is never reset to 0.${last.retryAllowed === false ? ` <span class="warn">The previous challenge was set to “no retry”. You may still offer one — administrators have final authority.</span>` : ""}</p>
    <label class="fld">Target (total, including carried-over progress)<input id="vfTarget" type="number" min="${Math.max(1, progress + 1)}" max="10000000" step="1" value="${prevTarget}"></label><p class="hint" id="vfPrev">Example: ${progress.toLocaleString()} / ${prevTarget.toLocaleString()} → ${progress.toLocaleString()} / <span id="vfEx">${prevTarget.toLocaleString()}</span></p>${durationFields(last.durationHours || 168)}
    <label class="fld">Message to the owner (optional)<textarea id="vfMsg" rows="3" maxlength="600"></textarea></label>${reasonField()}`;
  const done = modal("Offer retry", body, {
    submit: "Offer retry", wide: true,
    validate: (w) => { const t = Number($("#vfTarget", w).value); if (!Number.isInteger(t) || t <= progress) return `The target must be above the progress already earned (${progress.toLocaleString()}).`; if (t > 10000000) return "Target is too large."; const h = checkHours(readHours(w)); return h || needReason(w); },
    onSubmit: async (w) => {
      const target = Number($("#vfTarget", w).value), hours = readHours(w), message = $("#vfMsg", w).value.trim(), reason = reasonVal(w), ref = F.doc(F.collection(db, "verificationChallenges")), b = F.writeBatch(db);
      if (last.status === "active") { // the previous window ended by time: persist that first, in the same batch
        b.update(F.doc(db, "verificationChallenges", last.id), { status: "expired", result: { progress, target: last.target, at: Date.now(), by: "admin-retry" }, updatedBy: S.user.uid, updatedAt: F.serverTimestamp() });
      }
      const data = { entityType: ent.type, entityId: ent.id, entityKey: ent.key, entityName: ent.name, ownerUid: ent.ownerUid, kind: "continuation", attempt: (last.attempt || 1) + 1, previousId: last.id, target, baseProgress: progress, durationHours: hours, status: "retry_offered", activity: last.activity || null, message, retryAllowed: true, createdBy: S.user.uid, createdAt: F.serverTimestamp() };
      b.set(ref, data);
      auditInBatch(b, "verification_retry_offered", ent.key, reason, { entityType: ent.type, entityId: ent.id, challengeId: ref.id, previousChallengeId: last.id, previousStatus: ev?.status || last.status, newStatus: "retry_offered", carriedProgress: progress, previousTarget: prevTarget, newTarget: target, hours }, "verification");
      await addNotice(b, ent.ownerUid, `vc_${ref.id}_retry`, { ...N.retry(ent, data), entityType: ent.type, entityId: ent.id, challengeId: ref.id });
      await b.commit();
    }
  });
  const t = document.querySelector("#vfTarget"), ex = document.querySelector("#vfEx"); if (t && ex) t.addEventListener("input", () => { ex.textContent = (Number(t.value) || 0).toLocaleString(); });
  return done;
}

async function sendMessage(ctx) {
  const { ent, last } = ctx;
  const body = `<p class="hint">Sent to the owner’s NetChat inbox as an official message from the NetChat Administration Team.</p>
    <label class="fld">Title<input id="vfTitle" maxlength="140" value="Message from the NetChat Administration Team"></label>
    <label class="fld">Message<textarea id="vfBody" rows="5" maxlength="3000" placeholder="Write your message…"></textarea></label>
    <label class="fld">Optional milestone (a suggestion, not a requirement)<input id="vfMile" type="number" min="1" step="1" inputmode="numeric" placeholder="e.g. 1000"></label>
    <div class="vf-preview" id="vfPrev" aria-live="polite"></div>`;
  const build = (w) => { const t = $("#vfTitle", w).value.trim(), m = $("#vfBody", w).value.trim(), ms2 = $("#vfMile", w).value; return { title: t || "Message from the NetChat Administration Team", body: m + (ms2 ? `\n\nSuggested milestone (optional — this is not a requirement for verification): ${Number(ms2).toLocaleString()} ${NOUN[ent.type]}.` : "") }; };
  const done = modal("Send message to owner", body, {
    submit: "Send message", wide: true,
    validate: (w) => (!$("#vfBody", w).value.trim() ? "Write a message first." : $("#vfMile", w).value !== "" && (!Number.isInteger(Number($("#vfMile", w).value)) || Number($("#vfMile", w).value) < 1) ? "The milestone must be a whole number above 0." : ""),
    onSubmit: async (w) => { const m = build(w), b = F.writeBatch(db);
      await addNotice(b, ent.ownerUid, null, { ...m, type: "admin_message", entityType: ent.type, entityId: ent.id });
      auditInBatch(b, "verification_message_sent", ent.key, "", { entityType: ent.type, entityId: ent.id, title: m.title, milestone: $("#vfMile", w).value || null }, "verification");
      await b.commit(); }
  });
  const w = document.querySelector(".vf-modal-back"); if (w) { const p = $("#vfPrev", w), upd = () => { const m = build(w); p.innerHTML = `<small>Preview</small><b>${esc(m.title)}</b><p>${esc(m.body || "…")}</p>`; }; w.addEventListener("input", upd); upd(); }
  return done;
}

function verifyWrite(b, ent, status, { manual, reason, requestId, prev }) {
  b.set(F.doc(db, "verifications", ent.key), { entityType: ent.type, entityId: ent.id, entityName: ent.name, status, manual: !!manual, reason: reason || "", requestId: requestId || "", verifiedAt: status === "verified" ? F.serverTimestamp() : (prev?.verifiedAt || null), updatedBy: S.user.uid, updatedAt: F.serverTimestamp() });
}
async function manualVerify(ctx) {
  const { ent } = ctx;
  return modal("Verify manually", `<p class="hint">Verifies this ${lc(ent.type)} directly, without a request or a challenge. The owner is notified and the blue check appears everywhere it is shown.</p>${reasonField()}`, {
    submit: "Verify", validate: needReason,
    onSubmit: async (w) => { const reason = reasonVal(w), b = F.writeBatch(db); verifyWrite(b, ent, "verified", { manual: true, reason, prev: ctx.ver });
      auditInBatch(b, "verification_granted_manual", ent.key, reason, { entityType: ent.type, entityId: ent.id, previousStatus: ctx.ver?.status || "none", newStatus: "verified" }, "verification");
      await addNotice(b, ent.ownerUid, `ver_${ent.key}_manual_${Date.now()}`, { ...N.verified(ent), entityType: ent.type, entityId: ent.id }); await b.commit(); }
  });
}
async function removeVerification(ctx, kind) {
  const { ent } = ctx, revoke = kind === "revoke";
  return modal(revoke ? "Revoke verification" : "Unverify", `<p class="hint">${revoke ? "Revoking removes the verified badge as an administrative action; the reason is shown to the owner." : "Unverify removes the badge without implying a violation."} The badge disappears everywhere. Followers, members and statistics are unchanged.</p>${reasonField(revoke ? "Reason (shown to the owner and kept in the audit log)" : "Reason (kept in the audit log)")}`, {
    submit: revoke ? "Revoke" : "Unverify", danger: true, validate: needReason,
    onSubmit: async (w) => { const reason = reasonVal(w), b = F.writeBatch(db); verifyWrite(b, ent, "revoked", { manual: ctx.ver?.manual, reason, requestId: ctx.ver?.requestId, prev: ctx.ver });
      auditInBatch(b, revoke ? "verification_revoked" : "verification_removed", ent.key, reason, { entityType: ent.type, entityId: ent.id, previousStatus: "verified", newStatus: "revoked", kind }, "verification");
      await addNotice(b, ent.ownerUid, `ver_${ent.key}_${kind}_${Date.now()}`, { ...(revoke ? N.revoked(ent, reason) : N.unverified(ent)), entityType: ent.type, entityId: ent.id }); await b.commit(); }
  });
}
async function approveRequest(ctx, reqId) {
  const { ent } = ctx, req = ctx.reqs.find((r) => r.id === reqId), ch = ctx.chs.find((c) => c.id === req.challengeId), ev = ch ? ctx.evs.get(ch.id) : null;
  const eligible = ev && ev.status === "completed";
  return modal("Approve verification", `<p>${eligible ? `The challenge is complete (<b>${ev.progress.toLocaleString()} / ${ev.target.toLocaleString()}</b>), re-measured from the records just now.` : `<span class="warn"><b>The challenge is not complete</b> (${ev ? `${ev.progress.toLocaleString()} / ${ev.target.toLocaleString()} · ${esc(ev.label)}` : "no challenge data"}). You can still approve — administrators have final authority.</span>`}</p><p class="hint">Approving verifies this ${lc(ent.type)} and sends the owner the congratulation notice.</p>${reasonField(eligible ? "Note (optional but recommended)" : "Reason for approving anyway (required)")}`, {
    submit: "Approve and verify", validate: (w) => (eligible ? "" : needReason(w)),
    onSubmit: async (w) => { const reason = reasonVal(w), b = F.writeBatch(db);
      b.update(F.doc(db, "verificationRequests", reqId), { status: "approved", decidedBy: S.user.uid, decidedAt: F.serverTimestamp(), decisionReason: reason });
      verifyWrite(b, ent, "verified", { manual: false, reason, requestId: reqId, prev: ctx.ver });
      if (ch && ch.status === "active" && ev) b.update(F.doc(db, "verificationChallenges", ch.id), { status: ev.status === "completed" ? "completed" : "completed", result: { progress: ev.progress, target: ev.target, at: Date.now(), by: "admin-approve" }, updatedBy: S.user.uid, updatedAt: F.serverTimestamp() });
      auditInBatch(b, "verification_request_approved", ent.key, reason, { entityType: ent.type, entityId: ent.id, requestId: reqId, challengeId: req.challengeId, previousStatus: "pending", newStatus: "approved", eligible: !!eligible, progress: ev?.progress ?? null }, "verification");
      await addNotice(b, ent.ownerUid, `ver_${reqId}_approved`, { ...N.verified(ent), entityType: ent.type, entityId: ent.id, challengeId: req.challengeId }); await b.commit(); }
  });
}
async function rejectRequest(ctx, reqId) {
  const { ent } = ctx, req = ctx.reqs.find((r) => r.id === reqId);
  return modal("Reject request", `<p class="hint">The owner is told the request wasn’t approved. Their followers, members and statistics are not affected. They keep their challenge history.</p>${reasonField("Reason (shown to the owner and kept in the audit log)")}`, {
    submit: "Reject request", danger: true, validate: needReason,
    onSubmit: async (w) => { const reason = reasonVal(w), b = F.writeBatch(db);
      b.update(F.doc(db, "verificationRequests", reqId), { status: "rejected", decidedBy: S.user.uid, decidedAt: F.serverTimestamp(), decisionReason: reason });
      auditInBatch(b, "verification_request_rejected", ent.key, reason, { entityType: ent.type, entityId: ent.id, requestId: reqId, challengeId: req.challengeId, previousStatus: "pending", newStatus: "rejected" }, "verification");
      await addNotice(b, ent.ownerUid, `ver_${reqId}_rejected`, { ...N.rejected(ent, reason), entityType: ent.type, entityId: ent.id, challengeId: req.challengeId }); await b.commit(); }
  });
}

function wireDrawer(body, ctx, refresh) {
  if (!can("verify")) return;
  body.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-a]"); if (!b) return;
    const a = b.dataset.a, req = b.dataset.req; let ok = false;
    try {
      if (a === "create") ok = await createChallenge(ctx, false);
      else if (a === "replace") ok = await createChallenge(ctx, true);
      else if (a === "edit") ok = await editChallenge(ctx);
      else if (a === "cancel") ok = await cancelChallenge(ctx);
      else if (a === "retry") ok = await offerRetry(ctx);
      else if (a === "message") ok = await sendMessage(ctx);
      else if (a === "manual") ok = await manualVerify(ctx);
      else if (a === "revoke" || a === "unverify") ok = await removeVerification(ctx, a);
      else if (a === "approve") ok = await approveRequest(ctx, req);
      else if (a === "reject") ok = await rejectRequest(ctx, req);
    } catch (er) { console.warn(er); toast(friendlyError(er, "complete this action"), "err"); }
    if (ok) { toast("Done"); refresh(); load(); }
  });
}
