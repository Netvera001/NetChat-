/* NetChat Administration — Channels directory.
   Lists every channel (public, private and deleted) so an administrator can find it, copy its ID and jump to Verification.
   Read-only: nothing here changes a channel. Needs the same role as Verification (owner / admin). */
import { F, db, can, $, $$, esc, icon, fmtDate, ms, pill, empty, errState, loading, friendlyError, toast, getProfile, displayName } from "./admin-core.js";

let st;
const LIMIT = 200;
async function copy(text, label) {
  try { await navigator.clipboard.writeText(text); toast(`${label} copied`); }
  catch { const t = document.createElement("textarea"); t.value = text; t.style.cssText = "position:fixed;opacity:0"; document.body.appendChild(t); t.select(); try { document.execCommand("copy"); toast(`${label} copied`); } catch { toast("Copy failed — select the ID and copy it manually", "err"); } t.remove(); }
}
const ava = (c) => { const u = c.imageUrl && /^https:\/\//.test(c.imageUrl) ? c.imageUrl : ""; return u ? `<img class="av" style="width:44px;height:44px" src="${esc(u)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="av av-ph" style="width:44px;height:44px;font-size:17px">${esc((c.name || "C").trim().charAt(0).toUpperCase())}</span>`; };

export async function render(el, ctx = {}) {
  st = { el, rows: [], q: "", vis: "", deleted: false, owners: new Map(), ctx };
  if (!can("verify")) { el.innerHTML = empty("lock", "No access", "The channel directory is available to owners and administrators."); return; }
  el.innerHTML = `<div class="toolbar glass vf-toolbar"><div class="search">${icon("search")}<input id="chQ" type="search" placeholder="Search name, channel ID or owner ID" aria-label="Search channels" autocomplete="off"></div>
    <select id="chVis" aria-label="Visibility"><option value="">All visibility</option><option value="public">Public</option><option value="private">Private</option></select>
    <label class="vf-check"><input type="checkbox" id="chDel"> Show deleted</label><button class="btn" id="chReload" type="button">${icon("refresh")}<span>Refresh</span></button></div>
    <p class="hint">Every channel on NetChat, newest first (up to ${LIMIT}). Tap <b>Copy ID</b> to copy a channel ID, or <b>Verification</b> to open that channel in the Verification tools.</p>
    <div id="chCount" class="hint"></div><div id="chList">${loading()}</div>`;
  $("#chQ").oninput = (e) => { st.q = e.target.value.trim().toLowerCase(); paint(); };
  $("#chVis").onchange = (e) => { st.vis = e.target.value; paint(); };
  $("#chDel").onchange = (e) => { st.deleted = e.target.checked; paint(); };
  $("#chReload").onclick = load;
  $("#chList").onclick = async (e) => {
    const c = e.target.closest("[data-copy]"), v = e.target.closest("[data-verify]"), o = e.target.closest("[data-copyowner]");
    if (c) copy(c.dataset.copy, "Channel ID");
    else if (o) copy(o.dataset.copyowner, "Owner ID");
    else if (v) { try { sessionStorage.setItem("nfVfPrefill", JSON.stringify({ type: "channel", id: v.dataset.verify })); } catch { /* ignore */ } (st.ctx.navigate || ((h) => { location.hash = h; }))("/verification"); }
  };
  await load();
}

async function load() {
  const box = $("#chList"); if (!box) return;
  box.innerHTML = loading("Loading channels…");
  try {
    const snap = await F.getDocs(F.query(F.collection(db, "channels"), F.orderBy("createdAt", "desc"), F.limit(LIMIT)));
    st.rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    await Promise.all([...new Set(st.rows.map((r) => r.ownerId).filter(Boolean))].slice(0, 120).map(async (u) => st.owners.set(u, await getProfile(u))));
    paint();
  } catch (e) { console.warn(e); box.innerHTML = errState(friendlyError(e, "load channels")); const b = $("[data-retry]", box); if (b) b.onclick = load; }
}

function paint() {
  const box = $("#chList"); if (!box) return;
  const rows = st.rows.filter((r) => (st.deleted || r.deleted !== true) && (!st.vis || r.visibility === st.vis)
    && (!st.q || [r.name, r.id, r.ownerId, st.owners.get(r.ownerId)?.userFullname, st.owners.get(r.ownerId)?.netChatID].some((x) => String(x || "").toLowerCase().includes(st.q))));
  $("#chCount").textContent = `${rows.length} channel${rows.length === 1 ? "" : "s"} shown${st.rows.length >= LIMIT ? ` (latest ${LIMIT} loaded)` : ""}`;
  if (!rows.length) { box.innerHTML = empty("campaign", st.rows.length ? "No channel matches" : "No channels yet", st.rows.length ? "Try a different search or filter." : "Channels appear here as soon as someone creates one."); return; }
  box.innerHTML = `<div class="ch-list">${rows.map((r) => { const o = st.owners.get(r.ownerId);
    return `<article class="ch-row glass${r.deleted === true ? " gone" : ""}">${ava(r)}
      <div class="ch-main"><div class="ch-name"><b>${esc(r.name || "Unnamed channel")}</b>${pill(r.visibility === "private" ? "Private" : "Public", r.visibility === "private" ? "warn" : "info")}${r.deleted === true ? pill("Deleted", "bad") : ""}</div>
        <div class="ch-id"><code>${esc(r.id)}</code></div>
        <div class="ch-meta">Owner: ${esc(displayName(o))}${o && o.netChatID ? ` · <code>${esc(o.netChatID)}</code>` : ""} · Created ${esc(fmtDate(r.createdAt))}</div></div>
      <div class="ch-actions"><button class="btn" type="button" data-copy="${esc(r.id)}">${icon("content_copy")}<span>Copy ID</span></button><button class="btn ghost" type="button" data-verify="${esc(r.id)}">${icon("verified")}<span>Verification</span></button></div></article>`; }).join("")}</div>`;
}
