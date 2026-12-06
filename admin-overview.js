import { F, db, can, $, $$, esc, icon, ago, fmtDate, avatar, pill, statusTone, REPORT_STATUS, SUPPORT_STATUS, empty, errState, friendlyError, barChart, getProfile, displayName } from "./admin-core.js";
import { cnt, col, onlineCount, bucketCounts } from "./admin-stats.js";
const linkText = (t) => esc(t).replace(/(https:\/\/[^\s]+)/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">Create index</a>`);

const TILES = [
  { id: "users", label: "Registered users", ic: "group", tone: "cyan", perm: "users", fn: () => cnt(col("user")) },
  { id: "verified", label: "Verified users", ic: "verified", tone: "cyan", perm: "users", derive: "users", note: "A NetChat profile is only created after e-mail verification." },
  { id: "newweek", label: "New this week", ic: "person_add", tone: "cyan", perm: "users", fn: () => cnt(F.query(col("user"), F.where("createdAt", ">=", F.Timestamp.fromMillis(Date.now() - 7 * 864e5)))), note: "Profiles created in the last 7 days." },
  { id: "online", label: "Online now", ic: "wifi", tone: "violet", perm: "users", fn: onlineCount, note: "Approximate (presence flag)." },
  { id: "suspended", label: "Suspended", ic: "pause_circle", tone: "amber", perm: "userSuspend", fn: () => cnt(F.query(col("userRestrictions"), F.where("until", ">", F.Timestamp.now()))), note: "Active suspensions only." },
  { id: "banned", label: "Banned", ic: "gpp_bad", tone: "red", perm: "userSuspend", fn: () => cnt(F.query(col("userRestrictions"), F.where("status", "==", "banned"))) },
  { id: "chats", label: "Conversations", ic: "forum", tone: "violet", perm: "roles", fn: () => cnt(col("chats")), note: "All chats incl. groups (count only)." },
  { id: "groups", label: "Groups", ic: "groups", tone: "violet", perm: "roles", fn: () => cnt(F.query(col("chats"), F.where("isGroup", "==", true))), note: "Group chats (count only)." },
  { id: "communities", label: "Communities", ic: "diversity_3", tone: "violet", perm: "broadcast", fn: () => cnt(F.query(col("communities"), F.where("deleted", "==", false))) },
  { id: "reports", label: "Pending reports", ic: "flag", tone: "amber", perm: "reports", fn: () => cnt(F.query(col("reports"), F.where("status", "==", "submitted"))), link: "#/reports" },
  { id: "support", label: "Unresolved support", ic: "support_agent", tone: "amber", perm: "support", fn: () => cnt(F.query(col("supportRequests"), F.where("status", "in", ["open", "pending", "in_progress"]))), link: "#/support" },
  { id: "broadcasts", label: "Broadcasts", ic: "campaign", tone: "cyan", perm: "broadcast", fn: () => cnt(col("broadcasts")), link: "#/broadcast" }
];

export async function render(el) {
  el.innerHTML = `<section class="tiles" id="tiles">${TILES.map((t) => `<article class="tile glass tone-${t.tone}" data-t="${t.id}">${icon(t.ic, "tile-ic")}<div class="tile-v"><span class="spin sm"></span></div><div class="tile-l">${t.label}</div>${t.note ? `<small class="tile-n">${esc(t.note)}</small>` : ""}</article>`).join("")}</section>
  <div class="note glass">${icon("info")}<p><b>Live counts</b> are read from Firestore when this page opens (aggregation queries: about 1 read per 1,000 records). <b>Charts</b> below are historical counts by creation date.</p> <button class="btn ghost sm" id="refresh">${icon("refresh")}Refresh</button></div>
  <section class="grid2">
    <div class="card glass"><h3>Platform activity <small>last 14 days</small></h3><div id="act">${'<div class="state"><span class="spin"></span></div>'}</div></div>
    <div class="card glass"><h3>Recent registrations</h3><div id="regs"><div class="state"><span class="spin"></span></div></div></div>
    <div class="card glass"><h3>Recent reports</h3><div id="reps"><div class="state"><span class="spin"></span></div></div></div>
    <div class="card glass"><h3>Recent support requests</h3><div id="sups"><div class="state"><span class="spin"></span></div></div></div>
    <div class="card glass span2"><h3>Recent administrative actions</h3><div id="acts"><div class="state"><span class="spin"></span></div></div></div>
  </section>`;
  $("#refresh").onclick = () => render(el);

  const results = {};
  await Promise.allSettled(TILES.filter((t) => t.fn && can(t.perm)).map(async (t) => {
    const tile = $(`[data-t="${t.id}"] .tile-v`, el);
    try { results[t.id] = await t.fn(); tile.textContent = results[t.id].toLocaleString(); if (t.link) tile.closest(".tile").onclick = () => (location.hash = t.link); }
    catch (e) { console.error("tile", t.id, e); tile.innerHTML = `<span class="tile-bad">Unavailable</span>`; const card = $(`[data-t="${t.id}"]`, el); card.classList.add("tile-err"); const n = card.querySelector(".tile-n") || card.appendChild(Object.assign(document.createElement("small"), { className: "tile-n" })); n.innerHTML = linkText(friendlyError(e, "load this statistic")); }
  }));
  TILES.filter((t) => t.derive).forEach((t) => { const v = $(`[data-t="${t.id}"] .tile-v`, el); if (results[t.derive] != null) v.textContent = results[t.derive].toLocaleString(); else v.textContent = "—"; });
  TILES.filter((t) => t.fn && !can(t.perm)).forEach((t) => { $(`[data-t="${t.id}"] .tile-v`, el).innerHTML = `<span class="mute">No access</span>`; });

  const guard = async (sel, fn, perm) => {
    const box = $(sel, el); if (!box) return;
    if (perm && !can(perm)) { box.innerHTML = empty("lock", "Not available for your role"); return; }
    try { box.innerHTML = await fn(); } catch (e) { box.innerHTML = errState(friendlyError(e, "load this list"), false); }
  };
  guard("#act", async () => {
    const reg = can("users") ? await bucketCounts("user", "createdAt", 14) : [];
    const rep = can("reports") ? await bucketCounts("reports", "createdAt", 14) : [];
    return (reg.length ? `<h5>New registrations</h5>${barChart(reg)}` : "") + (rep.length ? `<h5>Reports filed</h5>${barChart(rep)}` : "") || empty("lock", "No activity data for your role");
  });
  guard("#regs", async () => {
    const s = await F.getDocs(F.query(col("user"), F.orderBy("createdAt", "desc"), F.limit(6)));
    if (s.empty) return empty("person_add", "No registrations yet");
    return `<ul class="rows">${s.docs.map((d) => `<li data-go="#/users?uid=${d.id}">${avatar(d.data(), 34)}<div><b>${esc(d.data().userFullname)}</b><small>${esc(d.data().netChatID || "")}</small></div><span class="when">${ago(d.data().createdAt)}</span></li>`).join("")}</ul>`;
  }, "users");
  guard("#reps", async () => {
    const s = await F.getDocs(F.query(col("reports"), F.orderBy("createdAt", "desc"), F.limit(6)));
    if (s.empty) return empty("flag", "No reports yet");
    return `<ul class="rows">${s.docs.map((d) => `<li data-go="#/reports"><span class="dotic">${icon("flag")}</span><div><b>${esc(d.data().reason || "Report")}</b><small>${esc(d.data().targetName || d.data().targetUid || "")}</small></div>${pill(REPORT_STATUS[d.data().status] || d.data().status, statusTone(d.data().status))}</li>`).join("")}</ul>`;
  }, "reports");
  guard("#sups", async () => {
    const s = await F.getDocs(F.query(col("supportRequests"), F.orderBy("createdAt", "desc"), F.limit(6)));
    if (s.empty) return empty("support_agent", "No support requests yet");
    return `<ul class="rows">${s.docs.map((d) => `<li data-go="#/support"><span class="dotic">${icon(d.data().kind === "appeal" ? "gavel" : "mail")}</span><div><b>${esc(d.data().subject)}</b><small>${ago(d.data().createdAt)}</small></div>${pill(SUPPORT_STATUS[d.data().status] || d.data().status, statusTone(d.data().status))}</li>`).join("")}</ul>`;
  }, "support");
  guard("#acts", async () => {
    const s = await F.getDocs(F.query(col("adminAuditLogs"), F.orderBy("createdAt", "desc"), F.limit(6)));
    if (s.empty) return empty("history", "No administrative actions recorded yet");
    const rows = await Promise.all(s.docs.map(async (d) => { const x = d.data(), p = await getProfile(x.actorUid); return `<li data-go="#/audit"><span class="dotic">${icon("history")}</span><div><b>${esc(x.type.replace(/_/g, " "))}</b><small>${esc(displayName(p))} · ${esc(x.actorRole)}${x.reason ? " · " + esc(x.reason.slice(0, 60)) : ""}</small></div><span class="when">${ago(x.createdAt)}</span></li>`; }));
    return `<ul class="rows">${rows.join("")}</ul>`;
  }, "audit");
  el.addEventListener("click", (e) => { const li = e.target.closest("[data-go]"); if (li) location.hash = li.dataset.go; });
}
