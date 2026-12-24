/* NetChat — Verified profiles (owner-facing side + badge display).
   RULES OF THE SYSTEM
   • A badge exists ONLY if an administrator wrote verifications/{type_id} with status "verified". Nothing here can create it.
   • Challenge progress is never stored by clients: it is computed from create-only join/follow/registration records inside the
     challenge window (NFGrowth). Normal growth numbers are always shown and are never reduced by a failed challenge.
   • "Request Verification" only files a request for admin review; it never verifies anyone. */
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
import { normChallenge, TYPE_LABEL, NOUN, entityKey } from "./netchat-growth.js";

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (n) => `<span class="material-symbols-outlined" aria-hidden="true">${n}</span>`;
const toast = (m) => { try { (window.netChatToast || console.log)(m); } catch { /* ignore */ } };
const db = () => window.netChatDB;
const me = () => window.netChatAuthUser?.uid;
const ms = (t) => (t && t.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : typeof t === "number" ? t : t ? new Date(t).getTime() : 0);
const fmt = (t, short) => { const m = ms(t); return m ? new Date(m).toLocaleString([], short ? { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" } : { dateStyle: "medium", timeStyle: "short" }) : "—"; };
const left = (to) => { const d = to - Date.now(); if (d <= 0) return "ended"; const h = Math.floor(d / 3600000), dd = Math.floor(h / 24); return dd >= 1 ? `${dd}d ${h % 24}h left` : h >= 1 ? `${h}h ${Math.floor((d % 3600000) / 60000)}m left` : `${Math.max(1, Math.floor(d / 60000))}m left`; };
const grow = () => window.NFGrowth;

/* ============================== BADGE ============================== */
export const BADGE = `<svg class="vb" viewBox="0 0 24 24" role="img" aria-label="Verified by NetChat"><title>Verified by NetChat</title><circle cx="12" cy="12" r="10.5" fill="#1d9bf0"/><path d="M7.4 12.6l3.1 3.1 6.1-6.6" stroke="#fff" stroke-width="2.3" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const V = { set: new Map(), ready: false, unsub: null };
const isVerified = (key) => V.set.has(key);
const badge = (key) => (isVerified(key) ? BADGE : "");
function decorate(root = document) {
  $$(".vb-slot[data-vk]", root instanceof Element || root === document ? root : document).forEach((el) => {
    const on = isVerified(el.dataset.vk);
    if (on && !el.firstElementChild) { el.innerHTML = BADGE; el.classList.add("on"); }
    else if (!on && el.firstElementChild) { el.innerHTML = ""; el.classList.remove("on"); }
  });
}
/** Put a badge slot after the visible text of an existing element (never duplicates). */
function mark(el, key) {
  if (!el) return;
  let slot = el.querySelector(":scope > .vb-slot");
  if (!key) { slot?.remove(); return; }
  if (!slot) { slot = document.createElement("span"); slot.className = "vb-slot"; el.appendChild(slot); }
  if (slot.dataset.vk !== key) { slot.dataset.vk = key; slot.innerHTML = ""; slot.classList.remove("on"); }
  decorate(el);
}
let tick = 0; const schedule = () => { clearTimeout(tick); tick = setTimeout(() => { decorate(document); syncHeader(); }, 100); };
function syncOwnName() {
  const uid = me(); if (!uid) return;
  const pn = $("#profileName"); if (pn) mark(pn, `user_${uid}`);   // Settings header (re-added after the name text is reset)
}
function syncHeader() {
  syncOwnName();
  const nameEl = $("#chatUserName"); if (!nameEl) return;
  const c = window.netChatGetActiveConversation?.() || {}, screen = $("#chatScreen");
  if (!c.conversationId || !screen || screen.style.display === "none") return mark(nameEl, null);
  const group = c.target && (c.target.isGroup === true || c.target.type === "group");
  mark(nameEl, group ? `group_${c.conversationId}` : (c.target?.theNewCreatedUser || c.target?.uid) ? `user_${c.target.theNewCreatedUser || c.target.uid}` : null);
}
function listen() {
  if (V.unsub || !me() || !db()) return;
  V.unsub = F.onSnapshot(F.query(F.collection(db(), "verifications"), F.where("status", "==", "verified")), (snap) => {
    V.set = new Map(snap.docs.map((d) => [d.id, d.data()])); V.ready = true; decorate(document); window.dispatchEvent(new CustomEvent("netchat:verification-changed"));
  }, (e) => { V.unsub = null; console.warn("Verification badges unavailable:", e && e.code); });
}
new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
["netchat:conversation-opened", "netchat:group-open", "netchat:private-open", "netchat:messages-rendered"].forEach((ev) => window.addEventListener(ev, schedule));
const boot = setInterval(() => { if (me() && db()) { listen(); if (V.unsub) clearInterval(boot); } }, 600);
window.NFVerify = { decorate, mark, isVerified, badge, BADGE, key: entityKey };

/* ============================== OWNER SCREEN ============================== */
function screen(title) {
  const o = document.createElement("div"); o.className = "nch-overlay vf-owner"; o.setAttribute("role", "dialog"); o.setAttribute("aria-modal", "true"); o.setAttribute("aria-label", title);
  o.innerHTML = `<div class="nch-screen"><header class="nch-head"><button type="button" class="nch-iconbtn" data-back aria-label="Back">${icon("arrow_back")}</button><h2 class="nch-title">${esc(title)}</h2><div class="nch-head-actions"></div></header><div class="nch-body"></div></div>`;
  document.body.appendChild(o);
  o.addEventListener("click", (e) => { if (e.target.closest("[data-back]") && e.target.closest(".nch-overlay") === o) o.remove(); });
  return { el: o, body: $(".nch-body", o), close: () => o.remove() };
}
const stateBox = (ic, t, sub = "") => `<div class="nch-state">${icon(ic)}<p>${esc(t)}</p>${sub ? `<small>${esc(sub)}</small>` : ""}</div>`;
function confirmBox(title, text, ok) {
  return new Promise((res) => { const w = document.createElement("div"); w.className = "nch-sheet-wrap"; w.innerHTML = `<div class="nch-sheet small"><h3>${esc(title)}</h3><p class="nch-muted">${esc(text)}</p><div class="nch-row-actions"><button class="nch-btn ghost" data-no>Cancel</button><button class="nch-btn primary" data-yes>${esc(ok)}</button></div></div>`; document.body.appendChild(w); w.addEventListener("click", (e) => { if (e.target.closest("[data-no]")) { w.remove(); res(false); } else if (e.target.closest("[data-yes]")) { w.remove(); res(true); } }); });
}

const STATUS_TONE = { active: "info", scheduled: "info", completed: "ok", expired: "bad", cancelled: "muted", replaced: "muted", retry_offered: "warn", retry_declined: "muted" };
const KIND_LABEL = (c) => c.kind === "continuation" ? `Continuation retry${c.attempt ? ` · attempt ${c.attempt}` : ""}` : c.status === "replaced" ? "Replaced challenge" : "New challenge";

async function loadEntity(type, id) {
  if (type === "user") { const s = await F.getDoc(F.doc(db(), "user", id)); return s.exists() ? { name: s.data().userFullname || "NetChat user", image: s.data().profileImage || "", owner: id } : null; }
  if (type === "channel") { const s = await F.getDoc(F.doc(db(), "channels", id)); return s.exists() && s.data().deleted !== true ? { name: s.data().name, image: s.data().imageUrl || "", owner: s.data().ownerId } : null; }
  if (type === "community") { const s = await F.getDoc(F.doc(db(), "communities", id)); return s.exists() && s.data().deleted !== true ? { name: s.data().name, image: s.data().imageUrl || "", owner: s.data().ownerId } : null; }
  const s = await F.getDoc(F.doc(db(), "chats", id)); return s.exists() ? { name: s.data().groupName || s.data().name || "Group", image: s.data().groupImage || s.data().imageUrl || "", owner: s.data().createdBy } : null;
}

export async function openVerification(opts = {}) {
  const type = opts.type || "user", id = type === "user" ? (opts.id || me()) : opts.id;
  if (!me() || !db()) return toast("Please wait for NetChat to finish signing you in.");
  if (!id) return toast("Open this from the page you manage.");
  const key = entityKey(type, id), s = screen("Verification & growth");
  s.body.innerHTML = stateBox("hourglass_top", "Loading…");
  const paint = async () => {
    try {
      const ent = await loadEntity(type, id);
      if (!ent) { s.body.innerHTML = stateBox("search_off", "This page isn’t available."); return; }
      if (ent.owner !== me()) { s.body.innerHTML = stateBox("lock", "Only the owner can manage verification.", type === "user" ? "" : "Ask the owner of this page to open this screen."); return; }
      const [vSnap, chSnap, rqSnap, stats] = await Promise.all([
        F.getDoc(F.doc(db(), "verifications", key)).catch(() => null),
        F.getDocs(F.query(F.collection(db(), "verificationChallenges"), F.where("ownerUid", "==", me()), F.where("entityKey", "==", key), F.limit(50))),
        F.getDocs(F.query(F.collection(db(), "verificationRequests"), F.where("requesterUid", "==", me()), F.where("entityKey", "==", key), F.limit(50))),
        grow().stats(type, id).catch((e) => ({ error: e }))
      ]);
      const ver = vSnap?.exists() ? vSnap.data() : null;
      const chs = chSnap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
      const reqs = rqSnap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
      const current = chs.find((c) => ["active", "retry_offered"].includes(c.status)) || null;
      const ev = current ? await grow().evaluate(current) : null;
      const past = chs.filter((c) => c !== current);
      const hist = await Promise.all(past.map(async (c) => ({ c, ev: await grow().evaluate(c).catch(() => null) })));
      s.body.innerHTML = view({ type, id, key, ent, ver, stats, current, ev, hist, reqs });
      decorate(s.el);
      wire({ s, type, id, key, ent, current, ev, reqs, paint });
    } catch (e) { console.warn(e); s.body.innerHTML = stateBox("error", e.code === "permission-denied" ? "Verification isn’t available yet." : "This screen could not be loaded.", e.code === "permission-denied" ? "The updated firestore.rules must be published first." : "Check your connection and try again."); }
  };
  paint();
}

function statusCard(ver, type) {
  if (ver && ver.status === "verified") return `<div class="vf-status ok">${BADGE}<div><b>Verified</b><small>Verified by the NetChat Administration Team${ver.verifiedAt ? ` on ${esc(fmt(ver.verifiedAt))}` : ""}.${ver.manual ? " Verified directly by an administrator." : ""}</small></div></div>`;
  if (ver && ver.status === "revoked") return `<div class="vf-status bad">${icon("gpp_bad")}<div><b>Verification removed</b><small>An administrator removed the verified badge${ver.updatedAt ? ` on ${esc(fmt(ver.updatedAt))}` : ""}. Your followers, members and statistics are unchanged.</small></div></div>`;
  return `<div class="vf-status">${icon("verified_user")}<div><b>Not verified</b><small>Verification is granted only by the NetChat Administration Team. Nothing happens automatically.</small></div></div>`;
}
function statsHTML(stats, type) {
  if (!stats || stats.error) return stateBox("error", "Statistics could not be loaded.", "Check your connection and try again.");
  const noun = NOUN[type], max = Math.max(1, ...stats.history.buckets.map((b) => b.count || 0));
  const cells = [[`Total ${noun}`, stats.total], ["New · 24 h", stats.d1], ["New · 2 days", stats.d2], ["New · 7 days", stats.d7], ["New · 30 days", stats.d30], ["Active · 7 days", stats.active.value === null ? "—" : stats.active.value]];
  return `<div class="nch-stats">${cells.map(([l, v]) => `<div><b>${typeof v === "number" ? v.toLocaleString() : v}</b><span>${l}</span></div>`).join("")}</div>
    <div class="nch-chart" role="img" aria-label="New ${noun} per day, last 30 days">${stats.history.buckets.map((b) => `<i class="${b.count === null ? "na" : ""}" title="${esc(new Date(b.day).toLocaleDateString())}: ${b.count === null ? "not tracked yet" : b.count}" style="height:${b.count ? Math.max(6, Math.round(b.count / max * 100)) : 2}%"></i>`).join("")}</div>
    <p class="nch-muted sm">New ${noun} per day, last 30 days. ${stats.trackingSince ? `Daily history for this page starts on ${esc(new Date(stats.trackingSince).toLocaleDateString())}; earlier days show as “not tracked” (grey), not as zero. ` : ""}${esc(stats.active.note)}</p>`;
}
function challengeCard(current, ev, ent, type, reqs) {
  if (!current) return `<div class="vf-card"><h4>Verification challenge</h4><p class="nch-muted">You don’t have an active verification challenge. If the NetChat Administration Team offers one, it will appear here and in your NetChat inbox. Your normal statistics above are always available.</p></div>`;
  const noun = NOUN[type], c = normChallenge(current), tone = STATUS_TONE[ev.status] || "info";
  const req = reqs.find((r) => r.challengeId === current.id);
  const bar = `<div class="vf-bar" role="progressbar" aria-valuemin="0" aria-valuemax="${ev.target}" aria-valuenow="${ev.progress}"><i style="width:${ev.pct}%"></i></div>`;
  const act = ev.activity ? `<div class="vf-req">${icon(ev.activity.ok ? "check_circle" : ev.activity.ok === false ? "pending" : "help")}<span>${ev.activity.value === null ? "Activity requirement can’t be measured right now" : `Activity requirement: ${ev.activity.value} of ${ev.activity.min} ${type === "channel" ? "followers active" : "messages"}`}</span></div>` : "";
  let body = "";
  if (ev.status === "retry_offered") body = `<p>The NetChat Administration Team offered you another try. <b>Your earned progress of ${ev.progress} ${noun} is kept</b> — it continues toward ${ev.target}. You’ll have ${current.durationHours} hours from the moment you accept.</p><div class="nch-row-actions"><button class="nch-btn ghost" data-decline>Not now</button><button class="nch-btn primary" data-accept>${icon("play_arrow")}<span>Accept retry</span></button></div>`;
  else {
    body = `${bar}<div class="vf-nums"><b>${ev.progress.toLocaleString()} / ${ev.target.toLocaleString()}</b><span>${ev.remaining.toLocaleString()} ${noun} to go</span></div>${act}<dl class="nch-facts compact"><div><dt>Started</dt><dd>${esc(fmt(c.startsAt))}</dd></div><div><dt>Deadline</dt><dd>${esc(fmt(c.deadline))}${["active", "scheduled"].includes(ev.status) ? ` · ${esc(left(ms(c.deadline)))}` : ""}</dd></div>${c.kind === "continuation" ? `<div><dt>Carried over</dt><dd>${(c.baseProgress || 0).toLocaleString()} from the previous attempt</dd></div>` : ""}</dl>`;
    if (ev.status === "completed") body += req ? `<div class="vf-req ok">${icon("hourglass_top")}<span>${req.status === "pending" ? `Verification requested on ${esc(fmt(req.createdAt))}. An administrator will review it.` : req.status === "approved" ? "Your request was approved." : `Your request was reviewed and not approved${req.decisionReason ? `: ${esc(req.decisionReason)}` : "."}`}</span></div>` : `<p class="nch-muted">You completed this challenge. Requesting verification sends it to the NetChat Administration Team for review — completing a challenge does not verify you by itself.</p><button class="nch-btn primary block" data-request>${icon("verified")}<span>Request Verification</span></button>`;
    else if (ev.status === "expired") body += `<p class="nch-muted">The deadline passed with ${ev.progress.toLocaleString()} of ${ev.target.toLocaleString()}. Your followers/members and statistics are unchanged. An administrator may offer a retry that continues from your progress.</p>`;
    else if (ev.status === "scheduled") body += `<p class="nch-muted">This challenge begins on ${esc(fmt(c.startsAt))}. Only activity after that moment counts.</p>`;
    else body += `<p class="nch-muted">Only new ${noun} after the start time count. Someone who leaves and rejoins is not counted twice.</p>`;
  }
  if (current.message) body += `<div class="vf-msg">${icon("mail")}<div><b>Message from the NetChat Administration Team</b><p>${esc(current.message)}</p></div></div>`;
  return `<div class="vf-card"><div class="vf-card-h"><h4>Verification challenge</h4><span class="nch-pill ${tone}">${esc(ev.label)}</span></div><p class="vf-kind">${esc(KIND_LABEL(current))}</p>${body}</div>`;
}
function view(d) {
  const { type, ent, ver, stats, current, ev, hist, reqs } = d;
  const list = hist.length ? `<section class="vf-sec"><h4>Challenge history</h4>${hist.map(({ c, ev: e }) => `<div class="vf-hist"><div><b>${esc(KIND_LABEL(c))}</b><small>${esc(fmt(c.startsAt || c.createdAt, true))} → ${esc(fmt(c.deadline || (c.startsAt ? ms(c.startsAt) + (c.durationHours || 0) * 3600000 : 0), true))}</small></div><div class="vf-hist-r"><span class="nch-pill ${STATUS_TONE[e?.status || c.status] || "muted"}">${esc(e?.label || c.status)}</span><small>${e ? `${e.progress.toLocaleString()} / ${e.target.toLocaleString()}` : ""}</small></div></div>`).join("")}</section>` : "";
  return `<div class="vf-head"><span class="vf-type">${esc(TYPE_LABEL[type])}</span><h3>${esc(ent.name)}<span class="vb-slot" data-vk="${esc(d.key)}"></span></h3></div>
    ${statusCard(ver, type)}
    <section class="vf-sec"><h4>${type === "user" ? "Your invitations" : "Growth"}</h4>${type === "user" ? `<p class="nch-muted sm">People who registered through your invitation link. This uses your existing invitation records; it is never reset.</p>` : ""}${statsHTML(stats, type)}</section>
    <section class="vf-sec">${challengeCard(current, ev, ent, type, reqs)}</section>${list}
    ${type === "user" ? `<section class="vf-sec" id="vfOwned"></section>` : ""}`;
}
function wire(ctx) {
  const { s, type, id, key, ent, current, ev, reqs, paint } = ctx;
  s.el.onclick = async (e) => {
    if (e.target.closest("[data-back]")) return;
    const b = e.target.closest("button"); if (!b) return;
    try {
      if (b.matches("[data-accept]")) { if (!(await confirmBox("Accept this retry?", `The clock starts now. Your progress of ${ev.progress} is kept and you’ll have ${current.durationHours} hours.`, "Accept retry"))) return; b.disabled = true;
        await F.updateDoc(F.doc(db(), "verificationChallenges", current.id), { status: "active", startsAt: F.serverTimestamp(), activatedAt: F.serverTimestamp(), respondedAt: F.serverTimestamp() }); toast("Retry started"); paint(); }
      else if (b.matches("[data-decline]")) { if (!(await confirmBox("Decline this retry?", "Your statistics stay as they are. You can ask the NetChat team for another chance later.", "Decline"))) return; b.disabled = true;
        await F.updateDoc(F.doc(db(), "verificationChallenges", current.id), { status: "retry_declined", respondedAt: F.serverTimestamp() }); toast("Retry declined"); paint(); }
      else if (b.matches("[data-request]")) { b.disabled = true;
        const fresh = await grow().evaluate(current); if (fresh.status !== "completed") { toast("This challenge isn’t complete yet."); return paint(); }
        const rid = `${key}__${current.id}`;
        await F.setDoc(F.doc(db(), "verificationRequests", rid), { entityType: type, entityId: id, entityKey: key, entityName: ent.name, requesterUid: me(), challengeId: current.id, status: "pending", activityReport: { progress: fresh.progress, target: fresh.target, activity: fresh.activity ? { value: fresh.activity.value, min: fresh.activity.min } : null, measuredAt: Date.now() }, note: "", createdAt: F.serverTimestamp() });
        toast("Verification requested. The NetChat team will review it."); paint(); }
    } catch (er) { console.warn(er); toast(er.code === "permission-denied" ? "That action isn’t allowed right now." : "That didn’t work. Please try again."); b.disabled = false; }
  };
  if (type === "user") ownedList(s, paint);
}
async function ownedList(s, paint) {
  const box = $("#vfOwned", s.el); if (!box) return;
  try {
    const refs = await F.getDocs(F.query(F.collection(db(), "user", me(), "channelRefs"), F.where("role", "==", "owner")));
    if (!refs.size) return;
    const rows = (await Promise.all(refs.docs.map(async (d) => { const c = await F.getDoc(F.doc(db(), "channels", d.id)).catch(() => null); return c?.exists() && c.data().deleted !== true ? { id: d.id, name: c.data().name } : null; }))).filter(Boolean);
    if (!rows.length) return;
    box.innerHTML = `<h4>Your channels</h4>${rows.map((r) => `<button type="button" class="nch-row" data-own="${esc(r.id)}" data-name="${esc(r.name)}">${icon("campaign")}<span><b>${esc(r.name)}<span class="vb-slot" data-vk="channel_${esc(r.id)}"></span></b><small>Verification & growth</small></span>${icon("chevron_right")}</button>`).join("")}<p class="nch-muted sm">Groups and communities: open the group’s info or the community page and choose Verification & growth.</p>`;
    decorate(box);
    box.onclick = (e) => { const r = e.target.closest("[data-own]"); if (r) openVerification({ type: "channel", id: r.dataset.own, name: r.dataset.name }); };
  } catch { /* optional section */ }
}
window.netChatOpenVerification = openVerification;
