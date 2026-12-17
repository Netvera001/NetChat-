// Verifies a Firebase Auth ID token with WebCrypto (no Admin SDK, no service account, no secrets).
const JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
let jwksCache = { keys: null, exp: 0 };

const b64u = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
const parseJson = (s) => JSON.parse(new TextDecoder().decode(b64u(s)));

async function getKeys(fetchImpl, now) {
  if (jwksCache.keys && jwksCache.exp > now) return jwksCache.keys;
  const r = await fetchImpl(JWKS_URL);
  if (!r.ok) throw new Error("jwks_unavailable");
  const cc = /max-age=(\d+)/.exec(r.headers.get("cache-control") || "");
  jwksCache = { keys: (await r.json()).keys || [], exp: now + (cc ? Number(cc[1]) : 3600) * 1000 };
  return jwksCache.keys;
}
export function _resetJwksCache() { jwksCache = { keys: null, exp: 0 }; }

/** Returns {uid, email, emailVerified} or throws Error("unauthorized:<reason>"). */
export async function verifyFirebaseToken(token, projectId, { fetchImpl = fetch, now = Date.now() } = {}) {
  const fail = (r) => { throw new Error("unauthorized:" + r); };
  if (typeof token !== "string" || token.length > 4096) fail("missing");
  const parts = token.split(".");
  if (parts.length !== 3) fail("format");
  let header, claims;
  try { header = parseJson(parts[0]); claims = parseJson(parts[1]); } catch { fail("format"); }
  if (header.alg !== "RS256" || !header.kid) fail("alg");
  const keys = await getKeys(fetchImpl, now);
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) fail("kid");
  const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  if (!ok) fail("signature");
  const sec = Math.floor(now / 1000);
  if (claims.aud !== projectId) fail("aud");
  if (claims.iss !== "https://securetoken.google.com/" + projectId) fail("iss");
  if (!(claims.exp > sec)) fail("expired");
  if (claims.iat && claims.iat > sec + 300) fail("iat");
  if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 128) fail("sub");
  if (claims.email_verified !== true) fail("email_not_verified"); // NetChat itself requires verified e-mail
  return { uid: claims.sub, email: claims.email || "", emailVerified: true };
}

/** Admin role is decided by NetChat's own Firestore rules: the user can only read adminRoles/{ownUid}. */
export async function getStaffRole(idToken, uid, projectId, fetchImpl = fetch) {
  const url = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents/adminRoles/${encodeURIComponent(uid)}`;
  const r = await fetchImpl(url, { headers: { Authorization: "Bearer " + idToken } });
  if (r.status === 404 || r.status === 403) return null;
  if (!r.ok) return null; // fail closed
  const f = (await r.json()).fields || {};
  if (f.active?.booleanValue !== true) return null;
  const role = f.role?.stringValue;
  return ["owner", "admin", "moderator", "support"].includes(role) ? role : null;
}
