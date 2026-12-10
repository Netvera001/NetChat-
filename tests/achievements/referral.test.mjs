import * as M from "./mock.mjs"; import { syncAchievements } from "./ach.mjs"; import fs from "fs";
const cfg = JSON.parse(fs.readFileSync("/home/claude/nkwo/achievements-config.json"));
const ok = (c, t) => { console.log(c ? "ok  " : "FAIL", t); if (!c) process.exitCode = 1; };
M.store.set("user/A", { userFullname: "A" }); M.store.set("user/B", { referredBy: "A" }); M.store.set("user/C", { referredBy: "A" }); M.store.set("user/D", { });
let r = await syncAchievements({ db: {}, uid: "A", cfg, userDoc: {} });
ok(r.stats.invitesCredited === 2, "referrals = registered users whose referredBy is me (2), clicks/no-ref users not counted");
ok(r.unlocked.invites?.level === "bronze" && !r.unlocked.invites.history.silver, "invitation achievement: bronze at 1-2, not silver");
M.store.set("user/E", { referredBy: "A" }); M.tick(1000); r = await syncAchievements({ db: {}, uid: "A", cfg, userDoc: {} });
ok(r.stats.invitesCredited === 3 && r.unlocked.invites.level === "silver", "third referral -> silver");
r = await syncAchievements({ db: {}, uid: "D", cfg, userDoc: {} }); ok(r.stats.invitesCredited === 0 && !r.unlocked.invites, "user with no referrals gets nothing");
// link builder
const src = fs.readFileSync("/home/claude/nkwo/netchat-complete.js", "utf8"); const m = src.match(/const PUBLIC_SITE = .*?;\nfunction inviteLink[\s\S]*?\n/);
const inviteLink = new Function(m[0] + "return inviteLink;")();
ok(inviteLink("nc11003325615") === "https://netvera001.github.io/NetChat-/index.html?ref=NC11003325615", "invite link uses the GitHub Pages site, uppercase ID, no localhost");
