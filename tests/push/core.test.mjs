import test from 'node:test';
import assert from 'node:assert/strict';
import { createPushService, previewFor } from '../../netlify/functions/push-lib/core.mjs';

/* ---------- in-memory fakes that mimic the parts of firebase-admin the service uses ---------- */
function makeDb() {
  const store = new Map();
  const snap = (path) => ({
    exists: store.has(path), id: path.split('/').pop(), ref: ref(path),
    data: () => (store.has(path) ? { ...store.get(path) } : undefined)   // shallow copy keeps timestamp objects intact
  });
  const ref = (path) => ({
    path, id: path.split('/').pop(),
    get: async () => snap(path),
    set: async (d, opt) => { store.set(path, opt && opt.merge ? { ...(store.get(path) || {}), ...d } : { ...d }); },
    create: async (d) => { if (store.has(path)) { const e = new Error('6 ALREADY_EXISTS'); e.code = 6; throw e; } store.set(path, { ...d }); },
    delete: async () => { store.delete(path); }
  });
  const collection = (name) => {
    const filters = [];
    const q = {
      where(f, op, v) { filters.push([f, op, v]); return q; },
      async get() {
        const docs = [...store.keys()].filter((k) => k.startsWith(name + '/') && k.split('/').length === 2)
          .filter((k) => filters.every(([f, op, v]) => {
            const val = store.get(k)[f];
            return op === '==' ? val === v : op === 'in' ? v.includes(val) : false;
          })).map(snap);
        return { docs, empty: docs.length === 0 };
      }
    };
    return q;
  };
  return { store, doc: ref, collection, getAll: async (...refs) => refs.map((r) => snap(r.path)) };
}
const ts = (ms) => ({ toMillis: () => ms });

const NOW = 1_800_000_000_000;
const SECRET = 'a'.repeat(64), SECRET2 = 'b'.repeat(64);
const DEV1 = 'device-0000-0000-0001', DEV2 = 'device-0000-0000-0002', DEV3 = 'device-0000-0000-0003';
const TOKEN = (n) => `fcm-token-${n}-`.padEnd(40, 'x');

function setup({ sendImpl } = {}) {
  const db = makeDb();
  const tokens = {
    'tok-alice': { uid: 'alice', email_verified: true, firebase: { sign_in_provider: 'password' } },
    'tok-bob': { uid: 'bob', email_verified: true, firebase: { sign_in_provider: 'password' } },
    'tok-carol': { uid: 'carol', email_verified: true, firebase: { sign_in_provider: 'password' } },
    'tok-mallory': { uid: 'mallory', email_verified: true, firebase: { sign_in_provider: 'password' } },
    'tok-unverified': { uid: 'dave', email_verified: false, firebase: { sign_in_provider: 'password' } },
    'tok-linked': { uid: 'anon-session-1', firebase: { sign_in_provider: 'anonymous' } },
    'tok-linked-bad': { uid: 'anon-session-9', firebase: { sign_in_provider: 'anonymous' } }
  };
  const revoked = new Set();
  const auth = {
    verifyIdToken: async (t) => {
      const k = String(t).replace(/^T/, '').replace(/-+$/, '');
      if (!tokens[k] || revoked.has(k)) throw new Error('bad token');
      return tokens[k];
    }
  };
  const sent = [];
  const messaging = {
    sendEach: async (msgs) => {
      sent.push(...msgs);
      return { responses: msgs.map((m) => (sendImpl ? sendImpl(m) : { success: true })) };
    }
  };
  const svc = createPushService({ auth, db, messaging, now: () => NOW });
  const idt = (name) => ('T' + name).padEnd(30, '-');        // "T" + name padded to look like a real token
  // data
  db.store.set('user/alice', { userFullname: 'Alice A', settings: {} });
  db.store.set('user/bob', { userFullname: 'Bob B', settings: {} });
  db.store.set('user/carol', { userFullname: 'Carol C', settings: {} });
  db.store.set('chats/alice_bob', { participants: ['alice', 'bob'], isGroup: false });
  db.store.set('chats/alice_bob/messages/m1', { senderId: 'alice', text: 'Hello Bob, secret plans', timestamp: ts(NOW - 1000) });
  return { svc, db, sent, idt, revoked, tokens };
}
const reg = (s, who, dev, secret, tokenN) => s.svc.handle({ action: 'register', idToken: s.idt(who), deviceId: dev, deviceSecret: secret, token: TOKEN(tokenN), platform: 'android' });
const notify = (s, who, chatId = 'alice_bob', messageId = 'm1') => s.svc.handle({ action: 'notify', idToken: s.idt(who), chatId, messageId });

