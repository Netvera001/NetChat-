# NetChat — Communication Upgrades (Batch 2)

Calls, live location, voice-message transcription and the translation redesign. Vanilla JS, Firebase Auth + Firestore (Spark), no Cloud Functions, no paid service, no new framework.

> **Read first — what was and was not verified.** Everything below was tested in real Chromium with a fake camera/microphone, real WebRTC over loopback, and an **in-memory stand-in for Firestore**. See "Verification" for the exact list. **Not verified here:** the Firestore security rules (could not be compiled or run — no Firebase tooling in this environment), calls across different networks/NATs, real front/rear phone cameras, the rebuilt Android app, and the real MyMemory / Whisper services (no internet in the test environment). Please run the manual matrix at the bottom on two real phones before release.
>
> **Translation screenshot:** only `good.zip` arrived with your message; the screenshot you mention was not attached. I implemented the behaviour from your written description (message text replaced in place; no card).

## 1. Problems found in the existing project

**Calling (`script.js`, old block ≈ lines 2141–2640, `netchat-upgrades.js`, `index.html`)**
- 1:1 only; group chats showed "not supported yet".
- No ringing/connecting states, no busy handling, no unanswered/missed handling (a call to an offline user rang forever and left a `calling` record).
- Camera "off" only set `track.enabled = false`: the camera stayed open, the other side got a frozen/black frame, and nobody was told the camera was off. Voice calls could never add video.
- No camera switch, no speaker selection, no call timer, no participant info.
- ICE candidates were written one document at a time; no real reconnection (`restartIce()` was called on a connection that nobody could renegotiate — the offer/answer was never re-sent, so it could not recover).
- Remote tracks were stopped/added by hand; no cleanup of signalling documents (`offerCandidates`/`answerCandidates` accumulated forever).
- Rules allowed any participant to update any field of a call document, and there was no rule for who may invite, join or signal.
- Incoming ring sound was driven by polling the old modal every 800 ms.

**Location:** none existed. The Android wrapper had **no location permission and no WebView geolocation handler**, so even a correct web feature would have silently failed in the APK.

**Transcription:** none existed.

**Translation (`netchat-features.js`):** inserted a card (`.nf-translation`) into the bubble that duplicated the original text.

## 2. What changed, per feature

### Calls — new engine `netchat-calls.js` (+ `netchat-calls.css`)
- **One engine for 1:1 and group.** Full-mesh WebRTC; signalling through Firestore. Existing buttons (header video/voice, profile card, Calls tab) still work; `script.js` now only gathers chat context and delegates.
- States: Calling → Ringing (callee device confirms) → Connecting → Connected (with timer) → Reconnecting. Busy, declined, unanswered (45 s → *missed*), missed-call history, duplicate-call guard.
- **Independent camera/mic.** Camera off **stops the camera track** (hardware released) and sends nothing; the other person's camera is untouched, they still see/hear you through audio, and you still receive their video. Camera back on re-acquires and resumes without renegotiation. Voice calls can turn the camera on mid-call. Mic mute is a separate flag. Everyone sees each other's mic/camera flags.
- Switch camera (facingMode on phones, device cycling on desktops), draggable local preview that can be collapsed to a small bubble (tap to expand), minimise-to-chip, participant list, speaker/output selector **only where the browser supports `setSinkId`** (hidden otherwise — no fake button).
- **Group calls:** start from a group chat (members invited; if > 5 others you choose who), add people mid-call from contacts, accept/decline individually, join/leave without ending the call, tiles with name/avatar/camera-off/mic-off, connected count, per-peer "Reconnecting / Couldn't connect + Retry". The call ends for the last person when everyone else has left. **Limit: 6 participants** (see limitations).
- Reconnection: ICE restart (initiator re-offers; responder asks via a `restart` signal), triggered by `disconnected`/`failed` and by the browser coming back online; offline banner; 1:1 call ends with an explanation if recovery fails.
- Cleanup: tracks stopped, peer connections closed, listeners unsubscribed, consumed signals deleted, own leftovers deleted at exit.
- Permission errors (denied / no device / device busy / insecure context) get specific messages; a failed camera on a video call falls back to joining with the camera off.

### Live location — `netchat-location.js`
- **Location** tile added to the existing attachment menu (between Voice note and Poll; the grid now centres the last row so 7 tiles stay aligned).
- Sheet: real GPS fix with accuracy, map preview, explicit confirm ("Send location") — nothing is sent before it. Live mode: 15 min / 1 hour / 8 hours, with the background limitation shown up front.
- Sender: `watchPosition` high accuracy; writes only when moved ≥ 25 m (min 8 s apart) or every 60 s as a heartbeat; never queues positions offline (a queued old position would be stamped "now"); stops at expiry or on Stop; resumes after reload only if unexpired; wake-lock while visible; status bar shows time left, last update, weak-GPS/offline/background warnings, and Stop.
- Recipient: chat card with map (OpenStreetMap tiles), live status text (Live / No recent updates / Ended), "X is sharing live location" strip, full-screen Leaflet map that moves the marker, shows accuracy circle and trail, last update, Open in Maps.
- Expiry is enforced three ways: client timer, recipients compute from `expiresAtMs`, and **the rules refuse updates after `expiresAt`**.

