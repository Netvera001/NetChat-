/*
 * NetChat push-notification service (trusted server side).
 *
 * Pure logic with injected dependencies (Admin Auth / Firestore / Messaging) so it can be tested without
 * network access. push.mjs wires in the real Firebase Admin SDK.
 *
 * Trust model: the Android/web client is NEVER believed about who may receive a notification. For every
 * call the server (1) verifies the caller's Firebase ID token, (2) resolves linked-device sessions to the
 * owning account exactly like firestore.rules does, and (3) re-reads the chat, participants and the message
 * itself from Firestore with admin access before sending anything.
 *
 * Collections used (all closed to clients in firestore.rules; only this server touches them):
 *   pushDevices/{deviceId}   { uid, token, active, platform, secretHash, linked, sessionUid, updatedAt }
 *   pushSent/{chat__message} { at, by }   -> makes "notify" idempotent (no duplicate pushes)
 */
import { createHash, timingSafeEqual } from 'node:crypto';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => new HttpError(status, message);

const ID_RE = /^[A-Za-z0-9_-]{1,200}$/;
const DEVICE_RE = /^[A-Za-z0-9-]{16,64}$/;
const SECRET_RE = /^[a-f0-9]{32,128}$/;
const MAX_AGE_MS = 15 * 60 * 1000;          // only push for messages committed in the last 15 minutes
const TTL_MS = 7 * 24 * 60 * 60 * 1000;     // FCM holds an undelivered push for up to 7 days
const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token'
]);

const PHOTO_RE = /^https:\/\/res\.cloudinary\.com\/[A-Za-z0-9_.~\/%:@!$&'()*+,;=-]{1,500}$/;
const photoUrl = (v) => (typeof v === 'string' && v.length <= 600 && PHOTO_RE.test(v) ? v : '');
const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const sameHash = (a, b) => {
  const x = Buffer.from(String(a), 'hex'), y = Buffer.from(String(b), 'hex');
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
};
const toMs = (v) => (v && typeof v.toMillis === 'function' ? v.toMillis() : (typeof v === 'number' ? v : 0));
const chunk = (arr, n) => { const out = []; for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n)); return out; };
const isExists = (e) => e && (e.code === 6 || e.code === 'already-exists' || /ALREADY_EXISTS/.test(String(e.message)));

function need(re, value, what) {
  if (typeof value !== 'string' || !re.test(value)) throw fail(400, `Invalid ${what}.`);
  return value;
}

export function previewFor(m) {
  if (m.expiryKind === 'viewed') return null;                 // view-once content is never shown in a notification
  if (m.type === 'poll' || m.poll) return '📊 Poll';
  if (m.location || m.type === 'location') return '📍 Location';
  const text = typeof m.text === 'string' ? m.text.replace(/\s+/g, ' ').trim() : '';
  if (text) return text.length > 100 ? text.slice(0, 99) + '…' : text;
  const media = Array.isArray(m.media) ? m.media : [];
  if (media.length) {
    const kind = media[0] && media[0].resourceType;
    if (kind === 'video') return '🎥 Video';
    if (kind === 'audio') return '🎙 Voice message';
    if (kind === 'document' || kind === 'raw') return '📄 Document';
    return media.length > 1 ? `📷 ${media.length} photos` : '📷 Photo';
  }
  return null;
}

