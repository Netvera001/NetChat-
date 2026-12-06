import { F, R, auth, db, rtdb, S, can, $, $$, esc, icon, fmtDate, pill, empty, errState, loading, friendlyError, barChart, REPORT_STATUS } from "./admin-core.js";
import { cnt, col, bucketCounts } from "./admin-stats.js";

const RANGES = { 7: [7, 1], 30: [30, 1], 90: [90, 3] };
export async function render(el) {
  let days = Number(localStorage.getItem("nxadm:range")) || 30; if (!RANGES[days]) days = 30;
  const draw = async () => {
    el.innerHTML = `<div class="toolbar glass"><div class="seg" id="rg">${Object.keys(RANGES).map((d) => `<button data-d="${d}" class="${+d === days ? "on" : ""}">Last ${d} days</button>`).join("")}</div><span class="grow"></span><small class="mute">Charts are <b>historical</b> (by creation date). Cards marked <b>Live</b> are current counts.</small></div>
    <section class="grid2">
      <div class="card glass"><h3>User registrations ${pill("Historical", "info")}</h3><div id="a1">${loading()}</div><p class="hint">Counts profiles by <code>createdAt</code>; profiles created before that field existed are not included.</p></div>
      <div class="card glass"><h3>Reports filed ${pill("Historical", "info")}</h3><div id="a2">${loading()}</div></div>
      <div class="card glass"><h3>Support requests ${pill("Historical", "info")}</h3><div id="a3">${loading()}</div></div>
      <div class="card glass"><h3>Accounts ${pill("Live", "ok")}</h3><div id="a4">${loading()}</div></div>
      <div class="card glass"><h3>Groups &amp; communities ${pill("Live", "ok")}</h3><div id="a5">${loading()}</div></div>
      <div class="card glass"><h3>Broadcast delivery ${pill("Historical", "info")}</h3><div id="a6">${loading()}</div></div>
    </section>`;
    $("#rg").onclick = (e) => { const b = e.target.closest("button"); if (!b) return; days = +b.dataset.d; try { localStorage.setItem("nxadm:range", days); } catch {} draw(); };
    const [n, step] = RANGES[days], go = async (sel, fn) => { const b = $(sel, el); try { b.innerHTML = await fn(); } catch (e) { b.innerHTML = errState(friendlyError(e, "load this chart"), false); } };
    const tot = (a) => a.reduce((s, x) => s + x.value, 0), sub = (a) => `<p class="big">${tot(a).toLocaleString()} <small>in the last ${days} days</small></p>${barChart(a)}`;
    go("#a1", async () => sub(await bucketCounts("user", "createdAt", n, step)));
    go("#a2", async () => sub(await bucketCounts("reports", "createdAt", n, step)));
    go("#a3", async () => sub(await bucketCounts("supportRequests", "createdAt", n, step)));
    go("#a4", async () => {
      const wk = cnt(F.query(col("user"), F.where("createdAt", ">=", F.Timestamp.fromMillis(Date.now() - 7 * 864e5))));
      const [users, susp, ban] = await Promise.all([cnt(col("user")), cnt(F.query(col("userRestrictions"), F.where("until", ">", F.Timestamp.now()))), cnt(F.query(col("userRestrictions"), F.where("status", "==", "banned")))]);
      return `<ul class="stats"><li><b>${users.toLocaleString()}</b><span>Verified accounts</span></li><li><b>${(await wk).toLocaleString()}</b><span>Joined this week</span></li><li><b>${susp}</b><span>Currently suspended</span></li><li><b>${ban}</b><span>Banned</span></li></ul><p class="hint">A NetChat profile is only created after e-mail verification, so every profile is a verified account. People who signed up but never verified have no profile and appear only in Firebase Console → Authentication.</p>`;
    });
    go("#a5", async () => {
      const c = await cnt(F.query(col("communities"), F.where("deleted", "==", false)));
      const trend = await bucketCounts("communities", "createdAt", n, step);
      const [groups, convs] = can("roles") ? (await Promise.all([cnt(F.query(col("chats"), F.where("isGroup", "==", true))), cnt(col("chats"))])).map((x) => x.toLocaleString()) : ["Owner only", "Owner only"];
      return `<ul class="stats"><li><b>${c.toLocaleString()}</b><span>Communities</span></li><li><b>${groups}</b><span>Group chats</span></li><li><b>${convs}</b><span>All conversations</span></li></ul><h5>Communities created</h5>${barChart(trend)}<p class="hint">Chat and group totals are counts only; chat contents are never loaded.</p>`;
    });
    go("#a6", async () => {
      const s = await F.getDocs(F.query(col("broadcasts"), F.orderBy("createdAt", "desc"), F.limit(20)));
      if (s.empty) return empty("campaign", "No broadcasts yet");
      const rows = s.docs.map((d) => d.data()), t = rows.reduce((a, x) => ({ t: a.t + (x.targetCount || 0), s: a.s + (x.sentCount || 0), f: a.f + (x.failedCount || 0) }), { t: 0, s: 0, f: 0 });
      return `<ul class="stats"><li><b>${rows.length}</b><span>Broadcasts (latest 20)</span></li><li><b>${t.s.toLocaleString()}</b><span>Delivered</span></li><li><b>${t.f.toLocaleString()}</b><span>Failed</span></li></ul>${barChart(rows.slice().reverse().map((x) => ({ label: (x.title || "").slice(0, 8), value: x.sentCount || 0 })), { unit: " delivered" })}`;
    });
  };
  await draw();
}

