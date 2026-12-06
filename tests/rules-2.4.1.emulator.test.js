/* Firebase Emulator tests for the v2.4.1 rule changes.
 * NOT EXECUTED when this package was produced (no Firebase CLI / network in the build sandbox).
 * Run:  npm i -D @firebase/rules-unit-testing firebase
 *       firebase emulators:exec --only firestore "node tests/rules-2.4.1.emulator.test.js"
 */
const { initializeTestEnvironment, assertSucceeds, assertFails } = require("@firebase/rules-unit-testing");
const { doc, setDoc, updateDoc, getDoc, deleteField, Timestamp } = require("firebase/firestore");
const fs = require("fs");
(async () => {
  const env = await initializeTestEnvironment({ projectId: "netchat-rules", firestore: { rules: fs.readFileSync("firestore.rules", "utf8") } });
  const ctx = (uid) => env.authenticatedContext(uid, { email: `${uid}@x.com`, email_verified: true }).firestore();
  const poll = (extra = {}) => ({ senderId: "alice", type: "poll", text: "", media: [], status: "sent", timestamp: Timestamp.now(), pollVotes: {}, poll: { question: "Q?", options: [{ id: "option_1", text: "a" }, { id: "option_2", text: "b" }, { id: "option_3", text: "c" }], multiple: false, closesAt: null, closed: false, ...extra } });
  await env.withSecurityRulesDisabled(async (c) => {
    const d = c.firestore();
    await setDoc(doc(d, "chats/g1"), { participants: ["alice", "bob", "carol"], isGroup: true, createdBy: "alice", admins: ["alice"] });
    await setDoc(doc(d, "chats/g1/messages/single"), poll());
    await setDoc(doc(d, "chats/g1/messages/multi"), poll({ multiple: true }));
    await setDoc(doc(d, "chats/g1/messages/future"), poll({ closesAt: Timestamp.fromMillis(Date.now() + 3600e3) }));
    await setDoc(doc(d, "chats/g1/messages/past"), poll({ closesAt: Timestamp.fromMillis(Date.now() - 3600e3) }));
    await setDoc(doc(d, "chats/g1/messages/closed"), poll({ closed: true }));
    await setDoc(doc(d, "user/dave"), { userFullname: "Dave", privacy: { grpInv: "Nobody" } });
    await setDoc(doc(d, "user/erin"), { userFullname: "Erin", privacy: { grpInv: "Everyone" } });
  });
  const bob = ctx("bob"), carol = ctx("carol"), outsider = ctx("mallory");
  const m = (db, id) => doc(db, "chats/g1/messages/" + id);
  const T = [];
  const t = (name, fn) => T.push([name, fn]);
  t("single: vote one option", () => assertSucceeds(updateDoc(m(bob, "single"), { "pollVotes.bob": "option_2" })));
  t("single: change vote", async () => { await updateDoc(m(bob, "single"), { "pollVotes.bob": "option_1" }); await assertSucceeds(updateDoc(m(bob, "single"), { "pollVotes.bob": "option_3" })); });
  t("single: retract vote (deleteField)", async () => { await updateDoc(m(bob, "single"), { "pollVotes.bob": "option_1" }); await assertSucceeds(updateDoc(m(bob, "single"), { "pollVotes.bob": deleteField() })); });
  t("single: null is rejected", () => assertFails(updateDoc(m(bob, "single"), { "pollVotes.bob": null })));
  t("single: list is rejected", () => assertFails(updateDoc(m(bob, "single"), { "pollVotes.bob": ["option_1"] })));
  t("single: invented option rejected", () => assertFails(updateDoc(m(bob, "single"), { "pollVotes.bob": "option_9" })));
  t("single: option beyond this poll's count rejected", () => assertFails(updateDoc(m(bob, "single"), { "pollVotes.bob": "option_4" })));
  t("cannot vote as someone else", () => assertFails(updateDoc(m(bob, "single"), { "pollVotes.carol": "option_1" })));
  t("cannot touch poll definition", () => assertFails(updateDoc(m(bob, "single"), { "poll.question": "hacked" })));
  t("non-member cannot vote", () => assertFails(updateDoc(m(outsider, "single"), { "pollVotes.mallory": "option_1" })));
  t("multi: list of valid ids", () => assertSucceeds(updateDoc(m(carol, "multi"), { "pollVotes.carol": ["option_1", "option_3"] })));
  t("multi: invalid id in list rejected", () => assertFails(updateDoc(m(carol, "multi"), { "pollVotes.carol": ["option_1", "x"] })));
  t("multi: string rejected", () => assertFails(updateDoc(m(carol, "multi"), { "pollVotes.carol": "option_1" })));
  t("multi: more answers than options rejected", () => assertFails(updateDoc(m(carol, "multi"), { "pollVotes.carol": ["option_1", "option_2", "option_3", "option_1"] })));
  t("open timestamp poll accepts vote", () => assertSucceeds(updateDoc(m(bob, "future"), { "pollVotes.bob": "option_1" })));
  t("expired timestamp poll rejects vote", () => assertFails(updateDoc(m(bob, "past"), { "pollVotes.bob": "option_1" })));
  t("closed flag rejects vote", () => assertFails(updateDoc(m(bob, "closed"), { "pollVotes.bob": "option_1" })));
  t("poll creation with <2 options rejected", () => assertFails(setDoc(m(ctx("alice"), "bad"), { ...poll(), poll: { question: "Q", options: [{ id: "option_1", text: "a" }] } })));
  t("valid poll creation accepted", () => assertSucceeds(setDoc(m(ctx("alice"), "good"), poll())));
  t("expiresAt as string rejected on create", () => assertFails(setDoc(m(ctx("alice"), "e1"), { senderId: "alice", text: "hi", media: [], status: "sent", timestamp: Timestamp.now(), expiresAt: "2030-01-01" })));
  t("expiresAt as timestamp accepted on create", () => assertSucceeds(setDoc(m(ctx("alice"), "e2"), { senderId: "alice", text: "hi", media: [], status: "sent", timestamp: Timestamp.now(), expiresAt: Timestamp.fromMillis(Date.now() + 1000) })));
  t("group invite: adding a 'Nobody' user is rejected", () => assertFails(updateDoc(doc(ctx("alice"), "chats/g1"), { participants: ["alice", "bob", "carol", "dave"] })));
  t("group invite: adding an 'Everyone' user is accepted", () => assertSucceeds(updateDoc(doc(ctx("alice"), "chats/g1"), { participants: ["alice", "bob", "carol", "erin"] })));
  t("achievements are not client-writable", () => assertFails(setDoc(doc(ctx("bob"), "user/bob/achievements/state"), { unlocked: { messages: { level: "diamond" } } })));
  t("appStats are not client-writable", () => assertFails(setDoc(doc(ctx("bob"), "user/bob/appStats/progress"), { message: 99999 })));
  t("achievements are readable by owner only", async () => { await assertSucceeds(getDoc(doc(ctx("bob"), "user/bob/achievements/state"))); await assertFails(getDoc(doc(ctx("carol"), "user/bob/achievements/state"))); });
  t("invite claims are not client-accessible", () => assertFails(getDoc(doc(ctx("bob"), "inviteClaims/bob"))));
  const req = { uid: "bob", kind: "support", subject: "Help me", category: "other", description: "Something is wrong here", appVersion: "2.4.1", userAgent: "x", status: "open", createdAt: require("firebase/firestore").serverTimestamp() };
  t("support request: valid", () => assertSucceeds(setDoc(doc(bob, "supportRequests/r1"), req)));
  t("support request: spoofed uid rejected", () => assertFails(setDoc(doc(bob, "supportRequests/r2"), { ...req, uid: "carol" })));
  t("support request: bad category rejected", () => assertFails(setDoc(doc(bob, "supportRequests/r3"), { ...req, category: "nope" })));
  t("support request: others cannot read", async () => { await env.withSecurityRulesDisabled((c) => setDoc(doc(c.firestore(), "supportRequests/r9"), { ...req, createdAt: Timestamp.now() })); await assertFails(getDoc(doc(carol, "supportRequests/r9"))); });
  let failed = 0;
  for (const [name, fn] of T) { try { await fn(); console.log("ok   -", name); } catch (e) { failed++; console.log("FAIL -", name, "\n      ", e.message.split("\n")[0]); } }
  await env.cleanup();
  console.log(`${T.length - failed}/${T.length} passed`); process.exit(failed ? 1 : 0);
})();
