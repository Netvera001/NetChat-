import { F, db, S, can, $, $$, esc, icon, ago, fmtDate, ms, avatar, pill, statusTone, empty, errState, loading, friendlyError, toast, confirmDialog, openDrawer, closeDrawer, getProfile, displayName, auditInBatch, auditNow, REPORT_STATUS } from "./admin-core.js";
import { col } from "./admin-stats.js";
import { applyModeration, DURATIONS, openUser } from "./admin-users.js";

const PAGE = 20;
const GROUPS = { recent: ["submitted", "under_review"], settled: ["action_taken", "dismissed", "resolved"], all: null };
let st;

export async function render(el) {
  st = { el, tab: "recent", cursor: null, rows: [], more: false, cat: "" };
  el.innerHTML = `<div class="toolbar glass"><div class="seg" id="rtabs"><button data-t="recent" class="on">Recent</button><button data-t="settled">Settled</button><button data-t="all">All</button></div>
    <select id="rcat" aria-label="Category"><option value="">All categories</option>${["Harassment", "Spam", "Impersonation", "Inappropriate content", "Threatening behaviour", "Fake account", "Fraud or scam", "Other"].map((c) => `<option>${c}</option>`).join("")}</select>
    <div class="search sm">${icon("search")}<input id="rid" placeholder="Open by report ID"></div><button class="btn ghost" id="ropen">Open</button></div>
    <div id="rlist">${loading()}</div><div class="more" id="rmore"></div>`;
  $("#rtabs").onclick = (e) => { const b = e.target.closest("button"); if (!b) return; $$("#rtabs button").forEach((x) => x.classList.toggle("on", x === b)); st.tab = b.dataset.t; load(true); };
  $("#rcat").onchange = (e) => { st.cat = e.target.value; paint(); };
  $("#ropen").onclick = () => { const v = $("#rid").value.trim(); if (v) openReport(v); };
  $("#rlist").addEventListener("click", (e) => { const r = e.target.closest("[data-id]"); if (r) openReport(r.dataset.id); });
  await load(true);
  const m = /id=([A-Za-z0-9]+)/.exec(location.hash); if (m) openReport(m[1]);
}
async function load(reset) {
  const list = $("#rlist"); if (reset) { st.cursor = null; st.rows = []; list.innerHTML = loading(); document.querySelectorAll(".idxnote").forEach((n) => n.remove()); }
  try {
    const g = GROUPS[st.tab];
    const q = F.query(col("reports"), ...(g ? [F.where("status", "in", g)] : []), F.orderBy("createdAt", "desc"), ...(st.cursor ? [F.startAfter(st.cursor)] : []), F.limit(PAGE));
    let s;
    try { s = await F.getDocs(q); }
    catch (ie) {
      // Composite index (status + createdAt) not deployed yet: keep the page usable with an unordered query
      // (newest 100, sorted here) and say so. Deploy firestore.indexes.json to get full pagination.
      if (ie.code !== "failed-precondition" || !g) throw ie;
      console.warn("Missing Firestore index for reports (status+createdAt); using fallback query.", ie.message);
      s = await F.getDocs(F.query(col("reports"), F.where("status", "in", g), F.limit(100)));
      s = { docs: s.docs.slice().sort((a, b) => ms(b.data().createdAt) - ms(a.data().createdAt)), size: 0 };
      $("#rlist").insertAdjacentHTML("beforebegin", `<div class="note glass idxnote">${icon("info")}<p>Showing the 100 newest reports. Deploy <code>firestore.indexes.json</code> (firebase deploy --only firestore:indexes) for full paging.</p></div>`);
    }
    st.rows = st.rows.concat(s.docs.map((d) => ({ id: d.id, ...d.data() }))); st.cursor = s.docs[s.docs.length - 1] || st.cursor; st.more = s.size === PAGE;
    await Promise.all(st.rows.slice(-s.size).flatMap((r) => [getProfile(r.reporterUid), r.targetType !== "group" && r.targetType !== "channel" ? getProfile(r.targetUid) : null]));
    paint();
  } catch (e) { list.innerHTML = errState(friendlyError(e, "load reports")); const b = $("[data-retry]", list); if (b) b.onclick = () => load(true); }
}
const catOf = (r) => r.category || r.reason || "Other";
async function paint() {
  const rows = st.rows.filter((r) => !st.cat || catOf(r) === st.cat), list = $("#rlist");
  if (!rows.length) { list.innerHTML = empty(st.tab === "settled" ? "task_alt" : "flag", st.tab === "settled" ? "No settled reports" : "No reports here", "New reports from users appear here automatically."); $("#rmore").innerHTML = ""; return; }
  const name = (uid) => { const c = S.cache.get("u:" + uid); return c ? displayName(c.v) : "…"; };
  list.innerHTML = `<div class="table glass"><div class="tr th r5"><span>Category</span><span>Reported</span><span class="hide-sm">Reporter</span><span class="hide-sm">Submitted</span><span>Status</span></div>` + rows.map((r) =>
    `<button class="tr r5" data-id="${r.id}"><span><b>${esc(catOf(r))}</b><small class="mute block">${esc((r.description || "").slice(0, 60))}</small></span><span>${esc(r.targetType === "group" ? (r.targetName || "Group") + " (group)" : r.targetType === "channel" ? (r.targetName || "Channel") + " (channel)" : name(r.targetUid))}</span><span class="hide-sm">${esc(name(r.reporterUid))}</span><span class="hide-sm">${ago(r.createdAt)}</span><span>${pill(REPORT_STATUS[r.status] || r.status, statusTone(r.status))}</span></button>`).join("") + `</div>`;
  $("#rmore").innerHTML = st.more ? `<button class="btn ghost" id="rmoreb">Load more</button>` : ""; const mb = $("#rmoreb"); if (mb) mb.onclick = () => { mb.disabled = true; load(false); };
}

