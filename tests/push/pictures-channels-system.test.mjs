import test from 'node:test';
import assert from 'node:assert/strict';
import { createPushService } from '../../vercel-push/push-lib/core.mjs';

/* in-memory Firestore fake with nested collections (channels/X/followers) */
function makeDb() {
  const store = new Map();
  const snap = (path) => ({ exists: store.has(path), id: path.split('/').pop(), ref: ref(path), data: () => (store.has(path) ? { ...store.get(path) } : undefined) });
  const ref = (path) => ({
    path, id: path.split('/').pop(), get: async () => snap(path),
    set: async (d, o) => { store.set(path, o && o.merge ? { ...(store.get(path) || {}), ...d } : { ...d }); },
    create: async (d) => { if (store.has(path)) { const e = new Error('6 ALREADY_EXISTS'); e.code = 6; throw e; } store.set(path, { ...d }); },
    delete: async () => { store.delete(path); }
  });
  const collection = (name) => {
    const filters = [];
    const depth = name.split('/').length + 1;
    const q = {
      where(f, op, v) { filters.push([f, op, v]); return q; },
      async get() {
        const docs = [...store.keys()].filter((k) => k.startsWith(name + '/') && k.split('/').length === depth)
          .filter((k) => filters.every(([f, op, v]) => { const val = store.get(k)[f]; return op === '==' ? val === v : op === 'in' ? v.includes(val) : false; })).map(snap);
        return { docs, empty: !docs.length };
      }
    };
    return q;
  };
  return { store, doc: ref, collection, getAll: async (...refs) => refs.map((r) => snap(r.path)) };
}
const NOW = 1_800_000_000_000;
const ts = (ms) => ({ toMillis: () => ms });
const PIC = (n) => `https://res.cloudinary.com/demo/image/upload/v1/${n}.jpg`;
const TOKEN = (n) => `fcm-token-${n}-`.padEnd(40, 'x');

function setup() {
  const db = makeDb(); const sent = [];
  const users = ['alice', 'bob', 'carol', 'dave', 'admin1'];
  const auth = { verifyIdToken: async (t) => { const u = String(t).replace(/^T/, '').replace(/-+$/, ''); if (!users.includes(u)) throw new Error('bad'); return { uid: u, email_verified: true, firebase: { sign_in_provider: 'password' } }; } };
  const messaging = { sendEach: async (m) => { sent.push(...m); return { responses: m.map(() => ({ success: true })) }; } };
  const svc = createPushService({ auth, db, messaging, now: () => NOW });
  const idt = (n) => ('T' + n).padEnd(30, '-');
  db.store.set('user/alice', { userFullname: 'Alice A', profileImage: PIC('alice'), settings: {} });
  for (const u of ['bob', 'carol', 'dave']) db.store.set(`user/${u}`, { userFullname: u, settings: {} });
  users.forEach((u, i) => db.store.set(`pushDevices/dev-${u}-0000-0000-00`, { uid: u, token: TOKEN(u), active: true }));
  return { svc, db, sent, idt };
}
const toTok = (s, u) => s.sent.filter((m) => m.token === TOKEN(u));

