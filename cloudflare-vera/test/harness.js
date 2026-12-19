import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import { webcrypto } from "node:crypto";
export const PROJECT = "example-48a2b";
export function makeDB() {
  const sql = new DatabaseSync(":memory:"); sql.exec(fs.readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const wrap = (q, args = []) => ({
    bind: (...a) => wrap(q, a),
    run: async () => { sql.prepare(q).run(...args); return { success: true }; },
    first: async () => sql.prepare(q).get(...args) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...args) })
  });
  return { prepare: (q) => wrap(q), batch: async (stmts) => { for (const st of stmts) await st.run(); return []; }, _sql: sql };
}
const b64u = (buf) => Buffer.from(buf).toString("base64url");
export async function makeIdentity() {
  const kp = await webcrypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const jwk = { ...(await webcrypto.subtle.exportKey("jwk", kp.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  async function token(over = {}, { kid = "k1", alg = "RS256", tamper = false } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const claims = { aud: PROJECT, iss: "https://securetoken.google.com/" + PROJECT, sub: "user1", email: "u@x.com", email_verified: true, iat: now - 10, exp: now + 3000, ...over };
    const h = b64u(JSON.stringify({ alg, kid, typ: "JWT" })), p = b64u(JSON.stringify(claims));
    const sig = b64u(await webcrypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, Buffer.from(h + "." + p)));
    return tamper ? h + "." + b64u(JSON.stringify({ ...claims, sub: "admin-user" })) + "." + sig : `${h}.${p}.${sig}`;
  }
  return { jwk, token };
}
/** Builds a fake network. `roles`: {uid: {role, active}}; `providers`: per-host handler. */
export function makeNet({ jwk, roles = {}, handlers = {} }) {
  const calls = [];
  const fn = async (url, init = {}) => {
    url = String(url); calls.push({ url, init });
    if (url.includes("securetoken@system.gserviceaccount.com")) return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "cache-control": "max-age=3600" } });
    const fr = /documents\/adminRoles\/([^/?]+)/.exec(url);
    if (fr) { const r = roles[decodeURIComponent(fr[1])]; if (!r) return new Response("{}", { status: 404 }); return new Response(JSON.stringify({ fields: { role: { stringValue: r.role }, active: { booleanValue: r.active !== false } } })); }
    for (const [host, h] of Object.entries(handlers)) if (url.includes(host)) return h(url, init);
    return new Response("no handler for " + url, { status: 599 });
  };
  fn.calls = calls; return fn;
}
export const geminiOK = (text) => () => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }));
export const openaiOK = (text) => () => new Response(JSON.stringify({ choices: [{ message: { content: text } }] }));
export const failWith = (status, body = "err", headers = {}) => () => new Response(body, { status, headers });
export function req(path, { method = "GET", token, body, origin = "https://netvera001.github.io" } = {}) {
  return new Request("https://vera.example" + path, { method, headers: { ...(token ? { Authorization: "Bearer " + token } : {}), "Content-Type": "application/json", Origin: origin }, body: body ? JSON.stringify(body) : undefined });
}
