// Main Owner admin gate. Everything is checked here; the browser is never trusted.
const te = new TextEncoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const unhex = (s) => new Uint8Array((s.match(/../g) || []).map((x) => parseInt(x, 16)));
const rand = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const same = (a, b) => { let d = a.length ^ b.length; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
async function pbkdf2(pw, salt) {
  const k = await crypto.subtle.importKey("raw", te.encode(pw), "PBKDF2", false, ["deriveBits"]);
  return hex(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: unhex(salt), iterations: 100000 }, k, 256));
}
const hashPw = async (pw) => { const s = rand().slice(0, 32); return s + ":" + await pbkdf2(pw, s); };
const checkPw = async (pw, stored = "") => { const [s, h] = String(stored).trim().split(":"); return !!h && same(await pbkdf2(String(pw || ""), s), h); };
async function mac(env, v) {
  const k = await crypto.subtle.importKey("raw", te.encode(env.GATE_PEPPER), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", k, te.encode(v)));
}
const NEEDED = ["MAIN_OWNER_UID", "GATE_PEPPER", "OWNER_PASSWORD_HASH", "INITIAL_CODE_HASH"];
// Android sends a DER signature; WebCrypto wants raw r||s.
async function signed(pub, sig, challenge) {
  try {
    const bytes = (v) => Uint8Array.from(atob(v), (c) => c.charCodeAt(0));
    const d = bytes(sig), raw = new Uint8Array(64); let i = 2;
    for (const end of [32, 64]) { const n = d[i + 1]; let v = d.slice(i + 2, i + 2 + n); i += 2 + n; if (v.length > 32) v = v.slice(-32); raw.set(v, end - v.length); }
    const key = await crypto.subtle.importKey("spki", bytes(pub), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, raw, te.encode(challenge));
  } catch { return false; }
}
const codeOk = (c) => typeof c === "string" && /^\S{8,64}$/.test(c);
const pwOk = (p) => typeof p === "string" && p.length >= 10 && p.length <= 128;

export async function adminGate(action, b, env, uid, { fetchImpl = fetch, now = Date.now(), ip = "" } = {}) {
  const db = env.DB;
  const owner = !!env.MAIN_OWNER_UID && uid === env.MAIN_OWNER_UID;
  const enabled = !!db && NEEDED.every((k) => env[k]);
  if (action === "whoami") return [200, { owner, enabled }];
  if (!owner) return [404, { error: "Not found." }];
  if (!enabled) return [503, { error: "Admin gate is not configured in Cloudflare yet." }];

  const run = (sql, ...a) => db.prepare(sql).bind(...a).run();
  const get = (sql, ...a) => db.prepare(sql).bind(...a).first();
  const audit = (ok) => run("INSERT INTO gate_audit (at, action, ok, ip) VALUES (?,?,?,?)", now, action, ok ? 1 : 0, ip);
  const fail = async (error, status = 400) => { await audit(false); return [status, { error }]; };
  const limit = async (key, max, mins) => (await get(
    "INSERT INTO gate_limits (k, n, reset) VALUES (?1, 1, ?2) ON CONFLICT(k) DO UPDATE SET n = CASE WHEN reset < ?3 THEN 1 ELSE n + 1 END, reset = CASE WHEN reset < ?3 THEN ?2 ELSE reset END RETURNING n",
    key, now + mins * 60000, now)).n <= max;
  const newSession = async (kind, mins) => { const t = rand(); await run("INSERT INTO gate_sessions (h, kind, expires) VALUES (?,?,?)", await mac(env, t), kind, now + mins * 60000); return t; };
  const session = async (t, kind) => !!(await get("SELECT 1 AS x FROM gate_sessions WHERE h=? AND kind=? AND expires>?", await mac(env, String(t || "")), kind, now));
  const admin = await get("SELECT * FROM gate_admin WHERE id=1");

  if (action === "session") return [200, { valid: await session(b.token, "admin") }];
  if (!(await limit(action, action === "register" ? 3 : 8, action === "register" ? 60 : 15))) return fail("Too many attempts. Please wait and try again.", 429);

  if (action === "enter") {
    const good = admin ? same(await mac(env, String(b.code || "")), admin.code_hash) : await checkPw(b.code, env.INITIAL_CODE_HASH);
    if (!good) return fail("Not found.", 404);
    await audit(true);
    return [200, { registered: !!admin, ticket: await newSession("entry", 30) }];
  }
  if (!(await session(b.ticket, "entry"))) return fail("Expired. Enter your code in the search bar again.", 401);

  if (action === "register") {
    if (admin) return fail("An admin account already exists.", 409);
    if (!pwOk(b.password) || b.password !== b.confirm) return fail("Passwords must match and have at least 10 characters.");
    if (!codeOk(b.code)) return fail("Secret code: 8 to 64 characters, no spaces.");
    const challenge = rand();
    // Columns reused (no new SQL): phone = fingerprint public key, email_hash = challenge, phone_ok = verified.
    await run("INSERT OR REPLACE INTO gate_pending (id, phone, email, pass_hash, code_hash, email_hash, expires, tries, phone_ok, email_ok) VALUES (1,'','',?,?,?,?,0,0,0)",
      await hashPw(b.password), await mac(env, b.code), challenge, now + 600000);
    await audit(true); return [200, { challenge }];
  }

  if (action === "verify" || action === "finish") {
    if (admin) return fail("An admin account already exists.", 409);
    const p = await get("SELECT * FROM gate_pending WHERE id=1 AND expires>?", now);
    if (!p) return fail("Expired. Start registration again.", 410);
    if (action === "verify") {
      if (!(await signed(b.pub, b.sig, p.email_hash))) return fail("Fingerprint check failed.", 403);
      await run("UPDATE gate_pending SET phone=?, phone_ok=1 WHERE id=1", b.pub);
      await audit(true); return [200, { verified: true }];
    }
    if (!p.phone_ok) return fail("Confirm your fingerprint first.", 403);
    if (!(await checkPw(b.ownerPassword, env.OWNER_PASSWORD_HASH))) return fail("Wrong owner password.", 403);
    await run("INSERT INTO gate_admin (id, phone, email, pass_hash, code_hash) VALUES (1,?,'',?,?)", p.phone, p.pass_hash, p.code_hash);
    await run("DELETE FROM gate_pending");
    await audit(true); return [200, { registered: true, token: await newSession("admin", 60) }];
  }

  if (action === "login") {
    if (!admin || !(await checkPw(b.password, admin.pass_hash))) return fail("Wrong password.", 403);
    if (b.newCode && !codeOk(b.newCode)) return fail("Secret code: 8 to 64 characters, no spaces.");
    if (b.newPassword && !pwOk(b.newPassword)) return fail("New password needs at least 10 characters.");
    if (b.newCode) await run("UPDATE gate_admin SET code_hash=? WHERE id=1", await mac(env, b.newCode));
    if (b.newPassword) await run("UPDATE gate_admin SET pass_hash=? WHERE id=1", await hashPw(b.newPassword));
    if (b.newCode || b.newPassword) await run("DELETE FROM gate_sessions");
    await audit(true); return [200, { token: await newSession("admin", 60) }];
  }
  return [404, { error: "Not found." }];
}
