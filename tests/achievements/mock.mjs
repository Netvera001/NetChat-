export const store = new Map(); let clock = 1700000000000; export const tick = (ms) => (clock += ms);
const TS = { __ts: true }; export const serverTimestamp = () => TS; export const increment = (n) => ({ __inc: n });
export class FieldPath { constructor(...p) { this.p = p.join("."); } }
export const doc = (_db, ...p) => ({ path: p.join("/"), id: p[p.length - 1] });
export const collection = (_db, ...p) => ({ col: p.join("/") });
export const limit = (n) => ({ lim: n }); export const orderBy = () => ({});
export const where = (f, op, v) => ({ f: f instanceof FieldPath ? f.p : f, op, v });
export const query = (c, ...cs) => ({ ...c, cs });
const get = (o, path) => path.split(".").reduce((a, k) => (a == null ? undefined : a[k]), o);
const val = (v) => (v && v.__ts ? clock : v);
const rev = (v) => v && typeof v === 'object' && !Array.isArray(v) ? (v.ms !== undefined && Object.keys(v).length === 1 ? { ms: v.ms, toMillis: () => v.ms } : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, rev(x)]))) : v;
const mk = (path, data) => ({ id: path.split("/").pop(), ref: { path }, data: () => rev(data), exists: () => true });
function run(q) {
  const out = []; for (const [path, data] of store) { const parts = path.split("/"); if (parts.slice(0, -1).join("/") !== q.col) continue;
    let ok = true; for (const c of q.cs || []) { if (c.lim || !c.f) continue; const x = get(data, c.f); const t = c.v instanceof Date ? c.v.getTime() : c.v; const xv = x && x.ms !== undefined ? x.ms : x;
      if (c.op === "==" && xv !== t) ok = false; if (c.op === ">" && !(xv > t)) ok = false; if (c.op === "array-contains" && !(Array.isArray(x) && x.includes(t))) ok = false; if (c.op === "array-contains-any") ok = false; }
    if (ok) out.push(mk(path, data)); } return out; }
export const getDocs = async (q) => { const d = run(q); return { docs: d, empty: !d.length, forEach: (f) => d.forEach(f) }; };
export const getDoc = async (r) => store.has(r.path) ? mk(r.path, store.get(r.path)) : { exists: () => false, data: () => undefined };
export const getCountFromServer = async (q) => ({ data: () => ({ count: run(q).length }) });
const apply = (path, data, merge) => { const cur = merge ? { ...(store.get(path) || {}) } : {}; for (const [k, v] of Object.entries(data)) cur[k] = v && v.__ts ? { ms: clock } : v && v.__inc !== undefined ? (cur[k] || 0) + v.__inc : v; store.set(path, cur); };
export const setDoc = async (r, d, o) => apply(r.path, d, o && o.merge);
export const runTransaction = async (_db, fn) => fn({ get: async (r) => getDoc(r), set: (r, d, o) => apply(r.path, d, o && o.merge) });
