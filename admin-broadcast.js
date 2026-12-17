/* Broadcast Center. No Cloud Functions: the OWNER's browser performs delivery in small atomic batches.
 * Safety properties (all enforced by firestore.rules, not by this file):
 *   - only the configured owner can create/update broadcasts, deliveries and announcement inbox items;
 *   - the inbox item id == broadcast id, and items are create-only for staff -> one broadcast can never
 *     be delivered to the same user twice (a second attempt is rejected by the rules);
 *   - recipients can only mark an announcement read/resolved, never edit or delete it.
 * Delivery counts shown to the owner come from the delivery records, not from optimistic counters. */
import { F, db, S, can, $, $$, esc, icon, ago, fmtDate, ms, avatar, pill, empty, errState, loading, friendlyError, toast, confirmDialog, openDrawer, getProfile, displayName, auditInBatch, sleep } from "./admin-core.js";
import { cnt, col } from "./admin-stats.js";

const PAGE = 100, MAX_SELECTED = 200, SPARK_WRITES = 20000;
let el, selected = new Map(), running = null, stop = false;

const fill = (tpl, p) => String(tpl).replace(/\{username\}/gi, displayName(p)).replace(/\{name\}/gi, displayName(p)).replace(/\{netchatid\}/gi, p.netChatID || "");
const unknownTokens = (t) => [...new Set((String(t).match(/\{[^{}\s]{1,30}\}/g) || []).filter((x) => !/^\{(username|name|netchatid)\}$/i.test(x)))];
const sha = async (s) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");

export async function render(root) {
  el = root; selected = new Map();
  const owner = can("broadcastSend");
  el.innerHTML = `${owner ? `<section class="card glass" id="composer"><h3>${icon("edit_square")} New announcement</h3>
    <div class="grid2 comp">
      <div><label class="fld">Title<input id="bt" maxlength="140" placeholder="What's new in NetChat"></label>
        <label class="fld">Message <span class="mute">— use <code>{username}</code> to insert each person's name</span><textarea id="bb" rows="9" maxlength="3500" placeholder="Hello, {username}!&#10;&#10;We want to inform you that NetChat has introduced new features…"></textarea></label>
        <div class="chips"><button class="chip" data-ins="{username}">{username}</button><button class="chip" data-ins="{netchatid}">{netchatid}</button><small class="mute" id="bcount">0 / 3500</small></div>
        <label class="fld">Recipients<select id="ba"><option value="all">All eligible registered users</option><option value="recent">New users (joined in the last N days)</option><option value="selected">Selected users</option></select></label>
        <div id="aopts"></div><p class="hint" id="bsum"></p><p class="err" id="berr" hidden></p>
        <button class="btn primary" id="bsend" disabled>${icon("send")}Review &amp; send…</button></div>
      <div><h5>Preview <small class="mute">(rendered with your own profile)</small></h5><div class="official" id="bprev"></div>
        <div class="note glass">${icon("info")}<p>Appears in each user's <b>NetChat</b> official inbox, with the app's official-message style, never from a person's account. <b>Scheduling is not offered:</b> without a server nothing could send at the scheduled time if this browser is closed.</p></div></div>
    </div></section>` : `<div class="note glass">${icon("info")}<p>Only the platform owner can compose broadcasts. You can review history and delivery results below.</p></div>`}
    <section id="bprog"></section><section class="card glass"><h3>${icon("history")} Broadcast history</h3><div id="bhist">${loading()}</div><div class="more" id="bmore"></div></section>`;
  if (owner) initComposer();
  await loadHistory(true);
}
export function destroy() { stop = true; }

