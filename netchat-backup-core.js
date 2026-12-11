/* NetChat — Chat Backup core (Feature 9): serialisation, compression, encryption, integrity and restore planning.
 * Pure functions only (Web Crypto + Compression Streams) so they can be unit-tested without Firebase or a DOM.
 *
 * SECURITY MODEL
 *  - The backup is encrypted in the browser with AES-256-GCM before anything is sent to Firestore.
 *  - The key is derived from a passphrase the user chooses (PBKDF2-SHA-256, >= 250 000 iterations, random 16-byte salt).
 *    The passphrase is never stored and never appears in source code. Lose it and the backup cannot be opened by anyone.
 *  - Every chunk has its own random 96-bit IV and is bound to (backupId, chunk index, chunk count) as GCM
 *    additional data, so chunks cannot be swapped, reordered, dropped or moved to another backup unnoticed.
 *  - A SHA-256 of every stored chunk is kept in the manifest as a second, independent integrity check.
 *  - Firestore rules: owner-only read/create, chunks immutable, no chunks after completion.
 */
export const BACKUP_SCHEMA = 1;
export const PBKDF2_ITERATIONS = 250000;
export const RAW_CHUNK_BYTES = 420000;               // -> ~560 KB base64, safely below Firestore's 1 MiB document limit
const KEY_CHECK_TEXT = "NETCHAT-BACKUP-KEY-CHECK-v1";
const te = new TextEncoder(), td = new TextDecoder();

export class BackupError extends Error { constructor(code, message) { super(message); this.code = code; } }

/* ---------- base64 / hex ---------- */
export function b64(u8) { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
export function unb64(str) { const s = atob(str), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return u; }
export async function sha256Hex(u8) { const d = new Uint8Array(await crypto.subtle.digest("SHA-256", u8)); return [...d].map((x) => x.toString(16).padStart(2, "0")).join(""); }

/* ---------- Firestore value <-> plain JSON ---------- */
export function toPlain(v) {
  if (v === null || v === undefined) return v ?? null;
  if (typeof v === "object") {
    if (typeof v.toMillis === "function") return { __ts: v.toMillis() };
    if (Array.isArray(v)) return v.map(toPlain);
    const o = {}; for (const [k, x] of Object.entries(v)) { const p = toPlain(x); if (p !== undefined) o[k] = p; } return o;
  }
  return v;
}
export function fromPlain(v, makeTs) {
  if (Array.isArray(v)) return v.map((x) => fromPlain(x, makeTs));
  if (v && typeof v === "object") {
    if (Object.keys(v).length === 1 && typeof v.__ts === "number") return makeTs(v.__ts);
    const o = {}; for (const [k, x] of Object.entries(v)) o[k] = fromPlain(x, makeTs); return o;
  }
  return v;
}
export const tsMs = (v) => (v && typeof v === "object" && typeof v.__ts === "number" ? v.__ts : typeof v?.toMillis === "function" ? v.toMillis() : 0);

/* ---------- keys ---------- */
export function newSalt() { return crypto.getRandomValues(new Uint8Array(16)); }
export async function deriveKey(passphrase, salt, iterations = PBKDF2_ITERATIONS) {
  if (typeof passphrase !== "string" || passphrase.length < 8) throw new BackupError("weak-passphrase", "Use a passphrase of at least 8 characters.");
  const base = await crypto.subtle.importKey("raw", te.encode(passphrase), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
export async function makeKeyCheck(key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, te.encode(KEY_CHECK_TEXT)));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12); return b64(out);
}
export async function verifyKeyCheck(key, check) {
  try { const u = unb64(check); const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: u.subarray(0, 12) }, key, u.subarray(12)); return td.decode(pt) === KEY_CHECK_TEXT; } catch (_) { return false; }
}

/* ---------- compression ---------- */
async function pipe(u8, stream) { const out = await new Response(new Blob([u8]).stream().pipeThrough(stream)).arrayBuffer(); return new Uint8Array(out); }
export const canCompress = () => typeof CompressionStream === "function" && typeof DecompressionStream === "function";
export async function gzip(u8) { return canCompress() ? { data: await pipe(u8, new CompressionStream("gzip")), compression: "gzip" } : { data: u8, compression: "none" }; }
export async function gunzip(u8, compression) {
  if (compression === "none") return u8;
  if (compression !== "gzip" || !canCompress()) throw new BackupError("unsupported", "This browser can't unpack this backup (compression not supported).");
  return pipe(u8, new DecompressionStream("gzip"));
}

