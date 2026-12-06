/* Cheap, accurate statistics. Uses Firestore COUNT aggregation queries: Firestore bills
 * 1 document read per 1,000 index entries counted (minimum 1), so counting 5,000 users costs 5 reads,
 * not 5,000. No collection is ever downloaded just to be counted. */
import { F, R, db, rtdb, dayStart } from "./admin-core.js";

export async function cnt(q) { return (await F.getCountFromServer(q)).data().count; }
export const col = (n) => F.collection(db, n);

/** Number of users flagged online in Realtime Database presence (indexed query, no full download).
 * Approximate: a browser that vanished without onDisconnect firing can stay "online" until cleaned up. */
export async function onlineCount() {
  try {
    const snap = await R.get(R.query(R.ref(rtdb, "presence"), R.orderByChild("online"), R.equalTo(true)));
    return snap.exists() ? Object.keys(snap.val()).length : 0;
  } catch (e) {   // indexed query unavailable: fall back to reading the (small) presence node once
    const snap = await R.get(R.ref(rtdb, "presence"));
    return snap.exists() ? Object.values(snap.val()).filter((p) => p && p.online === true).length : 0;
  }
}

/** Counts per bucket (days) for a timestamp field. One count query per bucket (≥1 read each). */
export async function bucketCounts(collName, field, days, step = 1) {
  const end = dayStart(new Date()); end.setDate(end.getDate() + 1);
  const buckets = [];
  for (let i = Math.ceil(days / step) - 1; i >= 0; i--) {
    const to = new Date(end); to.setDate(to.getDate() - i * step);
    const from = new Date(to); from.setDate(from.getDate() - step);
    buckets.push({ from, to, label: from.toLocaleDateString([], { month: "short", day: "numeric" }) });
  }
  const out = await Promise.all(buckets.map(async (b) => ({
    label: b.label, from: b.from,
    value: await cnt(F.query(col(collName), F.where(field, ">=", F.Timestamp.fromDate(b.from)), F.where(field, "<", F.Timestamp.fromDate(b.to))))
  })));
  return out;
}
