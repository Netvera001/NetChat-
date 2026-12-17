import { bumpGlobal } from "./usage.js";
// Research: only pages that were actually retrieved can become citations. Sources: Wikipedia (keyless), Brave (optional key), Jina Reader (keyless tier).
const UA = { "User-Agent": "NetChat-Vera/1.0 (research assistant; contact via NetChat)" };
const withTimeout = async (fn, ms) => { const c = new AbortController(); const t = setTimeout(() => c.abort(), ms); try { return await fn(c.signal); } finally { clearTimeout(t); } };
export const safeHttpUrl = (u) => { try { const x = new URL(u); if (x.protocol !== "https:") return null; const h = x.hostname; if (/^(localhost|.*\.local|.*\.internal)$/i.test(h) || /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(":")) return null; return x.toString(); } catch { return null; } };

/** GET with one retry on busy/unavailable (429/502/503/504). */
async function getRetry(fetchImpl, url, init, ms) {
  let r = await withTimeout((signal) => fetchImpl(url, { ...init, signal }), ms);
  if ([429, 502, 503, 504].includes(r.status)) { await new Promise((ok) => setTimeout(ok, 800)); r = await withTimeout((signal) => fetchImpl(url, { ...init, signal }), ms); }
  return r;
}
/** Remembers successful answers from public research APIs for 6 hours (Cloudflare edge cache), so repeated questions do not hit them again. */
export function cachedFetch(fetchImpl) {
  return async (url, init) => {
    if ((init?.method && init.method !== "GET") || typeof caches === "undefined" || !caches.default) return fetchImpl(url, init);
    const key = new Request(String(url)); const hit = await caches.default.match(key).catch(() => null); if (hit) return hit;
    const r = await fetchImpl(url, init);
    if (r.ok) { try { const copy = new Response(await r.clone().arrayBuffer(), { status: 200, headers: { "content-type": r.headers.get("content-type") || "application/json", "cache-control": "public, max-age=21600" } }); caches.default.put(key, copy).catch(() => {}); } catch {} }
    return r;
  };
}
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
/** Tavily: free tier needs no card. Returns real result snippets from the live web. */
export async function tavily(query, key, rawFetch = fetch) {
  const r = await withTimeout((signal) => rawFetch("https://api.tavily.com/search", { method: "POST", signal, headers: { "Content-Type": "application/json", Authorization: "Bearer " + key }, body: JSON.stringify({ query: String(query).slice(0, 380), search_depth: "basic", max_results: 4, include_answer: false }) }), 12000);
  if (!r.ok) throw new Error("HTTP " + r.status);
  return ((await r.json()).results || []).map((x) => ({ title: clean(x.title) || x.url, url: safeHttpUrl(x.url), text: clean(x.content).slice(0, 1800), via: "tavily" })).filter((x) => x.url && x.text.length > 40);
}
export async function jinaRead(url, key, fetchImpl = fetch) {
  const u = safeHttpUrl(url); if (!u) return null;
  const r = await withTimeout((signal) => fetchImpl("https://r.jina.ai/" + u, { signal, headers: { Accept: "text/plain", ...(key ? { Authorization: "Bearer " + key } : {}) } }), 12000).catch(() => null);
  if (!r?.ok) return null;
  const t = (await r.text()).slice(0, 5000);
  return t.length > 200 ? t : null;
}
const clean = (t) => String(t || "").replace(/<\/?(?:i|b|u|em|strong|sub|sup)(?:\s[^>]*)?>/gi, "").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, " ").trim();
export const ACADEMIC = /\b(paper|papers|study|studies|journal|research|clinical|trial|trials|medical|medicine|disease|drug|treatment|therapy|syndrome|algorithm|theorem|proof|quantum|neural|arxiv|pubmed|literature|peer[- ]reviewed|scientific)\b/i;
export const MEDICAL = /\b(clinical|trial|trials|medical|medicine|disease|drug|treatment|therapy|syndrome|patient|patients|health|cancer|diabetes|vaccine|pubmed|sleep|brain|memory|psycholog\w*|mental|anxiety|depression|nutrition|diet|exercise|disorder|symptoms?|infection|dementia|alzheimer\w*)\b/i;
export const TECHNICAL = /\b(algorithm|algorithms|theorem|proof|quantum|neural|machine learning|deep learning|physics|mathematics|math|computer|software|cryptograph\w*|arxiv|model|models)\b/i;
const FILLER = new Set("research researching recent latest newest new studies study papers paper find tell show give explain me about on of with sources source cite citation citations reference references please the a an and or for to in is are what how does do can you i my some any literature scientific peer reviewed review summary summarize summarise look up search evidence".split(" "));
/** Turns "research recent studies on sleep and memory with sources" into "sleep memory". */
export function keywords(q) {
  const w = String(q).toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/).filter((x) => x && !FILLER.has(x));
  return w.length >= 1 ? w.slice(0, 8).join(" ") : String(q).slice(0, 120);
}

