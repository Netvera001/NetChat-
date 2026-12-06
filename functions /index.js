/**
 * NetChat Cloud Functions — achievements + invitations.
 * REQUIRES the Firebase Blaze (pay-as-you-go) plan. Not deployed or tested by the author.
 *
 * Only metrics that can be derived reliably from the current data model are computed
 * (see METRICS below). Every other metric in achievements-config.json stays at 0 until
 * a computation is added here; the app never invents progress.
 */
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const crypto = require("crypto");
const config = require("./achievements-config.json");

initializeApp();
const db = getFirestore();
const need = (req) => { if (!req.auth) throw new HttpsError("unauthenticated", "Sign in first."); return req.auth.uid; };
const count = async (q) => (await q.count().get()).data().count;

const METRICS = {
  messagesSent: (uid) => count(db.collectionGroup("messages").where("senderId", "==", uid)),
  directChats: (uid) => count(db.collection("chats").where("participants", "array-contains", uid).where("isGroup", "==", false)),
  groupsJoined: (uid) => count(db.collection("chats").where("participants", "array-contains", uid).where("isGroup", "==", true)),
  invitesCredited: (uid) => count(db.collection("inviteClaims").where("inviter", "==", uid).where("status", "==", "credited"))
};

async function creditInviteIfReady(uid) {
  const ref = db.doc(`inviteClaims/${uid}`), snap = await ref.get();
  if (!snap.exists || snap.data().status !== "pending") return snap.exists ? snap.data().status : null;
  const user = await require("firebase-admin/auth").getAuth().getUser(uid);
  const sent = await count(db.collectionGroup("messages").where("senderId", "==", uid));
  if (user.emailVerified && sent >= 1) { await ref.update({ status: "credited", creditedAt: FieldValue.serverTimestamp() }); return "credited"; }
  return "pending";
}

async function sync(uid) {
  const inviteClaim = await creditInviteIfReady(uid).catch(() => null);
  const stats = {};
  for (const [k, fn] of Object.entries(METRICS)) stats[k] = await fn(uid);
  const existing = {};
  (await db.collection(`user/${uid}/achievements`).get()).forEach((d) => (existing[d.id] = d.data()));
  const unlocked = {}, batch = db.batch(); let tiersUnlocked = 0, tiersTotal = 0, started = 0;
  for (const a of config.achievements) {
    const v = Number(stats[a.metric] || 0); tiersTotal += a.tiers.length;
    const prev = existing[a.id] || { history: {} }, history = { ...(prev.history || {}) }; let level = null;
    for (const t of a.tiers) if (v >= t.goal) { level = t.level; tiersUnlocked++; if (!history[t.level]) history[t.level] = Date.now(); }
    if (v > 0) started++;
    if (level) { unlocked[a.id] = { level, history }; batch.set(db.doc(`user/${uid}/achievements/${a.id}`), { level, history, updatedAt: FieldValue.serverTimestamp() }); }
  }
  batch.set(db.doc(`user/${uid}/appStats/summary`), { ...stats, updatedAt: FieldValue.serverTimestamp() });
  await batch.commit();
  return { stats, unlocked, summary: { tiersUnlocked, tiersTotal, achievementsStarted: started, achievementsTotal: config.achievements.length }, inviteClaim };
}

exports.syncAchievements = onCall((req) => sync(need(req)));

exports.getInviteCode = onCall(async (req) => {
  const uid = need(req), ref = db.doc(`inviteCodes/${uid}`), s = await ref.get();
  let code = s.exists ? s.data().code : null;
  if (!code) { code = crypto.randomBytes(5).toString("hex"); await ref.set({ code, uid, createdAt: FieldValue.serverTimestamp() }); await db.doc(`inviteCodeIndex/${code}`).set({ uid }); }
  const claims = await db.collection("inviteClaims").where("inviter", "==", uid).get();
  let credited = 0, pending = 0; claims.forEach((d) => (d.data().status === "credited" ? credited++ : d.data().status === "pending" && pending++));
  return { code, credited, pending };
});

exports.registerInvite = onCall(async (req) => {
  const uid = need(req), code = String((req.data && req.data.code) || "");
  if (!/^[a-f0-9]{10}$/.test(code)) throw new HttpsError("invalid-argument", "Invalid invite code.");
  const idx = await db.doc(`inviteCodeIndex/${code}`).get();
  if (!idx.exists) throw new HttpsError("not-found", "Invite code not found.");
  if (idx.data().uid === uid) throw new HttpsError("failed-precondition", "You cannot invite yourself.");
  const ref = db.doc(`inviteClaims/${uid}`);
  if ((await ref.get()).exists) throw new HttpsError("failed-precondition", "An invitation was already registered.");
  await ref.set({ inviter: idx.data().uid, status: "pending", createdAt: FieldValue.serverTimestamp() });
  return { ok: true };
});