/* ---------- encrypt / decrypt a whole payload as immutable chunks ---------- */
const aad = (backupId, i, n) => te.encode(`netchat-backup|${backupId}|${i}|${n}`);
export async function encryptPayload(payload, key, backupId, onProgress) {
  const json = te.encode(JSON.stringify(payload));
  const { data, compression } = await gzip(json);
  const n = Math.max(1, Math.ceil(data.length / RAW_CHUNK_BYTES)), chunks = [], hashes = [];
  let storedBytes = 0;
  for (let i = 0; i < n; i++) {
    const part = data.subarray(i * RAW_CHUNK_BYTES, (i + 1) * RAW_CHUNK_BYTES);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(backupId, i, n) }, key, part));
    const packed = new Uint8Array(12 + ct.length); packed.set(iv); packed.set(ct, 12);
    const text = b64(packed), hash = await sha256Hex(te.encode(text));
    chunks.push({ i, data: text, hash }); hashes.push(hash); storedBytes += text.length;
    onProgress?.((i + 1) / n);
  }
  return { chunks, hashes, compression, plainBytes: json.length, storedBytes };
}
/** chunks: [{i,data,hash}] in any order. Throws BackupError('integrity'|'wrong-key'|'incomplete') — never returns partial data. */
export async function decryptPayload(chunks, manifest, key, backupId, onProgress) {
  const n = manifest.chunkCount, hashes = manifest.chunkHashes || [];
  if (!Number.isInteger(n) || n < 1 || chunks.length !== n || hashes.length !== n) throw new BackupError("incomplete", "This backup is incomplete — some parts are missing.");
  const sorted = [...chunks].sort((a, b) => a.i - b.i), parts = [];
  for (let i = 0; i < n; i++) {
    const c = sorted[i];
    if (!c || c.i !== i) throw new BackupError("incomplete", "This backup is incomplete — a part is missing.");
    const h = await sha256Hex(te.encode(c.data));
    if (h !== c.hash || h !== hashes[i]) throw new BackupError("integrity", "This backup failed its integrity check — it was changed or damaged.");
    const u = unb64(c.data);
    try { parts.push(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: u.subarray(0, 12), additionalData: aad(backupId, i, n) }, key, u.subarray(12)))); }
    catch (_) { throw new BackupError("integrity", "A part of this backup could not be verified — it was changed, damaged, or the wrong passphrase was used."); }
    onProgress?.((i + 1) / n);
  }
  const total = parts.reduce((s, p) => s + p.length, 0), all = new Uint8Array(total); let off = 0; parts.forEach((p) => { all.set(p, off); off += p.length; });
  const json = await gunzip(all, manifest.stats?.compression || "gzip");
  let payload; try { payload = JSON.parse(td.decode(json)); } catch (_) { throw new BackupError("integrity", "The backup contents are not readable."); }
  if (payload?.format !== "netchat-backup" || payload.version !== BACKUP_SCHEMA) throw new BackupError("unsupported", "This backup was made by a different NetChat version.");
  return payload;
}

/* ---------- building the payload ---------- */
const CHAT_FIELDS = ["participants", "isGroup", "type", "groupName", "name", "groupImage", "createdBy", "createdAt", "admins", "description", "onlyAdminsCanMessage", "disappearingSeconds", "lastMessage", "lastMessageAt", "lastMessageSenderId"];
export function pickChat(data) { const o = {}; for (const k of CHAT_FIELDS) if (data[k] !== undefined) o[k] = toPlain(data[k]); return o; }
const MESSAGE_FIELDS = ["senderId", "text", "media", "timestamp", "status", "replyTo", "type", "poll", "pollVotes", "pollCounts", "pollVoters", "edited", "editedAt", "deleted", "reactions", "expiresAt", "clientId"];
export function pickMessage(id, data) { const o = { id }; for (const k of MESSAGE_FIELDS) if (data[k] !== undefined) o[k] = toPlain(data[k]); return o; }
export function sortMessages(list) { return list.sort((a, b) => (tsMs(a.timestamp) - tsMs(b.timestamp)) || (a.id < b.id ? -1 : 1)); }
export function summarise(payload) {
  let messages = 0, mediaRefs = 0;
  payload.chats.forEach((c) => { messages += c.messages.length; c.messages.forEach((m) => { mediaRefs += Array.isArray(m.media) ? m.media.length : 0; }); });
  return { conversations: payload.chats.length, messages, mediaRefs };
}

/* ---------- restore planning (never overwrites) ---------- */
/**
 * backupChat: {id, messages[]}  liveMessages: Map(id -> plain message)  me: uid
 * Returns { add: [messages I may re-create], present: n, lookalike: n, conflicts: [], others: n, skipped: {polls, expired} }
 *  - present   : same id already exists -> left untouched (duplicate detection by id)
 *  - lookalike : different id but same sender + timestamp + text -> treated as a duplicate, not re-created
 *  - conflicts : same id, different text (edited since the backup) -> live version kept
 *  - others    : messages written by other people. Security rules only let a user create messages as themselves,
 *                so these can be READ in the backup viewer / exported but not re-inserted into the live chat.
 */
