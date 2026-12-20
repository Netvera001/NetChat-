/* NetChat — growth statistics + verification-challenge maths, shared by the app and the Administration System.
 *
 * Where the numbers come from (all REAL records, nothing is invented):
 *   user       -> user documents whose referredBy == the inviter (the EXISTING invitation/referral system), createdAt
 *   channel    -> channels/{id}/followers (current) + followEvents (create-only history)
 *   group      -> chats/{id}.participants (current) + chats/{id}/joins (create-only history)
 *   community  -> communities/{id}/members (current) + joinEvents (create-only history)
 *
 * Spark limitation (stated, not hidden): there is no server to aggregate or to run timers. Counts are computed by whoever
 * opens the screen, from records whose creation is constrained by Firestore rules (a join event can only be written in
 * the same batch that really adds the person, id == person, create-only, never deleted). A client therefore cannot write
 * a progress number, but this is NOT a tamper-proof aggregate: an administrator must still review before verifying.
 */
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

export const DAY = 86400000;
/* Group/community join events exist only from the day this feature shipped; earlier history is "unavailable", not zero. */
export const TRACKING_SINCE = Date.parse("2026-12-09T00:00:00Z");
export const ENTITY_TYPES = ["user", "channel", "group", "community"];
export const entityKey = (type, id) => `${type}_${id}`;
export const TYPE_LABEL = { user: "User", channel: "Channel", group: "Group", community: "Community" };
export const NOUN = { user: "registrations", channel: "followers", group: "members", community: "members" };
const ms = (t) => (t && t.toMillis ? t.toMillis() : t instanceof Date ? t.getTime() : typeof t === "number" ? t : t ? new Date(t).getTime() : 0);
const ts = (n) => F.Timestamp.fromMillis(n);
const dayStart = (n) => { const d = new Date(n); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** A retry's deadline is never stored: it is always startsAt + durationHours (so a client cannot choose it). */
export const normChallenge = (ch) => ch && !ch.deadline && ch.startsAt && ch.durationHours ? { ...ch, deadline: ts(ms(ch.startsAt) + ch.durationHours * 3600000) } : ch;

export function createGrowth(db) {
  const col = (...p) => F.collection(db, ...p);
  const countOf = async (q) => (await F.getCountFromServer(q)).data().count;
  const isIndexErr = (e) => e && (e.code === "failed-precondition" || /index/i.test(e.message || ""));

  /** Event query descriptor for an entity: where the timestamped "new X" records live. */
  function eventSource(type, id) {
    if (type === "user") return { q: () => col("user"), eq: ["referredBy", "==", id], field: "createdAt", users: true };
    if (type === "channel") return { q: () => col("channels", id, "followEvents"), field: "followedAt" };
    if (type === "group") return { q: () => col("chats", id, "joins"), field: "joinedAt" };
    if (type === "community") return { q: () => col("communities", id, "joinEvents"), field: "joinedAt" };
    throw new Error("Unknown entity type " + type);
  }

  /** Number of NEW people recorded in [fromMs, toMs] (toMs optional). Never counts anything outside that window. */
  async function countBetween(type, id, fromMs, toMs = 0) {
    const s = eventSource(type, id);
    const base = s.q(), cons = [];
    if (s.eq) cons.push(F.where(...s.eq));
    cons.push(F.where(s.field, ">=", ts(fromMs)));
    if (toMs) cons.push(F.where(s.field, "<=", ts(toMs)));
    try { return await countOf(F.query(base, ...cons)); }
    catch (e) {
      if (!(s.users && isIndexErr(e))) throw e;
      // No composite index yet (user referrals): count from the inviter's referred users instead (bounded).
      const snap = await F.getDocs(F.query(base, F.where(...s.eq), F.limit(3000)));
      return snap.docs.filter((d) => { const t = ms(d.data()[s.field]); return t >= fromMs && (!toMs || t <= toMs); }).length;
    }
  }

  /** Current totals. */
  async function total(type, id) {
    if (type === "user") return countOf(F.query(col("user"), F.where("referredBy", "==", id)));
    if (type === "channel") return countOf(col("channels", id, "followers"));
    if (type === "community") return countOf(col("communities", id, "members"));
    const s = await F.getDoc(F.doc(db, "chats", id));
    if (!s.exists()) throw Object.assign(new Error("Group not found"), { code: "not-found" });
    return (s.data().participants || []).length;
  }

  /** Active followers/members. Returns {value|null, note}. Honest about what can be measured. */
  async function active(type, id, days = 7) {
    const since = Date.now() - days * DAY;
    if (type === "channel") {
      const n = await countOf(F.query(col("channels", id, "followers"), F.where("lastSeenAt", ">=", ts(since))));
      return { value: n, note: `Followers who opened this channel in the last ${days} days.` };
    }
    if (type === "group") {
      try {
        const snap = await F.getDocs(F.query(col("chats", id, "messages"), F.where("timestamp", ">=", ts(since)), F.orderBy("timestamp", "desc"), F.limit(500)));
        const set = new Set(snap.docs.map((d) => d.data().senderId).filter(Boolean));
        return { value: set.size, note: `Distinct people who sent a message in the last ${days} days (latest ${snap.size} messages${snap.size >= 500 ? ", sample capped at 500" : ""}). Opening the app does not count.` };
      } catch (e) { return { value: null, note: "Only members of the group can measure message activity." }; }
    }
    if (type === "community") {
      try {
        const groups = await F.getDocs(col("communities", id, "groups"));
        const set = new Set(); let read = 0;
        for (const g of groups.docs.slice(0, 8)) {
          try {
            const snap = await F.getDocs(F.query(col("chats", g.id, "messages"), F.where("timestamp", ">=", ts(since)), F.orderBy("timestamp", "desc"), F.limit(300)));
            snap.docs.forEach((d) => d.data().senderId && set.add(d.data().senderId)); read++;
          } catch { /* a group this person is not in */ }
        }
        return read ? { value: set.size, note: `Distinct people who messaged in ${read} community group(s) you can read, last ${days} days.` } : { value: null, note: "No community group messages can be read by this account." };
      } catch (e) { return { value: null, note: "Community activity is not available to this account." }; }
    }
    return { value: null, note: "Not applicable for individual accounts." };
  }

  /** 30-day history, one bucket per local day. count === null means "no tracking existed" (unavailable, NOT zero). */
  async function history(type, id, days = 30) {
    const from = dayStart(Date.now() - (days - 1) * DAY), s = eventSource(type, id);
    const cons = [F.where(s.field, ">=", ts(from))]; if (s.eq) cons.unshift(F.where(...s.eq));
    let docs;
    try { docs = (await F.getDocs(F.query(s.q(), ...cons, F.limit(3000)))).docs; }
    catch (e) {
      if (!(s.users && isIndexErr(e))) throw e;
      docs = (await F.getDocs(F.query(s.q(), F.where(...s.eq), F.limit(3000)))).docs.filter((d) => ms(d.data()[s.field]) >= from);
    }
    const buckets = Array.from({ length: days }, (_, i) => { const t = from + i * DAY; return { day: t, count: (type === "group" || type === "community") && t + DAY <= TRACKING_SINCE ? null : 0 }; });
    docs.forEach((d) => { const i = Math.floor((dayStart(ms(d.data()[s.field])) - from) / DAY); if (buckets[i] && buckets[i].count !== null) buckets[i].count++; });
    return { buckets, capped: docs.length >= 3000 };
  }

  /** Everything the owner/admin screens show as NORMAL growth information (never a requirement). */
  async function stats(type, id) {
    const now = Date.now();
    const [tot, d1, d2, d7, d30, act, hist] = await Promise.all([
      total(type, id),
      countBetween(type, id, now - DAY), countBetween(type, id, now - 2 * DAY), countBetween(type, id, now - 7 * DAY), countBetween(type, id, now - 30 * DAY),
      active(type, id).catch(() => ({ value: null, note: "Activity could not be measured." })),
      history(type, id)
    ]);
    const partial = (type === "group" || type === "community") && now - 30 * DAY < TRACKING_SINCE;
    return { total: tot, d1, d2, d7, d30, active: act, history: hist, trackingSince: partial ? TRACKING_SINCE : null };
  }

  /* ---------------- challenges ---------------- */
  const TERMINAL = ["cancelled", "replaced", "retry_declined", "completed", "expired"];

  /** Challenge progress = carried-over base + qualifying NEW activity recorded inside [startsAt, min(now, deadline)]. */
  async function progressOf(ch, now = Date.now()) {
    ch = normChallenge(ch);
    const start = ms(ch.startsAt), end = Math.min(now, ms(ch.deadline) || now);
    if (!start || now < start) return ch.baseProgress || 0;
    return (ch.baseProgress || 0) + await countBetween(ch.entityType, ch.entityId, start, end);
  }

  /** Measure the optional activity requirement (message counts for groups, active followers for channels). */
  async function activityOf(ch, now = Date.now()) {
    ch = normChallenge(ch);
    const a = ch.activity; if (!a || !a.min) return null;
    const since = ms(ch.startsAt) || now, end = Math.min(now, ms(ch.deadline) || now);
    try {
      let value = null;
      if (ch.entityType === "channel") value = await countOf(F.query(col("channels", ch.entityId, "followers"), F.where("lastSeenAt", ">=", ts(since))));
      else if (ch.entityType === "group") value = await countOf(F.query(col("chats", ch.entityId, "messages"), F.where("timestamp", ">=", ts(since)), F.where("timestamp", "<=", ts(end))));
      else if (ch.entityType === "community") {
        const groups = await F.getDocs(col("communities", ch.entityId, "groups")); value = 0;
        for (const g of groups.docs.slice(0, 8)) { try { value += await countOf(F.query(col("chats", g.id, "messages"), F.where("timestamp", ">=", ts(since)), F.where("timestamp", "<=", ts(end)))); } catch { /* not readable */ } }
      }
      return value == null ? { value: null, min: a.min, ok: null } : { value, min: a.min, ok: value >= a.min };
    } catch (e) { return { value: null, min: a.min, ok: null }; }
  }

  /** Effective state, derived live from the records so it is correct even before an admin persists the transition. */
  function derive(ch, progress, activity, now = Date.now()) {
    ch = normChallenge(ch);
    const target = ch.target || 0, snap = ch.result && typeof ch.result.progress === "number" ? ch.result.progress : null;
    const out = { status: ch.status, label: "", progress: snap != null && TERMINAL.includes(ch.status) ? snap : progress, target, activity, persisted: ch.status };
    if (ch.status === "retry_offered") out.progress = ch.baseProgress || 0;
    else if (!TERMINAL.includes(ch.status)) {
      const start = ms(ch.startsAt), deadline = ms(ch.deadline);
      const reached = progress >= target, actOk = !activity || activity.ok === true;
      if (start && now < start) out.status = "scheduled";
      else if (reached && actOk) out.status = "completed";
      else if (deadline && now > deadline) out.status = "expired";
      else out.status = "active";
    }
    out.remaining = Math.max(0, target - out.progress);
    out.pct = target ? Math.min(100, Math.floor((out.progress / target) * 100)) : 0;
    out.label = { scheduled: "Scheduled", active: "Active", completed: "Completed", expired: "Expired", cancelled: "Cancelled", replaced: "Replaced", retry_offered: "Retry offered", retry_declined: "Retry declined" }[out.status] || out.status;
    return out;
  }

  async function evaluate(ch, now = Date.now()) {
    const terminal = TERMINAL.includes(ch.status) || ch.status === "retry_offered";
    const progress = terminal ? (ch.result && typeof ch.result.progress === "number" ? ch.result.progress : (ch.baseProgress || 0)) : await progressOf(ch, now);
    const activity = terminal ? null : await activityOf(ch, now);
    return derive(ch, progress, activity, now);
  }

  /** Write helpers so a join is recorded ONLY together with the real membership change (rules enforce the same). */
  async function groupJoinEventRefs(chatId, uids) {
    const out = [];
    for (const uid of uids) { const r = F.doc(db, "chats", chatId, "joins", uid); if (!(await F.getDoc(r)).exists()) out.push(r); }
    return out;
  }
  async function addGroupMembers(chatId, uids, chatFields, me) {
    const refs = await groupJoinEventRefs(chatId, uids);
    const b = F.writeBatch(db);
    b.update(F.doc(db, "chats", chatId), chatFields);
    refs.forEach((r) => b.set(r, { uid: r.id, joinedAt: F.serverTimestamp(), addedBy: me }));
    await b.commit();
  }

  return { countBetween, total, active, history, stats, progressOf, activityOf, derive, evaluate, addGroupMembers, eventSource };
}

/* App usage: window.NFGrowth is created lazily once the app's Firestore instance exists. */
if (typeof window !== "undefined") {
  Object.defineProperty(window, "NFGrowth", { configurable: true, get() { const db = window.netChatDB; if (!db) return undefined; if (!window.__nfGrowth) window.__nfGrowth = createGrowth(db); return window.__nfGrowth; } });
}
