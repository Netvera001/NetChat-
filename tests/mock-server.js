// Test-only backend that stands in for Firebase Auth + Firestore, plus a static file server.
// Run by tests/run-tests.js. It is NOT part of the deployed site.
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.resolve(__dirname, '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/json', '.woff2': 'font/woff2' };

function createServer() {
  const S = { users: {}, profiles: {}, codes: {}, outbox: [], flags: {}, clock: 0, commits: 0, seq: 1, emailCount: {} };
  const now = () => Date.now() + S.clock;
  const norm = (e) => String(e || '').trim().toLowerCase();
  const byEmail = (e) => Object.values(S.users).find((u) => u.email === norm(e));
  const pub = (u) => ({ uid: u.uid, email: u.email, displayName: u.displayName, photoURL: u.photoURL, emailVerified: u.emailVerified });
  const newCode = (type, uid, email, ttlMs, continueUrl) => {
    const code = type + '_' + (S.seq++) + '_' + Math.random().toString(36).slice(2, 8);
    S.codes[code] = { type, uid, email, exp: now() + ttlMs, used: false, continueUrl };
    return code;
  };
  const passes = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);

  function api(route, b) {
    const f = S.flags;
    if (route.startsWith('admin/')) return admin(route.slice(6), b);
    if (f.offline) return { error: 'NETWORK' };
    switch (route) {
      case 'auth/signup': {
        const email = norm(b.email);
        if (!passes(email)) return { error: 'auth/invalid-email' };
        if (byEmail(email)) return { error: 'auth/email-already-in-use' };
        if (!b.password || b.password.length < 6) return { error: 'auth/weak-password' };
        const u = { uid: 'uid' + (S.seq++), email, password: b.password, displayName: '', photoURL: '', emailVerified: false, disabled: false };
        S.users[u.uid] = u; return { user: pub(u) };
      }
      case 'auth/signin': {
        if (f.tooManyLogins) return { error: 'auth/too-many-requests' };
        const u = byEmail(b.email);
        if (!u || u.password !== b.password) return { error: 'auth/invalid-credential' };
        if (u.disabled) return { error: 'auth/user-disabled' };
        return { user: pub(u) };
      }
      case 'auth/user': { const u = S.users[b.uid]; if (!u) return { error: 'auth/user-token-expired' }; if (u.disabled) return { error: 'auth/user-disabled' }; return { user: pub(u) }; }
      case 'auth/update': { const u = S.users[b.uid]; if (!u) return { error: 'auth/user-token-expired' }; if ('displayName' in b) u.displayName = b.displayName || ''; if ('photoURL' in b) u.photoURL = b.photoURL || ''; return { user: pub(u) }; }
      case 'auth/sendVerification': {
        const u = S.users[b.uid]; if (!u) return { error: 'auth/user-token-expired' };
        if (f.mailFail) return { error: f.mailFail === 'network' ? 'NETWORK' : 'auth/' + f.mailFail };
        S.emailCount[u.uid] = (S.emailCount[u.uid] || 0) + 1;
        if (f.mailLimit && S.emailCount[u.uid] > f.mailLimit) return { error: 'auth/too-many-requests' };
        const code = newCode('verifyEmail', u.uid, u.email, 3 * 24 * 3600e3, b.continueUrl);
        S.outbox.push({ type: 'verifyEmail', to: u.email, code, continueUrl: b.continueUrl, at: now() });
        return { ok: true };
      }
      case 'auth/sendReset': {
        if (f.mailFail) return { error: f.mailFail === 'network' ? 'NETWORK' : 'auth/' + f.mailFail };
        const email = norm(b.email); if (!passes(email)) return { error: 'auth/invalid-email' };
        const u = byEmail(email);
        if (!u) return f.noEnumerationProtection ? { error: 'auth/user-not-found' } : { ok: true };
        const code = newCode('resetPassword', u.uid, u.email, 3600e3, b.continueUrl);
        S.outbox.push({ type: 'resetPassword', to: u.email, code, continueUrl: b.continueUrl, at: now() });
        return { ok: true };
      }
      case 'auth/applyAction': {
        const c = S.codes[b.code];
        if (!c || c.used || c.type !== 'verifyEmail') return { error: 'auth/invalid-action-code' };
        if (c.exp < now()) return { error: 'auth/expired-action-code' };
        c.used = true; S.users[c.uid].emailVerified = true; return { ok: true };
      }
      case 'auth/checkReset': {
        const c = S.codes[b.code];
        if (!c || c.used || c.type !== 'resetPassword') return { error: 'auth/invalid-action-code' };
        if (c.exp < now()) return { error: 'auth/expired-action-code' };
        return { email: c.email };
      }
      case 'auth/confirmReset': {
        const c = S.codes[b.code];
        if (!c || c.used || c.type !== 'resetPassword') return { error: 'auth/invalid-action-code' };
        if (c.exp < now()) return { error: 'auth/expired-action-code' };
        if (!b.password || b.password.length < 6) return { error: 'auth/weak-password' };
        c.used = true; S.users[c.uid].password = b.password; return { ok: true };
      }
      case 'fs/get': return fsGuard(b) || { exists: !!S.profiles[b.path.split('/')[1]] && b.path.split('/').length === 2, data: S.profiles[b.path.split('/')[1]] || null };
      case 'fs/query': {
        const g = fsGuard(b); if (g) return g;
        const hits = Object.values(S.profiles).filter((p) => p[b.field] === b.value);
        return { docs: hits.map((p) => ({ id: p.theNewCreatedUser, data: p })) };
      }
      case 'fs/commit': {
        const g = fsGuard(b); if (g) return g;
        if (f.fsFail) return { error: f.fsFail === 'network' ? 'NETWORK' : f.fsFail };
        for (const s of b.sets) {
          const id = s.path.split('/')[1];
          if (s.requireAbsent && S.profiles[id]) return { error: 'already-exists-txn' };
        }
        for (const s of b.sets) {
          const id = s.path.split('/')[1];
          if (s.merge && S.profiles[id]) Object.assign(S.profiles[id], s.data);
          else if (!S.profiles[id]) { S.profiles[id] = s.data; S.commits++; }
          else S.profiles[id] = s.data;
        }
        return { ok: true };
      }
    }
    return { error: 'unknown-route ' + route };
  }
  // Emulates what the Security Rules require: a token whose email_verified claim is true.
  function fsGuard(b) {
    if (S.flags.offline) return { error: 'NETWORK' };
    if (S.flags.fsFail && S.flags.fsFail !== 'network') return { error: S.flags.fsFail };
    if (!b.claim) return { error: 'permission-denied' };
    const u = S.users[b.uid]; if (!u || !u.emailVerified) return { error: 'permission-denied' };
    return null;
  }
  function admin(r, b) {
    if (r === 'flags') { Object.assign(S.flags, b); return { flags: S.flags }; }
    if (r === 'clearFlags') { S.flags = {}; return {}; }
    if (r === 'advance') { S.clock += b.ms; return {}; }
    if (r === 'state') return { users: Object.values(S.users).map(pub), profiles: S.profiles, outbox: S.outbox, commits: S.commits, codes: S.codes };
    if (r === 'reset') { S.users = {}; S.profiles = {}; S.codes = {}; S.outbox = []; S.flags = {}; S.clock = 0; S.commits = 0; S.emailCount = {}; return {}; }
    if (r === 'seedProfile') { S.profiles[b.uid] = b.data; return {}; }
    if (r === 'seedUser') { const u = { uid: 'uid' + (S.seq++), email: norm(b.email), password: b.password, displayName: b.displayName || '', photoURL: b.photoURL || '', emailVerified: !!b.verified, disabled: false }; S.users[u.uid] = u; return { uid: u.uid }; }
    if (r === 'disable') { byEmail(b.email).disabled = true; return {}; }
    return { error: 'bad-admin' };
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/__mock/')) {
      let body = ''; req.on('data', (d) => body += d);
      req.on('end', () => {
        let out; try { out = api(url.pathname.slice(8), body ? JSON.parse(body) : {}); } catch (e) { out = { error: 'server-exception ' + e.message }; }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(out));
      }); return;
    }
    let p = decodeURIComponent(url.pathname); if (p.endsWith('/')) p += 'index.html';
    const file = path.join(ROOT, p);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  return { server, state: S, admin: (r, b) => api('admin/' + r, b || {}) };
}
module.exports = { createServer };