/* ------------------------------------------------------------------ system health */
const ST = { part: ["cloud_done", "info", "Reachable"], ok: ["check_circle", "ok", "Operational"], warn: ["warning", "warn", "Attention"], bad: ["cancel", "bad", "Failing"], unk: ["help", "mute", "Not checked"] };
export async function renderHealth(el) {
  const checks = [
    ["Firestore connectivity", "database", async () => { const t = performance.now(); await F.getDocFromServer(F.doc(db, "adminRoles", S.user.uid)); return ["ok", `Server read succeeded in ${Math.round(performance.now() - t)} ms`]; }],
    ["Authentication", "key", async () => { const u = auth.currentUser; if (!u) return ["bad", "No signed-in user"]; await u.getIdToken(true); return u.emailVerified ? ["ok", "Token refreshed; e-mail verified"] : ["warn", "Signed in but e-mail not verified"]; }],
    ["Realtime Database (presence)", "wifi", () => new Promise((res) => { const r = R.ref(rtdb, ".info/connected"); let un = null; const to = setTimeout(() => { un && un(); res(["warn", "No connection confirmation within 6 s"]); }, 6000); un = R.onValue(r, (s) => { if (s.val() === true) { clearTimeout(to); un(); res(["ok", "Connected"]); } }); })],
    ["Cloudinary media", "cloud", async () => { try { await fetch("https://res.cloudinary.com/haludoui/image/upload/", { mode: "no-cors", cache: "no-store" }); return ["part", "Cloudinary's servers are reachable from this browser. Uploads themselves are NOT tested from here."]; } catch { return ["bad", "Cloudinary is not reachable from this browser"]; } }],
    ["Broadcast delivery", "campaign", async () => { const n = await cnt(F.query(col("broadcasts"), F.where("status", "==", "completed_with_failures"))); const p = await cnt(F.query(col("broadcasts"), F.where("status", "in", ["sending", "paused"]))); return n || p ? ["warn", `${n} broadcast(s) finished with failures; ${p} unfinished`] : ["ok", "No failed or unfinished broadcasts recorded"]; }],
    ["Support submissions failing", "support_agent", async () => ["unk", "Cannot be observed: a failed submission never reaches Firestore, so no record exists. Users see a clear error message instead."]],
    ["Report submissions failing", "flag", async () => ["unk", "Cannot be observed for the same reason as support submissions."]],
    ["Disappearing-message cleanup", "auto_delete", async () => ["unk", "A Firestore TTL policy on messages.expiresAt is declared in firestore.indexes.json, but whether it is enabled and running is only visible in the Firebase Console (Firestore → TTL). TTL deletion is not instant; the app hides expired messages meanwhile."]],
    ["Application errors", "bug_report", async () => ["unk", "NetChat has no central error log (client errors stay in each user's browser console), so nothing can be reported honestly here."]]
  ];
  el.innerHTML = `<div class="toolbar glass"><button class="btn primary" id="rerun">${icon("refresh")}Run checks</button><span class="grow"></span><small class="mute">Only checks that can really be performed from this browser are run. Everything else says “Not checked”.</small></div><div class="health" id="hl"></div>`;
  const run = async () => {
    $("#hl").innerHTML = checks.map((c, i) => `<div class="hrow glass" data-i="${i}">${icon(c[1], "h-ic")}<div><b>${c[0]}</b><p class="mute">Checking…</p></div><span class="pill mute">…</span></div>`).join("");
    await Promise.all(checks.map(async (c, i) => { let r; try { r = await c[2](); } catch (e) { r = e && e.code === "permission-denied" ? ["unk", "Your role cannot run this check"] : ["bad", friendlyError(e, "run this check")]; }
      const [ic, tone, label] = ST[r[0]], row = $(`[data-i="${i}"]`, el); row.innerHTML = `${icon(c[1], "h-ic")}<div><b>${c[0]}</b><p class="mute">${esc(r[1])}</p></div><span class="pill ${tone}">${icon(ic)}${label}</span><small class="mute">${fmtDate(Date.now())}</small>`; }));
  };
  $("#rerun").onclick = run; run();
}
