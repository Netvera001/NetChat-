import KB from "./kb.json" with { type: "json" };
const tok = (s) => (String(s).toLowerCase().match(/[a-z0-9]{3,}/g) || []);
const STOP = new Set(["the","and","how","can","you","for","with","what","does","this","that","from","are","your","have","not","but","use","get","make","netchat","vera"]);
/** Keyword retrieval over the NetChat knowledge base. Returns top entries (title+text+source). */
export function searchKB(query, k = 5) {
  const q = tok(query).filter((t) => !STOP.has(t)); if (!q.length) return [];
  const scored = KB.entries.map((e) => {
    const title = new Set(tok(e.title)), text = new Set(tok(e.text));
    let s = 0; for (const t of q) { if (title.has(t)) s += 3; if (text.has(t)) s += 1; if ([...title].some((x) => x.startsWith(t) || t.startsWith(x))) s += 1; }
    return { e, s };
  }).filter((x) => x.s >= 2).sort((a, b) => b.s - a.s).slice(0, k);
  return scored.map(({ e }) => e);
}
export const KB_BUILT = KB.built;
export const KB_SIZE = KB.entries.length;
