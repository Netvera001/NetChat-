import { F, db, esc, toast } from "./admin-core.js";

const tests = {
  giphy: (k) => `https://api.giphy.com/v1/gifs/trending?limit=1&api_key=${encodeURIComponent(k)}`,
  klipy: (k) => `https://api.klipy.com/api/v1/${encodeURIComponent(k)}/gifs/trending?per_page=8&customer_id=admin-test`
};

export async function render(view) {
  const ref = F.doc(db, "appConfig", "gif");
  const cfg = (await F.getDoc(ref)).data() || {};
  const health = (await F.getDoc(F.doc(db, "appConfig", "gifHealth"))).data() || {};
  const card = (n, label) => `<div class="glass gate-card" style="margin:0 0 12px;text-align:left"><h3>${label}</h3>
    <input id="k-${n}" value="${esc(cfg[n] || "")}" placeholder="API key" autocomplete="off" style="width:100%;padding:10px;border-radius:10px">
    <p id="s-${n}">Testing…</p>
    <p style="opacity:.7;font-size:12px">${health[n + "At"] ? `Last user-reported failure: ${esc(health[n + "At"].toDate().toLocaleString())} (${esc(health[n + "Error"] || "")})` : "No failures reported by users."}</p></div>`;
  view.innerHTML = `<h2>GIF providers</h2>${card("giphy", "GIPHY")}${card("klipy", "KLIPY")}
    <label>Users get results from <select id="gifMode"><option value="both">Both, with fallback</option><option value="giphy">GIPHY first</option><option value="klipy">KLIPY first</option></select></label>
    <p><button class="btn primary" id="gifSave">Save</button> <button class="btn ghost" id="gifTest">Test keys</button></p>`;
  const el = (id) => view.querySelector("#" + id);
  el("gifMode").value = cfg.mode || "both";
  const test = () => Object.keys(tests).forEach(async (n) => {
    const key = el("k-" + n).value.trim(), out = el("s-" + n);
    if (!key) { out.textContent = "⚪ No key saved here"; return; }
    out.textContent = "Testing…";
    try { const r = await fetch(tests[n](key)); out.textContent = r.ok ? "🟢 Working" : `🔴 Failing (error ${r.status}${r.status === 429 ? ", rate limit reached" : ""})`; }
    catch { out.textContent = "🔴 Could not connect"; }
  });
  el("gifTest").onclick = test;
  el("gifSave").onclick = async () => {
    try { await F.setDoc(ref, { giphy: el("k-giphy").value.trim(), klipy: el("k-klipy").value.trim(), mode: el("gifMode").value }); toast("GIF settings saved"); test(); }
    catch (e) { console.error(e); toast("Could not save. Check that the new Firestore rules are deployed.", "err"); }
  };
  test();
}