export function planChatRestore(backupChat, liveMessages, me) {
  const live = [...liveMessages.values()];
  const sig = new Set(live.map((m) => `${m.senderId}|${tsMs(m.timestamp)}|${m.text || ""}`));
  const plan = { add: [], present: 0, lookalike: 0, conflicts: [], others: 0, skipped: { polls: 0, deleted: 0 } };
  for (const m of backupChat.messages) {
    const existing = liveMessages.get(m.id);
    if (existing) { plan.present++; if ((existing.text || "") !== (m.text || "") && !existing.deleted) plan.conflicts.push(m.id); continue; }
    if (m.senderId !== me) { plan.others++; continue; }
    if (m.deleted) { plan.skipped.deleted++; continue; }
    if (m.type === "poll") { plan.skipped.polls++; continue; }
    if (sig.has(`${m.senderId}|${tsMs(m.timestamp)}|${m.text || ""}`)) { plan.lookalike++; continue; }
    plan.add.push(m);
  }
  return plan;
}
export function verifyRestored(planned, liveAfter) {
  const problems = [];
  let prev = -1;
  for (const m of planned) {
    const live = liveAfter.get(m.id);
    if (!live) { problems.push({ id: m.id, why: "missing" }); continue; }
    if (tsMs(live.timestamp) !== tsMs(m.timestamp)) problems.push({ id: m.id, why: "timestamp differs" });
    if ((live.text || "") !== (m.text || "")) problems.push({ id: m.id, why: "text differs" });
    if (tsMs(m.timestamp) < prev) problems.push({ id: m.id, why: "order" }); prev = Math.max(prev, tsMs(m.timestamp));
  }
  return { ok: problems.length === 0, problems };
}

/* ---------- restore executor (I/O is injected so the logic is testable and the real app passes Firestore) ---------- */
/**
 * io.chatState(chatId)            -> "ok" | "missing" | "forbidden"
 * io.listMessages(chatId)         -> Promise<Map(id -> plain message)>
 * io.writeMessages(chatId, msgs)  -> Promise<void>  (must create ONLY; throws on failure; called in small batches)
 * store.load() / store.save(doneIds[]) persist progress so an interrupted run can be resumed.
 * signal.aborted is checked between batches (a closed tab is the same thing: the next run resumes from the store).
 * Existing messages are never overwritten: only ids that do not exist live are ever written.
 */
export async function executeRestore({ payload, selected, me, io, store, signal, onProgress, batchSize = 100 }) {
  const done = new Set(await store.load()), report = { chats: [], interrupted: false };
  const chats = payload.chats.filter((c) => selected.includes(c.id));
  let n = 0;
  for (const chat of chats) {
    if (signal?.aborted) { report.interrupted = true; break; }
    onProgress?.({ index: n, total: chats.length, chatId: chat.id });
    const row = { id: chat.id, added: 0, present: 0, lookalike: 0, conflicts: 0, others: 0, skipped: 0, verified: null, problems: [], error: "" };
    report.chats.push(row);
    try {
      const state = await io.chatState(chat.id);
      if (state !== "ok") { row.error = state === "missing" ? "This conversation no longer exists, so nothing can be added to it. You can still read it in the backup viewer." : "You can no longer write to this conversation."; n++; continue; }
      const live = await io.listMessages(chat.id), plan = planChatRestore(chat, live, me);
      Object.assign(row, { present: plan.present, lookalike: plan.lookalike, conflicts: plan.conflicts.length, others: plan.others, skipped: plan.skipped.polls + plan.skipped.deleted });
      for (let i = 0; i < plan.add.length; i += batchSize) {
        if (signal?.aborted) { report.interrupted = true; break; }
        const part = plan.add.slice(i, i + batchSize); await io.writeMessages(chat.id, part); row.added += part.length;
      }
      if (report.interrupted) break;
      if (plan.add.length) { const after = await io.listMessages(chat.id), v = verifyRestored(plan.add, after); row.verified = v.ok; row.problems = v.problems.slice(0, 5); } else row.verified = true;
      done.add(chat.id); await store.save([...done]);
    } catch (e) { row.error = e?.code === "permission-denied" ? "The database refused part of this restore (the conversation may be blocked or restricted). Nothing existing was changed." : (e?.message || "Restore failed for this conversation."); report.interrupted = report.interrupted || false; }
    n++;
  }
  onProgress?.({ index: n, total: chats.length, chatId: "" });
  return report;
}
