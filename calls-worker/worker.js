// NetChat call tokens: gives a LiveKit pass only to a signed-in person who belongs to the call.
const PROJECT = "example-48a2b";
const ORIGIN = "https://netvera001.github.io";      // default; override with the ALLOWED_ORIGINS variable (comma separated)
const CORS = { "Access-Control-Allow-Origin": ORIGIN, "Access-Control-Allow-Headers": "Authorization, Content-Type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS", Vary: "Origin" };
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });

const b64 = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const enc = (obj) => b64(new TextEncoder().encode(JSON.stringify(obj)));
const claims = (jwt) => JSON.parse(atob(jwt.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));

// Read a Firestore document AS THE USER: Google checks the sign-in token and your security rules.
async function read(path, token) {
  const r = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents/${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return r.ok ? (await r.json()).fields || {} : null;
}
const list = (f) => (f?.arrayValue?.values || []).map((v) => v.stringValue);

/* ---------- group calls (server authority) ----------
   Who is host, who was removed and whether the call is locked come from calls/{id}, which only the host can
   change (firestore.rules). Who is actually in the call comes from LiveKit, which also enforces the 20 limit. */
const MAX_GROUP = 20;
async function roomApi(env, room, method, body) {
  const now = Math.floor(Date.now() / 1000);
  const admin = await sign({ iss: env.LIVEKIT_API_KEY, nbf: now - 10, exp: now + 60, video: { roomCreate: true, roomAdmin: true, room } }, env.LIVEKIT_API_SECRET);
  const base = env.LIVEKIT_URL.replace(/^ws/, "http").replace(/\/+$/, "");
  return fetch(`${base}/twirp/livekit.RoomService/${method}`, { method: "POST", headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}
async function inRoom(env, room) {
  const res = await roomApi(env, room, "ListParticipants", { room });
  if (res.status === 404) return [];
  if (!res.ok) throw new Error(explain(res.status));
  return (await res.json()).participants || [];
}

async function groupToken(callId, call, user, token, env) {
  const host = call.createdBy?.stringValue === user.sub;
  const chatId = call.offer?.mapValue?.fields?.conversationId?.stringValue;
  if (list(call.removed).includes(user.sub)) return reply({ error: "The host removed you from this call", code: "removed" }, 403);
  if (!chatId) return reply({ error: "This call has no group" }, 403);
  const chat = await read(`chats/${encodeURIComponent(chatId)}`, token);
  if (!chat || !list(chat.participants).includes(user.sub)) return reply({ error: "You are not in this group", code: "forbidden" }, 403);
  // create-if-missing BEFORE anyone connects, so LiveKit never auto-creates a room without the limit
  const made = await roomApi(env, callId, "CreateRoom", { name: callId, max_participants: MAX_GROUP, empty_timeout: 120, departure_timeout: 30 });
  if (!made.ok) return reply({ error: explain(made.status) }, 502);
  const people = await inRoom(env, callId);
  const already = people.some((p) => p.identity === user.sub);
  if (call.locked?.booleanValue && !host && !already && !list(call.admitted).includes(user.sub)) return reply({ error: "The host has locked this call", code: "locked" }, 423);
  if (!already && people.length >= MAX_GROUP) return reply({ error: "Call is full", code: "full" }, 409);
  const now = Math.floor(Date.now() / 1000);
  // short-lived: it is only needed to get in (LiveKit refreshes it for people who are connected)
  const pass = await sign({ iss: env.LIVEKIT_API_KEY, sub: user.sub, nbf: now - 10, exp: now + 120,
    video: { room: callId, roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false, canPublishSources: ["camera", "microphone"] } }, env.LIVEKIT_API_SECRET);
  return reply({ url: env.LIVEKIT_URL, token: pass, host, max: MAX_GROUP });
}

/* host actions. The host can only ever turn a microphone or camera OFF. */
async function hostAction(callId, call, user, env, body) {
  if (call.createdBy?.stringValue !== user.sub) return reply({ error: "Only the host can do that" }, 403);
  const { action, uid } = body;
  if (action === "end") {
    if (call.status?.stringValue !== "ended") return reply({ error: "The call is still live" }, 409);
    const gone = await roomApi(env, callId, "DeleteRoom", { room: callId });
    return gone.ok || gone.status === 404 ? reply({ ok: true }) : reply({ error: explain(gone.status) }, 502);
  }
  if (!["mute", "camera", "remove"].includes(action) || !/^[A-Za-z0-9_-]{1,128}$/.test(uid || "") || uid === user.sub) return reply({ error: "Bad request" }, 400);
  if (action === "remove") {
    if (!list(call.removed).includes(uid)) return reply({ error: "Mark the person as removed first" }, 409);
    const gone = await roomApi(env, callId, "RemoveParticipant", { room: callId, identity: uid });
    return gone.ok || gone.status === 404 ? reply({ ok: true }) : reply({ error: explain(gone.status) }, 502);
  }
  const who = (await inRoom(env, callId)).find((p) => p.identity === uid);
  if (!who) return reply({ error: "That person is not in the call" }, 404);
  const source = action === "mute" ? "MICROPHONE" : "CAMERA";
  for (const t of who.tracks || []) {
    if (t.source !== source || t.muted) continue;
    const res = await roomApi(env, callId, "MutePublishedTrack", { room: callId, identity: uid, track_sid: t.sid, muted: true });
    if (!res.ok) return reply({ error: explain(res.status) }, 502);
  }
  return reply({ ok: true });
}

async function sign(payload, secret) {
  const data = `${enc({ alg: "HS256", typ: "JWT" })}.${enc(payload)}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${data}.${b64(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data)))}`;
}

/* ---------- Live Rooms ---------- */
const DEFAULT_LIMITS = { enabled: false, maxListeners: 30, maxMinutes: 60 };
const num = (f, d) => Number(f?.integerValue ?? f?.doubleValue ?? d);

// secrets pasted on a phone often carry a space, a new line or quote marks: remove them
const clean = (v) => String(v || "").trim().replace(/^["']+|["']+$/g, "");
const settings = (env) => ({ LIVEKIT_URL: clean(env.LIVEKIT_URL), LIVEKIT_API_KEY: clean(env.LIVEKIT_API_KEY), LIVEKIT_API_SECRET: clean(env.LIVEKIT_API_SECRET) });
const explain = (status) => status === 401 || status === 403 ? "LiveKit rejected the API key or secret" : status === 404 ? "LIVEKIT_URL points to the wrong address" : `LiveKit answered with error ${status}`;
// Health check: tries the keys against LiveKit without revealing them.
async function check(env) {
  try {
    const now = Math.floor(Date.now() / 1000);
    const admin = await sign({ iss: env.LIVEKIT_API_KEY, nbf: now - 10, exp: now + 60, video: { roomList: true } }, env.LIVEKIT_API_SECRET);
    const res = await fetch(`${env.LIVEKIT_URL.replace(/^ws/, "http").replace(/\/+$/, "")}/twirp/livekit.RoomService/ListRooms`, { method: "POST", headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" }, body: "{}" });
    return res.ok ? "connected" : explain(res.status);
  } catch { return "Cannot reach the address in LIVEKIT_URL"; }
}

async function livekit(env, method, body) {   // LiveKit's server API: create or delete a room
  const now = Math.floor(Date.now() / 1000);
  const admin = await sign({ iss: env.LIVEKIT_API_KEY, nbf: now - 10, exp: now + 60, video: { roomCreate: true } }, env.LIVEKIT_API_SECRET);
  const base = env.LIVEKIT_URL.trim().replace(/^ws/, "http").replace(/\/$/, "");
  return fetch(`${base}/twirp/livekit.RoomService/${method}`, { method: "POST", headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

const MAX_SPEAKERS = 8;
async function setSpeaker(env, room, host, user, target, allow, remove = false) {   // only the host can give the mic; anyone can hand theirs back
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(target || "")) return reply({ error: "Bad request" }, 400);
  if (!host && (allow || target !== user.sub)) return reply({ error: "Only the host can do that" }, 403);
  const name = room, now = Math.floor(Date.now() / 1000);
  const admin = await sign({ iss: env.LIVEKIT_API_KEY, nbf: now - 10, exp: now + 60, video: { roomAdmin: true, room: name } }, env.LIVEKIT_API_SECRET);
  const call = (method, body) => fetch(`${env.LIVEKIT_URL.replace(/^ws/, "http").replace(/\/+$/, "")}/twirp/livekit.RoomService/${method}`, { method: "POST", headers: { Authorization: `Bearer ${admin}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (remove) {
    const gone = await call("RemoveParticipant", { room: name, identity: target });
    return gone.ok || gone.status === 404 ? reply({ ok: true }) : reply({ error: explain(gone.status) }, 502);
  }
  if (allow) {
    const res = await call("ListParticipants", { room: name });
    const people = res.ok ? (await res.json()).participants || [] : [];
    if (people.filter((p) => p.identity !== user.sub && p.identity !== target && p.permission?.can_publish !== false && p.permission?.canPublish).length >= MAX_SPEAKERS)
      return reply({ error: `Only ${MAX_SPEAKERS} speakers can be on stage` }, 409);
  }
  const res = await call("UpdateParticipant", { room: name, identity: target, permission: { can_subscribe: true, can_publish: !!allow, can_publish_data: false, can_publish_sources: ["MICROPHONE"] } });
  return res.ok ? reply({ ok: true }) : reply({ error: res.status === 404 ? "That person has left the room" : explain(res.status) }, 502);
}

async function liveRoom(path, roomId, token, user, env, body) {
  const room = await read(`liveRooms/${roomId}`, token);   // security rules refuse private rooms to people not invited
  if (!room) return reply({ error: "This room is private or no longer exists" }, 403);
  const name = `live_${roomId}`, host = room.hostId?.stringValue === user.sub;
  if (path === "/room-end") {
    if (room.status?.stringValue !== "ended") return reply({ error: "The room is still live" }, 409);
    await livekit(env, "DeleteRoom", { room: name });        // disconnects everyone
    return reply({ ok: true });
  }
  const uids = (f) => (f?.arrayValue?.values || []).map((v) => v.stringValue);
  const mods = uids(room.mods), mod = mods.includes(user.sub);
  if (path === "/speaker" || path === "/moderate") {
    const target = body.uid;
    if (mod && !host && target !== user.sub && (target === room.hostId?.stringValue || mods.includes(target))) return reply({ error: "Moderators can’t act on the host or other moderators" }, 403);
    if (path === "/moderate" && !host && !mod) return reply({ error: "Only the host or a moderator can do that" }, 403);
    return setSpeaker(env, name, host || mod, user, target, body.allow === true, path === "/moderate" && target !== user.sub);
  }
  if (!host && uids(room.banned).includes(user.sub)) return reply({ error: "You were removed from this room" }, 403);
  if (!host && !mod && room.locked?.booleanValue) return reply({ error: "The host has locked this room" }, 403);
  const config = await read("appConfig/liveRooms", token);
  const limits = { enabled: config?.enabled?.booleanValue ?? DEFAULT_LIMITS.enabled, maxListeners: num(config?.maxListeners, DEFAULT_LIMITS.maxListeners), maxMinutes: num(config?.maxMinutes, DEFAULT_LIMITS.maxMinutes) };
  if (!limits.enabled) {   // closed to the public: only the admin's test accounts get in
    const testers = (config?.testers?.arrayValue?.values || []).map((v) => v.stringValue);
    const id = testers.length ? (await read(`user/${user.sub}`, token))?.netChatID?.stringValue : null;
    if (!id || !testers.includes(id)) return reply({ error: "Live Rooms are not available yet" }, 403);
  }
  const left = Math.floor((Date.parse((room.startedAt || room.createdAt)?.timestampValue) + limits.maxMinutes * 60000 - Date.now()) / 1000);
  if (room.status?.stringValue !== "live" || !(left > 0)) return reply({ error: "This room has ended" }, 410);
  if (!host && Date.now() - Date.parse(room.lastSeen?.timestampValue) > 90000) return reply({ error: "The host is not in the room" }, 410);
  if (host) {
    const made = await livekit(env, "CreateRoom", { name, max_participants: limits.maxListeners + 1, empty_timeout: 60, departure_timeout: 30 });
    if (!made.ok) return reply({ error: explain(made.status) }, 502);
  }
  const profile = await read(`user/${user.sub}`, token);
  const now = Math.floor(Date.now() / 1000);
  const pass = await sign({ iss: env.LIVEKIT_API_KEY, sub: user.sub, nbf: now - 10, exp: now + Math.min(left, 120),
    name: (profile?.userFullname?.stringValue || "NetChat user").slice(0, 60),
    video: { room: name, roomJoin: true, canSubscribe: true, canPublish: host, canPublishData: false, ...(host ? { canPublishSources: ["microphone"] } : {}) } }, env.LIVEKIT_API_SECRET);
  return reply({ url: env.LIVEKIT_URL.trim(), token: pass, host, maxMinutes: limits.maxMinutes });
}

async function handle(request, rawEnv) {
    const env = settings(rawEnv);
    const { pathname } = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    // Health check: says only whether each secret exists, never its value.
    if (request.method === "GET") return reply({ ok: true, url: !!env.LIVEKIT_URL, key: !!env.LIVEKIT_API_KEY, secret: !!env.LIVEKIT_API_SECRET, livekit: await check(env) });
    if (request.method !== "POST" || !["/token", "/host", "/room", "/room-end", "/speaker", "/moderate"].includes(pathname)) return reply({ error: "Not found" }, 404);
    try {
      const token = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
      const body = await request.json();
      const { callId, roomId } = body;
      const forCall = pathname === "/token" || pathname === "/host";
      const id = forCall ? callId : roomId;
      if (!token || !/^[A-Za-z0-9_-]{1,100}$/.test(id || "")) return reply({ error: "Bad request" }, 400);
      const user = claims(token);
      if (user.aud !== PROJECT) return reply({ error: "Wrong project" }, 401);
      if (!forCall) return await liveRoom(pathname, id, token, user, env, body);
      const call = await read(`calls/${callId}`, token);
      if (!call || !list(call.participants).includes(user.sub)) return reply({ error: "You are not in this call" }, 403);
      if (pathname === "/host") return await hostAction(callId, call, user, env, body);
      if (!["calling", "connected"].includes(call.status?.stringValue)) return reply({ error: "This call has ended" }, 410);
      if (call.kind?.stringValue === "group") return await groupToken(callId, call, user, token, env);
      const chatId = call.offer?.mapValue?.fields?.conversationId?.stringValue;
      if (list(call.participants).length > 2 && chatId) {
        const chat = await read(`chats/${encodeURIComponent(chatId)}`, token);
        if (!chat || !list(chat.participants).includes(user.sub)) return reply({ error: "You are not in this group" }, 403);
      }
      const now = Math.floor(Date.now() / 1000);
      const pass = await sign({ iss: env.LIVEKIT_API_KEY, sub: user.sub, nbf: now - 10, exp: now + 3600,
        video: { room: callId, roomJoin: true, canPublish: true, canSubscribe: true } }, env.LIVEKIT_API_SECRET);
      return reply({ url: env.LIVEKIT_URL.trim(), token: pass });
    } catch {
      return reply({ error: "Could not create a pass" }, 500);
    }
}

export default {
  async fetch(request, env) {
    const res = await handle(request, env);
    const allowed = String(env.ALLOWED_ORIGINS || ORIGIN).split(",").map((x) => x.trim()).filter(Boolean);
    const origin = request.headers.get("Origin");
    const headers = new Headers(res.headers);
    headers.set("Access-Control-Allow-Origin", allowed.includes(origin) ? origin : allowed[0]);
    return new Response(res.body, { status: res.status, headers });
  }
};
