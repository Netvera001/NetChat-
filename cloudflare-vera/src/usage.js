// Per-user, per-feature daily + monthly allowances, enforced here (never by the client). Stored in D1 (free).
export const DEFAULT_LIMITS = {
  chat:      { day: 40, month: 600 },   // everyday questions (fast models)
  reasoning: { day: 10, month: 150 },   // complex reasoning (strong models)
  research:  { day: 8,  month: 100 },
  document:  { day: 6,  month: 80 },
  code:      { day: 10, month: 150 },
  image:     { day: 5,  month: 60 },
  video:     { day: 0,  month: 0 },     // 0 = off until a working provider is connected and tested
  voice:     { day: 15, month: 200 },   // server speech-to-text (Whisper). Spoken replies use the phone's own voice
  upload_mb: 4,                          // max attachment size
  per_minute: 12                         // anti-automation burst limit (all features)
};
export const FEATURES = ["chat", "reasoning", "research", "document", "code", "image", "video", "voice"];

export const dayKey = (now = Date.now()) => "d:" + new Date(now).toISOString().slice(0, 10);
export const monthKey = (now = Date.now()) => "m:" + new Date(now).toISOString().slice(0, 7);
const nextMidnightUTC = (now) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1); };
const nextMonthUTC = (now) => { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); };

export async function getLimits(db) {
  try {
    const row = await db.prepare("SELECT v FROM config WHERE k='limits'").first();
    if (row?.v) {
      const o = JSON.parse(row.v), out = { ...DEFAULT_LIMITS };
      for (const f of FEATURES) if (o[f]) out[f] = { day: clamp(o[f].day, DEFAULT_LIMITS[f].day), month: clamp(o[f].month, DEFAULT_LIMITS[f].month) };
      out.upload_mb = clamp(o.upload_mb, DEFAULT_LIMITS.upload_mb, 1, 20);
      out.per_minute = clamp(o.per_minute, DEFAULT_LIMITS.per_minute, 1, 120);
      return out;
    }
  } catch { /* fall through to safe defaults */ }
  return { ...DEFAULT_LIMITS };
}
function clamp(v, d, lo = 0, hi = 100000) { v = Number(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.floor(v))) : d; }

export async function getUsage(db, uid, now = Date.now()) {
  const rs = await db.prepare("SELECT feature, period, used FROM usage WHERE uid=? AND period IN (?,?)").bind(uid, dayKey(now), monthKey(now)).all();
  const out = {};
  for (const f of FEATURES) out[f] = { day: 0, month: 0 };
  for (const r of rs.results || []) if (out[r.feature]) out[r.feature][r.period.startsWith("d:") ? "day" : "month"] = r.used;
  return out;
}

/** Burst limiter: N requests per minute per user. */
export async function rateLimit(db, uid, perMinute, now = Date.now()) {
  const bucket = Math.floor(now / 60000);
  await db.prepare("DELETE FROM rate WHERE bucket < ?").bind(bucket - 5).run().catch(() => {});
  const r = await db.prepare("INSERT INTO rate (uid,bucket,n) VALUES (?,?,1) ON CONFLICT(uid,bucket) DO UPDATE SET n=n+1 RETURNING n").bind(uid, bucket).first();
  return (r?.n || 1) <= perMinute;
}

async function bump(db, uid, feature, period, cap) {
  const r = await db.prepare(
    "INSERT INTO usage (uid,feature,period,used) VALUES (?,?,?,1) ON CONFLICT(uid,feature,period) DO UPDATE SET used=used+1 WHERE used < ? RETURNING used"
  ).bind(uid, feature, period, cap).first();
  return r ? r.used : null; // null => cap reached, nothing was incremented
}
async function refund(db, uid, feature, period) {
  await db.prepare("UPDATE usage SET used=MAX(0,used-1) WHERE uid=? AND feature=? AND period=?").bind(uid, feature, period).run().catch(() => {});
}

/** Atomically reserves one unit. Returns {ok:true, release()} or {ok:false, reason, resetAt}. */
export async function reserve(db, uid, feature, limits, now = Date.now()) {
  const lim = limits[feature];
  if (!lim || (lim.day <= 0 && lim.month <= 0)) return { ok: false, reason: "disabled", resetAt: null };
  const dk = dayKey(now), mk = monthKey(now);
  const d = await bump(db, uid, feature, dk, lim.day);
  if (d === null) return { ok: false, reason: "daily", resetAt: nextMidnightUTC(now) };
  const m = await bump(db, uid, feature, mk, lim.month);
  if (m === null) { await refund(db, uid, feature, dk); return { ok: false, reason: "monthly", resetAt: nextMonthUTC(now) }; }
  return { ok: true, release: async () => { await refund(db, uid, feature, dk); await refund(db, uid, feature, mk); } };
}

/** App-wide monthly counter (e.g. to stay inside a provider's free allowance). Returns true if one more call is allowed. */
export async function bumpGlobal(db, feature, cap, now = Date.now()) {
  const r = await db.prepare("INSERT INTO usage (uid,feature,period,used) VALUES ('__global__',?,?,1) ON CONFLICT(uid,feature,period) DO UPDATE SET used=used+1 WHERE used < ? RETURNING used").bind(feature, monthKey(now), cap).first();
  return !!r;
}