export async function arxiv(query, fetchImpl = fetch) {
  const r = await withTimeout((signal) => fetchImpl(`https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(query)}&max_results=2&sortBy=relevance`, { signal, headers: UA }), 9000);
  if (!r.ok) throw new Error("HTTP " + r.status);
  const xml = await r.text(), out = [];
  for (const m of xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const id = /<id>([^<]+)<\/id>/.exec(m[1])?.[1], title = clean(/<title>([\s\S]*?)<\/title>/.exec(m[1])?.[1]), sum = clean(/<summary>([\s\S]*?)<\/summary>/.exec(m[1])?.[1]);
    const url = safeHttpUrl((id || "").replace(/^http:/, "https:"));
    if (url && title && sum) out.push({ title: title + " (arXiv)", url, text: sum.slice(0, 2500), via: "arxiv" });
  }
  return out;
}
export async function pubmed(query, fetchImpl = fetch, env = {}) {
  const key = env.NCBI_API_KEY ? `&api_key=${encodeURIComponent(env.NCBI_API_KEY)}` : "";
  const s = await getRetry(fetchImpl, `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&retmax=2&term=${encodeURIComponent(query)}${key}`, { headers: UA }, 9000);
  if (!s.ok) throw new Error("HTTP " + s.status);
  const ids = ((await s.json()).esearchresult?.idlist || []).filter((x) => /^\d+$/.test(x)).slice(0, 2); if (!ids.length) return [];
  const r = await getRetry(fetchImpl, `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pubmed&retmode=xml&id=${ids.join(",")}${key}`, { headers: UA }, 12000);
  if (!r.ok) throw new Error("HTTP " + r.status);
  const out = [];
  for (const m of (await r.text()).matchAll(/<PubmedArticle[\s>][\s\S]*?<\/PubmedArticle>/g)) {
    const x = m[0], pmid = /<PMID[^>]*>(\d+)<\/PMID>/.exec(x)?.[1], title = clean(/<ArticleTitle[^>]*>([\s\S]*?)<\/ArticleTitle>/.exec(x)?.[1]);
    const abs = [...x.matchAll(/<AbstractText([^>]*)>([\s\S]*?)<\/AbstractText>/g)].map((a) => { const lab = /Label="([^"]+)"/.exec(a[1])?.[1]; return (lab ? lab + ": " : "") + clean(a[2]); }).join(" ");
    if (pmid && title && abs.length > 120) out.push({ title: title + " (PubMed)", url: `https://pubmed.ncbi.nlm.nih.gov/${pmid}/`, text: abs.slice(0, 3000), via: "pubmed" });
  }
  return out;
}
export async function openalex(query, fetchImpl = fetch, env = {}) {
  const extra = (env.OPENALEX_API_KEY ? `&api_key=${encodeURIComponent(env.OPENALEX_API_KEY)}` : "") + (env.OPENALEX_EMAIL ? `&mailto=${encodeURIComponent(env.OPENALEX_EMAIL)}` : "");
  const url = `https://api.openalex.org/works?search=${encodeURIComponent(query)}&per-page=3&select=id,doi,title,publication_year,abstract_inverted_index${extra}`;
  const r = await getRetry(fetchImpl, url, { headers: UA }, 9000);
  if (!r.ok) throw new Error("HTTP " + r.status + (r.status === 429 ? (env.OPENALEX_EMAIL || env.OPENALEX_API_KEY ? ", still busy even with your email" : ", busy — add OPENALEX_EMAIL") : ""));
  const out = [];
  for (const w of (await r.json()).results || []) {
    const inv = w.abstract_inverted_index; if (!inv || !w.title) continue;
    const words = []; for (const [word, pos] of Object.entries(inv)) for (const i of pos) words[i] = word;
    const u = safeHttpUrl(w.doi || w.id); if (!u) continue;
    out.push({ title: `${w.title}${w.publication_year ? " (" + w.publication_year + ")" : ""} (OpenAlex)`, url: u, text: words.filter(Boolean).join(" ").slice(0, 2500), via: "openalex" });
  }
  return out;
}
/** Europe PMC: free, keyless life-science papers with abstracts. */
export async function europepmc(query, fetchImpl = fetch) {
  const r = await getRetry(fetchImpl, `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(query)}&format=json&resultType=core&pageSize=2&sort=RELEVANCE`, { headers: UA }, 15000);
  if (!r.ok) throw new Error("HTTP " + r.status);
  const out = [];
  for (const a of (await r.json()).resultList?.result || []) {
    const text = clean(a.abstractText); if (!a.title || text.length < 120 || !/^[A-Z0-9]+$/i.test(String(a.source)) || !/^[A-Za-z0-9]+$/.test(String(a.id))) continue;
    out.push({ title: `${clean(a.title)}${a.pubYear ? " (" + a.pubYear + ")" : ""} (Europe PMC)`, url: `https://europepmc.org/article/${a.source}/${a.id}`, text: text.slice(0, 2500), via: "europepmc" });
  }
  return out;
}
export async function wikidata(query, fetchImpl = fetch) {
  const r = await withTimeout((signal) => fetchImpl(`https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(query.slice(0, 120))}&language=en&format=json&limit=1&origin=*`, { signal, headers: UA }), 8000);
  if (!r.ok) return [];
  return ((await r.json()).search || []).filter((e) => /^Q\d+$/.test(e.id) && e.description).map((e) => ({ title: `${e.label} — Wikidata`, url: `https://www.wikidata.org/wiki/${e.id}`, text: `${e.label}: ${e.description}.`, via: "wikidata" }));
}
/** Returns {sources:[{n,title,url,text}], notes:[string]} — `sources` are ONLY retrieved pages. */
export async function gatherSources(query, env, rawFetch = fetch, db = null) {
  const fetchImpl = cachedFetch(rawFetch);
  const notes = [], sources = [];
  const add = (s) => { if (s.text && sources.length < 7 && !sources.some((x) => x.url === s.url)) sources.push({ n: sources.length + 1, title: s.title, url: s.url, text: s.text, via: s.via }); };
  if (env.BRAVE_API_KEY) {
    try {
      const hits = await brave(query, env.BRAVE_API_KEY, fetchImpl);
      const pages = await Promise.all(hits.slice(0, 3).map((h) => jinaRead(h.url, env.JINA_API_KEY, fetchImpl)));
      hits.slice(0, 3).forEach((h, i) => add({ title: h.title, url: h.url, text: pages[i] || h.snippet, via: pages[i] ? "brave+jina" : "brave-snippet" }));
    } catch (e) { notes.push("Web search was unavailable."); }
  }
  if (env.TAVILY_API_KEY) {
    try {
      const cap = Math.max(1, Number(env.TAVILY_MONTHLY_CAP) || 900); // stay under the free 1,000 credits/month
      if (db && !(await bumpGlobal(db, "tavily", cap))) notes.push("Live web search has reached its free monthly limit, so Vera used Wikipedia and research databases.");
      else (await tavily(query, env.TAVILY_API_KEY, rawFetch)).forEach(add);
    } catch (e) { notes.push("Live web search was unavailable" + (/abort/i.test(e.message) ? " (too slow)." : /HTTP (\d+)/.test(e.message) ? ` (${e.message}).` : ".")); }
  }
  if (!env.BRAVE_API_KEY && !env.TAVILY_API_KEY) notes.push("General web search isn't connected, so Vera used Wikipedia and research databases.");
  const kw = keywords(query);
  try { (await wikipedia(kw, fetchImpl)).forEach(add); } catch { notes.push("Wikipedia could not be reached."); }
  if (ACADEMIC.test(query)) {
    const jobs = [["OpenAlex", openalex], ...(MEDICAL.test(query) ? [["Europe PMC", europepmc], ["PubMed", pubmed]] : []), ...(TECHNICAL.test(query) ? [["arXiv", arxiv]] : [])];
    const res = await Promise.allSettled(jobs.map(([, f]) => f(kw, fetchImpl, env)));
    const down = [], none = [];
    res.forEach((r, i) => {
      if (r.status === "fulfilled") { r.value.forEach(add); if (!r.value.length) none.push(jobs[i][0]); }
      else { const m = String(r.reason?.message || ""); down.push(`${jobs[i][0]} (${/abort/i.test(m) ? "too slow" : /429/.test(m) ? "busy" : m.replace(/,.*$/, "").slice(0, 40) || "unreachable"})`); }
    });
    if (down.length) notes.push("Some research sources were unavailable: " + down.join(", ") + ".");
    if (none.length && !sources.some((x) => /^(openalex|pubmed|europepmc|arxiv)$/.test(x.via))) notes.push("No matching research papers were found on " + none.join(", ") + ".");
  }
  if (sources.length < 3) { try { (await wikidata(kw, fetchImpl)).forEach(add); } catch {} }
  return { sources, notes };
}
