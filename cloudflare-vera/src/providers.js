// Central provider registry. A provider is "available" only if (a) its key/binding exists, (b) an admin has not disabled it,
// and (c) paid providers have been explicitly enabled by an admin. Nothing is called unless it is actually configured.
export const PROVIDERS = {
  gemini:     { label: "Google Gemini",       kind: "gemini",  key: "GEMINI_API_KEY",     cost: "free-tier", vision: true, pdf: true, models: { fast: "gemini-3.5-flash-lite", strong: "gemini-3.5-flash-lite", code: "gemini-3.5-flash-lite" } },
  groq:       { label: "Groq",                kind: "openai",  key: "GROQ_API_KEY",       cost: "free-tier", base: "https://api.groq.com/openai/v1", vision: false, models: { fast: "llama-3.1-8b-instant", strong: "llama-3.3-70b-versatile", code: "llama-3.3-70b-versatile" } },
  cloudflare: { label: "Cloudflare Workers AI", kind: "workers", binding: "AI",            cost: "free-tier", vision: true,  models: { fast: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", strong: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", code: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", vision: "@cf/meta/llama-3.2-11b-vision-instruct" } },
  openrouter: { label: "OpenRouter (free models)", kind: "openai", key: "OPENROUTER_API_KEY", cost: "free-tier", base: "https://openrouter.ai/api/v1", vision: false, models: { fast: "meta-llama/llama-3.3-70b-instruct:free", strong: "deepseek/deepseek-r1:free", code: "meta-llama/llama-3.3-70b-instruct:free" } },
  mistral:    { label: "Mistral AI",          kind: "openai",  key: "MISTRAL_API_KEY",    cost: "free-tier", base: "https://api.mistral.ai/v1", vision: false, models: { fast: "mistral-small-latest", strong: "mistral-large-latest", code: "codestral-latest" } },
  nvidia:     { label: "NVIDIA NIM",          kind: "openai",  key: "NVIDIA_API_KEY",     cost: "free-tier", base: "https://integrate.api.nvidia.com/v1", vision: false, models: { fast: "meta/llama-3.1-8b-instruct", strong: "meta/llama-3.3-70b-instruct", code: "meta/llama-3.3-70b-instruct" } },
  sambanova:  { label: "SambaNova",           kind: "openai",  key: "SAMBANOVA_API_KEY",  cost: "free-tier", base: "https://api.sambanova.ai/v1", vision: false, models: { fast: "Meta-Llama-3.1-8B-Instruct", strong: "Meta-Llama-3.3-70B-Instruct", code: "Meta-Llama-3.3-70B-Instruct" } },
  huggingface:{ label: "Hugging Face",        kind: "openai",  key: "HF_API_KEY",         cost: "free-tier", base: "https://router.huggingface.co/v1", vision: false, models: { fast: "meta-llama/Llama-3.1-8B-Instruct", strong: "meta-llama/Llama-3.3-70B-Instruct", code: "Qwen/Qwen2.5-Coder-32B-Instruct" } },
  zai:        { label: "Z.ai (GLM)",          kind: "openai",  key: "ZAI_API_KEY",        cost: "free-tier", base: "https://api.z.ai/api/paas/v4", vision: false, models: { fast: "glm-4.5-flash", strong: "glm-4.5-flash", code: "glm-4.5-flash" } },
  ollama:     { label: "Ollama Cloud",        kind: "openai",  key: "OLLAMA_API_KEY",     cost: "free-tier", base: "https://ollama.com/v1", vision: false, models: { fast: "gemma4:31b", strong: "gemma4:31b", code: "gemma4:31b" } },
  ovh:        { label: "OVHcloud AI Endpoints (keyless)", kind: "openai", key: "OVH_AI_ENDPOINTS_ACCESS_TOKEN", keyless: true, cost: "free-tier", base: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1", vision: false, models: { fast: "Qwen3-32B", strong: "Qwen3-32B", code: "Qwen3-32B" } },
  llm7:       { label: "LLM7 (keyless)",      kind: "openai",  key: "LLM7_API_KEY",       keyless: true, cost: "free-tier", base: "https://api.llm7.io/v1", vision: false, models: { fast: "default", strong: "default", code: "default" } },
  cohere:     { label: "Cohere (trial keys are non-commercial)", kind: "openai", key: "COHERE_API_KEY", cost: "paid", base: "https://api.cohere.ai/compatibility/v1", vision: false, models: { fast: "command-r7b-12-2024", strong: "command-a-03-2025", code: "command-a-03-2025" } },
  deepseek:   { label: "DeepSeek",            kind: "openai",  key: "DEEPSEEK_API_KEY",   cost: "paid", base: "https://api.deepseek.com/v1", vision: false, models: { fast: "deepseek-chat", strong: "deepseek-reasoner", code: "deepseek-chat" } },
  openai:     { label: "OpenAI",              kind: "openai",  key: "OPENAI_API_KEY",     cost: "paid", base: "https://api.openai.com/v1", vision: true, models: { fast: "gpt-4o-mini", strong: "gpt-4o", code: "gpt-4o" } },
  anthropic:  { label: "Anthropic (Claude)",  kind: "anthropic", key: "ANTHROPIC_API_KEY", cost: "paid", vision: true, pdf: true, models: { fast: "claude-haiku-4-5", strong: "claude-sonnet-4-5", code: "claude-sonnet-4-5" } }
};
export const DEFAULT_ORDER = ["gemini", "groq", "cloudflare", "openrouter", "mistral", "nvidia", "sambanova", "huggingface", "zai", "ollama", "ovh", "llm7", "cohere", "deepseek", "openai", "anthropic"];

export function isConfigured(id, env) {
  const p = PROVIDERS[id]; if (!p) return false;
  if (p.keyless) return true;
  return p.binding ? Boolean(env[p.binding]) : Boolean(env[p.key]);
}
export async function loadAdminState(db) {
  const out = { disabled: [], enabledPaid: [], order: DEFAULT_ORDER, killImage: false, killResearch: false, killAll: false };
  try {
    const row = await db.prepare("SELECT v FROM config WHERE k='providers'").first();
    if (row?.v) { const o = JSON.parse(row.v); for (const k of Object.keys(out)) if (o[k] !== undefined) out[k] = o[k]; }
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
export async function loadCooldowns(db, now) {
  const m = {};
  try { for (const r of (await db.prepare("SELECT id, cooldown_until FROM provider_state WHERE cooldown_until > ?").bind(now).all()).results || []) m[r.id] = r.cooldown_until; } catch {}
  return m;
}
export async function recordResult(db, id, ok, err, now, cooldownMs = 0) {
  try {
    await db.prepare(
      "INSERT INTO provider_state (id,cooldown_until,ok,fail,last_error,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET cooldown_until=excluded.cooldown_until, ok=ok+?, fail=fail+?, last_error=excluded.last_error, updated_at=excluded.updated_at"
    ).bind(id, ok ? 0 : now + cooldownMs, ok ? 1 : 0, ok ? 0 : 1, ok ? null : String(err).slice(0, 300), now, ok ? 1 : 0, ok ? 0 : 1).run();
    if (!ok) await db.prepare("INSERT INTO errors (at,provider,kind,message) VALUES (?,?,?,?)").bind(now, id, "provider", String(err).slice(0, 300)).run();
  } catch {}
}

class ProviderError extends Error { constructor(msg, status, retryAfter) { super(msg); this.status = status; this.retryAfter = retryAfter; } }
export { ProviderError };

const withTimeout = async (fn, ms) => { const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms); try { return await fn(ctl.signal); } finally { clearTimeout(t); } };

/** messages: [{role:'user'|'assistant', content:string}] ; attachment: {mimeType,data(base64)} (user's last turn) */
export async function callProvider(id, env, { tier = "fast", system, messages, attachment, fetchImpl = fetch, timeoutMs = 25000 }) {
  const p = PROVIDERS[id];
  const ov = (t) => env[`${id.toUpperCase()}_MODEL_${t.toUpperCase()}`];
  const model = (attachment && (ov("vision") || p.models.vision)) ? (ov("vision") || p.models.vision) : (ov(tier) || p.models[tier] || ov("fast") || p.models.fast);
  const isImg = attachment && /^image\//.test(attachment.mimeType || "");
  const bad = async (r) => { const t = (await r.text().catch(() => "")).slice(0, 300); throw new ProviderError(`${id} HTTP ${r.status}: ${t}`, r.status, Number(r.headers.get("retry-after")) || 0); };
  try {
    if (p.kind === "openai") {
      const msgs = [{ role: "system", content: system }, ...messages.map((m) => ({ ...m }))];
      if (isImg && p.vision) { const last = msgs[msgs.length - 1]; last.content = [{ type: "text", text: last.content }, { type: "image_url", image_url: { url: `data:${attachment.mimeType};base64,${attachment.data}` } }]; }
      const r = await withTimeout((signal) => fetchImpl(p.base + "/chat/completions", { method: "POST", signal, headers: { "Content-Type": "application/json", ...(env[p.key] ? { Authorization: "Bearer " + env[p.key] } : {}) }, body: JSON.stringify({ model, messages: msgs, temperature: 0.5, max_tokens: 2048 }) }), timeoutMs);
      if (!r.ok) await bad(r);
      const raw = (await r.json()).choices?.[0]?.message?.content || "";
      return { text: raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim(), provider: id, model };
    }
    if (p.kind === "gemini") {
      const contents = messages.map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: m.content }] }));
      if (attachment) contents[contents.length - 1].parts.unshift({ inlineData: { mimeType: attachment.mimeType, data: attachment.data } });
      const r = await withTimeout((signal) => fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, { method: "POST", signal, headers: { "Content-Type": "application/json", "x-goog-api-key": env[p.key] }, body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: { temperature: 0.5, maxOutputTokens: 2048 } }) }), timeoutMs);
      if (!r.ok) await bad(r);
      const j = await r.json();
      return { text: (j.candidates?.[0]?.content?.parts || []).map((x) => x.text || "").join(""), provider: id, model };
    }
    if (p.kind === "anthropic") {
      const msgs = messages.map((m) => ({ role: m.role, content: m.content }));
      if (isImg || attachment?.mimeType === "application/pdf") msgs[msgs.length - 1].content = [{ type: isImg ? "image" : "document", source: { type: "base64", media_type: attachment.mimeType, data: attachment.data } }, { type: "text", text: messages[messages.length - 1].content }];
      const r = await withTimeout((signal) => fetchImpl("https://api.anthropic.com/v1/messages", { method: "POST", signal, headers: { "Content-Type": "application/json", "x-api-key": env[p.key], "anthropic-version": "2023-06-01" }, body: JSON.stringify({ model, max_tokens: 2048, system, messages: msgs }) }), timeoutMs);
      if (!r.ok) await bad(r);
      return { text: ((await r.json()).content || []).map((x) => x.text || "").join(""), provider: id, model };
    }
    if (p.kind === "workers") {
      const msgs = [{ role: "system", content: system }, ...messages];
      const input = isImg ? { messages: msgs, image: Array.from(Uint8Array.from(atob(attachment.data), (c) => c.charCodeAt(0))), max_tokens: 1536 } : { messages: msgs, max_tokens: 1536 };
      const out = await withTimeout(() => env.AI.run(model, input), timeoutMs + 10000);
      return { text: out?.response || "", provider: id, model };
    }
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(`${id} ${e.name === "AbortError" ? "timeout" : (e.message || "error")}`, e.name === "AbortError" ? 408 : 0, 0);
  }
  throw new ProviderError("unknown provider kind", 0, 0);
}
