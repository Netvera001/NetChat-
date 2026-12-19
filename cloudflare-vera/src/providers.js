// Central provider registry + adapters.
// A provider is "available" only if (a) its key/binding exists, (b) an admin has not disabled it,
// and (c) paid providers have been explicitly enabled by an admin. Nothing is called unless it is actually configured.
//
// MODEL IDs below were checked against each provider's official documentation on 2026-12-18 (see PROVIDER-REPAIR-NOTES.md).
// Provider catalogues change often, so every ID can be overridden WITHOUT a redeploy by adding a plain-text variable to
// the Worker named  <PROVIDER>_MODEL_<TIER>  (e.g. GROQ_MODEL_STRONG, MISTRAL_MODEL_FAST, CLOUDFLARE_MODEL_VISION).
// Never put API keys in a variable: keys are Worker *secrets* and are only read from `env` on the server.

export const PROVIDERS = {
  gemini: {
    label: "Google Gemini", kind: "gemini", key: "GEMINI_API_KEY", cost: "free-tier", vision: true, pdf: true,
    models: { fast: "gemini-3.5-flash-lite", strong: "gemini-3.6-flash", code: "gemini-3.6-flash" },
    visionModels: ["gemini-3.5-flash-lite"], visionRank: 0, // both Gemini models read images; Flash-Lite is the quick second attempt for photos
    // Gemini 3.x models "think" before answering; the default (medium) is what made requests time out. Keep thinking short.
    thinking: { fast: "low", strong: "medium", code: "medium" },
    list: { url: "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000", style: "gemini" }
  },
  groq: {
    label: "Groq", kind: "openai", key: "GROQ_API_KEY", cost: "free-tier", base: "https://api.groq.com/openai/v1", vision: false,
    // Groq retired llama-3.1-8b-instant / llama-3.3-70b-versatile (16 Aug 2026); gpt-oss are its public production models.
    models: { fast: "openai/gpt-oss-20b", strong: "openai/gpt-oss-120b", code: "openai/gpt-oss-120b" },
    extra: (tier, model) => (/gpt-oss/.test(model) ? { reasoning_effort: tier === "fast" ? "low" : "medium" } : {}),
    list: { url: "https://api.groq.com/openai/v1/models", style: "openai" }
  },
  cloudflare: {
    label: "Cloudflare Workers AI", kind: "workers", binding: "AI", cost: "free-tier", vision: true, visionRank: 1,
    // Only the "-fast" 70B variant exists any more (plain "-fp8" gives error 5007). Llama 3.1 8B non-fast variants were deprecated 30 May 2026.
    models: { fast: "@cf/meta/llama-3.1-8b-instruct-fast", strong: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", code: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", vision: "@cf/meta/llama-3.2-11b-vision-instruct" },
    maxInputChars: 60000 // the 70B fp8-fast model has a 24k-token context window
  },
  mistral: {
    label: "Mistral AI", kind: "openai", key: "MISTRAL_API_KEY", cost: "free-tier", base: "https://api.mistral.ai/v1", vision: false,
    // mistral-large-latest (403 on your plan), mistral-medium-latest (deprecated) and codestral-latest (retires 31 Dec 2026) are NOT used.
    // mistral-small-latest = Mistral Small 4 (GA, Apache-2.0). If your plan allows more, set MISTRAL_MODEL_STRONG yourself.
    models: { fast: "mistral-small-latest", strong: "mistral-small-latest", code: "mistral-small-latest" },
    list: { url: "https://api.mistral.ai/v1/models", style: "openai" }
  },
  nvidia: {
    label: "NVIDIA NIM", kind: "openai", key: "NVIDIA_API_KEY", cost: "free-tier", base: "https://integrate.api.nvidia.com/v1", vision: false,
    // Llama 3.3 and gpt-oss are both gone from NVIDIA's hosted API (HTTP 410). These two appear in the model list returned for the
    // owner's key (admin "Check model names", 2026-12-19). Not yet live-tested: run "Test providers now" after deploying.
    models: { fast: "nvidia/nemotron-3.5-lightning-30b-a3b", strong: "qwen/qwen4-35b-a3b", code: "qwen/qwen4-35b-a3b" },
    list: { url: "https://integrate.api.nvidia.com/v1/models", style: "openai" }
  },
  sambanova: {
    label: "SambaNova", kind: "openai", key: "SAMBANOVA_API_KEY", cost: "free-tier", base: "https://api.sambanova.ai/v1", vision: false,
    // Meta-Llama-3.3-70B-Instruct (retired 17 Nov 2026) and Meta-Llama-3.1-8B-Instruct are gone. SambaCloud currently serves gpt-oss-120b.
    models: { fast: "gpt-oss-120b", strong: "gpt-oss-120b", code: "gpt-oss-120b" },
    list: { url: "https://api.sambanova.ai/v1/models", style: "openai" }
  },
  huggingface: {
    label: "Hugging Face", kind: "openai", key: "HF_API_KEY", cost: "free-tier", base: "https://router.huggingface.co/v1", vision: false,
    // ":fastest" asks the HF router to pick the quickest provider that serves the model (documented routing policy).
    models: { fast: "openai/gpt-oss-120b:fastest", strong: "openai/gpt-oss-120b:fastest", code: "openai/gpt-oss-120b:fastest" },
    list: { url: "https://router.huggingface.co/v1/models", style: "openai" }
  },
  zai: {
    label: "Z.ai (GLM)", kind: "openai", key: "ZAI_API_KEY", cost: "free-tier", base: "https://api.z.ai/api/paas/v4", vision: false,
    // Free models on Z.ai are the *-flash ones. glm-4.5 (the old "strong") needs a paid balance (error 1113).
    models: { fast: "glm-4.5-flash", strong: "glm-4.7-flash", code: "glm-4.7-flash" },
    list: { url: "https://api.z.ai/api/paas/v4/models", style: "openai" }
  },
  openrouter: {
    label: "OpenRouter (free models)", kind: "openai", key: "OPENROUTER_API_KEY", cost: "free-tier", base: "https://openrouter.ai/api/v1", vision: false,
    // The individual ":free" models come and go weekly (deepseek-r1:free and llama-3.3-70b-instruct:free are gone).
    // "openrouter/free" is OpenRouter's own router: it picks a free model that is currently being served.
    models: { fast: "openrouter/free", strong: "openrouter/free", code: "openrouter/free" },
    list: { url: "https://openrouter.ai/api/v1/models", style: "openai" }
  },
  ollama: {
    label: "Ollama Cloud", kind: "openai", key: "OLLAMA_API_KEY", cost: "free-tier", base: "https://ollama.com/v1", vision: false,
    models: { fast: "gemma4:31b", strong: "gemma4:31b", code: "gemma4:31b" },
    list: { url: "https://ollama.com/v1/models", style: "openai" }
  },
  ovh: {
    label: "OVHcloud AI Endpoints (keyless)", kind: "openai", key: "OVH_AI_ENDPOINTS_ACCESS_TOKEN", keyless: true, cost: "free-tier", base: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1", vision: false,
    // Qwen3-32B no longer exists there; both gpt-oss models are in the model list returned for the owner on 2026-12-19.
    models: { fast: "gpt-oss-20b", strong: "gpt-oss-120b", code: "gpt-oss-120b" },
    list: { url: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/models", style: "openai" }
  },
  llm7: {
    label: "LLM7 (keyless)", kind: "openai", key: "LLM7_API_KEY", keyless: true, cost: "free-tier", base: "https://api.llm7.io/v1", vision: false,
    models: { fast: "default", strong: "default", code: "default" }
  },
  cohere: { label: "Cohere (trial keys are non-commercial)", kind: "openai", key: "COHERE_API_KEY", cost: "paid", base: "https://api.cohere.ai/compatibility/v1", vision: false, models: { fast: "command-r7b-12-2024", strong: "command-a-03-2025", code: "command-a-03-2025" } },
  deepseek: { label: "DeepSeek", kind: "openai", key: "DEEPSEEK_API_KEY", cost: "paid", base: "https://api.deepseek.com/v1", vision: false, models: { fast: "deepseek-chat", strong: "deepseek-reasoner", code: "deepseek-chat" } },
  openai: { label: "OpenAI", kind: "openai", key: "OPENAI_API_KEY", cost: "paid", base: "https://api.openai.com/v1", vision: true, models: { fast: "gpt-4o-mini", strong: "gpt-4o", code: "gpt-4o" } },
  anthropic: { label: "Anthropic (Claude)", kind: "anthropic", key: "ANTHROPIC_API_KEY", cost: "paid", vision: true, pdf: true, models: { fast: "claude-haiku-5-5", strong: "claude-sonnet-5-5", code: "claude-sonnet-5-5" } }
};

// Order = priority. Providers that serve a real, named model come first; OpenRouter's random "free" router is a late resort.
// Fastest reliable first (Groq answers in well under a second); Gemini follows because it also reads photos and PDFs.
export const DEFAULT_ORDER = ["groq", "cloudflare", "gemini", "nvidia", "zai", "openrouter", "ovh", "mistral", "sambanova", "huggingface", "ollama", "llm7", "cohere", "deepseek", "openai", "anthropic"];

export function isConfigured(id, env) {
  const p = PROVIDERS[id]; if (!p) return false;
  if (p.keyless) return true;
  return p.binding ? Boolean(env[p.binding]) : Boolean(env[p.key]);
}

export async function loadAdminState(db) {
  const out = { disabled: [], enabledPaid: [], order: DEFAULT_ORDER, killImage: false, killResearch: false, killAll: false };
  try {
    const row = await db.prepare("SELECT v FROM config WHERE k='providers'").first();
    if (row?.v) {
      const o = JSON.parse(row.v);
      for (const k of Object.keys(out)) if (o[k] !== undefined && k !== "order") out[k] = o[k];
      // A saved "order" is honoured only if staff deliberately set it (orderCustom). Older saves froze the then-default order
      // into D1 every time the panel's Save button was pressed, which would have hidden the corrected default order.
      if (o.orderCustom === true && Array.isArray(o.order)) out.order = [...new Set([...o.order.filter((x) => PROVIDERS[x]), ...DEFAULT_ORDER])];
    }
  } catch { /* defaults */ }
  return out;
}

export function availableProviders(env, admin, need = {}) {
  const order = (admin.order || DEFAULT_ORDER).filter((id) => PROVIDERS[id]);
  return order.filter((id) => {
    const p = PROVIDERS[id];
    if (!isConfigured(id, env) || admin.disabled.includes(id)) return false;
    if (p.cost === "paid" && !admin.enabledPaid.includes(id)) return false; // paid = off until an admin opts in
    if (need.vision && !p.vision) return false;
    if (need.pdf && !p.pdf) return false;
    return true;
  });
}

/** Which model a provider uses for a tier (an admin may override any of them with a Worker variable). */
export function resolveModel(id, env, tier = "fast", { vision = false } = {}) {
  const p = PROVIDERS[id];
  const ov = (t) => env[`${id.toUpperCase()}_MODEL_${t.toUpperCase()}`];
  if (vision) { const v = ov("vision") || p.models.vision; if (v) return v; }
  return ov(tier) || p.models[tier] || ov("fast") || p.models.fast;
}

/* ------------------------------------------------------------------ errors */

export class ProviderError extends Error {
  constructor(msg, status = 0, retryAfter = 0, extra = {}) { super(msg); this.status = status; this.retryAfter = retryAfter; Object.assign(this, extra); }
}

const SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\b(?:sk|gsk|nvapi|hf|xai|csk|rk|pplx)[-_][A-Za-z0-9_-]{10,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g
];
/** Removes anything that looks like a credential (and the Worker's own secret values) from text before it is stored or shown. */
export function redact(text, env = {}) {
  let s = String(text ?? "");
  const secrets = [...Object.values(PROVIDERS).map((p) => p.key), "BRAVE_API_KEY", "JINA_API_KEY", "OVH_AI_ENDPOINTS_ACCESS_TOKEN"];
  for (const name of secrets) { const v = name && env[name]; if (typeof v === "string" && v.length >= 8) s = s.split(v).join("[redacted]"); }
  s = s.replace(/([?&](?:key|api_key|apikey|token|access_token)=)[^&\s"']+/gi, "$1[redacted]");
  for (const re of SECRET_PATTERNS) s = s.replace(re, "[redacted]");
  return s;
}

const MIN = 60000, HOUR = 3600000;
/** Turns a failure into a category, a cooldown and a scope.  scope "model" = only that model is benched; "provider" = every model of the provider. */
export function classifyError(err) {
  const st = Number(err?.status) || 0, msg = String(err?.message || "");
  const done = (category, scope, cooldownMs, retryable = false, extra = {}) => ({ category, scope, cooldownMs, retryable, ...extra });
  if (err?.cancelled) return done("cancelled", "none", 0, false, { silent: true });
  if (err?.category === "blocked") return done("blocked", "none", 0);
  if (err?.category === "empty") return done("empty", "model", 2 * MIN);
  if (st === 410 || st === 404 || /\b5007\b|no such model|no endpoints found|no longer (available|supported)|decommission|has been (deprecated|retired|removed)|model .{0,60}(does not exist|not found|not supported)/i.test(msg)) return done("model_gone", "model", 24 * HOUR);
  if (st === 401 || /api[_ ]?key (not valid|is invalid|invalid)|invalid api key|incorrect api key|unauthori[sz]ed|authentication/i.test(msg)) return done("auth", "provider", 30 * MIN);
  if (st === 402 || /insufficient (balance|credit|funds)|\b1113\b|payment required|out of credits|billing/i.test(msg)) return done("billing", "provider", HOUR);
  if (st === 403 || /not permitted|permission denied|forbidden|not allowed|access denied/i.test(msg)) return done("forbidden", "model", 6 * HOUR);
  if (st === 429 || /rate.?limit|quota|exhaust|too many requests/i.test(msg)) {
    const daily = /daily|per day|quota/i.test(msg);
    return done("rate_limit", "provider", Math.max(60, err?.retryAfter || 0, daily ? 3600 : 0) * 1000);
  }
  if (st === 408 || /timeout|timed out/i.test(msg)) return done("timeout", "provider", MIN);
  if (st === 400 || st === 422) return done("bad_request", "model", 10 * MIN);
  if (st === 502 || st === 503 || st === 504 || st === 529) return done("server_error", "provider", 45000, true);
  if (st >= 500) return done("server_error", "provider", 45000);
  if (st === 0) return done("network", "provider", 30000, true);
  return done("error", "provider", MIN);
}
/** Failures that heal on their own. A "cooling down" provider with one of these is still tried as a last resort. */
export const TRANSIENT = new Set(["rate_limit", "timeout", "server_error", "network", "empty", "error"]);

/* ------------------------------------------------------------------ calling providers */

async function withTimeout(fn, ms, outer) {
  const ctl = new AbortController(); let timedOut = false;
  const t = setTimeout(() => { timedOut = true; ctl.abort(); }, ms);
  const onAbort = () => ctl.abort();
  if (outer) { if (outer.aborted) ctl.abort(); else outer.addEventListener("abort", onAbort, { once: true }); }
  const aborted = new Promise((_, rej) => ctl.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true }));
  aborted.catch(() => {});
  try { return await Promise.race([fn(ctl.signal), aborted]); }
  catch (e) {
    if (e?.name === "AbortError" || ctl.signal.aborted) {
      if (timedOut) throw new ProviderError(`timeout after ${ms}ms`, 408, 0);
      throw new ProviderError("cancelled", 0, 0, { cancelled: true });
    }
    throw e;
  } finally { clearTimeout(t); outer?.removeEventListener?.("abort", onAbort); }
}

function fitMessages(p, system, messages) {
  const max = p.maxInputChars; if (!max) return messages;
  const len = (m) => String(m.content ?? "").length;
  const out = messages.slice(); let total = String(system || "").length + out.reduce((n, m) => n + len(m), 0);
  while (out.length > 1 && total > max) { total -= len(out.shift()); while (out.length > 1 && out[0].role !== "user") total -= len(out.shift()); }
  if (total > max && out.length) { const keep = Math.max(2000, max - String(system || "").length); out[out.length - 1] = { ...out[out.length - 1], content: String(out[out.length - 1].content).slice(0, keep) }; }
  return out;
}

const textOf = (c) => Array.isArray(c) ? c.map((x) => (typeof x === "string" ? x : /think|reason/i.test(x?.type || "") ? "" : x?.text || "")).join("") : String(c ?? "");
const stripThink = (s) => String(s || "").replace(/<think>[\s\S]*?<\/think>/gi, "").trim();

/** messages: [{role:'user'|'assistant', content:string}] ; attachment: {mimeType,data(base64)} (user's last turn)
 *  Returns {text, provider, model}. Throws ProviderError (never leaks keys: messages are redacted). */
export async function callProvider(id, env, { tier = "fast", model: forced, system, messages, attachment, fetchImpl = fetch, timeoutMs = 15000, signal, maxTokens } = {}) {
  const p = PROVIDERS[id];
  if (!p) throw new ProviderError(`unknown provider ${id}`, 0, 0, { provider: id });
  const isImg = !!attachment && /^image\//.test(attachment.mimeType || "");
  const model = forced || resolveModel(id, env, tier, { vision: isImg });
  const msgsIn = fitMessages(p, system, messages);
  const mk = (msg, status = 0, retryAfter = 0, extra = {}) => new ProviderError(redact(msg, env), status, retryAfter, { provider: id, model, ...extra });
  const bad = async (r) => { const t = (await r.text().catch(() => "")).slice(0, 300); throw mk(`${id} HTTP ${r.status}: ${t}`, r.status, Number(r.headers.get("retry-after")) || 0); };
  const empty = (why) => mk(`${id} empty response${why ? " (" + why + ")" : ""}`, 0, 0, { category: "empty" });
  const budget = maxTokens ?? p.maxTokens ?? 3072; // reasoning models spend part of this on thinking

  try {
    if (p.kind === "openai") {
      const msgs = [{ role: "system", content: system }, ...msgsIn.map((m) => ({ ...m }))];
      if (isImg && p.vision) { const last = msgs[msgs.length - 1]; last.content = [{ type: "text", text: last.content }, { type: "image_url", image_url: { url: `data:${attachment.mimeType};base64,${attachment.data}` } }]; }
      const extras = p.extra ? p.extra(tier, model) : {};
      const send = (withExtras) => withTimeout(async (sig) => {
        const r = await fetchImpl(p.base + "/chat/completions", { method: "POST", signal: sig, headers: { "Content-Type": "application/json", ...(env[p.key] ? { Authorization: "Bearer " + env[p.key] } : {}) }, body: JSON.stringify({ model, messages: msgs, temperature: 0.5, max_tokens: budget, ...(withExtras ? extras : {}) }) });
        if (!r.ok) await bad(r);
        return r.json();
      }, timeoutMs, signal);
      let j;
      try { j = await send(true); } catch (e) { if (e.status === 400 && Object.keys(extras).length) j = await send(false); else throw e; }
      const ch = j.choices?.[0];
      const text = stripThink(textOf(ch?.message?.content));
      if (!text) throw empty(ch?.finish_reason);
      return { text, provider: id, model };
    }
    if (p.kind === "gemini") {
      const contents = msgsIn.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
      if (attachment) contents[contents.length - 1].parts.unshift({ inlineData: { mimeType: attachment.mimeType, data: attachment.data } });
      const level = p.thinking?.[tier] || p.thinking?.fast;
      const send = (withThinking) => withTimeout(async (sig) => {
        // Gemini 3.x: Google recommends NOT sending temperature/top_p/top_k, and thinking tokens count toward maxOutputTokens.
        const generationConfig = { maxOutputTokens: Math.max(budget, 4096), ...(withThinking && level ? { thinkingConfig: { thinkingLevel: level } } : {}) };
        const r = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { method: "POST", signal: sig, headers: { "Content-Type": "application/json", "x-goog-api-key": env[p.key] }, body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig }) });
        if (!r.ok) await bad(r);
        return r.json();
      }, timeoutMs, signal);
      let j;
      try { j = await send(true); } catch (e) { if (e.status === 400 && /thinking/i.test(e.message) && level) j = await send(false); else throw e; }
      const cand = j.candidates?.[0];
      const text = (cand?.content?.parts || []).filter((x) => !x.thought).map((x) => x.text || "").join("").trim();
      if (!text) {
        const why = j.promptFeedback?.blockReason || cand?.finishReason;
        if (j.promptFeedback?.blockReason || /SAFETY|PROHIBITED|BLOCK|RECITATION/i.test(cand?.finishReason || "")) throw mk(`${id} response blocked (${why})`, 0, 0, { category: "blocked" });
        throw empty(why);
      }
      return { text, provider: id, model };
    }
    if (p.kind === "anthropic") {
      const msgs = msgsIn.map((m) => ({ role: m.role, content: m.content }));
      if (isImg || attachment?.mimeType === "application/pdf") msgs[msgs.length - 1].content = [{ type: isImg ? "image" : "document", source: { type: "base64", media_type: attachment.mimeType, data: attachment.data } }, { type: "text", text: messages[messages.length - 1].content }];
      const j = await withTimeout(async (sig) => {
        const r = await fetchImpl("https://api.anthropic.com/v1/messages", { method: "POST", signal: sig, headers: { "Content-Type": "application/json", "x-api-key": env[p.key], "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model, max_tokens: budget, system, messages: msgs }) });
        if (!r.ok) await bad(r);
        return r.json();
      }, timeoutMs, signal);
      const text = (j.content || []).map((x) => x.text || "").join("").trim();
      if (!text) throw empty(j.stop_reason);
      return { text, provider: id, model };
    }
    if (p.kind === "workers") {
      const msgs = [{ role: "system", content: system }, ...msgsIn];
      const input = isImg ? { messages: msgs, image: `data:${attachment.mimeType};base64,${attachment.data}`, max_tokens: 1536 } : { messages: msgs, max_tokens: 1536 };
      const run = async () => {
        try { return await env.AI.run(model, input); }
        catch (e) {
          // Some Meta models ask for a one-time licence acceptance (error 5016). Accept once, then retry.
          if (/5016|agree/i.test(String(e?.message)) && /llama-3\.2|llama-guard/i.test(model)) { await env.AI.run(model, { prompt: "agree" }); return env.AI.run(model, input); }
          throw e;
        }
      };
      const out = await withTimeout(() => run(), timeoutMs, signal);
      const text = stripThink(textOf(out?.response ?? out?.choices?.[0]?.message?.content ?? ""));
      if (!text) throw empty();
      return { text, provider: id, model };
    }
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw mk(`${id} ${e?.message || "error"}`, Number(e?.status) || 0, 0);
  }
  throw mk("unknown provider kind", 0, 0);
}

/* ------------------------------------------------------------------ health & cooldowns */

/** Map of id -> {until, cat} for everything currently cooling down. Ids are "provider" or "provider|model". */
export async function loadCooldowns(db, now) {
  const m = {};
  try {
    for (const r of (await db.prepare("SELECT id, cooldown_until, last_error FROM provider_state WHERE cooldown_until > ?").bind(now).all()).results || []) {
      m[r.id] = { until: r.cooldown_until, cat: /^\[(\w+)\]/.exec(r.last_error || "")?.[1] || "error" };
    }
  } catch { /* none */ }
  return m;
}

const UPSERT_OK = "INSERT INTO provider_state (id,cooldown_until,ok,fail,last_error,updated_at) VALUES (?,0,1,0,NULL,?) ON CONFLICT(id) DO UPDATE SET cooldown_until=0, ok=ok+1, last_error=NULL, updated_at=excluded.updated_at";
const UPSERT_FAIL_COOL = "INSERT INTO provider_state (id,cooldown_until,ok,fail,last_error,updated_at) VALUES (?,?,0,1,?,?) ON CONFLICT(id) DO UPDATE SET cooldown_until=excluded.cooldown_until, fail=fail+1, last_error=excluded.last_error, updated_at=excluded.updated_at";
const UPSERT_FAIL_KEEP = "INSERT INTO provider_state (id,cooldown_until,ok,fail,last_error,updated_at) VALUES (?,0,0,1,?,?) ON CONFLICT(id) DO UPDATE SET fail=fail+1, last_error=excluded.last_error, updated_at=excluded.updated_at";

async function runBatch(db, stmts) {
  if (!stmts.length) return;
  try {
    if (typeof db.batch === "function") await db.batch(stmts);
    else for (const s of stmts) await s.run();
  } catch (e) { console.error("vera health write failed", e?.message || e); }
}

/**
 * Writes provider health in ONE batch (D1's free plan allows 50 queries per request, so we keep this small).
 *  successes: [{provider, model}]   failures: [{provider, model, cls, err}]   servedBy: {provider, model} | null
 * Provider rows (id = "gemini") hold the provider-wide counters + provider-wide cooldowns.
 * Model rows (id = "gemini|gemini-3.6-flash") hold per-model cooldowns, so one retired model does not bench a provider.
 * The existing tables/columns are used as they are: nothing needs to be migrated.
 */
export async function recordOutcomes(db, env, { now, successes = [], failures = [], servedBy = null }) {
  const stmts = [], seenOk = new Set();
  for (const s of successes) {
    if (!seenOk.has(s.provider)) { seenOk.add(s.provider); stmts.push(db.prepare(UPSERT_OK).bind(s.provider, now)); }
    stmts.push(db.prepare(UPSERT_OK).bind(`${s.provider}|${s.model}`, now));
  }
  const failedProviders = new Set();
  for (const f of failures) {
    const { cls } = f, st = f.err?.status || 0;
    if (cls.silent) continue;
    const detail = redact(String(f.err?.message || "").replace(/\s+/g, " "), env).slice(0, 220);
    const last = `[${cls.category}] ${f.model} ${st ? "HTTP " + st + " " : ""}${detail}`.slice(0, 300);
    const until = now + cls.cooldownMs;
    // provider row
    if (!failedProviders.has(f.provider)) {
      failedProviders.add(f.provider);
      stmts.push(cls.scope === "provider" && cls.cooldownMs ? db.prepare(UPSERT_FAIL_COOL).bind(f.provider, until, last, now) : db.prepare(UPSERT_FAIL_KEEP).bind(f.provider, last, now));
    } else if (cls.scope === "provider" && cls.cooldownMs) stmts.push(db.prepare(UPSERT_FAIL_COOL).bind(f.provider, until, last, now));
    // model row
    if (cls.scope === "model" && cls.cooldownMs) stmts.push(db.prepare(UPSERT_FAIL_COOL).bind(`${f.provider}|${f.model}`, until, last, now));
    else stmts.push(db.prepare(UPSERT_FAIL_KEEP).bind(`${f.provider}|${f.model}`, last, now));
    if (cls.category !== "blocked") {
      const fb = servedBy ? `answered by ${servedBy.provider}/${servedBy.model}` : "no fallback succeeded";
      stmts.push(db.prepare("INSERT INTO errors (at,provider,kind,message) VALUES (?,?,?,?)").bind(now, f.provider, cls.category, `${f.model} | ${st ? "HTTP " + st : "no HTTP status"} | ${cls.category} | ${detail} | ${fb}`.slice(0, 480)));
    }
  }
  if (failures.length && Math.random() < 0.05) stmts.push(db.prepare("DELETE FROM errors WHERE at < ?").bind(now - 14 * 86400000));
  await runBatch(db, stmts);
}
