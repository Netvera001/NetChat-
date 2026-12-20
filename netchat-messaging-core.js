/* NetChat — messaging core (pure functions): reactions, edit rules, forwarding payloads, reply references, expiry.
 * No DOM, no Firebase: unit-tested in tests/advanced/messaging-core.test.mjs and used by netchat-messaging.js / script.js.
 * Firestore shape (all on the EXISTING chats/{chatId}/messages/{messageId} document — no new collections):
 *   reactions   : { [uid]: "😀" }              one emoji per user; the key is the user, so a user can never have two
 *   edited / editedAt                          set by the sender when the text is edited (rules: server time only)
 *   forwarded   : { fromUid, fromName, chatId, messageId, originalAt }
 *   replyTo     : { messageId, id, chatId, senderId, senderName, text, type, mediaIndex, thumb, fileName, mime, size }
 *   expiresAt   : Timestamp  = server-time-corrected send time + the chat's disappearingSeconds
 */
export const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];
export const EXPIRY_OPTIONS = [["24 hours", 86400], ["7 days", 604800], ["90 days", 7776000]];
export const MAX_FORWARD_MESSAGES = 30;
export const MAX_EDIT_LENGTH = 4000;

const ts = (v) => (v && typeof v.toMillis === "function" ? v.toMillis() : typeof v === "number" ? v : v instanceof Date ? v.getTime() : 0);
export const toMs = ts;
const isStr = (v) => typeof v === "string" && v.length > 0;

/* ---------- reactions ---------- */
export function cleanReactions(reactions) {
  const out = {};
  if (reactions && typeof reactions === "object") for (const [uid, e] of Object.entries(reactions)) if (uid && uid !== "undefined" && isStr(e) && e.length <= 16) out[uid] = e;
  return out;
}
/** -> { total, groups: [{ emoji, uids, count, mine }] } sorted by count (desc), then first appearance. Stable and duplicate-free. */
export function groupReactions(reactions, myUid) {
  const clean = cleanReactions(reactions), map = new Map();
  for (const [uid, e] of Object.entries(clean)) { if (!map.has(e)) map.set(e, []); map.get(e).push(uid); }
  const groups = [...map.entries()].map(([emoji, uids], order) => ({ emoji, uids, count: uids.length, mine: uids.includes(myUid), order }))
    .sort((a, b) => b.count - a.count || a.order - b.order);
  return { total: Object.keys(clean).length, groups };
}
/** What to write for "user picks emoji": same emoji again removes it; a different one replaces it (never two). */
export function nextReaction(current, picked) { return !isStr(picked) || current === picked ? null : picked.slice(0, 16); }

/* ---------- classification ---------- */
export function mediaKind(m) {
  if (!m) return "text";
  if (m.resourceType === "image") return "image";
  if (m.resourceType === "video") return "video";
  if (m.resourceType === "audio") return (m.isVoice || /^voice[-_]/i.test(m.fileName || "")) ? "voice" : "audio";
  return m.url ? "document" : "other";
}
export function messageKind(d) {
  if (!d) return "other";
  if (d.type === "poll") return "poll";
  const first = Array.isArray(d.media) ? d.media.find((m) => m && m.url) : null;
  return first ? mediaKind(first) : d.text ? "text" : "other";
}
export const KIND_LABEL = { image: "Photo", video: "Video", voice: "Voice message", audio: "Audio", document: "Document", poll: "Poll", text: "Message", other: "Message" };
export const KIND_ICON = { image: "photo_camera", video: "videocam", voice: "mic", audio: "music_note", document: "description", poll: "poll", text: "chat", other: "chat" };

