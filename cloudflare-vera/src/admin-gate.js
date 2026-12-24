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
const PROVIDERS = ["BREVO_API_KEY", "EMAIL_FROM", "TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN", "TWILIO_VERIFY_SID"];
const codeOk = (c) => typeof c === "string" && /^\S{8,64}$/.test(c);
const pwOk = (p) => typeof p === "string" && p.length >= 10 && p.length <= 128;

const twilio = (env, f, path, data) => f(`https://verify.twilio.com/v2/Services/${env.TWILIO_VERIFY_SID}/${path}`, {
  method: "POST", body: new URLSearchParams(data),
  headers: { Authorization: "Basic " + btoa(env.TWILIO_ACCOUNT_SID + ":" + env.TWILIO_AUTH_TOKEN), "Content-Type": "application/x-www-form-urlencoded" } });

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
    const missing = PROVIDERS.filter((k) => !env[k]);
    if (missing.length) return fail("Not configured in Cloudflare: " + missing.join(", "), 503);
    const phone = String(b.phone || "").replace(/[\s-]/g, ""), email = String(b.email || "").trim();
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) return fail("Use the international format, e.g. +2348012345678.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail("Enter a valid email address.");
    if (!pwOk(b.password) || b.password !== b.confirm) return fail("Passwords must match and have at least 10 characters.");
    if (!codeOk(b.code)) return fail("Secret code: 8 to 64 characters, no spaces.");
    const emailCode = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    await run("INSERT OR REPLACE INTO gate_pending (id, phone, email, pass_hash, code_hash, email_hash, expires, tries, phone_ok, email_ok) VALUES (1,?,?,?,?,?,?,0,0,0)",
      phone, email, await hashPw(b.password), await mac(env, b.code), await mac(env, emailCode), now + 600000);
    const mail = await fetchImpl("https://api.brevo.com/v3/smtp/email", { method: "POST", headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ sender: { email: env.EMAIL_FROM, name: "NetChat" }, to: [{ email }], subject: "NetChat verification code", textContent: `Your code is ${emailCode}. It expires in 10 minutes.` }) });
    if (!mail.ok) return fail("The email provider refused the message.", 502);
    if (!(await twilio(env, fetchImpl, "Verifications", { To: phone, Channel: "sms" })).ok) return fail("The SMS provider refused the message.", 502);
    await audit(true); return [200, { sent: true }];
  }

  if (action === "verify" || action === "finish") {
    if (admin) return fail("An admin account already exists.", 409);
    const p = await get("SELECT * FROM gate_pending WHERE id=1 AND expires>?", now);
    if (!p) return fail("Codes expired. Start registration again.", 410);
    if (action === "verify") {
      if (p.tries >= 5) return fail("Too many wrong codes. Start again.", 429);
      await run("UPDATE gate_pending SET tries=tries+1 WHERE id=1");
      const emailOk = p.email_ok || same(await mac(env, String(b.emailCode || "")), p.email_hash);
      let phoneOk = p.phone_ok;
      if (!phoneOk) { const r = await twilio(env, fetchImpl, "VerificationCheck", { To: p.phone, Code: String(b.smsCode || "") }); phoneOk = r.ok && (await r.json()).status === "approved"; }
      await run("UPDATE gate_pending SET phone_ok=?, email_ok=? WHERE id=1", phoneOk ? 1 : 0, emailOk ? 1 : 0);
      if (!emailOk || !phoneOk) return fail(`Wrong ${!emailOk ? "email" : "SMS"} code.`);
      await run("UPDATE gate_pending SET expires=? WHERE id=1", now + 600000);
      await audit(true); return [200, { verified: true }];
    }
    if (!p.phone_ok || !p.email_ok) return fail("Verify your phone and email first.", 403);
    if (!(await checkPw(b.ownerPassword, env.OWNER_PASSWORD_HASH))) return fail("Wrong owner password.", 403);
    await run("INSERT INTO gate_admin (id, phone, email, pass_hash, code_hash) VALUES (1,?,?,?,?)", p.phone, p.email, p.pass_hash, p.code_hash);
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