/* ------------------------------ message pictures ------------------------------ */
test('1:1 message carries the SENDER picture', async () => {
  const s = setup();
  s.db.store.set('chats/c1', { participants: ['alice', 'bob'], isGroup: false });
  s.db.store.set('chats/c1/messages/m1', { senderId: 'alice', text: 'hi', timestamp: ts(NOW - 500) });
  await s.svc.handle({ action: 'notify', idToken: s.idt('alice'), chatId: 'c1', messageId: 'm1' });
  assert.equal(toTok(s, 'bob')[0].data.photo, PIC('alice'));
});
test('sender privacy "Nobody" hides the picture; "Contacts" shows it only to contacts', async () => {
  const s = setup();
  s.db.store.set('chats/c1', { participants: ['alice', 'bob', 'carol'], isGroup: false });
  s.db.store.set('chats/c1/messages/m1', { senderId: 'alice', text: 'hi', timestamp: ts(NOW - 500) });
  s.db.store.set('user/alice', { userFullname: 'Alice A', profileImage: PIC('alice'), privacy: { pfp: 'Contacts' }, settings: {} });
  s.db.store.set('user/alice/contacts/bob', { uid: 'bob' });
  await s.svc.handle({ action: 'notify', idToken: s.idt('alice'), chatId: 'c1', messageId: 'm1' });
  assert.equal(toTok(s, 'bob')[0].data.photo, PIC('alice'));
  assert.equal(toTok(s, 'carol')[0].data.photo, undefined);
  const s2 = setup();
  s2.db.store.set('chats/c1', { participants: ['alice', 'bob'], isGroup: false });
  s2.db.store.set('chats/c1/messages/m1', { senderId: 'alice', text: 'hi', timestamp: ts(NOW - 500) });
  s2.db.store.set('user/alice', { userFullname: 'Alice A', profileImage: PIC('alice'), privacy: { pfp: 'Nobody' }, settings: {} });
  await s2.svc.handle({ action: 'notify', idToken: s2.idt('alice'), chatId: 'c1', messageId: 'm1' });
  assert.equal(toTok(s2, 'bob')[0].data.photo, undefined);
});
test('group message carries the GROUP picture, never the sender picture; foreign hosts are dropped', async () => {
  const s = setup();
  s.db.store.set('chats/g1', { participants: ['alice', 'bob', 'carol'], isGroup: true, groupName: 'Team', groupImage: PIC('group') });
  s.db.store.set('chats/g1/messages/m1', { senderId: 'alice', text: 'yo', timestamp: ts(NOW - 500) });
  await s.svc.handle({ action: 'notify', idToken: s.idt('alice'), chatId: 'g1', messageId: 'm1' });
  assert.equal(toTok(s, 'bob')[0].data.photo, PIC('group'));
  assert.equal(toTok(s, 'carol')[0].data.groupName, 'Team');
  const s2 = setup();
  s2.db.store.set('chats/g1', { participants: ['alice', 'bob'], isGroup: true, groupName: 'T', groupImage: 'https://evil.example/x.png' });
  s2.db.store.set('chats/g1/messages/m1', { senderId: 'alice', text: 'yo', timestamp: ts(NOW - 500) });
  await s2.svc.handle({ action: 'notify', idToken: s2.idt('alice'), chatId: 'g1', messageId: 'm1' });
  assert.equal(toTok(s2, 'bob')[0].data.photo, undefined);
});

/* ------------------------------ channels ------------------------------ */
function channel(s) {
  s.db.store.set('channels/CH1', { name: 'Nigeria update', ownerId: 'alice', admins: ['bob'], imageUrl: PIC('channel'), deleted: false });
  s.db.store.set('channels/CH1/followers/carol', { uid: 'carol' });
  s.db.store.set('channels/CH1/followers/dave', { uid: 'dave' });
  s.db.store.set('channels/CH1/posts/p1', { authorId: 'alice', type: 'text', text: 'Big news today', createdAt: ts(NOW - 1000) });
}
test('channel post: followers and other admins get the CHANNEL picture + name; the author gets nothing', async () => {
  const s = setup(); channel(s);
  const r = await s.svc.handle({ action: 'notifyChannel', idToken: s.idt('alice'), channelId: 'CH1', postId: 'p1' });
  assert.equal(r.status, 200); assert.equal(r.json.sent, 3);
  for (const u of ['carol', 'dave', 'bob']) {
    const d = toTok(s, u)[0].data;
    assert.equal(d.type, 'channel'); assert.equal(d.channelName, 'Nigeria update'); assert.equal(d.photo, PIC('channel')); assert.equal(d.preview, 'Big news today'); assert.equal(d.recipientUid, u);
  }
  assert.equal(toTok(s, 'alice').length, 0);
});
test('channel post: only owner/admin author may announce, duplicates are ignored, settings respected', async () => {
  const s = setup(); channel(s);
  assert.equal((await s.svc.handle({ action: 'notifyChannel', idToken: s.idt('carol'), channelId: 'CH1', postId: 'p1' })).status, 403);   // a follower
  s.db.store.set('channels/CH1/posts/p2', { authorId: 'bob', type: 'text', text: 'x', createdAt: ts(NOW - 1000) });
  assert.equal((await s.svc.handle({ action: 'notifyChannel', idToken: s.idt('alice'), channelId: 'CH1', postId: 'p2' })).status, 403);     // not the author
  s.db.store.set('user/dave', { userFullname: 'dave', settings: { msgNotif: false, previews: true } });
  await s.svc.handle({ action: 'notifyChannel', idToken: s.idt('alice'), channelId: 'CH1', postId: 'p1' });
  assert.equal(toTok(s, 'dave').length, 0);
  const again = await s.svc.handle({ action: 'notifyChannel', idToken: s.idt('alice'), channelId: 'CH1', postId: 'p1' });
  assert.equal(again.json.duplicate, true); assert.equal(s.sent.filter((m) => m.token === TOKEN('carol')).length, 1);
});
test('channel post: old posts and deleted channels are not pushed', async () => {
  const s = setup(); channel(s);
  s.db.store.set('channels/CH1/posts/old', { authorId: 'alice', type: 'text', text: 'x', createdAt: ts(NOW - 3600_000) });
  assert.equal((await s.svc.handle({ action: 'notifyChannel', idToken: s.idt('alice'), channelId: 'CH1', postId: 'old' })).json.skipped, 'too-old');
  s.db.store.set('channels/CH1', { name: 'x', ownerId: 'alice', deleted: true });
  assert.equal((await s.svc.handle({ action: 'notifyChannel', idToken: s.idt('alice'), channelId: 'CH1', postId: 'p1' })).status, 404);
});