/* ------------------------------------------------------------------ composer */
function initComposer() {
  const T = $("#bt"), B = $("#bb"), A = $("#ba");
  let target = null, me = null;
  getProfile(S.user.uid).then((p) => { me = p; upd(); });
  const upd = async () => {
    $("#bcount").textContent = `${B.value.length} / 3500`;
    const p = me || { userFullname: "NetChatUser" };
    $("#bprev").innerHTML = `<div class="o-h">${icon("verified")}<b>NetChat</b><small>Official announcement</small></div><h4>${esc(T.value || "Announcement title")}</h4><p class="pre">${esc(fill(B.value || "Your message appears here.", p))}</p>`;
    const unk = unknownTokens(T.value + B.value), er = $("#berr");
    er.hidden = !unk.length; if (unk.length) er.textContent = `Unknown placeholder ${unk.join(", ")} — only {username}, {name} and {netchatid} are replaced.`;
    $("#bsend").disabled = !(T.value.trim() && B.value.trim() && target !== 0 && !unk.length && (A.value !== "selected" || selected.size) && (target == null || target * 2 <= SPARK_WRITES - 1000));
  };
  const audOpts = async () => {
    const box = $("#aopts"); target = null; $("#bsum").textContent = "";
    if (A.value === "recent") { box.innerHTML = `<label class="fld">Joined within the last <input id="bdays" type="number" min="1" max="365" value="30" style="width:90px"> days</label>`; $("#bdays").oninput = count; }
    else if (A.value === "selected") {
      box.innerHTML = `<div class="search">${icon("search")}<input id="bsq" placeholder="Search name or NetChat number, press Enter"></div><div id="bres" class="rows"></div><div class="chips" id="bchips"></div>`;
      $("#bsq").addEventListener("keydown", async (e) => { if (e.key !== "Enter") return; const raw = e.target.value.trim(); if (!raw) return; const out = new Map();
        try { const up = raw.toUpperCase();
          const qs = /^NC\d+$/.test(up) ? [F.query(col("user"), F.where("netChatID", ">=", up), F.where("netChatID", "<=", up + ""), F.limit(8))]
            : [...new Set([raw, raw.replace(/\b\w/g, (c) => c.toUpperCase()), raw.toLowerCase()])].map((v) => F.query(col("user"), F.where("userFullname", ">=", v), F.where("userFullname", "<=", v + ""), F.limit(8)));
          (await Promise.all(qs.map((q) => F.getDocs(q)))).forEach((s) => s.docs.forEach((d) => out.set(d.id, { uid: d.id, ...d.data() })));
        } catch (er) { toast(friendlyError(er, "search users"), "err"); }
        $("#bres").innerHTML = out.size ? [...out.values()].map((u) => `<li data-pick="${esc(u.uid)}">${avatar(u, 28)}<div><b>${esc(displayName(u))}</b><small>${esc(u.netChatID || "")}</small></div><button class="btn ghost sm">Add</button></li>`).join("") : `<p class="mute">No match.</p>`;
        $$("#bres [data-pick]").forEach((li) => li.onclick = () => { if (selected.size >= MAX_SELECTED) return toast(`Select at most ${MAX_SELECTED} users per broadcast.`, "err"); selected.set(li.dataset.pick, out.get(li.dataset.pick)); chips(); });
      });
    } else box.innerHTML = "";
    count();
  };
  const chips = () => { $("#bchips").innerHTML = [...selected.values()].map((u) => `<button class="chip" data-rm="${esc(u.uid)}">${esc(displayName(u))} ✕</button>`).join(""); $$("#bchips [data-rm]").forEach((b) => b.onclick = () => { selected.delete(b.dataset.rm); chips(); count(); }); count(); };
  const count = async () => {
    const sum = $("#bsum");
    try {
      if (A.value === "selected") target = selected.size;
      else if (A.value === "recent") { const d = Number($("#bdays") ? $("#bdays").value : 30) || 30; target = await cnt(F.query(col("user"), F.where("createdAt", ">=", F.Timestamp.fromMillis(Date.now() - d * 86400000)))); }
      else target = await cnt(col("user"));
      const w = target * 2; sum.innerHTML = `Recipients: <b>${target.toLocaleString()}</b> · Firestore writes needed: about <b>${w.toLocaleString()}</b> (2 per recipient) of the free plan's ${SPARK_WRITES.toLocaleString()} per day.${w > SPARK_WRITES - 1000 ? ` <span class="bad">Too large for one day on the Spark plan — send to a smaller segment.</span>` : ""}`;
      if (target === 0) sum.innerHTML += ` <span class="bad">No recipients match.</span>`;
    } catch (e) { target = null; sum.textContent = friendlyError(e, "count recipients"); }
    upd();
  };
  [T, B].forEach((x) => x.addEventListener("input", upd)); A.onchange = audOpts;
  $$("[data-ins]").forEach((b) => b.onclick = () => { const s = B.selectionStart || B.value.length; B.value = B.value.slice(0, s) + b.dataset.ins + B.value.slice(B.selectionEnd || s); B.focus(); upd(); });
  $("#bsend").onclick = async () => {
    const days = A.value === "recent" ? Number($("#bdays").value) || 30 : null, label = A.value === "all" ? `ALL ${target} eligible users` : A.value === "recent" ? `${target} users who joined in the last ${days} days` : `${target} selected users`;
    const c = await confirmDialog({ title: "Send official announcement?", danger: true, confirmLabel: "Send now",
      body: `<p><b>${esc(T.value)}</b></p><p>This will be delivered to <b>${esc(label)}</b>. It cannot be recalled. Keep this tab open until delivery finishes.</p><p class="mute">About ${(target * 2).toLocaleString()} Firestore writes.</p>`,
      extra: A.value === "all" ? `<label class="fld">Type <b>SEND</b> to confirm a broadcast to all users<input id="dlgType" autocomplete="off"></label>` : "" });
    if (!c.ok) return; if (A.value === "all" && ($("#dlgType", c.root).value.trim() !== "SEND")) return toast("Broadcast cancelled — confirmation word did not match.", "err");
    start({ title: T.value.trim(), body: B.value.trim(), type: A.value, days, target, uids: [...selected.keys()] });
  };
  audOpts(); upd();
}

