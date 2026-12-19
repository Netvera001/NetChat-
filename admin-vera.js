/* NetChat Administration — Vera AI control panel.
 * Moved here from the Vera app (staff no longer see it there). Talks to the Vera Cloudflare Worker with the administrator's own
 * Firebase ID token; the Worker re-checks the staff role on every call (hiding this page is not the security).
 * API keys are never shown or entered here: they live as Cloudflare Worker secrets. */
import { auth, can, $, $$, esc, icon, fmtDate, toast, loading, errState, friendlyError, pill, empty } from "./admin-core.js";

const apiBase = () => { const u = String(window.NETCHAT_VERA_API_URL || "").trim().replace(/\/+$/, ""); return !u || /PASTE_YOUR|netlify/i.test(u) ? "" : u; };
const FEATURES = { chat: "Everyday chat", reasoning: "Complex questions", research: "Deep research", document: "Files & images", code: "Code help", image: "Image creation", video: "Video", voice: "Voice typing" };
async function call(path, body) {
  if (!apiBase()) throw new Error("Vera's server address isn't set (vera-config.js).");
  const u = auth.currentUser; if (!u) throw new Error("Please sign in again.");
  const r = await fetch(apiBase() + path, { method: body ? "POST" : "GET", headers: { "Content-Type": "application/json", Authorization: "Bearer " + await u.getIdToken() }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(r.status === 403 ? "Your account doesn't have Vera staff access on the server." : j.error || `Request failed (${r.status})`);
  return j;
}
const css = `.vadm .row{display:flex;align-items:center;gap:12px;padding:12px 14px;border-bottom:1px solid var(--line)}.vadm .row:last-child{border-bottom:0}
.vadm .grow small{display:block;color:var(--mute);font-size:.8rem;margin-top:2px;word-break:break-word}.vadm .grow small.bad{color:var(--bad)}
.vadm .sw{position:relative;width:46px;height:26px;flex:none}.vadm .sw input{position:absolute;inset:0;opacity:0;margin:0;width:100%;height:100%;cursor:pointer;z-index:1}.vadm .sw i{position:absolute;inset:0;border-radius:99px;background:rgba(255,255,255,.14);transition:.2s}.vadm .sw i::after{content:"";position:absolute;top:3px;left:3px;width:20px;height:20px;border-radius:50%;background:#fff;transition:.2s}.vadm .sw input:checked+i{background:linear-gradient(135deg,var(--cyan),var(--violet))}.vadm .sw input:checked+i::after{transform:translateX(20px)}.vadm .sw input:disabled+i{opacity:.4}
.vadm .lims{display:grid;grid-template-columns:1fr 90px 90px;gap:8px 10px;padding:12px 14px;align-items:center}.vadm .lims .h{color:var(--mute);font-size:.78rem}.vadm input[type=number]{width:100%;background:rgba(255,255,255,.06);border:1px solid var(--line);color:var(--ink);border-radius:10px;padding:8px;font:inherit}
.vadm .res{padding:6px 14px 14px}.vadm .res div{display:flex;gap:8px;flex-wrap:wrap;padding:6px 0;border-bottom:1px dashed var(--line);font-size:.88rem}.vadm .ok{color:var(--ok)}
.vadm section{margin-bottom:16px}.vadm section>h3{padding:14px 14px 0}.vadm .tools{display:flex;gap:10px;flex-wrap:wrap;padding:12px 14px}.vadm .tip{padding:0 14px 12px}`;

export async function render(el) {
  if (!can("settings")) { el.innerHTML = empty("lock", "No access", "Vera's control panel is available to owners and administrators."); return; }
  if (!$("#admVeraCss")) { const s = document.createElement("style"); s.id = "admVeraCss"; s.textContent = css; document.head.appendChild(s); }
  el.innerHTML = loading("Loading Vera…");
  let s;
  try { s = await call("/v1/admin/state"); } catch (e) { el.innerHTML = errState(e.message || friendlyError(e, "load Vera")); const b = $("[data-retry]", el); if (b) b.onclick = () => render(el); return; }
  const prov = s.providers.map((x) => `<div class="row"><div class="grow"><b>${esc(x.label)}</b>
      <small>${x.cost === "paid" ? "Paid — off unless you enable it" : "Free tier"} · ${x.keyless ? "no key needed" : x.configured ? "key set" : "no key"}${x.cooldownUntil ? " · resting until " + esc(new Date(x.cooldownUntil).toLocaleTimeString()) : ""} · ok ${x.ok} / failed ${x.fail}</small>
      ${x.lastError ? `<small class="bad">${esc(x.lastError)}</small>` : ""}
      ${(x.models || []).filter((m) => m.cooldownUntil).map((m) => `<small class="bad">${esc(m.model)} benched until ${esc(new Date(m.cooldownUntil).toLocaleString())}</small>`).join("")}</div>
      <label class="sw"><input type="checkbox" data-prov="${esc(x.id)}" data-paid="${x.cost === "paid"}" ${x.enabled ? "checked" : ""} ${!x.configured && !x.keyless ? "disabled" : ""} aria-label="Use ${esc(x.label)}"><i></i></label></div>`).join("");
  const lim = Object.keys(FEATURES).map((f) => `<span>${FEATURES[f]}</span><input type="number" min="0" data-lim="${f}" data-k="day" value="${s.limits[f].day}" aria-label="${FEATURES[f]} per day"><input type="number" min="0" data-lim="${f}" data-k="month" value="${s.limits[f].month}" aria-label="${FEATURES[f]} per month">`).join("");
  const flag = (id, label, on) => `<div class="row"><div class="grow"><b>${label}</b></div><label class="sw"><input type="checkbox" id="${id}" ${on ? "checked" : ""}><i></i></label></div>`;
  el.innerHTML = `<div class="vadm">
    <p class="hint">Vera's AI providers, daily limits and safety switches. Provider API keys are Cloudflare Worker secrets — add or change them in the Cloudflare dashboard (Worker → Settings → Variables and Secrets). They never appear here.</p>
    <section class="glass"><h3>${icon("hub")} Providers <small>in the order Vera tries them</small></h3>${prov}</section>
    <section class="glass"><h3>${icon("health_and_safety")} Provider tests</h3><p class="hint tip">Sends a tiny real request to each configured model (uses no user allowance) and updates provider health.</p>
      <div class="tools"><button class="btn primary" id="vTest" type="button">${icon("bolt")}<span>Test providers now</span></button><button class="btn" id="vModels" type="button">${icon("fact_check")}<span>Check model names</span></button></div><div class="res" id="vOut"></div></section>
    <section class="glass"><h3>${icon("toggle_on")} Safety switches</h3>${flag("vAll", "Pause Vera for everyone", s.flags.killAll)}${flag("vImg", "Turn off image creation", s.flags.killImage)}${flag("vRes", "Turn off deep research", s.flags.killResearch)}</section>
    <section class="glass"><h3>${icon("speed")} Per-user limits</h3><div class="lims"><span class="h">Feature</span><span class="h">Per day</span><span class="h">Per month</span>${lim}
      <span>Max file size (MB)</span><input type="number" min="1" max="20" id="vMB" value="${s.limits.upload_mb}"><span></span><span>Requests per minute</span><input type="number" min="1" max="120" id="vRPM" value="${s.limits.per_minute}"><span></span></div>
      <div class="tools"><button class="btn primary" id="vSave" type="button">${icon("save")}<span>Save changes</span></button><span id="vMsg" class="mute"></span></div></section>
    <section class="glass"><h3>${icon("error")} Recent errors</h3>${s.errors.length ? s.errors.map((e) => `<div class="row"><div class="grow"><b>${esc(e.provider || "")}</b> ${e.kind ? pill(e.kind, "warn") : ""}<small>${esc(e.message)}</small><small>${esc(fmtDate(e.at))}</small></div></div>`).join("") : `<p class="hint tip">None.</p>`}</section>
    <section class="glass"><h3>${icon("menu_book")} Knowledge base</h3><p class="hint tip">${esc(s.kb.entries)} entries · built ${esc(s.kb.built)}. Rebuild with <code>node tools/build-kb.mjs</code> and redeploy.</p></section></div>`;
  const run = (mode) => async (ev) => {
    const out = $("#vOut", el), b = ev.currentTarget; b.disabled = true; out.innerHTML = `<p class="mute">Testing… this can take up to 20 seconds.</p>`;
    try {
      const r = await call("/v1/admin/test", { mode });
      out.innerHTML = r.results.map((x) => mode === "probe"
        ? `<div><b>${esc(x.provider)}</b><span>${esc(x.model)}</span>${x.ok ? `<span class="ok">✓ ${x.ms} ms</span>` : `<span class="bad">✗ ${esc(x.category)}${x.status ? " HTTP " + x.status : ""}</span>`}</div>`
        : `<div><b>${esc(x.label)}</b><span class="${x.status === "listed" ? "ok" : x.status === "not_listed" ? "bad" : "mute"}">${esc(x.status)}</span>${x.note ? `<span class="mute">${esc(x.note)}</span>` : ""}${x.models.map((m) => `<span class="mute">${esc(m.model)}: ${m.listed === null ? "not checkable" : m.listed ? "listed" : "NOT listed"}</span>`).join("")}${x.available ? `<span class="mute block">Available: ${esc(x.available.join(", "))}</span>` : ""}</div>`).join("");
    } catch (e) { out.innerHTML = `<p class="bad">${esc(e.message)}</p>`; } finally { b.disabled = false; }
  };
  $("#vTest", el).onclick = run("probe"); $("#vModels", el).onclick = run("models");
  $("#vSave", el).onclick = async () => {
    const limits = {}; $$("[data-lim]", el).forEach((i) => { (limits[i.dataset.lim] ||= {})[i.dataset.k] = Number(i.value); }); limits.upload_mb = Number($("#vMB", el).value); limits.per_minute = Number($("#vRPM", el).value);
    const disabled = $$("[data-prov]", el).filter((i) => !i.checked && !i.disabled).map((i) => i.dataset.prov), enabledPaid = $$("[data-prov][data-paid='true']", el).filter((i) => i.checked).map((i) => i.dataset.prov);
    try { await call("/v1/admin/config", { limits, providers: { disabled, enabledPaid, killAll: $("#vAll", el).checked, killImage: $("#vImg", el).checked, killResearch: $("#vRes", el).checked } }); $("#vMsg", el).textContent = "Saved."; toast("Vera settings saved"); }
    catch (e) { $("#vMsg", el).textContent = e.message; toast(e.message, "err"); }
  };
}
