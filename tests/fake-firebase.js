/* In-memory stand-in for the three Firebase SDK modules used by settings-suite.js (Firestore, Auth, Functions).
   It lets the settings UI run for real in a browser without a network. It is NOT the Firestore emulator and
   enforces no security rules - rules are only tested by firestore-rules.test.js. */
module.exports = {
  'firebase-firestore.js': `
const store = (window.__store ||= new Map());
const listeners = (window.__listeners ||= []);
const clone = (x) => (x === undefined ? x : JSON.parse(JSON.stringify(x, (k, v) => (v && v.__ts ? { __ts: v.__ts } : v))));
const rev = (o) => JSON.parse(JSON.stringify(o), function (k, v) { return v && typeof v === 'object' && '__ts' in v ? mkTs(v.__ts) : v; });
function mkTs(ms) { return { __ts: ms, toMillis: () => ms, toDate: () => new Date(ms), seconds: Math.floor(ms / 1000) }; }
const SERVER_TS = { __sentinel: 'ts' }, DELETE = { __sentinel: 'del' };
export const serverTimestamp = () => SERVER_TS; export const deleteField = () => DELETE;
export const Timestamp = { fromDate: (d) => mkTs(d.getTime()), now: () => mkTs(Date.now()) };
export const getFirestore = () => ({}); 
export const doc = (db, ...s) => { const p = s.join('/'); return { path: p, id: s[s.length - 1], parentPath: s.slice(0, -1).join('/') }; };
export const collection = (db, ...s) => ({ __col: true, path: s.join('/') });
export const where = (f, op, v) => ({ t: 'where', f, op, v }); export const orderBy = (f, d) => ({ t: 'order', f, d }); export const limit = (n) => ({ t: 'limit', n });
export const query = (col, ...c) => ({ __q: true, col, c });
const get = (o, path) => path.split('.').reduce((a, k) => (a == null ? undefined : a[k]), o);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function run(qq) {
  const col = qq.__q ? qq.col : qq; const cs = qq.__q ? qq.c : [];
  let out = [...store.entries()].filter(([p]) => { const i = p.lastIndexOf('/'); return p.slice(0, i) === col.path; }).map(([p, d]) => ({ id: p.slice(p.lastIndexOf('/') + 1), ref: { path: p, id: p.slice(p.lastIndexOf('/') + 1) }, d }));
  for (const c of cs) if (c.t === 'where') out = out.filter(({ d }) => { const v = get(d, c.f); return c.op === '==' ? eq(v, c.v) : c.op === '!=' ? (v !== undefined && !eq(v, c.v)) : c.op === 'array-contains' ? Array.isArray(v) && v.includes(c.v) : true; });
  for (const c of cs) if (c.t === 'order') out.sort((a, b) => { const x = get(a.d, c.f), y = get(b.d, c.f); const xm = x && x.__ts !== undefined ? x.__ts : x, ym = y && y.__ts !== undefined ? y.__ts : y; return (xm > ym ? 1 : xm < ym ? -1 : 0) * (c.d === 'desc' ? -1 : 1); });
  for (const c of cs) if (c.t === 'limit') out = out.slice(0, c.n);
  return out.map(({ id, ref, d }) => ({ id, ref, data: () => rev(d), exists: () => true }));
}
const notify = (path) => listeners.slice().forEach((l) => { if (l.path === path || path.startsWith(l.path + '/') ) l.fire(); });
const apply = (obj, key, val) => { const parts = key.split('.'); let o = obj; for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]] = o[parts[i]] && typeof o[parts[i]] === 'object' ? o[parts[i]] : {}; const last = parts[parts.length - 1]; if (val && val.__sentinel === 'del') delete o[last]; else if (val && val.__sentinel === 'ts') o[last] = { __ts: Date.now() }; else o[last] = JSON.parse(JSON.stringify(val, (k, v) => (v && v.__ts !== undefined ? { __ts: v.__ts } : v))); };
const guard = (path, op) => { const h = window.__deny; if (h && h(path, op)) { const e = new Error('Missing or insufficient permissions.'); e.code = 'permission-denied'; throw e; } };
export async function getDoc(ref) { const d = store.get(ref.path); return { id: ref.id, ref, exists: () => d !== undefined, data: () => (d === undefined ? undefined : rev(d)) }; }
export async function getDocs(q) { const docs = run(q); return { docs, empty: docs.length === 0, size: docs.length, forEach: (f) => docs.forEach(f) }; }
export async function setDoc(ref, data, opts) { guard(ref.path, 'set'); const cur = opts && opts.merge ? (store.get(ref.path) || {}) : {}; for (const k of Object.keys(data)) apply(cur, k, data[k]); store.set(ref.path, cur); notify(ref.parentPath ?? ref.path.slice(0, ref.path.lastIndexOf('/'))); }
export async function addDoc(col, data) { guard(col.path, 'create'); const id = 'auto' + Math.random().toString(36).slice(2, 8); await setDoc({ path: col.path + '/' + id, id }, data); return { id, path: col.path + '/' + id }; }
export async function updateDoc(ref, patch) { guard(ref.path, 'update'); const cur = store.get(ref.path); if (!cur) { const e = new Error('not found'); e.code = 'not-found'; throw e; } for (const k of Object.keys(patch)) apply(cur, k, patch[k]); notify(ref.path.slice(0, ref.path.lastIndexOf('/'))); }
export async function deleteDoc(ref) { guard(ref.path, 'delete'); store.delete(ref.path); notify(ref.path.slice(0, ref.path.lastIndexOf('/'))); }
export function onSnapshot(q, cb) { const col = q.__q ? q.col : q; const l = { path: col.path, fire: () => { const docs = run(q); cb({ docs, empty: !docs.length, docChanges: () => [] }); } }; listeners.push(l); Promise.resolve().then(l.fire); return () => { const i = listeners.indexOf(l); if (i >= 0) listeners.splice(i, 1); }; }
export const arrayUnion = (...v) => v; export const arrayRemove = (...v) => v; export const increment = (n) => n;
`,
  'firebase-auth.js': `
export const EmailAuthProvider = { credential: (email, password) => ({ email, password }) };
export async function reauthenticateWithCredential(user, cred) { (window.__authCalls ||= []).push(['reauth', cred.email]); if (cred.password !== window.__password) { const e = new Error('bad'); e.code = 'auth/invalid-credential'; throw e; } if (window.__requiresRecent) { const e = new Error('x'); e.code = 'auth/requires-recent-login'; throw e; } }
export async function updatePassword(user, pw) { (window.__authCalls ||= []).push(['updatePassword', pw.length]); window.__password = pw; }
export const getAuth = () => ({});
`,
  'firebase-functions.js': `
export const getFunctions = () => ({});
export const httpsCallable = (fns, name) => async (data) => { (window.__fnCalls ||= []).push([name, data]); const f = window.__functions && window.__functions[name]; if (!f) { const e = new Error('not found'); e.code = 'functions/not-found'; throw e; } return { data: await f(data) }; };
`
};