/* ---------------------------------- register ---------------------------------- */
test('register stores the device for the verified account and keeps only a hash of the secret', async () => {
  const s = setup();
  const r = await reg(s, 'tok-bob', DEV1, SECRET, 1);
  assert.equal(r.status, 200); assert.equal(r.json.uid, 'bob');
  const rec = s.db.store.get(`pushDevices/${DEV1}`);
  assert.equal(rec.uid, 'bob'); assert.equal(rec.active, true);
  assert.ok(!JSON.stringify(rec).includes(SECRET));
  assert.match(rec.secretHash, /^[a-f0-9]{64}$/);
});
test('register rejects a bad token, an unverified e-mail and malformed input', async () => {
  const s = setup();
  assert.equal((await s.svc.handle({ action: 'register', idToken: 'x'.repeat(30), deviceId: DEV1, deviceSecret: SECRET, token: TOKEN(1) })).status, 401);
  assert.equal((await reg(s, 'tok-unverified', DEV1, SECRET, 1)).status, 403);
  assert.equal((await reg(s, 'tok-bob', 'short', SECRET, 1)).status, 400);
  assert.equal((await reg(s, 'tok-bob', DEV1, 'nothex!', 1)).status, 400);
  assert.equal((await s.svc.handle({ action: 'nope' })).status, 400);
  assert.equal(s.db.store.has(`pushDevices/${DEV1}`), false);
});
test('a revoked ID token is rejected', async () => {
  const s = setup(); s.revoked.add('tok-bob');
  assert.equal((await reg(s, 'tok-bob', DEV1, SECRET, 1)).status, 401);
});
test('account switching on one phone moves the device to the new account', async () => {
  const s = setup();
  await reg(s, 'tok-alice', DEV1, SECRET, 1);
  const r = await reg(s, 'tok-bob', DEV1, SECRET, 1);
  assert.equal(r.json.uid, 'bob');
  assert.equal(s.db.store.get(`pushDevices/${DEV1}`).uid, 'bob');
});
test('another user cannot take over a device record without its secret', async () => {
  const s = setup();
  await reg(s, 'tok-bob', DEV1, SECRET, 1);
  assert.equal((await reg(s, 'tok-mallory', DEV1, SECRET2, 2)).status, 403);
  assert.equal(s.db.store.get(`pushDevices/${DEV1}`).uid, 'bob');
});
test('the same FCM token never stays linked to two device records', async () => {
  const s = setup();
  await reg(s, 'tok-alice', DEV1, SECRET, 7);
  await reg(s, 'tok-bob', DEV2, SECRET2, 7);
  assert.equal(s.db.store.has(`pushDevices/${DEV1}`), false);
  assert.equal(s.db.store.get(`pushDevices/${DEV2}`).uid, 'bob');
});
test('a linked (anonymous) device registers under the OWNER; a revoked one is refused', async () => {
  const s = setup();
  s.db.store.set('deviceSessions/anon-session-1', { ownerUid: 'bob', status: 'active' });
  s.db.store.set('deviceSessions/anon-session-9', { ownerUid: 'bob', status: 'revoked' });
  const ok = await reg(s, 'tok-linked', DEV1, SECRET, 1);
  assert.equal(ok.json.uid, 'bob');
  assert.equal(s.db.store.get(`pushDevices/${DEV1}`).linked, true);
  assert.equal((await reg(s, 'tok-linked-bad', DEV2, SECRET2, 2)).status, 403);
});

/* --------------------------------- unregister --------------------------------- */
test('unregister with the device secret deactivates and clears the token (works after sign-out)', async () => {
  const s = setup(); await reg(s, 'tok-bob', DEV1, SECRET, 1);
  const r = await s.svc.handle({ action: 'unregister', deviceId: DEV1, deviceSecret: SECRET });
  assert.equal(r.status, 200);
  const rec = s.db.store.get(`pushDevices/${DEV1}`);
  assert.equal(rec.active, false); assert.equal(rec.token, '');
});
test('unregister refuses a wrong secret and another account\'s ID token', async () => {
  const s = setup(); await reg(s, 'tok-bob', DEV1, SECRET, 1);
  assert.equal((await s.svc.handle({ action: 'unregister', deviceId: DEV1, deviceSecret: SECRET2 })).status, 403);
  assert.equal((await s.svc.handle({ action: 'unregister', deviceId: DEV1, idToken: s.idt('tok-mallory') })).status, 403);
  assert.equal(s.db.store.get(`pushDevices/${DEV1}`).active, true);
  assert.equal((await s.svc.handle({ action: 'unregister', deviceId: DEV1, idToken: s.idt('tok-bob') })).status, 200);
  assert.equal(s.db.store.get(`pushDevices/${DEV1}`).active, false);
});
test('unregister of an unknown device is a harmless success', async () => {
  const s = setup();
  assert.equal((await s.svc.handle({ action: 'unregister', deviceId: DEV3, deviceSecret: SECRET })).status, 200);
});