/* ------------------------------ systemInbox ------------------------------ */
test('admin broadcast item: pushed once with title/body taken from Firestore, no caller-supplied text', async () => {
  const s = setup();
  s.db.store.set('systemInbox/bob/items/b1', { type: 'announcement', title: 'Maintenance tonight', body: 'NetChat will be down at 2am.', read: false, createdAt: ts(NOW - 1000) });
  const r = await s.svc.handle({ action: 'notifySystem', idToken: s.idt('admin1'), items: [{ uid: 'bob', id: 'b1' }], title: 'HACKED' });
  assert.equal(r.status, 200); assert.equal(r.json.sent, 1);
  const d = toTok(s, 'bob')[0].data;
  assert.equal(d.type, 'system'); assert.equal(d.title, 'Maintenance tonight'); assert.equal(d.preview, 'NetChat will be down at 2am.'); assert.equal(d.photo, undefined);
  const again = await s.svc.handle({ action: 'notifySystem', idToken: s.idt('admin1'), items: [{ uid: 'bob', id: 'b1' }] });
  assert.equal(again.json.sent, 0); assert.equal(s.sent.length, 1);
});
test('system items: missing, read, old and announcement-with-notifications-off are skipped; account notices still go out', async () => {
  const s = setup();
  s.db.store.set('systemInbox/bob/items/read', { type: 'warning', title: 'w', body: 'b', read: true, createdAt: ts(NOW - 1000) });
  s.db.store.set('systemInbox/bob/items/old', { type: 'warning', title: 'w', body: 'b', read: false, createdAt: ts(NOW - 3600_000) });
  s.db.store.set('systemInbox/carol/items/ann', { type: 'announcement', title: 'a', body: 'b', read: false, createdAt: ts(NOW - 1000) });
  s.db.store.set('systemInbox/carol/items/warn', { type: 'warning', title: 'Account warning', body: 'Please follow the rules', read: false, createdAt: ts(NOW - 1000) });
  s.db.store.set('user/carol', { userFullname: 'carol', settings: { msgNotif: false } });
  const r = await s.svc.handle({ action: 'notifySystem', idToken: s.idt('admin1'), items: [{ uid: 'bob', id: 'nope' }, { uid: 'bob', id: 'read' }, { uid: 'bob', id: 'old' }, { uid: 'carol', id: 'ann' }, { uid: 'carol', id: 'warn' }] });
  assert.equal(r.json.sent, 1);
  assert.equal(toTok(s, 'carol')[0].data.title, 'Account warning'); assert.equal(toTok(s, 'bob').length, 0);
});
test('contact request: the REQUESTER picture + name; nobody else may announce it; blocked senders are silent', async () => {
  const s = setup();
  s.db.store.set('systemInbox/bob/items/r1', { type: 'contact_request', fromUid: 'alice', title: 't', body: 'b', read: false, createdAt: ts(NOW - 1000) });
  assert.equal((await s.svc.handle({ action: 'notifySystem', idToken: s.idt('dave'), items: [{ uid: 'bob', id: 'r1' }] })).json.sent, 0);
  const r = await s.svc.handle({ action: 'notifySystem', idToken: s.idt('alice'), items: [{ uid: 'bob', id: 'r1' }] });
  assert.equal(r.json.sent, 1);
  const d = toTok(s, 'bob')[0].data;
  assert.equal(d.title, 'Alice A'); assert.equal(d.photo, PIC('alice')); assert.equal(d.preview, 'wants to connect with you.');
  const s2 = setup();
  s2.db.store.set('systemInbox/bob/items/r1', { type: 'contact_request', fromUid: 'alice', title: 't', body: 'b', read: false, createdAt: ts(NOW - 1000) });
  s2.db.store.set('user/bob/blockedUsers/alice', { at: 1 });
  assert.equal((await s2.svc.handle({ action: 'notifySystem', idToken: s2.idt('alice'), items: [{ uid: 'bob', id: 'r1' }] })).json.sent, 0);
});
test('notifySystem validates its input', async () => {
  const s = setup();
  assert.equal((await s.svc.handle({ action: 'notifySystem', idToken: s.idt('alice'), items: [] })).status, 400);
  assert.equal((await s.svc.handle({ action: 'notifySystem', idToken: s.idt('alice'), items: [{ uid: '../x', id: 'a' }] })).status, 400);
  assert.equal((await s.svc.handle({ action: 'notifySystem', idToken: 'bad', items: [{ uid: 'bob', id: 'a' }] })).status, 401);
});
