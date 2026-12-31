# Group calls upgrade

## Deploy, in this order
1. **Cloudflare Worker `netchat-calls`**: paste `calls-worker/worker.js`. Existing LiveKit secrets stay.
   Optional variable `ALLOWED_ORIGINS` (comma separated) for testing from localhost.
2. **Firebase rules**: publish `firestore.rules`. Test in the Rules Playground first; they were NOT run here.
3. **Push server**: redeploy with the new `vercel-push/push-lib/core.mjs` (your netchat-push Worker/Vercel, whichever you use).
4. **Website**: upload the web files.
5. **APK**: push `android/` to GitHub and run the "Build NetChat Android APK" workflow. The Kotlin was NOT compiled here.
Everyone should update: old clients cannot join or start the new group calls properly.

## Tested (real LiveKit server + real Worker + Chromium, stand-in Firebase)
- tests/comms/run_group.py features: 33/33 passed (before the last small retry, call-sheet and Android edits)
- full app, capacity run: 2, 5 and 10 participants passed; the 1-CPU sandbox could not finish 15/20
- tests/comms/run_limit.py: 20 connected, 21st gets "Call is full", old pass refused, freed slot reusable
- NOT rerun: the older private-call suite tests/comms/run_calls.py (its group section is now outdated)

## Not done or not verified
- 15 and 20 real phones; real weak networks; Wi-Fi/mobile switching; screen lock
- Android incoming-call screen with ringtone and Accept/Decline (still an ordinary notification)
- Android background calls (new CallService, Back button): untested
- Declined/left people rejoin with the group call button; there is no "call in progress" banner
- Re-inviting someone already alerted may not send a new push immediately; repeat pushes stop after 10
- If the host leaves without "End for everyone", nobody has host controls until the host returns
- Private calls still have no TURN relay

## Limits
LiveKit's free plan has monthly minute, data and connection caps. One full 20-person hour is 1,200 minutes.
