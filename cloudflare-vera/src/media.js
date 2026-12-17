// Image generation. Free route first: Cloudflare Workers AI (FLUX schnell), then Pollinations (keyless). Both are real calls;
// if neither works the caller reports it honestly. Video generation is intentionally NOT connected.
export async function generateImage(prompt, env, fetchImpl = fetch) {
  const errs = [];
  if (env.AI) {
    try {
      const out = await env.AI.run("@cf/black-forest-labs/flux-1-schnell", { prompt: prompt.slice(0, 1500), steps: 4 });
      if (out?.image) return { dataUrl: "data:image/jpeg;base64," + out.image, provider: "cloudflare" };
      errs.push("cloudflare: empty result");
    } catch (e) { errs.push("cloudflare: " + (e.message || e)); }
  }
  try {
    const c = new AbortController(); const t = setTimeout(() => c.abort(), 45000);
    const r = await fetchImpl(`https://image.pollinations.ai/prompt/${encodeURIComponent(prompt.slice(0, 800))}?width=1024&height=1024&nologo=true&model=flux`, { signal: c.signal }); clearTimeout(t);
    const ct = r.headers.get("content-type") || "";
    if (r.ok && /^image\//.test(ct)) {
      const buf = new Uint8Array(await r.arrayBuffer());
      if (buf.length > 3_500_000) throw new Error("image too large");
      let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      return { dataUrl: `data:${ct.split(";")[0]};base64,` + btoa(s), provider: "pollinations" };
    }
    errs.push("pollinations: HTTP " + r.status);
  } catch (e) { errs.push("pollinations: " + (e.name === "AbortError" ? "timeout" : e.message)); }
  const err = new Error("image providers failed"); err.details = errs; throw err;
}