/* ------------------------------------------------------------------ engine */
async function start(d) {
  if (running) return toast("A broadcast is already being sent from this browser.", "err");
  const btn = $("#bsend"); btn.disabled = true;
  try {
    const fp = await sha([d.title, d.body, d.type, d.days || "", d.uids.slice().sort().join(",")].join("\u0001"));
    const recent = await F.getDocs(F.query(col("broadcasts"), F.orderBy("createdAt", "desc"), F.limit(20)));
    const dup = recent.docs.find((x) => x.data().fingerprint === fp && Date.now() - ms(x.data().createdAt) < 86400000);
    if (dup) { toast("Duplicate prevented: an identical broadcast to this audience was created in the last 24 hours.", "err"); return btn.disabled = false; }
    const ref = F.doc(col("broadcasts")), me = await getProfile(S.user.uid), b = F.writeBatch(db);
    b.set(ref, { title: d.title, body: d.body, audience: { type: d.type, days: d.days || null }, recipientUids: d.type === "selected" ? d.uids : [], fingerprint: fp, createdBy: S.user.uid, createdByName: displayName(me), createdAt: F.serverTimestamp(), status: "sending", targetCount: d.target, sentCount: 0, failedCount: 0, cursor: {} });
    auditInBatch(b, "broadcast_create", ref.id, "", { audience: d.type, target: d.target, title: d.title.slice(0, 80) }, "broadcast");
    await b.commit();
    await run(ref.id);
  } catch (e) { toast(friendlyError(e, "start the broadcast"), "err"); btn.disabled = false; }
}

