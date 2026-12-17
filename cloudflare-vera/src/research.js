// Research: only pages that were actually retrieved can become citations. Sources: Wikipedia (keyless), Brave (optional key), Jina Reader (keyless tier).
const UA = { "User-Agent": "NetChat-Vera/1.0 (research assistant; contact via NetChat)" };
const withTimeout = async (fn, ms) => { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms); try { return await fn(c.signal); } finally { clearTimeout(t); } };
export const safeHttpUrl = (u) => { try { const x = new URL(u); if (x.protocol !== "https:") return null; const h = x.hostname; if (/^(localhost|.*\.local|.*\.internal)$/i.test(h) || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":")) return null; return x.toString(); } catch { return null; } };

export async function wikipedia(query, fetchImpl = fetch) {
  const s = await withTimeout((signal) => fetchImpl(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=3&format=json&origin=*`, { signal, headers: UA }), 8000);
  if (!s.ok) return [];
  const hits = (await s.json()).query?.search || [];
  const out = [];
  for (const h of hits.slice(0, 2)) {
    const r = await withTimeout((signal) => fetchImpl(`https://en.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&redirects=1&titles=${encodeURIComponent(h.title)}&format=json&origin=*`, { signal, headers: UA }), 8000).catch(() => null);
    if (!r?.ok) continue;
    const pages = (await r.json()).query?.pages || {}; const p = Object.values(pages)[0];
    if (p?.extract) out.push({ title: p.title, url: "https://en.wikipedia.org/wiki/" + encodeURIComponent(p.title.replace(/ /g, "_")), text: p.extract.slice(0, 4000), via: "wikipedia" });
  }
  return out;
}
export async function brave(query, key, fetchImpl = fetch) {
  const r = await withTimeout((signal) => fetchImpl(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=5`, { signal, headers: { Accept: "application/json", "X-Subscription-Token": key } }), 8000);
  if (!r.ok) throw new Error("brave " + r.status);
  return ((await r.json()).web?.results || []).map((x) => ({ title: x.title, url: safeHttpUrl(x.url), snippet: x.description })).filter((x) => x.url);
}
export async function jinaRead(url, key, fetchImpl = fetch) {
  const u = safeHttpUrl(url); if (!u) return null;
  const r = await withTimeout((signal) => fetchImpl("https://r.jina.ai/" + u, { signal, headers: { Accept: "text/plain", ...(key ? { Authorization: "Bearer " + key } : {}) } }), 12000).catch(() => null);
  if (!r?.ok) return null;
  const t = (await r.text()).slice(0, 5000);
  return t.length > 200 ? t : null;
}
/** Returns {sources:[{n,title,url,text}], notes:[string]} — `sources` are ONLY retrieved pages. */
export async function gatherSources(query, env, fetchImpl = fetch) {
  const notes = [], sources = [];
  const add = (s) => { if (s.text && sources.length < 5 && !sources.some((x) => x.url === s.url)) sources.push({ n: sources.length + 1, title: s.title, url: s.url, text: s.text, via: s.via }); };
  if (env.BRAVE_API_KEY) {
    try {
      const hits = await brave(query, env.BRAVE_API_KEY, fetchImpl);
      const pages = await Promise.all(hits.slice(0, 3).map((h) => jinaRead(h.url, env.JINA_API_KEY, fetchImpl)));
      hits.slice(0, 3).forEach((h, i) => add({ title: h.title, url: h.url, text: pages[i] || h.snippet, via: pages[i] ? "brave+jina" : "brave-snippet" }));
    } catch (e) { notes.push("Web search was unavailable."); }
  } else notes.push("Live web search is not configured, so only encyclopedia sources were used.");
  try { (await wikipedia(query, fetchImpl)).forEach(add); } catch { notes.push("Wikipedia could not be reached."); }
  return { sources, notes };
}
