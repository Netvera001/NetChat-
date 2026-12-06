// Generates ESM source for a MOCK Firebase SDK (app/auth/firestore/database/analytics) used only by tests.
// The mock talks to tests/mock-server.js. Names the real app imports but the mock does not
// implement are exported as harmless no-ops, so the real, unmodified NetChat scripts load.
const fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '..');

function importedNames() {
  const out = { auth: new Set(), firestore: new Set(), database: new Set(), analytics: new Set(), app: new Set() };
  for (const f of fs.readdirSync(ROOT).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    const re = /import\s*\{([^}]*)\}\s*from\s*["']https:\/\/www\.gstatic\.com\/firebasejs\/[\d.]+\/firebase-(\w+)\.js["']/g;
    let m; while ((m = re.exec(src))) m[1].split(',').map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean).forEach((n) => out[m[2]] && out[m[2]].add(n));
  }
  return out;
}
function noopExports(names, implemented) {
  return [...names].filter((n) => !implemented.includes(n)).map((n) => `export const ${n} = (...a) => ({ __noop: '${n}', unsubscribe(){}, then(){} });`).join('\n');
}

const RUNTIME = `
export function fbError(code, msg) { const e = new Error(msg || code); e.code = code; e.name = 'FirebaseError'; return e; }
export async function api(route, body, kind) {
  let r;
  try { r = await fetch('/__mock/' + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) }); }
  catch (_) { throw fbError(kind === 'fs' ? 'unavailable' : 'auth/network-request-failed'); }
  const j = await r.json();
  if (j.error === 'NETWORK') throw fbError(kind === 'fs' ? 'unavailable' : 'auth/network-request-failed');
  if (j.error) throw fbError(j.error);
  return j;
}
export const ls = { get(k){ try { return JSON.parse(localStorage.getItem(k)); } catch(_) { return null; } }, set(k,v){ localStorage.setItem(k, JSON.stringify(v)); }, del(k){ localStorage.removeItem(k); } };
`;

const APP = `export const initializeApp = (cfg) => { window.__fbInitCount = (window.__fbInitCount||0)+1; return { options: cfg, name: '[DEFAULT]' }; };
let _apps = []; export const getApps = () => window.__fbApp ? [window.__fbApp] : []; export const getApp = () => window.__fbApp;
const _init = initializeApp; export { _init as __init };`;
// wrap initializeApp so getApps works after first init
const APP_FINAL = `export function initializeApp(cfg){ window.__fbInitCount=(window.__fbInitCount||0)+1; window.__fbApp = { options: cfg, name: '[DEFAULT]' }; return window.__fbApp; }
export const getApps = () => window.__fbApp ? [window.__fbApp] : [];
export const getApp = () => window.__fbApp;`;

function AUTH(names) {
  const impl = ['getAuth','createUserWithEmailAndPassword','signInWithEmailAndPassword','sendPasswordResetEmail','sendEmailVerification','onAuthStateChanged','reload','signOut','updateProfile','applyActionCode','verifyPasswordResetCode','confirmPasswordReset'];
  return `import { api, fbError, ls } from './_mock.js';
class User {
  constructor(d, claim) { Object.assign(this, d); this._claim = claim; }
  async getIdToken(force) { if (force) { const j = await api('auth/user', { uid: this.uid }); this._claim = j.user.emailVerified; ls.set('mock_user', this._snap()); } return 'tok'; }
  async getIdTokenResult() { return { claims: { email_verified: this._claim } }; }
  _snap() { return { d: { uid: this.uid, email: this.email, displayName: this.displayName, photoURL: this.photoURL, emailVerified: this.emailVerified }, claim: this._claim }; }
}
const listeners = new Set();
const auth = { currentUser: null, _ready: null };
window.__mockAuth = auth;
const cached = ls.get('mock_user');
if (cached) auth.currentUser = new User(cached.d, cached.claim);
const fire = () => listeners.forEach((cb) => setTimeout(() => cb(auth.currentUser), 0));
function setUser(d, claim) { auth.currentUser = new User(d, claim); ls.set('mock_user', auth.currentUser._snap()); fire(); }
auth.authStateReady = () => Promise.resolve();
export const getAuth = () => auth;
export function onAuthStateChanged(a, cb) { listeners.add(cb); setTimeout(() => cb(auth.currentUser), 0); return () => listeners.delete(cb); }
export async function createUserWithEmailAndPassword(a, email, password) { const j = await api('auth/signup', { email, password }); setUser(j.user, false); return { user: auth.currentUser }; }
export async function signInWithEmailAndPassword(a, email, password) { const j = await api('auth/signin', { email, password }); setUser(j.user, j.user.emailVerified); return { user: auth.currentUser }; }
export async function signOut() { auth.currentUser = null; ls.del('mock_user'); fire(); }
export async function reload(user) { const j = await api('auth/user', { uid: user.uid }); Object.assign(user, j.user); ls.set('mock_user', user._snap()); }
export async function updateProfile(user, p) { const j = await api('auth/update', { uid: user.uid, ...p }); Object.assign(user, j.user); ls.set('mock_user', user._snap()); }
export async function sendEmailVerification(user, s) { await api('auth/sendVerification', { uid: user.uid, continueUrl: s && s.url }); }
export async function sendPasswordResetEmail(a, email, s) { await api('auth/sendReset', { email, continueUrl: s && s.url }); }
export async function applyActionCode(a, code) { await api('auth/applyAction', { code }); }
export async function verifyPasswordResetCode(a, code) { return (await api('auth/checkReset', { code })).email; }
export async function confirmPasswordReset(a, code, password) { await api('auth/confirmReset', { code, password }); }
${noopExports(names, impl)}
`;
}

