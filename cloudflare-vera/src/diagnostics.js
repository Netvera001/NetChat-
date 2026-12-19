// Admin-only provider diagnostics. Uses the Worker's own secrets on the server; nothing secret is ever returned.
import { PROVIDERS, isConfigured, callProvider, classifyError, recordOutcomes, redact } from "./providers.js";

const eligible = (id, env, admin) => { const p = PROVIDERS[id]; return isConfigured(id, env) && !admin.disabled.includes(id) && (p.cost !== "paid" || admin.enabledPaid.includes(id)); };
const modelsOf = (id) => { const m = PROVIDERS[id].models, seen = new Map(); for (const [tier, name] of Object.entries(m)) if (!seen.has(name)) seen.set(name, tier); return [...seen].map(([model, tier]) => ({ model, tier })); };
const norm = (s) => String(s).replace(/^models\//, "").replace(/:(fastest|cheapest|preferred)$/, "");

/** Asks each provider's own model-list API (where one exists) whether the configured models are listed for THIS key. */
export async function checkModelLists(env, admin, fetchImpl = fetch) {
  const ids = Object.keys(PROVIDERS).filter((id) => eligible(id, env, admin));
  return Promise.all(ids.map(async (id) => {
    const p = PROVIDERS[id], entry = { id, label: p.label, status: "unknown", note: "", models: modelsOf(id).map((m) => ({ ...m, listed: null })) };
    if (!p.list) { entry.note = "This provider has no model-list API (checked against its documentation only)."; return entry; }
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 10000);
    try {
      const headers = p.list.style === "gemini" ? { "x-goog-api-key": env[p.key] } : (env[p.key] ? { Authorization: "Bearer " + env[p.key] } : {});
      const r = await fetchImpl(p.list.url, { headers, signal: ctl.signal });
      if (!r.ok) { entry.status = "error"; entry.note = redact(`HTTP ${r.status}`, env); return entry; }
      const j = await r.json(), ids2 = new Set();
      for (const m of (p.list.style === "gemini" ? j.models : j.data) || []) { ids2.add(norm(m.name || m.id)); if (m.id) ids2.add(norm(m.id)); for (const a of m.aliases || []) ids2.add(norm(a)); }
      for (const m of entry.models) m.listed = ids2.has(norm(m.model));
      entry.status = entry.models.every((m) => m.listed) ? "listed" : "not_listed";
      if (entry.status === "not_listed") entry.available = [...ids2].filter((x) => !/embed|rerank|whisper|tts|guard|moderat|image|vision-only/i.test(x)).slice(0, 80);
    } catch (e) { entry.status = "error"; entry.note = redact(e?.name === "AbortError" ? "timeout" : e?.message || "error", env); }
    finally { clearTimeout(t); }
    return entry;
  }));
}

/** Sends one tiny real request to every configured model, records the outcome in provider health, returns a summary. */
export async function probeProviders(env, admin, db, fetchImpl = fetch, now = Date.now()) {
  const jobs = [];
  for (const id of Object.keys(PROVIDERS).filter((x) => eligible(x, env, admin))) for (const m of modelsOf(id)) if (m.tier !== "vision") jobs.push({ id, ...m });
  const done = await Promise.all(jobs.map(async (j) => {
    const t0 = Date.now();
    try {
      const r = await callProvider(j.id, env, { tier: j.tier, model: j.model, system: "Reply with the single word OK.", messages: [{ role: "user", content: "ping" }], fetchImpl, timeoutMs: 15000, maxTokens: 600 });
      return { provider: j.id, model: j.model, ok: true, ms: Date.now() - t0, sample: r.text.slice(0, 30) };
    } catch (err) { const cls = classifyError(err); return { provider: j.id, model: j.model, ok: false, ms: Date.now() - t0, status: err.status || 0, category: cls.category, err, cls }; }
  }));
  await recordOutcomes(db, env, { now, successes: done.filter((d) => d.ok), failures: done.filter((d) => !d.ok).map((d) => ({ provider: d.provider, model: d.model, err: d.err, cls: d.cls })), servedBy: null });
  return done.map(({ err, cls, ...rest }) => rest);
}
