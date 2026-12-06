/*
 * Firestore Security Rules tests for the Firebase Emulator.
 * STATUS: WRITTEN BUT NOT EXECUTED in the environment that produced this package (no Firebase
 * emulator / network access). Run them yourself before publishing the rules:
 *
 *   npm i -D @firebase/rules-unit-testing firebase
 *   npx firebase emulators:exec --only firestore --project demo-netchat "node tests/firestore-rules.test.js"
 */
const { initializeTestEnvironment, assertSucceeds, assertFails } = require('@firebase/rules-unit-testing');
const { doc, getDoc, setDoc, updateDoc, addDoc, collection } = require('firebase/firestore');
const fs = require('fs'), path = require('path');

(async () => {
  const env = await initializeTestEnvironment({ projectId: 'demo-netchat', firestore: { rules: fs.readFileSync(path.join(__dirname, '..', 'firestore.rules'), 'utf8') } });
  const verified = (uid, email) => env.authenticatedContext(uid, { email, email_verified: true }).firestore();
  const unverified = (uid, email) => env.authenticatedContext(uid, { email, email_verified: false }).firestore();
  const anon = () => env.unauthenticatedContext().firestore();
  const good = (uid, email) => ({ userFullname: 'Ada L', userEmail: email, netChatID: 'NC12345678901', theNewCreatedUser: uid, profileImage: '', profileImagePublicId: '', about: 'hi', privacy: {}, createdAt: new Date() });
  let failed = 0; const check = async (name, p) => { try { await p; console.log('PASS', name); } catch (e) { failed++; console.log('FAIL', name, e.message.split('\n')[0]); } };

  await env.withSecurityRulesDisabled(async (c) => {
    const db = c.firestore();
    await setDoc(doc(db, 'user/alice'), good('alice', 'alice@x.com'));
    await setDoc(doc(db, 'user/bob'), good('bob', 'bob@x.com'));
    await setDoc(doc(db, 'chats/alice_bob'), { participants: ['alice', 'bob'], isGroup: false });
  });

  await check('anonymous cannot read profiles', assertFails(getDoc(doc(anon(), 'user/alice'))));
  await check('UNVERIFIED user cannot read profiles', assertFails(getDoc(doc(unverified('carol', 'c@x.com'), 'user/alice'))));
  await check('UNVERIFIED user cannot create a profile', assertFails(setDoc(doc(unverified('carol', 'c@x.com'), 'user/carol'), good('carol', 'c@x.com'))));
  await check('verified user can create own valid profile', assertSucceeds(setDoc(doc(verified('carol', 'c@x.com'), 'user/carol'), good('carol', 'c@x.com'))));
  await check('cannot create profile for another UID', assertFails(setDoc(doc(verified('dave', 'd@x.com'), 'user/erin'), good('erin', 'd@x.com'))));
  await check('cannot claim a different email', assertFails(setDoc(doc(verified('frank', 'f@x.com'), 'user/frank'), good('frank', 'someone-else@x.com'))));
  await check('cannot create profile with malformed netChatID', assertFails(setDoc(doc(verified('gina', 'g@x.com'), 'user/gina'), { ...good('gina', 'g@x.com'), netChatID: 'HACK' })));
  await check('cannot create profile with extra privileged fields', assertFails(setDoc(doc(verified('hank', 'h@x.com'), 'user/hank'), { ...good('hank', 'h@x.com'), veraUsage: { used: 0 } })));
  await check('owner can change privacy', assertSucceeds(updateDoc(doc(verified('alice', 'alice@x.com'), 'user/alice'), { 'privacy.typing': false })));
  await check('owner can change name/about', assertSucceeds(updateDoc(doc(verified('alice', 'alice@x.com'), 'user/alice'), { about: 'new about' })));
  await check('owner CANNOT change netChatID', assertFails(updateDoc(doc(verified('alice', 'alice@x.com'), 'user/alice'), { netChatID: 'NC00000000000' })));
  await check('owner CANNOT change userEmail', assertFails(updateDoc(doc(verified('alice', 'alice@x.com'), 'user/alice'), { userEmail: 'new@x.com' })));
  await check('owner CANNOT reset veraUsage quota', assertFails(updateDoc(doc(verified('alice', 'alice@x.com'), 'user/alice'), { veraUsage: { used: 0 } })));
  await check("user CANNOT edit another user's profile", assertFails(updateDoc(doc(verified('bob', 'bob@x.com'), 'user/alice'), { about: 'pwned' })));
  await check('non-member cannot read chat', assertFails(getDoc(doc(verified('mallory', 'm@x.com'), 'chats/alice_bob'))));
  await check('member can read chat', assertSucceeds(getDoc(doc(verified('alice', 'alice@x.com'), 'chats/alice_bob'))));
  await check('non-member cannot post a message', assertFails(addDoc(collection(verified('mallory', 'm@x.com'), 'chats/alice_bob/messages'), { senderId: 'mallory', text: 'hi', timestamp: new Date() })));
  await check('member can post a message', assertSucceeds(addDoc(collection(verified('alice', 'alice@x.com'), 'chats/alice_bob/messages'), { senderId: 'alice', text: 'hi', timestamp: new Date() })));
  await check('member cannot spoof senderId', assertFails(addDoc(collection(verified('alice', 'alice@x.com'), 'chats/alice_bob/messages'), { senderId: 'bob', text: 'hi', timestamp: new Date() })));
  await check('UNVERIFIED member cannot post a message', assertFails(addDoc(collection(unverified('alice', 'alice@x.com'), 'chats/alice_bob/messages'), { senderId: 'alice', text: 'hi', timestamp: new Date() })));

  await env.cleanup(); console.log(failed ? `${failed} FAILED` : 'ALL RULE TESTS PASSED'); process.exit(failed ? 1 : 0);
})();