function FIRESTORE(names) {
  const impl = ['getFirestore','doc','collection','query','where','limit','getDocs','getDoc','getDocFromServer','getDocFromCache','runTransaction','serverTimestamp','setDoc'];
  return `import { api, fbError } from './_mock.js';
const claim = () => { const u = window.__mockAuth && window.__mockAuth.currentUser; return { uid: u && u.uid, claim: !!(u && u._claim) }; };
export const getFirestore = () => ({ __db: true });
export const doc = (db, ...seg) => ({ path: seg.join('/'), id: seg[seg.length - 1] });
export const collection = (db, ...seg) => ({ col: seg.join('/') });
export const where = (field, op, value) => ({ field, value });
export const limit = (n) => ({ limit: n });
export const query = (col, ...c) => ({ col, c });
export const serverTimestamp = () => '__serverTimestamp__';
const snap = (id, j) => ({ id, exists: () => !!j.exists, data: () => j.data });
export async function getDoc(ref) { const j = await api('fs/get', { path: ref.path, ...claim() }, 'fs'); return snap(ref.id, j); }
export const getDocFromServer = getDoc;
export async function getDocFromCache() { throw fbError('unavailable', 'cache miss'); }
export async function getDocs(q) { const w = q.c.find((x) => x.field); const j = await api('fs/query', { field: w.field, value: w.value, ...claim() }, 'fs'); return { empty: j.docs.length === 0, docs: j.docs.map((d) => ({ id: d.id, data: () => d.data })) }; }
export async function setDoc(ref, data, opts) { await api('fs/commit', { sets: [{ path: ref.path, data, merge: !!(opts && opts.merge) }], ...claim() }, 'fs'); }
export async function runTransaction(db, fn) {
  const sets = [];
  const tx = { get: (ref) => getDoc(ref), set: (ref, data) => { sets.push({ path: ref.path, data: JSON.parse(JSON.stringify(data)), requireAbsent: true }); } };
  const result = await fn(tx);
  if (sets.length) {
    try { await api('fs/commit', { sets, ...claim() }, 'fs'); }
    catch (e) { if (e.code === 'already-exists-txn') return false; throw e; }
  }
  return result;
}
${noopExports(names, impl)}
`;
}

function buildModules() {
  const n = importedNames();
  ['getAuth','onAuthStateChanged','signOut','reload','createUserWithEmailAndPassword','signInWithEmailAndPassword','sendPasswordResetEmail','sendEmailVerification','updateProfile','applyActionCode','verifyPasswordResetCode','confirmPasswordReset'].forEach((x) => n.auth.add(x));
  ['getFirestore','doc','collection','query','where','limit','getDocs','getDoc','getDocFromServer','getDocFromCache','runTransaction','serverTimestamp','setDoc'].forEach((x) => n.firestore.add(x));
  // script.js imports a few RTDB helpers; Firestore-named helpers imported from the database package are no-ops.
  return {
    '_mock.js': RUNTIME,
    'firebase-app.js': APP_FINAL,
    'firebase-auth.js': AUTH(n.auth),
    'firebase-firestore.js': FIRESTORE(n.firestore),
    'firebase-database.js': noopExports(n.database, ['getDatabase']) + '\nexport const getDatabase = () => ({});',
    'firebase-analytics.js': 'export const getAnalytics = () => ({});'
  };
}
module.exports = { buildModules };
