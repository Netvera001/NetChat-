/*
 * NetChat push notifications - web side. Classic script (no imports), loaded on index.html and auth.html.
 *
 * Firestore stays the only place messages live. This file only:
 *   1. (any client) tells the push server "I just sent message X in chat Y" once Firestore has CONFIRMED the write,
 *      so the recipient's phone can show a notification even when NetChat is closed;
 *   2. (Android app only) registers/unregisters this phone's FCM token for the signed-in account;
 *   3. (Android app only) opens the right conversation when a notification is tapped.
 * It never reads or stores message content, and it never decides who gets a notification - the server re-checks
 * everything from Firestore.
 */
(function () {
  "use strict";
  if (window.NCPush) return;

  var N = window.NetChatPushNative || null;                  // present only inside the Android app
  
  var ENDPOINT = window.NETCHAT_PUSH_API_URL ||
  "https://netchat-push.netchat37.workers.dev/";
    
    
  var FS_URL = "https://www.gstatic.com/firebasejs/12.19.0/firebase-firestore.js";
  var ON_AUTH_PAGE = /\/(auth|reset-password)\.html$/i.test(location.pathname);
  var FRESH_MS = 10 * 60 * 1000;                              // only announce messages sent in the last 10 minutes
  var PENDING_UNREG = "nc:pushPendingUnreg";
  var SIG_KEY = "nc:pushSig";

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function lsGet(k, d) { try { var v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} }
  async function waitFor(fn, ms, step) {
    var end = Date.now() + (ms || 30000);
    while (Date.now() < end) {
      try { var v = fn(); if (v) return v; } catch (_) {}
      await sleep(step || 250);
    }
    return null;
  }
  async function post(body) {
    var res = await fetch(ENDPOINT, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    var data = null; try { data = await res.json(); } catch (_) {}
    return { ok: res.ok, status: res.status, data: data };
  }
  function nativeInfo() {
    try { if (!N) return null; var i = JSON.parse(N.getPushInfo()); return i && i.ready ? i : null; } catch (_) { return null; }
  }

  /* ------------------------------------------------------------------ device registration (Android app) */
  var registering = null, retryTimer = null, retryCount = 0, askedPermission = false;

  function scheduleRetry() {
    if (retryTimer || retryCount >= 5) return;
    var delay = [5000, 20000, 60000, 180000, 600000][retryCount++];
    retryTimer = setTimeout(function () { retryTimer = null; registerDevice(true); }, delay);
  }

  function registerDevice(force) {
    if (!N) return Promise.resolve();
    if (registering) return registering;
    registering = (async function () {
      try {
        var user = window.netChatAuth && window.netChatAuth.currentUser;
        if (!user) return;
        var info = nativeInfo();
        if (!info) return;                                            // push not available in this build
        if (!info.token) { try { N.refreshToken(); } catch (_) {} return; }   // 'netchat:push-token' will call us again
        var sig = user.uid + "|" + info.token;
        var last = lsGet(SIG_KEY, null);
        if (!force && last && last.sig === sig && Date.now() - last.at < 12 * 3600 * 1000) return;
        var idToken = await user.getIdToken();
        var r = await post({ action: "register", idToken: idToken, deviceId: info.deviceId, deviceSecret: info.deviceSecret, token: info.token, platform: "android" });
        if (r.ok && r.data && r.data.uid) {
          retryCount = 0;
          N.setActiveUser(r.data.uid);                                 // from now on this phone shows pushes for THIS account
          lsSet(SIG_KEY, { sig: sig, at: Date.now() });
          if (!info.notificationsEnabled && !askedPermission) { askedPermission = true; try { N.requestNotificationPermission(); } catch (_) {} }
        } else if (r.status >= 500) {
          scheduleRetry();
        } else {
          console.warn("NetChat push: registration refused", r.status);
        }
      } catch (_) {
        scheduleRetry();                                              // offline etc.
      } finally { registering = null; }
    })();
    return registering;
  }

  async function unregisterDevice(force) {
    if (!N) return;
    try { N.clearActiveUser(); } catch (_) {}                         // immediate, works offline: nothing more is shown here
    var wasRegistered = !!lsGet(SIG_KEY, null) || !!lsGet(PENDING_UNREG, false);
    lsSet(SIG_KEY, null);
    if (!force && !wasRegistered) return;                             // nothing on the server to clean up
    var info = nativeInfo();
    if (!info) return;
    lsSet(PENDING_UNREG, true);                                       // retried later if the network call fails
    try {
      var r = await post({ action: "unregister", deviceId: info.deviceId, deviceSecret: info.deviceSecret });
      if (r.ok || r.status === 403 || r.status === 404) lsSet(PENDING_UNREG, false);
    } catch (_) { /* stays pending */ }
  }

  /** Called by the Log out button BEFORE signing out; never blocks logout for more than ~2.5 s. */
  async function beforeSignOut() {
    if (!N) return;
    await Promise.race([unregisterDevice(true), sleep(2500)]);
  }

  /* ------------------------------------------------------------------ channel posts + system inbox (any client) */
  async function signedPost(body) {
    for (var attempt = 0; attempt < 3; attempt++) {
      try {
        var user = window.netChatAuth && window.netChatAuth.currentUser;
        if (!user) return null;
        body.idToken = await user.getIdToken();
        var r = await post(body);
        if (r.ok) return r;
        if (r.status >= 500 && attempt < 2) { await sleep(1500 * (attempt + 1)); continue; }
        return r;                                                     // 4xx: definitive
      } catch (_) { if (attempt < 2) await sleep(1500 * (attempt + 1)); }
    }
    return null;
  }
  /** A channel owner/admin just published a post: the server tells followers (with the channel picture). */
  function notifyChannel(channelId, postId) {
    if (!channelId || !postId) return Promise.resolve(null);
    return signedPost({ action: "notifyChannel", channelId: String(channelId), postId: String(postId) });
  }
  /** Ring (or "missed call") alert for a call; the server works out who should get it. */
  function notifyCall(callId, kind, wave) {
    if (!callId) return Promise.resolve(null);
    return signedPost({ action: "notifyCall", callId: String(callId), kind: kind === "missed" ? "missed" : "invite", wave: Number(wave) || 0 });
  }
  /** Live Rooms alert: "live" (followers, reminders) or "invite". */
  function notifyRoom(roomId, kind, uids) {
    return signedPost({ action: "notifyRoom", roomId: String(roomId), kind: kind === "invite" ? "invite" : "live", uids: (uids || []).slice(0, 100) });
  }
  /** Items just written to people's systemInbox: [{uid, id}, ...]. The server reads the text and picture itself. */
  async function notifySystem(items) {
    var list = (items || []).filter(function (x) { return x && x.uid && x.id; });
    for (var i = 0; i < list.length; i += 100) {
      await signedPost({ action: "notifySystem", items: list.slice(i, i + 100).map(function (x) { return { uid: String(x.uid), id: String(x.id) }; }) });
    }
  }

  /* ------------------------------------------------------------------ "I sent a message" trigger (any client) */
  var watchStop = null, watchUid = null, watchTicket = 0, lastDocs = [], inflight = {};

  function doneKey(uid) { return "nc:pushDone:" + uid; }
  function isDone(uid, key) { return lsGet(doneKey(uid), []).indexOf(key) !== -1; }
  function markDone(uid, key) { var a = lsGet(doneKey(uid), []); a.push(key); lsSet(doneKey(uid), a.slice(-300)); }

  async function sendNotify(uid, chatId, messageId, key) {
    inflight[key] = true;
    try {
      for (var attempt = 0; attempt < 4; attempt++) {
        var user = window.netChatAuth && window.netChatAuth.currentUser;
        if (!user) return;
        var idToken = await user.getIdToken();
        var r = await post({ action: "notify", idToken: idToken, chatId: chatId, messageId: messageId });
        if (r.ok) { markDone(uid, key); return; }
        if ((r.status === 404 || r.status >= 500) && attempt < 3) { await sleep(1500 * (attempt + 1)); continue; }
        if (r.status === 404 || r.status >= 500) return;              // give up for now; a later scan may retry
        markDone(uid, key);                                           // definitive refusal (4xx): do not retry
        return;
      }
    } catch (_) { /* offline: retried on the next scan / when back online */ }
    finally { delete inflight[key]; }
  }

  function scan() {
    var uid = watchUid;
    if (!uid) return;
    lastDocs.forEach(function (d) {
      if (d.metadata && d.metadata.hasPendingWrites) return;          // not yet confirmed by the server
      var x = d.data();
      if (!x || x.lastMessageSenderId !== uid || !x.lastMessageId) return;
      var at = x.lastMessageAt && x.lastMessageAt.toMillis && x.lastMessageAt.toMillis();
      if (!at || Date.now() - at > FRESH_MS) return;
      var key = d.id + "/" + x.lastMessageId;
      if (inflight[key] || isDone(uid, key)) return;
      sendNotify(uid, d.id, x.lastMessageId, key);
    });
  }

  function stopSenderWatch() {
    watchTicket++;
    if (watchStop) { try { watchStop(); } catch (_) {} }
    watchStop = null; watchUid = null; lastDocs = [];
  }

  async function startSenderWatch() {
    stopSenderWatch();
    var ticket = watchTicket;
    var ok = await waitFor(function () { return window.netChatAuthUser && window.netChatAuthUser.uid && window.netChatDB; }, 30000);
    if (!ok || ticket !== watchTicket) return;
    var uid = window.netChatAuthUser.uid, db = window.netChatDB;
    var fs = await import(FS_URL);                                    // same module instance the app already loaded
    if (ticket !== watchTicket) return;
    watchUid = uid;
    // includeMetadataChanges: we need the moment Firestore flips a write from "pending" to "confirmed by server".
    watchStop = fs.onSnapshot(
      fs.query(fs.collection(db, "chats"), fs.where("participants", "array-contains", uid)),
      { includeMetadataChanges: true },
      function (snap) { lastDocs = snap.docs; scan(); },
      function (e) { console.warn("NetChat push watcher:", e && e.code); }
    );
  }

  /* ------------------------------------------------------------------ tap on a notification */
  async function openTarget(target) {
    try { await Promise.race([window.netChatUserReady, sleep(15000)]); } catch (_) {}
    var m = /^channel:([A-Za-z0-9_-]{1,200})$/.exec(target);
    if (m) {
      var open = await waitFor(function () { return window.netChatOpenChannel; }, 20000, 300);
      if (open) { try { open(m[1]); } catch (_) {} }
      return;
    }
    if (target === "inbox") {
      var card = await waitFor(function () { return document.querySelector(".netchat-system-card"); }, 15000, 300);
      if (card) card.click();                                         // the app's own "NetChat" system card
    }
  }

  async function checkPending() {
    if (!N) return;
    var user = await waitFor(function () { return window.netChatAuthUser; }, 20000);
    if (!user) return;                                                // not signed in: the id stays with the app until we are
    // A channel post or a NetChat system message was tapped.
    var target = "";
    try { target = String((N.consumePendingTarget && N.consumePendingTarget()) || ""); } catch (_) {}
    if (target) { await openTarget(target); return; }
    var id = "";
    try { id = String(N.consumePendingChat() || ""); } catch (_) {}
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(id)) return;
    try { await Promise.race([window.netChatUserReady, sleep(15000)]); } catch (_) {}
    var card = await waitFor(function () {
      return document.querySelector('[data-conversation-id="' + id + '"]');
    }, 20000, 300);
    if (card) card.click();                                           // reuses the app's own "open conversation" code
  }

  /* ------------------------------------------------------------------ wiring */
  function onSignedIn() {
    lsSet(PENDING_UNREG, false);
    startSenderWatch();
    if (N) { registerDevice(false); checkPending(); }
  }
  function onSignedOut() {
    stopSenderWatch();
    if (N) unregisterDevice();
  }

  async function flushPendingUnregister() {
    if (!N || !lsGet(PENDING_UNREG, false)) return;
    var info = nativeInfo();
    if (!info) return;
    try {
      var r = await post({ action: "unregister", deviceId: info.deviceId, deviceSecret: info.deviceSecret });
      if (r.ok || r.status === 403 || r.status === 404) lsSet(PENDING_UNREG, false);
    } catch (_) {}
  }

  async function start() {
    if (ON_AUTH_PAGE) { flushPendingUnregister(); return; }           // login page: only finish an unfinished logout cleanup
    var auth = await waitFor(function () { return window.netChatAuth; }, 20000);
    if (!auth) return;
    auth.onAuthStateChanged(function (user) { if (user) onSignedIn(); else onSignedOut(); });
  }

  window.addEventListener("netchat:push-token", function () { registerDevice(true); });
  window.addEventListener("online", function () { scan(); registerDevice(false); flushPendingUnregister(); });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") { registerDevice(false); scan(); }
  });

  window.NCPush = { beforeSignOut: beforeSignOut, checkPending: checkPending, registerDevice: registerDevice, notifyChannel: notifyChannel, notifySystem: notifySystem, notifyCall: notifyCall, notifyRoom: notifyRoom };
  start();
})();
