/* In-memory stand-in for the Firestore web SDK used ONLY by tests/comms. The page talks to a Python broker (shared store). */
const sentinel = (t, v) => ({ __s: t, v });
export const serverTimestamp = () => sentinel("ts");
export const arrayRemove = (...v) => sentinel("rm", v);
export const arrayUnion = (...v) => sentinel("un", v);
export const Timestamp = { fromMillis: (n) => ({ __t: n }) };
const wrap = (x) => {
  if (Array.isArray(x)) return x.map(wrap);
  if (x && typeof x === "object") { if ("__t" in x && Object.keys(x).length === 1) return { toMillis: () => x.__t, toDate: () => new Date(x.__t), __t: x.__t }; const o = {}; for (const k in x) o[k] = wrap(x[k]); return o; }
  return x;
};
const unwrap = (x) => { if (Array.isArray(x)) return x.map(unwrap); if (x && typeof x === "object") { if (x.__s) return x; if (x.__t !== undefined && x.toMillis) return { __t: x.__t }; const o = {}; for (const k in x) o[k] = unwrap(x[k]); return o; } return x; };
let auto = 0;
const seg = (a) => a.filter((s) => typeof s === "string");
export const collection = (base, ...p) => ({ kind: "col", path: [...(base.path || []), ...p].join("/") });
const _doc = (base, ...p) => base.kind === "col" && !p.length ? { kind: "doc", path: base.path + "/" + (crypto.randomUUID().replace(/-/g, "").slice(0, 20)) } : { kind: "doc", path: [...(base.path ? [base.path] : []), ...p].join("/") };
export const doc = (...a) => withId(_doc(...a));
const withId = (r) => ({ ...r, id: r.path.split("/").pop(), parent: { path: r.path.split("/").slice(0, -1).join("/") } });
export const where = (f, op, v) => ({ f, op, v });
export const query = (col, ...c) => ({ kind: "q", path: col.path, c });
const snapDoc = (path, data) => ({ id: path.split("/").pop(), ref: withId({ kind: "doc", path }), exists: () => true, data: () => wrap(data) });
const call = (op, a) => window.__fs(op, a);
export const setDoc = (r, d, o) => call("set", { path: r.path, data: unwrap(d), merge: !!o?.merge });
export const updateDoc = (r, d) => call("update", { path: r.path, data: unwrap(d) });
export const deleteDoc = (r) => call("delete", { path: r.path });
export const addDoc = async (c, d) => { const id = crypto.randomUUID().replace(/-/g, "").slice(0, 20); await call("set", { path: c.path + "/" + id, data: unwrap(d), merge: false }); return withId({ kind: "doc", path: c.path + "/" + id }); };
export const getDoc = async (r) => { const d = await call("get", { path: r.path }); return d ? snapDoc(r.path, d) : { exists: () => false, data: () => undefined, id: r.path.split("/").pop(), ref: withId(r) }; };
export const getDocs = async (q) => { const rows = await call("list", { path: q.path, c: q.c || [] }); const docs = rows.map((x) => snapDoc(x.path, x.data)); return { docs, forEach: (f) => docs.forEach(f), size: docs.length, empty: !docs.length }; };
const subs = new Set();
window.__fsChanged = () => subs.forEach((s) => s.run());
export const onSnapshot = (target, cb, err) => {
  const s = { prev: new Map(), first: true, dead: false, async run() {
    if (this.dead) return;
    try {
      let rows; if (target.kind === "doc") { const d = await call("get", { path: target.path }); rows = d ? [{ path: target.path, data: d }] : []; } else rows = await call("list", { path: target.path, c: target.c || [] });
      const next = new Map(rows.map((r) => [r.path, JSON.stringify(r.data)])); const changes = [];
      for (const r of rows) { const old = this.prev.get(r.path); if (old === undefined) changes.push({ type: "added", doc: snapDoc(r.path, r.data) }); else if (old !== next.get(r.path)) changes.push({ type: "modified", doc: snapDoc(r.path, r.data) }); }
      for (const [p] of this.prev) if (!next.has(p)) changes.push({ type: "removed", doc: snapDoc(p, {}) });
      const changed = this.first || changes.length; this.prev = next; this.first = false;
      if (!changed) return;
      const docs = rows.map((r) => snapDoc(r.path, r.data));
      const snap = target.kind === "doc" ? (rows[0] ? snapDoc(rows[0].path, rows[0].data) : { exists: () => false, data: () => undefined, id: target.path.split("/").pop() }) : { docs, size: docs.length, docChanges: () => changes, metadata: { fromCache: false } };
      cb(snap);
    } catch (e) { err?.(e); }
  } };
  subs.add(s); s.run(); return () => { s.dead = true; subs.delete(s); };
};
export const runTransaction = async (db, fn) => { const writes = []; await fn({ get: getDoc, set: (r, d, o) => writes.push(() => setDoc(r, d, o)) }); for (const w of writes) await w(); };
