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

// Pictures: only our own media host is ever put in a notification (the phone enforces the same rule).
const cleanPhoto = (u) => (typeof u === 'string' && /^https:\/\/res\.cloudinary\.com\/[^\s"'<>]{4,480}$/.test(u) ? u : '');
const clip = (v, n) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, n);
const OFFICIAL_QUIET = new Set(['announcement', 'invitation']);   // these respect the "message notifications" switch; account notices always go out
const FRESH_MS = 15 * 60 * 1000;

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
    // Picture shown in the notification: the GROUP picture for groups, otherwise the SENDER's profile picture,
    // honouring the sender's "Profile photo" privacy (Everyone / Contacts / Nobody) for each recipient.
    const senderData = senderSnap.exists ? senderSnap.data() : {};
    const senderPhoto = cleanPhoto(senderData.profileImage);
    const photoPrivacy = (senderData.privacy && senderData.privacy.pfp) || 'Everyone';
    let contactSnaps = null;
    if (!isGroup && senderPhoto && photoPrivacy === 'Contacts') {
      contactSnaps = await getAll(recipients.map((r) => db.doc(`user/${actor.uid}/contacts/${r}`)));
    }
    const photoFor = {};
    recipients.forEach((uid, i) => {
      if (isGroup) photoFor[uid] = cleanPhoto(chat.groupImage);
      else if (!senderPhoto || photoPrivacy === 'Nobody') photoFor[uid] = '';
      else if (photoPrivacy === 'Contacts') photoFor[uid] = contactSnaps && contactSnaps[i].exists ? senderPhoto : '';
      else photoFor[uid] = senderPhoto;
    });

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

    const senderName = String((senderSnap.exists && senderSnap.data().userFullname) || '').trim().slice(0, 60);
    const groupName = String(chat.groupName || chat.name || 'Group chat').trim().slice(0, 60);
    const preview = previewFor(m);

    const messages = devices.map((d) => {
      const data = { type: 'message', chatId, messageId, recipientUid: d.uid, isGroup: isGroup ? '1' : '0', ts: String(sentAt) };
      if (senderName) data.senderName = senderName;
      if (isGroup) data.groupName = groupName;
      if (photoFor[d.uid]) data.photo = photoFor[d.uid];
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


  // ------------------------------------------------- shared: devices + sending
  async function activeDevices(uids) {
    const out = [];
    const groups = chunk([...new Set(uids)], 30);
    for (const part of chunk(groups, 8)) {                         // 8 queries at a time keeps big channels fast
      const res = await Promise.all(part.map((c) => db.collection('pushDevices').where('uid', 'in', c).where('active', '==', true).get()));
      for (const q of res) out.push(...q.docs.map((d) => ({ id: d.id, ref: d.ref, ...d.data() })));
    }
    let devices = out.filter((d) => typeof d.token === 'string' && d.token.length > 0);
    const linked = devices.filter((d) => d.linked && d.sessionUid);
    if (linked.length) {                                           // a revoked linked device must stop receiving pushes
      const t = now();
      const sess = [];
      for (const c of chunk(linked.map((d) => db.doc(`deviceSessions/${d.sessionUid}`)), 100)) sess.push(...(await db.getAll(...c)));
      const revoked = new Set();
      linked.forEach((d, i) => { const s = sess[i]; if (!s.exists || s.data().status !== 'active' || s.data().ownerUid !== d.uid) revoked.add(d.id); });
      for (const d of devices) if (revoked.has(d.id)) await d.ref.set({ active: false, token: '', updatedAt: t }, { merge: true });
      devices = devices.filter((d) => !revoked.has(d.id));
    }
    return devices;
  }

  /** Sends data-only pushes. Returns counts; dead tokens are switched off. */
  async function deliver(devices, dataFor, result, ttl = TTL_MS) {
    const t = now();
    const messages = devices.map((d) => ({ token: d.token, data: dataFor(d), android: { priority: 'high', ttl } }));
    let transient = 0, offset = 0;
    for (const c of chunk(messages, 500)) {
      const res = await messaging.sendEach(c);
      for (let i = 0; i < c.length; i++) {
        const r = res.responses[i], dev = devices[offset + i];
        if (r.success) { result.sent++; continue; }
        result.failed++;
        const code = r.error && r.error.code;
        if (DEAD_TOKEN_CODES.has(code)) { await dev.ref.set({ active: false, token: '', updatedAt: t }, { merge: true }); result.removed++; }
        else { transient++; log('FCM send failed', code); }
      }
      offset += c.length;
    }
    return transient;
  }

  async function userSettings(uids) {
    const out = {};
    const snaps = [];
    for (const c of chunk(uids, 100)) snaps.push(...(await db.getAll(...c.map((u) => db.doc(`user/${u}`)))));
    uids.forEach((u, i) => { out[u] = (snaps[i].exists && snaps[i].data().settings) || {}; });
    return out;
  }

  // ----------------------------------------------------------- notifyChannel
  /** A channel owner/admin published a post: tell every follower (and the other admins) - with the CHANNEL picture. */
  async function notifyChannel(body) {
    const actor = await actorFrom(body.idToken);
    const channelId = need(ID_RE, body.channelId, 'channel id');
    const postId = need(ID_RE, body.postId, 'post id');

    const chSnap = await db.doc(`channels/${channelId}`).get();
    if (!chSnap.exists || chSnap.data().deleted === true) throw fail(404, 'Channel not found.');
    const ch = chSnap.data();
    const admins = (Array.isArray(ch.admins) ? ch.admins : []).filter((a) => typeof a === 'string');
    if (ch.ownerId !== actor.uid && !admins.includes(actor.uid)) throw fail(403, 'Only the channel owner or an admin can announce a post.');

    const postSnap = await db.doc(`channels/${channelId}/posts/${postId}`).get();
    if (!postSnap.exists) throw fail(404, 'Post not found.');
    const post = postSnap.data();
    if (post.authorId !== actor.uid) throw fail(403, 'You did not publish this post.');
    const t = now();
    const at = toMs(post.createdAt);
    if (!at) throw fail(404, 'Post is not committed yet.');
    if (t - at > FRESH_MS) return { status: 200, json: { ok: true, skipped: 'too-old' } };

    const sentRef = db.doc(`pushSent/ch_${channelId}__${postId}`);
    try { await sentRef.create({ at: t, by: actor.uid }); }
    catch (e) { if (isExists(e)) return { status: 200, json: { ok: true, duplicate: true } }; throw e; }

    const fol = await db.collection(`channels/${channelId}/followers`).get();
    const people = new Set(fol.docs.map((d) => d.id));
    if (typeof ch.ownerId === 'string') people.add(ch.ownerId);
    admins.forEach((a) => people.add(a));
    people.delete(actor.uid);
    const recipients = [...people].filter((p) => ID_RE.test(p)).slice(0, 5000);
    const result = { ok: true, recipients: recipients.length, eligible: 0, sent: 0, failed: 0, removed: 0 };
    if (!recipients.length) return { status: 200, json: result };

    const settings = await userSettings(recipients);
    const eligible = recipients.filter((u) => settings[u].msgNotif !== false);
    result.eligible = eligible.length;
    if (!eligible.length) return { status: 200, json: result };
    const devices = await activeDevices(eligible);
    if (!devices.length) return { status: 200, json: result };

    const channelName = clip(ch.name || 'Channel', 60);
    const photo = cleanPhoto(ch.imageUrl);
    const preview = previewFor(post);
    const transient = await deliver(devices, (d) => {
      const data = { type: 'channel', channelId, postId, recipientUid: d.uid, channelName, ts: String(at) };
      if (photo) data.photo = photo;
      if (preview && settings[d.uid].previews !== false) data.preview = preview;
      return data;
    }, result);
    if (result.sent === 0 && transient > 0) { await sentRef.delete().catch(() => {}); throw fail(502, 'Push service temporarily unavailable.'); }
    return { status: 200, json: result };
  }

  // ------------------------------------------------------------ notifySystem
  /** Items that already exist in people's systemInbox (admin broadcasts, warnings, support replies, contact requests...).
   *  The caller only names WHICH items; title/text/picture are all read from Firestore, never taken from the caller. */
  async function notifySystem(body) {
    const actor = await actorFrom(body.idToken);
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 100) throw fail(400, 'Invalid items.');
    const seen = new Set();
    const items = [];
    for (const it of body.items) {
      if (!it || typeof it !== 'object') throw fail(400, 'Invalid items.');
      const uid = need(ID_RE, it.uid, 'user id'), id = need(ID_RE, it.id, 'item id');
      const key = `${uid}__${id}`;
      if (!seen.has(key)) { seen.add(key); items.push({ uid, id, key }); }
    }
    const t = now();
    const result = { ok: true, recipients: items.length, eligible: 0, sent: 0, failed: 0, removed: 0, skipped: 0 };

    const snaps = [];
    for (const c of chunk(items, 100)) snaps.push(...(await db.getAll(...c.map((x) => db.doc(`systemInbox/${x.uid}/items/${x.id}`)))));
    const valid = [];
    items.forEach((x, i) => {
      const s = snaps[i];
      if (!s.exists) { result.skipped++; return; }
      const d = s.data();
      const at = toMs(d.createdAt);
      if (!at || t - at > FRESH_MS || d.read === true) { result.skipped++; return; }
      if (d.fromUid && d.fromUid !== actor.uid) { result.skipped++; return; }   // contact requests / invitations: only their sender may announce them
      valid.push({ ...x, d, at });
    });
    if (!valid.length) return { status: 200, json: result };

    // exactly once per item
    const fresh = [];
    for (const v of valid) {
      try { await db.doc(`pushSent/sys_${v.key}`).create({ at: t, by: actor.uid }); fresh.push(v); }
      catch (e) { if (!isExists(e)) throw e; result.skipped++; }
    }
    if (!fresh.length) return { status: 200, json: result };

    const uids = [...new Set(fresh.map((v) => v.uid))];
    const settings = await userSettings(uids);
    const requesters = fresh.filter((v) => v.d.type === 'contact_request');
    const reqName = {}, reqPhoto = {};
    if (requesters.length) {
      const rs = await db.doc(`user/${actor.uid}`).get();
      const rd = rs.exists ? rs.data() : {};
      const priv = (rd.privacy && rd.privacy.pfp) || 'Everyone';
      const photo = cleanPhoto(rd.profileImage);
      const blocks = await db.getAll(...requesters.map((v) => db.doc(`user/${v.uid}/blockedUsers/${actor.uid}`)));
      const contacts = priv === 'Contacts' ? await db.getAll(...requesters.map((v) => db.doc(`user/${actor.uid}/contacts/${v.uid}`))) : null;
      requesters.forEach((v, i) => {
        v.blocked = blocks[i].exists;
        reqName[v.key] = clip(rd.userFullname || v.d.fromName || 'Someone', 60);
        reqPhoto[v.key] = !photo || priv === 'Nobody' ? '' : (priv === 'Contacts' ? (contacts && contacts[i].exists ? photo : '') : photo);
      });
    }
    const sendable = fresh.filter((v) => {
      const st = settings[v.uid];
      if (v.blocked) return false;
      if (OFFICIAL_QUIET.has(v.d.type) && st.msgNotif === false) return false;
      return true;
    });
    result.eligible = sendable.length;
    if (!sendable.length) return { status: 200, json: result };

    const devices = await activeDevices(sendable.map((v) => v.uid));
    const byUid = new Map();
    for (const d of devices) { if (!byUid.has(d.uid)) byUid.set(d.uid, []); byUid.get(d.uid).push(d); }
    let transient = 0, anySent = 0;
    for (const v of sendable) {
      const devs = byUid.get(v.uid) || [];
      if (!devs.length) continue;
      const isReq = v.d.type === 'contact_request';
      const title = isReq ? (reqName[v.key] || 'New contact request') : clip(v.d.title, 80) || 'NetChat';
      const text = isReq ? 'wants to connect with you.' : clip(v.d.body, 140);
      const showText = settings[v.uid].previews !== false;
      const r = { sent: 0, failed: 0, removed: 0 };
      const tr = await deliver(devs, (d) => {
        const data = { type: 'system', kind: clip(v.d.type, 40), itemId: v.id, recipientUid: d.uid, title, ts: String(v.at) };
        if (isReq && reqPhoto[v.key]) data.photo = reqPhoto[v.key];
        if (text && (showText || !isReq)) data.preview = text;
        return data;
      }, r);
      transient += tr;
      result.sent += r.sent; result.failed += r.failed; result.removed += r.removed; anySent += r.sent;
      if (r.sent === 0 && tr > 0) await db.doc(`pushSent/sys_${v.key}`).delete().catch(() => {});   // let the caller retry this one
    }
    if (anySent === 0 && transient > 0) throw fail(502, 'Push service temporarily unavailable.');
    return { status: 200, json: result };
  }

  /** Incoming / missed call alerts. The caller names only the call; who is told, and what it says, comes from Firestore.
   *  Sent as type 'system' so the installed Android app can already display it. */
  async function notifyCall(body) {
    const actor = await actorFrom(body.idToken);
    const callId = need(ID_RE, body.callId, 'call id');
    const missed = body.kind === 'missed';
    const snap = await db.doc(`calls/${callId}`).get();
    if (!snap.exists) throw fail(404, 'Call not found.');
    const call = snap.data();
    const people = (Array.isArray(call.participants) ? call.participants : []).filter((p) => typeof p === 'string');
    if (!people.includes(actor.uid)) throw fail(403, 'You are not part of this call.');
    const t = now();
    const result = { ok: true, recipients: 0, eligible: 0, sent: 0, failed: 0, removed: 0 };
    if (!missed && !['calling', 'connected'].includes(call.status)) return { status: 200, json: result };

    // group calls: the host may ring unanswered people again. A wave is only accepted if enough time has passed.
    let wave = Number.isInteger(body.wave) ? body.wave : 0;
    if (call.kind === 'group') {
      if (call.createdBy !== actor.uid) throw fail(403, 'Only the host can send call alerts.');
      const started = call.createdAt?.toMillis?.() ?? Number(call.createdAt) ?? t;
      wave = Math.max(0, Math.min(wave, 10, Math.floor((t - (started || t)) / 40000)));
    } else wave = 0;
    const suffix = wave ? `_w${wave}` : '';
    const removed = Array.isArray(call.removed) ? call.removed : [];

    const others = people.filter((p) => p !== actor.uid && !removed.includes(p));
    const states = others.length ? await db.getAll(...others.map((u) => db.doc(`calls/${callId}/members/${u}`))) : [];
    const ringing = Array.isArray(call.ringing) ? call.ringing : [];
    const targets = others.filter((uid, i) => {
      const state = states[i].exists ? states[i].data().state : '';
      if (['joined', 'declined', 'busy', 'left'].includes(state)) return false;
      return missed ? !ringing.includes(uid) : ringing.includes(uid);
    });
    result.recipients = targets.length;
    if (!targets.length) return { status: 200, json: result };

    const settings = await userSettings(targets);
    const blocks = await db.getAll(...targets.map((u) => db.doc(`user/${u}/blockedUsers/${actor.uid}`)));
    const eligible = [];
    for (let i = 0; i < targets.length; i++) {
      const uid = targets[i];
      if (blocks[i].exists || (settings[uid] && settings[uid].callNotif === false)) continue;
      const key = `${missed ? 'missed' : 'call'}_${callId}__${uid}${suffix}`;
      try { await db.doc(`pushSent/${key}`).create({ at: t, by: actor.uid }); eligible.push(uid); }   // once per person
      catch (e) { if (!isExists(e)) throw e; }
    }
    result.eligible = eligible.length;
    if (!eligible.length) return { status: 200, json: result };

    const me = await db.doc(`user/${actor.uid}`).get();
    const name = String((me.exists && me.data().userFullname) || 'Someone').trim().slice(0, 60);
    const kind = call.callType === 'voice' ? 'voice' : 'video';
    const group = call.title ? ` in ${String(call.title).slice(0, 60)}` : '';
    const devices = await activeDevices(eligible);
    const transient = await deliver(devices, (d) => ({
      type: 'system', kind: missed ? 'missed_call' : 'incoming_call', itemId: `${missed ? 'missed' : 'call'}_${callId}`,
      recipientUid: d.uid, ts: String(t),
      title: missed ? `Missed ${kind} call` : `Incoming ${kind} call`,
      callId, video: kind === 'video' ? '1' : '0',
      preview: missed ? `You missed a call from ${name}${group}` : `${name} is calling you${group}. Tap to answer.`
    }), result, missed ? TTL_MS : 45000);       // a ringing alert is useless once the ringing has stopped
    if (result.sent === 0 && transient > 0) {
      for (const uid of eligible) await db.doc(`pushSent/${missed ? 'missed' : 'call'}_${callId}__${uid}${suffix}`).delete().catch(() => {});
      throw fail(502, 'Push service temporarily unavailable.');
    }
    return { status: 200, json: result };
  }

  /** Live Rooms alerts. Only the host can trigger them; recipients and wording come from Firestore. */
  async function notifyRoom(body) {
    const actor = await actorFrom(body.idToken);
    const roomId = need(ID_RE, body.roomId, 'room id');
    const invite = body.kind === 'invite';
    const snap = await db.doc(`liveRooms/${roomId}`).get();
    if (!snap.exists) throw fail(404, 'Room not found.');
    const room = snap.data();
    if (room.hostId !== actor.uid) throw fail(403, 'Only the host can send room alerts.');
    const t = now();
    const result = { ok: true, recipients: 0, eligible: 0, sent: 0, failed: 0, removed: 0 };
    if (room.status === 'ended' || (!invite && room.status !== 'live')) return { status: 200, json: result };
    const invited = Array.isArray(room.invited) ? room.invited : [];
    let targets;
    if (invite) targets = (Array.isArray(body.uids) ? body.uids : []).filter((u) => invited.includes(u));
    else if (room.visibility === 'private') targets = invited;
    else {
      const [follows, reminds] = await Promise.all([
        db.collection('liveFollows').where('hostId', '==', actor.uid).limit(500).get(),
        db.collection('liveReminders').where('roomId', '==', roomId).limit(500).get()]);
      targets = [...follows.docs.map((d) => d.data().followerId), ...reminds.docs.map((d) => d.data().uid), ...invited];
    }
    targets = [...new Set(targets)].filter((u) => typeof u === 'string' && u !== actor.uid).slice(0, 500);
    result.recipients = targets.length;
    if (!targets.length) return { status: 200, json: result };
    const settings = await userSettings(targets);
    const blocks = await db.getAll(...targets.map((u) => db.doc(`user/${u}/blockedUsers/${actor.uid}`)));
    const eligible = [];
    for (let i = 0; i < targets.length; i++) {
      const uid = targets[i];
      if (blocks[i].exists || (settings[uid] && settings[uid].roomNotif === false)) continue;
      try { await db.doc(`pushSent/room_${invite ? 'invite' : 'live'}_${roomId}__${uid}`).create({ at: t, by: actor.uid }); eligible.push(uid); }
      catch (e) { if (!isExists(e)) throw e; }
    }
    result.eligible = eligible.length;
    if (!eligible.length) return { status: 200, json: result };
    const me = await db.doc(`user/${actor.uid}`).get();
    const name = String((me.exists && me.data().userFullname) || 'Someone').trim().slice(0, 60);
    const title = String(room.title || 'Live room').slice(0, 60);
    await deliver(await activeDevices(eligible), (d) => ({
      type: 'system', kind: invite ? 'room_invite' : 'room_live', itemId: `room_${roomId}`, recipientUid: d.uid, ts: String(t),
      title: invite ? 'Room invitation' : `${name} is live`,
      preview: invite ? `${name} invited you to “${title}” (${room.visibility})` : `${title}. Open Live Rooms to join.`
    }), result);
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
        case 'notifySystem': return await notifySystem(body);
        case 'notifyCall': return await notifyCall(body);
        case 'notifyRoom': return await notifyRoom(body);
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
