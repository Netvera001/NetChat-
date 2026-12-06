/* Emulator tests for the NetChat Administration rules. NOT EXECUTED when written (no Firebase CLI/network in the build sandbox).
 * Run: npm i -D @firebase/rules-unit-testing firebase ; then, with OWNER_UID replaced by "owner" in a temp copy of firestore.rules:
 *   sed "s/REPLACE_WITH_OWNER_UID/owner/" firestore.rules > /tmp/rules.test && RULES=/tmp/rules.test firebase emulators:exec --only firestore "node tests/admin-rules.emulator.test.js"
 */
const { initializeTestEnvironment, assertSucceeds, assertFails } = require("@firebase/rules-unit-testing");
const { doc, setDoc, getDoc, updateDoc, deleteDoc, serverTimestamp, Timestamp, collection, getDocs } = require("firebase/firestore");
const fs = require("fs");
(async () => {
  const env = await initializeTestEnvironment({ projectId: "netchat-admin-rules", firestore: { rules: fs.readFileSync(process.env.RULES || "firestore.rules", "utf8") } });
  const ctx = (uid) => env.authenticatedContext(uid, { email: `${uid}@x.com`, email_verified: true }).firestore();
  await env.withSecurityRulesDisabled(async (c) => { const d = c.firestore();
    await setDoc(doc(d, "adminRoles/mod"), { role: "moderator", active: true });
    await setDoc(doc(d, "adminRoles/sup"), { role: "support", active: true });
    await setDoc(doc(d, "adminRoles/adm"), { role: "admin", active: true });
    await setDoc(doc(d, "user/victim"), { userFullname: "Victim" });
    await setDoc(doc(d, "reports/r1"), { reporterUid: "alice", targetUid: "victim", reason: "Spam", status: "submitted" });
    await setDoc(doc(d, "reports/r1/evidence/m1"), { messageId: "m1", senderId: "victim", text: "hi" });
    await setDoc(doc(d, "supportRequests/s1"), { uid: "alice", status: "open", kind: "support", subject: "abc", category: "other", description: "0123456789" });
    await setDoc(doc(d, "supportRequests/s1/replies/x"), { internal: true, body: "note" });
    await setDoc(doc(d, "supportRequests/s1/replies/y"), { internal: false, body: "hello" });
  });
  const owner = ctx("owner"), mod = ctx("mod"), sup = ctx("sup"), adm = ctx("adm"), alice = ctx("alice"), mallory = ctx("mallory");
  const T = [], t = (n, f) => T.push([n, f]);
  const rd = (d, p) => getDoc(doc(d, p));
  t("user cannot create own admin role", () => assertFails(setDoc(doc(mallory, "adminRoles/mallory"), { role: "admin", active: true, grantedBy: "mallory", updatedAt: serverTimestamp() })));
  t("owner can grant moderator", () => assertSucceeds(setDoc(doc(owner, "adminRoles/newmod"), { role: "moderator", active: true, grantedBy: "owner", updatedAt: serverTimestamp() })));
  t("admin cannot grant roles", () => assertFails(setDoc(doc(adm, "adminRoles/x"), { role: "admin", active: true, grantedBy: "adm", updatedAt: serverTimestamp() })));
  t("moderator cannot grant roles", () => assertFails(setDoc(doc(mod, "adminRoles/mod"), { role: "admin", active: true, grantedBy: "mod", updatedAt: serverTimestamp() })));
  t("ordinary user cannot read reports of others", () => assertFails(rd(mallory, "reports/r1")));
  t("moderator can read report", () => assertSucceeds(rd(mod, "reports/r1")));
  t("support agent cannot read reports", () => assertFails(rd(sup, "reports/r1")));
  t("evidence unreadable by moderator before investigation", () => assertFails(rd(mod, "reports/r1/evidence/m1")));
  t("moderator opens investigation", () => assertSucceeds(setDoc(doc(mod, "investigations/r1"), { reportId: "r1", openedBy: "mod", openedByRole: "moderator", targetUid: "victim", conversationId: "c", openedAt: serverTimestamp(), status: "open" })));
  t("evidence readable after investigation", async () => { await setDoc(doc(mod, "investigations/r1"), { reportId: "r1", openedBy: "mod", openedByRole: "moderator", targetUid: "victim", conversationId: "c", openedAt: serverTimestamp(), status: "open" }); await assertSucceeds(rd(mod, "reports/r1/evidence/m1")); });
  t("support cannot open investigation", () => assertFails(setDoc(doc(sup, "investigations/r1"), { reportId: "r1", openedBy: "sup", openedByRole: "support", targetUid: "victim", conversationId: "c", openedAt: serverTimestamp(), status: "open" })));
  t("moderator cannot ban", () => assertFails(setDoc(doc(mod, "userRestrictions/victim"), { status: "banned", reason: "because", updatedBy: "mod", updatedAt: serverTimestamp() })));
  t("moderator can suspend 7 days", () => assertSucceeds(setDoc(doc(mod, "userRestrictions/victim"), { status: "suspended", reason: "because", until: Timestamp.fromMillis(Date.now() + 7 * 864e5), updatedBy: "mod", updatedAt: serverTimestamp() })));
  t("moderator cannot suspend 60 days", () => assertFails(setDoc(doc(mod, "userRestrictions/victim"), { status: "suspended", reason: "because", until: Timestamp.fromMillis(Date.now() + 60 * 864e5), updatedBy: "mod", updatedAt: serverTimestamp() })));
  t("admin can ban", () => assertSucceeds(setDoc(doc(adm, "userRestrictions/victim"), { status: "banned", reason: "because", updatedBy: "adm", updatedAt: serverTimestamp() })));
  t("user cannot lift own restriction", () => assertFails(setDoc(doc(ctx("victim"), "userRestrictions/victim"), { status: "active", reason: "because", updatedBy: "victim", updatedAt: serverTimestamp() })));
  t("audit log: staff can append, nobody can edit/delete", async () => { await assertSucceeds(setDoc(doc(mod, "adminAuditLogs/a1"), { actorUid: "mod", actorRole: "moderator", type: "x", targetId: "t", reason: "", meta: {}, createdAt: serverTimestamp() })); await assertFails(updateDoc(doc(mod, "adminAuditLogs/a1"), { type: "y" })); await assertFails(deleteDoc(doc(owner, "adminAuditLogs/a1"))); });
  t("ordinary user cannot write audit log", () => assertFails(setDoc(doc(mallory, "adminAuditLogs/a2"), { actorUid: "mallory", actorRole: "owner", type: "x", targetId: "t", createdAt: serverTimestamp() })));
  t("user reads own support request but not others", async () => { await assertSucceeds(rd(alice, "supportRequests/s1")); await assertFails(rd(mallory, "supportRequests/s1")); });
  t("user sees non-internal reply only", async () => { await assertSucceeds(rd(alice, "supportRequests/s1/replies/y")); await assertFails(rd(alice, "supportRequests/s1/replies/x")); });
  t("support agent can read internal note", () => assertSucceeds(rd(sup, "supportRequests/s1/replies/x")));
  t("only owner can create announcement inbox item", async () => { await setDoc(doc(owner, "broadcasts/b1"), { title: "T", body: "B", createdBy: "owner", createdAt: serverTimestamp() }); const item = { type: "announcement", title: "T", body: "Hi", broadcastId: "b1", read: false, createdAt: serverTimestamp() };
    await assertSucceeds(setDoc(doc(owner, "systemInbox/alice/items/b1"), item)); await assertFails(setDoc(doc(adm, "systemInbox/alice/items/b1"), item)); await assertFails(setDoc(doc(mallory, "systemInbox/alice/items/b1"), item)); });
  t("recipient cannot edit announcement text or delete it", async () => { await setDoc(doc(owner, "broadcasts/b2"), { title: "T", body: "B", createdBy: "owner", createdAt: serverTimestamp() }); await setDoc(doc(owner, "systemInbox/alice/items/b2"), { type: "announcement", title: "T", body: "Hi", broadcastId: "b2", read: false, createdAt: serverTimestamp() });
    await assertFails(updateDoc(doc(alice, "systemInbox/alice/items/b2"), { body: "hacked" })); await assertSucceeds(updateDoc(doc(alice, "systemInbox/alice/items/b2"), { read: true })); await assertFails(deleteDoc(doc(alice, "systemInbox/alice/items/b2"))); });
  t("duplicate delivery of same broadcast rejected", async () => { await setDoc(doc(owner, "broadcasts/b3"), { title: "T", body: "B", createdBy: "owner", createdAt: serverTimestamp() }); const item = { type: "announcement", title: "T", body: "Hi", broadcastId: "b3", read: false, createdAt: serverTimestamp() };
    await assertSucceeds(setDoc(doc(owner, "systemInbox/bob/items/b3"), item)); await assertFails(setDoc(doc(owner, "systemInbox/bob/items/b3"), item)); });
  t("suspended user cannot send message", async () => { await env.withSecurityRulesDisabled(async (c) => { const d = c.firestore(); await setDoc(doc(d, "chats/a_b"), { participants: ["a", "b"] }); await setDoc(doc(d, "userRestrictions/a"), { status: "banned", reason: "x" }); });
    await assertFails(setDoc(doc(ctx("a"), "chats/a_b/messages/m1"), { senderId: "a", text: "hi", media: [], status: "sent", timestamp: serverTimestamp() })); });
  t("support request: friendly categories + email accepted", () => assertSucceeds(setDoc(doc(alice, "supportRequests/new1"), { uid: "alice", email: "a@x.com", kind: "support", subject: "Hello", category: "storage", description: "long enough text", status: "open", createdAt: serverTimestamp() })));
  let fail = 0; for (const [n, f] of T) { try { await f(); console.log("PASS", n); } catch (e) { fail++; console.log("FAIL", n, "-", String(e.message).slice(0, 140)); } }
  await env.cleanup(); process.exit(fail ? 1 : 0);
})();