/* ---------- permissions ---------- */
export function canEditMessage(d, myUid) {
  return !!d && d.senderId === myUid && d.deleted !== true && d.type !== "poll" && d.type !== "system" && d.type !== "broadcast"
    && !(Array.isArray(d.media) && d.media.length) && !d.forwarded && typeof d.text === "string" && d.text.trim().length > 0;
}
export function canForwardMessage(d) {
  if (!d || d.deleted === true || d.type === "system" || d.type === "poll") return false;
  const media = Array.isArray(d.media) ? d.media.filter((m) => m && m.url && m.uploadState !== "uploading" && m.uploadState !== "failed") : [];
  return media.length > 0 || (typeof d.text === "string" && d.text.trim().length > 0);
}
export function validateEditText(next, original) {
  const t = String(next ?? "").replace(/\s+$/g, "").replace(/^\s+/g, "");
  if (!t) return { ok: false, reason: "A message can't be empty." };
  if (t.length > MAX_EDIT_LENGTH) return { ok: false, reason: `Messages can be up to ${MAX_EDIT_LENGTH} characters.` };
  if (t === String(original ?? "").trim()) return { ok: false, reason: "No changes to save.", unchanged: true };
  return { ok: true, text: t };
}

/* ---------- reply reference ---------- */
const CLOUD = /^(https:\/\/res\.cloudinary\.com\/[^/]+\/(?:image|video)\/upload\/)(.+)$/;
export function previewThumb(url, isVideo, w = 160) {
  const m = CLOUD.exec(url || ""); if (!m) return isVideo ? "" : (url || "");
  const rest = m[2].replace(/\.(mp4|mov|webm|mkv|3gp)(\?.*)?$/i, ".jpg");
  return `${m[1]}${isVideo ? "so_0," : ""}w_${w},h_${w},c_fill,q_auto,f_auto/${rest}`;
}
/** Reference to ONE specific message (and, for multi-attachment messages, one specific attachment). No media is copied. */
export function buildReplyTo({ id, chatId, data, senderName, mediaIndex }) {
  const media = Array.isArray(data.media) ? data.media : [];
  const idx = Number.isInteger(mediaIndex) && media[mediaIndex]?.url ? mediaIndex : media.findIndex((m) => m && m.url);
  const item = idx >= 0 ? media[idx] : null;
  const kind = item ? mediaKind(item) : data.type === "poll" ? "poll" : "text";
  const text = String(data.text || (data.type === "poll" ? data.poll?.question || "" : "")).slice(0, 200);
  const out = { messageId: id, id, chatId: chatId || "", senderId: data.senderId || "", senderName: String(senderName || "").slice(0, 100), text, type: kind === "voice" || kind === "audio" ? kind : kind };
  if (item) {
    out.mediaIndex = idx; out.fileName = String(item.fileName || "").slice(0, 160);
    if (item.mimeType || item.mime) out.mime = String(item.mimeType || item.mime).slice(0, 100);
    if (Number(item.bytes) > 0) out.size = Number(item.bytes);
    if (kind === "image" || kind === "video") { const t = previewThumb(item.url, kind === "video"); if (t && t.length <= 600) out.thumb = t; }
  }
  return out;
}
/**
 * How to show a stored replyTo. `original` is the LIVE message document data (or undefined when it no longer exists —
 * deleted by disappearing messages, hidden, or never loaded). A reply therefore never keeps showing expired media.
 */
export function replyPreviewState(replyTo, original) {
  const base = { kind: replyTo.type || (replyTo.thumb ? "image" : "text"), text: replyTo.text || "", thumb: replyTo.thumb || "", fileName: replyTo.fileName || "", mediaIndex: Number.isInteger(replyTo.mediaIndex) ? replyTo.mediaIndex : -1, size: replyTo.size || 0 };
  if (!replyTo.messageId) return { ...base, state: "plain" };                      // legacy / status replies: stored text only
  if (!original) return { state: "unavailable", kind: base.kind, text: "", thumb: "", fileName: "", mediaIndex: -1, size: 0 };
  if (original.deleted === true) return { state: "deleted", kind: base.kind, text: "", thumb: "", fileName: "", mediaIndex: -1, size: 0 };
  const media = Array.isArray(original.media) ? original.media : [];
  const item = base.mediaIndex >= 0 ? media[base.mediaIndex] : null;
  if (base.mediaIndex >= 0 && !item?.url) return { state: "unavailable", kind: base.kind, text: "", thumb: "", fileName: "", mediaIndex: -1, size: 0 };
  const kind = item ? mediaKind(item) : original.type === "poll" ? "poll" : "text";
  const text = String(original.text || (original.type === "poll" ? original.poll?.question || "" : "")).slice(0, 200);
  const thumb = item && (kind === "image" || kind === "video") ? previewThumb(item.url, kind === "video") : "";
  return { state: "live", kind, text, thumb, fileName: item?.fileName || "", mediaIndex: base.mediaIndex, size: Number(item?.bytes) || 0 };
}
export function fileSizeLabel(b) { b = Number(b) || 0; return !b ? "" : b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : `${(b / 1048576).toFixed(1)} MB`; }

