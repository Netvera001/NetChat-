/* NetChat achievements — Spark-plan engine (no Cloud Functions).
 * Stats are DERIVED from real records the signed-in user can read (their chats, messages, contacts, calls, profile),
 * saved to Firestore (user/{uid}/appStats/summary) and unlocks to user/{uid}/achievements/{id}.
 * Firestore rules enforce: owner-only, monotonic stats, server-time unlock dates that can't be edited,
 * an unlock needs the saved stat to reach the goal, and "Make It Yours" is checked against the real profile.
 * Honest limit: without a trusted server, a technical user can still write inflated stats for themselves. */
import * as F from "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";

export const NUMERIC = ["profileSteps", "messagesSent", "repliesSent", "reactionsGiven", "mediaPhotos", "mediaVideos", "mediaVoice", "mediaFiles",
  "directChats", "contacts", "groupsJoined", "groupsCreated", "largestGroup", "groupMessages", "pollsCreated", "pollVotes", "activeDays",
  "bestStreak", "invitesCredited", "callsPlaced", "statusesPosted", "starsGiven", "communitiesCreated", "archiveCycle", "privacyConfigured"];
const PRIVACY_DEFAULTS = { lastSeen: "Everyone", pfp: "Everyone", readReceipts: true, typing: true, grpInv: "Everyone" };
const has = (v) => typeof v === "string" && v.trim().length > 0;
const ms = (t) => (t?.toMillis ? t.toMillis() : t ? new Date(t).getTime() || 0 : 0);
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
const step = async (name, fn) => { try { return await fn(); } catch (e) { if (!e.step) e.step = name; throw e; } };
const cnt = async (q) => { try { return (await Promise.race([F.getCountFromServer(q), new Promise((_, no) => setTimeout(() => no({ code: "timeout" }), 8000))])).data().count; } catch (e) { console.warn("count failed", e.code); return null; } };

export function profileStatus(u = {}) {
  const name = has(u.userFullname), photo = has(u.profileImage), about = has(u.about);
  return { name, photo, about, steps: [name, photo, about].filter(Boolean).length, missing: [!name && "name", !photo && "photo", !about && "about"].filter(Boolean) };
}
function streak(days) {
  const s = [...new Set(days)].sort(); let best = 0, run = 0, prev = 0;
  for (const d of s) { const t = Date.parse(d + "T00:00:00Z"); run = prev && t - prev === 864e5 ? run + 1 : 1; prev = t; best = Math.max(best, run); }
  return best;
}

async function scanMessages(db, uid, chats, wm) {
  const r = { messagesSent: 0, repliesSent: 0, mediaPhotos: 0, mediaVideos: 0, mediaVoice: 0, mediaFiles: 0, pollsCreated: 0, groupMessages: 0, days: [], wm };
  await Promise.all(chats.map(async (c) => { // all chats at once, not one after another
    let snap;
    const col = F.collection(db, "chats", c.id, "messages");
    try { snap = await F.getDocs(F.query(col, F.where("senderId", "==", uid), F.where("timestamp", ">", new Date(wm)), F.orderBy("timestamp", "asc"))); }
    catch (e) {
      if (e.code !== "failed-precondition") throw Object.assign(new Error("scan failed"), { code: e.code, chat: c.id });
      // Index not deployed yet: read all of my messages in this chat (equality filter needs no index) and filter by time here.
      try { const all = await F.getDocs(F.query(col, F.where("senderId", "==", uid))); snap = { forEach: (fn) => all.forEach((d) => { if (ms(d.data().timestamp) > wm) fn(d); }) }; }
      catch (e2) { throw Object.assign(new Error("scan failed"), { code: e2.code, chat: c.id }); }
    }
    snap.forEach((d) => {
      const m = d.data(); if (m.type === "system" || m.broadcast) return;
      const t = ms(m.timestamp); if (!t) return;
      r.messagesSent++; if (m.replyTo) r.repliesSent++; if (m.poll?.question) r.pollsCreated++;
      if (c.data().isGroup) r.groupMessages++;
      for (const x of Array.isArray(m.media) ? m.media : []) {
        if (x.resourceType === "image") r.mediaPhotos++; else if (x.resourceType === "video") r.mediaVideos++;
        else if (x.resourceType === "audio") r.mediaVoice++; else r.mediaFiles++;
      }
      r.days.push(dayKey(t)); r.wm = Math.max(r.wm, t);
    });
  }));
  return r;
}