export function createPushService({ auth, db, messaging, now = () => Date.now(), log = () => {} }) {

  /** Verified caller -> the account they act as (mirrors actor()/signedIn() in firestore.rules). */
  async function actorFrom(idToken) {
    if (typeof idToken !== 'string' || idToken.length < 20 || idToken.length > 8192) {
      throw fail(401, 'Missing sign-in token.');
    }
    let decoded;
    try { decoded = await auth.verifyIdToken(idToken, true); }
    catch (_) { throw fail(401, 'Sign-in token rejected.'); }

    if (decoded.firebase && decoded.firebase.sign_in_provider === 'anonymous') {
      const s = await db.doc(`deviceSessions/${decoded.uid}`).get();
      const d = s.exists ? s.data() : null;
      if (!d || d.status !== 'active' || typeof d.ownerUid !== 'string' || !d.ownerUid) {
        throw fail(403, 'This linked device is not active.');
      }
      return { uid: d.ownerUid, linked: true, sessionUid: decoded.uid };
    }
    if (decoded.email_verified !== true) throw fail(403, 'Verify your e-mail address first.');
    return { uid: decoded.uid, linked: false, sessionUid: '' };
  }

  // ---------------------------------------------------------------- register
  async function register(body) {
    const actor = await actorFrom(body.idToken);
    const deviceId = need(DEVICE_RE, body.deviceId, 'device id');
    const secret = need(SECRET_RE, body.deviceSecret, 'device secret');
    const token = body.token;
    if (typeof token !== 'string' || token.length < 20 || token.length > 4096) throw fail(400, 'Invalid push token.');
    const platform = body.platform === 'android' ? 'android' : 'other';

    const ref = db.doc(`pushDevices/${deviceId}`);
    const snap = await ref.get();
    const secretHash = sha256(secret);
    // A device id can only be re-used by whoever holds the secret created on that installation, so nobody can
    // take over (or silence) another person's device record - but one phone can switch between accounts.
    if (snap.exists && snap.data().secretHash && !sameHash(snap.data().secretHash, secretHash)) {
      throw fail(403, 'Device secret does not match.');
    }

    // A token belongs to exactly one record: remove stale copies (e.g. after the app lost its device id).
    const dupes = await db.collection('pushDevices').where('token', '==', token).get();
    for (const d of dupes.docs) if (d.id !== deviceId) await d.ref.delete();

    await ref.set({
      uid: actor.uid, token, active: true, platform, secretHash,
      linked: actor.linked, sessionUid: actor.sessionUid, updatedAt: now()
    });
    return { status: 200, json: { ok: true, uid: actor.uid } };
  }

  // -------------------------------------------------------------- unregister
  async function unregister(body) {
    const deviceId = need(DEVICE_RE, body.deviceId, 'device id');
    const ref = db.doc(`pushDevices/${deviceId}`);
    const snap = await ref.get();
    if (!snap.exists) return { status: 200, json: { ok: true } };   // idempotent
    const rec = snap.data();

    if (body.deviceSecret !== undefined) {
      // The installation itself proves ownership (works after sign-out and even if the session expired).
      const secret = need(SECRET_RE, body.deviceSecret, 'device secret');
      if (!rec.secretHash || !sameHash(rec.secretHash, sha256(secret))) throw fail(403, 'Device secret does not match.');
    } else {
      const actor = await actorFrom(body.idToken);
      if (rec.uid !== actor.uid) throw fail(403, 'This device belongs to another account.');
    }
    await ref.set({ ...rec, active: false, token: '', updatedAt: now() });
    return { status: 200, json: { ok: true } };
  }

  // ------------------------------------------------------------------ notify
  async function notify(body) {
    const actor = await actorFrom(body.idToken);
    const chatId = need(ID_RE, body.chatId, 'conversation id');
    const messageId = need(ID_RE, body.messageId, 'message id');

    const chatSnap = await db.doc(`chats/${chatId}`).get();
    if (!chatSnap.exists) throw fail(404, 'Conversation not found.');
    const chat = chatSnap.data();
    const participants = (Array.isArray(chat.participants) ? chat.participants : []).filter((p) => typeof p === 'string');
    if (!participants.includes(actor.uid)) throw fail(403, 'You are not part of this conversation.');

    const msgSnap = await db.doc(`chats/${chatId}/messages/${messageId}`).get();
    if (!msgSnap.exists) throw fail(404, 'Message not found.');
    const m = msgSnap.data();
    if (m.senderId !== actor.uid) throw fail(403, 'You did not send this message.');

    const t = now();
    const sentAt = toMs(m.timestamp);
    if (!sentAt) throw fail(404, 'Message is not committed yet.');
    if (t - sentAt > MAX_AGE_MS) return { status: 200, json: { ok: true, skipped: 'too-old' } };
    const expiresAt = toMs(m.expiresAt);
    if (expiresAt && expiresAt <= t) return { status: 200, json: { ok: true, skipped: 'expired' } };

    // Exactly-once: the first caller wins, everyone else gets "duplicate".
    const sentRef = db.doc(`pushSent/${chatId}__${messageId}`);
    try { await sentRef.create({ at: t, by: actor.uid }); }
    catch (e) { if (isExists(e)) return { status: 200, json: { ok: true, duplicate: true } }; throw e; }

    const isGroup = chat.isGroup === true;
    const recipients = [...new Set(participants.filter((p) => p !== actor.uid))];
    const result = { ok: true, recipients: recipients.length, eligible: 0, sent: 0, failed: 0, removed: 0 };
    if (!recipients.length) return { status: 200, json: result };

    const getAll = async (refs) => {
      const out = [];
      for (const c of chunk(refs, 100)) out.push(...(await db.getAll(...c)));
      return out;
    };
    const [userSnaps, blockSnaps, senderSnap] = await Promise.all([
      getAll(recipients.map((r) => db.doc(`user/${r}`))),
      getAll(recipients.map((r) => db.doc(`user/${r}/blockedUsers/${actor.uid}`))),
      db.doc(`user/${actor.uid}`).get()
    ]);

    // Respect each recipient's own notification choices (same rules the app applies on-screen).
    const eligible = [];
    const showPreview = {};
    recipients.forEach((uid, i) => {
      const settings = (userSnaps[i].exists && userSnaps[i].data().settings) || {};
      if (settings.msgNotif === false) return;
      if (isGroup && settings.grpNotif === false) return;
      if (blockSnaps[i].exists) return;
      if (Array.isArray(chat.mutedBy) && chat.mutedBy.includes(uid)) {
        const until = chat.muteUntil && chat.muteUntil[uid];
        const untilMs = until == null ? null : toMs(until) || new Date(until).getTime();
        if (untilMs === null || (Number.isFinite(untilMs) && untilMs > t)) return;
      }
      eligible.push(uid);
      showPreview[uid] = settings.previews !== false;
    });
    result.eligible = eligible.length;
    if (!eligible.length) return { status: 200, json: result };

    // Active devices of the eligible accounts only.
    let devices = [];
    for (const c of chunk(eligible, 30)) {
      const q = await db.collection('pushDevices').where('uid', 'in', c).where('active', '==', true).get();
      devices.push(...q.docs.map((d) => ({ id: d.id, ref: d.ref, ...d.data() })));
    }
    devices = devices.filter((d) => typeof d.token === 'string' && d.token.length > 0);

    // A linked device whose authorisation was revoked must stop receiving pushes at once.
    const linked = devices.filter((d) => d.linked && d.sessionUid);
    if (linked.length) {
      const sess = await getAll(linked.map((d) => db.doc(`deviceSessions/${d.sessionUid}`)));
      const revoked = new Set();
      linked.forEach((d, i) => {
        const s = sess[i];
        if (!s.exists || s.data().status !== 'active' || s.data().ownerUid !== d.uid) revoked.add(d.id);
      });
      for (const d of devices) if (revoked.has(d.id)) await d.ref.set({ active: false, token: '', updatedAt: t }, { merge: true });
      devices = devices.filter((d) => !revoked.has(d.id));
    }
    if (!devices.length) return { status: 200, json: result };

    const senderData = senderSnap.exists ? senderSnap.data() : {};
    const senderName = String(senderData.userFullname || '').trim().slice(0, 60);
    // The sender's profile picture is shown in the notification only to people who may see it in the app
    // (the sender's own "profile photo" privacy setting: Everyone / Contacts / Nobody).
    const pfpPrivacy = (senderData.privacy && senderData.privacy.pfp) || 'Everyone';
    const senderPic = photoUrl(senderData.profileImage);
    const photoFor = {};
    if (senderPic && pfpPrivacy !== 'Nobody') {
      if (pfpPrivacy === 'Contacts') {
        const cs = await getAll(eligible.map((r) => db.doc(`user/${actor.uid}/contacts/${r}`)));
        eligible.forEach((r, i) => { if (cs[i].exists) photoFor[r] = senderPic; });
      } else eligible.forEach((r) => { photoFor[r] = senderPic; });
    }
    const groupPic = isGroup ? photoUrl(chat.groupImage) : '';
    const groupName = String(chat.groupName || chat.name || 'Group chat').trim().slice(0, 60);
    const preview = previewFor(m);

    const messages = devices.map((d) => {
      const data = { type: 'message', chatId, messageId, recipientUid: d.uid, isGroup: isGroup ? '1' : '0', ts: String(sentAt) };
      if (senderName) data.senderName = senderName;
      if (isGroup) data.groupName = groupName;
      if (photoFor[d.uid]) data.senderPhoto = photoFor[d.uid];
      if (groupPic) data.groupPhoto = groupPic;
      if (preview && showPreview[d.uid]) data.preview = preview;   // message text only if that user allows previews
      return { token: d.token, data, android: { priority: 'high', ttl: TTL_MS } };
    });

    let transient = 0;
    let offset = 0;
    for (const c of chunk(messages, 500)) {
      const res = await messaging.sendEach(c);
      for (let i = 0; i < c.length; i++) {
        const r = res.responses[i], dev = devices[offset + i];
        if (r.success) { result.sent++; continue; }
        result.failed++;
        const code = r.error && r.error.code;
        if (DEAD_TOKEN_CODES.has(code)) {                       // uninstalled / token rotated: stop using it
          await dev.ref.set({ active: false, token: '', updatedAt: t }, { merge: true });
          result.removed++;
        } else {
          transient++;
          log('FCM send failed', code);
        }
      }
      offset += c.length;
    }

    // Nothing got through for a temporary reason -> allow the sender's client to retry this message.
    if (result.sent === 0 && transient > 0) {
      await sentRef.delete().catch(() => {});
      throw fail(502, 'Push service temporarily unavailable.');
    }
    return { status: 200, json: result };
  }


  // ------------------------------------------------- shared: deliver a non-chat push to a list of accounts
  async function deliver(uids, buildData, actorUid) {
    const result = { ok: true, recipients: uids.length, eligible: 0, sent: 0, failed: 0, removed: 0 };
    const getAllRefs = async (refs) => { const out = []; for (const c of chunk(refs, 100)) out.push(...(await db.getAll(...c))); return out; };
    const eligible = [];
    for (const c of chunk(uids, 100)) {
      const [users, blocks] = await Promise.all([
        getAllRefs(c.map((u) => db.doc(`user/${u}`))),
        actorUid ? getAllRefs(c.map((u) => db.doc(`user/${u}/blockedUsers/${actorUid}`))) : Promise.resolve([])
      ]);
      c.forEach((u, i) => {
        const settings = (users[i].exists && users[i].data().settings) || {};
        if (settings.msgNotif === false) return;
        if (blocks[i] && blocks[i].exists) return;
        eligible.push({ uid: u, preview: settings.previews !== false });
      });
    }
    result.eligible = eligible.length;
    if (!eligible.length) return result;
    const byUid = new Map(eligible.map((e) => [e.uid, e]));
    let devices = [];
    for (const c of chunk([...byUid.keys()], 30)) {
      const q = await db.collection('pushDevices').where('uid', 'in', c).where('active', '==', true).get();
      devices.push(...q.docs.map((d) => ({ id: d.id, ref: d.ref, ...d.data() })));
    }
    devices = devices.filter((d) => typeof d.token === 'string' && d.token.length > 0);
    const t = now();
    const messages = devices.map((d) => ({
      token: d.token,
      data: buildData(d.uid, byUid.get(d.uid).preview),
      android: { priority: 'high', ttl: TTL_MS }
    }));
    let offset = 0;
    for (const c of chunk(messages, 500)) {
      const res = await messaging.sendEach(c);
      for (let i = 0; i < c.length; i++) {
        const r = res.responses[i], dev = devices[offset + i];
        if (r.success) { result.sent++; continue; }
        result.failed++;
        if (DEAD_TOKEN_CODES.has(r.error && r.error.code)) { await dev.ref.set({ active: false, token: '', updatedAt: t }, { merge: true }); result.removed++; }
        else log('FCM send failed', r.error && r.error.code);
      }
      offset += c.length;
    }
    return result;
  }

  // ----------------------------------------------------------- notifyChannel (a new post in a channel)
  async function notifyChannel(body) {
    const actor = await actorFrom(body.idToken);
    const channelId = need(ID_RE, body.channelId, 'channel id');
    const postId = need(ID_RE, body.postId, 'post id');
    const chSnap = await db.doc(`channels/${channelId}`).get();
    if (!chSnap.exists || chSnap.data().deleted === true) throw fail(404, 'Channel not found.');
    const ch = chSnap.data();
    const isStaff = ch.ownerId === actor.uid || (Array.isArray(ch.admins) && ch.admins.includes(actor.uid));
    if (!isStaff) throw fail(403, 'Only the channel owner or an admin can announce a post.');
    const postSnap = await db.doc(`channels/${channelId}/posts/${postId}`).get();
    if (!postSnap.exists) throw fail(404, 'Post not found.');
    const post = postSnap.data();
    if (post.authorId !== actor.uid) throw fail(403, 'You did not publish this post.');
    const sentAt = toMs(post.createdAt);
    if (!sentAt) throw fail(404, 'Post is not committed yet.');
    if (now() - sentAt > MAX_AGE_MS) return { status: 200, json: { ok: true, skipped: 'too-old' } };

    const sentRef = db.doc(`pushSent/channel_${channelId}__${postId}`);
    try { await sentRef.create({ at: now(), by: actor.uid }); }
    catch (e) { if (isExists(e)) return { status: 200, json: { ok: true, duplicate: true } }; throw e; }

    const followers = [];
    let last = null;
    for (let page = 0; page < 10; page++) {            // up to 5000 followers per post
      let q = db.collection(`channels/${channelId}/followers`).orderBy('__name__').limit(500);
      if (last) q = q.startAfter(last);
      const snap = await q.get();
      snap.docs.forEach((d) => { if (d.id !== actor.uid && ID_RE.test(d.id)) followers.push(d.id); });
      if (snap.size < 500) break;
      last = snap.docs[snap.docs.length - 1];
    }
    const name = String(ch.name || 'Channel').trim().slice(0, 60);
    const preview = previewFor({ text: post.text, media: post.media, type: post.type, poll: post.poll });
    const photo = photoUrl(ch.imageUrl);
    const result = await deliver(followers, (uid, showPreview) => {
      const data = { type: 'channel', channelId, postId, recipientUid: uid, senderName: name, ts: String(sentAt) };
      if (photo) data.senderPhoto = photo;
      if (preview && showPreview) data.preview = preview;
      return data;
    }, actor.uid);
    return { status: 200, json: result };
  }

  // ------------------------------------------- notifyAnnouncement (official NetChat message from administration)
  async function notifyAnnouncement(body) {
    const actor = await actorFrom(body.idToken);
    const broadcastId = need(ID_RE, body.broadcastId, 'broadcast id');
    const bSnap = await db.doc(`broadcasts/${broadcastId}`).get();
    if (!bSnap.exists) throw fail(404, 'Broadcast not found.');
    const b = bSnap.data();
    if (b.createdBy !== actor.uid) throw fail(403, 'You did not create this broadcast.');
    const created = toMs(b.createdAt);
    if (!created || now() - created > 6 * 60 * 60 * 1000) return { status: 200, json: { ok: true, skipped: 'too-old' } };

    const sentRef = db.doc(`pushSent/announcement__${broadcastId}`);
    try { await sentRef.create({ at: now(), by: actor.uid }); }
    catch (e) { if (isExists(e)) return { status: 200, json: { ok: true, duplicate: true } }; throw e; }

    const uids = [];
    let last = null;
    for (let page = 0; page < 10; page++) {            // up to 5000 delivered recipients per broadcast
      let q = db.collection(`broadcasts/${broadcastId}/deliveries`).where('status', '==', 'sent').orderBy('__name__').limit(500);
      if (last) q = q.startAfter(last);
      const snap = await q.get();
      snap.docs.forEach((d) => { if (ID_RE.test(d.id)) uids.push(d.id); });
      if (snap.size < 500) break;
      last = snap.docs[snap.docs.length - 1];
    }
    const title = String(b.title || 'NetChat').trim().slice(0, 80);
    const text = String(b.body || '').replace(/\s+/g, ' ').trim();
    const preview = text.length > 100 ? text.slice(0, 99) + '…' : text;
    const result = await deliver(uids, (uid) => {
      const data = { type: 'announcement', broadcastId, recipientUid: uid, senderName: 'NetChat', title, ts: String(created) };
      if (preview) data.preview = preview;
      return data;
    }, '');
    return { status: 200, json: result };
  }

  async function handle(body) {
    try {
      if (!body || typeof body !== 'object') throw fail(400, 'Invalid request.');
      switch (body.action) {
        case 'register': return await register(body);
        case 'unregister': return await unregister(body);
        case 'notify': return await notify(body);
        case 'notifyChannel': return await notifyChannel(body);
        case 'notifyAnnouncement': return await notifyAnnouncement(body);
        default: throw fail(400, 'Unknown action.');
      }
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, json: { error: e.message } };
      log('push error', e && e.message);
      return { status: 500, json: { error: 'Server error.' } };
    }
  }

  return { handle };
}