### Voice transcription — `netchat-transcribe.js`
- "Transcribe" under every received voice note/audio. **Free and on-device:** audio is fetched, decoded (any format the browser plays → 16 kHz mono) and transcribed by Whisper-tiny (multilingual) running in a Web Worker via transformers.js. No key, no billing, no server, audio never leaves the device.
- First use asks consent (≈ 40 MB model download from the Hugging Face CDN, then cached by the browser) and the spoken language (auto-detect or pick). Loading/progress, Hide/Show, Redo, Try again, result cache (120 entries), no duplicate requests, original audio untouched.
- Honest limits: Whisper-tiny is fast but imperfect; **Igbo is not supported by Whisper**; Yoruba/Hausa/Swahili are supported but weaker; audio > 10 min is refused; very first use needs internet; low-end phones are slow. Browsers that cannot decode the format (e.g. some older Safari with WebM/Opus) get a clear error.

### Translation — `netchat-features.js` (+ CSS in `netchat-comms.css`)
- The bubble's own text is replaced ("Yes" → "Ee"). No card, no duplicate. One small line underneath: `🌐 Igbo · Show original · Change language`.
- Show original restores the **exact original markup**. Change language always translates the **stored original**, never the previous translation. Nothing is written to Firestore. Replies, reactions, attachments, IDs, timestamps are untouched (only `.msg-text` changes). Survives the chat re-render on every snapshot. Loading line, error + Try again, empty-response handling, quota/offline/timeouts handled; stale responses from superseded requests are ignored.
- Engine is still MyMemory (free, no key, daily limit; quality for Igbo/Yoruba/Hausa varies and short words can be mis-detected). Real translation quality was not testable here.

## 3. Files

**Created:** `netchat-calls.js`, `netchat-calls.css`, `netchat-location.js`, `netchat-transcribe.js`, `netchat-comms.css`, `netchat-ice-config.js`, `README-COMMS-BATCH2.md`, `firestore.rules.before-batch2` (backup of your previous rules), `tests/comms/*` (test harness, results, screenshots).
**Modified:** `index.html` (old call markup removed; new CSS/JS added), `script.js` (old call block → thin delegates; call history for group/missed; location card in bubbles; location send/preview; `netChatGetActiveChat`), `netchat-upgrades.js` (Location tile), `netchat-features.js` (translation), `firestore.rules`, `sw.js` (cache list, v21), `android/app/src/main/AndroidManifest.xml`, `android/app/src/main/java/netvera/com/netchat/MainActivity.kt`.
Nothing was deleted. Old `.video-call-screen` / `.incoming-call-modal` CSS in `style.css` is now unused and left in place.

## 4. Firestore changes
- `calls/{id}`: adds `participants[]`, `ringing[]`, `callType`, `title`, `createdBy`, `answeredAt`, `endedAt`, `endedBy`; statuses now `calling | connected | ended | missed | rejected`. Legacy 1:1 documents (with `offer.callerId/receiverId`, `sdp`) remain readable and show in history. The `offer` map is kept (history/achievements compatibility) but no longer carries the SDP.
- **New:** `calls/{id}/members/{uid}` and `calls/{id}/signals/{id}`.
- **New:** `chats/{id}/liveLocations/{sessionId}`.
- Messages: new optional `location` map with `type:"location"`.
- No composite index is required (queries use a single `array-contains` or equality).
- Optional: enable a Firestore **TTL policy** on `purgeAt` (collection group `liveLocations`) to auto-delete ended sessions; the app also deletes its own ended sessions 24 h later on next launch (best effort — there are no Cloud Functions).

## 5. Security rules (`firestore.rules`, already updated in this ZIP)
- Calls: create requires you are caller + first participant, 2–6 participants, valid ringing list, block check for 1:1, and (for groups tied to a chat) that you belong to that chat. Read: participants / people being rung. Update: only the lifecycle fields (status, answeredAt, endedAt, endedBy, shrinking `ringing`) **or** someone already joined adding invitees (≤ 6). `offer`, `createdBy`, `callType` immutable.
- Members: only the person themself can write their own member document. Signals: only participants, `from == you`, addressed to a participant, ≤ 24 KB; readable/deletable only by sender or recipient.
- Live location: readable only by chat participants; created/updated/stopped only by the owner; position updates refused after `expiresAt`, refused faster than every 3 s, coordinates range-checked; `expiresAt` cannot be extended; stopping (`active:false`) always allowed; precise location is never copied to profiles or other collections.
- Location messages are validated (coordinates in range, live sessions must carry session id/duration/expiry; no text/media mixed in).
- **Not compiled or emulator-tested.** Run `firebase emulators:start` / deploy to a test project first. Known soft spots: for ad-hoc group calls members are added by someone already in the call without a per-user block check (rules cannot loop over lists).
Deploy: `firebase deploy --only firestore:rules`.