/* ----------------------------------- notify ----------------------------------- */
test('notify pushes to the recipient\'s devices only - never to the sender', async () => {
  const s = setup();
  await reg(s, 'tok-alice', DEV1, SECRET, 1);   // sender's own phone
  await reg(s, 'tok-bob', DEV2, SECRET2, 2);    // recipient phone 1
  await reg(s, 'tok-bob', DEV3, SECRET2, 3);    // recipient phone 2 (multi-device)
  const r = await notify(s, 'tok-alice');
  assert.equal(r.status, 200); assert.equal(r.json.sent, 2);
  assert.deepEqual(s.sent.map((m) => m.token).sort(), [TOKEN(2), TOKEN(3)].sort());
  for (const m of s.sent) {
    assert.equal(m.data.recipientUid, 'bob');
    assert.equal(m.data.chatId, 'alice_bob'); assert.equal(m.data.messageId, 'm1');
    assert.equal(m.data.senderName, 'Alice A');
    assert.equal(m.data.preview, 'Hello Bob, secret plans');
    assert.equal(m.android.priority, 'high');
    assert.equal(m.notification, undefined);          // data-only: the app decides what to show
  }
});
test('inactive / logged-out devices get nothing', async () => {
  const s = setup();
  await reg(s, 'tok-bob', DEV2, SECRET2, 2);
  await s.svc.handle({ action: 'unregister', deviceId: DEV2, deviceSecret: SECRET2 });
  const r = await notify(s, 'tok-alice');
  assert.equal(r.json.sent, 0); assert.equal(s.sent.length, 0);
});
test('previews off -> no message text in the payload', async () => {
  const s = setup(); s.db.store.set('user/bob', { userFullname: 'Bob B', settings: { previews: false } });
  await reg(s, 'tok-bob', DEV2, SECRET2, 2);
  await notify(s, 'tok-alice');
  assert.equal(s.sent.length, 1); assert.equal(s.sent[0].data.preview, undefined);
  assert.ok(!JSON.stringify(s.sent[0]).includes('secret plans'));
});
test('view-once messages never carry a preview', async () => {
  const s = setup(); s.db.store.set('chats/alice_bob/messages/m1', { senderId: 'alice', text: 'peek', expiryKind: 'viewed', viewTimer: 10, timestamp: ts(NOW - 1000) });
  await reg(s, 'tok-bob', DEV2, SECRET2, 2);
  await notify(s, 'tok-alice');
  assert.equal(s.sent[0].data.preview, undefined);
});
test('message notifications off, muted chat and blocked sender are all respected', async () => {
  for (const mutate of [
    (s) => s.db.store.set('user/bob', { settings: { msgNotif: false } }),
    (s) => s.db.store.set('chats/alice_bob', { participants: ['alice', 'bob'], mutedBy: ['bob'] }),
    (s) => s.db.store.set('user/bob/blockedUsers/alice', { at: 1 })
  ]) {
    const s = setup(); mutate(s);
    await reg(s, 'tok-bob', DEV2, SECRET2, 2);
    const r = await notify(s, 'tok-alice');
    assert.equal(r.status, 200); assert.equal(s.sent.length, 0);
  }
});
test('a mute that has expired no longer blocks the push', async () => {
  const s = setup();
  s.db.store.set('chats/alice_bob', { participants: ['alice', 'bob'], mutedBy: ['bob'], muteUntil: { bob: ts(NOW - 5000) } });
  await reg(s, 'tok-bob', DEV2, SECRET2, 2);
  await notify(s, 'tok-alice');
  assert.equal(s.sent.length, 1);
});
test('group chat: all other members notified, group name included, grpNotif=false member skipped', async () => {
  const s = setup();
  s.db.store.set('chats/g1', { participants: ['alice', 'bob', 'carol'], isGroup: true, groupName: 'Study group' });
  s.db.store.set('chats/g1/messages/g1m', { senderId: 'alice', text: 'hi all', timestamp: ts(NOW - 10) });
  s.db.store.set('user/carol', { settings: { grpNotif: false } });
  await reg(s, 'tok-bob', DEV2, SECRET2, 2); await reg(s, 'tok-carol', DEV3, SECRET2, 3); await reg(s, 'tok-alice', DEV1, SECRET, 1);
  await notify(s, 'tok-alice', 'g1', 'g1m');
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].data.recipientUid, 'bob'); assert.equal(s.sent[0].data.isGroup, '1'); assert.equal(s.sent[0].data.groupName, 'Study group');
});
test('authorisation: non-participant, wrong sender, missing chat/message and unverified users are refused', async () => {
  const s = setup(); await reg(s, 'tok-bob', DEV2, SECRET2, 2);
  assert.equal((await notify(s, 'tok-mallory')).status, 403);            // not in the chat
  assert.equal((await notify(s, 'tok-bob')).status, 403);                // in the chat but not the sender
  assert.equal((await notify(s, 'tok-alice', 'alice_bob', 'nope')).status, 404);
  assert.equal((await notify(s, 'tok-alice', 'ghost_chat', 'm1')).status, 404);
  assert.equal((await notify(s, 'tok-unverified')).status, 403);
  assert.equal((await s.svc.handle({ action: 'notify', idToken: 'junk'.repeat(10), chatId: 'alice_bob', messageId: 'm1' })).status, 401);
  assert.equal((await notify(s, 'tok-alice', '../x', 'm1')).status, 400);
  assert.equal(s.sent.length, 0);
});
test('old messages are not pushed', async () => {
  const s = setup(); s.db.store.set('chats/alice_bob/messages/m1', { senderId: 'alice', text: 'old', timestamp: ts(NOW - 16 * 60 * 1000) });
  await reg(s, 'tok-bob', DEV2, SECRET2, 2);
  const r = await notify(s, 'tok-alice');
  assert.equal(r.json.skipped, 'too-old'); assert.equal(s.sent.length, 0);
});
test('duplicate notify calls produce exactly one push', async () => {
  const s = setup(); await reg(s, 'tok-bob', DEV2, SECRET2, 2);
  await notify(s, 'tok-alice');
  const again = await notify(s, 'tok-alice');
  assert.equal(again.json.duplicate, true); assert.equal(s.sent.length, 1);
});
test('invalid/unregistered FCM tokens are deactivated; valid ones still deliver', async () => {
  const s = setup({ sendImpl: (m) => (m.token === TOKEN(2) ? { success: false, error: { code: 'messaging/registration-token-not-registered' } } : { success: true }) });
  await reg(s, 'tok-bob', DEV2, SECRET2, 2); await reg(s, 'tok-bob', DEV3, SECRET2, 3);
  const r = await notify(s, 'tok-alice');
  assert.equal(r.json.sent, 1); assert.equal(r.json.removed, 1);
  assert.equal(s.db.store.get(`pushDevices/${DEV2}`).active, false);
  assert.equal(s.db.store.get(`pushDevices/${DEV3}`).active, true);
});
test('a temporary FCM outage returns 502 and releases the dedupe lock so the client can retry', async () => {
  const s = setup({ sendImpl: () => ({ success: false, error: { code: 'messaging/internal-error' } }) });
  await reg(s, 'tok-bob', DEV2, SECRET2, 2);
  assert.equal((await notify(s, 'tok-alice')).status, 502);
  assert.equal(s.db.store.has('pushSent/alice_bob__m1'), false);
});
test('a revoked linked device stops receiving pushes', async () => {
  const s = setup();
  s.db.store.set('deviceSessions/anon-session-1', { ownerUid: 'bob', status: 'active' });
  await reg(s, 'tok-linked', DEV2, SECRET2, 2);
  s.db.store.set('deviceSessions/anon-session-1', { ownerUid: 'bob', status: 'revoked' });
  const r = await notify(s, 'tok-alice');
  assert.equal(r.json.sent, 0); assert.equal(s.db.store.get(`pushDevices/${DEV2}`).active, false);
});
test('a linked device can be the SENDER (acts as the owner)', async () => {
  const s = setup();
  s.db.store.set('deviceSessions/anon-session-1', { ownerUid: 'alice', status: 'active' });
  await reg(s, 'tok-bob', DEV2, SECRET2, 2);
  const r = await notify(s, 'tok-linked');
  assert.equal(r.status, 200); assert.equal(r.json.sent, 1);
});
test('previewFor handles media, polls and long text', () => {
  assert.equal(previewFor({ media: [{ resourceType: 'video' }] }), '🎥 Video');
  assert.equal(previewFor({ media: [{ resourceType: 'audio' }] }), '🎙 Voice message');
  assert.equal(previewFor({ media: [{ resourceType: 'image' }, { resourceType: 'image' }] }), '📷 2 photos');
  assert.equal(previewFor({ type: 'poll', poll: {} }), '📊 Poll');
  assert.equal(previewFor({ text: 'x'.repeat(300) }).length, 100);
  assert.equal(previewFor({}), null);
});