/* ------------------------------------------------------------------ detail */
async function openReport(id) {
  const body = openDrawer(loading("Loading report…"));
  try {
    const snap = await F.getDoc(F.doc(db, "reports", id));
    if (!snap.exists()) { body.innerHTML = empty("search_off", "Report not found", "Check the report ID."); return; }
    const r = { id, ...snap.data() };
    const [reporter, target] = await Promise.all([getProfile(r.reporterUid), r.targetType === "group" || r.targetType === "channel" ? null : getProfile(r.targetUid)]);
    let inv = null; try { const i = await F.getDoc(F.doc(db, "investigations", id)); inv = i.exists() ? i.data() : null; } catch (e) { console.warn(e); }
    const settled = ["action_taken", "dismissed", "resolved"].includes(r.status);
    const card = (label, p, extra = "") => `<div class="pcard">${avatar(p, 44)}<div><small class="mute">${label}</small><b>${esc(displayName(p))}</b><span class="mute">${esc(p.netChatID || "")}${extra}</span></div>${p.uid && !p.missing ? `<button class="btn ghost sm" data-open="${esc(p.uid)}">Profile</button>` : ""}</div>`;
    body.innerHTML = `<div class="prof"><h2>Report <code>${esc(id)}</code></h2><p>${pill(REPORT_STATUS[r.status] || r.status, statusTone(r.status))} ${pill(catOf(r), "info")}</p>
      <div class="pcards">${card("Reporter", reporter)}${r.targetType === "group" || r.targetType === "channel" ? `<div class="pcard"><span class="av av-ph" style="width:44px;height:44px">${icon(r.targetType === "channel" ? "campaign" : "groups")}</span><div><small class="mute">Reported ${r.targetType}</small><b>${esc(r.targetName || (r.targetType === "channel" ? "Channel" : "Group"))}</b><span class="mute">ID ${esc(r.targetUid)}</span></div></div>` : card("Reported user", target)}</div>
      <dl class="kv"><dt>Category</dt><dd>${esc(catOf(r))}</dd><dt>Description</dt><dd class="pre">${esc(r.description || "(none provided)")}</dd><dt>Submitted</dt><dd>${fmtDate(r.createdAt)}</dd><dt>Conversation ID</dt><dd><code>${esc(r.conversationId || r.chatId || "—")}</code></dd>
        <dt>Reported message IDs</dt><dd>${(r.reportedMessageIds || []).length ? (r.reportedMessageIds || []).map((m) => `<code>${esc(m)}</code>`).join(" ") : "None attached"}</dd>
        ${settled ? `<dt>Decision</dt><dd>${esc(r.decision || "")} — ${esc(r.decisionReason || "")}</dd><dt>Reviewed</dt><dd>${fmtDate(r.reviewedAt)}</dd>` : ""}</dl>
      <div id="evBox"></div><div class="actions" id="ract"></div></div>`;
    $$("[data-open]", body).forEach((b) => b.onclick = () => openUser(b.dataset.open));

    // ---- investigation / evidence
    const ev = $("#evBox", body);
    const hasEvidence = !!(r.evidenceCount || (r.reportedMessageIds || []).length);
    if (!hasEvidence) ev.innerHTML = `<div class="note glass">${icon("info")}<p>No conversation evidence was attached to this report. NetChat does not give administrators access to private chats; only evidence the reporter chose to submit can be reviewed.</p></div>`;
    else if (!inv) {
      ev.innerHTML = `<div class="note glass">${icon("lock")}<p>The reporter submitted a snapshot of the conversation (${r.evidenceCount || "some"} messages). Opening it starts a logged investigation.</p>${can("investigate") ? `<button class="btn primary" id="invOpen">${icon("policy")}Open investigation</button>` : ""}</div>`;
      const b = $("#invOpen", ev); if (b) b.onclick = async () => {
        const c = await confirmDialog({ title: "Open investigation", body: "You are about to view the evidence submitted with this report. Your name, the report, the conversation and the time will be permanently logged.", confirmLabel: "Open and log access", reason: { min: 5 } });
        if (!c.ok) return;
        try {
          const batch = F.writeBatch(db);
          batch.set(F.doc(db, "investigations", id), { reportId: id, openedBy: S.user.uid, openedByRole: S.role, targetUid: r.targetUid || "", conversationId: r.conversationId || r.chatId || "", openedAt: F.serverTimestamp(), status: "open" });
          batch.update(F.doc(db, "reports", id), { status: r.status === "submitted" ? "under_review" : r.status, reviewedBy: S.user.uid, reviewedAt: F.serverTimestamp(), investigationId: id, ...(r.decision ? { decision: r.decision, decisionReason: r.decisionReason } : {}) });
          auditInBatch(batch, "investigation_open", id, c.reason, { conversationId: r.conversationId || r.chatId || "", targetUid: r.targetUid || "" }, "report");
          await batch.commit(); toast("Investigation opened and logged."); openReport(id);
        } catch (e) { toast(friendlyError(e, "open this investigation"), "err"); }
      };
    } else {
      ev.innerHTML = `<h4>${icon("policy")} Evidence <small class="mute">investigation opened by ${esc(displayName(await getProfile(inv.openedBy)))} · ${fmtDate(inv.openedAt)}</small></h4><div id="evList">${loading("Loading evidence…")}</div>`;
      try {
        const es = await F.getDocs(F.query(F.collection(db, "reports", id, "evidence"), F.orderBy("sentAt", "asc"), F.limit(60)));
        await auditNow("investigation_access", id, "", { conversationId: inv.conversationId, messages: es.size }, "report");   // every viewing is logged
        const rows = await Promise.all(es.docs.map(async (d) => { const m = d.data(), p = await getProfile(m.senderId), flagged = (r.reportedMessageIds || []).includes(m.messageId);
          const media = (Array.isArray(m.media) ? m.media : []).map((x) => { const u = typeof x === "string" ? x : x && x.url; if (!u || !/^https:\/\//.test(u)) return ""; const t = (x && (x.type || x.resourceType || x.mime)) || ""; return /video/.test(t) || /\.(mp4|webm|mov)(\?|$)/i.test(u) ? `<video controls preload="none" src="${esc(u)}"></video>` : /audio/.test(t) ? `<audio controls src="${esc(u)}"></audio>` : /image/.test(t) || /\.(png|jpe?g|gif|webp)(\?|$)/i.test(u) || /cloudinary/.test(u) ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer"><img src="${esc(u)}" alt="Attachment" loading="lazy"></a>` : `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${icon("attach_file")}Attachment</a>`; }).join("");
          return `<div class="msg ${flagged ? "flag" : ""}"><div class="msg-h"><b>${esc(displayName(p))}</b><small>${fmtDate(m.sentAt)} · <code>${esc(m.messageId || d.id)}</code></small>${flagged ? pill("Reported", "bad") : ""}</div><p class="pre">${esc(m.text || "")}</p>${media}</div>`; }));
        $("#evList", ev).innerHTML = rows.length ? `<div class="thread">${rows.join("")}</div><p class="hint">These are preserved copies saved at report time; they cannot be edited by anyone. Each viewing of this list is recorded in the audit log.</p>` : empty("chat", "No messages were captured");
      } catch (e) { $("#evList", ev).innerHTML = errState(friendlyError(e, "load the evidence"), false); }
    }

    // ---- decisions
    const act = $("#ract", body);
    if (!settled && can("reports")) {
      act.innerHTML = `<h4>Decision</h4><p class="hint">Every decision needs a reason. Several reports never trigger an automatic penalty.</p>
        <button class="btn ghost" data-d="dismiss">${icon("close")}Dismiss</button>${r.targetType !== "group" && r.targetType !== "channel" ? `<button class="btn ghost" data-d="warn">${icon("warning")}Warn user</button><button class="btn warn" data-d="suspend">${icon("pause_circle")}Suspend user</button>${can("userBan") ? `<button class="btn danger" data-d="ban">${icon("gpp_bad")}Ban user</button>` : ""}` : ""}<button class="btn primary" data-d="resolve">${icon("task_alt")}Resolve (no action)</button>
        ${r.status === "submitted" ? `<button class="btn ghost" data-d="review">${icon("visibility")}Mark under review</button>` : ""}`;
      act.onclick = async (e) => { const b = e.target.closest("[data-d]"); if (!b) return; const d = b.dataset.d;
        if (d === "review") { try { await F.updateDoc(F.doc(db, "reports", id), { status: "under_review", reviewedBy: S.user.uid, reviewedAt: F.serverTimestamp() }); await auditNow("report_under_review", id, "", {}, "report"); toast("Marked under review."); openReport(id); } catch (er) { toast(friendlyError(er, "update this report"), "err"); } return; }
        const names = { dismiss: "Dismiss report", warn: "Warn the reported user", suspend: "Suspend the reported user", ban: "Ban the reported user", resolve: "Resolve without action" };
        const extra = d === "suspend" ? `<label class="fld">Duration<select id="dlgHours">${DURATIONS().map(([h, l]) => `<option value="${h}">${l}</option>`).join("")}</select></label>` : "";
        const c = await confirmDialog({ title: names[d], body: `<p>Report <code>${esc(id)}</code>. ${["warn", "suspend", "ban"].includes(d) ? "The user is notified with your reason." : "The reporter receives a neutral “reviewed” notice."}</p>`, extra, confirmLabel: names[d], danger: d === "ban" || d === "suspend", reason: true, reasonShownToUser: ["warn", "suspend", "ban"].includes(d) });
        if (!c.ok) return;
        try {
          await applyModeration({ targetUid: r.targetUid, action: d, reason: c.reason, hours: d === "suspend" ? Number($("#dlgHours", c.root).value) : 0, reportId: id, targetName: target ? displayName(target) : r.targetName || "",
            report: { id, reporterUid: r.reporterUid, investigationOpenedBy: inv ? inv.openedBy : "" } });
          toast("Decision saved."); closeDrawer(); load(true);
        } catch (er) { toast(friendlyError(er, "save this decision"), "err"); }
      };
    } else if (settled) act.innerHTML = `<p class="mute">${icon("task_alt")} This report is settled. To lift a restriction open the user's profile.</p>`;
  } catch (e) { body.innerHTML = errState(friendlyError(e, "load this report"), false); }
}
