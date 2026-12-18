// build-evals.mjs — turn real user prompts into an eval set.
// Usage:
//   1. Export prompts:  npx wrangler d1 execute <DB_NAME> --command="SELECT message FROM conversations WHERE feature NOT IN ('feedback','image') AND ok=1 LIMIT 200" --json > prompts.json
//   2. Run:             EVAL_API_KEY=sk-or-... node tools/build-evals.mjs prompts.json > eval-cases.jsonl
// Env: EVAL_API_KEY (required), EVAL_BASE (default https://openrouter.ai/api/v1), EVAL_MODEL (default meta-llama/llama-3.3-70b-instruct:free)
import fs from "node:fs";

const [, , inFile] = process.argv;
if (!inFile) { console.error("usage: node tools/build-evals.mjs prompts.json > eval-cases.jsonl"); process.exit(1); }
const key = process.env.EVAL_API_KEY;
if (!key) { console.error("set EVAL_API_KEY"); process.exit(1); }
const base = process.env.EVAL_BASE || "https://openrouter.ai/api/v1";
const model = process.env.EVAL_MODEL || "meta-llama/llama-3.3-70b-instruct:free";

const raw = JSON.parse(fs.readFileSync(inFile, "utf8"));
const messages = [...new Set((Array.isArray(raw) ? raw : raw.results || []).map((r) => String(r.message || "").trim()).filter((m) => m.length > 15))];
console.error(`paraphrasing ${messages.length} prompts into 10 variants each...`);

for (const msg of messages) {
  const r = await fetch(base + "/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
    body: JSON.stringify({ model, temperature: 0.9, messages: [
      { role: "user", content: `Rewrite the request below as 10 diverse real-user variants: different wording, slang, typos, indirect phrasing, non-native English, abbreviations. Keep the same intent. One per line, no numbers, no explanations.\n\n${msg}` }
    ] }),
  });
  if (!r.ok) { console.error("skip (HTTP " + r.status + "):", msg.slice(0, 50)); continue; }
  const text = (await r.json()).choices?.[0]?.message?.content || "";
  const variants = [msg, ...text.split("\n").map((s) => s.replace(/^\s*\d+[\.\)]\s*/, "").trim()).filter((s) => s.length > 5)];
  for (const v of [...new Set(variants)]) console.log(JSON.stringify({ message: v, source: msg }));
}