async function fetchPage(b, cur) {
  const a = b.audience || {};
  if (a.type === "selected") { const ids = (b.recipientUids || []).slice(cur.i || 0, (cur.i || 0) + PAGE); const out = [];
    for (let i = 0; i < ids.length; i += 30) (await F.getDocs(F.query(col("user"), F.where(F.documentId(), "in", ids.slice(i, i + 30))))).docs.forEach((d) => out.push({ uid: d.id, ...d.data() }));
    return { users: out, next: { i: (cur.i || 0) + ids.length }, done: ids.length < PAGE, lastCount: ids.length }; }
  let q;
  if (a.type === "recent") q = F.query(col("user"), F.where("createdAt", ">=", F.Timestamp.fromMillis(ms(b.createdAt) - (a.days || 30) * 86400000)), F.orderBy("createdAt", "asc"), F.orderBy(F.documentId()), ...(cur.uid ? [F.startAfter(new F.Timestamp(cur.cs, cur.cn), cur.uid)] : []), F.limit(PAGE));
  else q = F.query(col("user"), F.orderBy(F.documentId()), ...(cur.uid ? [F.startAfter(cur.uid)] : []), F.limit(PAGE));
  const s = await F.getDocs(q), users = s.docs.map((d) => ({ uid: d.id, ...d.data() })), last = s.docs[s.docs.length - 1];
  return { users, done: s.size < PAGE, next: last ? { uid: last.id, cs: last.data().createdAt ? last.data().createdAt.seconds : 0, cn: last.data().createdAt ? last.data().createdAt.nanoseconds : 0 } : cur };
}
const delivery = (uid, status, error) => ({ uid, status, at: F.serverTimestamp(), ...(error ? { error: String(error).slice(0, 200) } : {}) });
async function deliverChunk(id, b, users, tally, failedOnly = false) {
  if (!users.length) return;
  try {
    const batch = F.writeBatch(db);
    users.forEach((u) => { batch.set(F.doc(db, "systemInbox", u.uid, "items", id), { type: "announcement", title: b.title, body: fill(b.body, u), broadcastId: id, read: false, createdAt: F.serverTimestamp() }); batch.set(F.doc(db, "broadcasts", id, "deliveries", u.uid), delivery(u.uid, "sent")); });
    await batch.commit(); tally.sent += users.length; return;
  } catch (e) {
    if (users.length > 1) { const h = Math.ceil(users.length / 2); await deliverChunk(id, b, users.slice(0, h), tally); await deliverChunk(id, b, users.slice(h), tally); return; }
    const u = users[0];
    try { const ex = await F.getDoc(F.doc(db, "broadcasts", id, "deliveries", u.uid)); if (ex.exists() && ex.data().status === "sent") { tally.sent++; return; } } catch {}   // ambiguous earlier commit
    try { await F.setDoc(F.doc(db, "broadcasts", id, "deliveries", u.uid), delivery(u.uid, "failed", e.code || e.message)); } catch (e2) { console.error("could not record failure", e2); }
    tally.failed++; console.warn("delivery failed", u.uid, e);
  }
}
function progressUI(b, tally, msg) {
  const box = $("#bprog"); if (!box) return; const done = tally.sent + tally.failed, pct = b.targetCount ? Math.min(100, Math.round((done / b.targetCount) * 100)) : 0;
  box.innerHTML = `<div class="card glass"><h3>${icon("outgoing_mail")} Sending “${esc(b.title)}”</h3><div class="bar-wrap"><div class="bar-fill" style="width:${pct}%"></div></div>
    <p>${done.toLocaleString()} of ${b.targetCount.toLocaleString()} processed · <b>${tally.sent.toLocaleString()}</b> confirmed delivered · <b class="${tally.failed ? "bad" : ""}">${tally.failed.toLocaleString()}</b> failed</p><p class="hint">${esc(msg || "Keep this tab open. If it is closed, open the broadcast in History and choose Resume.")}</p>${running ? `<button class="btn ghost" id="bstop">Pause</button>` : ""}</div>`;
  const s = $("#bstop"); if (s) s.onclick = () => { stop = true; s.disabled = true; s.textContent = "Pausing after this batch…"; };
}

