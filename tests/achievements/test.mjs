import * as M from "./mock.mjs"; import { syncAchievements, profileStatus, NUMERIC } from "./ach.mjs";
import fs from "fs"; const cfg = JSON.parse(fs.readFileSync("/home/claude/nkwo/achievements-config.json"));
const uid = "U1", db = {}; const A = (c, t) => { if (!c) { console.log("FAIL", t); process.exitCode = 1; } else console.log("ok  ", t); };
// profile detection
A(profileStatus({ userFullname: "Ann", profileImage: "", about: "  " }).missing.join() === "photo,about", "profile: only missing fields requested");
A(profileStatus({ userFullname: "Ann", profileImage: "x", about: "hi" }).steps === 3, "profile: complete detected");
// data
const day = 864e5, t0 = Date.parse("2026-01-01T10:00:00Z");
M.store.set("chats/c1", { participants: [uid, "U2"], isGroup: false });
M.store.set("chats/g1", { participants: [uid, "U2", "U3"], isGroup: true, createdBy: uid });
let n = 0; const msg = (chat, o) => M.store.set(`chats/${chat}/messages/m${n++}`, { senderId: uid, timestamp: { ms: t0 + o.d * day }, ...o.f });
msg("c1", { d: 0, f: { text: "a" } }); msg("c1", { d: 1, f: { text: "b", replyTo: { id: "x" } } }); msg("g1", { d: 2, f: { media: [{ resourceType: "image" }, { resourceType: "audio" }] } });
msg("g1", { d: 3, f: { poll: { question: "q" } } }); M.store.set("chats/c1/messages/other", { senderId: "U2", timestamp: { ms: t0 }, reactions: { U1: "👍" }, starredBy: [uid], pollVotes: { U1: ["o1"] } });
M.store.set("user/U1/contacts/U2", { status: "accepted" });
const ud = { userFullname: "Ann", profileImage: "https://x/y.jpg", about: "hello", privacy: { lastSeen: "Nobody", pfp: "Everyone", readReceipts: true, typing: true, grpInv: "Everyone" } };
let r = await syncAchievements({ db, uid, cfg, userDoc: ud }); let s = r.stats;
A(s.messagesSent === 4 && s.repliesSent === 1 && s.mediaPhotos === 1 && s.mediaVoice === 1 && s.pollsCreated === 1, "messages/replies/media/polls derived");
A(s.groupMessages === 2 && s.directChats === 1 && s.groupsJoined === 1 && s.groupsCreated === 1 && s.largestGroup === 3, "chat metrics");
A(s.reactionsGiven === 1 && s.starsGiven === 1 && s.pollVotes === 1 && s.contacts === 1, "reactions/stars/votes/contacts");
A(s.activeDays === 4 && s.bestStreak === 4, "active days and streak from message dates");
A(s.profileSteps === 3 && r.unlocked.profile?.level === "gold", "Make It Yours unlocks gold from real profile");
A(s.privacyConfigured === 1 && r.unlocked.privacy?.level === "bronze", "privacy: only non-default values count");
A(r.unlocked.messages?.level === "bronze" && !r.unlocked.invites && !r.unlocked.archive, "no invite/archive unlock without data");
const stamp = r.unlocked.messages.history.bronze;
// second sync later: no double counting, dates preserved, stats never fall
M.tick(5000); M.store.delete("chats/c1/messages/other"); M.store.delete("user/U1/contacts/U2");
r = await syncAchievements({ db, uid, cfg, userDoc: ud }); s = r.stats;
A(s.messagesSent === 4, "incremental scan does not double count"); A(s.contacts === 1 && s.reactionsGiven === 1, "stats never decrease");
A(r.unlocked.messages.history.bronze === stamp, "unlock date preserved");
msg("c1", { d: 4, f: { text: "new" } }); r = await syncAchievements({ db, uid, cfg, userDoc: ud });
A(r.stats.messagesSent === 5 && r.stats.bestStreak === 5, "new message picked up incrementally");
// partial profile
const r2 = await syncAchievements({ db, uid: "U9", cfg, userDoc: { userFullname: "Bo" } });
A(r2.stats.profileSteps === 1 && r2.unlocked.profile?.level === "bronze" && !r2.unlocked.profile.history.gold, "partial profile only bronze");
