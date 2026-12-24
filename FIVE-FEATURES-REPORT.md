# NetChat — 5 advanced features (Spark plan, no Cloud Functions)

Files: `netchat-features.js` (new), `netchat-features.css` (new), small hooks in `script.js`, `chat-menu.js`, `index.html`, `sw.js` (cache v13), `firestore.rules`, `netchat-achievements.js` (stars fix).

## 1 Advanced Message Search (upgrade of the existing Search)
Both old entry points (chat menu "Search" and the prompt-based one) now open the new screen; a search button sits beside the chat-list search bar.
Keyword/phrase, sender name, a typed date (2026-12-25, today, yesterday), date range, person filter, All/Text/Photos/Videos/Documents/Links, "This chat" or "All chats". Results show sender, conversation, date/time, highlighted keyword; tapping opens the chat, scrolls to the exact message and highlights it for ~3 s. Search history (last 10, kept on the device).
**Limit:** Firestore has no full-text search. "This chat" uses messages already loaded (0 extra reads). "All chats" reads the newest 25 messages of each of your 15 most recent chats per page and matches on your device; "Search older messages" goes deeper. It is not a full-history index. Deleted / hidden-for-me / cleared / expired messages are excluded.

## 2 Scheduled messages
Write a message → press and hold Send → Schedule message → pick date/time (device time zone) → Schedule. The long-press does not send. Scheduled section (button beside search, and chat menu) with Edit, Change time, Cancel, and a Sent/Cancelled history. Text only. Stored in `user/{uid}/scheduledMessages`; hidden from the recipient until delivery.
Delivery uses a single atomic batch with the deterministic message id `sch_<id>`, so the message can never be delivered twice; normal sent/delivered/read receipts apply afterwards. The rules refuse marking "sent" before the time or without the message existing.
**Limit (honest):** with no server, delivery happens only **while NetChat is open** on the sender's device; if it was closed, the message is sent the next time it is opened. It is not guaranteed on time. This is stated in the dialog.

## 3 Individual message expiration (separate from Disappearing Messages)
Hold Send → Set message expiration: After being viewed (with 10 s…24 h; the countdown starts when the recipient's app first displays it, explained in the sheet), 1 m, 5 m, 30 m, 1 h, 6 h, 12 h, 24 h, 2 d, 7 d, Custom (1 min–30 days). Applies to the next message. Badge with live countdown on the message. Conversation-wide Disappearing Messages are untouched; if both apply the earlier time wins.
Enforcement: hidden in the UI at expiry on every device, and participants delete expired messages from Firestore (the rules allow it only after expiry); a TTL policy for `messages.expiresAt` is declared in `firestore.indexes.json` for server-side cleanup.
**Limits:** Firestore rules cannot hide one document inside a conversation list query, so until cleanup runs an expired message could still be read by someone using the API directly. The chat-list preview line can still show the last message text until the next message replaces it. No screenshot protection.

## 4 Chat folders
Tabs: All, Personal, Groups, Work, Unread (+ existing Favourites), custom folders, and a folder-manager button. Unread counts on each tab. Work/custom folders: add/remove chats, create/delete folders. Stored in `user/{uid}/chatLists` (the same lists as the existing "Add to list" – so they sync across devices). Pinned/archived behaviour is unchanged; folders only filter the list and never touch messages.

## 5 Message translation
"Translate" in the message action menu for received text. Searchable list of 47 languages (English, Igbo, Spanish, French, Portuguese, Arabic, Chinese, German, Italian, Yoruba, Hausa, Swahili, Japanese, Korean…). Result block under the message with Show Original, Change Language, Try again; cached on the device; nothing is written to Firestore or sent to the chat.
Provider: **MyMemory** (free, no key). The message text is sent to that third party (a notice is shown before first use). Free daily limit; quality varies for Igbo/Yoruba/Hausa. Errors (quota, offline, timeout, same language, unsupported) are handled.

## Testing performed (Chromium + mocked Firestore, 390×780)
Folders, send long-press, expiry picker/chip/badge/viewed activation/hide/cleanup, scheduling create/edit/cancel/delivery/duplicate/failure, translation incl. cache and errors, search filters/pagination/history/jump. ~90 assertions pass, no page errors.
**Not tested:** real Firestore and the rules (never compiled/emulated — publish and try); real MyMemory responses; real two-device read receipts; desktop-width screenshots beyond CSS review; existing Disappearing Messages and receipts were not executed (code paths unchanged except the extra fields in the send path).

## Deploy
1. Publish `firestore.rules`. 2. Deploy `firestore.indexes.json` (optional TTL on `messages.expiresAt`). 3. Upload all files. 4. Hard-refresh (new service-worker cache v13).

## Update — Search inside a conversation (chat menu → Search)
Now an inline WhatsApp-style bar directly under the chat header (back, input, clear, ▲ previous, ▼ next, "3 of 15" counter, date/time + sender of the current match). Every occurrence is highlighted (yellow, current match orange); it auto-jumps to the first match and scrolls smoothly; arrows wrap around at the ends; Enter / Shift+Enter = next / previous; partial words, phrases, any letter case. Highlights are re-applied when new messages arrive; closing removes the bar and all highlights and changes no data. It searches only the open conversation (individual or group), both senders.
Honesty: NetChat's chat listener loads the whole conversation, so every message shown in the chat is searched (the bar states how many were searched). Messages you deleted/cleared/hid, or that expired, are not searched. The Advanced Search screen on the Chats screen is unchanged.
Tested (Chromium, mock data, 390 px and 1280 px): inline open/close, counts, next/previous/wrap, highlights, live re-render, no writes, Advanced Search still separate.