/** Asks the push server to alert the phones of everyone this broadcast reached. Best effort: the in-app inbox item is the delivery. */
async function pushAnnouncement(id) {
  try {
    const url = window.NETCHAT_PUSH_API_URL || "https://netchat-vercel-push-t3hv.vercel.app/api/push";
    const idToken = await S.user.getIdToken();
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "notifyAnnouncement", idToken, broadcastId: id }) });
    const j = await res.json().catch(() => ({}));
    if (res.ok && j.sent != null) toast(`Phone notification sent to ${j.sent} device${j.sent === 1 ? "" : "s"}.`);
  } catch (e) { console.warn("announcement push failed", e); }
}
/** Sends (or resumes) a broadcast from its persisted cursor, then finalises counts FROM THE DELIVERY RECORDS. */
export async function run(id) {
  running = id; stop = false;
  try {
    const bs = await F.getDoc(F.doc(db, "broadcasts", id)); if (!bs.exists()) throw new Error("Broadcast not found");
    const b = { id, ...bs.data() }, tally = { sent: b.sentCount || 0, failed: b.failedCount || 0 };
    let cur = b.cursor || {}; if (b.status !== "sending") await F.updateDoc(F.doc(db, "broadcasts", id), { status: "sending", updatedAt: F.serverTimestamp() });
    for (;;) {
      const pg = await fetchPage(b, cur); if (pg.users.length) await deliverChunk(id, b, pg.users, tally);
      cur = pg.next || cur; progressUI(b, tally);
      await F.updateDoc(F.doc(db, "broadcasts", id), { cursor: cur, sentCount: tally.sent, failedCount: tally.failed, updatedAt: F.serverTimestamp() });
      if (pg.done) break; if (stop) { await F.updateDoc(F.doc(db, "broadcasts", id), { status: "paused", updatedAt: F.serverTimestamp() }); progressUI(b, tally, "Paused. Resume it from History."); running = null; loadHistory(true); return; }
      await sleep(150);
    }
    await finalise(id, b);
    pushAnnouncement(id);   // phone notification for everyone the broadcast was delivered to
  } catch (e) { toast(friendlyError(e, "continue the broadcast"), "err"); const p = $("#bprog"); if (p) p.innerHTML = `<div class="card glass">${errState(friendlyError(e, "continue the broadcast") + " Progress is saved; resume it from History.", false)}</div>`; }
  finally { running = null; loadHistory(true); const sb = $("#bsend"); if (sb) sb.disabled = false; }
}
async function finalise(id, b) {
  const [sent, failed] = await Promise.all([cnt(F.query(F.collection(db, "broadcasts", id, "deliveries"), F.where("status", "==", "sent"))), cnt(F.query(F.collection(db, "broadcasts", id, "deliveries"), F.where("status", "==", "failed")))]);
  const status = failed ? "completed_with_failures" : "completed", batch = F.writeBatch(db);
  batch.update(F.doc(db, "broadcasts", id), { status, sentCount: sent, failedCount: failed, completedAt: F.serverTimestamp(), updatedAt: F.serverTimestamp() });
  auditInBatch(batch, "broadcast_complete", id, "", { sent, failed, target: b.targetCount }, "broadcast");
  if (failed) batch.set(F.doc(col("adminNotifications")), { type: "broadcast_failed", title: "Broadcast had failed deliveries", body: `“${b.title.slice(0, 60)}”: ${failed} failed, ${sent} delivered.`, targetId: id, createdBy: S.user.uid, createdAt: F.serverTimestamp() });
  await batch.commit(); progressUI({ ...b, targetCount: b.targetCount }, { sent, failed }, `Finished from delivery records: ${sent} delivered, ${failed} failed.`);
  const box = $("#bprog .hint"); if (box && failed) box.textContent += " Open the broadcast in History to retry the failures.";
  toast(failed ? `Finished with ${failed} failed deliveries.` : "Broadcast delivered to every recipient.", failed ? "err" : "ok");
}
async function retryFailed(id) {
  running = id; stop = false;
  try {
    const bs = await F.getDoc(F.doc(db, "broadcasts", id)), b = { id, ...bs.data() }, tally = { sent: 0, failed: 0 };
    const fs = await F.getDocs(F.query(F.collection(db, "broadcasts", id, "deliveries"), F.where("status", "==", "failed"), F.limit(500)));
    const users = (await Promise.all(fs.docs.map((d) => getProfile(d.id)))).filter((u) => !u.missing && !u.error);
    b.targetCount = users.length; progressUI(b, tally, "Retrying failed deliveries…");
    for (let i = 0; i < users.length; i += PAGE) { await deliverChunk(id, b, users.slice(i, i + PAGE), tally); progressUI(b, tally, "Retrying failed deliveries…"); }
    await finalise(id, b);
  } catch (e) { toast(friendlyError(e, "retry the failed deliveries"), "err"); } finally { running = null; loadHistory(true); }
}

