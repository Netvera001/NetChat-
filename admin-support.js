import { F, db, S, can, $, $$, esc, icon, ago, fmtDate, ms, avatar, pill, statusTone, empty, errState, loading, friendlyError, toast, openDrawer, closeDrawer, getProfile, displayName, auditInBatch, auditNow, SUPPORT_STATUS } from "./admin-core.js";
import { notifySystem } from "./admin-push.js";
import { col } from "./admin-stats.js";
import { openUser } from "./admin-users.js";

const PAGE = 20;
let st;
export async function render(el) {
  st = { el, status: "", kind: "", q: "", cursor: null, rows: [], more: false };
  el.innerHTML = `<div class="toolbar glass"><select id="sst" aria-label="Status"><option value="">All statuses</option>${Object.entries(SUPPORT_STATUS).map(([k, v]) => `<option value="${k}">${v}</option>`).join("")}</select>
    <select id="skind" aria-label="Type"><option value="">All types</option><option value="support">Contact support</option><option value="problem">Problem report</option><option value="appeal">Account appeal</option></select>
    <div class="search">${icon("search")}<input id="sq" type="search" placeholder="Request ID, NetChat number, or words in the loaded list"></div><button class="btn primary" id="sgo">Search</button></div>
    <p class="hint" id="shint">Newest first. Text search filters the loaded requests; an exact request ID or NetChat number is looked up directly.</p><div id="slist">${loading()}</div><div class="more" id="smore"></div>`;
  $("#sst").onchange = (e) => { st.status = e.target.value; load(true); }; $("#skind").onchange = (e) => { st.kind = e.target.value; load(true); };
  const go = () => { st.q = $("#sq").value.trim(); load(true); }; $("#sgo").onclick = go; $("#sq").addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
  $("#slist").addEventListener("click", (e) => { const r = e.target.closest("[data-id]"); if (r) openRequest(r.dataset.id); });
  await load(true);
}
async function load(reset) {
  const list = $("#slist"); if (reset) { st.cursor = null; st.rows = []; list.innerHTML = loading(); $("#smore").innerHTML = ""; }
  try {
    let constraints = [], paged = true;
    if (st.q) {
      const up = st.q.toUpperCase().replace(/\s+/g, "");
      if (/^[A-Za-z0-9]{20}$/.test(st.q)) { const d = await F.getDoc(F.doc(db, "supportRequests", st.q)); st.rows = d.exists() ? [{ id: d.id, ...d.data() }] : []; paged = false; }
      else if (/^NC\d{11}$/.test(up)) { const u = await F.getDocs(F.query(col("user"), F.where("netChatID", "==", up), F.limit(1)));
        if (u.empty) { st.rows = []; paged = false; } else { const s = await F.getDocs(F.query(col("supportRequests"), F.where("uid", "==", u.docs[0].id), F.orderBy("createdAt", "desc"), F.limit(PAGE))); st.rows = s.docs.map((d) => ({ id: d.id, ...d.data() })); paged = false; } }
    }
    if (paged) {
      if (st.status) constraints.push(F.where("status", "==", st.status)); else if (st.kind) constraints.push(F.where("kind", "==", st.kind));
      let s;
      try { s = await F.getDocs(F.query(col("supportRequests"), ...constraints, F.orderBy("createdAt", "desc"), ...(st.cursor ? [F.startAfter(st.cursor)] : []), F.limit(PAGE))); }
      catch (ie) {   // index not deployed yet: unordered fallback, sorted here
        if (ie.code !== "failed-precondition") throw ie;
        console.warn("Missing Firestore index for supportRequests; using fallback query.", ie.message);
        const f = await F.getDocs(F.query(col("supportRequests"), ...constraints, F.limit(100)));
        s = { docs: f.docs.slice().sort((a, b) => ms(b.data().createdAt) - ms(a.data().createdAt)), size: 0 };
      }
      st.rows = st.rows.concat(s.docs.map((d) => ({ id: d.id, ...d.data() }))); st.cursor = s.docs[s.docs.length - 1] || st.cursor; st.more = s.size === PAGE;
    } else st.more = false;
    await Promise.all([...new Set(st.rows.map((r) => r.uid))].map((u) => getProfile(u)));
    paint();
  } catch (e) { list.innerHTML = errState(friendlyError(e, "load support requests")); const b = $("[data-retry]", list); if (b) b.onclick = () => load(true); }
}
function paint() {
  const words = st.q && !/^[A-Za-z0-9]{20}$/.test(st.q) && !/^NC\d{11}$/i.test(st.q.replace(/\s+/g, "")) ? st.q.toLowerCase() : "";
  const nm = (uid) => { const c = S.cache.get("u:" + uid); return c ? c.v : { userFullname: "…" }; };
  const rows = st.rows.filter((r) => (!st.kind || r.kind === st.kind) && (!words || (r.subject + " " + r.description + " " + displayName(nm(r.uid))).toLowerCase().includes(words)));
  const list = $("#slist");
  if (!rows.length) { list.innerHTML = empty("inbox", "No requests found", st.q || st.status || st.kind ? "Try clearing the filters." : "New requests from users will appear here."); $("#smore").innerHTML = ""; return; }
  list.innerHTML = `<div class="table glass"><div class="tr th r5"><span>Subject</span><span>User</span><span class="hide-sm">Type</span><span class="hide-sm">Submitted</span><span>Status</span></div>` + rows.map((r) => { const u = nm(r.uid);
    return `<button class="tr r5" data-id="${r.id}"><span><b>${esc(r.subject)}</b><small class="mute block">${esc(r.category)} · ${esc(r.id.slice(0, 8))}…</small></span><span class="cell-u">${avatar(u, 28)}${esc(displayName(u))}</span><span class="hide-sm">${esc(r.kind)}</span><span class="hide-sm">${ago(r.createdAt)}</span><span>${pill(SUPPORT_STATUS[r.status] || r.status, statusTone(r.status))}</span></button>`; }).join("") + `</div>`;
  $("#smore").innerHTML = st.more ? `<button class="btn ghost" id="smoreb">Load more</button>` : ""; const mb = $("#smoreb"); if (mb) mb.onclick = () => { mb.disabled = true; load(false); };
}

