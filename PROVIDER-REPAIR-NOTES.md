# Vera AI provider repair — 2026-12-19

## Models now configured (checked against each provider's official docs on 2026-12-18)
| Provider | fast | strong / code | Why it changed |
|---|---|---|---|
| Gemini | gemini-3.5-flash-lite | gemini-3.6-flash | `gemini-3.5-flash` is deprecated and silently re-routed; default "medium" thinking + 25 s limit caused the timeouts. Now low/medium thinking, no `temperature`. |
| Groq | openai/gpt-oss-20b | openai/gpt-oss-120b | Both Llama models were retired 16 Aug 2026 (now Enterprise-only → 404). |
| Cloudflare | @cf/meta/llama-3.1-8b-instruct-fast | @cf/meta/llama-3.3-70b-instruct-fp8-fast | Plain `-fp8` no longer exists (error 5007). Vision: @cf/meta/llama-3.2-11b-vision-instruct |
| SambaNova | gpt-oss-120b | gpt-oss-120b | Llama 3.3 70B retired 17 Nov 2026 (410). |
| NVIDIA | openai/gpt-oss-20b | openai/gpt-oss-120b | meta/llama-3.3-70b-instruct deprecated (410). |
| Mistral | mistral-small-latest | mistral-small-latest | large/medium/codestral aliases are paid, deprecated or retiring. Small 4 is Apache-2.0 GA. |
| OpenRouter | openrouter/free | openrouter/free | Individual `:free` models churn weekly; this is OpenRouter's own free router. |
| Hugging Face | openai/gpt-oss-120b:fastest | same | Documented router model + routing suffix. |
| Z.ai | glm-4.5-flash | glm-4.7-flash | `glm-4.5` is paid (error 1113). |
| Anthropic (paid, off) | claude-haiku-5-5 | claude-sonnet-5-5 | updated |
Not re-verified (keyless/optional, last in order): Ollama `gemma4:31b`, LLM7 `default`, OVH `Qwen3-32B` (listed in OVH's catalogue), Cohere/DeepSeek/OpenAI (paid, off).
Any ID can be overridden without redeploying: add a plain-text Worker variable `<PROVIDER>_MODEL_<FAST|STRONG|CODE>` (e.g. `MISTRAL_MODEL_STRONG`).

## Behaviour changes
* 404/410/"no such model" → that model is benched 24 h (not the whole provider). 403 → model benched 6 h. 401 → provider 30 min. Billing 1 h. 429 → Retry-After (min 60 s). Timeout 60 s. 5xx 45 s.
* One retry only for network/502/503/504. Per-attempt timeouts 12 s (fast) / 20 s (strong) / 25 s (files); overall budget 45 s.
* Hedging: if a provider has not answered after 5–8 s, the next one starts alongside; first good answer wins.
* Old bug fixed: only the first 4 providers were ever tried, so 4 dead ones blocked all others. Up to 7 attempts now.
* If every provider is cooling down for a *temporary* reason, up to 3 are still tried (self-healing). Permanent failures are never retried.
* A "strong" request whose strong model is benched falls back to that provider's fast model after all strong models were tried.
* Classifier call no longer waits on a broken provider.
* Frontend: 90 s client timeout with a clear message; staff panel has **Test providers now** and **Check model names**.
* Health: no schema change. `provider_state` keeps provider rows (`groq`) and adds model rows (`groq|openai/gpt-oss-120b`). `errors` rows now read `model | HTTP status | category | detail | answered by X / no fallback succeeded`. Keys are redacted. Old errors are pruned after 14 days.
* Old saved provider order in D1 is ignored unless staff deliberately set one, so the corrected order applies.
* Usage/billing code untouched: one unit reserved per request, released if all providers fail; fallbacks never count extra.

## Vera redesign (2026-12-19)
* Vera is an in-page overlay in `index.html` (pre-built, opens instantly). `veraai.html` just redirects. Left drawer, history, image gallery, edit/retry, settings; "follow-up suggestions" removed; welcome ideas are generated fresh each time (pool + the person's own settings/last chat).
* Answers: new renderer (tables, lists, code, maths and chemistry). The system prompt now tells the model to write chemistry in Unicode (H₂O, →) and maths in `$…$`.
* Speed: the optional extra "classifier" AI call is OFF by default (set `CLASSIFY_LLM=on` to re-enable); Groq (sub-second) and Cloudflare now come before Gemini.
* Photos: Gemini first (3.6 Flash, then 3.5 Flash-Lite), then Cloudflare's vision model. Photos are downscaled to 1600 px before upload.
* NetChat control: `set_pref` covers every `netChatPrefs` key; plus privacy, profile, blocked list, screens. The previous build accepted several actions on the server that the browser silently ignored; all are implemented now.
* Admin: Vera control panel moved to Admin → Vera AI (`admin-vera.js`); removed from the Vera app.
* Removed unused: `veraai-session.js`, `vera.js`, `vera.css`.