## 6. Deployment / configuration
1. Deploy the rules (above). 2. Deploy the site (new files are cache-busted; service-worker cache bumped to v21). 3. HTTPS is mandatory (camera, microphone and geolocation do not work on plain HTTP). 4. **Rebuild the Android app** to get location permission support (`AndroidManifest.xml` + `MainActivity.kt`); I could not compile it here. 5. Optional TURN: see `netchat-ice-config.js`.

## 7. Limitations (Spark + browser reality)
- **TURN/STUN:** only free public STUN is configured. Calls fail when a peer is behind symmetric NAT, strict corporate/school firewalls, or some carrier-grade NAT mobile networks. A TURN relay needs a public server with bandwidth — not possible on Spark and I did not add a paid provider. Expect a share of cross-network calls to fail until you add TURN (e.g. self-hosted coturn). The app tells the user when a connection fails.
- **Group calls are a mesh** (each person uploads to every other person). Practical ceiling: 4 people for video, 6 for voice; I capped it at 6. A larger/steadier group call needs an SFU server (not free-plan compatible).
- **Incoming calls ring only while NetChat is open** (or its tab is alive). Waking a closed app needs push messages sent by a server (Cloud Functions / Blaze). A system notification is attempted if the tab is hidden and notification permission was granted.
- **Background location:** browsers/PWAs suspend JavaScript and GPS when the app is backgrounded or the screen is off. NetChat keeps the screen awake while visible and shows recipients the exact last-update time; it never claims "live" when updates stopped. True background tracking requires a native Android foreground service (not part of this web/WebView build).
- Maps use OpenStreetMap's public tile server — fine for light use, but heavy traffic needs a tile provider per OSM's usage policy.
- Speaker routing, wake lock, camera flip behave differently per browser; controls hide when unsupported.

## 8. Verification
Run: `cd tests/comms && python3 run_calls.py && python3 run_comms.py` (Playwright for Python + Chromium). Results: `results-calls.json`, `results-comms.json` (106 checks (54 calls + 52 translation/transcription/location), all passed at delivery). Screenshots in `tests/comms/`.

**Passed (automated, see limits above):** direct video/voice calls (connect, media flowing both ways, timer); caller-camera-off privacy (receiver stops receiving video, caller keeps receiving, receiver's camera untouched, audio unaffected, camera back on resumes); mic mute independence; decline; busy; no-answer/missed; duplicate call prevention; permission denied; voice→camera mid-call; forced ICE-restart round trip; end-of-call cleanup (tracks, signals, status); 3-person full-mesh group (all 6 media directions), per-person camera off, leave/continue, last-person-ends, no duplicate peers; phone-size (360 px) layout without overlaps; minimise. Location: real coordinates from device geolocation, no send before confirm, current + live, durations, session created/owned, movement writes, jitter ignored, recipient card/strip/viewer, stale detection, stop, no writes after stop, automatic expiry, resume after reload, permission denied. Transcription (stubbed model): decode of real audio, consent, loading, result, hide/show, no duplicates, cache, failure + retry, audio untouched. Translation (stubbed MyMemory): Igbo, Spanish, repeated changes, Show original exact restore, failure/empty/retry, re-render survival, reply/reaction preservation, zero Firestore writes.
The existing project suite (`tests/run-tests.js`) gives the same 16/20 before and after my changes (the 4 failures are pre-existing; scenario 14 is flaky).

**Bugs the tests caught and I fixed:** hidden overlays still intercepting taps (CSS `display` overriding `hidden`); a race when a callee answers "busy" instantly; a movement fix arriving inside the 8 s throttle window never being re-sent; the last person staying alone in a group call.

**Could NOT be verified:** Firestore security rules; calls between different networks/NATs; real front/rear camera switch on a phone (desktop fake camera only); network-interruption recovery on a real flaky connection (only the restart signalling path was exercised); audio/video quality; Android build and WebView location prompt; real MyMemory and Whisper accuracy/first-download; iOS Safari behaviour; battery impact; incoming-call notification when the tab is hidden.

## 9. Manual test matrix (two real phones, different networks)
Voice and video call both ways · camera off/on while the other keeps video · mute · flip camera · decline · leave · toggle airplane mode for 10 s mid-call · 3-person group with one on mobile data · location current + 15 min live while walking, lock screen and see the "last update" age on the other phone · stop · expiry · deny location permission · transcribe an English and a Yoruba/Hausa note on a mid-range phone · translate "Yes" → Igbo → Spanish → Show original.

## 10. Existing features
The pre-existing browser suite is unchanged (above). Messaging, auth, contacts, groups, polls and attachments code paths were not modified except where listed in section 3.