async function openRequest(id) {
  const body = openDrawer(loading("Loading request…"));
  try {
    const snap = await F.getDoc(F.doc(db, "supportRequests", id)); if (!snap.exists()) { body.innerHTML = empty("search_off", "Request not found"); return; }
    const r = { id, ...snap.data() }, u = await getProfile(r.uid);
    const rs = await F.getDocs(F.query(F.collection(db, "supportRequests", id, "replies"), F.orderBy("createdAt", "asc"), F.limit(100)));
    body.innerHTML = `<div class="prof"><h2>${esc(r.subject)}</h2><p>${pill(SUPPORT_STATUS[r.status] || r.status, statusTone(r.status))} ${pill(r.kind, "info")} ${pill(r.category, "mute")}</p>
      <div class="pcard">${avatar(u, 44)}<div><small class="mute">From</small><b>${esc(displayName(u))}</b><span class="mute">${esc(u.netChatID || "")}</span></div>${u.missing ? "" : `<button class="btn ghost sm" data-open>Profile</button>`}</div>
      <dl class="kv"><dt>Request ID</dt><dd><code>${esc(id)}</code></dd><dt>Submitted</dt><dd>${fmtDate(r.createdAt)}</dd>${r.relatedActionId ? `<dt>Related action</dt><dd><code>${esc(r.relatedActionId)}</code></dd>` : ""}<dt>App / device</dt><dd class="small">${esc(r.appVersion || "")} ${esc((r.userAgent || "").slice(0, 90))}</dd></dl>
      <h4>Description</h4><p class="pre box">${esc(r.description)}</p>
      <h4>Conversation</h4><div class="thread" id="thread">${rs.empty ? `<p class="mute">No replies yet.</p>` : rs.docs.map((d) => replyHtml(d.data())).join("")}</div>
      <form id="rform" class="rform"><label class="fld">Reply<textarea id="rbody" rows="4" maxlength="4000" placeholder="Write a reply to the user, or an internal note…" required></textarea></label>
        <div class="rrow"><label class="chk"><input type="checkbox" id="rint"> Internal note (not visible to the user)</label>
        <label class="fld inline">Status<select id="rstat">${Object.entries(SUPPORT_STATUS).map(([k, v]) => `<option value="${k}" ${k === (r.status === "open" ? "in_progress" : r.status) ? "selected" : ""}>${v}</option>`).join("")}</select></label>
        <button class="btn primary" id="rsend" type="submit">${icon("send")}Send</button></div><p class="err" id="rerr" hidden></p></form>
      <div class="actions"><button class="btn ghost" id="statOnly">Update status only</button></div></div>`;
    const op = $("[data-open]", body); if (op) op.onclick = () => openUser(r.uid);
    $("#rform", body).onsubmit = async (e) => {
      e.preventDefault(); const text = $("#rbody", body).value.trim(), internal = $("#rint", body).checked, status = $("#rstat", body).value, btn = $("#rsend", body), er = $("#rerr", body);
      if (!text) return; btn.disabled = true; er.hidden = true;
      try {
        const b = F.writeBatch(db), rr = F.doc(F.collection(db, "supportRequests", id, "replies"));
        b.set(rr, { authorUid: S.user.uid, authorName: (S.roleDoc.displayName || "NetChat Support").slice(0, 60), body: text, internal, createdAt: F.serverTimestamp() });
        b.update(F.doc(db, "supportRequests", id), { status, assignedTo: S.user.uid, updatedAt: F.serverTimestamp(), lastReplyAt: F.serverTimestamp(), lastReplyBy: S.user.uid });
        const inboxRef = F.doc(F.collection(db, "systemInbox", r.uid, "items"));
        if (!internal) b.set(inboxRef, { type: "support_reply", title: "NetChat Support replied", body: text.length > 300 ? text.slice(0, 297) + "…" : text, requestId: id, read: false, createdAt: F.serverTimestamp() });
        auditInBatch(b, internal ? "support_internal_note" : "support_reply", id, "", { status, userUid: r.uid }, "supportRequest");
        await b.commit(); if (!internal) notifySystem([{ uid: r.uid, id: inboxRef.id }]).catch(() => {}); toast(internal ? "Internal note saved." : "Reply sent to the user."); openRequest(id); load(true);
      } catch (e2) { er.hidden = false; er.textContent = friendlyError(e2, "send this reply"); btn.disabled = false; }
    };
    $("#statOnly", body).onclick = async () => { const status = $("#rstat", body).value; try { const b = F.writeBatch(db); b.update(F.doc(db, "supportRequests", id), { status, assignedTo: S.user.uid, updatedAt: F.serverTimestamp() }); auditInBatch(b, "support_status", id, "", { from: r.status, to: status }, "supportRequest"); await b.commit(); toast("Status updated."); openRequest(id); load(true); } catch (e2) { toast(friendlyError(e2, "update the status"), "err"); } };
  } catch (e) { body.innerHTML = errState(friendlyError(e, "load this request"), false); }
}
const replyHtml = (x) => `<div class="msg ${x.internal ? "internal" : x.authorUid ? "staff" : ""}"><div class="msg-h"><b>${esc(x.authorName || "Support")}</b><small>${fmtDate(x.createdAt)}</small>${x.internal ? pill("Internal note", "warn") : ""}</div><p class="pre">${esc(x.body)}</p></div>`;