/** Last saved totals only: two quick reads. */
export async function savedAchievements({ db, uid, cfg }) {
  const stats = (await F.getDoc(F.doc(db, "user", uid, "appStats", "summary"))).data() || {};
  const unlocked = {}; let tiersUnlocked = 0, tiersTotal = 0, started = 0;
  const saved = {}; (await F.getDocs(F.collection(db, "user", uid, "achievements"))).forEach((d) => (saved[d.id] = d.data()));
  for (const a of cfg.achievements) {
    const history = {}; let level = null;
    for (const t of a.tiers) { tiersTotal++; const at = ms(saved[a.id]?.[t.level + "At"]); if (at) { history[t.level] = at; level = t.level; tiersUnlocked++; } }
    if (level) unlocked[a.id] = { level, history };
    if (Number(stats[a.metric] || 0) > 0) started++;
  }
  return { stats, unlocked, summary: { tiersUnlocked, tiersTotal, achievementsStarted: started, achievementsTotal: cfg.achievements.length } };
}

/** Derives stats, saves them and any newly earned unlocks. Returns what the screen needs. */
export async function syncAchievements({ db, uid, cfg, userDoc }) {
  const sumRef = F.doc(db, "user", uid, "appStats", "summary");
  const chats = await step("read your chats", async () => (await F.getDocs(F.query(F.collection(db, "chats"), F.where("participants", "array-contains", uid)))).docs);
  const unavailable = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const cur = await step("read saved stats", async () => (await F.getDoc(sumRef)).data() || {});
    const wm = Number(cur.wm || 0);
    const scan = await step("read your messages", () => scanMessages(db, uid, chats, wm));
    const live = {};
    live.profileSteps = profileStatus(userDoc).steps;
    live.directChats = chats.filter((c) => !c.data().isGroup).length;
    const groups = chats.filter((c) => c.data().isGroup);
    live.groupsJoined = groups.length;
    live.groupsCreated = groups.filter((c) => c.data().createdBy === uid).length;
    live.largestGroup = Math.max(0, ...groups.map((c) => (c.data().participants || []).length));
    const pr = userDoc?.privacy || {};
    live.privacyConfigured = Object.keys(PRIVACY_DEFAULTS).filter((k) => k in pr && pr[k] !== PRIVACY_DEFAULTS[k]).length;
    const [contacts, calls, statuses, comms, invites] = await Promise.all([
      cnt(F.collection(db, "user", uid, "contacts")),
      cnt(F.query(F.collection(db, "calls"), F.where("offer.callerId", "==", uid))),
      cnt(F.collection(db, "user", uid, "statuses")),
      cnt(F.query(F.collection(db, "user", uid, "communityMemberships"), F.where("role", "==", "owner"))),
      cnt(F.query(F.collection(db, "user"), F.where("referredBy", "==", uid)))
    ]);
    Object.assign(live, { contacts, callsPlaced: calls, statusesPosted: statuses, communitiesCreated: comms, invitesCredited: invites });
    let reacts = 0, votes = 0, stars = 0, ok = true;
    await Promise.all(chats.map(async (c) => {
      const col = F.collection(db, "chats", c.id, "messages");
      const [a, b, s] = await Promise.all([
        cnt(F.query(col, F.where(new F.FieldPath("reactions", uid), ">", ""))),
        cnt(F.query(col, F.where(new F.FieldPath("pollVotes", uid), ">", ""))),
        cnt(F.query(col, F.where(new F.FieldPath("stars", uid), "==", true)))]);
      if (a === null || b === null || s === null) ok = false; else { reacts += a; votes += b; stars += s; }
    }));
    if (ok) Object.assign(live, { reactionsGiven: reacts, pollVotes: votes, starsGiven: stars });
    const next = { ...cur }; delete next.updatedAt;
    for (const k of ["messagesSent", "repliesSent", "mediaPhotos", "mediaVideos", "mediaVoice", "mediaFiles", "pollsCreated", "groupMessages"]) next[k] = Number(cur[k] || 0) + scan[k];
    for (const [k, v] of Object.entries(live)) if (v !== null && v !== undefined) next[k] = Math.max(Number(cur[k] || 0), v);   // never goes down
    const days = [...new Set([...(cur.daysList || []), ...scan.days])].sort().slice(-400);
    next.daysList = days; next.activeDays = Math.max(Number(cur.activeDays || 0), days.length); next.bestStreak = Math.max(Number(cur.bestStreak || 0), streak(days));
    next.wm = scan.wm;
    for (const k of NUMERIC) next[k] = Number(next[k] || 0);
    const existing = {}; await step("read saved achievements", async () => (await F.getDocs(F.collection(db, "user", uid, "achievements"))).forEach((d) => (existing[d.id] = d.data())));
    const newly = [];
    for (const a of cfg.achievements) for (const t of a.tiers) if (!existing[a.id]?.[t.level + "At"] && next[a.metric] >= t.goal) newly.push([a.id, t.level]);
    try {
      await F.runTransaction(db, async (tx) => {
        const fresh = (await tx.get(sumRef)).data() || {};
        if (Number(fresh.wm || 0) !== wm) throw Object.assign(new Error("changed"), { retry: true });
        tx.set(sumRef, { ...next, archiveCycle: Math.max(next.archiveCycle, Number(fresh.archiveCycle || 0)), updatedAt: F.serverTimestamp() });
      });
    } catch (e) { if (e.retry) continue; e.step = e.step || "save stats (appStats/summary)"; throw e; }
    // Unlocks are written AFTER the stats are committed, one achievement per write (the rules read the saved stat).
    const byId = {}; for (const [id, level] of newly) (byId[id] = byId[id] || {})[level + "At"] = F.serverTimestamp();
    for (const [id, fields] of Object.entries(byId)) {
      try { await F.setDoc(F.doc(db, "user", uid, "achievements", id), { ...fields, updatedAt: F.serverTimestamp() }, { merge: true }); }
      catch (e) { e.step = `save unlocked achievement "${id}"`; throw e; }
    }
    const fresh = {}; (await F.getDocs(F.collection(db, "user", uid, "achievements"))).forEach((d) => (fresh[d.id] = d.data()));
    const unlocked = {}; let tiersUnlocked = 0, tiersTotal = 0, started = 0;
    for (const a of cfg.achievements) {
      tiersTotal += a.tiers.length; if (next[a.metric] > 0) started++;
      const history = {}; let level = null;
      for (const t of a.tiers) { const at = ms(fresh[a.id]?.[t.level + "At"]); if (at) { history[t.level] = at; level = t.level; tiersUnlocked++; } }
      if (level) unlocked[a.id] = { level, history };
    }
    if (!ok) unavailable.push("reactions, poll votes and stars (a count query failed; showing last saved values)");
    return { stats: next, unlocked, summary: { tiersUnlocked, tiersTotal, achievementsStarted: started, achievementsTotal: cfg.achievements.length }, unavailable };
  }
  throw new Error("Achievements are syncing on another device. Try again in a moment.");
}

export async function recordArchiveRestore(db, uid) {
  try { await F.setDoc(F.doc(db, "user", uid, "appStats", "summary"), { archiveCycle: F.increment(1), updatedAt: F.serverTimestamp() }, { merge: true }); } catch (e) { console.warn("archive event skipped", e.code); }
}

/* ---- invitations: code = the inviter's NetChat ID; claim doc id = the invitee's uid (one claim each) ---- */
export async function claimInvite(db, auth, code) {
  const me = window.netChatLinkedDevice ? window.netChatAuthUser : auth.currentUser; if (!me?.emailVerified) throw Object.assign(new Error("Verify your email first."), { code: "unverified" });
  const q = await F.getDocs(F.query(F.collection(db, "user"), F.where("netChatID", "==", String(code).toUpperCase()), F.limit(1)));
  if (q.empty) throw Object.assign(new Error("Invite code not found."), { code: "not-found" });
  const inviter = q.docs[0].id; if (inviter === me.uid) throw Object.assign(new Error("You can't invite yourself."), { code: "self" });
  await F.setDoc(F.doc(db, "inviteClaims", me.uid), { inviter, createdAt: F.serverTimestamp() });
}