/* ---------- forwarding ---------- */
const MEDIA_KEEP = ["url", "resourceType", "fileName", "bytes", "format", "publicId", "mimeType", "mime", "duration", "width", "height", "isVoice", "pages", "thumbnail"];
/** Re-uses the SAME Cloudinary URL/metadata (no download, no re-upload); drops transient upload state. */
export function sanitizeMedia(media) {
  return (Array.isArray(media) ? media : []).filter((m) => m && typeof m.url === "string" && /^https:\/\//.test(m.url) && m.uploadState !== "uploading" && m.uploadState !== "failed")
    .map((m) => { const o = {}; for (const k of MEDIA_KEEP) if (m[k] !== undefined && m[k] !== null) o[k] = m[k]; return o; });
}
export function forwardPreview(d) {
  const k = messageKind(d), media = Array.isArray(d.media) ? d.media.filter((m) => m?.url) : [];
  if (k === "text" || (!media.length && d.text)) return d.text.slice(0, 120);
  const first = media[0]; const n = media.length;
  if (k === "image") return n > 1 ? `📷 ${n} photos` : "📷 Photo";
  if (k === "video") return n > 1 ? `🎥 ${n} items` : "🎥 Video";
  if (k === "voice") return "🎙 Voice message";
  if (k === "audio") return "🎵 Audio";
  if (k === "document") return `📄 ${first?.fileName || "Document"}`;
  return d.text || "Message";
}
/** Builds the NEW message that is written to the destination chat. The original is never touched. */
export function buildForwardPayload({ source, sourceChatId, sourceMessageId, senderName, myUid, id, expiresAtMs }) {
  const original = source.forwarded && source.forwarded.fromUid ? source.forwarded : null;
  const payload = {
    clientId: id, senderId: myUid, text: String(source.text || ""), media: sanitizeMedia(source.media), status: "sent",
    forwarded: { fromUid: original?.fromUid || source.senderId || "", fromName: String(original?.fromName || senderName || "").slice(0, 100), chatId: sourceChatId || "", messageId: sourceMessageId || "", ...(ts(source.timestamp) ? { originalAt: ts(source.timestamp) } : {}) }
  };
  if (expiresAtMs) payload.expiresAtMs = expiresAtMs;       // caller converts to a Firestore Timestamp
  return payload;
}
/** Messages are forwarded in conversation (timeline) order, whatever order they were tapped in. */
export function orderForForwarding(docs) {
  return [...docs].sort((a, b) => (ts(a.data.timestamp) - ts(b.data.timestamp)) || (a.id < b.id ? -1 : 1));
}
export function forwardMessageId(batchId, destId, index) { return `fwd_${batchId}_${destId.replace(/[^A-Za-z0-9]/g, "").slice(-12)}_${String(index).padStart(3, "0")}`; }

/* ---------- disappearing messages ---------- */
/** expiresAt for a NEW message. `serverOffsetMs` = (server clock − device clock) measured from the realtime database. */
export function computeExpiryMs(seconds, nowMs, serverOffsetMs = 0) { return seconds > 0 ? nowMs + serverOffsetMs + seconds * 1000 : 0; }
export const isExpired = (expiresAt, nowMs, serverOffsetMs = 0) => { const e = ts(expiresAt); return !!e && e <= nowMs + serverOffsetMs; };
export function selectExpired(docs, nowMs, serverOffsetMs = 0) { return docs.filter((d) => isExpired(d.data.expiresAt, nowMs, serverOffsetMs)); }