/* ------------------------------------------------------------------ history */
let hist = { cursor: null, rows: [] };
async function loadHistory(reset) {
  const box = $("#bhist"); if (!box) return; if (reset) { hist = { cursor: null, rows: [] }; box.innerHTML = loading(); }
  try {
    const s = await F.getDocs(F.query(col("broadcasts"), F.orderBy("createdAt", "desc"), ...(hist.cursor ? [F.startAfter(hist.cursor)] : []), F.limit(10)));
    hist.rows = hist.rows.concat(s.docs.map((d) => ({ id: d.id, ...d.data() }))); hist.cursor = s.docs[s.docs.length - 1] || hist.cursor;
    if (!hist.rows.length) { box.innerHTML = empty("campaign", "No broadcasts yet", "Announcements you send will be listed here with their delivery results."); return; }
    const AUD = { all: "All users", recent: "Recent joiners", selected: "Selected users" };
    box.innerHTML = `<div class="table"><div class="tr th r6"><span>Announcement</span><span class="hide-sm">Audience</span><span class="hide-sm">By</span><span>Delivered</span><span>Failed</span><span>Status</span></div>` + hist.rows.map((r) =>
      `<button class="tr r6" data-id="${r.id}"><span><b>${esc(r.title)}</b><small class="mute block">${fmtDate(r.createdAt)}</small></span><span class="hide-sm">${esc(AUD[(r.audience || {}).type] || "—")}</span><span class="hide-sm">${esc(r.createdByName || "")}</span><span>${(r.sentCount || 0).toLocaleString()} / ${(r.targetCount || 0).toLocaleString()}</span><span class="${r.failedCount ? "bad" : ""}">${(r.failedCount || 0).toLocaleString()}</span><span>${pill(String(r.status || "").replace(/_/g, " "), r.status === "completed" ? "ok" : r.status === "sending" || r.status === "paused" ? "warn" : "bad")}</span></button>`).join("") + `</div>`;
    $$("[data-id]", box).forEach((x) => x.onclick = () => openBroadcast(x.dataset.id));
    $("#bmore").innerHTML = s.size === 10 ? `<button class="btn ghost" id="bmoreb">Load more</button>` : ""; const m = $("#bmoreb"); if (m) m.onclick = () => loadHistory(false);
  } catch (e) { box.innerHTML = errState(friendlyError(e, "load broadcast history")); const r = $("[data-retry]", box); if (r) r.onclick = () => loadHistory(true); }
}
async function openBroadcast(id) {
  const body = openDrawer(loading());
  try {
    const bs = await F.getDoc(F.doc(db, "broadcasts", id)), b = { id, ...bs.data() };
    const fs = await F.getDocs(F.query(F.collection(db, "broadcasts", id, "deliveries"), F.where("status", "==", "failed"), F.limit(30)));
    const fails = await Promise.all(fs.docs.map(async (d) => ({ p: await getProfile(d.id), e: d.data().error })));
    body.innerHTML = `<div class="prof"><h2>${esc(b.title)}</h2><p>${pill(String(b.status).replace(/_/g, " "), b.status === "completed" ? "ok" : "warn")}</p>
      <dl class="kv"><dt>Created</dt><dd>${fmtDate(b.createdAt)} by ${esc(b.createdByName || "")}</dd><dt>Audience</dt><dd>${esc((b.audience || {}).type || "")}${(b.audience || {}).days ? " (last " + b.audience.days + " days)" : ""}</dd><dt>Target</dt><dd>${b.targetCount}</dd><dt>Delivered (recorded)</dt><dd>${b.sentCount || 0}</dd><dt>Failed (recorded)</dt><dd>${b.failedCount || 0}</dd></dl>
      <h4>Message template</h4><p class="pre box">${esc(b.body)}</p>
      ${fails.length ? `<h4>Failed deliveries</h4><ul class="rows">${fails.map((f) => `<li>${avatar(f.p, 28)}<div><b>${esc(displayName(f.p))}</b><small>${esc(f.e || "")}</small></div></li>`).join("")}</ul>` : ""}
      <div class="actions">${can("broadcastSend") && ["sending", "paused"].includes(b.status) ? `<button class="btn primary" id="bres">Resume sending</button>` : ""}${can("broadcastSend") && (b.failedCount || 0) > 0 ? `<button class="btn warn" id="bret">Retry failed deliveries</button>` : ""}</div></div>`;
    const go = (fn) => () => { if (running) return toast("A broadcast is already running.", "err"); document.getElementById("drawer")._close(); fn(id); };
    const r1 = $("#bres", body), r2 = $("#bret", body); if (r1) r1.onclick = go(run); if (r2) r2.onclick = go(retryFailed);
  } catch (e) { body.innerHTML = errState(friendlyError(e, "open this broadcast"), false); }
}
